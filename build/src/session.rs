//! Host subscriptions and per-thread writer ownership.
use crate::{
    devices::Registry,
    uploads::{Resource, Upload},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const UNAVAILABLE: &str = "会话服务暂时不可用，请刷新后重试。";
const UNVERIFIED: &str = "暂时无法核对附件占用，请在会话服务恢复后重试。";
pub(crate) struct Client {
    pub(crate) device: String,
    pub events: mpsc::Sender<Value>,
    pub stop: CancellationToken,
}
pub(crate) type Clients = Arc<Mutex<HashMap<u64, Client>>>;
pub(crate) struct Request {
    pub data: Value,
    pub reply: oneshot::Sender<Value>,
}
pub struct Sessions {
    pub shared_ready: tokio::sync::watch::Receiver<bool>,
    next: AtomicU64,
    // Positive evidence for unused uploads and submissions whose turns have finished.
    idle_uploads: Arc<Mutex<HashSet<String>>>,
    clients: Clients,
    actors: Arc<Mutex<crate::actors::Actors>>,
    operations: Mutex<HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
    requests: mpsc::Sender<Request>,
    close: mpsc::UnboundedSender<u64>,
    stop: CancellationToken,
    done: CancellationToken,
}

pub struct Subscription<'a> {
    sessions: &'a Sessions,
    id: u64,
    pub events: mpsc::Receiver<Value>,
    pub stop: CancellationToken,
}
impl Drop for Subscription<'_> {
    fn drop(&mut self) {
        self.sessions.clients.lock().unwrap().remove(&self.id);
        if let Some(reader) = self.sessions.actors.lock().unwrap().close(self.id) {
            let _ = self.sessions.close.send(reader);
        }
    }
}
impl Sessions {
    pub fn new(
        port: u16,
        shared_only: bool,
        directory: PathBuf,
        projects: Vec<PathBuf>,
        devices: Registry,
    ) -> Self {
        let (requests, rx) = mpsc::channel::<Request>(64);
        let (close, closing) = mpsc::unbounded_channel();
        let clients = Clients::default();
        let stop = CancellationToken::new();
        let done = CancellationToken::new();
        let actors = Arc::new(Mutex::new(crate::actors::Actors::default()));
        let (shared_status, shared_ready) = tokio::sync::watch::channel(false);
        let service = crate::native::Service::new(
            directory,
            projects,
            devices,
            clients.clone(),
            actors.clone(),
            stop.clone(),
        );
        let worker = Self {
            shared_ready,
            actors: actors.clone(),
            operations: Default::default(),
            next: AtomicU64::new(1),
            idle_uploads: service.idle_uploads.clone(),
            clients: clients.clone(),
            requests,
            close,
            stop: stop.clone(),
            done: done.clone(),
        };
        tokio::spawn(async move {
            let _finished = done.drop_guard();
            service
                .run(port, shared_only, rx, closing, shared_status)
                .await;
        });
        worker
    }
    pub async fn shutdown(&self) {
        self.stop.cancel();
        let _ = timeout(Duration::from_secs(4), self.done.cancelled()).await;
    }
    pub fn subscribe(&self, device: String) -> Subscription<'_> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, events) = mpsc::channel(128);
        let stop = CancellationToken::new();
        self.clients.lock().unwrap().insert(
            id,
            Client {
                device,
                events: tx,
                stop: stop.clone(),
            },
        );
        Subscription {
            sessions: self,
            id,
            events,
            stop,
        }
    }
    async fn call(&self, data: Value) -> Result<Value, &'static str> {
        let (reply, rx) = oneshot::channel();
        self.requests
            .try_send(Request { data, reply })
            .map_err(|_| UNAVAILABLE)?;
        timeout(Duration::from_secs(65), rx)
            .await
            .map_err(|_| UNAVAILABLE)?
            .map_err(|_| UNAVAILABLE)
    }
    pub async fn resource(&self, device: &str, path: &str) -> Option<Resource> {
        if path.len() != 34 || !path.starts_with("/resource/") {
            return None;
        }
        let sockets: Vec<u64> = self
            .clients
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.device == device)
            .map(|(id, _)| *id)
            .collect();
        if sockets.is_empty() {
            return None;
        }
        let owners: Vec<_> = sockets
            .iter()
            .filter_map(|s| self.actors.lock().unwrap().selected(*s))
            .collect();
        let mut packet = self
            .call(json!({"type":"resource","sockets":owners,"path":path}))
            .await
            .ok()?;
        let id = packet["result"]["socket"].as_u64()?;
        if !sockets.iter().any(|s| {
            self.actors.lock().unwrap().selected(*s) == Some(id)
                && self.clients.lock().unwrap().contains_key(s)
        }) {
            return None;
        }
        serde_json::from_value(packet["result"].take()).ok()
    }
    pub fn uploaded(&self, id: &str) {
        self.idle_uploads.lock().unwrap().insert(id.to_owned());
    }
    pub async fn cache(
        &self,
        app: &Arc<crate::host::App>,
        key: &str,
        scope: crate::devices::Scope,
        clear: bool,
    ) -> Result<Value, &'static str> {
        let app = app.clone();
        let key = key.to_owned();
        tokio::spawn(async move {
            let _exclusive = app.uploads.activity.write().await;
            if app.devices.identify(&key, scope).await.is_none() {
                return Err(UNAVAILABLE);
            }
            let (mut usage, _) = app
                .uploads
                .inspect(Default::default(), false, None)
                .await
                .map_err(|_| UNAVAILABLE)?;
            if usage["count"] == 0 {
                usage["verified"] = true.into();
                return Ok(usage);
            }
            // Bound the time a slow or queued scan can hold up uploads and sends.
            let report = timeout(
                Duration::from_secs(15),
                app.sessions.call(json!({"type":"pins"})),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
            let pins = serde_json::from_value::<HashSet<String>>(report["result"]["pins"].clone());
            let verified = report["result"]["verified"] == true && pins.is_ok();
            if clear
                && (app.devices.identify(&key, scope).await.is_none()
                    || app.sessions.stop.is_cancelled())
            {
                return Err(UNVERIFIED);
            }
            let eligible = (!verified).then(|| {
                let mut idle = app.sessions.idle_uploads.lock().unwrap().clone();
                if pins.is_ok()
                    && let Some(ids) = report["result"]["completed"].as_array()
                {
                    idle.extend(ids.iter().filter_map(Value::as_str).map(str::to_owned));
                }
                idle
            });
            let (mut info, removed) = app
                .uploads
                .inspect(pins.unwrap_or_default(), clear, eligible)
                .await
                .map_err(|_| "操作失败，请刷新后重试。")?;
            info["verified"] = verified.into();
            if !verified {
                info["reason"] = report["result"]["reason"].clone();
            }
            if !removed.is_empty() {
                app.sessions
                    .idle_uploads
                    .lock()
                    .unwrap()
                    .retain(|id| !removed.contains(id));
                app.devices.forget_uploads(&removed).await;
            }
            Ok(info)
        })
        .await
        .map_err(|_| UNVERIFIED)?
    }
}
impl Subscription<'_> {
    pub fn id(&self) -> u64 {
        self.id
    }
}
impl Sessions {
    pub async fn execute(
        &self,
        app: &Arc<crate::host::App>,
        socket: u64,
        key: &str,
        scope: crate::devices::Scope,
        message: &Value,
    ) -> Result<Value, &'static str> {
        let mut files = Vec::new();
        let mut handles = Vec::new();
        let action = message["action"].as_str().unwrap_or_default();
        let _activity = if matches!(action, "send" | "edit") {
            Some(app.uploads.activity.read().await)
        } else {
            None
        };
        if action == "send"
            && let Some(ids) = message.get("attachments")
        {
            let owned = app.devices.uploads(key, scope).await.ok_or(UNAVAILABLE)?;
            (files, handles) = Upload::for_send(&owned, ids).await?;
        }
        let identity = app.devices.identify(key, scope).await.ok_or(UNAVAILABLE)?;
        let local = scope == crate::devices::Scope::Local;
        if !local
            && matches!(
                action,
                "shell" | "openProject" | "createProject" | "hookSettings"
            )
        {
            return Err("请在运行 Modex 的电脑上操作。");
        }
        let id = message["id"].as_str().ok_or(UNAVAILABLE)?;
        let thread = message["threadId"].as_str().unwrap_or_default();
        let select = matches!(
            action,
            "open" | "resume" | "create" | "previewArchive" | "fork" | "forkThread"
        );
        let branch = action == "edit" && message["branch"] == true;
        let select = select || branch;
        let write = matches!(
            action,
            "resume"
                | "create"
                | "send"
                | "answer"
                | "approve"
                | "stop"
                | "fork"
                | "forkThread"
                | "edit"
                | "createProject"
                | "archive"
                | "unarchive"
                | "delete"
                | "rename"
                | "shell"
                | "compact"
                | "exitPlan"
                | "pauseGoal"
        );
        // Serialise operations for one thread without blocking unrelated writers.
        let _operation =
            if (select || write || matches!(action, "history" | "control")) && !thread.is_empty() {
                let lock = {
                    let mut locks = self.operations.lock().unwrap();
                    locks.retain(|_, lock| lock.strong_count() != 0);
                    // Back-pagination can run while a user sends or stops a turn.
                    let key = format!("{}:{thread}", action == "history");
                    let entry = locks.entry(key).or_default();
                    entry.upgrade().unwrap_or_else(|| {
                        let lock = Arc::new(tokio::sync::Mutex::new(()));
                        *entry = Arc::downgrade(&lock);
                        lock
                    })
                };
                Some(lock.lock_owned().await)
            } else {
                None
            };
        if !self.clients.lock().unwrap().contains_key(&socket)
            || app.devices.identify(key, scope).await.is_none()
        {
            return Err(UNAVAILABLE);
        }
        let (owner, attach, prepare) = {
            let mut actors = self.actors.lock().unwrap();
            if action == "receipt" {
                return Ok(actors.receipt(
                    &identity.id,
                    message["operation"].as_str().unwrap_or_default(),
                ));
            }
            if action == "leave" {
                actors.leave(socket);
                return Ok(json!({"result":null}));
            }
            if action == "history" {
                let transcript = actors.transcript(thread).ok_or(UNAVAILABLE)?;
                if let Some(page) = transcript.history(socket, &message["cursor"])? {
                    return Ok(json!({"result":page}));
                }
            }
            let existing = actors.owner(thread);
            let attach =
                matches!(action, "open" | "resume" | "previewArchive") && existing.is_some();
            let selected = actors.selected(socket);
            if (branch || action == "fork") && (selected.is_none() || selected != existing) {
                return Err("会话状态已变化，请刷新后再操作。");
            }
            if actors
                .controls
                .get_mut(thread)
                .is_some_and(crate::control::Control::expire)
            {
                actors.broadcast(thread, &self.clients);
            }
            if action == "control" {
                if selected.is_none() || selected != existing {
                    return Err(crate::control::CHANGED);
                }
                let access = actors.controls.get_mut(thread).ok_or(UNAVAILABLE)?;
                if message["revision"] != access.revision {
                    return Err(crate::control::CHANGED);
                }
                access.change(
                    &identity.id,
                    message["operation"].as_str().unwrap_or_default(),
                )?;
                let result = access.snapshot(&identity.id);
                actors.broadcast(thread, &self.clients);
                return Ok(json!({"result":result}));
            }
            if write && !matches!(action, "create" | "createProject") {
                if thread.is_empty() {
                    return Err(crate::control::CHANGED);
                }
                if !matches!(
                    action,
                    "archive" | "unarchive" | "delete" | "rename" | "resume" | "forkThread"
                ) && (selected.is_none() || selected != existing)
                {
                    return Err(crate::control::CHANGED);
                }
                if let Some(access) = actors.controls.get_mut(thread) {
                    if (message.get("revision").is_some() || matches!(action, "send" | "edit"))
                        && message["revision"] != access.revision
                    {
                        return Err(crate::control::CHANGED);
                    }
                    access.permit(&identity.id, action)?;
                }
            }
            let reader = actors.reader(socket);
            let independent = matches!(
                action,
                "hookSettings"
                    | "askSettings"
                    | "saveAskSettings"
                    | "createProject"
                    | "openProject"
            ) || (thread.is_empty()
                && matches!(action, "models" | "commands" | "complete" | "skillNames"));
            let owner = if attach {
                existing.unwrap()
            } else if select || independent {
                reader
            } else if matches!(action, "archive" | "unarchive" | "delete" | "rename") {
                existing.unwrap_or(reader)
            } else {
                selected.unwrap_or(reader)
            };
            if write {
                actors.start(&identity.id, id)?;
            }
            (owner, attach, owner == reader && action != "list")
        };
        let command = json!({
            "type":"request", "socket":owner, "subscriber":socket, "local":local,
            "message":message,"device":identity.id, "files":files, "attach":attach, "prepare":prepare
        });
        if action == "send" {
            let mut idle = self.idle_uploads.lock().unwrap();
            for file in &files {
                if let Some(id) = file["id"].as_str() {
                    idle.remove(id);
                }
            }
        }
        let mut packet = self.call(command).await;
        drop(handles);
        let mut actors = self.actors.lock().unwrap();
        if write {
            actors.settle(&identity.id, id, packet.as_ref().ok());
        }
        if let Ok(reply) = &mut packet {
            if action == "history"
                && reply["result"].is_object()
                && let Some(transcript) = actors.transcript(thread)
            {
                transcript.record_page(socket, &message["cursor"], &reply["result"]);
            }
            if select
                && let Some(target) = reply["result"]["id"]
                    .as_str()
                    .or_else(|| reply["recoveryView"]["id"].as_str())
                && self.clients.lock().unwrap().contains_key(&socket)
            {
                actors.select(socket, target, owner);
                let transcript = actors.transcript(target).unwrap();
                if reply["result"]["turns"].is_array() || reply["recoveryView"].is_object() {
                    let view = if reply["recoveryView"].is_object() {
                        &reply["recoveryView"]
                    } else {
                        &reply["result"]
                    };
                    transcript.reset(view.clone());
                    transcript.subscribe(socket);
                } else {
                    reply["result"] = transcript.snapshot(socket, &reply["result"]);
                }
            }
            if select
                && let Some(view) = if reply["result"].is_object() {
                    reply.get_mut("result")
                } else {
                    reply.get_mut("recoveryView")
                }
                && let Some(id) = view["id"].as_str().map(str::to_owned)
            {
                actors.observe(view, &self.clients);
                view["access"] = actors.controls[&id].snapshot(&identity.id);
            }
            if reply.get("error").is_none() && matches!(action, "archive" | "unarchive" | "delete")
            {
                if let Some(old) = actors.forget(thread) {
                    let _ = self.close.send(old);
                }
                for (&other, client) in self.clients.lock().unwrap().iter() {
                    if other != socket {
                        let _ = client
                            .events
                            .try_send(json!({"event":"archiveChanged","threadId":thread}));
                    }
                }
            }
        }
        packet
    }
}
