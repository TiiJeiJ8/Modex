//! Optional fonts shared by paired devices. Only pinned upstream files can enter the library.
use crate::{
    assets::{Body, finish},
    platform::filesystem,
};
use bytes::Bytes;
use data_encoding::HEXLOWER;
use hyper::{Method, Response, StatusCode, header, http::response::Builder};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct Font {
    id: &'static str,
    file: &'static str,
    size: usize,
    sha256: &'static str,
}
const SOURCE: &str = "https://github.com/lxgw/LxgwWenKai/releases/download/v1.530/";
const FONTS: &[Font] = &[
    Font {
        id: "wenkai",
        file: "LXGWWenKai-Regular.ttf",
        size: 25928940,
        sha256: "2d73eea94ad808999d90c0000c239a84a33b09d4bc6ab6c5b8bbf1eda8a7fc8b",
    },
    Font {
        id: "wenkai-mono",
        file: "LXGWWenKaiMono-Regular.ttf",
        size: 25957300,
        sha256: "895ce1d2fa00d5ca3bec0329d38e3190454f4b5fa7b4733f491c419faf9753a1",
    },
];

struct Job {
    owner: String,
    received: AtomicUsize,
    stop: CancellationToken,
}

enum State {
    Idle,
    Loading(Arc<Job>),
    Failed,
}
struct Entry {
    font: &'static Font,
    directory: PathBuf,
    state: Mutex<State>,
}

impl Entry {
    fn path(&self) -> PathBuf {
        self.directory.join(self.font.file)
    }
    fn valid(&self, bytes: &[u8]) -> bool {
        bytes.len() == self.font.size
            && HEXLOWER.encode(digest(&SHA256, bytes).as_ref()) == self.font.sha256
    }
    fn read(&self) -> io::Result<Vec<u8>> {
        let _directory = filesystem::directory(&self.directory, false)?;
        let file = filesystem::open_read(&self.path())?;
        filesystem::identity(&file)?;
        let mut bytes = Vec::new();
        file.take(self.font.size as u64 + 1)
            .read_to_end(&mut bytes)?;
        if !self.valid(&bytes) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(bytes)
    }
    fn save(&self, bytes: &[u8], job: &Job) -> io::Result<()> {
        if !self.valid(bytes) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        fs::create_dir_all(self.directory.parent().unwrap())?;
        let _directory = filesystem::directory(&self.directory, true)?;
        let temp = self.directory.join(Uuid::new_v4().to_string());
        let mut file = fs::File::create_new(&temp)?;
        let result = (|| {
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            // Serialize publication with cancellation, removal and retries.
            let mut state = self.state.lock().unwrap();
            if job.stop.is_cancelled() {
                return Err(io::ErrorKind::Interrupted.into());
            }
            fs::rename(&temp, self.path())?;
            *state = State::Idle;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
    fn status(&self, owner: &str) -> Value {
        match &*self.state.lock().unwrap() {
            State::Loading(job) => {
                json!({"received": job.received.load(Ordering::Relaxed), "cancelable": job.owner == owner})
            }
            State::Failed => json!({"failed": true}),
            State::Idle => json!({"installed": self.installed()}),
        }
    }
    fn installed(&self) -> bool {
        self.path()
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == self.font.size as u64)
    }
    fn change(self: &Arc<Self>, action: &str, owner: &str) -> StatusCode {
        let mut state = self.state.lock().unwrap();
        if let State::Loading(job) = &*state {
            if action != "cancel" || job.owner != owner {
                return StatusCode::CONFLICT;
            }
            job.stop.cancel();
            *state = State::Idle;
            return StatusCode::NO_CONTENT;
        }
        match action {
            "install" => {
                if matches!(*state, State::Idle) && self.installed() {
                    return StatusCode::NO_CONTENT;
                }
                let job = Arc::new(Job {
                    owner: owner.to_owned(),
                    received: AtomicUsize::new(0),
                    stop: CancellationToken::new(),
                });
                *state = State::Loading(job.clone());
                tokio::spawn(self.clone().download(job));
                StatusCode::ACCEPTED
            }
            "remove" => {
                let result = filesystem::directory(&self.directory, false)
                    .and_then(|_dir| fs::remove_file(self.path()));
                if let Err(e) = result
                    && e.kind() != io::ErrorKind::NotFound
                {
                    return StatusCode::INTERNAL_SERVER_ERROR;
                }
                *state = State::Idle;
                StatusCode::NO_CONTENT
            }
            "cancel" => StatusCode::CONFLICT,
            _ => StatusCode::NOT_FOUND,
        }
    }
    async fn download(self: Arc<Self>, job: Arc<Job>) {
        let url = format!("{SOURCE}{}", self.font.file);
        let fetch = crate::updates::fetch(&url, self.font.size, false, |count| {
            job.received.store(count, Ordering::Relaxed)
        });
        let result = tokio::select! {
            _ = job.stop.cancelled() => return,
            result = tokio::time::timeout(Duration::from_secs(180), fetch) => result,
        };
        let failure = if let Ok(Ok(Some(bytes))) = result {
            let entry = self.clone();
            let task = job.clone();
            match tokio::task::spawn_blocking(move || entry.save(&bytes, &task)).await {
                Ok(Ok(())) => return,
                Ok(Err(e)) => format!("save ({:?})", e.kind()),
                Err(_) => "save".to_string(),
            }
        } else {
            format!("download ({} bytes)", job.received.load(Ordering::Relaxed))
        };
        let mut state = self.state.lock().unwrap();
        if !job.stop.is_cancelled() {
            eprintln!("Font {} failed during {failure}", self.font.id);
            *state = State::Failed;
        }
    }
}

pub struct Library(Vec<Arc<Entry>>);
impl Library {
    pub fn new(root: &Path) -> Self {
        Self(
            FONTS
                .iter()
                .map(|font| {
                    Arc::new(Entry {
                        font,
                        directory: root.join("fonts"),
                        state: Mutex::new(State::Idle),
                    })
                })
                .collect(),
        )
    }
    pub async fn reply(
        &self,
        path: &str,
        method: &Method,
        response: Builder,
        owner: &str,
    ) -> Response<Body> {
        let empty = |builder: Builder, status| finish(builder.status(status), method, Bytes::new());
        if method == Method::GET && path == "/fonts" {
            let mut result = json!({});
            for entry in &self.0 {
                result[entry.font.id] = entry.status(owner);
            }
            return finish(
                response.header(header::CONTENT_TYPE, "application/json"),
                method,
                Bytes::from(result.to_string()),
            );
        }
        let suffix = path.strip_prefix("/fonts/").unwrap_or_default();
        let (id, action) = suffix.split_once('/').unwrap_or((suffix, ""));
        let Some(entry) = self.0.iter().find(|entry| entry.font.id == id) else {
            return empty(response, StatusCode::NOT_FOUND);
        };
        if method == Method::POST {
            return empty(response, entry.change(action, owner));
        }
        if method != Method::GET || suffix != id {
            return empty(response, StatusCode::NOT_FOUND);
        }
        let entry = entry.clone();
        match tokio::task::spawn_blocking(move || {
            let result = entry.read();
            if result
                .as_ref()
                .is_err_and(|err| err.kind() == io::ErrorKind::InvalidData)
            {
                let mut state = entry.state.lock().unwrap();
                if matches!(*state, State::Idle) {
                    *state = State::Failed;
                }
            }
            result
        })
        .await
        {
            Ok(Ok(bytes)) => finish(
                response.header(header::CONTENT_TYPE, "font/ttf"),
                method,
                Bytes::from(bytes),
            ),
            _ => empty(response, StatusCode::NOT_FOUND),
        }
    }
}
