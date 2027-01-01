//! One mailbox per thread reader. RPC transport stays on the Host runtime.
use crate::{
    actors::Actors,
    devices::{Registry, now, token_key},
    monitor::Monitor,
    rpc::PeerManager,
    session::{Clients, Request},
    views::*,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
const CHANGED: &str = "会话状态已变化，请刷新后再操作。";
const LOST: &str = "连接中断或超时，请刷新会话核对操作结果。";
const FAILED: &str = "操作失败，请刷新后重试。";
const WRITER_BUSY: &str = "另一个 Codex 服务仍持有此会话的写入权。请在原服务释放会话后再继续。";
type Reply = Result<Value, &'static str>;
#[derive(Clone)]
pub struct Service {
    directory: PathBuf,
    projects: Vec<PathBuf>,
    devices: Registry,
    clients: Clients,
    actors: Arc<Mutex<Actors>>,
    stop: CancellationToken,
    monitor: Arc<Mutex<Monitor>>,
    hooks: Arc<Mutex<crate::hooks::Activity>>,
    resources: Arc<Mutex<HashMap<u64, HashMap<String, Value>>>>,
    pins: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    pub idle_uploads: Arc<Mutex<HashSet<String>>>,
}
struct Mailbox {
    requests: mpsc::Sender<Request>,
    events: mpsc::Sender<Value>,
    hints: tokio::sync::watch::Sender<Value>,
}
impl Service {
    pub fn new(
        directory: PathBuf,
        projects: Vec<PathBuf>,
        devices: Registry,
        clients: Clients,
        actors: Arc<Mutex<Actors>>,
        stop: CancellationToken,
    ) -> Self {
        Self {
            directory: directory.join("decisions"),
            projects,
            devices,
            clients,
            actors,
            stop,
            monitor: Default::default(),
            hooks: Default::default(),
            resources: Default::default(),
            pins: Default::default(),
            idle_uploads: Default::default(),
        }
    }
    pub async fn run(
        self,
        port: u16,
        shared_only: bool,
        mut requests: mpsc::Receiver<Request>,
        mut closing: mpsc::UnboundedReceiver<u64>,
        shared_status: tokio::sync::watch::Sender<bool>,
    ) {
        let mut manager = PeerManager::new(port, shared_only);
        let (tx, mut commands) = mpsc::channel(256);
        let mut readers = HashMap::<u64, Mailbox>::new();
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        let mut hooks = crate::hooks::notices(self.stop.clone());
        let mut shared_peers = HashSet::new();
        loop {
            tokio::select! {
                _ = self.stop.cancelled() => break,
                Some(notice) = hooks.recv() => {
                    self.hooks.lock().unwrap().record(&notice);
                    if matches!(text(&notice["event"]), "UserPromptSubmit" | "Stop" | "Interrupt") {
                        for client in self.clients.lock().unwrap().values() {
                            let _ = client.events.try_send(json!({"event":"hookActivity"}));
                        }
                    }
                    let owner = self.actors.lock().unwrap().owner(text(&notice["thread"]));
                    if let Some(mailbox) = owner.and_then(|id| readers.get(&id)) {
                        mailbox.hints.send_replace(notice);
                    }
                }
                _ = tick.tick() => {
                    self.actors.lock().unwrap().expire_controls(&self.clients);
                    for owner in self.actors.lock().unwrap().check_readers(){
                        if let Some(mailbox)=readers.get(&owner) && mailbox.requests.capacity()==mailbox.requests.max_capacity(){
                            let _=mailbox.requests.try_send(Request{data:json!({"type":"checkTurn"}),reply:tokio::sync::oneshot::channel().0});
                        }
                    }
                    for id in self.actors.lock().unwrap().reap() {
                        readers.remove(&id);
                        self.resources.lock().unwrap().remove(&id);
                    }
                    if self.devices.has_subscribers().await || !self.pins.lock().unwrap().is_empty() {
                        let mailbox = readers.entry(0).or_insert_with(|| self.spawn(0, shared_only, tx.clone()));
                        // A slow monitor must not accumulate scans ahead of user cache checks.
                        if mailbox.requests.capacity() < mailbox.requests.max_capacity() {
                            continue;
                        }
                        let _ = mailbox.requests.try_send(Request {
                            data: json!({"type":"monitor"}),
                            reply: tokio::sync::oneshot::channel().0,
                        });
                    }
                }
                Some(id) = closing.recv() => {
                    readers.remove(&id);
                    self.resources.lock().unwrap().remove(&id);
                }
                Some(command) = commands.recv() => {
                    if manager.dispatch(command).is_err() {
                        break;
                    }
                }
                Some(event) = manager.events.recv() => {
                    let Some(peer) = event["peer"].as_u64() else {continue};
                    if source(peer) == "shared" {
                        if event["ready"].is_object() {
                            shared_peers.insert(peer);
                        } else if event["closed"] == true {
                            shared_peers.remove(&peer);
                        }
                        let ready = !shared_peers.is_empty();
                        if *shared_status.borrow() != ready {
                            shared_status.send_replace(ready);
                        }
                    }
                    if let Some(reader) = readers.get(&(peer / 2)) {
                        let _ = reader.events.send(event).await;
                    }
                }
                Some(request) = requests.recv() => {
                    let data = &request.data;
                    if data["type"] == "resource" {
                        let resources = self.resources.lock().unwrap();
                        let found = list(&data["sockets"]).iter().filter_map(Value::as_u64).find_map(|socket| {
                            let mut file = resources.get(&socket)?.get(text(&data["path"]))?.clone();
                            file["socket"] = socket.into();
                            Some(file)
                        });
                        let _ = request.reply.send(json!({"result":found}));
                        continue;
                    }
                    let id = data["socket"].as_u64().unwrap_or_default();
                    if let Some(socket) = data["subscriber"].as_u64()
                        && !self.clients.lock().unwrap().contains_key(&socket) {
                        continue;
                    }
                    let mailbox = readers.entry(id).or_insert_with(|| self.spawn(id, shared_only, tx.clone()));
                    if let Err(error) = mailbox.requests.try_send(request) {
                        let _ = error.into_inner().reply.send(json!({"error":"请求过多，请稍后重试。"}));
                    }
                }
            }
        }
        drop(readers);
        manager.shutdown().await;
    }
    fn spawn(&self, id: u64, shared_only: bool, tx: mpsc::Sender<Value>) -> Mailbox {
        let (requests, mut rx) = mpsc::channel::<Request>(32);
        let (events, inbox) = mpsc::channel(256);
        let mut reader = Reader::new(self.clone(), id, shared_only, tx, inbox);
        let (hints, mut hint) = tokio::sync::watch::channel(Value::Null);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    request = rx.recv() => {
                        let Some(request) = request else { break };
                        if request.data["type"]=="checkTurn" {
                            let _=reader.check_turn().await;
                            continue;
                        }
                        if request.reply.is_closed() && request.data["type"] != "monitor" {
                            continue;
                        }
                        let mut reply = match reader.execute(&request.data).await {
                            Ok(result) => json!({"result":result}),
                            Err(error) => json!({"error":error}),
                        };
                        if reply["error"] == LOST {
                            reply["uncertain"] = true.into();
                        }
                        if !reader.recovery.is_null() {
                            reply["recoverEdit"] = true.into();
                            reply["recoveryView"] = reader.recovery.take();
                        }
                        let _ = request.reply.send(reply);
                    }
                    changed = hint.changed() => {
                        if changed.is_err() {break}
                        let notice=hint.borrow_and_update().clone();
                        reader.on_hook(&notice).await;
                    }
                    event = reader.next_packet() => {
                        let Some(event) = event else { break };
                        reader.receive(event).await;
                    }
                }
            }
            for peer in reader.peers.keys() {
                let _ = reader.tx.send(json!({"op":"close","peer":peer})).await;
            }
        });
        Mailbox {
            requests,
            events,
            hints,
        }
    }
}
#[derive(Default)]
struct Current {
    view: Value,
    peer: u64,
    records: Vec<Value>,
    files: Files,
    ids: HashSet<String>,
    legacy: Vec<Value>,
    no_ask: bool,

    stale: bool,
    submitted: Value,
    original: Value,
}
struct Peer {
    home: String,
    loaded: HashSet<String>,
    threads: HashSet<String>,
}
struct Reader {
    service: Service,
    id: u64,
    tx: mpsc::Sender<Value>,
    inbox: mpsc::Receiver<Value>,
    deferred: VecDeque<Value>,
    shared_only: bool,
    ticket: u64,
    peers: HashMap<u64, Peer>,
    current: Current,
    catalog: Value,
    settings: Value,
    recovery: Value,
    observed: HashMap<String, u64>,
    since: u64,
}
fn source(peer: u64) -> &'static str {
    if peer.is_multiple_of(2) {
        "shared"
    } else {
        "cli"
    }
}

fn permission_mode(settings: &Value) -> Value {
    let sandbox = settings
        .get("sandboxPolicy")
        .unwrap_or(&settings["sandbox"]);
    let mode = sandbox["type"]
        .as_str()
        .unwrap_or_else(|| text(&settings["sandbox_mode"]));
    let reviewer = settings
        .get("approvalsReviewer")
        .unwrap_or(&settings["approvals_reviewer"]);
    let policy = settings
        .get("approvalPolicy")
        .unwrap_or(&settings["approval_policy"]);
    match mode {
        "dangerFullAccess" | "danger-full-access" => json!("full"),
        "workspaceWrite" | "workspace-write" if policy == "on-request" => {
            if matches!(text(reviewer), "auto_review" | "guardian_subagent") {
                json!("auto")
            } else {
                json!("ask")
            }
        }
        _ => Value::Null,
    }
}

fn turn_options(m: &Value) -> Reply {
    let mut options = pick(m, &["model", "effort"]);
    if let Some(permission) = m.get("permission") {
        let full = match text(permission) {
            "ask" | "auto" => false,
            "full" if m["confirmFullAccess"] == true => true,
            _ => return Err(CHANGED),
        };
        options["approvalPolicy"] = if full { "never" } else { "on-request" }.into();
        options["approvalsReviewer"] = if permission == "auto" {
            "auto_review"
        } else {
            "user"
        }
        .into();
        options["sandboxPolicy"] =
            json!({"type":if full {"dangerFullAccess"} else {"workspaceWrite"}});
    }
    Ok(options)
}

fn state(current: &Current) -> Value {
    let mut view = pick(
        &current.view,
        &[
            "id",
            "status",
            "turn",
            "externalTurnId",
            "inferredActivity",
            "following",
            "owner",
            "questions",
            "approvals",
            "permission",
            "model",
            "effort",
            "title",
            "automaticTitle",
            "goal",
            "mode",
            "updated",
        ],
    );
    // turn/start can acknowledge the input before Codex echoes its userMessage.
    // Project the accepted input on all devices without inserting a second event into the stream.
    if current.view["turn"]["status"] == "inProgress"
        && current.submitted["id"] == format!("{}-input", text(&current.view["turn"]["id"]))
        && let Some(items) = view["turn"]["items"].as_array_mut()
        && !items.iter().any(|i| i["role"] == "user")
    {
        items.insert(0, current.submitted.clone());
    }
    view
}
impl Reader {
    fn new(
        service: Service,
        id: u64,
        shared_only: bool,
        tx: mpsc::Sender<Value>,
        inbox: mpsc::Receiver<Value>,
    ) -> Self {
        Self {
            service,
            id,
            tx,
            inbox,
            deferred: VecDeque::new(),
            shared_only,
            ticket: 0,
            peers: Default::default(),
            current: Default::default(),
            catalog: Value::Null,
            settings: Value::Null,
            recovery: Value::Null,
            observed: Default::default(),
            since: now() / 1000,
        }
    }

    fn publish(&self, event: Value) {
        let targets = {
            let mut actors = self.service.actors.lock().unwrap();
            if event["event"] == "update" {
                actors.observe(&event["view"], &self.service.clients);
            }
            if event["event"] == "disconnected" {
                let id = text(&event["threadId"]);
                if let Some(access) = actors.controls.get_mut(id) {
                    access.invalidate();
                    actors.broadcast(id, &self.service.clients);
                }
            }
            actors.event(self.id, &event)
        };
        let clients = self.service.clients.lock().unwrap();
        for target in targets {
            if let Some(c) = clients.get(&target)
                && c.events.try_send(event.clone()).is_err()
            {
                c.stop.cancel();
            }
        }
    }
    fn resources(&self) {
        self.service
            .resources
            .lock()
            .unwrap()
            .insert(self.id, self.current.files.files.clone());
    }
    fn update(&self) {
        self.resources();
        self.publish(json!({"event":"update","view":state(&self.current)}));
    }
    async fn observe(&self, view: &Value, kind: &str, requests: Vec<Value>) {
        let mut task = pick(view, &["id", "title", "automaticTitle"]);
        task["status"] = kind.into();
        task["requests"] = requests.into();
        task["turnId"] = view["turn"]["id"].clone();
        let alerts = self.service.monitor.lock().unwrap().observe(&task);
        for alert in alerts {
            self.service
                .devices
                .notify(alert, self.service.stop.clone())
                .await;
        }
    }
    fn release_uploads(&self, thread: &str) {
        if let Some(ids) = self.service.pins.lock().unwrap().remove(thread) {
            self.service.idle_uploads.lock().unwrap().extend(ids);
        }
    }
    async fn track(&self) {
        let view = &self.current.view;
        let status = text(&view["turn"]["status"]);
        if matches!(status, "completed" | "failed" | "interrupted") {
            self.release_uploads(text(&view["id"]));
            self.observe(view, status, vec![]).await;
        } else if status == "inProgress" {
            let questions = list(&view["questions"]);
            let (status, requests) = if !questions.is_empty() {
                (
                    "waiting",
                    questions.iter().map(|q| q["id"].clone()).collect(),
                )
            } else if !list(&view["approvals"]).is_empty() {
                (
                    "approval",
                    list(&view["approvals"])
                        .iter()
                        .map(|a| a["id"].clone())
                        .collect(),
                )
            } else {
                (text(&view["status"]), vec![])
            };
            self.observe(view, status, requests).await;
        }
    }
    async fn next_packet(&mut self) -> Option<Value> {
        if let Some(packet) = self.deferred.pop_front() {
            return Some(packet);
        }
        self.inbox.recv().await
    }
    async fn issue(&mut self, peer: u64, mut frame: Value) -> Result<u64, &'static str> {
        self.ticket += 1;
        frame["peer"] = peer.into();
        frame["ticket"] = self.ticket.into();
        self.tx.send(frame).await.map_err(|_| LOST)?;
        Ok(self.ticket)
    }
    fn rpc_result(mut packet: Value) -> Reply {
        if packet["uncertain"] == true {
            return Err(LOST);
        }
        if packet["busy"] == true {
            return Err("请求过多，请稍后重试。");
        }
        if packet["expired"] == true {
            return Err(CHANGED);
        }
        if packet["error"].is_object() {
            return Err(match packet["error"]["code"].as_i64() {
                Some(-32600)
                    if text(&packet["error"]["message"])
                        .contains("already has an active writer") =>
                {
                    WRITER_BUSY
                }
                Some(-32601 | -32602) => "当前服务不支持此操作。",
                _ if packet["error"]["data"]["config_write_error_code"]
                    == "configVersionConflict" =>
                {
                    "配置已被其他客户端修改，请核对后重试。"
                }
                _ => FAILED,
            });
        }
        Ok(packet["result"].take())
    }
    async fn rpc(&mut self, peer: u64, frame: Value) -> Reply {
        let opening = frame["op"] == "open";
        let resume = frame["method"] == "thread/resume";
        let ticket = self.issue(peer, frame).await?;
        while let Some(mut packet) = self.next_packet().await {
            if packet["peer"] == peer {
                if opening && packet["ready"].is_object() {
                    return Ok(packet["ready"].take());
                }
                if packet["closed"] == true {
                    self.receive(packet).await;
                    return Err(LOST);
                }
                if packet["ticket"] == ticket {
                    if resume && let Some(code) = packet["error"]["code"].as_i64() {
                        // Never log server text, paths, thread identifiers or input.
                        let reason = if text(&packet["error"]["message"])
                            .contains("already has an active writer")
                        {
                            "active_writer"
                        } else {
                            "rejected"
                        };
                        eprintln!(
                            "Modex thread/resume source={} code={code} reason={reason}",
                            source(peer)
                        );
                    }
                    return Self::rpc_result(packet);
                }
            }
            self.receive(packet).await;
        }
        Err(LOST)
    }
    async fn respond(&mut self, peer: u64, id: &Value, result: Value) -> Reply {
        // A No Ask reply can run inside another RPC. Finish the write before dispatching
        // more questions, and leave the outer reply and events in arrival order.
        let closed = |packet: &Value| packet["peer"] == peer && packet["closed"] == true;
        if self.deferred.iter().any(closed) {
            return Err(LOST);
        }
        let frame = json!({"op":"send","packet":{"id":id,"result":result}});
        let ticket = self.issue(peer, frame).await?;
        while let Some(packet) = self.inbox.recv().await {
            if packet["peer"] == peer && packet["ticket"] == ticket {
                return Self::rpc_result(packet);
            }
            let disconnected = closed(&packet);
            self.deferred.push_back(packet);
            if disconnected {
                break;
            }
        }
        Err(LOST)
    }
    async fn call(&mut self, peer: u64, method: &str, params: Value) -> Reply {
        if !self.peers.contains_key(&peer) {
            return Err(LOST);
        }
        self.rpc(peer, json!({"op":"call","method":method,"params":params}))
            .await
    }
    async fn pages(
        &mut self,
        peer: u64,
        method: &str,
        mut params: Value,
    ) -> Result<Vec<Value>, &'static str> {
        let mut entries = vec![];
        let mut seen = HashSet::new();
        loop {
            let mut page = self.call(peer, method, params.clone()).await?;
            entries.append(page["data"].as_array_mut().ok_or(FAILED)?);
            let Some(cursor) = page["nextCursor"].as_str().filter(|s| !s.is_empty()) else {
                break;
            };
            if !seen.insert(cursor.to_owned()) {
                return Err(FAILED);
            }
            params["cursor"] = cursor.into();
        }
        Ok(entries)
    }
    async fn loaded(&mut self, peer: u64) -> Result<(), &'static str> {
        let loaded = self
            .pages(peer, "thread/loaded/list", json!({"limit":100}))
            .await?;
        self.peers.get_mut(&peer).ok_or(LOST)?.loaded =
            loaded.iter().map(|v| text(v).to_owned()).collect();
        Ok(())
    }
    async fn owner(&mut self, id: &str) -> Result<Option<u64>, &'static str> {
        let mut owner = None;
        for peer in self.peers.keys().copied().collect::<Vec<_>>() {
            self.loaded(peer).await?;
            if self.peers[&peer].loaded.contains(id) && owner.replace(peer).is_some() {
                return Err("多个服务已加载此会话，请先在 Codex 中确认归属。");
            }
        }
        Ok(owner)
    }
    fn decision_key(&self, peer: u64, id: &str) -> String {
        token_key(
            &json!([
                self.peers
                    .get(&peer)
                    .map(|p| p.home.as_str())
                    .unwrap_or(source(peer)),
                id
            ])
            .to_string(),
        )
    }
    fn records(&self, peer: u64, id: &str) -> Result<Vec<Value>, &'static str> {
        let path = self
            .service
            .directory
            .join(format!("{}.json", self.decision_key(peer, id)));
        match std::fs::read(path) {
            Ok(bytes) => {
                let mut data: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
                if data["version"] != 1 {
                    return Err(FAILED);
                }
                serde_json::from_value(data["records"].take()).map_err(|_| FAILED)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
            _ => Err(FAILED),
        }
    }
    fn save(&self, peer: u64, id: &str, records: &[Value]) -> Result<(), &'static str> {
        crate::decisions::persist(
            &self.service.directory,
            &json!({"key":self.decision_key(peer,id),"records":records}),
        )
        .map_err(|_| FAILED)
    }
}

fn params(archived: bool) -> Value {
    json!({"limit":100,"sortKey":"updated_at","modelProviders":[],"sourceKinds":["cli","exec","vscode","appServer"],"archived":archived})
}
use crate::platform::paths::standalone;
impl Reader {
    async fn refresh(
        &mut self,
        peer: u64,
        archive: bool,
    ) -> Result<(Vec<Value>, Vec<Value>, Vec<Value>), &'static str> {
        if !self.peers.contains_key(&peer) {
            let ready = self
                .rpc(peer, json!({"op":"open","source":source(peer)}))
                .await?;
            self.peers.insert(
                peer,
                Peer {
                    home: ready["codexHome"]
                        .as_str()
                        .unwrap_or(source(peer))
                        .to_owned(),
                    loaded: HashSet::new(),
                    threads: HashSet::new(),
                },
            );
        }
        self.loaded(peer).await?;
        let mut options = params(false);
        options["useStateDbOnly"] = true.into();
        let mut rows = self.pages(peer, "thread/list", options).await?;
        let ids: Vec<_> = self.peers[&peer].loaded.iter().cloned().collect();
        for chunk in ids.chunks(100) {
            let mut p = params(false);
            p["includedThreadIds"] = json!(chunk);
            let data = self.call(peer, "thread/list", p).await?;
            rows.extend_from_slice(list(&data["data"]));
        }
        let projects = self
            .pages(peer, "project/list", json!({"limit":100}))
            .await
            .unwrap_or_default();
        let archived = if archive {
            self.pages(peer, "thread/list", params(true)).await?
        } else {
            vec![]
        };
        self.peers.get_mut(&peer).ok_or(LOST)?.threads = rows
            .iter()
            .chain(&archived)
            .map(|r| text(&r["id"]).to_owned())
            .collect();
        Ok((rows, projects, archived))
    }
    async fn list(&mut self, archive: bool, local: bool) -> Reply {
        let mut threads = Vec::<Value>::new();
        let mut projects = vec![];
        let mut sources = vec![];
        let mut archived = vec![];
        let mut settings = Value::Null;
        let mut external = HashMap::new();
        for peer in self.id * 2..self.id * 2 + if self.shared_only { 1 } else { 2 } {
            let Ok((rows, mut groups, old)) = self.refresh(peer, archive).await else {
                continue;
            };
            sources.push(source(peer));
            projects.append(&mut groups);
            let home = PathBuf::from(&self.peers[&peer].home);
            let (profile, active, origins, issues) = tokio::task::spawn_blocking(move || {
                (
                    crate::catalog::read(&home, "settings"),
                    crate::catalog::read(&home, "active"),
                    crate::catalog::read(&home, "origins"),
                    crate::catalog::issues(&home).unwrap_or_default(),
                )
            })
            .await
            .map_err(|_| FAILED)?;
            if settings.is_null() {
                settings = profile;
            }
            for pair in list(&active) {
                external.insert(pair[0].clone(), pair[1]["turnId"].clone());
            }
            for raw in rows {
                let mut entry = summary(&raw);
                let id = text(&raw["id"]);
                if let Some(issue) = issues.get(id) {
                    entry["lastIssue"] = issue.as_str().into();
                } else if raw["status"]["type"] == "systemError" {
                    entry["lastIssue"] = "failed".into();
                }
                if let Some(parent) = raw["attachedThreadParentId"]
                    .as_str()
                    .or_else(|| raw["createdFromId"].as_str())
                    .or_else(|| origins[id].as_str())
                {
                    entry["createdFromId"] = parent.into();
                    entry["preview"] = redact(text(&raw["preview"]))
                        .chars()
                        .take(160)
                        .collect::<String>()
                        .into();
                }
                let previous = threads.iter_mut().find(|v| v["id"] == id);
                if self.peers[&peer].loaded.contains(id) {
                    if previous
                        .as_ref()
                        .is_some_and(|v| v["owner"].is_string() && v["owner"] != source(peer))
                    {
                        entry["status"] = "conflict".into();
                        entry["owner"] = "conflict".into();
                    } else {
                        entry["owner"] = source(peer).into();
                    }
                    if matches!(text(&entry["status"]), "idle" | "unknown" | "active")
                        && let Some(turn) = external.get(&raw["id"])
                    {
                        entry["status"] = "active".into();
                        entry["externalTurnId"] = turn.clone();
                    }
                } else if previous.as_ref().is_some_and(|v| {
                    v["owner"].is_string() || v["updated"].as_i64() > entry["updated"].as_i64()
                }) {
                    continue;
                } else if let Some(turn) = external.get(&raw["id"]) {
                    entry["status"] = "active".into();
                    entry["externalTurnId"] = turn.clone();
                } else {
                    entry["status"] = "history".into();
                }
                if let Some(previous) = previous {
                    *previous = entry
                } else {
                    threads.push(entry)
                }
            }
            for raw in old {
                if !archived
                    .iter()
                    .any(|entry: &Value| entry["id"] == raw["id"])
                {
                    archived.push(summary(&raw));
                }
            }
        }
        let count = threads.len();
        threads.extend(archived);
        let mut data = crate::workspaces::group(
            &settings,
            &mut json!({"threads":threads,"explicit":self.service.projects,"projects":projects}),
        );
        let mut paths = self.service.projects.clone();
        for group in list(&data["workspaces"]) {
            for path in list(&group["roots"]) {
                let path = PathBuf::from(text(path));
                if !paths.contains(&path) {
                    paths.push(path)
                }
            }
        }
        if paths.is_empty() {
            paths.push(std::env::current_dir().map_err(|_| FAILED)?);
        }
        let threads = data["threads"].as_array_mut().ok_or(FAILED)?;
        let mut archived = threads.split_off(count);
        self.service.hooks.lock().unwrap().annotate(threads);
        let key = |v: &Value| std::cmp::Reverse(v["updated"].as_i64().unwrap_or_default());
        threads.sort_by_key(key);
        archived.sort_by_key(key);
        if archive {
            let ids: HashSet<_> = threads.iter().map(|v| v["id"].clone()).collect();
            if let Some(pinned) = data["pinned"].as_array_mut() {
                pinned.retain(|id| ids.contains(id));
            }
            data["archived"] = archived.into();
        }
        merge(
            &mut data,
            json!({"sources":sources,"projects":paths,"standalone":standalone(),"local":local,"hookSettings":local}),
        );
        self.catalog = data.clone();
        Ok(data)
    }
    async fn reader(&mut self, id: &str, archive: bool) -> Result<u64, &'static str> {
        if id.is_empty() {
            return Err(CHANGED);
        }
        if !archive
            && let Some((&peer, _)) = self
                .peers
                .iter()
                .filter(|(_, p)| p.threads.contains(id))
                .min_by_key(|(id, _)| *id)
        {
            return Ok(peer);
        }
        for peer in self.peers.keys().copied().collect::<Vec<_>>() {
            let mut p = params(archive);
            p["includedThreadIds"] = json!([id]);
            let result = self.call(peer, "thread/list", p).await?;
            if list(&result["data"]).iter().any(|t| t["id"] == id) {
                return Ok(peer);
            }
        }
        Err(CHANGED)
    }
    async fn resume(&mut self, peer: u64, id: &str) -> Reply {
        let options = json!({
            "threadId": id, "excludeTurns": true,
            "initialTurnsPage": {"limit": 40, "sortDirection": "desc", "itemsView": "full"}
        });
        match self.call(peer, "thread/resume", options).await {
            // Some services reject initialTurnsPage as a general request error.
            // Only retry a definitive rejection, never a timeout or a lost reply.
            Err("当前服务不支持此操作。" | FAILED) => {
                if self.owner(id).await?.is_some_and(|owner| owner != peer) {
                    return Err(CHANGED);
                }
                let basic = self
                    .call(peer, "thread/resume", json!({"threadId":id}))
                    .await;
                if !matches!(basic, Err(FAILED)) || self.owner(id).await?.is_some() {
                    return basic;
                }
                // Use only the service's own rollout path for this exact thread.
                let info = self
                    .call(
                        peer,
                        "thread/read",
                        json!({"threadId":id,"includeTurns":false}),
                    )
                    .await?;
                let thread = &info["thread"];
                let path = text(&thread["path"]);
                if thread["id"] != id
                    || !Path::new(path).is_absolute()
                    || thread["status"]["type"] == "active"
                    || self.latest(peer, id, false).await["status"] == "inProgress"
                    || self.owner(id).await?.is_some()
                {
                    return basic;
                }
                self.call(
                    peer,
                    "thread/resume",
                    json!({"threadId":id,"path":path,"cwd":thread["cwd"]}),
                )
                .await
            }
            result => result,
        }
    }
    async fn fetch(&mut self, peer: u64, id: &str, follow: bool) -> Reply {
        let mut data = if follow {
            self.resume(peer, id).await?
        } else {
            self.call(
                peer,
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
            )
            .await?
        };
        if data["initialTurnsPage"].is_object() || list(&data["thread"]["turns"]).is_empty() {
            let page = if data["initialTurnsPage"].is_object() {
                data["initialTurnsPage"].take()
            } else {
                match self
                    .call(
                        peer,
                        "thread/turns/list",
                        json!({"threadId":id,"limit":40,"sortDirection":"desc","itemsView":"full"}),
                    )
                    .await
                {
                    Ok(page) if page["data"].is_array() => page,
                    Err(LOST) => return Err(LOST),
                    _ => {
                        data["thread"] = self
                            .call(
                                peer,
                                "thread/read",
                                json!({"threadId":id,"includeTurns":true}),
                            )
                            .await?["thread"]
                            .take();
                        return Ok(data);
                    }
                }
            };
            data["thread"]["turns"] =
                Value::Array(list(&page["data"]).iter().rev().cloned().collect());
            data["historyCursor"] = page["nextCursor"].clone();
        }
        Ok(data)
    }
    async fn latest(&self, peer: u64, id: &str, include_items: bool) -> Value {
        let Some(state) = self.peers.get(&peer) else {
            return Value::Null;
        };
        let home = PathBuf::from(&state.home);
        if !home.is_absolute() {
            return Value::Null;
        }
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || {
            crate::catalog::latest(&home, &id, include_items).unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    }
    fn reconcile_tail(data: &mut Value, saved: Value) {
        let Some(rows) = data["thread"]["turns"].as_array_mut() else {
            return;
        };
        let live = saved["status"] == "inProgress";
        if live
            && !rows.iter().any(|row| row["id"] == saved["id"])
            && rows
                .last()
                .is_none_or(|row| row["startedAt"].as_i64() <= saved["startedAt"].as_i64())
        {
            rows.push(saved.clone());
        }
        let Some(last) = rows.last_mut() else { return };
        if saved["id"].is_string()
            && last["id"] == saved["id"]
            && matches!(text(&last["status"]), "interrupted" | "inProgress")
        {
            for key in ["status", "completedAt"] {
                last[key] = saved[key].clone();
            }
            if live {
                last["durationMs"] = Value::Null;
            }
            if let Some(items) = last["items"].as_array_mut() {
                for item in list(&saved["items"]) {
                    if let Some(existing) = items.iter_mut().find(|i| i["id"] == item["id"]) {
                        if existing["status"] == "inProgress"
                            || text(&existing["text"]).len() < text(&item["text"]).len()
                        {
                            *existing = item.clone();
                        }
                    } else {
                        items.push(item.clone());
                    }
                }
            }
        }
        if last["status"] == "inProgress" {
            data["externalTurnId"] = last["id"].clone();
        }
    }
    fn select(&mut self, peer: u64, mut data: Value, follow: bool, archived: bool) -> Reply {
        let raw = data["thread"].take();
        let id = raw["id"].as_str().ok_or(FAILED)?;
        let mut view = summary(&raw);
        view["permission"] = permission_mode(&data);
        for (key, dest) in [("model", "model"), ("reasoningEffort", "effort")] {
            if !data[key].is_null() {
                view[dest] = data[key].clone();
            }
        }
        if let Some(mode) = data["collaborationMode"].get("mode") {
            view["mode"] = mode.clone();
        }
        if archived {
            view["archived"] = true.into();
        }
        if !follow {
            view["status"] = if data["externalTurnId"].is_string() {
                "active"
            } else {
                "history"
            }
            .into();
            view["externalTurnId"] = data["externalTurnId"].clone();
        }
        merge(
            &mut view,
            json!({"owner":follow.then_some(source(peer)),"following":follow,"questions":[],"approvals":[],"retainBefore":false,"inferredActivity":false,"historyCursor":data["historyCursor"]}),
        );
        let mut current = Current {
            peer,
            records: self.records(peer, id)?,
            ..Default::default()
        };
        current.files.cwd = PathBuf::from(text(&raw["cwd"]));
        let mut rows = list(&raw["turns"]);
        if rows.len() > 40 && view["historyCursor"].is_null() {
            let index = rows.len() - 40;
            current.legacy = rows.to_vec();
            view["historyCursor"] = index.to_string().into();
            rows = &rows[index..];
        }
        let turns: Vec<_> = rows
            .iter()
            .map(|raw| {
                current.ids.insert(text(&raw["id"]).to_owned());
                turn(raw, &mut current.files, &current.records)
            })
            .collect();
        if let Some(last) = turns.last() {
            view["turn"] = last.clone();
            if follow && last["status"] == "inProgress" {
                current.no_ask = list(&last["items"])
                    .iter()
                    .rev()
                    .find_map(|i| i["ask"].as_bool())
                    == Some(false);
                if view["status"] == "idle" {
                    view["status"] = "active".into();
                }
            }
        }
        view["turns"] = turns.into();
        current.view = view.clone();
        self.current = current;
        self.resources();
        Ok(view)
    }
    async fn open(&mut self, id: &str, action: &str, attach: bool) -> Reply {
        let archive = action == "previewArchive";
        let reader = self.reader(id, archive).await?;
        let owner = if archive { None } else { self.owner(id).await? };
        let peer = owner.unwrap_or(reader);
        let saved = if archive {
            Value::Null
        } else {
            self.latest(peer, id, true).await
        };
        if attach
            && (saved["status"] != "inProgress"
                || self.current.view["turn"]["id"] == saved["id"]
                    && self.current.view["turn"]["status"] == "inProgress")
            && !self.current.stale
            && self.current.view["id"] == id
            && owner == Some(self.current.peer)
            && self.current.view["following"] == true
        {
            return Ok(state(&self.current));
        }
        let external = saved["status"] == "inProgress";
        if action == "resume" && external {
            return Err("此会话仍在 Codex 中运行，请在任务结束后继续。");
        }
        let mut follow = action == "resume" || owner.is_some() && !external;
        let mut data = match self.fetch(peer, id, follow).await {
            Err(FAILED | WRITER_BUSY | "当前服务不支持此操作。") if action == "open" && follow =>
            {
                follow = false;
                self.fetch(peer, id, false).await?
            }
            Err(FAILED) if action == "resume" => {
                return Err("Codex 暂时无法继续此会话，请刷新后重试。");
            }
            result => result?,
        };
        if !archive && (!follow || saved["status"] == "completed") {
            Self::reconcile_tail(&mut data, saved);
        }
        self.select(peer, data, follow, archive)?;
        if follow
            && let Ok(goal) = self
                .call(peer, "thread/goal/get", json!({"threadId":id}))
                .await
            && let Some(value) = goal.get("goal")
        {
            self.current.view["goal"] = value.clone();
        }
        Ok(self.current.view.clone())
    }
    async fn history(&mut self, id: &str, cursor: &Value) -> Reply {
        if self.current.view["id"] != id
            || cursor != &self.current.view["historyCursor"]
            || !cursor.is_string()
        {
            return Err(CHANGED);
        }
        let (rows, next) = if self.current.legacy.is_empty() {
            let page=self.call(self.current.peer,"thread/turns/list",json!({"threadId":id,"cursor":cursor,"limit":40,"sortDirection":"desc","itemsView":"full"})).await?;
            (
                list(&page["data"])
                    .iter()
                    .rev()
                    .cloned()
                    .collect::<Vec<_>>(),
                page["nextCursor"].clone(),
            )
        } else {
            let end = text(cursor).parse::<usize>().map_err(|_| CHANGED)?;
            let start = end.saturating_sub(40);
            (
                self.current.legacy.get(start..end).ok_or(CHANGED)?.to_vec(),
                if start > 0 {
                    start.to_string().into()
                } else {
                    Value::Null
                },
            )
        };
        if next == *cursor {
            return Err(CHANGED);
        }
        let mut turns = vec![];
        for row in rows {
            if self.current.ids.insert(text(&row["id"]).to_owned()) {
                turns.push(turn(&row, &mut self.current.files, &self.current.records));
            }
        }
        self.current.view["historyCursor"] = next.clone();
        self.resources();
        Ok(json!({"turns":turns,"historyCursor":next}))
    }
}

impl Reader {
    async fn answer(&mut self, request: &Value, answers: Value, skip: bool) -> Reply {
        let peer = self.current.peer;
        let thread = text(&self.current.view["id"]).to_owned();
        let mut records = self.current.records.clone();
        let index = records
            .iter()
            .position(|r| r["turnId"] == request["turnId"] && r["requestId"] == request["id"])
            .unwrap_or(records.len());
        if index < records.len() && records[index]["status"] != "uncertain" {
            return Err(CHANGED);
        }
        let mut record = pick(
            request,
            &["turnId", "fields", "createdAtMs", "afterItemId", "position"],
        );
        let id = records
            .get(index)
            .map(|r| r["id"].clone())
            .unwrap_or_else(|| format!("decision-{}", uuid::Uuid::new_v4()).into());
        merge(
            &mut record,
            json!({"id":id,"requestId":request["id"],"answers":answers,"status":"uncertain"}),
        );
        if index == records.len() {
            records.push(record)
        } else {
            records[index] = record
        }
        self.save(peer, &thread, &records)?;
        let result = self
            .respond(peer, &request["id"], json!({"answers":answers}))
            .await;
        if let Err(error) = result {
            if error != LOST {
                self.save(peer, &thread, &self.current.records)?;
            } else {
                self.current.records = records;
            }
            return Err(error);
        }
        records[index]["status"] = if skip { "skipped" } else { "submitted" }.into();
        records[index]["submittedAtMs"] = now().into();
        self.save(peer, &thread, &records).map_err(|_| LOST)?;
        self.current.records = records;
        let view = &mut self.current.view;
        if let Some(questions) = view["questions"].as_array_mut() {
            questions.retain(|r| r["id"] != request["id"]);
        }
        decisions(&mut view["turn"], &self.current.records);
        self.update();
        Ok(Value::Null)
    }
    async fn receive(&mut self, packet: Value) {
        let peer = packet["peer"].as_u64().unwrap_or_default();
        if packet["closed"] == true {
            self.peers.remove(&peer);
            if self.current.peer == peer && self.current.view.is_object() {
                self.current.stale = true;
                self.publish(json!({"event":"disconnected","threadId":self.current.view["id"]}));
            }
            return;
        }
        let event = &packet["event"];
        let method = text(&event["method"]);
        let p = &event["params"];
        let current = &mut self.current;
        let view = &mut current.view;
        if peer != current.peer || view["following"] != true || p["threadId"] != view["id"] {
            return;
        }
        view["updated"] = (now() / 1000).into();
        let id = view["id"].clone();
        let turn_id = view["turn"]["id"].clone();
        match method {
            "thread/closed" | "thread/reverted" => {
                current.stale = true;
                self.publish(json!({"event":"threadChanged","threadId":id}));
                return;
            }
            "thread/goal/updated" => view["goal"] = p["goal"].clone(),
            "thread/goal/cleared" => view["goal"] = Value::Null,
            "thread/name/updated" => {
                view["title"] = p["threadName"].clone();
                view["automaticTitle"] = false.into();
            }
            "thread/settings/updated" => {
                let settings = &p["threadSettings"];
                merge(view, pick(settings, &["model", "effort"]));
                if settings["sandboxPolicy"].is_object() {
                    view["permission"] = permission_mode(settings);
                }
                if let Some(mode) = settings["collaborationMode"].get("mode") {
                    view["mode"] = mode.clone();
                }
            }
            "thread/status/changed" => {
                let value = status(&p["status"]);
                view["status"] = if current.no_ask && value == "waiting" {
                    "active"
                } else {
                    value
                }
                .into();
            }
            "turn/started" => {
                if turn_id != p["turn"]["id"] {
                    view["turn"] = turn(&p["turn"], &mut current.files, &current.records);
                    view["status"] = "active".into();
                    view["questions"] = json!([]);
                    view["approvals"] = json!([]);
                    current.ids.insert(text(&p["turn"]["id"]).to_owned());
                    if view["turn"]["startedAt"].is_null() {
                        view["turn"]["startedAt"] = (now() / 1000).into();
                    }
                }
            }
            "turn/completed" if p["turn"]["id"] == turn_id => {
                let mut projected = turn(&p["turn"], &mut current.files, &[]);
                let mut items = list(&view["turn"]["items"]).to_vec();
                for item in list(&projected["items"]) {
                    if let Some(existing) = items.iter_mut().find(|v| v["id"] == item["id"]) {
                        *existing = item.clone()
                    } else {
                        items.push(item.clone());
                    }
                }
                if projected["status"] == "interrupted"
                    && current.submitted["id"] == format!("{}-input", text(&turn_id))
                {
                    if !items.iter().any(|i| i["role"] == "user") {
                        items.insert(0, current.submitted.clone());
                    }
                    if projected["completedAt"].is_null() {
                        projected["completedAt"] = (now() / 1000).into();
                    }
                    if projected["durationMs"].is_null() {
                        let end = projected["completedAt"].as_u64().unwrap_or_default();
                        let start = view["turn"]["startedAt"].as_u64().unwrap_or(end);
                        projected["durationMs"] = (end.saturating_sub(start) * 1000).into();
                    }
                }
                projected["items"] = items.into();
                merge(&mut view["turn"], projected);
                decisions(&mut view["turn"], &current.records);
                view["turn"]["thinking"] = false.into();
                for k in ["summary", "activeStep"] {
                    view["turn"].as_object_mut().unwrap().remove(k);
                }
                view["status"] = "idle".into();
                view["questions"] = json!([]);
                view["approvals"] = json!([]);
                current.no_ask = false;
            }
            "serverRequest/resolved" => {
                if let Some(items) = view["questions"].as_array_mut() {
                    items.retain(|r| r["id"] != p["requestId"])
                }
                if let Some(items) = view["approvals"].as_array_mut() {
                    items.retain(|r| r["id"] != p["requestId"]);
                }
                if view["status"] == "approval" && list(&view["approvals"]).is_empty() {
                    view["status"] = "active".into();
                }
            }
            _ if p["turnId"] != turn_id || view["turn"]["status"] != "inProgress" => return,
            "item/tool/requestUserInput" if !event["id"].is_null() => {
                if list(&view["questions"])
                    .iter()
                    .any(|q| q["id"] == event["id"])
                    || current.records.iter().any(|r| {
                        r["turnId"] == turn_id
                            && r["requestId"] == event["id"]
                            && r["status"] != "uncertain"
                    })
                {
                    return;
                }
                if list(&p["questions"]).iter().any(|q| q["isSecret"] == true) {
                    if current.no_ask {
                        let _=self.tx.send(json!({"peer":peer,"op":"send","packet":{"id":event["id"],"result":{"answers":{}}}})).await;
                    }
                    return;
                }
                let fields: Vec<_> = list(&p["questions"])
                    .iter()
                    .map(|q| pick(q, &["id", "header", "question", "options", "isOther"]))
                    .collect();
                let items = list(&view["turn"]["items"]);
                let mut request = json!({"id":event["id"],"fields":fields,"turnId":turn_id,"position":items.len(),"createdAtMs":now()});
                if let Some(item) = items.last() {
                    request["afterItemId"] = item["id"].clone();
                }
                if current.no_ask {
                    if self.answer(&request, json!({}), true).await.is_err() {
                        self.publish(
                            json!({"event":"error","message":"无法保存提问记录，请刷新后核对。"}),
                        );
                    }
                    return;
                }
                if let Some(questions) = view["questions"].as_array_mut() {
                    questions.push(request)
                }
            }
            "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
                if !event["id"].is_null() =>
            {
                let Some(queue) = view["approvals"].as_array_mut() else {
                    return;
                };
                if queue.iter().any(|a| a["id"] == event["id"]) {
                    return;
                }
                let mut approval = pick(
                    p,
                    &[
                        "itemId",
                        "turnId",
                        "permissions",
                        "availableDecisions",
                        "networkApprovalContext",
                        "additionalPermissions",
                        "kind",
                    ],
                );
                for key in ["command", "reason", "cwd", "grantRoot"] {
                    if let Some(value) = p[key].as_str() {
                        approval[key] = redact(value).into();
                    }
                }
                if !approval["command"].is_string() {
                    let commands = list(&p["commandActions"])
                        .iter()
                        .filter_map(|action| action["command"].as_str().map(redact))
                        .collect::<Vec<_>>();
                    if !commands.is_empty() {
                        approval["command"] = commands.join("\n").into();
                    }
                }
                approval["method"] = method.into();
                approval["id"] = event["id"].clone();
                queue.push(approval);
                view["status"] = "approval".into();
            }
            "item/agentMessage/delta" | "item/plan/delta" => {
                view["turn"]["thinking"] = false.into();
                view["turn"].as_object_mut().unwrap().remove("summary");
                let Some(items) = view["turn"]["items"].as_array_mut() else {
                    return;
                };
                let index = items
                    .iter()
                    .position(|i| i["id"] == p["itemId"])
                    .unwrap_or(items.len());
                if index == items.len() {
                    let plan = method == "item/plan/delta";
                    items.push(json!({"id":p["itemId"],"role":if plan{"plan"}else{"agent"},"sourceType":if plan{"plan"}else{"agentMessage"},"layer":"output","sequence":index,"text":"","status":"inProgress"}));
                }
                let item = &mut items[index];
                let delta = text(&p["delta"]);
                let first = text(&item["text"]).is_empty();
                if let Value::String(value) = &mut item["text"] {
                    value.push_str(delta)
                }
                let mut frame = json!({"event":"delta","threadId":id,"turnId":turn_id,"itemId":p["itemId"],"delta":delta});
                if delta.contains(')')
                    && let Some(links) = current.files.links(text(&item["text"]))
                {
                    frame["resources"] = links.clone();
                    item["resources"] = links;
                    self.resources();
                }
                if !first {
                    self.publish(frame);
                    return;
                }
            }
            "item/started" | "item/completed" => {
                let started = method == "item/started";
                let raw = &p["item"];
                view["turn"]["thinking"] = (started && raw["type"] == "reasoning").into();
                if started {
                    view["turn"].as_object_mut().unwrap().remove("summary");
                }
                if raw["type"] != "reasoning" {
                    let Some(items) = view["turn"]["items"].as_array_mut() else {
                        return;
                    };
                    let index = items
                        .iter()
                        .position(|i| i["id"] == raw["id"])
                        .unwrap_or(items.len());
                    if let Some(mut entry) = item(raw, &mut current.files, started, index) {
                        if entry["role"] == "user" {
                            if let Some(ask) = entry["ask"].as_bool() {
                                current.no_ask = !ask;
                            }
                            if current.submitted["text"] == entry["text"]
                                && current.submitted["mentions"].is_array()
                            {
                                entry["mentions"] = current.submitted["mentions"].clone();
                            }
                        }
                        if index == items.len() {
                            items.push(entry)
                        } else if !started {
                            items[index] = entry
                        }
                    }
                }
            }
            "turn/diff/updated" => {
                let diff = text(&p["diff"]);
                view["turn"]["diff"] = diff.chars().take(100000).collect::<String>().into();
                view["turn"]["clipped"] = (diff.len() > 100000).into();
            }
            "turn/plan/updated" => {
                if let Some(step) = list(&p["plan"])
                    .iter()
                    .find(|s| s["status"] == "inProgress")
                {
                    view["turn"]["activeStep"] = redact(text(&step["step"])).into();
                }
            }
            "item/commandExecution/outputDelta"
            | "item/mcpToolCall/progress"
            | "thread/compacted" => {
                if let Some(items) = view["turn"]["items"].as_array_mut()
                    && let Some(item) = items.iter_mut().rev().find(|i| {
                        i["id"] == p["itemId"]
                            || (method == "thread/compacted" && i["kind"] == "contextCompaction")
                    })
                {
                    match method {
                        "thread/compacted" => item["status"] = "completed".into(),
                        "item/mcpToolCall/progress" => {
                            item["progress"] = redact(text(&p["message"])).into()
                        }
                        _ => {
                            let output =
                                redact(&format!("{}{}", text(&item["output"]), text(&p["delta"])));
                            item["output"] = output
                                .chars()
                                .skip(output.chars().count().saturating_sub(16000))
                                .collect::<String>()
                                .into();
                        }
                    }
                }
            }
            _ if method.starts_with("item/reasoning/") => {
                view["turn"]["thinking"] = true.into();
                if method == "item/reasoning/summaryTextDelta" {
                    view["turn"]["summary"] = redact(&format!(
                        "{}{}",
                        text(&view["turn"]["summary"]),
                        text(&p["delta"])
                    ))
                    .chars()
                    .take(120)
                    .collect::<String>()
                    .into();
                }
            }
            _ => return,
        }
        self.update();
        if matches!(
            method,
            "turn/started"
                | "turn/completed"
                | "thread/status/changed"
                | "item/tool/requestUserInput"
                | "serverRequest/resolved"
        ) || method.ends_with("/requestApproval")
        {
            self.track().await;
        }
    }
}

fn valid_file(cwd: &Path, name: &str) -> bool {
    if name.is_empty()
        || name.len() > 4096
        || name.contains([':', '\\', '"'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    for part in name.to_ascii_lowercase().split('/') {
        if part.is_empty()
            || part.starts_with('.')
            || matches!(
                part,
                "node_modules"
                    | "vendor"
                    | "dist"
                    | "build"
                    | "target"
                    | "out"
                    | "coverage"
                    | "__pycache__"
                    | "id_rsa"
                    | "id_ed25519"
            )
            || matches!(
                part.split('.').next(),
                Some("credential" | "credentials" | "secret" | "secrets" | "keys" | "key")
            )
            || matches!(
                part.rsplit('.').next(),
                Some(
                    "pem"
                        | "pfx"
                        | "p12"
                        | "key"
                        | "exe"
                        | "dll"
                        | "bin"
                        | "so"
                        | "dylib"
                        | "db"
                        | "sqlite"
                        | "zip"
                        | "7z"
                        | "rar"
                        | "tar"
                        | "gz"
                )
            )
        {
            return false;
        }
    }
    let Ok(root) = cwd.canonicalize() else {
        return false;
    };
    let file = root.join(name);
    file.canonicalize().is_ok_and(|actual| actual == file)
        && file.metadata().is_ok_and(|m| m.is_file())
}
fn references(part: &mut Value, selected: &[(String, Value)], start: usize) -> Vec<Value> {
    let s = text(&part["text"]);
    let mut elements = vec![];
    let mut refs = vec![];
    for (pos, _) in s.match_indices(['@', '$']) {
        if pos < start
            || s[..pos]
                .chars()
                .next_back()
                .is_some_and(|c| !c.is_whitespace() && !"，。！？、；：（【“‘(".contains(c))
        {
            continue;
        }
        let Some((name, reference)) = selected
            .iter()
            .filter(|(name, _)| {
                s[pos..].starts_with(name)
                    && s[pos + name.len()..].chars().next().is_none_or(|c| {
                        c.is_whitespace() || "，。！？、；：）】”’,!?;:)]}.".contains(c)
                    })
            })
            .max_by_key(|(name, _)| name.len())
        else {
            continue;
        };
        elements.push(json!({"byteRange":{"start":pos,"end":pos+name.len()},"placeholder":name}));
        if !refs.contains(reference) {
            refs.push(reference.clone())
        }
    }
    part["text_elements"] = elements.into();
    refs
}
impl Reader {
    async fn skills(&mut self, peer: u64, cwd: &str) -> Result<Vec<Value>, &'static str> {
        let result = self
            .call(peer, "skills/list", json!({"cwds":[cwd]}))
            .await?;
        Ok(list(&result["data"])
            .iter()
            .flat_map(|d| list(&d["skills"]))
            .filter(|s| s["enabled"] != false && s["name"].is_string() && s["path"].is_string())
            .cloned()
            .collect())
    }
    async fn input(&mut self, m: &Value, files: &[Value]) -> Result<Vec<Value>, &'static str> {
        let raw = m["text"]
            .as_str()
            .ok_or("请添加附件或输入 1 至 16000 个字符。")?;
        let body = raw.trim();
        let notes = list(&m["annotations"]);
        if m.get("annotations").is_some_and(|v| !v.is_array())
            || notes.len() > 8
            || notes.iter().any(|n| {
                text(&n["text"]).trim().is_empty()
                    || text(&n["text"]).encode_utf16().count() > 2000
                    || text(&n["annotation"]).encode_utf16().count() > 2000
            })
            || notes
                .iter()
                .map(|n| text(&n["text"]).encode_utf16().count())
                .sum::<usize>()
                > 8000
        {
            return Err(CHANGED);
        }
        if body.is_empty()
            && files.is_empty()
            && !notes
                .iter()
                .any(|n| !text(&n["annotation"]).trim().is_empty())
        {
            return Err("请添加附件或输入 1 至 16000 个字符。");
        }
        let mut input = vec![];
        let mut paths = vec![];
        for file in files {
            if file["kind"] == "image" {
                input.push(json!({"type":"localImage","path":file["file"]}))
            } else {
                paths.push(format!("- {}", text(&file["file"])))
            }
        }
        let mut prefix = String::new();
        if let Some(ask) = m["ask"].as_bool() {
            if m["mode"] == "goal" || self.current.view["goal"]["status"] == "active" {
                return Err("请单独使用目标模式。");
            }
            prefix.push_str(if ask { ASK } else { NO_ASK });
        }
        if !paths.is_empty() {
            prefix.push_str(&format!(
                "# Files mentioned by the user:\n\n{}\n\n",
                paths.join("\n")
            ));
        }
        let mut length = raw.encode_utf16().count();
        if !notes.is_empty() {
            let header = format!(
                "{ANNOTATIONS}{}\n</response-annotations>\n\n",
                m["annotations"].to_string().replace('<', "\\u003c")
            );
            length += header.encode_utf16().count();
            prefix.push_str(&header);
        }
        if length > 16000 {
            return Err("请添加附件或输入 1 至 16000 个字符。");
        }
        if !paths.is_empty() || !notes.is_empty() {
            prefix.push_str("## My request:\n")
        }
        if prefix.is_empty() && body.is_empty() {
            return Ok(input);
        }
        let mut part = json!({"type":"text","text":format!("{prefix}{body}"),"text_elements":[]});
        let mut selected = vec![];
        if list(&m["mentions"]).len() > 64 {
            return Err("每次最多引用 64 项。");
        }
        for reference in list(&m["mentions"]) {
            let kind = text(&reference["type"]);
            let name = text(&reference["name"]);
            if !matches!(kind, "file" | "skill") || name.is_empty() {
                return Err("引用无效。");
            }
            selected.push((marker(kind, name), pick(reference, &["type", "name"])));
        }
        let cwd = text(&self.current.view["cwd"]).to_owned();
        let skills = if body.contains('$')
            && (m["ask"].is_boolean() || selected.iter().any(|(marker, _)| marker.starts_with('$')))
        {
            self.skills(self.current.peer, &cwd).await?
        } else {
            vec![]
        };
        if m["ask"].is_boolean() {
            for skill in &skills {
                selected.push((
                    marker("skill", text(&skill["name"])),
                    json!({"name":skill["name"],"type":"skill"}),
                ));
            }
        }
        let refs = references(&mut part, &selected, prefix.len());
        input.push(part);
        for mut r in refs {
            if r["type"] == "file" {
                if !valid_file(Path::new(&cwd), text(&r["name"])) {
                    return Err("引用文件已移动、过大或不在可用项目范围内。");
                }
            } else {
                let skill = skills
                    .iter()
                    .find(|s| s["name"] == r["name"])
                    .ok_or("所选技能已不可用，请重新选择。")?;
                r["path"] = skill["path"].clone();
                input.push(r)
            }
        }
        Ok(input)
    }
    async fn start(&mut self, input: Vec<Value>, mut options: Value, device: &str) -> Reply {
        let thread = self.current.view["id"].clone();
        let old = self.current.view["turn"]["id"].clone();
        self.current.no_ask = input
            .iter()
            .any(|part| text(&part["text"]).starts_with(NO_ASK));
        let uploads: HashSet<_> = input_uploads(&input).collect();
        if !uploads.is_empty() {
            let mut idle = self.service.idle_uploads.lock().unwrap();
            for id in &uploads {
                idle.remove(id);
            }
        }
        options["threadId"] = thread;
        options["input"] = json!(input);
        let result = self
            .call(self.current.peer, "turn/start", options.clone())
            .await?;
        let raw = &result["turn"];
        let id = raw["id"].as_str().ok_or(FAILED)?;
        let view = &mut self.current.view;
        if let Some(mode) = options["collaborationMode"].get("mode") {
            view["mode"] = mode.clone();
        }
        merge(view, pick(&options, &["model", "effort"]));
        if options["sandboxPolicy"].is_object() {
            view["permission"] = permission_mode(&options);
        }
        self.current.original =
            json!({"id":format!("{id}-input"),"type":"userMessage","content":input});
        self.current.submitted =
            item(&self.current.original, &mut self.current.files, false, 0).unwrap_or_default();
        if view["turn"]["id"] == old {
            view["turn"] = turn(raw, &mut self.current.files, &self.current.records);
        }
        if view["turn"]["id"] == id {
            self.current.ids.insert(id.to_owned());
            if !uploads.is_empty() {
                self.service
                    .pins
                    .lock()
                    .unwrap()
                    .entry(text(&view["id"]).to_owned())
                    .or_default()
                    .extend(uploads);
            }
            if view["turn"]["startedAt"].is_null() {
                view["turn"]["startedAt"] = (now() / 1000).into();
            }
            if let Some(items) = view["turn"]["items"].as_array_mut() {
                if let Some(user) = items.iter_mut().find(|i| i["role"] == "user") {
                    if user["text"] == self.current.submitted["text"]
                        && self.current.submitted["mentions"].is_array()
                    {
                        user["mentions"] = self.current.submitted["mentions"].clone();
                    }
                } else if raw["status"] == "interrupted" {
                    items.insert(0, self.current.submitted.clone())
                }
            }
            if view["turn"]["status"] != "inProgress" {
                view["status"] = "idle".into()
            } else if !matches!(text(&view["status"]), "waiting" | "approval") {
                view["status"] = "active".into()
            }
            {
                let mut actors = self.service.actors.lock().unwrap();
                let thread = text(&view["id"]);
                actors
                    .controls
                    .entry(thread.into())
                    .or_default()
                    .claim(view, device);
                actors.broadcast(thread, &self.service.clients);
            }
            self.track().await;
            self.update();
        }
        Ok(json!({"turnId":id}))
    }
    async fn send(&mut self, m: &Value, files: &[Value], device: &str) -> Reply {
        let peer = self.current.peer;
        let id = text(&m["threadId"]);
        let input = self.input(m, files).await?;
        if m["turnId"].is_string() {
            if ["model", "effort", "permission"]
                .iter()
                .any(|key| m.get(key).is_some())
            {
                return Err(CHANGED);
            }
            self.call(
                peer,
                "turn/steer",
                json!({"threadId":id,"expectedTurnId":m["turnId"],"input":input}),
            )
            .await?;
            if let Some(ask) = m["ask"].as_bool() {
                self.current.no_ask = !ask;
            }
            return Ok(Value::Null);
        }
        if self.current.view["status"] != "idle"
            || self.current.view["turn"]["status"] == "inProgress"
        {
            return Err(CHANGED);
        }
        let mut options = turn_options(m)?;
        let model = m.get("model").unwrap_or(&self.current.view["model"]);
        let mode = if m["mode"] == "plan" {
            "plan"
        } else {
            "default"
        };
        if mode == "plan" || self.current.view["mode"] == "plan" {
            if !model.is_string() {
                return Err("请先选择可用模型。");
            }
            options["collaborationMode"] = json!({"mode":mode,"settings":{"model":model,"reasoning_effort":m.get("effort").unwrap_or(&self.current.view["effort"]),"developer_instructions":null}});
        }
        if m["mode"] == "goal" {
            if !files.is_empty() || !list(&m["annotations"]).is_empty() || input.len() != 1 {
                return Err("请使用文字和项目文件引用设置目标。");
            }
            if options.as_object().is_some_and(|fields| !fields.is_empty()) {
                options["threadId"] = json!(id);
                self.call(peer, "thread/settings/update", options.clone())
                    .await?;
                merge(&mut self.current.view, pick(&options, &["model", "effort"]));
                if options["sandboxPolicy"].is_object() {
                    self.current.view["permission"] = permission_mode(&options);
                }
                self.update();
            }
            let result=self.call(peer,"thread/goal/set",json!({"threadId":id,"objective":text(&m["text"]).trim(),"status":"active","origin":"user"})).await?;
            self.current.view["goal"] = result["goal"].clone();
            self.update();
            return Ok(Value::Null);
        }
        self.start(input, options, device).await
    }
}

impl Reader {
    async fn options(&mut self, m: &Value) -> Reply {
        let action = text(&m["action"]);
        let live = m["threadId"].is_string();
        let (peer, cwd) = if live {
            if self.current.view["id"] != m["threadId"] {
                return Err(CHANGED);
            }
            (
                self.current.peer,
                text(&self.current.view["cwd"]).to_owned(),
            )
        } else {
            (
                self.id * 2 + u64::from(m["source"] == "cli"),
                text(&m["cwd"]).to_owned(),
            )
        };
        if !live
            && !matches!(action, "askSettings" | "saveAskSettings")
            && !list(&self.catalog["projects"]).contains(&m["cwd"])
            && m["cwd"] != self.catalog["standalone"]
        {
            return Err(CHANGED);
        }
        match action {
            "models" => {
                let config = if live {
                    self.current.view.clone()
                } else {
                    self.call(
                        peer,
                        "config/read",
                        json!({"cwd":cwd,"includeLayers":false}),
                    )
                    .await?["config"]
                        .clone()
                };
                let mut params = json!({"limit":100});
                if config["model_provider"].is_string() {
                    params["modelProvider"] = config["model_provider"].clone();
                }
                let data = self.pages(peer, "model/list", params).await?;
                let models:Vec<_>=data.iter().filter(|e|e["hidden"]!=true&&e["model"].is_string()).map(|e|json!({"id":e["model"],"name":e.get("displayName").unwrap_or(&e["model"]),"efforts":list(&e["supportedReasoningEfforts"]).iter().map(|v|&v["reasoningEffort"]).collect::<Vec<_>>(),"defaultEffort":e["defaultReasoningEffort"],"isDefault":e["isDefault"]})).collect();
                let permission = if live {
                    config["permission"].clone()
                } else {
                    permission_mode(&config)
                };
                Ok(json!({
                    "models":models, "permission":permission, "model":config["model"],
                    "effort":config.get("effort").unwrap_or(&config["model_reasoning_effort"])
                }))
            }
            "askSettings" => {
                let config = self
                    .call(peer, "config/read", json!({"includeLayers":true}))
                    .await?;
                let flags = self
                    .pages(peer, "experimentalFeature/list", json!({"limit":100}))
                    .await?;
                let flag = flags
                    .iter()
                    .find(|f| f["name"] == "default_mode_request_user_input")
                    .ok_or("当前服务不支持此提问设置。")?;
                let layers = list(&config["layers"]);
                let user = layers
                    .iter()
                    .find(|l| l["name"]["type"] == "user")
                    .unwrap_or(&Value::Null);
                let disabled = std::iter::once(&config)
                    .chain(layers.iter().filter(|l| l["disabledReason"].is_null()))
                    .find_map(|l| {
                        l["config"]["tools"]["experimental_request_user_input"]["enabled"].as_bool()
                    })
                    == Some(false);
                let version = if disabled || !user["disabledReason"].is_null() {
                    Value::Null
                } else {
                    user["version"].clone()
                };
                self.settings = json!({"peer":peer,"version":version});
                Ok(
                    json!({"enabled":flag["enabled"],"configured":user["config"]["features"]["default_mode_request_user_input"],"version":version,"toolDisabled":disabled}),
                )
            }
            "saveAskSettings" => {
                if self.settings["peer"] != peer
                    || !m["version"].is_string()
                    || self.settings["version"] != m["version"]
                    || !matches!(m.get("value"), Some(Value::Bool(_) | Value::Null))
                {
                    return Err("提问设置无效，请重新读取。");
                }
                self.settings = Value::Null;
                self.call(peer,"config/value/write",json!({"keyPath":"features.default_mode_request_user_input","value":m["value"],"expectedVersion":m["version"],"mergeStrategy":"replace"})).await
            }
            "commands" => {
                let mut names = vec!["new", "init", "model", "ask", "no-ask"];
                let modes = self
                    .call(peer, "collaborationMode/list", json!({}))
                    .await
                    .unwrap_or_default();
                if ["plan", "default"].iter().all(|name| {
                    list(&modes["data"])
                        .iter()
                        .any(|mode| mode["mode"] == *name)
                }) {
                    names.push("plan")
                }
                let goal=self.call(peer,"thread/goal/get",json!({"threadId":m["threadId"].as_str().unwrap_or("00000000-0000-4000-8000-000000000000")})).await.ok();
                let servers = self
                    .call(peer, "mcpServerStatus/list", json!({"limit":100}))
                    .await
                    .ok();
                let mut result = json!({});
                if let Some(goal) = goal {
                    names.push("goal");
                    result["goal"] = goal["goal"].clone();
                }
                if let Some(servers) = servers {
                    names.push("mcp");
                    result["servers"]=Value::Array(list(&servers["data"]).iter().map(|s|json!({"name":s["name"],"tools":s["tools"].as_object().map_or(0,|m|m.len())})).collect());
                }
                if live {
                    names.extend(["status", "diff", "pin", "rename"]);
                    if self.current.view["status"] == "idle" {
                        names.extend(["archive", "delete"]);
                        if self.current.view["turn"].is_object() {
                            names.extend(["fork", "compact"])
                        }
                    }
                }
                result["names"] = json!(names);
                Ok(result)
            }
            "skillNames" => Ok(Value::Array(
                self.skills(peer, &cwd)
                    .await?
                    .iter()
                    .map(|s| s["name"].clone())
                    .collect(),
            )),
            "complete" => {
                let query = text(&m["query"]).to_lowercase();
                if query.chars().count() > 200 {
                    return Ok(json!([]));
                }
                if m["kind"] == "$" {
                    return Ok(Value::Array(self.skills(peer,&cwd).await?.iter().filter(|s|text(&s["name"]).to_lowercase().contains(&query)).take(40).map(|s|json!({"name":s["name"],"type":"skill","description":text(s.get("shortDescription").unwrap_or(&s["description"])).chars().take(140).collect::<String>()})).collect()));
                }
                if m["kind"] != "@" {
                    return Ok(json!([]));
                }
                let data = self
                    .call(
                        peer,
                        "fuzzyFileSearch",
                        json!({"query":query,"roots":[cwd],"cancellationToken":null}),
                    )
                    .await
                    .unwrap_or_default();
                let mut results = vec![];
                for file in list(&data["files"]).iter().take(80) {
                    let name = text(&file["path"]).replace('\\', "/");
                    if file["match_type"] == "file" && valid_file(Path::new(&cwd), &name) {
                        let size = Path::new(&cwd).join(&name).metadata().ok().map(|m| m.len());
                        results.push(json!({"type":"file","name":name.rsplit('/').next(),"path":name,"indices":file["indices"],"size":size}));
                    }
                    if results.len() == 30 {
                        break;
                    }
                }
                Ok(results.into())
            }
            _ => Err(CHANGED),
        }
    }
    async fn board(&mut self, m: &Value) -> Reply {
        let detailed = m["detailed"] == true;
        let cursor = m["cursor"].is_string();
        let ids = list(&m["ids"]);
        if ids.len() > if detailed || cursor { 1 } else { 20 } {
            return Err(CHANGED);
        }
        let mut results = vec![];
        for key in ids {
            let id = text(key);
            let Ok(peer) = self.reader(id, false).await else {
                continue;
            };
            let mut params = json!({"threadId":id,"limit":if detailed||cursor{6}else{1},"sortDirection":"desc","itemsView":"full","deferImages":true});
            if cursor {
                params["cursor"] = m["cursor"].clone()
            }
            let response = self.call(peer, "thread/turns/list", params).await?;
            let mut result = json!({"id":id,"nextCursor":response["nextCursor"]});
            let mut turns = vec![];
            let mut pages = vec![];
            for raw in list(&response["data"]) {
                let view = turn(raw, &mut Files::default(), &self.records(peer, id)?);
                let items = list(&view["items"]);
                let issues = items.iter().filter(|i| i["issue"].is_string()).count();
                pages.push(json!({"turnId":raw["id"],"startedAt":raw["startedAt"],"count":issues}));
                let mut detail = pick(raw, &["status", "startedAt", "completedAt", "durationMs"]);
                let paths: HashSet<_> = items
                    .iter()
                    .flat_map(|i| list(&i["files"]))
                    .map(|f| text(&f["path"]))
                    .collect();
                let activity = items
                    .iter()
                    .rev()
                    .find_map(|item| item["text"].as_str().or(item["label"].as_str()))
                    .unwrap_or_default();
                merge(
                    &mut detail,
                    json!({"turnId":raw["id"],"activity":redact(activity).chars().take(if detailed{1400}else{150}).collect::<String>(),"issues":issues,"fileCount":paths.len()}),
                );
                for field in ["added", "removed"] {
                    detail[field] = items
                        .iter()
                        .flat_map(|i| list(&i["files"]))
                        .filter_map(|f| f[field].as_u64())
                        .sum::<u64>()
                        .into();
                }
                if detailed {
                    let events: Vec<_> = items
                        .iter()
                        .map(|item| {
                            let mut event = item.clone();
                            event["type"] = item["sourceType"].clone();
                            event["tool"] =
                                (item["role"] == "tool" || item["role"] == "changes").into();
                            event["text"] =
                                redact(text(item.get("text").unwrap_or(&item["label"]))).into();
                            event
                        })
                        .collect();
                    detail["tools"] = events.iter().filter(|e| e["tool"] == true).count().into();
                    detail["events"] = events.into();
                    detail["paths"] = json!(paths);
                    detail["request"] = items
                        .iter()
                        .find(|i| i["role"] == "user")
                        .map(|i| redact(text(&i["text"])))
                        .unwrap_or_default()
                        .into();
                }
                turns.push(detail);
            }
            if !cursor || detailed {
                if !turns.is_empty() {
                    merge(&mut result, turns.remove(0));
                    pages.remove(0);
                }
                if self.current.view["id"] == id {
                    result["state"] = self.current.view["status"].clone();
                }
            }
            if detailed {
                result["recent"] = turns.into()
            } else {
                result["issueTurns"] = pages.into()
            }
            results.push(result)
        }
        Ok(results.into())
    }
}

impl Reader {
    async fn scan(&mut self, cleanup: bool) -> Reply {
        let mut snapshot = HashMap::new();
        let catalog = self.list(false, false).await?;
        let expected = if self.shared_only { 1 } else { 2 };
        let mut reason = (list(&catalog["sources"]).len() != expected).then_some("source");
        // Check both services for duplicate owners, and include hidden subagents.
        let mut extra = Vec::new();
        let mut checked_pins = HashSet::new();
        if cleanup {
            let conflicts: HashSet<_> = list(&catalog["threads"])
                .iter()
                .filter(|t| t["owner"] == "conflict")
                .map(|t| text(&t["id"]))
                .collect();
            for (&peer, state) in &self.peers {
                for id in &state.loaded {
                    if !state.threads.contains(id) || conflicts.contains(id.as_str()) {
                        extra.push(json!({"id":id,"owner":source(peer),"status":"unknown"}));
                    }
                }
            }
        }
        for thread in list(&catalog["threads"]).iter().chain(&extra) {
            let id = text(&thread["id"]);
            if thread["owner"] == "conflict" {
                continue;
            }
            let updated = thread["updated"].as_u64().unwrap_or_default();
            snapshot.insert(id.to_owned(), updated);
            let changed = thread["owner"].is_string()
                && self.observed.get(id).map_or_else(
                    || thread["created"].as_u64().is_some_and(|t| t >= self.since),
                    |before| *before < updated,
                );
            let known = self.service.pins.lock().unwrap().contains_key(id);
            let status = text(&thread["status"]);
            let running = matches!(status, "active" | "approval" | "waiting");
            if !(known || running || changed || cleanup && status == "unknown") {
                continue;
            }
            let peer = match text(&thread["owner"]) {
                "shared" => 0,
                "cli" => 1,
                _ => match self.reader(id, false).await {
                    Ok(p) => p,
                    Err(_) => {
                        reason.get_or_insert("read");
                        continue;
                    }
                },
            };
            let page = self
                .call(
                    peer,
                    "thread/turns/list",
                    json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
                )
                .await;
            let last = match page {
                Ok(data) if data["data"].is_array() => list(&data["data"]).first().cloned(),
                _ => match self
                    .call(
                        peer,
                        "thread/read",
                        json!({"threadId":id,"includeTurns":true}),
                    )
                    .await
                {
                    Ok(data) if data["thread"]["turns"].is_array() => {
                        list(&data["thread"]["turns"]).last().cloned()
                    }
                    _ => {
                        reason.get_or_insert("read");
                        continue;
                    }
                },
            };
            let Some(last) = last else {
                if known || running {
                    reason.get_or_insert("missing");
                }
                continue;
            };
            let external = &thread["externalTurnId"];
            if external.is_string() && external != &last["id"] {
                reason.get_or_insert("changed");
                continue;
            }
            if last["status"] == "inProgress"
                || external.is_string() && last["status"] == "interrupted"
            {
                let mut view = thread.clone();
                view["turn"] = last.clone();
                self.observe(&view, status, vec![]).await;
                let mut pins = self.service.pins.lock().unwrap();
                let ids = pins.entry(id.to_owned()).or_default();
                for item in list(&last["items"])
                    .iter()
                    .filter(|i| i["type"] == "userMessage")
                {
                    ids.extend(input_uploads(list(&item["content"])));
                }
                checked_pins.extend(ids.iter().cloned());
            } else if running {
                reason.get_or_insert("changed");
            } else if known
                || changed
                    && last["completedAt"]
                        .as_u64()
                        .is_some_and(|t| t >= self.since)
            {
                self.release_uploads(id);
                let mut view = thread.clone();
                view["turn"] = last.clone();
                self.observe(&view, text(&last["status"]), vec![]).await;
            }
        }
        if reason.is_none() {
            self.observed = snapshot;
        }
        let mut completed = HashSet::new();
        if cleanup && reason.is_some() {
            let homes: HashSet<_> = self
                .peers
                .values()
                .map(|p| PathBuf::from(&p.home))
                .filter(|p| p.is_absolute())
                .collect();
            for home in homes {
                if let Ok(Ok(usage)) =
                    tokio::task::spawn_blocking(move || crate::catalog::upload_usage(&home)).await
                {
                    for (id, finished) in usage {
                        if finished {
                            completed.insert(id);
                        } else {
                            checked_pins.insert(id);
                        }
                    }
                }
            }
        }
        let pins = self.service.pins.lock().unwrap();
        checked_pins.extend(pins.values().flatten().cloned());
        Ok(
            json!({"verified":reason.is_none(),"reason":reason,"pins":checked_pins,"completed":completed}),
        )
    }
    async fn edit(&mut self, m: &Value, device: &str) -> Reply {
        let id = text(&m["threadId"]);
        let options = turn_options(m)?;
        let branch = m["branch"] == true;
        if branch {
            self.open(id, "open", false).await?;
        }
        if self.current.view["id"] != id
            || self.current.view["turn"]["id"] != m["latest"]
            || self.current.view["archived"] == true
        {
            return Err(CHANGED);
        }
        let peer = self.owner(id).await?.unwrap_or(self.current.peer);
        let mut data = self.fetch(peer, id, true).await?;
        if branch == (data["thread"]["historyMode"] == "paginated")
            || status(&data["thread"]["status"]) != "idle"
        {
            return Err(CHANGED);
        }
        let mut rows = list(&data["thread"]["turns"]).to_vec();
        let omitted =
            rows.is_empty() && data["historyCursor"].is_null() && self.current.ids.len() == 1;
        if self.current.view["turn"]["status"] == "interrupted"
            && self.current.original["id"] == format!("{}-input", text(&m["latest"]))
        {
            if omitted {
                rows.push(json!({"id":m["latest"],"status":"interrupted","items":[]}));
            }
            if let Some(tail) = rows.last_mut().filter(|t| t["id"] == m["latest"])
                && let Some(items) = tail["items"].as_array_mut()
            {
                if let Some(user) = items.iter_mut().find(|i| i["type"] == "userMessage") {
                    if item(user, &mut self.current.files, false, 0)
                        .is_some_and(|u| u["text"] == self.current.submitted["text"])
                    {
                        user["content"] = self.current.original["content"].clone();
                    }
                } else {
                    items.insert(0, self.current.original.clone());
                }
            }
        }
        if rows
            .last()
            .is_none_or(|t| t["id"] != m["latest"] || t["status"] == "inProgress")
        {
            return Err(CHANGED);
        }
        while !rows.iter().any(|t| t["id"] == m["turnId"]) && data["historyCursor"].is_string() {
            let page=self.call(peer,"thread/turns/list",json!({"threadId":id,"cursor":data["historyCursor"],"limit":40,"sortDirection":"desc","itemsView":"full"})).await?;
            if page["nextCursor"] == data["historyCursor"] {
                return Err(CHANGED);
            }
            data["historyCursor"] = page["nextCursor"].clone();
            rows = list(&page["data"]).iter().rev().cloned().collect();
        }
        let index = rows
            .iter()
            .position(|t| t["id"] == m["turnId"])
            .ok_or(CHANGED)?;
        let user = list(&rows[index]["items"])
            .iter()
            .find(|i| i["type"] == "userMessage")
            .ok_or(CHANGED)?;
        let visible = item(user, &mut self.current.files, false, 0).ok_or(CHANGED)?;
        if visible["text"] != m["original"] {
            return Err(CHANGED);
        }
        let mut input=self.input(&json!({"text":m["text"],"mentions":visible.get("mentions").cloned().unwrap_or_else(||json!([]))}),&[]).await?;
        for part in list(&user["content"]) {
            if part["type"] == "localImage" {
                if !Path::new(text(&part["path"])).is_file() {
                    return Err("原始图片已失效，请重新添加后发送。");
                };
                input.insert(0, part.clone())
            }
            if part["type"] == "text"
                && let Some(prefix) = text(&part["text"]).strip_suffix(text(&m["original"]))
                && let Some(body) = input.iter_mut().find(|i| i["type"] == "text")
            {
                body["text"] = format!("{prefix}{}", text(&body["text"])).into();
            }
        }
        if branch {
            data = if index > 0 {
                self.call(
                    peer,
                    "thread/fork",
                    json!({"threadId":id,"lastTurnId":rows[index-1]["id"]}),
                )
                .await?
            } else {
                self.call(
                    peer,
                    "thread/start",
                    json!({"cwd":data["thread"]["cwd"],"historyMode":"paginated"}),
                )
                .await?
            };
        } else {
            if !omitted {
                self.call(
                    peer,
                    "thread/revert",
                    json!({"threadId":id,"beforeTurnId":m["turnId"]}),
                )
                .await?;
            }
            rows.truncate(index);
            data["thread"]["turns"] = rows.into();
        }
        let keep_permission =
            !branch && !data["sandbox"].is_object() && !data["sandboxPolicy"].is_object();
        let permission = self.current.view["permission"].clone();
        if !branch {
            for (key, field) in [("model", "model"), ("reasoningEffort", "effort")] {
                if data.get(key).is_none() {
                    data[key] = self.current.view[field].clone();
                }
            }
        }
        let mut view = self.select(peer, data, true, false)?;
        if keep_permission {
            self.current.view["permission"] = permission.clone();
            view["permission"] = permission;
        }
        self.recovery = view.clone();
        if !branch {
            // Replace the reverted tail before turn/start can publish incremental events.
            self.publish(json!({"event":"update","view":view}));
        }
        self.start(input, options, device).await?;
        self.recovery = Value::Null;
        merge(&mut view, state(&self.current));
        let turn = view["turn"].clone();
        view["turns"].as_array_mut().unwrap().push(turn);
        Ok(view)
    }
    async fn on_hook(&mut self, notice: &Value) {
        let view = &self.current.view;
        if self.current.stale
            || view["id"] != notice["thread"]
            || view["following"] == true && view["turn"]["status"] == "inProgress"
            || view["archived"] == true
        {
            return;
        }
        // Polling and the confirmed Stop hint cover delayed history writes.
        let _ = self.refresh_tail(Some(text(&notice["turn"]))).await;
    }
    async fn refresh_preview(&mut self) -> Reply {
        self.refresh_tail(None).await
    }
    async fn refresh_tail(&mut self, hinted_turn: Option<&str>) -> Reply {
        let peer = self.current.peer;
        let id = text(&self.current.view["id"]).to_owned();
        let mut data = match self
            .call(
                peer,
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
            )
            .await
        {
            Ok(page) if page["data"].is_array() => {
                json!({"thread":{"id":id,"turns":page["data"],"updatedAt":self.catalog["threads"].as_array().and_then(|rows| rows.iter().find(|row| row["id"]==id)).map(|row| &row["updated"])}})
            }
            Err(LOST) => return Err(LOST),
            _ => self.fetch(peer, &id, false).await?,
        };
        if self.current.stale || data["thread"]["id"] != id {
            return Err(CHANGED);
        }
        let saved = self.latest(peer, &id, true).await;
        if saved.is_null()
            && self.current.view["externalTurnId"].is_string()
            && list(&data["thread"]["turns"]).last().is_some_and(|row| {
                row["status"] == "interrupted"
                    && row["completedAt"].is_null()
                    && row["durationMs"].is_null()
            })
        {
            return Ok(Value::Null);
        }
        // A short external turn can finish before either the reader or the server sees it.
        let confirmed = hinted_turn.is_some_and(|id| saved["id"] == id)
            && matches!(
                text(&saved["status"]),
                "completed" | "interrupted" | "failed"
            );
        if confirmed
            && !list(&saved["items"]).is_empty()
            && list(&data["thread"]["turns"]).last().is_none_or(|row| {
                row["id"] != saved["id"] && row["startedAt"].as_i64() <= saved["startedAt"].as_i64()
            })
        {
            data["thread"]["turns"] = json!([saved]);
        }
        Self::reconcile_tail(&mut data, saved);
        let Some(last) = list(&data["thread"]["turns"]).last() else {
            return Ok(Value::Null);
        };
        let view = &mut self.current.view;
        if view["turn"]["id"] != last["id"] && self.current.ids.contains(text(&last["id"])) {
            return Ok(Value::Null);
        }
        let active = data["externalTurnId"].is_string();
        if view["following"] == true
            && !active
            && !(confirmed
                && last["id"] != view["turn"]["id"]
                && hinted_turn == last["id"].as_str())
        {
            return Ok(Value::Null);
        }
        let projected = turn(last, &mut self.current.files, &self.current.records);
        if view["turn"] != projected
            || view["externalTurnId"] != data["externalTurnId"]
            || view["following"] == true
        {
            self.current.ids.insert(text(&last["id"]).to_owned());
            view["turn"] = projected;
            view["updated"] = data["thread"]["updatedAt"].clone();
            view["following"] = false.into();
            view["owner"] = Value::Null;
            view["status"] = if active { "active" } else { "history" }.into();
            view["externalTurnId"] = data["externalTurnId"].clone();
            self.update();
        }
        Ok(Value::Null)
    }
    // Confirm the exact terminal turn instead of releasing on a stale idle list entry.
    async fn check_turn(&mut self) -> Reply {
        let peer = self.current.peer;
        let id = self.current.view["id"].clone();
        if self.current.stale || !id.is_string() {
            return Ok(Value::Null);
        }
        if self.current.view["following"] != true {
            return self.refresh_preview().await;
        }
        if self.current.view["turn"]["status"] != "inProgress"
            && self.latest(peer, text(&id), false).await["status"] == "inProgress"
        {
            return self.refresh_preview().await;
        }
        let turn_id = self.current.view["turn"]["id"].clone();
        let page = self
            .call(
                peer,
                "thread/turns/list",
                json!({"threadId":id,"limit":1,"sortDirection":"desc","itemsView":"full"}),
            )
            .await?;
        let Some(last) = list(&page["data"]).first() else {
            return Ok(Value::Null);
        };
        if self.current.stale
            || self.current.view["turn"]["id"] != turn_id
            || last["id"] != turn_id
            || !matches!(
                text(&last["status"]),
                "completed" | "failed" | "interrupted"
            )
        {
            return Ok(Value::Null);
        }
        let info = self
            .call(
                peer,
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
            )
            .await?;
        if self.current.stale
            || self.current.view["turn"]["id"] != turn_id
            || info["thread"]["status"]["type"] != "idle"
            || info["thread"]["id"] != id
        {
            return Ok(Value::Null);
        }
        if self.current.view["turn"]["status"] == "inProgress" {
            self.receive(json!({"peer":peer,"event":{"method":"turn/completed","params":{"threadId":id,"turn":last}}})).await;
        }
        Ok(Value::Null)
    }
    async fn execute(&mut self, request: &Value) -> Reply {
        if request["type"] != "request" {
            return self.scan(request["type"] == "pins").await;
        }
        let m = &request["message"];
        let action = text(&m["action"]);
        let id = text(&m["threadId"]);
        let local = request["local"] == true;
        if action == "list" {
            let mut catalog = self.list(m["includeArchived"] == true, local).await?;
            let view = &self.current.view;
            if view["archived"] != true
                && !self.current.stale
                && let Some(row) = catalog["threads"]
                    .as_array_mut()
                    .and_then(|rows| rows.iter_mut().find(|row| row["id"] == view["id"]))
                && row["owner"] != "conflict"
                && (view["following"] != true
                    && (row["updated"] != view["updated"]
                        || row["externalTurnId"] != view["externalTurnId"]
                        || view["turn"]["status"] == "interrupted")
                    || view["following"] == true
                        && view["turn"]["status"] != "inProgress"
                        && (row["externalTurnId"].is_string()
                            || view["turn"]["status"] == "interrupted"
                                && row["updated"] != view["updated"]))
                && self.refresh_preview().await.is_ok()
            {
                row["status"] = self.current.view["status"].clone();
                row["externalTurnId"] = self.current.view["externalTurnId"].clone();
            }
            return Ok(catalog);
        }
        if action == "hookSettings" && local {
            let op = text(&m["operation"]);
            let mut result = crate::hooks::settings(op).await?;
            if op != "status" {
                *self.service.hooks.lock().unwrap() = Default::default();
            }
            if result["installed"] == true && result["repair"] == false {
                result["last"] = self.service.hooks.lock().unwrap().last.into();
                if let Some(peer) = self.peers.keys().min().copied()
                    && let Ok(data) = self.call(peer, "hooks/list", json!({"cwds":[]})).await
                {
                    result["trust"] = crate::hooks::trust(&data).into();
                }
            }
            return Ok(result);
        }
        if self.peers.is_empty() {
            self.list(false, local).await?;
        }
        match action {
            "open" | "resume" | "previewArchive" => {
                return self
                    .open(
                        id,
                        action,
                        request["attach"] == true
                            && (m["refreshResources"] != true
                                || self.current.view["turn"]["status"] == "inProgress"),
                    )
                    .await;
            }
            "history" => return self.history(id, &m["cursor"]).await,
            "board" => return self.board(m).await,
            "agents" => return self.agents(m).await,
            "openProject" | "createProject" if local => return self.project(m).await,
            "models" | "commands" | "complete" | "skillNames" | "askSettings"
            | "saveAskSettings" => return self.options(m).await,
            "create" => {
                let peer = self.id * 2 + u64::from(m["source"] == "cli");
                let cwd = text(&m["cwd"]);
                if Path::new(cwd) == standalone() {
                    std::fs::create_dir_all(cwd).map_err(|_| FAILED)?
                } else if !list(&self.catalog["projects"]).contains(&m["cwd"]) {
                    return Err(CHANGED);
                }
                let mut params = pick(m, &["cwd", "model"]);
                params["historyMode"] = "paginated".into();
                let data = self.call(peer, "thread/start", params).await?;
                return self.select(peer, data, true, false);
            }
            "archive" | "delete" | "unarchive" | "rename" => {
                let reader = self.reader(id, action == "unarchive").await?;
                let peer = self.owner(id).await?.unwrap_or(reader);
                if action == "rename" {
                    let title = text(&m["text"]).trim();
                    if title.is_empty() || title.encode_utf16().count() > 120 {
                        return Err("请输入 1 至 120 个字符的名称。");
                    }
                    self.call(peer, "thread/name/set", json!({"threadId":id,"name":title}))
                        .await?;
                    if self.current.view["id"] == id {
                        self.current.view["title"] = title.into();
                        self.current.view["automaticTitle"] = false.into();
                        self.update();
                    }
                } else {
                    if action != "unarchive" {
                        let data = self
                            .call(
                                peer,
                                "thread/read",
                                json!({"threadId":id,"includeTurns":false}),
                            )
                            .await?;
                        if data["thread"]["status"]["type"] == "active" {
                            return Err("请在任务结束后归档此会话。");
                        }
                    }
                    self.call(peer, &format!("thread/{action}"), json!({"threadId":id}))
                        .await?;
                    if action == "delete" {
                        crate::decisions::persist(
                            &self.service.directory,
                            &json!({"key":self.decision_key(peer,id),"remove":true}),
                        )
                        .map_err(|_| FAILED)?;
                    }
                }
                return Ok(Value::Null);
            }
            "fork" | "forkThread" => {
                let reader = self.reader(id, false).await?;
                let peer = self.owner(id).await?.unwrap_or(reader);
                let mut p = json!({"threadId":id});
                if action == "fork" {
                    p["lastTurnId"] = m["turnId"].clone();
                }
                let data = self.call(peer, "thread/fork", p).await?;
                let records: Vec<_> = self
                    .records(peer, id)?
                    .into_iter()
                    .filter(|r| {
                        list(&data["thread"]["turns"])
                            .iter()
                            .any(|t| t["id"] == r["turnId"])
                    })
                    .collect();
                if !records.is_empty() {
                    self.save(peer, text(&data["thread"]["id"]), &records)?;
                }
                return self.select(peer, data, true, false);
            }
            "edit" => return self.edit(m, text(&request["device"])).await,
            _ => {}
        }
        if self.current.view["id"] != id
            || self.current.view["following"] != true
            || self.owner(id).await? != Some(self.current.peer)
        {
            return Err(CHANGED);
        }
        let peer = self.current.peer;
        if self.current.stale {
            return Err(CHANGED);
        }
        if action == "send" && !m["turnId"].is_string() {
            let fresh = self
                .call(
                    peer,
                    "thread/read",
                    json!({"threadId":id,"includeTurns":false}),
                )
                .await?;
            if fresh["thread"]["status"]["type"] != "idle"
                || self.current.stale
                || self.latest(peer, id, false).await["status"] == "inProgress"
            {
                self.current.stale = true;
                self.publish(json!({"event":"disconnected","threadId":id}));
                return Err(crate::control::BLOCKED);
            }
        }
        let active_action = matches!(action, "stop" | "answer" | "approve")
            || action == "send" && m["turnId"].is_string();
        if active_action
            && (self.current.view["turn"]["id"] != m["turnId"]
                || self.current.view["turn"]["status"] != "inProgress")
        {
            return Err(CHANGED);
        }
        match action {
            "send" => {
                let files = list(&request["files"]);
                let result = self.send(m, files, text(&request["device"])).await;
                if (result.is_ok() || result.as_ref().err() == Some(&LOST))
                    && self.current.view["turn"]["status"] == "inProgress"
                {
                    self.service
                        .pins
                        .lock()
                        .unwrap()
                        .entry(id.into())
                        .or_default()
                        .extend(files.iter().map(|f| text(&f["id"]).to_owned()));
                }
                result
            }
            "stop" => {
                self.call(peer, "turn/interrupt", pick(m, &["threadId", "turnId"]))
                    .await?;
                Ok(Value::Null)
            }
            "approve" => {
                let approval = list(&self.current.view["approvals"])
                    .iter()
                    .find(|a| a["id"] == m["requestId"] && a["turnId"] == m["turnId"])
                    .ok_or(CHANGED)?;
                let decision = text(&m["decision"]);
                let choices = approval["availableDecisions"].as_array();
                let cancel = decision == "cancel"
                    && choices.is_some()
                    && approval["method"] == "item/commandExecution/requestApproval";
                if !(cancel || matches!(decision, "accept" | "decline"))
                    || choices.is_some_and(|values| !values.contains(&m["decision"]))
                {
                    return Err(CHANGED);
                }
                let result = if approval["method"] == "item/permissions/requestApproval" {
                    let permissions = if decision == "accept" {
                        approval["permissions"].clone()
                    } else {
                        json!({})
                    };
                    json!({"permissions":permissions,"scope":"turn"})
                } else {
                    json!({"decision":decision})
                };
                self.respond(peer, &m["requestId"], result).await?;
                let view = &mut self.current.view;
                if let Some(queue) = view["approvals"].as_array_mut() {
                    queue.retain(|a| a["id"] != m["requestId"]);
                }
                if list(&view["approvals"]).is_empty() && view["status"] == "approval" {
                    view["status"] = "active".into();
                }
                self.update();
                Ok(Value::Null)
            }
            "answer" => {
                let request = list(&self.current.view["questions"])
                    .iter()
                    .find(|q| q["id"] == m["requestId"])
                    .ok_or(CHANGED)?
                    .clone();
                if m["skip"] == true {
                    return self.answer(&request, json!({}), true).await;
                }
                let mut answers = json!({});
                for field in list(&request["fields"]) {
                    let key = text(&field["id"]);
                    let value = text(&m["answers"][key]).trim();
                    if value.is_empty()
                        || value.encode_utf16().count() > 16000
                        || (!list(&field["options"]).is_empty()
                            && field["isOther"] != true
                            && !list(&field["options"]).iter().any(|o| o["label"] == value))
                    {
                        return Err(CHANGED);
                    }
                    answers[key] = json!({"answers":[value]});
                }
                self.answer(&request, answers, false).await
            }
            "compact" | "shell" if self.current.view["status"] == "idle" => {
                if action == "compact" {
                    self.call(peer, "thread/compact/start", json!({"threadId":id}))
                        .await
                } else {
                    let command = text(&m["text"]);
                    if !local || command.trim().is_empty() || command.encode_utf16().count() > 8000
                    {
                        return Err(CHANGED);
                    }
                    self.call(
                        peer,
                        "thread/shellCommand",
                        json!({"threadId":id,"command":command}),
                    )
                    .await
                }
            }
            "pauseGoal" => {
                let data = self
                    .call(
                        peer,
                        "thread/goal/set",
                        json!({"threadId":id,"origin":"user","status":"paused"}),
                    )
                    .await?;
                self.current.view["goal"] = data["goal"].clone();
                self.update();
                Ok(data["goal"].clone())
            }
            "exitPlan" => {
                self.call(peer,"thread/settings/update",json!({"threadId":id,"collaborationMode":{"mode":"default","settings":{"model":self.current.view["model"],"reasoning_effort":self.current.view["effort"],"developer_instructions":null}}})).await?;
                self.current.view["mode"] = "default".into();
                self.update();
                Ok(Value::Null)
            }
            _ => Err(CHANGED),
        }
    }
}

impl Reader {
    async fn agents(&mut self, m: &Value) -> Reply {
        let thread = &m["threadId"];
        if self.current.view["id"] != *thread {
            return Err(CHANGED);
        }
        let peer = self.current.peer;
        let mut query = params(false);
        query["parentThreadId"] = thread.clone();
        query["sourceKinds"] = json!(["subAgent", "subAgentThreadSpawn"]);
        let rows = self.pages(peer, "thread/list", query).await?;
        let mut agents = vec![];
        for row in rows {
            let spawn = &row["source"]["subagent"]["thread_spawn"];
            if row
                .get("parentThreadId")
                .filter(|p| !p.is_null())
                .unwrap_or(&spawn["parent_thread_id"])
                != thread
            {
                continue;
            }
            let name = [
                &row["agentNickname"],
                &spawn["agent_nickname"],
                &row["agentRole"],
                &row["id"],
            ]
            .into_iter()
            .find_map(Value::as_str);
            let status = if row["status"]["type"] == "systemError" {
                "failed"
            } else {
                status(&row["status"])
            };
            agents.push(json!({"id":row["id"],"name":name,"role":row["agentRole"],"status":status,"preview":summary(&row)["title"]}));
        }
        let Some(id) = m["agentId"].as_str() else {
            return Ok(agents.into());
        };
        if !agents.iter().any(|agent| agent["id"] == id) {
            return Err(CHANGED);
        }
        let result = self
            .call(
                peer,
                "thread/read",
                json!({"threadId":id,"includeTurns":true}),
            )
            .await?;
        let child = &result["thread"];
        if child["parentThreadId"].is_string() && child["parentThreadId"] != *thread {
            return Err(CHANGED);
        }
        let mut turns = vec![];
        for raw in list(&child["turns"]) {
            let mut entry = turn(raw, &mut self.current.files, &[]);
            if m["transcriptOnly"] == true
                && let Some(items) = entry["items"].as_array_mut()
            {
                for item in items {
                    if item["kind"] == "command" {
                        item.as_object_mut().unwrap().remove("output");
                    }
                }
            }
            turns.push(entry);
        }
        self.resources();
        Ok(turns.into())
    }
    async fn project(&mut self, m: &Value) -> Reply {
        let path = Path::new(m["path"].as_str().ok_or(CHANGED)?);
        if !crate::platform::paths::local_project(path) {
            return Err("请填写本机文件夹的完整路径。");
        }
        if m["action"] == "openProject" {
            if !list(&self.catalog["projects"]).contains(&m["path"]) || !path.is_dir() {
                return Err(CHANGED);
            }
            crate::platform::process::open_folder(path)
                .map_err(|_| "无法打开项目文件夹，请检查目录是否存在。")?;
            return Ok(json!({}));
        }
        let peer = self.peers.keys().copied().min().ok_or(CHANGED)?;
        let create = m["createFolder"] == true;
        if create {
            std::fs::create_dir(path).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "文件夹已存在，请选择「添加已有文件夹」。"
                } else {
                    "无法打开或创建文件夹，请检查路径和目录权限。"
                }
            })?;
        }
        let result=async{
            let root=path.canonicalize().map_err(|_|FAILED)?;
            if !root.is_dir(){return Err(CHANGED)}
            let name=root.file_name().and_then(|s|s.to_str()).ok_or(CHANGED)?;
            let path=crate::platform::paths::display_path(&root.to_string_lossy()).to_owned();
            let projects=self.pages(peer,"project/list",json!({"limit":100})).await?;
            if let Some(existing) = projects.iter().find(|project| {
                list(&project["roots"]).iter().any(|root| crate::platform::paths::same_path(text(&root["path"]), &path))
            }) {
                return Ok(json!({"path":path,"name":existing["name"],"existing":true}));
            }
            let result=self.call(peer,"project/create",json!({"name":name,"roots":[{"path":path}],"idempotencyKey":uuid::Uuid::new_v4().to_string()})).await?;
            Ok(json!({"path":path,"name":result["project"]["name"]}))
        }.await;
        if create && result.is_err() && result.as_ref().err() != Some(&LOST) {
            let _ = std::fs::remove_dir(path);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writer_conflicts_are_distinct_from_retryable_parameter_errors() {
        let error = json!({"error":{"code":-32600,"message":"thread private-id already has an active writer"}});
        assert_eq!(Reader::rpc_result(error), Err(WRITER_BUSY));
        assert_eq!(
            Reader::rpc_result(json!({"error":{"code":-32600,"message":"invalid page"}})),
            Err(FAILED)
        );
    }

    #[tokio::test]
    async fn no_ask_preserves_the_outer_reply_and_serializes_question_records() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::new(
            dir.clone(),
            vec![],
            Registry::start(None, true).unwrap().0,
            Clients::default(),
            Default::default(),
            CancellationToken::new(),
        );
        let (tx, mut commands) = mpsc::channel(8);
        let (events, inbox) = mpsc::channel(8);
        let mut reader = Reader::new(service, 1, true, tx, inbox);
        reader.current.peer = 2;
        reader.current.no_ask = true;
        reader.current.view = json!({
            "id":"thread", "following":true,
            "turn":{"id":"turn", "status":"inProgress", "items":[]}
        });
        // A repeated request and a separate question arrive before the first write completes.
        for id in [501, 501, 502] {
            events
                .try_send(json!({"peer":2,"event":{
                    "method":"item/tool/requestUserInput", "id":id,
                    "params":{"threadId":"thread","turnId":"turn","questions":[]}
                }}))
                .unwrap();
        }
        for (ticket, result) in [(1, json!("outer")), (2, Value::Null), (3, Value::Null)] {
            events
                .try_send(json!({"peer":2,"ticket":ticket,"result":result}))
                .unwrap();
        }
        drop(events);
        let reply = reader
            .rpc(2, json!({"op":"call","method":"thread/read"}))
            .await;
        let records = reader.records(2, "thread").unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(reply, Ok(json!("outer")));
        assert_eq!(commands.try_recv().unwrap()["method"], "thread/read");
        for id in [501, 502] {
            assert_eq!(commands.try_recv().unwrap()["packet"]["id"], id);
        }
        assert!(commands.is_empty());
        assert_eq!(records.len(), 2);
        assert_eq!(records[0]["requestId"], 501);
        assert_eq!(records[1]["requestId"], 502);
        assert!(records.iter().all(|row| row["status"] == "skipped"));
    }
}
