//! Talks to the hub, and computes the same content ids as src/content.js.

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

pub const CHUNK: u64 = 4 * 1024 * 1024;

pub fn sha256(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}
pub fn content_hash(size: u64, chunks: &[String]) -> String {
    match chunks {
        [only] => only.clone(),
        _ => sha256(format!("baton-chunks-v1\n{size}\n{}", chunks.join("\n")).as_bytes()),
    }
}

#[derive(Debug)]
pub enum HubError {
    /// The hub answered with an error.
    Refused(u16, String),
    /// No usable answer; worth retrying.
    Offline(String),
}
impl std::fmt::Display for HubError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            HubError::Refused(_, m) => write!(f, "{m}"),
            HubError::Offline(m) => write!(f, "Can't reach the hub: {m}"),
        }
    }
}
impl std::error::Error for HubError {}
type Result<T> = std::result::Result<T, HubError>;

#[derive(Deserialize, Clone, Debug)]
pub struct Me {
    pub role: String,
    pub scope: Option<Vec<String>>,
    pub instructions: bool,
}
#[derive(Deserialize, Debug)]
pub struct Change {
    pub path: String,
    pub version: u64,
    pub id: Option<String>,
    pub size: Option<u64>,
    pub at: i64,
}
#[derive(Deserialize, Debug)]
pub struct Changes {
    pub seq: u64,
    pub files: Vec<Change>,
}
#[derive(Deserialize)]
pub struct Stat {
    pub id: String,
    pub size: u64,
    pub chunks: Vec<String>,
}

pub struct Hub {
    url: String,
    token: String,
    agent: String,
    http: reqwest::Client,
}

impl Hub {
    pub fn new(url: String, token: String, agent: String) -> anyhow::Result<Hub> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Hub { url, token, agent, http })
    }

    async fn send(&self, op: &str, body: reqwest::Body) -> Result<Vec<u8>> {
        let offline = |e: reqwest::Error| HubError::Offline(e.without_url().to_string());
        let res = self.http.post(format!("{}/v1/{op}", self.url)).bearer_auth(&self.token)
            .header("x-baton-agent", &self.agent).body(body).send().await.map_err(offline)?;
        let status = res.status().as_u16();
        let bytes = res.bytes().await.map_err(offline)?.to_vec();
        if status == 200 {
            return Ok(bytes);
        }
        let message = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["error"].as_str().map(String::from));
        // A proxy answers 502-504 while the hub restarts.
        match message {
            Some(m) if status != 500 => Err(HubError::Refused(status, m)),
            _ => Err(HubError::Offline(format!("the hub returned {status}"))),
        }
    }
    async fn call<T: serde::de::DeserializeOwned>(&self, op: &str, args: Value) -> Result<T> {
        let bytes = self.send(op, args.to_string().into()).await?;
        serde_json::from_slice(&bytes).map_err(|e| HubError::Offline(format!("unexpected answer: {e}")))
    }

    pub async fn whoami(&self) -> Result<Me> { self.call("whoami", json!({})).await }
    pub async fn changes(&self, since: u64) -> Result<Changes> { self.call("changes", json!({ "since": since })).await }
    pub async fn watch(&self, since: u64) -> Result<u64> {
        let v: Value = self.call("watch", json!({ "since": since })).await?;
        Ok(v["seq"].as_u64().unwrap_or(since))
    }
    pub async fn stat(&self, path: &str, version: u64) -> Result<Stat> {
        self.call("stat", json!({ "path": path, "version": version })).await
    }
    pub async fn read_chunk(&self, path: &str, version: u64, index: u64) -> Result<Vec<u8>> {
        self.send("readChunk", json!({ "path": path, "version": version, "index": index }).to_string().into()).await
    }
    pub async fn put_chunk(&self, data: Vec<u8>) -> Result<()> { self.send("putChunk", data.into()).await.map(|_| ()) }
    pub async fn commit(&self, changes: Vec<Value>) -> Result<Value> { self.call("commit", json!({ "changes": changes })).await }
}

#[cfg(test)]
mod tests {
    #[test]
    fn content_ids_match_the_hub() {
        // Values from src/content.js.
        assert_eq!(super::sha256(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(super::content_hash(5, &["a".into(), "b".into()]), "61c65311539e509f00613169111851c71d2170fc2996d0b9cacd70979ef82362");
    }
}
