mod auth;
mod drawio;
mod logging;
mod routes;
mod share_access;
mod store;

use anyhow::{Result, ensure};
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
};
use clap::{Args, Parser};
use std::{net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::net::TcpListener;
use url::Url;

const MIB: usize = 1024 * 1024;

#[derive(Args, Clone, Copy)]
struct Limits {
    /// Maximum size of one diagram's UTF-8 source in MiB.
    #[arg(long, env, default_value_t = 64)]
    max_diagram_mib: usize,
    /// Maximum size of the decoded PNG pixels in MiB.
    #[arg(long, env, default_value_t = 64)]
    max_preview_mib: usize,
    /// Maximum save body in MiB. Defaults to twice the sum of the two limits.
    #[arg(long, env)]
    max_save_request_mib: Option<usize>,
}

impl Limits {
    fn request_mib(self) -> usize {
        // Leave room for JSON escaping and the base64-encoded preview.
        self.max_save_request_mib
            .unwrap_or_else(|| 2 * (self.max_diagram_mib + self.max_preview_mib))
    }

    fn validate(self) -> Result<()> {
        let max = isize::MAX as usize / MIB;
        for (name, value) in [
            ("MAX_DIAGRAM_MIB", self.max_diagram_mib),
            ("MAX_PREVIEW_MIB", self.max_preview_mib),
        ] {
            ensure!(
                (1..=max).contains(&value),
                "{name} must be between 1 and {max}"
            );
        }
        ensure!(
            (self.max_diagram_mib + 1..=max).contains(&self.request_mib()),
            "MAX_SAVE_REQUEST_MIB must exceed MAX_DIAGRAM_MIB and be at most {max}"
        );
        Ok(())
    }
}

#[derive(Parser)]
#[command(version, about = "Multigram diagram library")]
struct Config {
    #[command(flatten)]
    limits: Limits,
    /// Log levels for Multigram, e.g. info or warn,multigram::logging=debug.
    #[arg(long, env = "RUST_LOG", default_value = "info")]
    log: tracing_subscriber::filter::Targets,
    #[arg(long, env, default_value = "127.0.0.1:8080")]
    listen: SocketAddr,
    #[arg(long, env, default_value = "127.0.0.1:8081")]
    share_listen: SocketAddr,
    #[arg(long, env, default_value = "data")]
    data_dir: PathBuf,
    #[arg(long, env, default_value = "web/dist")]
    web_dir: PathBuf,
    #[arg(long, env)]
    app_url: Url,
    #[arg(long, env)]
    public_url: Url,
    /// Optional external draw.io editor. Omit to use the bundled iframe.
    #[arg(long, env)]
    drawio_url: Option<Url>,
    #[arg(long, env, default_value = "drawio")]
    drawio_dir: PathBuf,
    #[arg(long, env)]
    oidc_issuer: String,
    #[arg(long, env)]
    oidc_client_id: String,
    #[arg(long, env, hide_env_values = true)]
    oidc_client_secret: String,
}

impl Config {
    fn validate(&self) -> Result<()> {
        self.limits.validate()?;
        for u in [
            &self.app_url,
            &self.public_url,
            &Url::parse(&self.oidc_issuer)?,
        ]
        .into_iter()
        .chain(self.drawio_url.iter())
        {
            ensure!(
                u.host().is_some()
                    && (u.scheme() == "https"
                        || (u.scheme() == "http"
                            && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))),
                "Use HTTPS outside localhost"
            );
            ensure!(
                u.username().is_empty()
                    && u.password().is_none()
                    && u.query().is_none()
                    && u.fragment().is_none(),
                "Expected plain URLs"
            );
        }
        ensure!(
            self.app_url.path() == "/" && self.public_url.path() == "/",
            "App and public URLs must be origins"
        );
        ensure!(
            self.app_url.origin() != self.public_url.origin(),
            "Use separate origins for the library and shares"
        );
        if let Some(editor) = &self.drawio_url {
            ensure!(
                editor.origin() != self.app_url.origin()
                    && editor.origin() != self.public_url.origin(),
                "An external draw.io editor must have its own origin"
            );
        }
        // Public links always use the local sandbox, even if the owner chose an external editor.
        ensure!(
            self.drawio_dir.join("index.html").is_file()
                && self.drawio_dir.join("static/js/app.min.js").is_file(),
            "Missing bundled draw.io assets. Build the drawio-assets target or set DRAWIO_DIR"
        );
        ensure!(
            !self.oidc_client_secret.trim().is_empty() && !self.oidc_client_id.trim().is_empty(),
            "Missing OIDC credentials"
        );
        ensure!(
            self.web_dir.join("index.html").is_file() && self.web_dir.join("share.html").is_file(),
            "Build the frontend or set WEB_DIR"
        );
        Ok(())
    }
}

struct App {
    cfg: Config,
    store: store::Store,
    auth: auth::Auth,
    shares: share_access::ShareAccess,
}
type Shared = Arc<App>;
type ApiResult<T> = Result<T, Error>;

#[derive(Debug)]
enum Error {
    Invalid(&'static str),
    TooLarge(&'static str, usize),
    Missing,
    Conflict,
    Login,
    Locked,
    Busy,
    Internal(anyhow::Error),
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Internal(e.into())
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::Missing => (StatusCode::NOT_FOUND, "Not found"),
            Self::Invalid(msg) => (StatusCode::BAD_REQUEST, msg),
            Self::TooLarge(item, limit) => {
                return (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    format!("{item} exceeds the {limit} MiB limit."),
                )
                    .into_response();
            }
            Self::Conflict => (
                StatusCode::CONFLICT,
                "This item was changed elsewhere. Your changes have not been saved.",
            ),
            Self::Locked => (StatusCode::UNAUTHORIZED, "Share password required"),
            Self::Busy => (
                StatusCode::TOO_MANY_REQUESTS,
                "Too many attempts. Try again in a minute.",
            ),
            Self::Login => (StatusCode::UNAUTHORIZED, "Sign in again"),
            Self::Internal(e) => {
                tracing::error!(error = %e, "Request failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Could not complete the request",
                )
            }
        };
        (status, message).into_response()
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cfg = Config::parse();
    tracing::subscriber::set_global_default(logging::subscriber(cfg.log.clone(), std::io::stderr))?;
    cfg.validate()?;
    let private = TcpListener::bind(cfg.listen).await?;
    let public = TcpListener::bind(cfg.share_listen).await?;
    let app = Arc::new(App {
        store: store::Store::open(&cfg.data_dir)?,
        auth: auth::Auth::new()?,
        shares: Default::default(),
        cfg,
    });
    let (library, shares) = routes::routers(app);
    tokio::try_join!(async { axum::serve(private, library).await }, async {
        axum::serve(public, shares).await
    },)?;
    Ok(())
}

#[cfg(test)]
mod tests;
