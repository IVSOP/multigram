use super::*;
use aws_lc_rs::{
    rand::SystemRandom,
    rsa::KeySize,
    signature::{KeyPair, RSA_PKCS1_SHA256, RsaKeyPair, RsaPublicKeyComponents},
};
use axum::{
    Json,
    http::header,
    routing::{get as route_get, post},
};
use std::collections::HashMap;
use store::now;

fn sign(key: &RsaKeyPair, claims: &Value) -> String {
    let b64 = BASE64_URL_SAFE_NO_PAD;
    let header = b64.encode(br#"{"alg":"RS256","kid":"fixture","typ":"JWT"}"#);
    let input = format!("{header}.{}", b64.encode(claims.to_string()));
    let mut signature = vec![0; key.public_modulus_len()];
    key.sign(
        &RSA_PKCS1_SHA256,
        &SystemRandom::new(),
        input.as_bytes(),
        &mut signature,
    )
    .unwrap();
    format!("{input}.{}", b64.encode(signature))
}

// Exercise real discovery, code exchange and ID token validation against a
// loopback provider. The test passes the nonce as the fake authorization code.
async fn issuer(key: Arc<RsaKeyPair>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let discovery = json!({
        "issuer": url, "authorization_endpoint": format!("{url}authorize"),
        "token_endpoint": format!("{url}token"), "jwks_uri": format!("{url}keys"),
        "end_session_endpoint": "https://auth.test/end-session/",
        "response_types_supported": ["code"], "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"]
    });
    let public = RsaPublicKeyComponents::<Vec<u8>>::from(key.public_key());
    let jwks = json!({"keys": [{
        "kty":"RSA","alg":"RS256","use":"sig","kid":"fixture",
        "n":BASE64_URL_SAFE_NO_PAD.encode(public.n),"e":BASE64_URL_SAFE_NO_PAD.encode(public.e)
    }]});
    let iss = url.clone();
    let router = Router::new()
        .route(
            "/.well-known/openid-configuration",
            route_get(move || async move { Json(discovery) }),
        )
        .route("/keys", route_get(move || async move { Json(jwks) }))
        .route(
            "/token",
            post(
                move |axum::Form(form): axum::Form<HashMap<String, String>>| async move {
                    let id = sign(
                        &key,
                        &json!({
                            "iss":iss, "sub":"alice", "sid":"device-a", "aud":"test",
                            "nonce":form["code"], "iat":now(), "exp":now()+300
                        }),
                    );
                    Json(json!({"access_token":"example","token_type":"Bearer","id_token":id}))
                },
            ),
        );
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

fn cookie(response: &Response, name: &str) -> String {
    response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok()?.strip_prefix(name))
        .next()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

async fn login(app: &Router) -> String {
    let start = app
        .clone()
        .oneshot(Request::get("/auth/login").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(start.status(), StatusCode::SEE_OTHER);
    let flow = cookie(&start, "multigram_login=");
    let redirect = Url::parse(start.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    let query = redirect.query_pairs().collect::<HashMap<_, _>>();
    let callback = Request::get(format!(
        "/auth/callback?code={}&state={}",
        query["nonce"], query["state"]
    ))
    .header(header::COOKIE, format!("multigram_login={flow}"))
    .body(Body::empty())
    .unwrap();
    let response = app.clone().oneshot(callback).await.unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    cookie(&response, "multigram_session=")
}

async fn deliver(app: &Router, token: &str) -> StatusCode {
    let request = Request::post("/auth/backchannel-logout")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from(format!("logout_token={token}")))
        .unwrap();
    app.clone().oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn provider_logout_is_signed_scoped_and_replay_safe() {
    let dir = tempdir().unwrap();
    let key = Arc::new(RsaKeyPair::generate(KeySize::Rsa2048).unwrap());
    let url = issuer(key.clone()).await;
    let (app, public, state) = setup_with_issuer(dir.path(), &[], &url);
    let sid = login(&app).await;
    let mut other = state.auth.sessions.get(&sid).unwrap();
    assert_eq!(other.provider_sid.as_deref(), Some("device-a"));
    other.provider_sid = Some("device-b".into());
    state.auth.sessions.insert("other".into(), other);
    let event = json!({
        "iss":url,"aud":["test"],"sub":"alice","sid":"device-a","jti":"first",
        "iat":now(),"exp":now()+300,"events":{"http://schemas.openid.net/event/backchannel-logout":{}}
    });
    for (field, value) in [
        ("iss", json!("https://other.test/")),
        ("aud", json!("other")),
        ("events", json!({})),
        ("nonce", Value::Null),
        ("iat", json!(now() - 360)),
        ("iat", json!(now() + 120)),
        ("exp", json!(now() - 1)),
        ("jti", json!("")),
        ("sid", json!("")),
    ] {
        let mut bad = event.clone();
        bad[field] = value;
        assert_eq!(deliver(&app, &sign(&key, &bad)).await, 400, "{field}");
    }
    let mut missing = event.clone();
    missing.as_object_mut().unwrap().remove("sid");
    missing.as_object_mut().unwrap().remove("sub");
    assert_eq!(deliver(&app, &sign(&key, &missing)).await, 400);
    let wrong_key = RsaKeyPair::generate(KeySize::Rsa2048).unwrap();
    assert_eq!(deliver(&app, &sign(&wrong_key, &event)).await, 400);
    let token = sign(&key, &event);
    assert!(!deliver(&public, &token).await.is_success());
    get(&app, &sid, "/api/library", 200).await;
    assert_eq!(deliver(&app, &token).await, 200);
    get(&app, &sid, "/api/library", 401).await;
    get(&app, "other", "/api/library", 200).await;
    let fresh = login(&app).await;
    assert_eq!(deliver(&app, &token).await, 200);
    get(&app, &fresh, "/api/library", 200).await;
    let mut by_sid = event.clone();
    by_sid.as_object_mut().unwrap().remove("sub");
    by_sid["jti"] = json!("only-sid");
    by_sid["aud"] = json!("test");
    assert_eq!(deliver(&app, &sign(&key, &by_sid)).await, 200);
    get(&app, &fresh, "/api/library", 401).await;
    get(&app, "other", "/api/library", 200).await;
    let fresh = login(&app).await;
    let mut all = event;
    all.as_object_mut().unwrap().remove("sid");
    all["jti"] = json!("second");
    assert_eq!(deliver(&app, &sign(&key, &all)).await, 200);
    get(&app, &fresh, "/api/library", 401).await;
    get(&app, "other", "/api/library", 401).await;
    get(&app, "bob", "/api/library", 200).await;
}

#[tokio::test]
async fn browser_logout_ends_local_session_before_provider_navigation() {
    let dir = tempdir().unwrap();
    let url = issuer(Arc::new(RsaKeyPair::generate(KeySize::Rsa2048).unwrap())).await;
    let (app, _, _) = setup_with_issuer(dir.path(), &[], &url);
    let sid = login(&app).await;
    let endpoint = call(&app, &sid, "POST", "/auth/logout", Value::Null, 200).await;
    assert_eq!(endpoint, "https://auth.test/end-session/?client_id=test");
    get(&app, &sid, "/api/library", 401).await;
    assert_eq!(
        call(&app, "bob", "POST", "/auth/logout", Value::Null, 200).await,
        Value::Null
    );
    get(&app, "bob", "/api/library", 401).await;
}
