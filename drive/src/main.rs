//! baton-drive: mounts a baton workspace. Started by `baton mount`, which passes settings on stdin.

mod drive;
mod hub;
mod nfs;
mod paths;
mod state;
mod sync;

use anyhow::{bail, Context, Result};
use nfsserve::tcp::{NFSTcp, NFSTcpListener};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::signal::unix::{signal, SignalKind};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings { hub: String, token: String, agent: String, name: String, mountpoint: PathBuf, state_dir: PathBuf }

#[tokio::main]
async fn main() -> Result<()> {
    if !cfg!(target_os = "macos") { bail!("Mounting works on macOS only for now. Use `baton watch` to keep a folder in sync."); }
    let settings: Settings = serde_json::from_reader(std::io::stdin()).context("Start this through `baton mount`")?;
    let hub = hub::Hub::new(settings.hub, settings.token, settings.agent)?;
    let me = hub.whoami().await?;
    let drive = Arc::new(drive::Drive::new(hub, settings.state_dir, me)?);

    // The random export name keeps other local users from mounting it without being told.
    let export = format!("{}-{:032x}", settings.name.replace(|c: char| !c.is_ascii_alphanumeric(), "-"), rand::random::<u128>());
    let mut listener = NFSTcpListener::bind("127.0.0.1:0", nfs::Nfs::new(drive.clone())).await?;
    listener.with_export_name(&export);
    let port = listener.get_listen_port();
    let syncer = Arc::new(sync::Syncer::new(drive.clone(), json!({ "pid": std::process::id(), "name": settings.name, "mountpoint": settings.mountpoint })));
    syncer.refresh().await?;
    tokio::spawn(async move { let _ = listener.handle_forever().await; });

    let options = format!("vers=3,tcp,port={port},mountport={port},locallocks,nfc,rsize=131072,wsize=131072,readahead=8,actimeo=1,hard,intr,mutejukebox");
    for attempt in 1.. {
        let mount = Command::new("/sbin/mount_nfs").args(["-o", &options, &format!("127.0.0.1:/{export}")]).arg(&settings.mountpoint).output().await?;
        if mount.status.success() { break; }
        let why = String::from_utf8_lossy(&mount.stderr).trim().to_string();
        // Right after an unmount, macOS can still be letting go of the folder.
        if attempt == 10 || !why.contains("Resource busy") { bail!("Couldn't mount: {why}"); }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    tokio::spawn(syncer.clone().listen());
    let pushing = tokio::spawn(syncer.clone().run());
    syncer.report(None);

    let (mut term, mut int) = (signal(SignalKind::terminate())?, signal(SignalKind::interrupt())?);
    loop {
        tokio::select! { _ = term.recv() => {}, _ = int.recv() => {} }
        // Unmount first: that makes the kernel hand over anything it is still holding.
        let out = Command::new("/sbin/umount").arg(&settings.mountpoint).output().await?;
        let text = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if out.status.success() || text.contains("not currently mounted") { break; }
        syncer.unmount_failed(text);
    }
    pushing.abort();
    let _ = pushing.await;
    // Whatever can't be sent now stays in the state folder and goes out on the next mount.
    let _ = tokio::time::timeout(Duration::from_secs(60), async {
        for _ in 0..5 { if syncer.push(Duration::ZERO).await.is_err() || drive.state().pending.is_empty() { break; } }
    }).await;
    syncer.write_status();
    Ok(())
}
