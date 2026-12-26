//! File operations, independent of how the drive is mounted.

use crate::hub::{sha256, Hub, HubError, Me, CHUNK};
use crate::paths::{in_scope, is_instruction, is_syncable};
use crate::state::{Kind, Source, State, View};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Error, ErrorKind, Result};
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, UNIX_EPOCH};
use tokio::sync::Semaphore;

const CACHE_LIMIT: u64 = 10 * 1024 * 1024 * 1024;
const WARM_FILE: u64 = 256 * 1024; // small files are fetched ahead, so searching a project is quick
const WARM_TOTAL: u64 = 256 * 1024 * 1024;

pub struct Drive {
    pub hub: Hub,
    pub dir: PathBuf,
    state: Mutex<State>,
    me: Mutex<Me>,
    chunk_lists: Mutex<HashMap<String, Arc<Vec<String>>>>,
    fetching: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    downloads: Semaphore,
}

fn denied() -> Error { Error::from(ErrorKind::PermissionDenied) }
fn offline(e: HubError) -> Error {
    match e {
        HubError::Offline(m) => Error::new(ErrorKind::TimedOut, m),
        HubError::Refused(_, m) => Error::other(m),
    }
}

impl Drive {
    pub fn new(hub: Hub, dir: PathBuf, me: Me) -> anyhow::Result<Drive> {
        fs::create_dir_all(dir.join("cache"))?;
        fs::create_dir_all(dir.join("tmp"))?;
        for e in fs::read_dir(dir.join("tmp"))?.flatten() { let _ = fs::remove_file(e.path()); }
        Ok(Drive {
            state: Mutex::new(State::open(&dir)?), me: Mutex::new(me), hub, dir,
            chunk_lists: Default::default(), fetching: Default::default(), downloads: Semaphore::new(16),
        })
    }

    /// Never held across an await.
    pub fn state(&self) -> MutexGuard<'_, State> { self.state.lock().unwrap_or_else(|e| e.into_inner()) }
    pub fn set_me(&self, me: Me) { *self.me.lock().unwrap() = me; }

    /// Refused up front, so a change never looks saved when the hub would reject it.
    pub fn check_writable(&self, path: &str) -> Result<()> {
        let me = self.me.lock().unwrap();
        let ok = !is_syncable(path) || (me.role != "reader" && in_scope(path, &me.scope) && (me.instructions || !is_instruction(path)));
        if ok { Ok(()) } else { Err(denied()) }
    }

    // --- content ------------------------------------------------------------

    pub fn cache_file(&self, chunk: &str) -> PathBuf { self.dir.join("cache").join(&chunk[..2]).join(chunk) }
    pub fn temp_file(&self) -> PathBuf { self.dir.join("tmp").join(format!("{:016x}", rand::random::<u64>())) }

    pub fn store_chunk(&self, chunk: &str, data: &[u8]) -> Result<PathBuf> {
        let (file, tmp) = (self.cache_file(chunk), self.temp_file());
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(&tmp, data)?;
        fs::rename(&tmp, &file)?;
        Ok(file)
    }

    pub async fn chunks_of(&self, src: &Source) -> Result<Arc<Vec<String>>> {
        if src.size <= CHUNK { return Ok(Arc::new(vec![src.hash().to_string()])); }
        if let Some(list) = self.chunk_lists.lock().unwrap().get(src.hash()) { return Ok(list.clone()); }
        let stat = self.hub.stat(&src.path, src.version).await.map_err(offline)?;
        if crate::hub::content_hash(stat.size, &stat.chunks) != src.hash() { return Err(Error::other("content does not match its checksum")); }
        let list = Arc::new(stat.chunks);
        self.chunk_lists.lock().unwrap().insert(src.hash().into(), list.clone());
        Ok(list)
    }

    /// Path of a cached chunk, downloading it if needed. Simultaneous readers share one download.
    async fn chunk(&self, src: &Source, index: u64) -> Result<PathBuf> {
        let list = self.chunks_of(src).await?;
        let chunk = list.get(index as usize).ok_or(Error::from(ErrorKind::UnexpectedEof))?;
        let file = self.cache_file(chunk);
        if file.exists() { return Ok(file); }
        let gate = self.fetching.lock().unwrap().entry(chunk.clone()).or_default().clone();
        let _turn = gate.lock().await;
        if file.exists() { return Ok(file); }
        let _slot = self.downloads.acquire().await.unwrap();
        let data = self.hub.read_chunk(&src.path, src.version, index).await.map_err(offline);
        self.fetching.lock().unwrap().remove(chunk);
        let data = data?;
        if sha256(&data) != *chunk { return Err(Error::other("content does not match its checksum")); }
        self.store_chunk(chunk, &data)
    }

    async fn read_hub(&self, src: &Source, offset: u64, count: usize) -> Result<Vec<u8>> {
        let end = src.size.min(offset + count as u64);
        let mut out = Vec::with_capacity(count);
        let mut at = offset;
        while at < end {
            let within = at % CHUNK;
            let mut part = vec![0; (end - at).min(CHUNK - within) as usize];
            match File::open(self.chunk(src, at / CHUNK).await?) {
                Ok(f) => f.read_exact_at(&mut part, within)?,
                Err(e) if e.kind() == ErrorKind::NotFound => continue, // just evicted
                Err(e) => return Err(e),
            }
            at += part.len() as u64;
            out.extend(part);
        }
        Ok(out)
    }

    /// Whole content in a temporary file.
    pub async fn download(&self, src: &Source) -> Result<PathBuf> {
        let tmp = self.temp_file();
        let write = async {
            let out = File::create(&tmp)?;
            let mut at = 0;
            while at < src.size {
                let part = self.read_hub(src, at, CHUNK as usize).await?;
                out.write_all_at(&part, at)?;
                at += part.len() as u64;
            }
            set_executable(&tmp, src.executable())?;
            set_mtime(&tmp, src.mtime)
        };
        match write.await { Ok(()) => Ok(tmp), Err(e) => { let _ = fs::remove_file(&tmp); Err(e) } }
    }

    /// Fetches small files that aren't cached yet.
    pub async fn warm(self: Arc<Self>, files: Vec<Source>) {
        let mut budget = WARM_TOTAL;
        let slots = Arc::new(Semaphore::new(8));
        for src in files {
            if src.size > WARM_FILE || src.size > budget || self.cache_file(src.hash()).exists() { continue; }
            budget -= src.size;
            let slot = slots.clone().acquire_owned().await.unwrap();
            let drive = self.clone();
            tokio::spawn(async move { let _ = drive.chunk(&src, 0).await; drop(slot); });
        }
    }

    pub fn trim_cache(&self) {
        let mut files = vec![];
        for dir in fs::read_dir(self.dir.join("cache")).into_iter().flatten().flatten() {
            for e in fs::read_dir(dir.path()).into_iter().flatten().flatten() {
                if let Ok(m) = e.metadata() { files.push((m.accessed().unwrap_or(UNIX_EPOCH), m.len(), e.path())); }
            }
        }
        let mut total: u64 = files.iter().map(|f| f.1).sum();
        if total <= CACHE_LIMIT { return; }
        files.sort();
        for (_, size, path) in files {
            if total <= CACHE_LIMIT { break; }
            if fs::remove_file(path).is_ok() { total -= size; }
        }
    }

    // --- operations ---------------------------------------------------------

    pub async fn read(&self, path: &str, offset: u64, count: usize) -> Result<(Vec<u8>, bool)> {
        let view = self.state().view(path);
        match view {
            Some(View::Local(_)) => {
                let file = File::open(self.state().local(path))?;
                let mut data = vec![0; count];
                let mut n = 0;
                while n < count {
                    match file.read_at(&mut data[n..], offset + n as u64)? { 0 => break, got => n += got }
                }
                data.truncate(n);
                Ok((data, offset + n as u64 >= file.metadata()?.len()))
            }
            Some(View::Remote(src)) => {
                let data = self.read_hub(&src, offset, count).await?;
                let eof = offset + data.len() as u64 >= src.size;
                Ok((data, eof))
            }
            Some(View::Dir) => Err(Error::from(ErrorKind::IsADirectory)),
            Some(View::Link(_)) => Err(Error::from(ErrorKind::InvalidInput)),
            None => Err(Error::from(ErrorKind::NotFound)),
        }
    }

    /// Runs `edit` on the file's local copy, making one first if the content is still only on the hub.
    async fn edit(&self, path: &str, edit: impl Fn(&File) -> Result<()>) -> Result<()> {
        self.check_writable(path)?;
        loop {
            let src = {
                let mut s = self.state();
                match s.view(path) {
                    Some(View::Local(_)) => {
                        edit(&OpenOptions::new().read(true).write(true).open(s.local(path))?)?;
                        return s.touch(path);
                    }
                    Some(View::Remote(src)) => src,
                    Some(View::Dir) => return Err(Error::from(ErrorKind::IsADirectory)),
                    Some(View::Link(_)) => return Err(Error::from(ErrorKind::InvalidInput)),
                    None => return Err(Error::from(ErrorKind::NotFound)),
                }
            };
            let tmp = self.download(&src).await?;
            self.settle(path, &src, &tmp)?;
        }
    }
    /// Moves a local copy into place, unless the file changed meanwhile.
    fn settle(&self, path: &str, src: &Source, tmp: &PathBuf) -> Result<()> {
        let mut s = self.state();
        if !matches!(s.view(path), Some(View::Remote(now)) if now == *src) { let _ = fs::remove_file(tmp); return Ok(()); }
        s.make_parents(path)?;
        fs::rename(tmp, s.local(path))?;
        s.touch(path)
    }

    pub async fn write(&self, path: &str, offset: u64, data: &[u8]) -> Result<()> {
        self.edit(path, |f| f.write_all_at(data, offset)).await
    }

    pub async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        self.check_writable(path)?;
        if size == 0 {
            // About to be rewritten, so don't download what is there.
            let src = match self.state().view(path) { Some(View::Remote(src)) => Some(src), _ => None };
            if let Some(src) = src {
                let tmp = self.temp_file();
                File::create(&tmp)?;
                set_executable(&tmp, src.executable())?;
                self.settle(path, &src, &tmp)?;
            }
        }
        self.edit(path, |f| if f.metadata()?.len() == size { Ok(()) } else { f.set_len(size) }).await
    }

    pub fn set_executable(&self, path: &str, executable: bool) -> Result<()> {
        let mut s = self.state();
        match s.view(path) {
            Some(View::Local(m)) if (m.permissions().mode() & 0o100 != 0) != executable => {
                self.check_writable(path)?;
                set_executable(&s.local(path), executable)?;
                s.touch(path)
            }
            Some(View::Remote(mut src)) if src.executable() != executable => {
                self.check_writable(path)?;
                src.id = format!("{}{}", src.hash(), if executable { "x" } else { "" });
                let base = s.base_of(path);
                s.set_pending(path, Some((base, Kind::Ref(src))))
            }
            _ => Ok(()),
        }
    }

    pub fn set_mtime(&self, path: &str, mtime: i64) -> Result<()> {
        let mut s = self.state();
        match s.view(path) {
            Some(View::Local(_)) => set_mtime(&s.local(path), mtime),
            Some(View::Remote(src)) if src.path == path => s.set_mtime(path, src.version, mtime),
            _ => Ok(()),
        }
    }

    pub fn create(&self, path: &str) -> Result<()> {
        self.check_writable(path)?;
        let mut s = self.state();
        s.make_parents(path)?;
        OpenOptions::new().write(true).create_new(true).open(s.local(path))?;
        s.touch(path)?;
        // touch() only refreshes an existing record; the listing changed either way.
        let base = s.base_of(path);
        if is_syncable(path) { s.set_pending(path, Some((base, Kind::Overlay))) } else { s.set_pending(path, None) }
    }

    pub fn symlink(&self, path: &str, target: &str) -> Result<()> {
        let mut s = self.state();
        s.make_parents(path)?;
        std::os::unix::fs::symlink(target, s.local(path))?;
        s.set_pending(path, None)
    }

    pub fn remove(&self, path: &str) -> Result<()> {
        self.check_writable(path)?;
        let mut s = self.state();
        s.atomically(|s| s.remove(path))
    }

    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        let mut s = self.state();
        if let Some(View::Dir) = s.view(from) {
            for (path, _) in s.hub_files(from) {
                self.check_writable(&path)?;
                self.check_writable(&format!("{to}{}", &path[from.len()..]))?;
            }
        } else {
            self.check_writable(from)?;
            self.check_writable(to)?;
        }
        s.atomically(|s| s.rename(from, to))
    }
}

pub fn set_executable(file: &PathBuf, executable: bool) -> Result<()> {
    fs::set_permissions(file, fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 }))
}
pub fn set_mtime(file: &PathBuf, ms: i64) -> Result<()> {
    File::options().write(true).open(file)?.set_modified(UNIX_EPOCH + Duration::from_millis(ms.max(0) as u64))
}
