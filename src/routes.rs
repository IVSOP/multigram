use crate::{
    ApiResult, Error, MIB, Shared,
    auth::{self, User},
    drawio, logging,
    store::*,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use tower_http::services::{ServeDir, ServeFile};
use uuid::Uuid;

pub fn routers(app: Shared) -> (Router, Router) {
    let library = Router::new()
        .route("/auth/login", get(auth::start))
        .route("/auth/callback", get(auth::callback))
        .route("/auth/logout", post(auth::logout))
        .route("/api/library", get(library))
        .route(
            "/api/diagrams",
            post(save).layer(DefaultBodyLimit::max(app.cfg.limits.request_mib() * MIB)),
        )
        .route("/api/diagrams/{id}", get(source))
        .route("/api/preview/{id}", get(preview))
        .route("/api/blueprints", post(blueprint))
        .route("/api/items/{id}/{revision}", delete(remove))
        .route("/api/links", post(share))
        .route("/api/links/{id}", delete(revoke))
        .route_service("/", ServeFile::new(app.cfg.web_dir.join("index.html")))
        .nest_service("/library", ServeDir::new(app.cfg.web_dir.join("library")))
        .nest_service(
            "/excalidraw",
            ServeDir::new(app.cfg.web_dir.join("excalidraw")),
        );
    // An owner opening a share uses this same listener. It has no write or library routes.
    let public = Router::new()
        .route_service(
            "/share/{key}",
            ServeFile::new(app.cfg.web_dir.join("share.html")),
        )
        .nest_service(
            "/editor/excalidraw/fonts",
            ServeDir::new(app.cfg.web_dir.join("excalidraw/fonts")),
        )
        .route(
            "/api/unlock",
            post(unlock).layer(DefaultBodyLimit::max(4096)),
        )
        .route("/api/share/{key}", get(public_info))
        .route("/api/share/{key}/{id}", get(public_source))
        // Apply the public origin and cache policy to unmatched requests too,
        // even after merging the editor's static asset router.
        .fallback(|| async { StatusCode::NOT_FOUND });
    let common = |r: Router<Shared>, frames: String, origin: &url::Url| {
        r.route("/healthz", get(|| async { "ok" }))
            .nest_service("/assets", ServeDir::new(app.cfg.web_dir.join("assets")))
            .layer(middleware::from_fn_with_state(
                (origin.origin().ascii_serialization(), frames),
                headers,
            ))
            .with_state(app.clone())
    };
    let library = match &app.cfg.drawio_url {
        Some(url) => common(
            library,
            url.origin().ascii_serialization(),
            &app.cfg.app_url,
        ),
        None => common(library, "'self'".into(), &app.cfg.app_url)
            .merge(drawio::router(&app, drawio::Scope::Library)),
    };
    // Authenticated by the provider's signed logout token, never browser
    // cookies. Keep it outside the browser Origin check on the private port.
    let library = library.route(
        "/auth/backchannel-logout",
        post(auth::backchannel::logout)
            .layer(DefaultBodyLimit::max(16 * 1024))
            .with_state(app.clone()),
    );
    (
        logging::requests(library, "private"),
        logging::requests(
            common(
                public,
                format!("{}editor/drawio/editor", app.cfg.public_url),
                &app.cfg.public_url,
            )
            .merge(drawio::router(&app, drawio::Scope::Share)),
            "public",
        ),
    )
}

async fn headers(
    State((origin, frames)): State<(String, String)>,
    req: Request,
    next: Next,
) -> Response {
    if !req.method().is_safe()
        && req
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            != Some(origin.as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "x-robots-tag",
        HeaderValue::from_static("noindex, nofollow"),
    );
    h.insert(header::CONTENT_SECURITY_POLICY,format!("default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; frame-src {frames}").parse().unwrap());
    res
}

async fn disk<T: Send + 'static>(
    app: Shared,
    f: impl FnOnce(&Store) -> ApiResult<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(move || f(&app.store))
        .await
        .map_err(|e| Error::Internal(e.into()))?
}

async fn library(State(app): State<Shared>, user: User) -> ApiResult<Json<Value>> {
    let lib = disk(app.clone(), move |s| {
        s.read(|c| Ok(c.users.get(&user.id).cloned().unwrap_or_default()))
    })
    .await?;
    Ok(Json(json!({
        "user": user.name,
        "drawio": app.cfg.drawio_url.as_ref().map_or(drawio::PATH, |url| url.as_str()),
        "maxDiagramMiB": app.cfg.limits.max_diagram_mib,
        "library": lib,
    })))
}
async fn save(
    State(app): State<Shared>,
    user: User,
    Json(input): Json<Save>,
) -> ApiResult<Json<Diagram>> {
    let limits = app.cfg.limits;
    disk(app, move |s| s.save(&user.id, input, limits))
        .await
        .map(Json)
}

async fn source(
    State(app): State<Shared>,
    user: User,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    disk(app, move |s| {
        s.read(|c| {
            let d = c.users.get(&user.id).ok_or(Error::Missing)?.diagram(id)?;
            let text =
                String::from_utf8(s.file(d, false)?).map_err(|e| Error::Internal(e.into()))?;
            Ok(Json(json!({"diagram":d,"source":text})))
        })
    })
    .await
}

fn image(bytes: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, "image/png")], bytes).into_response()
}
async fn preview(
    State(app): State<Shared>,
    user: User,
    Path(id): Path<Uuid>,
) -> ApiResult<Response> {
    disk(app, move |s| {
        s.read(|c| {
            s.file(
                c.users.get(&user.id).ok_or(Error::Missing)?.diagram(id)?,
                true,
            )
        })
    })
    .await
    .map(image)
}

#[derive(Deserialize)]
struct AlbumInput {
    id: Option<Uuid>,
    title: String,
    members: Vec<Uuid>,
    revision: u64,
}
async fn blueprint(
    State(app): State<Shared>,
    user: User,
    Json(input): Json<AlbumInput>,
) -> ApiResult<Json<Blueprint>> {
    let AlbumInput {
        id,
        title,
        members,
        revision,
    } = input;
    let title = clean(title)?;
    disk(app, move |s| {
        s.change(|c| {
            let lib = c.users.entry(user.id).or_default();
            let current = match id {
                Some(id) => lib.group(id)?.revision,
                None => 0,
            };
            if current != revision {
                return Err(Error::Conflict);
            }
            let owned: HashSet<_> = lib.diagrams.iter().map(|d| d.id).collect();
            if members.iter().any(|id| !owned.contains(id))
                || members.iter().collect::<HashSet<_>>().len() != members.len()
            {
                return Err(Error::Invalid("Invalid blueprint members"));
            }
            let group = Blueprint {
                id: id.unwrap_or_else(Uuid::new_v4),
                title,
                members,
                revision: current + 1,
                updated: now(),
            };
            lib.blueprints.retain(|b| b.id != group.id);
            lib.blueprints.insert(0, group.clone());
            Ok(Json(group))
        })
    })
    .await
}
async fn remove(
    State(app): State<Shared>,
    user: User,
    Path((id, revision)): Path<(Uuid, u64)>,
) -> ApiResult<StatusCode> {
    disk(app, move |s| {
        let old = s.change(|c| {
            let lib = c.users.get_mut(&user.id).ok_or(Error::Missing)?;
            let diagram = lib.diagram(id).ok().cloned();
            if let Some(d) = &diagram {
                if d.revision != revision {
                    return Err(Error::Conflict);
                }
                lib.diagrams.retain(|d| d.id != id);
                for b in lib
                    .blueprints
                    .iter_mut()
                    .filter(|b| b.members.contains(&id))
                {
                    b.members.retain(|m| *m != id);
                    b.revision += 1;
                    b.updated = now();
                }
            } else {
                if lib.group(id)?.revision != revision {
                    return Err(Error::Conflict);
                }
                lib.blueprints.retain(|b| b.id != id);
            }
            let links: Vec<_> = lib
                .links
                .iter()
                .filter(|l| l.target == id)
                .map(|l| l.id)
                .collect();
            for link in links {
                c.revoke(&user.id, link)?;
            }
            Ok(diagram)
        })?;
        if let Some(d) = old {
            s.discard(&d)
        }
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[derive(Deserialize)]
struct ShareInput {
    target: Uuid,
    #[serde(default, rename = "includeSource")]
    include_source: bool,
    expires: Option<u64>,
    password: Option<String>,
    #[serde(default)]
    description: String,
}
async fn share(
    State(app): State<Shared>,
    user: User,
    Json(input): Json<ShareInput>,
) -> ApiResult<Json<Value>> {
    // Old tabs still advertise a preview. Require the new sharing contract.
    if !input.include_source {
        return Err(Error::Invalid(
            "Reload Multigram to share the original file.",
        ));
    }
    let url = app.cfg.public_url.clone();
    let description = input.description.trim().to_owned();
    if description.chars().count() > 500 {
        return Err(Error::Invalid(
            "Use up to 500 characters for the description",
        ));
    }
    disk(app, move |s| {
        let hash = input
            .password
            .map(crate::share_access::hash_password)
            .transpose()?;
        s.change(|c| {
            if input.expires.is_some_and(|t| t <= now()) {
                return Err(Error::Invalid("Choose a future expiry"));
            }
            let lib = c.users.get_mut(&user.id).ok_or(Error::Missing)?;
            lib.selection(input.target)?;
            let key = secret();
            let link = Link {
                id: Uuid::new_v4(),
                target: input.target,
                created: now(),
                expires: input.expires,
                description,
                protected: hash.is_some(),
                include_source: true,
            };
            c.grants.insert(digest(&key), Grant(user.id, link.id, hash));
            lib.links.insert(0, link.clone());
            Ok(Json(json!({"url":format!("{url}share/{key}"),"link":link})))
        })
    })
    .await
}
async fn revoke(
    State(app): State<Shared>,
    user: User,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    disk(app, move |s| s.change(|c| c.revoke(&user.id, id))).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct UnlockInput {
    key: String,
    password: String,
}

async fn unlock(
    State(app): State<Shared>,
    Json(input): Json<UnlockInput>,
) -> ApiResult<Json<Value>> {
    let token = tokio::task::spawn_blocking(move || {
        app.shares.unlock(&app.store, &input.key, &input.password)
    })
    .await
    .map_err(|e| Error::Internal(e.into()))??;
    Ok(Json(json!({"access": token})))
}

async fn public_info(
    State(app): State<Shared>,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let session = app.shares.session(&headers);
    disk(app, move |s| {
        s.read(|c| {
            let (link, title, items) = c.shared(&key, session)?;
            let diagrams: Vec<_> = items
                .iter()
                .map(|d| json!({"id": d.id, "title": d.title, "kind": d.kind}))
                .collect();
            let mut info = json!({"title": title, "diagrams": diagrams});
            if !link.description.is_empty() {
                info["description"] = json!(link.description);
            }
            Ok(Json(info))
        })
    })
    .await
}

async fn public_source(
    State(app): State<Shared>,
    Path((key, id)): Path<(String, Uuid)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let session = app.shares.session(&headers);
    disk(app, move |s| {
        s.read(|c| {
            let (_, _, items) = c.shared(&key, session)?;
            let diagram = items
                .into_iter()
                .find(|d| d.id == id)
                .ok_or(Error::Missing)?;
            s.file(diagram, false)
        })
    })
    .await
    .map(|source| {
        // Imported XML or text must never be treated as an active document.
        (
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CONTENT_DISPOSITION, "attachment"),
            ],
            source,
        )
            .into_response()
    })
}
