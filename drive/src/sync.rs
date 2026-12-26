//! Keeps the drive and the hub in step: sends quiet changes, and applies other people's as they happen.

use crate::drive::{set_executable, Drive};
use crate::hub::{content_hash, sha256, HubError, CHUNK};
use crate::paths::is_syncable;
use crate::state::{mtime_ms, Kind, Remote, Source};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const QUIET: Duration = Duration::from_millis(1000);
const HOLD_DELETES_OVER: usize = 20;
const INLINE: u64 = 1024 * 1024;
const BATCH_BYTES: u64 = 8 * 1024 * 1024;
const BATCH_FILES: usize = 500;
const MAX_MERGE: u64 = 4 * 1024 * 1024;

pub struct Syncer {
    pub drive: Arc<Drive>,
    pub info: Value, // fixed facts for status.json
    confirmed: Mutex<Option<usize>>,
    conflicts: Mutex<Vec<Value>>,
    error: Mutex<Option<String>>,
    unmount_failures: Mutex<Vec<String>>,
    refused: Mutex<Vec<(String, u64)>>, // edits the hub rejected, by generation: not retried until edited again
}

/// A local file, read once and ready to send.
struct Upload { path: String, generation: u64, base: u64, id: String, size: u64, mtime: i64, chunks: Vec<String>, change: Value, sent: u64 }

impl Syncer {
    pub fn new(drive: Arc<Drive>, info: Value) -> Syncer {
        Syncer { drive, info, confirmed: Default::default(), conflicts: Default::default(), error: Default::default(), unmount_failures: Default::default(), refused: Default::default() }
    }

    // --- from the hub -------------------------------------------------------

    pub async fn refresh(&self) -> Result<(), HubError> {
        let since = self.drive.state().seq;
        let changes = self.drive.hub.changes(since).await?;
        let mut fresh = vec![];
        {
            let mut s = self.drive.state();
            s.atomically(|s| {
                for c in changes.files {
                    if !is_syncable(&c.path) || s.remote.get(&c.path).is_some_and(|r| r.version >= c.version) { continue; }
                    s.set_remote(&c.path, Remote { version: c.version, id: c.id, size: c.size.unwrap_or(0), at: c.at })?;
                    fresh.extend(s.source(&c.path));
                }
                let seq = changes.seq.max(s.seq);
                s.set_seq(seq)
            }).map_err(|e| HubError::Offline(e.to_string()))?;
        }
        tokio::spawn(self.drive.clone().warm(fresh));
        Ok(())
    }

    pub async fn listen(self: Arc<Self>) {
        let everything: Vec<Source> = { let s = self.drive.state(); s.remote.keys().filter_map(|p| s.source(p)).collect() };
        tokio::spawn(self.drive.clone().warm(everything));
        let mut checked = Instant::now();
        loop {
            let since = self.drive.state().seq;
            let step = async {
                if self.drive.hub.watch(since).await? > since { self.refresh().await?; }
                if checked.elapsed() > Duration::from_secs(60) { self.drive.set_me(self.drive.hub.whoami().await?); checked = Instant::now(); }
                Ok::<(), HubError>(())
            };
            if let Err(e) = step.await {
                self.report(Some(e.to_string()));
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        }
    }

    // --- to the hub ---------------------------------------------------------

    pub async fn run(self: Arc<Self>) {
        let mut trimmed = Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            self.obey();
            let result = self.push(QUIET).await;
            let failed = result.is_err();
            self.report(result.err().map(|e| e.to_string()));
            if failed { tokio::time::sleep(Duration::from_secs(3)).await; }
            if trimmed.elapsed() > Duration::from_secs(60) { self.drive.trim_cache(); trimmed = Instant::now(); }
        }
    }

    /// Requests left by `baton drive ...`.
    fn obey(&self) {
        let file = self.drive.dir.join("control.json");
        let Ok(text) = fs::read_to_string(&file) else { return };
        let _ = fs::remove_file(file);
        let request: Value = serde_json::from_str(&text).unwrap_or_default();
        if let Some(n) = request["confirmDeletes"].as_u64() { *self.confirmed.lock().unwrap() = Some(n as usize); }
        if request["undoDeletes"] == true {
            let held = self.held();
            let mut s = self.drive.state();
            let _ = s.atomically(|s| held.iter().try_for_each(|p| s.set_pending(p, None)));
        }
    }

    /// Deletions, not counting renames, when there are too many at once to send without asking.
    fn held(&self) -> Vec<String> {
        let s = self.drive.state();
        let renamed: BTreeSet<&str> = s.pending.iter().filter(|(p, _)| is_syncable(p)).filter_map(|(_, e)| match &e.kind { Kind::Ref(src) => Some(&src.path[..]), _ => None }).collect();
        let gone: Vec<String> = s.pending.iter().filter(|(p, e)| e.kind == Kind::Deleted && e.base > 0 && !renamed.contains(&p[..])).map(|(p, _)| p.clone()).collect();
        if gone.len() > HOLD_DELETES_OVER { gone } else { vec![] }
    }

    pub async fn push(&self, quiet: Duration) -> Result<(), HubError> {
        self.push_moves(quiet).await?;
        let mut waiting: Vec<(String, u64)> = {
            let s = self.drive.state();
            let refused = self.refused.lock().unwrap();
            s.pending.iter().filter(|(p, e)| e.kind == Kind::Overlay && e.touched.elapsed() >= quiet && !refused.contains(&(p.to_string(), e.generation)))
                .map(|(p, e)| (p.clone(), e.generation)).collect()
        };
        waiting.reverse();
        let (mut batch, mut bytes) = (vec![], 0);
        while let Some((path, generation)) = waiting.pop() {
            // One unreadable file must not hold up the rest.
            match self.prepare(&path, generation).await {
                Ok(Some(up)) => { bytes += up.sent; batch.push(up); }
                Ok(None) => {}
                Err(e @ HubError::Offline(_)) => return Err(e),
                Err(HubError::Refused(401, m)) => return Err(HubError::Refused(401, m)),
                Err(e) => { self.refuse(&path, generation, &e); }
            }
            if !batch.is_empty() && (waiting.is_empty() || bytes >= BATCH_BYTES || batch.len() >= BATCH_FILES) {
                self.send(std::mem::take(&mut batch)).await?;
                bytes = 0;
            }
        }
        Ok(())
    }

    fn refuse(&self, path: &str, generation: u64, e: &HubError) {
        self.refused.lock().unwrap().push((path.into(), generation));
        self.conflicts.lock().unwrap().push(json!({ "path": path, "problem": format!("Not shared: {e}") }));
    }

    /// Renames, deletions and permission changes: no content to send.
    async fn push_moves(&self, quiet: Duration) -> Result<(), HubError> {
        // Let a big rename finish first.
        if self.drive.state().pending.values().any(|e| e.kind != Kind::Overlay && e.touched.elapsed() < quiet) { return Ok(()); }
        let held = self.held();
        let approved = !held.is_empty() && self.confirmed.lock().unwrap().take() == Some(held.len());
        let held: BTreeSet<String> = if approved { BTreeSet::new() } else { held.into_iter().collect() };
        let moves: Vec<(String, u64, u64, Kind)> = {
            let mut s = self.drive.state();
            let moves: Vec<_> = s.pending.iter().filter(|(p, e)| e.kind != Kind::Overlay && is_syncable(p) && !held.contains(*p)).map(|(p, e)| (p.clone(), e.generation, e.base, e.kind.clone())).collect();
            s.sending = moves.iter().map(|m| m.0.clone()).collect();
            moves
        };
        if moves.is_empty() { return Ok(()); }
        let changes = moves.iter().map(|(path, _, base, kind)| match kind {
            Kind::Ref(src) => json!({ "path": path, "base": base, "copy": { "path": src.path, "version": src.version }, "executable": src.executable() }),
            _ => json!({ "path": path, "base": base, "content": null }),
        }).collect();
        let result = self.drive.hub.commit(changes).await;
        if !result.as_ref().is_ok_and(|r| r["seq"].is_u64()) { self.drive.state().sending.clear(); }
        let result = result?;
        if let Some(conflicts) = result["conflicts"].as_array() {
            self.refresh().await?;
            for path in conflicts.iter().filter_map(|p| p.as_str()) {
                let Some((_, generation, _, kind)) = moves.iter().find(|m| m.0 == path) else { continue };
                match kind {
                    // Someone edited what we deleted: the edit wins.
                    Kind::Deleted => { let mut s = self.drive.state(); if s.pending.get(path).is_some_and(|p| p.generation == *generation) { s.set_pending(path, None).ok(); } }
                    // Someone wrote where we renamed to: treat ours as an edit, which can merge or be kept as a copy.
                    Kind::Ref(_) => { self.drive.write(path, 0, &[]).await.map_err(|e| HubError::Offline(e.to_string()))?; }
                    Kind::Overlay => {}
                }
            }
            return Ok(());
        }
        let at = result["at"].as_i64().unwrap_or(0);
        let mut s = self.drive.state();
        s.sending.clear();
        s.atomically(|s| {
            for (path, generation, _, kind) in moves {
                let version = result["versions"][&path].as_u64().unwrap_or(0);
                let (id, size) = match &kind { Kind::Ref(src) => (Some(src.id.clone()), src.size), _ => (None, 0) };
                if s.remote.get(&path).is_none_or(|r| r.version < version) { s.set_remote(&path, Remote { version, id, size, at })?; }
                if let Kind::Ref(src) = &kind { s.set_mtime(&path, version, src.mtime)?; }
                match s.pending.get(&path).cloned() {
                    Some(p) if p.generation == generation => s.set_pending(&path, None)?,
                    Some(p) => { let touched = p.kind; s.set_pending(&path, Some((version, touched)))?; } // changed again while sending
                    None => {}
                }
            }
            Ok(())
        }).map_err(|e| HubError::Offline(e.to_string()))
    }

    async fn prepare(&self, path: &str, generation: u64) -> Result<Option<Upload>, HubError> {
        let local = |e: std::io::Error| HubError::Refused(0, e.to_string());
        let (file, base, known) = {
            let s = self.drive.state();
            if s.pending.get(path).is_none_or(|p| p.generation != generation) { return Ok(None); }
            let base = s.base_of(path);
            (File::open(s.local(path)).map_err(local)?, base, s.source(path).filter(|k| k.version == base))
        };
        let meta = file.metadata().map_err(local)?;
        let size = meta.len();
        let old = match &known { Some(k) if size > INLINE => self.drive.chunks_of(k).await.map_err(|e| HubError::Offline(e.to_string()))?.to_vec(), _ => vec![] };
        let mut have: BTreeSet<String> = old.into_iter().collect();
        let (mut chunks, mut content, mut at) = (vec![], None, 0);
        loop {
            let mut data = vec![0; (size - at).min(CHUNK) as usize];
            if file.read_exact_at(&mut data, at).is_err() { return Ok(None); } // shrank while reading
            let chunk = sha256(&data);
            at += data.len() as u64;
            if size <= INLINE { content = Some(base64::engine::general_purpose::STANDARD.encode(&data)); }
            else if have.insert(chunk.clone()) {
                self.drive.store_chunk(&chunk, &data).map_err(local)?;
                self.drive.hub.put_chunk(data).await?;
            }
            chunks.push(chunk);
            if at >= size { break; }
        }
        let executable = meta.permissions().mode() & 0o100 != 0;
        let id = content_hash(size, &chunks) + if executable { "x" } else { "" };
        let mut change = json!({ "path": path, "base": base, "executable": executable });
        match content {
            Some(c) => change["content"] = c.into(),
            None => {
                change["size"] = size.into();
                change["chunks"] = json!(chunks);
                if let Some(k) = known { change["reuse"] = json!({ "path": k.path, "version": k.version }); }
            }
        }
        let sent = if size <= INLINE { size } else { 0 };
        Ok(Some(Upload { path: path.into(), generation, base, id, size, mtime: mtime_ms(&meta), chunks, change, sent }))
    }

    async fn send(&self, batch: Vec<Upload>) -> Result<(), HubError> {
        let mut ready = vec![];
        for up in batch {
            let current = self.drive.state().remote.get(&up.path).cloned();
            match current {
                Some(r) if r.id.as_deref() == Some(&up.id) => self.finish(&up, r.version, r.at)?, // already there
                Some(r) if r.version != up.base => self.resolve(&up).await?,
                _ => ready.push(up),
            }
        }
        {
            // From here on, deleting or moving one of these has to be recorded even if the hub never had it before.
            let mut s = self.drive.state();
            ready.retain(|u| s.pending.get(&u.path).is_some_and(|p| p.generation == u.generation));
            s.sending = ready.iter().map(|u| u.path.clone()).collect();
        }
        if ready.is_empty() { return Ok(()); }
        let result = self.drive.hub.commit(ready.iter().map(|u| u.change.clone()).collect()).await;
        if !result.as_ref().is_ok_and(|r| r["seq"].is_u64()) { self.drive.state().sending.clear(); }
        let result = match result {
            Err(HubError::Refused(code, m)) if code != 401 => {
                // Find the culprit by sending one at a time.
                if ready.len() == 1 { self.refuse(&ready[0].path, ready[0].generation, &HubError::Refused(code, m)); return Ok(()); }
                for up in ready { Box::pin(self.send(vec![up])).await?; }
                return Ok(());
            }
            r => r?,
        };
        if result["conflicts"].is_array() { return self.refresh().await; } // the next round sees the newer versions
        let at = result["at"].as_i64().unwrap_or(0);
        let done = ready.iter().try_for_each(|up| self.finish(up, result["versions"][&up.path].as_u64().unwrap_or(0), at));
        self.drive.state().sending.clear();
        done?;
        Ok(())
    }

    /// The hub has this content. Stop keeping it locally, unless it was edited again meanwhile.
    fn finish(&self, up: &Upload, version: u64, at: i64) -> Result<(), HubError> {
        let mut s = self.drive.state();
        let done = s.atomically(|s| {
            if s.remote.get(&up.path).is_none_or(|r| r.version < version) { s.set_remote(&up.path, Remote { version, id: Some(up.id.clone()), size: up.size, at })?; }
            s.set_mtime(&up.path, version, up.mtime)?;
            match s.pending.get(&up.path).cloned() {
                Some(p) if p.generation == up.generation => {
                    if up.size <= INLINE { self.drive.store_chunk(&up.chunks[0], &fs::read(s.local(&up.path))?)?; }
                    s.drop_overlay(&up.path)
                }
                Some(p) => s.set_pending(&up.path, Some((version, p.kind))),
                None => Ok(()),
            }
        });
        done.map_err(|e| HubError::Offline(e.to_string()))
    }

    /// Both sides changed the file. Merge if the edits don't touch; otherwise keep ours as a copy beside it.
    async fn resolve(&self, up: &Upload) -> Result<(), HubError> {
        let retry = |e: std::io::Error| HubError::Offline(e.to_string());
        let theirs = self.drive.state().source(&up.path);
        let Some(theirs) = theirs else {
            // Deleted there, edited here: the edit wins.
            let mut s = self.drive.state();
            let version = s.remote.get(&up.path).map_or(0, |r| r.version);
            return s.set_pending(&up.path, Some((version, Kind::Overlay))).map_err(retry);
        };
        let merged = self.merge(up, &theirs).await?;
        let mut s = self.drive.state();
        if s.pending.get(&up.path).is_none_or(|p| p.generation != up.generation) { return Ok(()); } // edited again; next round
        let file = s.local(&up.path);
        if let Some(text) = merged {
            let tmp = self.drive.temp_file();
            fs::write(&tmp, text).and_then(|_| set_executable(&tmp, theirs.executable())).and_then(|_| fs::rename(&tmp, &file)).map_err(retry)?;
            return s.set_pending(&up.path, Some((theirs.version, Kind::Overlay))).map_err(retry);
        }
        let copy = format!("{}.baton-conflict-{:06x}", up.path, rand::random::<u32>() & 0xffffff);
        fs::rename(&file, s.local(&copy)).map_err(retry)?;
        self.conflicts.lock().unwrap().push(json!({ "path": up.path, "problem": format!("Edited in two places. The shared version is in place; yours is {copy}") }));
        s.set_pending(&up.path, None).map_err(retry)
    }

    async fn merge(&self, up: &Upload, theirs: &Source) -> Result<Option<Vec<u8>>, HubError> {
        if up.base == 0 || up.size > MAX_MERGE || theirs.size > MAX_MERGE { return Ok(None); }
        let base = match self.drive.hub.stat(&up.path, up.base).await {
            Ok(b) if b.size <= MAX_MERGE => Source { path: up.path.clone(), version: up.base, id: b.id, size: b.size, mtime: 0 },
            Ok(_) | Err(HubError::Refused(404, _)) => return Ok(None),
            Err(e) => return Err(e),
        };
        let fetch = |e: std::io::Error| HubError::Offline(e.to_string());
        let (base, theirs) = (self.drive.download(&base).await.map_err(fetch)?, self.drive.download(theirs).await.map_err(fetch)?);
        let ours = self.drive.temp_file();
        let copied = fs::copy(self.drive.state().local(&up.path), &ours);
        let text = [&ours, &base, &theirs].iter().all(|f| fs::read(f).is_ok_and(|d| !d.contains(&0)));
        let out = if copied.is_ok() && text { tokio::process::Command::new("git").args(["merge-file", "-p"]).args([&ours, &base, &theirs]).output().await.ok() } else { None };
        for f in [ours, base, theirs] { let _ = fs::remove_file(f); }
        Ok(out.filter(|o| o.status.success()).map(|o| o.stdout))
    }

    // --- status -------------------------------------------------------------

    pub fn report(&self, error: Option<String>) {
        *self.error.lock().unwrap() = error;
        self.write_status();
    }
    pub fn unmount_failed(&self, why: String) {
        self.unmount_failures.lock().unwrap().push(why);
        self.write_status();
    }
    pub fn write_status(&self) {
        let held = self.held();
        let unsaved: Vec<String> = self.drive.state().pending.keys().filter(|p| is_syncable(p)).cloned().collect();
        let error = self.error.lock().unwrap().clone();
        let mut conflicts = self.conflicts.lock().unwrap();
        let excess = conflicts.len().saturating_sub(50);
        conflicts.drain(..excess);
        let state = if error.is_some() { "offline" } else if !held.is_empty() { "needs attention" } else if unsaved.is_empty() { "synced" } else { "saving" };
        let mut status = self.info.clone();
        status["state"] = state.into();
        status["unsaved"] = json!(unsaved);
        status["held"] = json!(held);
        status["problems"] = json!(*conflicts);
        status["error"] = json!(error);
        status["unmountFailures"] = json!(*self.unmount_failures.lock().unwrap());
        let text = status.to_string();
        let file = self.drive.dir.join("status.json");
        if fs::read_to_string(&file).is_ok_and(|old| old == text) { return; }
        let tmp = self.drive.temp_file();
        if fs::write(&tmp, text).is_ok() { let _ = fs::rename(tmp, file); }
    }
}
