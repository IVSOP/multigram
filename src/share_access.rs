use crate::{
    ApiResult, Error,
    store::{Store, digest, secret},
};
use argon2::{
    Argon2,
    password_hash::{PasswordHasher, PasswordVerifier, phc::PasswordHash},
};
use axum::http::HeaderMap;
use moka::sync::Cache;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::Semaphore;
use uuid::Uuid;

// Bound memory-intensive password work even if many links are used at once.
// Work runs on the blocking pool, outside the catalog lock.
static PASSWORD_JOBS: Semaphore = Semaphore::const_new(2);

pub struct ShareAccess {
    sessions: Cache<String, Uuid>,
    attempts: Cache<Uuid, Arc<AtomicUsize>>,
}

impl Default for ShareAccess {
    fn default() -> Self {
        Self {
            sessions: Cache::builder()
                .max_capacity(5000)
                .time_to_live(Duration::from_secs(3600))
                .build(),
            attempts: Cache::builder()
                .max_capacity(5000)
                .time_to_live(Duration::from_secs(60))
                .build(),
        }
    }
}

pub fn hash_password(password: String) -> ApiResult<String> {
    if password.trim().is_empty() || password.chars().count() > 256 {
        return Err(Error::Invalid(
            "Use a non-blank password of up to 256 characters",
        ));
    }
    let _job = PASSWORD_JOBS.try_acquire().map_err(|_| Error::Busy)?;
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|_| Error::Internal(anyhow::anyhow!("Could not protect this link")))
}

impl ShareAccess {
    pub fn session(&self, headers: &HeaderMap) -> Option<Uuid> {
        let token = headers.get("x-share-access")?.to_str().ok()?;
        self.sessions.get(&digest(token))
    }

    pub fn unlock(&self, store: &Store, key: &str, password: &str) -> ApiResult<String> {
        let (id, hash) = store.read(|c| {
            let (_, link, hash) = c.lookup(key)?;
            Ok((link.id, hash.ok_or(Error::Missing)?.to_owned()))
        })?;
        let _job = PASSWORD_JOBS.try_acquire().map_err(|_| Error::Busy)?;
        let attempts = self.attempts.get_with(id, || Arc::new(AtomicUsize::new(0)));
        if attempts.fetch_add(1, Ordering::Relaxed) >= 8 {
            return Err(Error::Busy);
        }
        let hash = PasswordHash::new(&hash).map_err(|_| Error::Locked)?;
        Argon2::default()
            .verify_password(password.as_bytes(), &hash)
            .map_err(|_| Error::Locked)?;
        self.attempts.invalidate(&id);
        // Recheck expiry and revocation after the expensive verification.
        store.read(|c| c.lookup(key).map(|_| ()))?;
        let token = secret();
        self.sessions.insert(digest(&token), id);
        Ok(token)
    }
}
