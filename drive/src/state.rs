//! What the drive looks like right now: the hub's files with this machine's unsynced changes on top.
//!
//! Local content lives as ordinary files in `overlay/`, at the same relative path. That covers edits waiting to
//! upload, files that never sync (.git, node_modules, .env), symlinks and empty folders. `pending` records what
//! still has to be sent. Both survive a crash, so nothing written to the drive depends on this process.

use crate::paths::{is_syncable, join, parent};
use anyhow::Result;
use rusqlite::{params, Connection};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, Metadata};
use std::io::{Error, ErrorKind};
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Content the hub has, at a path and version that can be read.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub path: String,
    pub version: u64,
    pub id: String,
    pub size: u64,
    pub mtime: i64,
}
impl Source {
    pub fn hash(&self) -> &str { &self.id[..64] }
    pub fn executable(&self) -> bool { self.id.len() > 64 }
}

#[derive(Clone, Debug)]
pub struct Remote {
    pub version: u64,
    pub id: Option<String>, // None = deleted; kept because re-creating the file needs its version
    pub size: u64,
    pub at: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Deleted,
    /// Renamed, or its executable bit changed: hub content that needs no upload.
    Ref(Source),
    /// Content is in overlay/.
    Overlay,
}
#[derive(Clone, Debug)]
pub struct Pending {
    pub base: u64, // hub version this change started from; 0 = none
    pub kind: Kind,
    pub touched: Instant,
    pub generation: u64, // changes with every edit, so an upload can tell it was overtaken
}

pub enum View {
    Dir,
    Local(Metadata),
    Link(Metadata),
    Remote(Source),
}

pub struct State {
    pub remote: BTreeMap<String, Remote>,
    pub pending: BTreeMap<String, Pending>,
    /// Paths in a commit that hasn't been answered. The hub may already have them.
    pub sending: BTreeSet<String>,
    pub seq: u64,
    mtimes: HashMap<String, (u64, i64)>, // times of files uploaded from here, so an upload doesn't change them
    ids: HashMap<u64, String>,
    by_path: HashMap<String, u64>,
    next_id: u64,
    dir_times: HashMap<String, i64>,
    started: i64,
    generation: u64,
    pub overlay: PathBuf,
    db: Connection,
}

pub fn now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64 }
pub fn mtime_ms(m: &Metadata) -> i64 { m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64) }
fn fail(kind: ErrorKind) -> Error { Error::from(kind) }
fn missing_ok(r: std::io::Result<()>) -> std::io::Result<()> { match r { Err(e) if e.kind() == ErrorKind::NotFound => Ok(()), r => r } }

/// Everything strictly inside `dir`.
fn inside<'a, T>(map: &'a BTreeMap<String, T>, dir: &str) -> impl Iterator<Item = (&'a String, &'a T)> {
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let start = prefix.clone();
    map.range::<String, _>((Bound::Included(start), Bound::Unbounded)).take_while(move |(p, _)| p.starts_with(&prefix))
}

impl State {
    pub fn open(dir: &Path) -> Result<State> {
        let overlay = dir.join("overlay");
        fs::create_dir_all(&overlay)?;
        let db = Connection::open(dir.join("state.db"))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
             CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER);
             CREATE TABLE IF NOT EXISTS remote(path TEXT PRIMARY KEY, version INTEGER, id TEXT, size INTEGER, at INTEGER);
             CREATE TABLE IF NOT EXISTS mtimes(path TEXT PRIMARY KEY, version INTEGER, mtime INTEGER);
             CREATE TABLE IF NOT EXISTS pending(path TEXT PRIMARY KEY, base INTEGER, kind TEXT,
               src_path TEXT, src_version INTEGER, src_id TEXT, src_size INTEGER, src_mtime INTEGER);",
        )?;
        let mut s = State {
            remote: BTreeMap::new(), pending: BTreeMap::new(), sending: BTreeSet::new(), seq: 0, mtimes: HashMap::new(),
            ids: HashMap::from([(1, String::new())]), by_path: HashMap::from([(String::new(), 1)]), next_id: 2,
            dir_times: HashMap::new(), started: now_ms(), generation: 0, overlay, db,
        };
        s.seq = s.db.query_row("SELECT v FROM meta WHERE k = 'seq'", [], |r| r.get(0)).unwrap_or(0);
        s.remote = s.db.prepare("SELECT path, version, id, size, at FROM remote")?
            .query_map([], |r| Ok((r.get(0)?, Remote { version: r.get(1)?, id: r.get(2)?, size: r.get(3)?, at: r.get(4)? })))?.collect::<Result<_, _>>()?;
        s.mtimes = s.db.prepare("SELECT path, version, mtime FROM mtimes")?
            .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?.collect::<Result<_, _>>()?;
        s.pending = s.db.prepare("SELECT path, base, kind, src_path, src_version, src_id, src_size, src_mtime FROM pending")?
            .query_map([], |r| {
                let kind = match r.get::<_, String>(2)?.as_str() {
                    "deleted" => Kind::Deleted,
                    "ref" => Kind::Ref(Source { path: r.get(3)?, version: r.get(4)?, id: r.get(5)?, size: r.get(6)?, mtime: r.get(7)? }),
                    _ => Kind::Overlay,
                };
                Ok((r.get(0)?, Pending { base: r.get(1)?, kind, touched: Instant::now(), generation: 0 }))
            })?.collect::<Result<_, _>>()?;
        // Reconcile with the disk, in case the last run stopped between the two.
        let lost: Vec<String> = s.pending.iter().filter(|(p, e)| e.kind == Kind::Overlay && !s.overlay.join(p).is_file()).map(|(p, _)| p.clone()).collect();
        for path in lost { s.set_pending(&path, None)?; }
        s.adopt_files("")?;
        Ok(s)
    }

    pub fn local(&self, path: &str) -> PathBuf { self.overlay.join(path) }

    // --- looking ------------------------------------------------------------

    pub fn view(&self, path: &str) -> Option<View> {
        if path.is_empty() { return Some(View::Dir); }
        if let Ok(m) = fs::symlink_metadata(self.local(path)) {
            return Some(if m.is_dir() { View::Dir } else if m.is_symlink() { View::Link(m) } else { View::Local(m) });
        }
        match self.pending.get(path).map(|p| &p.kind) {
            Some(Kind::Ref(src)) => return Some(View::Remote(src.clone())),
            Some(_) => {}
            None => if let Some(src) = self.source(path) { return Some(View::Remote(src)); }
        }
        self.has_hub_children(path).then_some(View::Dir)
    }

    /// The hub's own version of a file.
    pub fn source(&self, path: &str) -> Option<Source> {
        let r = self.remote.get(path)?;
        let mtime = self.mtimes.get(path).filter(|(v, _)| *v == r.version).map_or(r.at, |(_, m)| *m);
        Some(Source { path: path.into(), version: r.version, id: r.id.clone()?, size: r.size, mtime })
    }

    fn has_hub_children(&self, dir: &str) -> bool {
        inside(&self.pending, dir).any(|(_, p)| matches!(p.kind, Kind::Ref(_)))
            || inside(&self.remote, dir).any(|(p, r)| r.id.is_some() && !self.pending.contains_key(p))
    }

    pub fn children(&self, dir: &str) -> BTreeSet<String> {
        let mut names = BTreeSet::new();
        for e in fs::read_dir(self.local(dir)).into_iter().flatten().flatten() {
            // macOS keeps extended attributes in "._" files. They work when asked for by name, but would only clutter listings.
            if let Ok(name) = e.file_name().into_string() { if !name.starts_with("._") { names.insert(name); } }
        }
        let skip = if dir.is_empty() { 0 } else { dir.len() + 1 };
        let prefix = &dir[..];
        let mut add = |p: &str| { names.insert(p[skip..].split('/').next().unwrap().to_string()); };
        for (p, e) in inside(&self.pending, prefix) { if matches!(e.kind, Kind::Ref(_)) { add(p); } }
        for (p, r) in inside(&self.remote, prefix) { if r.id.is_some() && !self.pending.contains_key(p) { add(p); } }
        names
    }

    pub fn dir_time(&self, dir: &str) -> i64 { *self.dir_times.get(dir).unwrap_or(&self.started) }
    /// Clients cache listings by the folder's time, so it has to move whenever the listing might have.
    fn bump(&mut self, path: &str) {
        let mut dir = path;
        while !dir.is_empty() {
            dir = parent(dir);
            let next = now_ms().max(self.dir_time(dir) + 1);
            self.dir_times.insert(dir.into(), next);
        }
    }

    pub fn id_of(&mut self, path: &str) -> u64 {
        if let Some(id) = self.by_path.get(path) { return *id; }
        let id = self.next_id;
        self.next_id += 1;
        self.ids.insert(id, path.into());
        self.by_path.insert(path.into(), id);
        id
    }
    pub fn path_of(&self, id: u64) -> Option<String> { self.ids.get(&id).cloned() }
    fn move_ids(&mut self, from: &str, to: &str) {
        self.by_path.remove(to);
        let prefix = format!("{from}/");
        let moved: Vec<String> = self.by_path.keys().filter(|p| *p == from || p.starts_with(&prefix)).cloned().collect();
        for old in moved {
            let id = self.by_path.remove(&old).unwrap();
            let new = format!("{to}{}", &old[from.len()..]);
            self.ids.insert(id, new.clone());
            self.by_path.insert(new, id);
        }
    }

    // --- recording ----------------------------------------------------------

    pub fn atomically<T>(&mut self, f: impl FnOnce(&mut State) -> std::io::Result<T>) -> std::io::Result<T> {
        self.db.execute_batch("BEGIN").map_err(Error::other)?;
        let result = f(self);
        // Files on disk have already moved, so keep the matching records even if a later step failed.
        self.db.execute_batch("COMMIT").map_err(Error::other)?;
        result
    }

    pub fn set_pending(&mut self, path: &str, kind: Option<(u64, Kind)>) -> std::io::Result<()> {
        self.bump(path);
        let Some((base, kind)) = kind else {
            if self.pending.remove(path).is_some() { self.db.prepare_cached("DELETE FROM pending WHERE path = ?").and_then(|mut q| q.execute([path])).map_err(Error::other)?; }
            return Ok(());
        };
        self.generation += 1;
        let (name, src) = match &kind { Kind::Deleted => ("deleted", None), Kind::Ref(s) => ("ref", Some(s)), Kind::Overlay => ("overlay", None) };
        self.db.prepare_cached("INSERT OR REPLACE INTO pending VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
            .and_then(|mut q| q.execute(params![path, base, name, src.map(|s| &s.path), src.map(|s| s.version), src.map(|s| &s.id), src.map(|s| s.size), src.map(|s| s.mtime)]))
            .map_err(Error::other)?;
        self.pending.insert(path.into(), Pending { base, kind, touched: Instant::now(), generation: self.generation });
        Ok(())
    }
    pub fn base_of(&self, path: &str) -> u64 {
        self.pending.get(path).map(|p| p.base).or_else(|| self.remote.get(path).map(|r| r.version)).unwrap_or(0)
    }

    /// Notes that overlay/<path> was just written.
    pub fn touch(&mut self, path: &str) -> std::io::Result<()> {
        if !is_syncable(path) { return Ok(()); }
        self.generation += 1;
        let generation = self.generation;
        match self.pending.get_mut(path) {
            Some(p) if p.kind == Kind::Overlay => { p.touched = Instant::now(); p.generation = generation; Ok(()) }
            _ => { let base = self.base_of(path); self.set_pending(path, Some((base, Kind::Overlay))) }
        }
    }

    pub fn set_remote(&mut self, path: &str, r: Remote) -> std::io::Result<()> {
        self.db.prepare_cached("INSERT OR REPLACE INTO remote VALUES(?, ?, ?, ?, ?)").and_then(|mut q| q.execute(params![path, r.version, r.id, r.size, r.at])).map_err(Error::other)?;
        self.remote.insert(path.into(), r);
        self.bump(path);
        Ok(())
    }
    pub fn set_mtime(&mut self, path: &str, version: u64, mtime: i64) -> std::io::Result<()> {
        self.db.prepare_cached("INSERT OR REPLACE INTO mtimes VALUES(?, ?, ?)").and_then(|mut q| q.execute(params![path, version, mtime])).map_err(Error::other)?;
        self.mtimes.insert(path.into(), (version, mtime));
        Ok(())
    }
    pub fn set_seq(&mut self, seq: u64) -> std::io::Result<()> {
        self.db.execute("INSERT OR REPLACE INTO meta VALUES('seq', ?)", [seq]).map_err(Error::other)?;
        self.seq = seq;
        Ok(())
    }

    // --- changing -----------------------------------------------------------

    pub fn make_parents(&self, path: &str) -> std::io::Result<()> { fs::create_dir_all(self.local(parent(path))) }

    fn on_hub(&self, path: &str) -> bool { self.sending.contains(path) || self.remote.get(path).is_some_and(|r| r.id.is_some()) }

    /// The path no longer exists here. Records a deletion if the hub still has the file.
    fn forget(&mut self, path: &str) -> std::io::Result<()> {
        let live = self.on_hub(path);
        let base = self.base_of(path);
        self.set_pending(path, (live && is_syncable(path)).then_some((base, Kind::Deleted)))?;
        // Emptying a folder must not make it vanish; hub folders exist only through their files.
        self.make_parents(path)
    }

    pub fn remove(&mut self, path: &str) -> std::io::Result<()> {
        match self.view(path) {
            None => return Err(fail(ErrorKind::NotFound)),
            Some(View::Dir) => return Err(fail(ErrorKind::IsADirectory)),
            Some(View::Local(_) | View::Link(_)) => fs::remove_file(self.local(path))?,
            Some(View::Remote(_)) => {}
        }
        self.by_path.remove(path);
        self.forget(path)
    }

    pub fn remove_dir(&mut self, path: &str) -> std::io::Result<()> {
        match self.view(path) {
            None => return Err(fail(ErrorKind::NotFound)),
            Some(View::Dir) => {}
            Some(_) => return Err(fail(ErrorKind::NotADirectory)),
        }
        if !self.children(path).is_empty() { return Err(fail(ErrorKind::DirectoryNotEmpty)); }
        remove_sidecars(&self.local(path));
        missing_ok(fs::remove_dir(self.local(path)))?;
        self.by_path.remove(path);
        self.bump(path);
        self.make_parents(path)
    }

    pub fn make_dir(&mut self, path: &str) -> std::io::Result<()> {
        if self.view(path).is_some() { return Err(fail(ErrorKind::AlreadyExists)); }
        fs::create_dir_all(self.local(path))?;
        self.bump(path);
        Ok(())
    }

    /// Puts a finished local file, or hub content, at `path`.
    fn put(&mut self, path: &str, src: Option<Source>) -> std::io::Result<()> {
        let base = self.base_of(path);
        let live = self.on_hub(path);
        let kind = match src {
            // Moved back to where it came from.
            Some(src) if !self.sending.contains(path) && self.source(path).is_some_and(|s| s.version == src.version && s.id == src.id && src.path == path) => None,
            Some(src) => Some((base, Kind::Ref(src))),
            None if !is_syncable(path) => None,
            None if self.local(path).symlink_metadata().is_ok_and(|m| m.is_file()) => Some((base, Kind::Overlay)),
            None => live.then_some((base, Kind::Deleted)), // a symlink stays local; it hides the hub's file
        };
        self.set_pending(path, kind)
    }

    /// Every hub-backed file inside a folder, as it appears here.
    pub fn hub_files(&self, dir: &str) -> Vec<(String, Source)> {
        let mut files: Vec<_> = inside(&self.pending, dir).filter_map(|(p, e)| match &e.kind { Kind::Ref(s) => Some((p.clone(), s.clone())), _ => None }).collect();
        files.extend(inside(&self.remote, dir).filter(|(p, _)| !self.pending.contains_key(*p) && fs::symlink_metadata(self.local(p)).is_err()).filter_map(|(p, _)| Some((p.clone(), self.source(p)?))));
        files
    }

    pub fn rename(&mut self, from: &str, to: &str) -> std::io::Result<()> {
        if from == to { return Ok(()); }
        let source = self.view(from).ok_or(fail(ErrorKind::NotFound))?;
        let target = self.view(to);
        if let View::Dir = source {
            if to.starts_with(&format!("{from}/")) { return Err(fail(ErrorKind::InvalidInput)); }
            match target {
                Some(View::Dir) if !self.children(to).is_empty() => return Err(fail(ErrorKind::DirectoryNotEmpty)),
                Some(View::Dir) | None => {}
                Some(_) => return Err(fail(ErrorKind::NotADirectory)),
            }
            let moved = |p: &str| format!("{to}{}", &p[from.len()..]);
            let edited: Vec<String> = inside(&self.pending, from).filter(|(_, e)| e.kind == Kind::Overlay).map(|(p, _)| p.clone()).collect();
            let hub_files = self.hub_files(from);
            remove_sidecars(&self.local(to));
            missing_ok(fs::remove_dir(self.local(to)))?;
            self.make_parents(to)?;
            match fs::rename(self.local(from), self.local(to)) {
                Err(e) if e.kind() == ErrorKind::NotFound => fs::create_dir_all(self.local(to))?,
                r => r?,
            }
            for (path, src) in hub_files { self.put(&moved(&path), Some(src))?; self.forget(&path)?; }
            for path in edited { self.forget(&path)?; }
            self.adopt_files(to)?;
            remove_empty_dirs(&self.local(from));
            self.make_parents(from)?;
        } else {
            if let Some(View::Dir) = target { return Err(fail(ErrorKind::IsADirectory)); }
            missing_ok(fs::remove_file(self.local(to)))?;
            if let View::Remote(src) = source { self.put(to, Some(src))?; } else {
                self.make_parents(to)?;
                fs::rename(self.local(from), self.local(to))?;
                self.put(to, None)?;
            }
            self.forget(from)?;
        }
        self.move_ids(from, to);
        self.bump(from);
        self.bump(to);
        Ok(())
    }

    /// Marks syncable files in overlay/ that have no record yet as waiting to upload.
    fn adopt_files(&mut self, dir: &str) -> std::io::Result<()> {
        for e in fs::read_dir(self.local(dir)).into_iter().flatten().flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            let (path, kind) = (join(dir, &name), e.file_type()?);
            if !is_syncable(&path) { continue; }
            if kind.is_dir() { self.adopt_files(&path)?; }
            else if kind.is_file() && self.pending.get(&path).is_none_or(|p| p.kind != Kind::Overlay) { self.put(&path, None)?; }
        }
        Ok(())
    }

    /// The hub now has what overlay/<path> held.
    pub fn drop_overlay(&mut self, path: &str) -> std::io::Result<()> {
        missing_ok(fs::remove_file(self.local(path)))?;
        self.set_pending(path, None)?;
        let mut dir = parent(path);
        while !dir.is_empty() && self.has_hub_children(dir) && fs::remove_dir(self.local(dir)).is_ok() { dir = parent(dir); }
        Ok(())
    }
}

fn remove_sidecars(dir: &Path) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_name().as_encoded_bytes().starts_with(b"._") { let _ = fs::remove_file(e.path()); }
    }
}

fn remove_empty_dirs(dir: &Path) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) { remove_empty_dirs(&e.path()); }
    }
    let _ = fs::remove_dir(dir);
}
