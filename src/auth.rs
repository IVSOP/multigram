use axum::{
    extract::{FromRequestParts, Query, State},
    http::request::Parts,
    response::Redirect,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use moka::sync::Cache;
use openidconnect::{
    AuthorizationCode, ClientId, ClientSecret, CsrfToken, EndpointMaybeSet, EndpointNotSet,
    EndpointSet, IssuerUrl, Nonce, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, Scope,
    TokenResponse,
    core::{CoreAuthenticationFlow, CoreClient, CoreProviderMetadata},
    reqwest,
};
use serde::Deserialize;
use std::time::Duration;

use crate::{ApiResult, Error, Shared, store::secret};

type Client = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

#[derive(Clone)]
struct Login {
    client: Client,
    state: String,
    nonce: Nonce,
    verifier: String,
}

#[derive(Clone)]
pub struct User {
    pub id: String,
    pub name: String,
}

pub struct Auth {
    http: reqwest::Client,
    pending: Cache<String, Login>,
    pub(crate) sessions: Cache<String, User>,
}

impl Auth {
    pub fn new() -> anyhow::Result<Self> {
        Ok(Self {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(12))
                .build()?,
            pending: Cache::builder()
                .time_to_live(Duration::from_secs(300))
                .max_capacity(256)
                .build(),
            sessions: Cache::builder()
                .time_to_live(Duration::from_secs(43200))
                .max_capacity(5000)
                .build(),
        })
    }
}

const FLOW: &str = "multigram_login";
const SESSION: &str = "multigram_session";

fn cookie(app: &Shared, name: &'static str, value: String) -> Cookie<'static> {
    Cookie::build((name, value))
        .path("/")
        .secure(app.cfg.app_url.scheme() == "https")
        .http_only(true)
        .same_site(SameSite::Lax)
        .build()
}

impl FromRequestParts<Shared> for User {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> ApiResult<Self> {
        let jar = CookieJar::from_headers(&parts.headers);
        let sid = jar.get(SESSION).ok_or(Error::Login)?;
        app.auth.sessions.get(sid.value()).ok_or(Error::Login)
    }
}

pub async fn start(State(app): State<Shared>, jar: CookieJar) -> ApiResult<(CookieJar, Redirect)> {
    let cfg = &app.cfg;
    let issuer = IssuerUrl::new(cfg.oidc_issuer.to_string()).map_err(|_| Error::Login)?;
    let metadata = CoreProviderMetadata::discover_async(issuer, &app.auth.http)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "OIDC discovery failed");
            Error::Invalid("OIDC discovery failed. Check the issuer and its signing key.")
        })?;
    let client = CoreClient::from_provider_metadata(
        metadata,
        ClientId::new(cfg.oidc_client_id.clone()),
        Some(ClientSecret::new(cfg.oidc_client_secret.clone())),
    )
    .set_redirect_uri(
        RedirectUrl::new(format!("{}auth/callback", cfg.app_url)).map_err(|_| Error::Login)?,
    );
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state, nonce) = client
        .authorize_url(
            CoreAuthenticationFlow::AuthorizationCode,
            CsrfToken::new_random,
            Nonce::new_random,
        )
        .add_scope(Scope::new("profile".into()))
        .set_pkce_challenge(challenge)
        .url();
    let flow = secret();
    app.auth.pending.insert(
        flow.clone(),
        Login {
            client,
            state: state.secret().clone(),
            nonce,
            verifier: verifier.secret().clone(),
        },
    );
    Ok((
        jar.add(cookie(&app, FLOW, flow)),
        Redirect::to(url.as_str()),
    ))
}

#[derive(Deserialize)]
pub struct Callback {
    code: String,
    state: String,
}

pub async fn callback(
    State(app): State<Shared>,
    jar: CookieJar,
    Query(q): Query<Callback>,
) -> ApiResult<(CookieJar, Redirect)> {
    let id = jar.get(FLOW).ok_or(Error::Login)?.value();
    let login = app
        .auth
        .pending
        .remove(id)
        .filter(|l| l.state == q.state)
        .ok_or(Error::Login)?;
    let response = login
        .client
        .exchange_code(AuthorizationCode::new(q.code))
        .map_err(|_| Error::Login)?
        .set_pkce_verifier(PkceCodeVerifier::new(login.verifier))
        .request_async(&app.auth.http)
        .await
        .map_err(|_| Error::Login)?;
    let verifier = login.client.id_token_verifier();
    let claims = response
        .id_token()
        .ok_or(Error::Login)?
        .claims(&verifier, &login.nonce)
        .map_err(|_| Error::Login)?;
    let name = claims
        .name()
        .and_then(|n| n.get(None))
        .map(|n| n.to_string())
        .or_else(|| claims.preferred_username().map(|n| n.to_string()))
        .unwrap_or_else(|| "My account".into());
    let user = User {
        id: format!(
            "{}\n{}",
            claims.issuer().as_str(),
            claims.subject().as_str()
        ),
        name,
    };
    let sid = secret();
    if let Some(old) = jar.get(SESSION) {
        app.auth.sessions.invalidate(old.value())
    }
    app.auth.sessions.insert(sid.clone(), user);
    Ok((
        jar.remove(cookie(&app, FLOW, String::new()))
            .add(cookie(&app, SESSION, sid)),
        Redirect::to("/"),
    ))
}

pub async fn logout(State(app): State<Shared>, jar: CookieJar) -> CookieJar {
    if let Some(sid) = jar.get(SESSION) {
        app.auth.sessions.invalidate(sid.value())
    }
    jar.remove(cookie(&app, SESSION, String::new()))
}
