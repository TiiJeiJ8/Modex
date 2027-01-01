//! Desktop-only update state. The Node and Rust launchers share updates.json.
use crate::{
    devices::{now, write_json},
    installer,
};
use bytes::Bytes;
use http_body_util::{BodyExt, Empty, Limited};
use hyper::{Request, StatusCode, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::watch, time::timeout};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, pki_types::ServerName},
};
use tokio_util::sync::CancellationToken;
use url::Url;

const VERSION: &str = env!("MODEX_VERSION");
const LATEST: &str = "https://api.github.com/repos/TiiJeiJ8/Modex/releases/latest";
const DOWNLOAD: &str = "https://github.com/TiiJeiJ8/Modex/releases/download/";
const SETTINGS_ERROR: &str = "更新设置无效。";

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    auto_check: bool,
    auto_install: bool,
    hours: u64,
}
impl Preferences {
    fn parse(value: &Value) -> Result<Self, &'static str> {
        let settings: Self = serde_json::from_value(value.clone()).map_err(|_| SETTINGS_ERROR)?;
        if !matches!(settings.hours, 1 | 6 | 24) {
            return Err(SETTINGS_ERROR);
        }
        Ok(settings)
    }
}
fn version(text: &str) -> Option<[u32; 3]> {
    let mut parts = text.strip_prefix('v').unwrap_or(text).split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = parts.next()?;
        if part.len() > 9
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        *number = part.parse().ok()?;
    }
    parts.next().is_none().then_some(numbers)
}
fn notes(body: &str) -> Value {
    let mut sections = [String::new(), String::new()];
    let mut section = None;
    for line in body.lines() {
        if let Some(title) = line
            .strip_prefix("##")
            .or_else(|| line.strip_prefix('#'))
            .filter(|s| s.starts_with(char::is_whitespace))
        {
            section = match title.trim() {
                "简体中文" => Some(0usize),
                "English" => Some(1),
                _ => None,
            };
        } else if let Some(index) = section {
            sections[index].push_str(line);
            sections[index].push('\n');
        }
    }
    let [zh, en] = sections.map(|s| {
        String::from_utf16_lossy(&s.trim().encode_utf16().take(16000).collect::<Vec<_>>())
    });
    json!({"zh-CN":zh,"en":en})
}
#[derive(Clone, Debug)]
struct Release {
    version: String,
    notes: Value,
    url: String,
    digest: String,
    size: usize,
}
fn release(data: &Value) -> Result<Option<Release>, &'static str> {
    if data["draft"] == true || data["prerelease"] == true {
        return Ok(None);
    }
    let tag = data["tag_name"].as_str().ok_or("asset")?;
    if version(tag).ok_or("asset")? <= version(VERSION).ok_or("asset")? {
        return Ok(None);
    }
    let asset = data["assets"]
        .as_array()
        .and_then(|items| items.iter().find(|a| a["name"] == installer::ASSET))
        .ok_or("asset")?;
    let url = format!("{DOWNLOAD}{tag}/{}", installer::ASSET);
    let size = asset["size"]
        .as_u64()
        .filter(|n| (2..=134217728).contains(n))
        .ok_or("asset")?;
    let digest = asset["digest"]
        .as_str()
        .and_then(|d| d.strip_prefix("sha256:"))
        .filter(|d| {
            d.len() == 64
                && d.bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .ok_or("asset")?;
    if asset["browser_download_url"] != url {
        return Err("asset");
    }
    Ok(Some(Release {
        version: tag.trim_start_matches('v').into(),
        notes: notes(data["body"].as_str().unwrap_or_default()),
        url,
        digest: digest.into(),
        size: size as usize,
    }))
}
fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url
            .domain()
            .is_some_and(|name| name == "github.com" || name.ends_with(".githubusercontent.com"))
}
pub(crate) async fn fetch(
    address: &str,
    limit: usize,
    metadata: bool,
    progress: impl Fn(usize),
) -> Result<Option<Vec<u8>>, &'static str> {
    let error = if metadata { "check" } else { "download" };
    let mut url = Url::parse(address).map_err(|_| error)?;
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[allow(deprecated)]
    let config = ClientConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| error)?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let connector = TlsConnector::from(Arc::new(config));
    for _ in 0..5 {
        if !metadata && !allowed(&url) {
            return Err(error);
        }
        let host = url.domain().ok_or(error)?;
        let stream = tokio::net::TcpStream::connect((host, 443))
            .await
            .map_err(|_| error)?;
        let tls = connector
            .connect(
                ServerName::try_from(host.to_owned()).map_err(|_| error)?,
                stream,
            )
            .await
            .map_err(|_| error)?;
        let (mut sender, connection) = http1::handshake(TokioIo::new(tls))
            .await
            .map_err(|_| error)?;
        let request = Request::get(&url[url::Position::BeforePath..url::Position::AfterQuery])
            .header(header::HOST, host)
            .header(header::USER_AGENT, concat!("Modex/", env!("MODEX_VERSION")))
            .header(
                header::ACCEPT,
                if metadata {
                    "application/vnd.github+json"
                } else {
                    "application/octet-stream"
                },
            )
            .body(Empty::<Bytes>::new())
            .map_err(|_| error)?;
        let base = url.clone();
        let progress = &progress;
        let receive = async move {
            let response = sender.send_request(request).await.map_err(|_| error)?;
            if response.status().is_redirection() && !metadata {
                let target = response
                    .headers()
                    .get(header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or(error)?;
                return Ok(Download::Redirect(base.join(target).map_err(|_| error)?));
            }
            if metadata && response.status() == StatusCode::NOT_FOUND {
                return Ok(Download::Data(None));
            }
            if response.status() != StatusCode::OK {
                return Err(error);
            }
            let mut body = Limited::new(response.into_body(), limit);
            let mut bytes = Vec::new();
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| if metadata { error } else { "integrity" })?;
                if let Some(data) = frame.data_ref() {
                    bytes.extend_from_slice(data);
                    progress(bytes.len());
                }
            }
            Ok(Download::Data(Some(bytes)))
        };
        tokio::pin!(receive);
        let response = tokio::select! {r=&mut receive=>r,_=connection=>receive.await}?;
        match response {
            Download::Redirect(target) => url = target,
            Download::Data(bytes) => return Ok(bytes),
        }
    }
    Err(error)
}
enum Download {
    Redirect(Url),
    Data(Option<Vec<u8>>),
}
struct State {
    preferences: Preferences,
    checked: u64,
    status: &'static str,
    error: Option<&'static str>,
    release: Option<Release>,
    staged: Option<installer::Staged>,
    retry: u64,
    closing: bool,
}
impl State {
    fn read(dir: &Path) -> Self {
        let data = fs::read(dir.join("updates.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .unwrap_or_default();
        let preferences = Preferences {
            auto_check: data["autoCheck"] != false,
            auto_install: data["autoInstall"] == true,
            hours: data["hours"]
                .as_u64()
                .filter(|n| matches!(n, 1 | 6 | 24))
                .unwrap_or(6),
        };
        let checked = data["checked"]
            .as_u64()
            .filter(|&t| t <= now() && data["version"] == VERSION)
            .unwrap_or_default();
        let failed = fs::remove_file(dir.join("update-failed")).is_ok();
        let status = match data["status"].as_str() {
            _ if failed => "failed",
            Some("current") if checked > 0 => "current",
            Some("unpublished") if checked > 0 => "unpublished",
            _ => "idle",
        };
        Self {
            preferences,
            status,
            checked,
            error: failed.then_some("install"),
            retry: if failed { now() } else { 0 },
            release: None,
            staged: None,
            closing: false,
        }
    }
    fn persist(&self, dir: &Path) -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let mut data = json!(self.preferences);
        data["version"] = VERSION.into();
        data["status"] = self.status.into();
        data["checked"] = if self.release.is_some() {
            0
        } else {
            self.checked
        }
        .into();
        write_json(&dir.join("updates.json"), &data)
    }
    fn snapshot(&self) -> Value {
        let mut state = json!({"current":VERSION,"preferences":self.preferences,"status":self.status,"checked":self.checked});
        if let Some(error) = self.error {
            state["error"] = error.into();
        }
        if let Some(release) = &self.release {
            state["available"] = release.version.clone().into();
            state["notes"] = release.notes.clone();
        }
        json!({"event":"updates","state":state})
    }
    fn busy(&self) -> bool {
        self.closing || self.staged.is_some() || matches!(self.status, "checking" | "downloading")
    }
    fn failed(&mut self, error: &'static str) {
        self.error = Some(error);
        self.status = "failed";
        self.retry = now();
    }
}

pub struct Updates {
    directory: PathBuf,
    state: Mutex<State>,
    original: String,
    pub events: watch::Sender<Value>,
    pub restart: CancellationToken,
    stop: CancellationToken,
}
impl Updates {
    pub fn start(directory: &Path) -> io::Result<Arc<Self>> {
        if let Ok(path) = std::env::current_exe() {
            installer::retire_helpers(&path);
        }
        let state = State::read(directory);
        let updates = Arc::new(Self {
            directory: directory.to_owned(),
            events: watch::channel(state.snapshot()).0,
            state: Mutex::new(state),
            original: installer::current_digest()?,
            restart: CancellationToken::new(),
            stop: CancellationToken::new(),
        });
        let mut changes = updates.events.subscribe();
        let manager = updates.clone();
        tokio::spawn(async move {
            loop {
                let due = {
                    let state = manager.state.lock().unwrap();
                    let due = state.retry.max(state.checked) + state.preferences.hours * 3600000;
                    (state.preferences.auto_check && !state.busy())
                        .then_some(Duration::from_millis(due.saturating_sub(now()).max(5000)))
                };
                tokio::select! {
                    _=manager.stop.cancelled()=>break,
                    _=changes.changed()=>continue,
                    _=tokio::time::sleep(due.unwrap_or_default()),if due.is_some()=>manager.begin(false),
                }
            }
        });
        Ok(updates)
    }
    pub fn handle(self: &Arc<Self>, message: &Value) -> Result<Value, &'static str> {
        match message["action"].as_str() {
            Some("saveUpdates") => {
                let preferences = Preferences::parse(message)?;
                let download = {
                    let mut state = self.state.lock().unwrap();
                    let old = std::mem::replace(&mut state.preferences, preferences);
                    if state.persist(&self.directory).is_err() {
                        state.preferences = old;
                        return Err("无法保存更新设置，请检查目录权限。");
                    }
                    self.events.send_replace(state.snapshot());
                    preferences.auto_install && !old.auto_install
                };
                if download {
                    self.begin(true)
                }
            }
            Some("checkUpdates") => self.begin(false),
            Some("downloadUpdate") => self.begin(true),
            Some("restartUpdate") => self.install(true)?,
            _ => return Err(SETTINGS_ERROR),
        }
        Ok(Value::Null)
    }
    fn begin(self: &Arc<Self>, download: bool) {
        let release = {
            let mut state = self.state.lock().unwrap();
            if state.busy() || (download && state.release.is_none()) {
                return;
            }
            state.status = if download { "downloading" } else { "checking" };
            state.error = None;
            self.events.send_replace(state.snapshot());
            state.release.clone().filter(|_| download)
        };
        let manager = self.clone();
        tokio::spawn(async move {
            tokio::select! {
                _=manager.stop.cancelled()=>{},
                _=manager.perform(release)=>{},
            }
        });
    }
    async fn perform(self: &Arc<Self>, selected: Option<Release>) {
        if let Some(item) = selected {
            let result = async {
                let bytes = timeout(
                    Duration::from_secs(180),
                    fetch(&item.url, item.size, false, |_| {}),
                )
                .await
                .map_err(|_| "download")??
                .ok_or("download")?;
                tokio::task::spawn_blocking(move || {
                    installer::stage(&bytes, item.size, &item.digest)
                })
                .await
                .map_err(|_| "download")?
            }
            .await;
            let mut state = self.state.lock().unwrap();
            match result {
                Ok(file) => {
                    state.staged = Some(file);
                    state.status = "ready"
                }
                Err(error) => state.failed(error),
            }
            self.events.send_replace(state.snapshot());
            return;
        }
        let result = async {
            let bytes = timeout(
                Duration::from_secs(15),
                fetch(LATEST, 2 * 1024 * 1024, true, |_| {}),
            )
            .await
            .map_err(|_| "check")??;
            let Some(bytes) = bytes else {
                return Ok(("unpublished", None));
            };
            let data = serde_json::from_slice(&bytes).map_err(|_| "check")?;
            let item = release(&data)?;
            Ok((
                if item.is_some() {
                    "available"
                } else {
                    "current"
                },
                item,
            ))
        }
        .await;
        let download = {
            let mut state = self.state.lock().unwrap();
            state.release = None;
            match result {
                Ok((status, item)) => {
                    state.release = item;
                    state.checked = now();
                    state.retry = 0;
                    state.status = status;
                    let _ = state.persist(&self.directory);
                }
                Err(error) => state.failed(error),
            }
            self.events.send_replace(state.snapshot());
            state.preferences.auto_install && state.release.is_some()
        };
        if download {
            self.begin(true)
        }
    }
    fn install(&self, restart: bool) -> Result<(), &'static str> {
        let mut state = self.state.lock().unwrap();
        if state.closing || (!restart && !state.preferences.auto_install) {
            return Ok(());
        }
        if let Some(staged) = &mut state.staged {
            if staged
                .handoff(&self.directory, restart, &self.original)
                .is_err()
            {
                state.error = Some("install");
                self.events.send_replace(state.snapshot());
                return Err("更新安装失败，请检查程序目录权限后重试。");
            }
            state.closing = true;
            if restart {
                self.restart.cancel();
            }
        }
        Ok(())
    }
    pub fn close(&self) {
        self.stop.cancel();
        let _ = self.install(false);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn official_stable_assets_only() {
        let mut data = json!({"tag_name":"v99.0.0","body":"## English\n### Change\n- New\n## 简体中文\n新版","assets":[{"name":installer::ASSET,"size":2,"digest":format!("sha256:{}","a".repeat(64)),"browser_download_url":format!("{DOWNLOAD}v99.0.0/{}", installer::ASSET)}]});
        let item = release(&data).unwrap().unwrap();
        assert_eq!(item.notes["en"], "### Change\n- New");
        assert_eq!(item.notes["zh-CN"], "新版");
        data["prerelease"] = true.into();
        assert!(release(&data).unwrap().is_none());
        data["prerelease"] = false.into();
        data["assets"][0]["size"] = 134217729.into();
        assert!(release(&data).is_err());
        data["assets"][0]["size"] = 2.into();
        data["assets"][0]["digest"] = "missing".into();
        assert!(release(&data).is_err());
        for tag in ["00.1.0", "1.2", "-1.2.3", "v1.2.3-beta", "1.2.3.4"] {
            assert!(version(tag).is_none())
        }
        for url in [
            "https://github.com.example.org",
            "http://github.com",
            "https://example.com@github.com",
            "https://github.com:123",
        ] {
            assert!(!allowed(&Url::parse(url).unwrap()))
        }
    }
    #[test]
    fn node_preferences_and_failed_install_survive_restart() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&path).unwrap();
        write_json(&path.join("updates.json"),&json!({"version":VERSION,"checked":1,"status":"current","hours":24,"autoCheck":false,"autoInstall":true})).unwrap();
        let state = State::read(&path);
        assert!(!state.preferences.auto_check);
        assert!(state.preferences.auto_install);
        assert_eq!(state.preferences.hours, 24);
        assert_eq!(state.status, "current");
        state.persist(&path).unwrap();
        fs::write(path.join("update-failed"), "failed").unwrap();
        assert_eq!(State::read(&path).error, Some("install"));
        assert_eq!(State::read(&path).error, None);
        fs::remove_dir_all(path).unwrap();
    }
}
