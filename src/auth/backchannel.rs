//! OpenID Connect Back-Channel Logout 1.0, sections 2.4–2.8.
use axum::{
    Form,
    extract::State,
    http::{StatusCode, header},
    response::IntoResponse,
};
use jsonwebtoken::{
    AlgorithmFamily, DecodingKey, Header, Validation, decode, decode_header, jwk::Jwk,
};
use moka::sync::Cache;
use openidconnect::{
    IssuerUrl, JsonWebKey, JsonWebKeyAlgorithm, JwsSigningAlgorithm, ProviderMetadataWithLogout,
    core::{CoreJsonWebKeyUse, CoreJwsSigningAlgorithm},
};
use serde::Deserialize;
use serde_json::Value;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

use crate::{Shared, store::now};

const EVENT: &str = "http://schemas.openid.net/event/backchannel-logout";
const MAX_AGE: u64 = 300;
const CLOCK_SKEW: u64 = 60;

#[derive(Deserialize)]
pub struct Notification {
    logout_token: String,
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    iat: u64,
    exp: u64,
    jti: String,
    events: Value,
    sub: Option<String>,
    sid: Option<String>,
    // Even a null nonce is forbidden in a logout token.
    #[serde(default, rename = "nonce", deserialize_with = "reject_nonce")]
    _nonce: (),
}

fn reject_nonce<'de, D: serde::Deserializer<'de>>(_: D) -> Result<(), D::Error> {
    Err(serde::de::Error::custom("unexpected nonce"))
}

pub(super) struct Verifier {
    metadata: Mutex<Option<(Instant, ProviderMetadataWithLogout)>>,
    seen: Cache<String, ()>,
}

impl Default for Verifier {
    fn default() -> Self {
        Self {
            metadata: Mutex::default(),
            seen: Cache::builder()
                .time_to_live(Duration::from_secs(MAX_AGE + CLOCK_SKEW + 1))
                .max_capacity(10000)
                .build(),
        }
    }
}

impl Verifier {
    pub(super) async fn remember(&self, metadata: &ProviderMetadataWithLogout) {
        *self.metadata.lock().await = Some((Instant::now(), metadata.clone()));
    }

    async fn signing_key(&self, app: &Shared, header: &Header) -> Result<DecodingKey, StatusCode> {
        let invalid = StatusCode::BAD_REQUEST;
        let alg: CoreJwsSigningAlgorithm =
            serde_json::from_value(serde_json::json!(header.alg)).map_err(|_| invalid)?;

        // Reuse trusted discovery; never follow URLs supplied by a JWT. Refresh
        // periodically for key rotation and coalesce concurrent requests.
        let mut cached = self.metadata.lock().await;
        if cached
            .as_ref()
            .is_none_or(|(t, _)| t.elapsed() >= Duration::from_secs(60))
        {
            let issuer = IssuerUrl::new(app.cfg.oidc_issuer.clone()).map_err(|_| invalid)?;
            let metadata = ProviderMetadataWithLogout::discover_async(issuer, &app.auth.http)
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            *cached = Some((Instant::now(), metadata));
        }
        let (_, metadata) = cached.as_ref().ok_or(invalid)?;
        if !metadata
            .id_token_signing_alg_values_supported()
            .contains(&alg)
        {
            return Err(invalid);
        }
        let mut keys = metadata.jwks().keys().iter().filter(|key| {
            alg.key_type().as_ref() == Some(key.key_type())
                && header
                    .kid
                    .as_ref()
                    .is_none_or(|kid| key.key_id().is_some_and(|id| id.as_str() == kid))
                && matches!(key.key_use(), None | Some(CoreJsonWebKeyUse::Signature))
                && match key.signing_alg() {
                    JsonWebKeyAlgorithm::Unspecified => true,
                    JsonWebKeyAlgorithm::Algorithm(a) => a == &alg,
                    _ => false,
                }
        });
        let key = keys.next().ok_or(invalid)?;
        if keys.next().is_some() {
            return Err(invalid);
        }
        let jwk: Jwk = serde_json::from_value(serde_json::json!(key)).map_err(|_| invalid)?;
        drop(cached);
        DecodingKey::from_jwk(&jwk).map_err(|_| invalid)
    }

    async fn verify(&self, app: &Shared, token: &str) -> Result<Claims, StatusCode> {
        let invalid = StatusCode::BAD_REQUEST;
        let header = decode_header(token).map_err(|_| invalid)?;
        if header.alg.family() == AlgorithmFamily::Hmac
            || header.crit.is_some()
            || header.typ.as_deref().is_some_and(|t| {
                !t.eq_ignore_ascii_case("logout+jwt")
                    && !t.eq_ignore_ascii_case("application/logout+jwt")
                    && !t.eq_ignore_ascii_case("JWT")
            })
        {
            return Err(invalid);
        }
        let key = self.signing_key(app, &header).await?;
        let mut validation = Validation::new(header.alg);
        validation.set_required_spec_claims(&["iss", "aud", "exp"]);
        validation.set_issuer(&[&app.cfg.oidc_issuer]);
        validation.set_audience(&[&app.cfg.oidc_client_id]);
        validation.validate_nbf = true;
        validation.leeway = 0;
        let claims = decode::<Claims>(token, &key, &validation)
            .map_err(|_| invalid)?
            .claims;
        let time = now();
        if claims.exp <= time
            || claims.exp <= claims.iat
            || claims.iat > time + CLOCK_SKEW
            || time.saturating_sub(claims.iat) > MAX_AGE
            || claims.jti.is_empty()
            || !claims.events[EVENT].is_object()
            || (claims.sid.is_none() && claims.sub.is_none())
            || claims.sid.as_deref() == Some("")
            || claims.sub.as_deref() == Some("")
        {
            return Err(invalid);
        }
        Ok(claims)
    }
}

pub async fn logout(
    State(app): State<Shared>,
    Form(form): Form<Notification>,
) -> Result<impl IntoResponse, StatusCode> {
    let verifier = &app.auth.backchannel;
    let claims = verifier.verify(&app, &form.logout_token).await?;
    if verifier.seen.entry(claims.jti).or_insert(()).is_fresh() {
        let owner = claims.sub.map(|sub| format!("{}\n{sub}", claims.iss));
        app.auth
            .sessions
            .invalidate_entries_if(move |_, session| {
                owner.as_ref().is_none_or(|id| id == &session.user.id)
                    && claims
                        .sid
                        .as_ref()
                        .is_none_or(|sid| session.provider_sid.as_ref() == Some(sid))
            })
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }
    // Duplicate deliveries and already-closed sessions are successful no-ops.
    Ok([(header::CACHE_CONTROL, "no-store")])
}
