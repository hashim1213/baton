//! Presents the drive as an NFSv3 server on this machine. macOS can mount that without extra software.

use crate::drive::Drive;
use crate::paths::join;
use crate::state::{mtime_ms, View};
use async_trait::async_trait;
use nfsserve::nfs::*;
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};
use std::io::{Error, ErrorKind};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

pub struct Nfs {
    drive: Arc<Drive>,
    secret: [u8; 16], // in every file handle, so other users on this machine can't make one up
    uid: u32,
    gid: u32,
}

fn status(e: Error) -> nfsstat3 {
    match e.kind() {
        ErrorKind::NotFound => nfsstat3::NFS3ERR_NOENT,
        ErrorKind::PermissionDenied => nfsstat3::NFS3ERR_ACCES,
        ErrorKind::AlreadyExists => nfsstat3::NFS3ERR_EXIST,
        ErrorKind::NotADirectory => nfsstat3::NFS3ERR_NOTDIR,
        ErrorKind::IsADirectory => nfsstat3::NFS3ERR_ISDIR,
        ErrorKind::DirectoryNotEmpty => nfsstat3::NFS3ERR_NOTEMPTY,
        ErrorKind::InvalidInput => nfsstat3::NFS3ERR_INVAL,
        ErrorKind::StorageFull => nfsstat3::NFS3ERR_NOSPC,
        _ => nfsstat3::NFS3ERR_IO,
    }
}
fn time(ms: i64) -> nfstime3 { nfstime3 { seconds: (ms / 1000) as u32, nseconds: (ms % 1000) as u32 * 1_000_000 } }

type Res<T> = Result<T, nfsstat3>;

impl Nfs {
    pub fn new(drive: Arc<Drive>) -> Nfs {
        let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
        Nfs { drive, secret: rand::random(), uid, gid }
    }
    fn path(&self, id: fileid3) -> Res<String> { self.drive.state().path_of(id).ok_or(nfsstat3::NFS3ERR_STALE) }
    fn child(&self, dir: fileid3, name: &filename3) -> Res<String> {
        let name = std::str::from_utf8(name).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0']) { return Err(nfsstat3::NFS3ERR_INVAL); }
        Ok(join(&self.path(dir)?, name))
    }
    fn attr(&self, path: &str) -> Res<fattr3> {
        let mut s = self.drive.state();
        let view = s.view(path).ok_or(nfsstat3::NFS3ERR_NOENT)?;
        let (ftype, mode, size, used, mtime) = match view {
            View::Dir => (ftype3::NF3DIR, 0o755, 4096, 4096, s.dir_time(path)),
            View::Local(m) => (ftype3::NF3REG, m.permissions().mode() & 0o777, m.len(), m.len(), mtime_ms(&m)),
            View::Link(m) => (ftype3::NF3LNK, 0o777, m.len(), 0, mtime_ms(&m)),
            View::Remote(src) => (ftype3::NF3REG, if src.executable() { 0o755 } else { 0o644 }, src.size, 0, src.mtime),
        };
        Ok(fattr3 {
            ftype, mode, nlink: 1, uid: self.uid, gid: self.gid, size, used, rdev: specdata3::default(), fsid: 0,
            fileid: s.id_of(path), atime: time(mtime), mtime: time(mtime), ctime: time(mtime),
        })
    }
    async fn apply(&self, path: &str, set: &sattr3) -> Res<()> {
        if let set_size3::size(n) = set.size { self.drive.truncate(path, n).await.map_err(status)?; }
        if let set_mode3::mode(m) = set.mode { self.drive.set_executable(path, m & 0o100 != 0).map_err(status)?; }
        if let set_mtime::SET_TO_CLIENT_TIME(t) = set.mtime {
            self.drive.set_mtime(path, t.seconds as i64 * 1000 + t.nseconds as i64 / 1_000_000).map_err(status)?;
        }
        Ok(())
    }
}

#[async_trait]
impl NFSFileSystem for Nfs {
    fn capabilities(&self) -> VFSCapabilities { VFSCapabilities::ReadWrite }
    fn root_dir(&self) -> fileid3 { 1 }

    async fn lookup(&self, dir: fileid3, name: &filename3) -> Res<fileid3> {
        if &name[..] == b"." { return Ok(dir); }
        if &name[..] == b".." { let p = self.path(dir)?; return Ok(self.drive.state().id_of(crate::paths::parent(&p))); }
        let path = self.child(dir, name)?;
        let mut s = self.drive.state();
        if s.view(&path).is_none() { return Err(nfsstat3::NFS3ERR_NOENT); }
        Ok(s.id_of(&path))
    }
    async fn getattr(&self, id: fileid3) -> Res<fattr3> {
        self.attr(&self.path(id)?).map_err(|_| nfsstat3::NFS3ERR_STALE)
    }
    async fn setattr(&self, id: fileid3, set: sattr3) -> Res<fattr3> {
        let path = self.path(id)?;
        self.apply(&path, &set).await?;
        self.attr(&path)
    }
    async fn read(&self, id: fileid3, offset: u64, count: u32) -> Res<(Vec<u8>, bool)> {
        let path = self.path(id)?;
        // On a slow connection, ask the kernel to try again rather than let it think the drive died.
        match tokio::time::timeout(Duration::from_secs(20), self.drive.read(&path, offset, count as usize)).await {
            Ok(r) => r.map_err(status),
            Err(_) => Err(nfsstat3::NFS3ERR_JUKEBOX),
        }
    }
    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Res<fattr3> {
        let path = self.path(id)?;
        self.drive.write(&path, offset, data).await.map_err(status)?;
        self.attr(&path)
    }
    async fn create(&self, dir: fileid3, name: &filename3, set: sattr3) -> Res<(fileid3, fattr3)> {
        let path = self.child(dir, name)?;
        if self.drive.state().view(&path).is_none() { self.drive.create(&path).map_err(status)?; }
        self.apply(&path, &set).await?;
        let attr = self.attr(&path)?;
        Ok((attr.fileid, attr))
    }
    async fn create_exclusive(&self, dir: fileid3, name: &filename3) -> Res<fileid3> {
        let path = self.child(dir, name)?;
        if self.drive.state().view(&path).is_some() { return Err(nfsstat3::NFS3ERR_EXIST); }
        self.drive.create(&path).map_err(status)?;
        Ok(self.attr(&path)?.fileid)
    }
    async fn mkdir(&self, dir: fileid3, name: &filename3) -> Res<(fileid3, fattr3)> {
        let path = self.child(dir, name)?;
        self.drive.state().make_dir(&path).map_err(status)?;
        let attr = self.attr(&path)?;
        Ok((attr.fileid, attr))
    }
    async fn remove(&self, dir: fileid3, name: &filename3) -> Res<()> {
        let path = self.child(dir, name)?;
        // The library sends both REMOVE and RMDIR here.
        let is_dir = matches!(self.drive.state().view(&path), Some(View::Dir));
        if is_dir { self.drive.state().remove_dir(&path) } else { self.drive.remove(&path) }.map_err(status)
    }
    async fn rename(&self, from_dir: fileid3, from: &filename3, to_dir: fileid3, to: &filename3) -> Res<()> {
        let (from, to) = (self.child(from_dir, from)?, self.child(to_dir, to)?);
        self.drive.rename(&from, &to).map_err(status)
    }
    async fn readdir(&self, dir: fileid3, after: fileid3, max: usize) -> Res<ReadDirResult> {
        let path = self.path(dir)?;
        let (names, after) = {
            let s = self.drive.state();
            if !matches!(s.view(&path), Some(View::Dir)) { return Err(nfsstat3::NFS3ERR_NOTDIR); }
            // By name, so a listing survives entries being deleted as it goes (rm -r).
            let after = s.path_of(after).filter(|_| after != 0).map(|p| p.rsplit('/').next().unwrap().to_string());
            (s.children(&path), after)
        };
        let mut rest = names.into_iter().filter(|n| after.as_ref().is_none_or(|a| n > a)).peekable();
        let mut entries = vec![];
        while entries.len() < max {
            let Some(name) = rest.next() else { break };
            if let Ok(attr) = self.attr(&join(&path, &name)) { entries.push(DirEntry { fileid: attr.fileid, name: name.into_bytes().into(), attr }); }
        }
        Ok(ReadDirResult { entries, end: rest.peek().is_none() })
    }
    async fn symlink(&self, dir: fileid3, name: &filename3, target: &nfspath3, _: &sattr3) -> Res<(fileid3, fattr3)> {
        let path = self.child(dir, name)?;
        let target = std::str::from_utf8(target).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        self.drive.symlink(&path, target).map_err(status)?;
        let attr = self.attr(&path)?;
        Ok((attr.fileid, attr))
    }
    async fn readlink(&self, id: fileid3) -> Res<nfspath3> {
        let path = self.path(id)?;
        let target = std::fs::read_link(self.drive.state().local(&path)).map_err(status)?;
        Ok(target.into_os_string().into_encoded_bytes().into())
    }

    fn id_to_fh(&self, id: fileid3) -> nfs_fh3 { nfs_fh3 { data: [&self.secret[..], &id.to_le_bytes()].concat() } }
    fn fh_to_id(&self, fh: &nfs_fh3) -> Res<fileid3> {
        match fh.data.split_at_checked(16) {
            Some((secret, id)) if secret == self.secret => id.try_into().map(u64::from_le_bytes).map_err(|_| nfsstat3::NFS3ERR_BADHANDLE),
            _ => Err(nfsstat3::NFS3ERR_STALE),
        }
    }
}

