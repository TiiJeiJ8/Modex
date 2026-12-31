//! Codex connections are scoped to a session reader. No request survives its peer.
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap, env, io, net::Ipv4Addr, path::PathBuf, process::Stdio, sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::{Mutex, mpsc},
    time::{Instant, timeout},
};
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use tokio_util::sync::CancellationToken;

const LOCAL: Ipv4Addr = Ipv4Addr::LOCALHOST;
const LIMIT: usize = 128;
const START: Duration = Duration::from_secs(15);
trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}
type Wire = WebSocketStream<Box<dyn Duplex>>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Operation {
    Open {
        source: Source,
    },
    Call {
        ticket: u64,
        method: String,
        params: Option<Value>,
    },
    Send {
        ticket: Option<u64>,
        packet: Value,
    },
    Cancel {
        ticket: u64,
    },
    Close,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Source {
    Shared,
    Cli,
}
#[derive(Deserialize)]
struct CommandFrame {
    peer: u64,
    #[serde(flatten)]
    operation: Operation,
}
struct Pending {
    ticket: u64,
    method: String,
    deadline: Instant,
}
struct Handle {
    tx: mpsc::Sender<Operation>,
    stop: CancellationToken,
}
impl Drop for Handle {
    fn drop(&mut self) {
        self.stop.cancel()
    }
}

fn desktop_folder() -> io::Result<PathBuf> {
    use std::os::windows::process::CommandExt;
    let shell = PathBuf::from(env::var_os("SystemRoot").ok_or(io::ErrorKind::NotFound)?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let output = std::process::Command::new(shell)
        .creation_flags(crate::HIDDEN)
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"])
        .output()?;
    let folder = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    if output.status.success() && folder.is_absolute() {
        return Ok(folder.join("app"));
    }
    Err(io::ErrorKind::NotFound.into())
}

pub async fn open_desktop(port: u16) -> io::Result<()> {
    let mut wire = timeout(START, connect(port)).await??;
    timeout(START, initialize(&mut wire)).await??;
    let exe = tokio::task::spawn_blocking(desktop_folder)
        .await??
        .join("ChatGPT.exe");
    let profile = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or(io::ErrorKind::NotFound)?)
        .join("Modex/Desktop");
    Command::new(exe)
        .arg(format!("--user-data-dir={}", profile.display()))
        .env("CODEX_ELECTRON_USER_DATA_PATH", profile)
        .env("CODEX_APP_SERVER_WS_URL", format!("ws://{LOCAL}:{port}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

fn codex() -> io::Result<Command> {
    let mut paths: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    if let Some(base) = env::var_os("LOCALAPPDATA") {
        paths.push(PathBuf::from(base).join("Microsoft/WinGet/Links"));
    }
    if let Some(base) = env::var_os("APPDATA") {
        paths.push(PathBuf::from(base).join("npm"));
    }
    for folder in paths {
        let binary = folder.join("codex.exe");
        if binary.is_file() {
            return Ok(Command::new(binary));
        }
        if folder.join("codex.cmd").is_file() {
            let arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else {
                "x64"
            };
            let triple = if arch == "arm64" { "aarch64" } else { "x86_64" };
            let base = folder.join("node_modules/@openai/codex");
            let package = format!("@openai/codex-win32-{arch}");
            for root in [
                base.join("node_modules").join(&package),
                folder.join("node_modules").join(&package),
                base,
            ] {
                let exe = root.join(format!("vendor/{triple}-pc-windows-msvc/codex/codex.exe"));
                if exe.is_file() {
                    return Ok(Command::new(exe));
                }
            }
        }
    }
    let path = desktop_folder()?.join("resources/codex.exe");
    if path.is_absolute() && path.is_file() {
        return Ok(Command::new(path));
    }
    Err(io::ErrorKind::NotFound.into())
}
async fn launch(args: &[&str], pipe: bool) -> io::Result<Child> {
    let mut cmd = tokio::task::spawn_blocking(codex).await??;
    let stream = || if pipe { Stdio::piped() } else { Stdio::null() };
    cmd.creation_flags(crate::HIDDEN)
        .arg("app-server")
        .args(args)
        .kill_on_drop(true)
        .stdin(stream())
        .stdout(stream())
        .stderr(Stdio::null())
        .spawn()
}
async fn handshake(stream: impl Duplex + 'static, uri: String) -> io::Result<Wire> {
    let stream: Box<dyn Duplex> = Box::new(stream);
    // Codex can put an entire page of tool output in a single frame.
    let config = WebSocketConfig::default();
    let limit = config.max_message_size;
    client_async_with_config(uri, stream, Some(config.max_frame_size(limit)))
        .await
        .map(|p| p.0)
        .map_err(io::Error::other)
}
async fn connect(port: u16) -> io::Result<Wire> {
    handshake(
        TcpStream::connect((LOCAL, port)).await?,
        format!("ws://{LOCAL}:{port}/"),
    )
    .await
}
async fn write(wire: &mut Wire, value: Value) -> io::Result<()> {
    wire.send(Message::Text(value.to_string().into()))
        .await
        .map_err(io::Error::other)
}
async fn read(wire: &mut Wire) -> io::Result<Value> {
    while let Some(message) = wire.next().await {
        match message.map_err(io::Error::other)? {
            Message::Text(text) => return serde_json::from_str(&text).map_err(io::Error::other),
            Message::Binary(bytes) => {
                return serde_json::from_slice(&bytes).map_err(io::Error::other);
            }
            Message::Close(_) => break,
            _ => continue,
        }
    }
    Err(io::ErrorKind::UnexpectedEof.into())
}
#[derive(Deserialize, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(default)]
    codex_home: Option<String>,
    #[serde(default)]
    user_agent: Option<String>,
    #[serde(default)]
    model_provider: Option<String>,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    experimental_api: bool,
    #[serde(default)]
    loaded: std::collections::BTreeSet<String>,
    #[serde(default)]
    unsupported: std::collections::BTreeSet<String>,
}
impl Snapshot {
    fn observe(&mut self, method: &str, packet: &Value) {
        let result = &packet["result"];
        if packet["error"]["code"] == -32601 {
            self.unsupported.insert(method.into());
        }
        if let Some(provider) = result["modelProvider"]
            .as_str()
            .or_else(|| result["config"]["model_provider"].as_str())
        {
            self.model_provider = Some(provider.into());
        }
        if let Some(cwd) = result["thread"]["cwd"].as_str() {
            self.workspace = Some(cwd.into());
        }
        if method == "thread/loaded/list"
            && let Some(ids) = result["data"].as_array()
        {
            self.loaded
                .extend(ids.iter().filter_map(Value::as_str).map(str::to_owned));
        }
    }
}
async fn initialize(wire: &mut Wire) -> io::Result<Value> {
    write(wire,json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"modex","version":env!("MODEX_VERSION")},"capabilities":{"experimentalApi":true}}})).await?;
    loop {
        let mut reply = read(wire).await?;
        if reply["id"] != 1 || reply.get("method").is_some() {
            continue;
        }
        if !reply["result"].is_object() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        write(wire, json!({"method":"initialized"})).await?;
        return Ok(reply["result"].take());
    }
}
pub async fn select_port(port: u16, auto: bool) -> io::Result<u16> {
    if !auto || TcpListener::bind((LOCAL, port)).await.is_ok() {
        return Ok(port);
    }
    let probe = async {
        let mut wire = connect(port).await?;
        initialize(&mut wire).await
    };
    if matches!(timeout(Duration::from_secs(3), probe).await, Ok(Ok(_))) {
        return Ok(port);
    }
    Ok(TcpListener::bind((LOCAL, 0)).await?.local_addr()?.port())
}
struct Shared {
    port: u16,
    owned: Mutex<Option<Child>>,
}
impl Shared {
    async fn open(&self) -> io::Result<Wire> {
        let mut owned = self.owned.lock().await;
        if let Ok(wire) = connect(self.port).await {
            return Ok(wire);
        }
        if let Some(child) = owned.as_mut()
            && child.try_wait()?.is_some()
        {
            *owned = None
        }
        if owned.is_none() {
            // Never start a second writer on an occupied explicit port.
            drop(TcpListener::bind((LOCAL, self.port)).await?);
            *owned =
                Some(launch(&["--listen", &format!("ws://{LOCAL}:{}", self.port)], false).await?);
        }
        loop {
            if owned.as_mut().unwrap().try_wait()?.is_some() {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            if let Ok(wire) = connect(self.port).await {
                return Ok(wire);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
pub struct PeerManager {
    handles: HashMap<u64, Handle>,
    shared: Arc<Shared>,
    shared_only: bool,
    tx: mpsc::Sender<Value>,
    pub events: mpsc::Receiver<Value>,
    tasks: tokio::task::JoinSet<()>,
}
impl PeerManager {
    pub fn new(port: u16, shared_only: bool) -> Self {
        let (tx, events) = mpsc::channel(256);
        Self {
            handles: HashMap::new(),
            shared: Arc::new(Shared {
                port,
                owned: Mutex::new(None),
            }),
            shared_only,
            tx,
            events,
            tasks: Default::default(),
        }
    }
    pub fn dispatch(&mut self, frame: Value) -> Result<(), ()> {
        let CommandFrame { peer, operation } = serde_json::from_value(frame).map_err(|_| ())?;
        while self.tasks.try_join_next().is_some() {}
        self.handles.retain(|_, handle| !handle.tx.is_closed());
        match operation {
            Operation::Open { source } => {
                if self.handles.contains_key(&peer) || (source == Source::Cli && self.shared_only) {
                    return Err(());
                }
                let (tx, rx) = mpsc::channel(LIMIT);
                let stop = CancellationToken::new();
                self.handles.insert(
                    peer,
                    Handle {
                        tx,
                        stop: stop.clone(),
                    },
                );
                let shared = self.shared.clone();
                let events = self.tx.clone();
                self.tasks.spawn(async move {
                    tokio::select! {
                        _=stop.cancelled()=>{},
                        _=run(peer,source,shared,rx,&events)=>{},
                    }
                    let _ = events.send(json!({"peer":peer,"closed":true})).await;
                });
            }
            Operation::Close => {
                self.handles.remove(&peer);
            }
            op => {
                if let Some(handle) = self.handles.get(&peer)
                    && handle.tx.try_send(op).is_err()
                {
                    handle.stop.cancel();
                }
            }
        }
        Ok(())
    }
    pub async fn shutdown(&mut self) {
        self.handles.clear();
        self.events.close();
        while self.tasks.join_next().await.is_some() {}
        if let Some(mut child) = self.shared.owned.lock().await.take() {
            let _ = child.kill().await;
        }
    }
}
async fn run(
    peer: u64,
    source: Source,
    shared: Arc<Shared>,
    mut rx: mpsc::Receiver<Operation>,
    events: &mpsc::Sender<Value>,
) -> io::Result<()> {
    let mut proxy = None;
    let start = async {
        let mut wire = match source {
            Source::Shared => shared.open().await?,
            Source::Cli => {
                let mut child = launch(&["proxy"], true).await?;
                let stream =
                    tokio::io::join(child.stdout.take().unwrap(), child.stdin.take().unwrap());
                proxy = Some(child);
                handshake(stream, "ws://127.0.0.1/".to_owned()).await?
            }
        };
        let info = initialize(&mut wire).await?;
        Ok::<_, io::Error>((wire, info))
    };
    let (mut wire, info) = timeout(START, start).await??;
    let emit = |mut packet: Value| {
        packet["peer"] = peer.into();
        events
            .try_send(packet)
            .map_err(|_| io::ErrorKind::BrokenPipe)
    };
    let mut snapshot: Snapshot = serde_json::from_value(info).map_err(io::Error::other)?;
    snapshot.experimental_api = true;
    emit(json!({"ready":snapshot}))?;
    let mut pending = HashMap::<u64, Pending>::new();
    // Server request IDs are scoped to this exact connection, independent of client tickets.
    let mut requests = HashMap::<Value, (Value, Value)>::new();
    let mut sequence = 1u64;
    loop {
        let deadline = pending.values().map(|p| p.deadline).min();
        tokio::select! {
            _=tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)),if deadline.is_some()=>{
                let now=Instant::now();
                for request in pending.extract_if(|_,p|p.deadline<=now).map(|(_,p)|p){
                    emit(json!({"ticket":request.ticket,"uncertain":true}))?;
                }
            }
            op=rx.recv()=>{
                let packet=match op {
                    Some(Operation::Call{ticket,method,params})=>{
                        if pending.len()>=LIMIT {emit(json!({"ticket":ticket,"busy":true}))?;continue}
                        if method=="thread/loaded/list" && params.as_ref().is_none_or(|p|p["cursor"].is_null()){snapshot.loaded.clear();}
                        sequence+=1;
                        let seconds=match method.as_str(){"thread/loaded/list"|"config/read"=>10,_=>30};
                        pending.insert(sequence,Pending{ticket,method:method.clone(),deadline:Instant::now()+Duration::from_secs(seconds)});
                        let mut packet=json!({"id":sequence,"method":method});
                        if let Some(params)=params {packet["params"]=params;}
                        packet
                    }
                    Some(Operation::Cancel{ticket})=>{pending.retain(|_,p|p.ticket!=ticket);continue}
                    Some(Operation::Send{packet,ticket})=>{
                        if requests.remove(&packet["id"]).is_none(){
                            if let Some(ticket)=ticket {emit(json!({"ticket":ticket,"expired":true}))?;}
                            continue
                        }
                        timeout(Duration::from_secs(5),write(&mut wire,packet)).await??;
                        if let Some(ticket)=ticket {emit(json!({"ticket":ticket,"result":null}))?;}
                        continue
                    },
                    _=>return Ok(()),
                };
                timeout(Duration::from_secs(5),write(&mut wire,packet)).await??;
            }
            packet=read(&mut wire)=>{
                let mut packet=packet?;
                if let Some(method)=packet["method"].as_str(){
                    let params=&packet["params"];
                    if method=="serverRequest/resolved" {
                        requests.remove(&params["requestId"]);
                    } else if method=="turn/completed" {
                        requests.retain(|_,(thread,turn)|thread!=&params["threadId"] || turn!=&params["turn"]["id"]);
                    } else if method=="thread/closed" {
                        requests.retain(|_,(thread,_)|thread!=&params["threadId"]);
                    } else if !packet["id"].is_null() {
                        if requests.len()>=LIMIT {return Err(io::ErrorKind::InvalidData.into())}
                        requests.insert(packet["id"].clone(),(params["threadId"].clone(),params["turnId"].clone()));
                    }
                    emit(json!({"event":packet}))?;
                    continue
                }
                if let Some(id)=packet["id"].as_u64() && let Some(request)=pending.remove(&id){
                    snapshot.observe(&request.method,&packet);
                    if matches!(request.method.as_str(),"thread/loaded/list"|"thread/start"|"thread/resume"|"config/read") || packet["error"]["code"]==-32601 {
                        packet["snapshot"]=json!(snapshot);
                    }
                    packet.as_object_mut().unwrap().remove("id");
                    packet["ticket"]=request.ticket.into();
                    emit(packet)?;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::accept_async;
    async fn server(listener: &TcpListener) -> Wire {
        let stream: Box<dyn Duplex> = Box::new(listener.accept().await.unwrap().0);
        let mut socket = accept_async(stream).await.unwrap();
        let init = read(&mut socket).await.unwrap();
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["capabilities"]["experimentalApi"], true);
        write(
            &mut socket,
            json!({"id":init["id"],"result":{"codexHome":"fixture","userAgent":"test"}}),
        )
        .await
        .unwrap();
        assert_eq!(read(&mut socket).await.unwrap()["method"], "initialized");
        socket
    }
    async fn next(manager: &mut PeerManager) -> Value {
        timeout(Duration::from_secs(4), manager.events.recv())
            .await
            .unwrap()
            .unwrap()
    }
    fn call(manager: &mut PeerManager, ticket: u64, method: &str) {
        manager
            .dispatch(json!({"peer":1,"op":"call","ticket":ticket,"method":method,"params":{}}))
            .unwrap();
    }
    #[tokio::test]
    async fn routes_out_of_order_and_bidirectional_packets_and_fails_pending_on_close() {
        let listener = TcpListener::bind((LOCAL, 0)).await.unwrap();
        let mut manager = PeerManager::new(listener.local_addr().unwrap().port(), true);
        manager
            .dispatch(json!({"peer":1,"op":"open","source":"shared"}))
            .unwrap();
        let mut wire = server(&listener).await;
        assert_eq!(next(&mut manager).await["ready"]["codexHome"], "fixture");
        for i in 1..=32 {
            call(&mut manager, i, "thread/read");
        }
        let mut ids = Vec::new();
        for _ in 1..=32 {
            ids.push(read(&mut wire).await.unwrap()["id"].clone());
        }
        write(&mut wire, json!({"method":"turn/started"}))
            .await
            .unwrap();
        write(&mut wire, json!({"id":2,"method":"item/requestApproval"}))
            .await
            .unwrap();
        assert_eq!(next(&mut manager).await["event"]["method"], "turn/started");
        assert_eq!(next(&mut manager).await["event"]["id"], 2);
        manager
            .dispatch(json!({"peer":1,"op":"send","packet":{"id":2,"result":true}}))
            .unwrap();
        assert_eq!(read(&mut wire).await.unwrap()["result"], true);
        for (index, id) in ids.iter().enumerate().rev() {
            write(&mut wire, json!({"id":id,"result":index}))
                .await
                .unwrap();
            let response = next(&mut manager).await;
            assert_eq!(response["ticket"], index + 1);
            assert_eq!(response["result"], index);
        }
        for line in include_str!("../../tests/fixtures/rpc-v1.jsonl").lines() {
            let fixture: Value = serde_json::from_str(line).unwrap();
            call(&mut manager, 42, "experimentalFeature/list");
            let id = read(&mut wire).await.unwrap()["id"].clone();
            write(&mut wire, json!({"id":id,"error":fixture["error"]}))
                .await
                .unwrap();
            let reply = next(&mut manager).await;
            assert_eq!(reply["error"], fixture["error"]);
            if fixture["flag"] == "unsupported" {
                assert_eq!(
                    reply["snapshot"]["unsupported"][0],
                    "experimentalFeature/list"
                );
            }
        }
        call(&mut manager, 44, "turn/start");
        call(&mut manager, 45, "thread/read");
        for _ in 0..2 {
            read(&mut wire).await.unwrap();
        }
        drop(wire);
        assert_eq!(next(&mut manager).await["closed"], true);
        manager
            .dispatch(json!({"peer":2,"op":"open","source":"shared"}))
            .unwrap();
        let mut fresh = server(&listener).await;
        assert_eq!(next(&mut manager).await["peer"], 2);
        assert!(
            timeout(Duration::from_millis(150), read(&mut fresh))
                .await
                .is_err()
        );
        manager.shutdown().await;
    }
    #[tokio::test]
    async fn strict_port_and_automatic_fallback() {
        let listener = TcpListener::bind((LOCAL, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(select_port(port, false).await.unwrap(), port);
        let unrelated = async {
            let (socket, _) = listener.accept().await.unwrap();
            drop(socket)
        };
        let (fallback, _) = tokio::join!(select_port(port, true), unrelated);
        assert_ne!(fallback.unwrap(), port);
        let (chosen, _) = tokio::join!(select_port(port, true), server(&listener));
        assert_eq!(chosen.unwrap(), port);
    }

    #[tokio::test]
    async fn timeout_and_cancel_leave_other_calls_alive() {
        let listener = TcpListener::bind((LOCAL, 0)).await.unwrap();
        let mut manager = PeerManager::new(listener.local_addr().unwrap().port(), true);
        manager
            .dispatch(json!({"peer":1,"op":"open","source":"shared"}))
            .unwrap();
        let mut wire = server(&listener).await;
        next(&mut manager).await;
        call(&mut manager, 11, "config/read");
        call(&mut manager, 12, "thread/read");
        call(&mut manager, 13, "turn/start");
        manager
            .dispatch(json!({"peer":1,"op":"cancel","ticket":12}))
            .unwrap();
        let mut ids = Vec::new();
        for _ in 0..3 {
            ids.push(read(&mut wire).await.unwrap()["id"].clone());
        }
        let expired = timeout(Duration::from_secs(13), manager.events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(expired["ticket"], 11);
        assert_eq!(expired["uncertain"], true);
        for id in ids {
            write(&mut wire, json!({"id":id,"result":true}))
                .await
                .unwrap();
        }
        assert_eq!(next(&mut manager).await["ticket"], 13);
        manager.shutdown().await;
    }
}
