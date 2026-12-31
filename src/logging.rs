use axum::{
    Router,
    extract::{MatchedPath, Request},
    response::Response,
};
use std::time::Duration;
use tower_http::trace::TraceLayer;
use tracing::{Span, Subscriber};
use tracing_subscriber::{
    filter::{Targets, filter_fn},
    fmt::{self, MakeWriter},
    prelude::*,
};

pub fn subscriber(
    targets: Targets,
    writer: impl for<'a> MakeWriter<'a> + Send + Sync + 'static,
) -> impl Subscriber + Send + Sync {
    tracing_subscriber::registry()
        .with(fmt::layer().with_writer(writer))
        .with(filter_fn(move |meta| {
            // Keep request context at warn/error, and exclude dependency logs
            // that may include raw URLs even when RUST_LOG=trace.
            meta.target().starts_with("multigram")
                && (meta.is_span() || targets.would_enable(meta.target(), meta.level()))
        }))
}

pub fn requests(router: Router, listener: &'static str) -> Router {
    router.layer(
        TraceLayer::new_for_http()
            .make_span_with(move |req: &Request| {
                // Never fall back to the URI. It can contain a share key or OIDC code.
                let route = req
                    .extensions()
                    .get::<MatchedPath>()
                    .map_or("unmatched", MatchedPath::as_str);
                let method = req.method();
                if route == "/healthz" {
                    tracing::debug_span!("health", %listener, %method, %route)
                } else {
                    tracing::info_span!("request", %listener, %method, %route)
                }
            })
            .on_request(())
            .on_response(response)
            .on_failure(()),
    )
}

fn response(res: &Response, latency: Duration, span: &Span) {
    let status = res.status().as_u16();
    let latency_ms = latency.as_micros() as f64 / 1000.0;
    if res.status().is_server_error() {
        tracing::error!(status, latency_ms, "response");
    } else if res.status().is_client_error() {
        tracing::warn!(status, latency_ms, "response");
    } else if span.metadata().is_some_and(|m| m.name() == "health") {
        tracing::debug!(status, latency_ms, "response");
    } else {
        tracing::info!(status, latency_ms, "response");
    }
}
