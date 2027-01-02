use axum::{
    extract::{FromRequestParts, Query, State},
    http::request::Parts,
    response::Redirect,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use moka::sync::Cache;
use openidconnect::{
    AdditionalClaims, AuthorizationCode, ClientId, ClientSecret, CsrfToken, EmptyExtraTokenFields,
    EndpointMaybeSet, EndpointNotSet, EndpointSet, IdTokenFields, IssuerUrl, LogoutRequest, Nonce,
    PkceCodeChallenge, PkceCodeVerifier, ProviderMetadataWithLogout, RedirectUrl, Scope,
    StandardErrorResponse, StandardTokenResponse, TokenResponse,
    core::{
        CoreAuthDisplay, CoreAuthPrompt, CoreAuthenticationFlow, CoreErrorResponseType,
        CoreGenderClaim, CoreJsonWebKey, CoreJweContentEncryptionAlgorithm,
        CoreJwsSigningAlgorithm, CoreRevocableToken, CoreRevocationErrorResponse,
        CoreTokenIntrospectionResponse, CoreTokenType,
    },
};
use serde::{Deserialize, Serialize};
use std::time::Duration;

use crate::{ApiResult, Error, Shared, store::secret};

pub mod backchannel;

// Keep the provider's session ID inside the verified ID token claims.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct SessionClaims {
    sid: Option<String>,
}
impl AdditionalClaims for SessionClaims {}

type Fields = IdTokenFields<
    SessionClaims,
    EmptyExtraTokenFields,
    CoreGenderClaim,
    CoreJweContentEncryptionAlgorithm,
    CoreJwsSigningAlgorithm,
>;
type Client = openidconnect::Client<
    SessionClaims,
    CoreAuthDisplay,
    CoreGenderClaim,
    CoreJweContentEncryptionAlgorithm,
    CoreJsonWebKey,
    CoreAuthPrompt,
    StandardErrorResponse<CoreErrorResponseType>,
    StandardTokenResponse<Fields, CoreTokenType>,
    CoreTokenIntrospectionResponse,
    CoreRevocableToken,
    CoreRevocationErrorResponse,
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
    logout_url: Option<String>,
    state: String,
    nonce: Nonce,
    verifier: String,
}

#[derive(Clone)]
pub struct User {
    pub id: String,
    pub name: String,
}

#[derive(Clone)]
pub(crate) struct Session {
    pub user: User,
    pub provider_sid: Option<String>,
    pub logout_url: Option<String>,
}

pub struct Auth {
    http: reqwest::Client,
    pending: Cache<String, Login>,
    pub(crate) sessions: Cache<String, Session>,
    backchannel: backchannel::Verifier,
}

impl Auth {
    pub fn new() -> anyhow::Result<Self> {
        let tls = rustls::ClientConfig::builder_with_provider(
            rustls::crypto::aws_lc_rs::default_provider().into(),
        )
        .with_safe_default_protocol_versions()?
        .with_root_certificates(rustls::RootCertStore::from_iter(
            webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
        ))
        .with_no_client_auth();
        Ok(Self {
            backchannel: Default::default(),
            http: reqwest::Client::builder()
                .use_preconfigured_tls(tls)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(12))
                .build()?,
            pending: Cache::builder()
                .time_to_live(Duration::from_secs(300))
                .max_capacity(256)
                .build(),
            sessions: Cache::builder()
                .support_invalidation_closures()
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
        Ok(app.auth.sessions.get(sid.value()).ok_or(Error::Login)?.user)
    }
}

pub async fn start(State(app): State<Shared>, jar: CookieJar) -> ApiResult<(CookieJar, Redirect)> {
    let cfg = &app.cfg;
    let issuer = IssuerUrl::new(cfg.oidc_issuer.to_string()).map_err(|_| Error::Login)?;
    let metadata = ProviderMetadataWithLogout::discover_async(issuer, &app.auth.http)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "OIDC discovery failed");
            Error::Invalid("OIDC discovery failed. Check the issuer and its signing key.")
        })?;
    app.auth.backchannel.remember(&metadata).await;
    let logout_url = metadata
        .additional_metadata()
        .end_session_endpoint
        .clone()
        .filter(|endpoint| {
            endpoint.url().scheme() == "https"
                || (cfg.app_url.scheme() == "http"
                    && endpoint.url().scheme() == "http"
                    && endpoint.url().origin() == metadata.issuer().url().origin())
        })
        .map(|endpoint| {
            LogoutRequest::from(endpoint)
                .set_client_id(ClientId::new(cfg.oidc_client_id.clone()))
                .http_get_url()
                .to_string()
        });
    let client = Client::from_provider_metadata(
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
            logout_url,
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
    app.auth.sessions.insert(
        sid.clone(),
        Session {
            user,
            provider_sid: claims.additional_claims().sid.clone(),
            logout_url: login.logout_url,
        },
    );
    Ok((
        jar.remove(cookie(&app, FLOW, String::new()))
            .add(cookie(&app, SESSION, sid)),
        Redirect::to("/"),
    ))
}

pub async fn logout(
    State(app): State<Shared>,
    jar: CookieJar,
) -> (CookieJar, axum::Json<Option<String>>) {
    // Always finish local logout first. Only send the browser to the endpoint
    // discovered at login, without exposing an ID token in URLs or logs.
    let url = jar
        .get(SESSION)
        .and_then(|sid| app.auth.sessions.remove(sid.value()))
        .and_then(|session| session.logout_url);
    if let Some(flow) = jar.get(FLOW) {
        app.auth.pending.invalidate(flow.value());
    }
    (
        jar.remove(cookie(&app, SESSION, String::new()))
            .remove(cookie(&app, FLOW, String::new())),
        axum::Json(url),
    )
}
