use crate::{Shared, auth::User};
use axum::{
    Router,
    extract::{Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get_service,
};
use tower_http::services::{ServeDir, ServeFile};

pub const PATH: &str = "/drawio/editor";

pub enum Scope {
    Library,
    Share,
}

pub fn router(app: &Shared, scope: Scope) -> Router {
    let dir = &app.cfg.drawio_dir;
    let (prefix, origin) = match scope {
        Scope::Library => ("/drawio", &app.cfg.app_url),
        Scope::Share => ("/editor/drawio", &app.cfg.public_url),
    };
    let assets = format!("{origin}{}/", &prefix[1..]);
    let hashes = std::fs::read_to_string(dir.join("script-hashes")).unwrap_or_default();
    let policy = format!(
        "sandbox allow-scripts allow-downloads allow-modals; default-src 'none'; \
         script-src {assets} {hashes} 'wasm-unsafe-eval'; style-src 'unsafe-inline' {assets}; \
         img-src {assets} blob: data:; font-src {assets} data:; connect-src {assets} data: blob:; \
         worker-src {assets} blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
    );
    // This document contains no diagram or credentials. Only the embedding
    // page fetches the source, then sends it over the sandbox's message port.
    let entry = get_service(ServeFile::new(dir.join("index.html"))).layer(
        middleware::from_fn_with_state(HeaderValue::from_str(&policy).unwrap(), document),
    );
    let entry = match scope {
        Scope::Library => entry.layer(middleware::from_extractor_with_state::<User, _>(
            app.clone(),
        )),
        Scope::Share => entry,
    };
    let files = ServeDir::new(dir.join("static"))
        .append_index_html_on_directories(false)
        .precompressed_br()
        .precompressed_gzip();
    let editor = Router::new()
        .fallback_service(files)
        .layer(middleware::from_fn(asset_headers))
        .route("/editor", entry);
    Router::new().nest(prefix, editor)
}

async fn document(State(policy): State<HeaderValue>, req: Request, next: Next) -> Response {
    if req
        .headers()
        .get("sec-fetch-dest")
        .and_then(|v| v.to_str().ok())
        != Some("iframe")
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::CONTENT_SECURITY_POLICY, policy);
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    res
}

async fn asset_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    // The sandbox has an opaque origin. Only the editor's static assets can be
    // read cross-origin, never the entry document, session or application API.
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    res
}
