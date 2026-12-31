use crate::{ApiResult, Error, Limits, MIB};
use anyhow::Context;
use base64::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
pub fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}
pub fn digest(s: &str) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(s.as_bytes()))
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Drawio,
    Excalidraw,
    Mermaid,
}
impl Kind {
    fn extension(self) -> &'static str {
        match self {
            Self::Drawio => "drawio",
            Self::Mermaid => "mmd",
            Self::Excalidraw => "excalidraw",
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Diagram {
    pub id: Uuid,
    pub title: String,
    pub kind: Kind,
    pub revision: u64,
    pub updated: u64,
}

impl Diagram {
    fn paths(&self, root: &Path) -> [PathBuf; 2] {
        let base = root
            .join("diagrams")
            .join(format!("{}-{}", self.id, self.revision));
        [
            base.with_extension(self.kind.extension()),
            base.with_extension("png"),
        ]
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Blueprint {
    pub id: Uuid,
    pub title: String,
    pub members: Vec<Uuid>,
    pub revision: u64,
    pub updated: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Link {
    pub id: Uuid,
    pub target: Uuid,
    pub expires: Option<u64>,
    pub created: u64,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub protected: bool,
    // Missing on links issued when only a raster preview was shared.
    #[serde(default, rename = "includeSource")]
    pub include_source: bool,
}

// Keep the hash outside Library, which is serialized for the owner. Old
// grants have only the first two fields. Older readers reject locked grants.
#[derive(Clone, Serialize, Deserialize)]
pub struct Grant(
    pub String,
    pub Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub Option<String>,
);

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Library {
    pub diagrams: Vec<Diagram>,
    pub blueprints: Vec<Blueprint>,
    pub links: Vec<Link>,
}
impl Library {
    pub fn diagram(&self, id: Uuid) -> ApiResult<&Diagram> {
        self.diagrams
            .iter()
            .find(|d| d.id == id)
            .ok_or(Error::Missing)
    }
    pub fn group(&self, id: Uuid) -> ApiResult<&Blueprint> {
        self.blueprints
            .iter()
            .find(|b| b.id == id)
            .ok_or(Error::Missing)
    }
    pub fn selection(&self, id: Uuid) -> ApiResult<(&str, Vec<&Diagram>)> {
        if let Ok(d) = self.diagram(id) {
            return Ok((&d.title, vec![d]));
        }
        let b = self.group(id)?;
        Ok((
            &b.title,
            b.members
                .iter()
                .filter_map(|m| self.diagram(*m).ok())
                .collect(),
        ))
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Catalog {
    pub users: HashMap<String, Library>,
    pub grants: HashMap<String, Grant>,
}

impl Catalog {
    // Never silently expand a preview link to include editable files.
    fn retire_preview_links(&mut self) -> usize {
        let mut retired = HashSet::new();
        for lib in self.users.values_mut() {
            lib.links.retain(|link| {
                if !link.include_source {
                    retired.insert(link.id);
                }
                link.include_source
            });
        }
        self.grants
            .retain(|_, Grant(_, id, _)| !retired.contains(id));
        retired.len()
    }

    pub fn lookup(&self, key: &str) -> ApiResult<(&Library, &Link, Option<&str>)> {
        let Grant(owner, id, hash) = self.grants.get(&digest(key)).ok_or(Error::Missing)?;
        let lib = self.users.get(owner).ok_or(Error::Missing)?;
        let link = lib
            .links
            .iter()
            .find(|l| l.id == *id && l.expires.is_none_or(|t| t > now()))
            .ok_or(Error::Missing)?;
        if !link.include_source || link.protected != hash.is_some() {
            return Err(Error::Missing);
        }
        Ok((lib, link, hash.as_deref()))
    }

    pub fn shared(
        &self,
        key: &str,
        session: Option<Uuid>,
    ) -> ApiResult<(&Link, &str, Vec<&Diagram>)> {
        let (lib, link, _) = self.lookup(key)?;
        if link.protected && session != Some(link.id) {
            return Err(Error::Locked);
        }
        let (title, items) = lib.selection(link.target)?;
        Ok((link, title, items))
    }

    pub fn revoke(&mut self, owner: &str, id: Uuid) -> ApiResult<()> {
        let lib = self.users.get_mut(owner).ok_or(Error::Missing)?;
        let index = lib
            .links
            .iter()
            .position(|l| l.id == id)
            .ok_or(Error::Missing)?;
        lib.links.remove(index);
        self.grants.retain(|_, Grant(_, link, _)| *link != id);
        Ok(())
    }
}

pub struct Store {
    root: PathBuf,
    catalog: Mutex<Catalog>,
    _lock: File,
}

fn replace(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap();
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

impl Store {
    pub fn open(root: &Path) -> anyhow::Result<Self> {
        fs::create_dir_all(root.join("diagrams"))?;
        let lock = File::options()
            .create(true)
            .write(true)
            .truncate(false)
            .open(root.join(".lock"))?;
        lock.try_lock().context("Data directory already in use")?;
        let path = root.join("catalog.json");
        let mut catalog: Catalog = if path.try_exists()? {
            serde_json::from_reader(File::open(&path)?)?
        } else {
            Catalog::default()
        };
        let retired = catalog.retire_preview_links();
        if retired > 0 {
            replace(&path, &serde_json::to_vec_pretty(&catalog)?)?;
            File::open(root)?.sync_all()?;
            tracing::info!(retired, "Retired preview-only share links");
        }
        Ok(Self {
            root: root.to_owned(),
            catalog: Mutex::new(catalog),
            _lock: lock,
        })
    }
    pub fn read<T>(&self, f: impl FnOnce(&Catalog) -> ApiResult<T>) -> ApiResult<T> {
        let catalog = self
            .catalog
            .lock()
            .map_err(|_| Error::Internal(anyhow::anyhow!("Catalog unavailable")))?;
        f(&catalog)
    }
    // Readers and writers share one lock. Publish the new catalog only after
    // both native source and preview have been written for that revision.
    pub fn change<T>(&self, f: impl FnOnce(&mut Catalog) -> ApiResult<T>) -> ApiResult<T> {
        let mut current = self
            .catalog
            .lock()
            .map_err(|_| Error::Internal(anyhow::anyhow!("Catalog unavailable")))?;
        let mut next = current.clone();
        let result = f(&mut next)?;
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| Error::Internal(e.into()))?;
        replace(&self.root.join("catalog.json"), &bytes)?;
        *current = next;
        // Never retire old files before the new directory entry is durable.
        File::open(&self.root)?.sync_all()?;
        Ok(result)
    }
    pub fn file(&self, d: &Diagram, preview: bool) -> ApiResult<Vec<u8>> {
        Ok(fs::read(&d.paths(&self.root)[usize::from(preview)])?)
    }
    pub fn discard(&self, d: &Diagram) {
        for path in d.paths(&self.root) {
            if let Err(e) = fs::remove_file(path) {
                tracing::warn!(error = %e, "Could not remove old file")
            }
        }
    }
    pub fn save(&self, owner: &str, input: Save, limits: Limits) -> ApiResult<Diagram> {
        let Save {
            id,
            title,
            kind,
            source,
            preview,
            revision,
            blueprint,
        } = input;
        let title = clean(title)?;
        if source.len() > limits.max_diagram_mib * MIB {
            return Err(Error::TooLarge("Diagram source", limits.max_diagram_mib));
        }
        if source.trim().is_empty() {
            return Err(Error::Invalid("Diagram source is empty"));
        }
        let png = canonical_png(&preview, limits.max_preview_mib)?;
        drop(preview);
        let (diagram, old) = self.change(|cat| {
            let lib = cat.users.entry(owner.into()).or_default();
            let old = id.map(|id| lib.diagram(id).cloned()).transpose()?;
            if old.as_ref().map_or(0, |d| d.revision) != revision {
                return Err(Error::Conflict);
            }
            if old.as_ref().is_some_and(|d| d.kind != kind) {
                return Err(Error::Invalid("Editor cannot change"));
            }
            let d = Diagram {
                id: id.unwrap_or_else(Uuid::new_v4),
                title,
                kind,
                revision: revision + 1,
                updated: now(),
            };
            if let Some(b) = blueprint {
                if old.is_some() {
                    return Err(Error::Invalid("Choose blueprint when creating a diagram"));
                }
                let group = lib
                    .blueprints
                    .iter_mut()
                    .find(|g| g.id == b)
                    .ok_or(Error::Missing)?;
                group.members.push(d.id);
                group.revision += 1;
                group.updated = d.updated;
            }
            let [native, image] = d.paths(&self.root);
            replace(&native, source.as_bytes())?;
            replace(&image, &png)?;
            File::open(self.root.join("diagrams"))?.sync_all()?;
            lib.diagrams.retain(|other| other.id != d.id);
            lib.diagrams.insert(0, d.clone());
            Ok((d, old))
        })?;
        if let Some(old) = old {
            self.discard(&old)
        }
        Ok(diagram)
    }
}

#[derive(Deserialize)]
pub struct Save {
    pub id: Option<Uuid>,
    pub title: String,
    pub kind: Kind,
    pub source: String,
    pub preview: String,
    pub revision: u64,
    pub blueprint: Option<Uuid>,
}
pub fn clean(s: String) -> ApiResult<String> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > 120 {
        return Err(Error::Invalid("Use a title of 1–120 characters"));
    }
    Ok(s.into())
}

// Keep library thumbnails free of embedded XML, animation and metadata.
fn canonical_png(data: &str, max_preview_mib: usize) -> ApiResult<Vec<u8>> {
    fn invalid<E>(_: E) -> Error {
        Error::Invalid("Invalid or oversized PNG preview")
    }
    let bytes = BASE64_STANDARD.decode(data).map_err(invalid)?;
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(invalid)?;
    let size = reader
        .output_buffer_size()
        .filter(|n| *n <= max_preview_mib * MIB)
        .ok_or(Error::TooLarge("Decoded preview", max_preview_mib))?;
    let mut pixels = vec![0; size];
    let frame = reader.next_frame(&mut pixels).map_err(invalid)?;
    let mut result = Vec::new();
    let mut encoder = png::Encoder::new(&mut result, frame.width, frame.height);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.set_compression(png::Compression::Fastest);
    encoder
        .write_header()
        .map_err(invalid)?
        .write_image_data(&pixels[..frame.buffer_size()])
        .map_err(invalid)?;
    Ok(result)
}
