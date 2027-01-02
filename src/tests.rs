use super::*;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::Request,
};
use base64::prelude::*;
use serde_json::{Value, json};
use tempfile::tempdir;
use tower::ServiceExt;

mod oidc;

fn setup(dir: &std::path::Path) -> (Router, Router, Shared) {
    setup_with_args(dir, &[])
}

fn setup_with_args(dir: &std::path::Path, args: &[&str]) -> (Router, Router, Shared) {
    setup_with_issuer(dir, args, "https://issuer.test/")
}

fn setup_with_issuer(
    dir: &std::path::Path,
    args: &[&str],
    issuer: &str,
) -> (Router, Router, Shared) {
    let cfg = Config::parse_from(
        [
            "multigram",
            "--app-url",
            "https://library.test",
            "--public-url",
            "https://view.test",
            "--drawio-dir",
            dir.to_str().unwrap(),
            "--oidc-issuer",
            issuer,
            "--oidc-client-id",
            "test",
            "--oidc-client-secret",
            "fixture",
        ]
        .into_iter()
        .chain(args.iter().copied()),
    );
    cfg.limits.validate().unwrap();
    let state = Arc::new(App {
        cfg,
        store: store::Store::open(dir).unwrap(),
        auth: auth::Auth::new().unwrap(),
        shares: Default::default(),
    });
    for user in ["alice", "bob"] {
        state.auth.sessions.insert(
            user.into(),
            auth::Session {
                user: auth::User {
                    id: user.into(),
                    name: user.into(),
                },
                provider_sid: None,
                logout_url: None,
            },
        );
    }
    let (a, b) = routes::routers(state.clone());
    (a, b, state)
}

async fn call(
    router: &Router,
    user: &str,
    method: &str,
    path: &str,
    data: Value,
    status: u16,
) -> Value {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("origin", "https://library.test")
        .header("cookie", format!("multigram_session={user}"))
        .header("content-type", "application/json")
        .body(Body::from(data.to_string()))
        .unwrap();
    let r = router.clone().oneshot(request).await.unwrap();
    let got = r.status().as_u16();
    let bytes = to_bytes(r.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(
        got,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&bytes)
    );
    if bytes.starts_with(b"\x89PNG") {
        assert!(!bytes.windows(7).any(|w| w == b"private"));
        return json!("png");
    }
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}
async fn get(r: &Router, user: &str, path: &str, status: u16) -> Value {
    call(r, user, "GET", path, Value::Null, status).await
}

fn input() -> Value {
    let mut png = Vec::new();
    let mut enc = png::Encoder::new(&mut png, 1, 1);
    enc.add_text_chunk("private".into(), "hidden".into())
        .unwrap();
    enc.write_header().unwrap().write_image_data(&[40]).unwrap();
    json!({"title":"Flow","kind":"mermaid","source":"flowchart LR\nA-->B","revision":0,"preview":BASE64_STANDARD.encode(png)})
}
async fn create(r: &Router) -> String {
    call(r, "alice", "POST", "/api/diagrams", input(), 200).await["id"]
        .as_str()
        .unwrap()
        .into()
}
async fn link(r: &Router, target: &str) -> (String, String) {
    let data = call(
        r,
        "alice",
        "POST",
        "/api/links",
        json!({"includeSource":true,"target":target}),
        200,
    )
    .await;
    (
        data["url"]
            .as_str()
            .unwrap()
            .replace("https://view.test/", "/api/"),
        data["link"]["id"].as_str().unwrap().into(),
    )
}

fn capture_logs(log: &tempfile::NamedTempFile, level: &str) -> tracing::subscriber::DefaultGuard {
    // Callsite interest is shared across threads. Register a fallback so parallel
    // tests without a local subscriber cannot disable the events we capture.
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        tracing::subscriber::set_global_default(tracing::subscriber::NoSubscriber::default())
            .unwrap();
    });
    let writer = Arc::new(log.as_file().try_clone().unwrap());
    tracing::subscriber::set_default(logging::subscriber(level.parse().unwrap(), writer))
}

#[tokio::test]
async fn request_logs_keep_route_context_without_exposing_credentials() {
    let dir = tempdir().unwrap();
    let (app, public, _) = setup(dir.path());
    let log = tempfile::NamedTempFile::new().unwrap();
    let _guard = capture_logs(&log, "trace");

    get(&app, "alice", "/api/library", 200).await;
    get(
        &app,
        "secret-cookie",
        "/auth/callback?code=secret-code&state=secret-state",
        401,
    )
    .await;
    get(&public, "", "/api/share/secret-key", 404).await;
    guest(
        &public,
        "/api/unlock",
        Some(json!({"key":"secret-key", "password":"secret-password"})),
        "secret-access",
        404,
    )
    .await;
    get(&public, "", "/unknown/secret-path", 404).await;
    get(&app, "", "/healthz", 200).await;

    let logs = std::fs::read_to_string(log.path()).unwrap();
    assert!(!logs.contains("secret-"));
    assert!(
        logs.lines().any(|line| line.contains("method=POST")
            && line.contains("route=/api/unlock")
            && line.contains("status=404")),
        "{logs}"
    );
    for (level, listener, route, status) in [
        ("INFO", "private", "/api/library", 200),
        ("WARN", "private", "/auth/callback", 401),
        ("WARN", "public", "/api/share/{key}", 404),
        ("WARN", "public", "unmatched", 404),
        ("DEBUG", "private", "/healthz", 200),
    ] {
        assert!(
            logs.lines().any(|line| {
                line.contains(level)
                    && line.contains(&format!("listener={listener}"))
                    && line.contains("method=GET")
                    && line.contains(&format!("route={route}"))
                    && line.contains(&format!("status={status}"))
                    && line.contains("latency_ms=")
            }),
            "{logs}"
        );
    }
}

#[tokio::test]
async fn warning_filter_keeps_route_context_for_errors() {
    let log = tempfile::NamedTempFile::new().unwrap();
    let _guard = capture_logs(&log, "warn");
    let router = Router::new()
        .route("/ok", axum::routing::get(|| async { "ok" }))
        .route(
            "/failed",
            axum::routing::get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
        );
    let app = logging::requests(router, "private");
    get(&app, "", "/ok", 200).await;
    get(&app, "", "/failed", 500).await;

    let logs = std::fs::read_to_string(log.path()).unwrap();
    assert_eq!(logs.lines().count(), 1, "{logs}");
    assert!(
        logs.contains("ERROR") && logs.contains("route=/failed") && logs.contains("status=500")
    );
}

#[tokio::test]
async fn users_are_isolated_and_the_public_listener_has_no_owner_routes() {
    let dir = tempdir().unwrap();
    let (app, public, _) = setup(dir.path());
    let id = create(&app).await;
    let path = format!("/api/diagrams/{id}");
    get(&app, "", "/api/library", 401).await;
    assert_eq!(
        get(&app, "bob", "/api/library", 200).await["library"]["diagrams"],
        json!([])
    );
    get(&app, "bob", &path, 404).await;
    get(&app, "bob", &format!("/api/preview/{id}"), 404).await;
    call(
        &app,
        "bob",
        "POST",
        "/api/links",
        json!({"includeSource":true,"target":id}),
        404,
    )
    .await;
    call(
        &app,
        "bob",
        "POST",
        "/api/blueprints",
        json!({"title":"B","revision":0,"members":[id]}),
        400,
    )
    .await;
    call(
        &app,
        "bob",
        "DELETE",
        &format!("/api/items/{id}/1"),
        Value::Null,
        404,
    )
    .await;
    for url in [&path[..], "/auth/login", "/api/library"] {
        get(&public, "alice", url, 404).await;
    }
    call(&public, "alice", "POST", "/api/diagrams", input(), 403).await;
    let req = Request::post("/auth/logout")
        .header("origin", "https://other.test")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.oneshot(req).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn edits_serialize_and_survive_a_restart() {
    let dir = tempdir().unwrap();
    let (app, public, state) = setup(dir.path());
    assert!(store::Store::open(dir.path()).is_err());
    let id = create(&app).await;
    let (path, _) = link(&app, &id).await;
    let update = |source: &str| {
        let mut i = input();
        i["id"] = json!(id);
        i["revision"] = json!(1);
        i["source"] = json!(source);
        serde_json::from_value(i).unwrap()
    };
    let a = update("A");
    let b = update("B");
    let (x, y) = std::thread::scope(|s| {
        let t = s.spawn(|| state.store.save("alice", a, state.cfg.limits));
        let y = state.store.save("alice", b, state.cfg.limits);
        (t.join().unwrap(), y)
    });
    let winner = match (x, y) {
        (Ok(_), Err(Error::Conflict)) => "A",
        (Err(Error::Conflict), Ok(_)) => "B",
        _ => panic!("expected exactly one writer"),
    };
    call(
        &app,
        "alice",
        "DELETE",
        &format!("/api/items/{id}/1"),
        Value::Null,
        409,
    )
    .await;
    drop((app, public, state));
    let (app, public, _) = setup(dir.path());
    let result = get(&app, "alice", &format!("/api/diagrams/{id}"), 200).await;
    assert_eq!(result["source"], winner);
    assert_eq!(result["diagram"]["revision"], 2);
    get(&public, "", &path, 200).await;
    assert_eq!(
        std::fs::read_dir(dir.path().join("diagrams"))
            .unwrap()
            .count(),
        2
    );
}

#[tokio::test]
async fn links_are_scoped_revocable_and_expire_on_every_request() {
    let dir = tempdir().unwrap();
    let (app, public, state) = setup(dir.path());
    let id = create(&app).await;
    let other = create(&app).await;
    let (path, link_id) = link(&app, &id).await;
    let view = get(&public, "", &path, 200).await;
    assert_eq!(
        view,
        json!({"title":"Flow","diagrams":[{"id":id,"title":"Flow","kind":"mermaid"}]})
    );
    let source = format!("{path}/{id}");
    assert_eq!(
        guest(&public, &source, None, "", 200).await,
        b"flowchart LR\nA-->B"
    );
    get(&public, "", &format!("{path}/{other}"), 404).await;
    call(&public, "", "POST", &path, input(), 403).await;
    let revoke = format!("/api/links/{link_id}");
    call(&app, "bob", "DELETE", &revoke, Value::Null, 404).await;
    call(&app, "alice", "DELETE", &revoke, Value::Null, 204).await;
    get(&public, "", &source, 404).await;
    get(&public, "", &path, 404).await;
    call(
        &app,
        "alice",
        "POST",
        "/api/links",
        json!({"includeSource":true,"target":id,"expires":1}),
        400,
    )
    .await;
    let (path, _) = link(&app, &id).await;
    state
        .store
        .change(|c| {
            c.users.get_mut("alice").unwrap().links[0].expires = Some(store::now());
            Ok(())
        })
        .unwrap();
    get(&public, "", &path, 404).await;
    get(&public, "", &format!("{path}/{id}"), 404).await;
}

#[tokio::test]
async fn blueprint_links_follow_membership_but_never_own_the_files() {
    let dir = tempdir().unwrap();
    let (app, public, _) = setup(dir.path());
    let id = create(&app).await;
    let group = call(
        &app,
        "alice",
        "POST",
        "/api/blueprints",
        json!({"title":"B","members":[id],"revision":0}),
        200,
    )
    .await;
    let group_id = group["id"].as_str().unwrap();
    let (path, _) = link(&app, group_id).await;
    get(&public, "", &format!("{path}/{id}"), 200).await;
    let mut next = group.clone();
    next["members"] = json!([]);
    call(&app, "alice", "POST", "/api/blueprints", next, 200).await;
    call(&app, "alice", "POST", "/api/blueprints", group.clone(), 409).await;
    get(&public, "", &format!("{path}/{id}"), 404).await;
    call(
        &app,
        "alice",
        "DELETE",
        &format!("/api/items/{group_id}/2"),
        Value::Null,
        204,
    )
    .await;
    get(&public, "", &path, 404).await;
    get(&app, "alice", &format!("/api/diagrams/{id}"), 200).await;
}

#[test]
fn save_request_budget_scales_and_invalid_limits_are_rejected() {
    let mut limits = Limits {
        max_diagram_mib: 80,
        max_preview_mib: 32,
        max_save_request_mib: None,
    };
    limits.validate().unwrap();
    assert_eq!(limits.request_mib(), 224);
    limits.max_save_request_mib = Some(128);
    assert_eq!(limits.request_mib(), 128);
    limits.max_save_request_mib = Some(80);
    assert!(limits.validate().is_err());
    limits.max_save_request_mib = None;
    limits.max_preview_mib = 0;
    assert!(limits.validate().is_err());
    limits.max_preview_mib = 32;
    limits.max_diagram_mib = usize::MAX;
    assert!(limits.validate().is_err());
}

#[tokio::test]
async fn configured_limits_apply_to_imports_sources_pixels_and_save_bodies() {
    let dir = tempdir().unwrap();
    let (app, _, _) = setup_with_args(
        dir.path(),
        &[
            "--max-diagram-mib",
            "1",
            "--max-preview-mib",
            "1",
            "--max-save-request-mib",
            "3",
        ],
    );
    assert_eq!(
        get(&app, "alice", "/api/library", 200).await["maxDiagramMiB"],
        1
    );

    // Check UTF-8 bytes, including the exact boundary, independently of JSON size.
    let mut doc = input();
    doc["source"] = Value::String("é".repeat(MIB / 2));
    call(&app, "alice", "POST", "/api/diagrams", doc.clone(), 200).await;
    doc["source"] = Value::String("a".repeat(MIB + 1));
    call(&app, "alice", "POST", "/api/diagrams", doc, 413).await;

    // A solid grayscale image has a small PNG even when its pixels exceed the cap.
    for (height, status) in [(1024, 200), (1025, 413)] {
        let mut png = Vec::new();
        png::Encoder::new(&mut png, 1024, height)
            .write_header()
            .unwrap()
            .write_image_data(&vec![0; 1024 * height as usize])
            .unwrap();
        let mut doc = input();
        doc["preview"] = Value::String(BASE64_STANDARD.encode(png));
        call(&app, "alice", "POST", "/api/diagrams", doc, status).await;
    }

    let mut doc = input();
    doc["padding"] = Value::String("x".repeat(3 * MIB));
    call(&app, "alice", "POST", "/api/diagrams", doc, 413).await;
    assert_eq!(
        get(&app, "alice", "/api/library", 200).await["library"]["diagrams"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn library_drawio_requires_a_signed_in_iframe_and_is_absent_from_shares() {
    let dir = tempdir().unwrap();
    let assets = dir.path().join("static/js");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(dir.path().join("index.html"), "editor").unwrap();
    std::fs::write(assets.join("app.min.js"), "script").unwrap();
    let hash = format!("'sha256-{}'", BASE64_STANDARD.encode([0u8; 32]));
    std::fs::write(dir.path().join("script-hashes"), &hash).unwrap();
    let (library, public, _) = setup(dir.path());
    assert_eq!(
        get(&library, "alice", "/api/library", 200).await["drawio"],
        drawio::PATH
    );
    get(&library, "alice", drawio::PATH, 404).await;
    get(&library, "alice", "/drawio/index.html", 404).await;
    get(&public, "alice", "/drawio/js/app.min.js", 404).await;

    let frame = |user: &str| {
        Request::get(drawio::PATH)
            .header("sec-fetch-dest", "iframe")
            .header("cookie", format!("multigram_session={user}"))
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        library.clone().oneshot(frame("")).await.unwrap().status(),
        401
    );
    assert_eq!(public.oneshot(frame("alice")).await.unwrap().status(), 404);
    let response = library.clone().oneshot(frame("alice")).await.unwrap();
    assert_eq!(response.status(), 200);
    let csp = response.headers()["content-security-policy"]
        .to_str()
        .unwrap();
    assert!(csp.contains("sandbox allow-scripts") && !csp.contains("allow-same-origin"));
    let script_policy = csp
        .split(';')
        .find(|s| s.trim().starts_with("script-src "))
        .unwrap();
    assert!(script_policy.contains(&hash));
    assert!(!script_policy.contains("'unsafe-inline'"));
    assert!(csp.contains("frame-ancestors 'self'"));
    assert!(
        !response
            .headers()
            .contains_key("access-control-allow-origin")
    );
    assert_eq!(to_bytes(response.into_body(), 100).await.unwrap(), "editor");

    let asset = library
        .oneshot(
            Request::get("/drawio/js/app.min.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset.status(), 200);
    assert_eq!(asset.headers()["access-control-allow-origin"], "*");
}

#[tokio::test]
async fn external_editor_override_replaces_the_bundled_route() {
    let dir = tempdir().unwrap();
    let url = "https://editor.test/embedded/";
    let (library, _, _) = setup_with_args(dir.path(), &["--drawio-url", url]);
    assert_eq!(
        get(&library, "alice", "/api/library", 200).await["drawio"],
        url
    );
    get(&library, "", drawio::PATH, 404).await;
    let response = library
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert!(
        response.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-src https://editor.test")
    );
}

async fn guest(
    router: &Router,
    path: &str,
    body: Option<Value>,
    access: &str,
    status: u16,
) -> Vec<u8> {
    let req = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(path)
        .header("origin", "https://view.test")
        .header("content-type", "application/json")
        .header("x-share-access", access)
        .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
        .unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status().as_u16(), status, "{path}");
    to_bytes(res.into_body(), 1024 * 1024)
        .await
        .unwrap()
        .to_vec()
}

#[tokio::test]
async fn password_covers_info_and_source_and_is_bound_to_one_live_link() {
    let dir = tempdir().unwrap();
    let (app, public, state) = setup(dir.path());
    let id = create(&app).await;
    let input = json!({"includeSource":true,"target":id,"password":"demo password","description":"  First review  "});
    let share = call(&app, "alice", "POST", "/api/links", input.clone(), 200).await;
    let second = call(&app, "alice", "POST", "/api/links", input, 200).await;
    assert_eq!(share["link"]["protected"], true);
    assert_eq!(share["link"]["description"], "First review");
    for data in [&share, &get(&app, "alice", "/api/library", 200).await] {
        assert!(!data.to_string().contains("demo password"));
        assert!(!data.to_string().contains("argon2"));
    }
    let key = share["url"].as_str().unwrap().rsplit('/').next().unwrap();
    let info = format!("/api/share/{key}");
    let other = second["url"]
        .as_str()
        .unwrap()
        .replace("https://view.test/", "/api/");
    let source = format!("{info}/{id}");
    let disk = std::fs::read_to_string(dir.path().join("catalog.json")).unwrap();
    assert!(disk.contains("$argon2id$"));
    assert!(!disk.contains(key) && !disk.contains("demo password"));
    let body = json!({"key":key, "password":"demo password"});
    guest(&public, &info, None, "", 401).await;
    guest(&public, &source, None, "", 401).await;
    guest(&public, &info, None, "invalid", 401).await;
    guest(
        &public,
        "/api/unlock",
        Some(json!({"key":key, "password":"x".repeat(4096)})),
        "",
        413,
    )
    .await;
    guest(&public, "/api/diagrams", Some(json!({})), "", 404).await;
    guest(&public, &info, Some(json!({})), "", 405).await;
    call(&public, "", "POST", "/api/unlock", body.clone(), 403).await;
    guest(
        &public,
        "/api/unlock",
        Some(json!({"key":key,"password":"wrong"})),
        "",
        401,
    )
    .await;
    let response = guest(&public, "/api/unlock", Some(body.clone()), "", 200).await;
    let token: Value = serde_json::from_slice(&response).unwrap();
    let token = token["access"].as_str().unwrap();
    let data = guest(&public, &info, None, token, 200).await;
    let data: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(data["description"], "First review");
    assert_eq!(
        guest(&public, &source, None, token, 200).await,
        b"flowchart LR\nA-->B"
    );
    guest(&public, &other, None, token, 401).await;
    guest(&public, &format!("{other}/{id}"), None, token, 401).await;
    drop((app, public, state));
    let (app, public, _) = setup(dir.path());
    guest(&public, &info, None, token, 401).await;
    let response = guest(&public, "/api/unlock", Some(body.clone()), "", 200).await;
    let token: Value = serde_json::from_slice(&response).unwrap();
    let token = token["access"].as_str().unwrap();
    let revoke = format!("/api/links/{}", share["link"]["id"].as_str().unwrap());
    call(&app, "alice", "DELETE", &revoke, Value::Null, 204).await;
    guest(&public, &info, None, token, 404).await;
    guest(&public, &source, None, token, 404).await;
    guest(&public, "/api/unlock", Some(body), "", 404).await;
}

#[test]
fn old_links_deserialize_without_source_permission() {
    let id = uuid::Uuid::new_v4();
    let old = json!(["alice", id]);
    let grant: store::Grant = serde_json::from_value(old.clone()).unwrap();
    assert!(grant.2.is_none());
    assert_eq!(serde_json::to_value(grant).unwrap(), old);
    let link: store::Link =
        serde_json::from_value(json!({"id":id,"target":id,"expires":null,"created":42})).unwrap();
    assert!(!link.protected);
    assert!(!link.include_source);
    assert_eq!(link.description, "");
}

#[test]
fn older_servers_cannot_serve_a_protected_grant_as_an_open_link() {
    let grant = store::Grant("alice".into(), uuid::Uuid::new_v4(), Some("hash".into()));
    let serialized = serde_json::to_string(&grant).unwrap();
    // The old two-field representation would expose the link without a password.
    assert!(serde_json::from_str::<(String, uuid::Uuid)>(&serialized).is_err());
}

#[tokio::test]
async fn password_limits_and_expiry_apply_to_blueprints() {
    let dir = tempdir().unwrap();
    let (app, public, state) = setup(dir.path());
    let id = create(&app).await;
    let group = call(
        &app,
        "alice",
        "POST",
        "/api/blueprints",
        json!({"title":"Set","members":[id],"revision":0}),
        200,
    )
    .await;
    for data in [
        json!({"includeSource":true,"target":id,"password":"   "}),
        json!({"includeSource":true,"target":id,"password":"x".repeat(257)}),
        json!({"includeSource":true,"target":id,"description":"x".repeat(501)}),
    ] {
        call(&app, "alice", "POST", "/api/links", data, 400).await;
    }
    let share = call(
        &app,
        "alice",
        "POST",
        "/api/links",
        json!({"includeSource":true,"target":group["id"], "password":"password","expires":store::now()+1000}),
        200,
    )
    .await;
    let key = share["url"].as_str().unwrap().rsplit('/').next().unwrap();
    let source = format!("/api/share/{key}/{id}");
    let body = json!({"key":key,"password":"password"});
    let response = guest(&public, "/api/unlock", Some(body.clone()), "", 200).await;
    let token: Value = serde_json::from_slice(&response).unwrap();
    let token = token["access"].as_str().unwrap();
    guest(&public, &source, None, token, 200).await;
    for _ in 0..8 {
        guest(
            &public,
            "/api/unlock",
            Some(json!({"key":key,"password":"no"})),
            "",
            401,
        )
        .await;
    }
    guest(&public, "/api/unlock", Some(body.clone()), "", 429).await;
    state
        .store
        .change(|c| {
            c.users.get_mut("alice").unwrap().links[0].expires = Some(store::now());
            Ok(())
        })
        .unwrap();
    guest(&public, &source, None, token, 404).await;
    guest(&public, "/api/unlock", Some(body), "", 404).await;
}

#[tokio::test]
async fn retired_previews_never_grant_source_access_or_remove_library_content() {
    let dir = tempdir().unwrap();
    let (app, public, state) = setup(dir.path());
    let id = create(&app).await;
    let group = call(
        &app,
        "alice",
        "POST",
        "/api/blueprints",
        json!({"title":"Design","members":[id],"revision":0}),
        200,
    )
    .await;
    // Old clients that only offered PNGs must refresh before creating a link.
    call(
        &app,
        "alice",
        "POST",
        "/api/links",
        json!({"target":id}),
        400,
    )
    .await;
    let (old, _) = link(&app, &id).await;
    let (locked, _) = link(&app, group["id"].as_str().unwrap()).await;
    let (new, new_id) = link(&app, &id).await;
    drop((app, public, state));

    let catalog = dir.path().join("catalog.json");
    let mut data: Value = serde_json::from_slice(&std::fs::read(&catalog).unwrap()).unwrap();
    let key = locked.rsplit('/').next().unwrap();
    data["grants"][store::digest(key)]
        .as_array_mut()
        .unwrap()
        .push(json!("legacy hash"));
    let owner = &mut data["users"]["alice"];
    owner["links"][1]["protected"] = json!(true);
    for link in &mut owner["links"].as_array_mut().unwrap()[1..] {
        link.as_object_mut().unwrap().remove("includeSource");
    }
    std::fs::write(&catalog, serde_json::to_vec(&data).unwrap()).unwrap();
    for _ in 0..2 {
        let (app, public, _) = setup(dir.path());
        for path in [&old, &locked] {
            guest(&public, path, None, "", 404).await;
            guest(&public, &format!("{path}/{id}"), None, "", 404).await;
        }
        let lib = get(&app, "alice", "/api/library", 200).await;
        let lib = &lib["library"];
        assert_eq!(lib["links"].as_array().unwrap().len(), 1);
        assert_eq!(lib["links"][0]["id"], new_id);
        assert_eq!(lib["blueprints"][0], group);
        assert_eq!(lib["diagrams"], data["users"]["alice"]["diagrams"]);
        assert_eq!(
            get(&app, "alice", &format!("/api/preview/{id}"), 200).await,
            "png"
        );
        assert_eq!(
            guest(&public, &format!("{new}/{id}"), None, "", 200).await,
            b"flowchart LR\nA-->B"
        );
        let saved: Value = serde_json::from_slice(&std::fs::read(&catalog).unwrap()).unwrap();
        assert_eq!(saved["grants"].as_object().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn even_the_owner_cannot_write_from_a_shared_page() {
    let dir = tempdir().unwrap();
    let (app, public, _) = setup(dir.path());
    let id = create(&app).await;
    let (path, _) = link(&app, &id).await;
    let source = format!("{path}/{id}");
    let res = public
        .clone()
        .oneshot(Request::get(&source).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.headers()["content-type"], "application/octet-stream");
    assert_eq!(res.headers()["content-disposition"], "attachment");
    assert_eq!(res.headers()["x-content-type-options"], "nosniff");
    assert_eq!(res.headers()["cache-control"], "private, no-store");
    let mut update = input();
    update["id"] = json!(id);
    update["revision"] = json!(1);
    update["source"] = json!("changed");
    for (router, url, expected) in [
        (&public, source.as_str(), 405),
        (&public, "/api/diagrams", 404),
        (&app, "/api/diagrams", 403),
    ] {
        let req = Request::post(url)
            .header("origin", "https://view.test")
            .header("cookie", "multigram_session=alice")
            .header("content-type", "application/json")
            .body(Body::from(update.to_string()))
            .unwrap();
        assert_eq!(
            router.clone().oneshot(req).await.unwrap().status().as_u16(),
            expected
        );
    }
    let file = get(&app, "alice", &format!("/api/diagrams/{id}"), 200).await;
    assert_eq!(file["diagram"]["revision"], 1);
    assert_eq!(file["source"], input()["source"]);
}

#[tokio::test]
async fn shares_use_the_bundled_sandbox_and_never_serve_the_owner_entry() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for subdir in ["static/js", "library", "excalidraw/fonts"] {
        std::fs::create_dir_all(root.join(subdir)).unwrap();
    }
    for (file, body) in [
        ("index.html", "owner"),
        ("share.html", "share"),
        ("static/js/app.min.js", "script"),
        ("library/app.js", "library"),
        ("excalidraw/fonts/test.woff2", "font"),
    ] {
        std::fs::write(root.join(file), body).unwrap();
    }
    let dir_arg = root.to_str().unwrap();
    let (library, public, _) = setup_with_args(
        root,
        &["--web-dir", dir_arg, "--drawio-url", "https://custom.test/"],
    );
    for path in [
        "/",
        "/library/app.js",
        "/drawio/editor",
        "/editor/drawio/editor",
        "/excalidraw/fonts/test.woff2",
    ] {
        get(&public, "alice", path, 404).await;
    }
    get(&library, "alice", "/library/app.js", 200).await;
    assert_eq!(guest(&public, "/share/fake", None, "", 200).await, b"share");
    assert_eq!(
        guest(
            &public,
            "/editor/excalidraw/fonts/test.woff2",
            None,
            "",
            200
        )
        .await,
        b"font"
    );
    assert_eq!(
        guest(&public, "/editor/drawio/js/app.min.js", None, "", 200).await,
        b"script"
    );
    let res = public
        .oneshot(
            Request::get("/editor/drawio/editor")
                .header("sec-fetch-dest", "iframe")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let policy = res.headers()["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("https://view.test/editor/drawio/"));
    assert!(policy.contains("frame-ancestors 'self'"));
    assert!(!policy.contains("custom.test") && !policy.contains("allow-same-origin"));
}
