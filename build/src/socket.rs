use crate::{
    assets::Body,
    devices::{self, Scope},
    host::{App, Connection},
    network::{self, Network},
};
use bytes::Bytes;
use futures_util::{SinkExt, Stream, StreamExt, stream};
use hyper::{Request, Response, StatusCode, body::Incoming, upgrade::Upgraded};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{fs, io, net::Ipv4Addr, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use tokio::time::{Instant, interval_at, timeout};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message,
        handshake::server::create_response_with_body,
        protocol::{
            CloseFrame, Role, WebSocketConfig,
            frame::{
                Frame,
                coding::{CloseCode, Data, OpCode},
            },
        },
    },
};

type Socket = WebSocketStream<TokioIo<Upgraded>>;
const LIMIT: usize = 128 * 1024;
const MAX_PENDING: usize = 12;

pub fn upgrade(
    mut request: Request<Incoming>,
    connection: Connection,
    key: String,
    scope: Scope,
) -> Response<Body> {
    let Ok(response) = create_response_with_body(&request, Body::default) else {
        let mut response = Response::default();
        *response.status_mut() = StatusCode::BAD_REQUEST;
        return response;
    };
    let upgrade = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        let Ok(Ok(stream)) = timeout(Duration::from_secs(5), upgrade).await else {
            return;
        };
        let config = WebSocketConfig::default()
            .max_frame_size(Some(LIMIT))
            .max_message_size(Some(LIMIT))
            .read_buffer_size(16 * 1024)
            .write_buffer_size(16 * 1024)
            .max_write_buffer_size(4 * 1024 * 1024);
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(stream), Role::Server, Some(config))
                .await;
        tokio::select! {
            _ = connection.stop.cancelled() => {},
            _ = serve(socket, &connection.app, key,scope) => {},
        }
    });
    response
}

async fn send(socket: &mut Socket, message: Message) -> Result<(), ()> {
    timeout(Duration::from_secs(5), socket.send(message))
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

async fn publish(socket: &mut Socket, data: Value) -> Result<(), ()> {
    // Large transcripts are still one JSON message to the browser. Flush each
    // fragment separately so it fits the bounded socket write buffer.
    const FRAGMENT: usize = 1024 * 1024;
    let mut payload = Bytes::from(serde_json::to_vec(&data).map_err(|_| ())?);
    let mut kind = Data::Text;
    loop {
        let part = payload.split_to(payload.len().min(FRAGMENT));
        let frame = Frame::message(part, OpCode::Data(kind), payload.is_empty());
        send(socket, Message::Frame(frame)).await?;
        if payload.is_empty() {
            return Ok(());
        }
        kind = Data::Continue;
    }
}

fn network_data(app: &App, save: Option<&str>) -> io::Result<Value> {
    let cards = network::adapters()?;
    let mut addresses = vec![Ipv4Addr::UNSPECIFIED, Ipv4Addr::LOCALHOST];
    addresses.extend(cards.iter().map(|(ip, _)| *ip));
    let adapters: serde_json::Map<_, _> = cards
        .into_iter()
        .map(|(ip, name)| (ip.to_string(), name.into()))
        .collect();
    let configured = if let Some(input) = save {
        let ip = input
            .parse::<Ipv4Addr>()
            .ok()
            .filter(|ip| addresses.contains(ip))
            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
        fs::create_dir_all(&app.directory)?;
        devices::write_json(&app.directory.join("network.json"), &json!({"address":ip}))?;
        ip
    } else {
        Network::load(&app.directory, Some(Ipv4Addr::LOCALHOST))
            .map_err(|_| io::Error::other("Cannot load network settings"))?
            .configured
    };
    let access = app.access.borrow();
    Ok(json!({
        "configured":configured,"requested":app.network.address, "override":app.network.overridden,
        "addresses":addresses,"adapters":adapters,"address":access.address,
        "origin":access.urls.first(),"urls":access.urls,"caFingerprint":access.ca_fingerprint,
        "computer":crate::platform::computer_name(),
    }))
}

async fn network(app: &Arc<App>, save: Option<String>) -> Result<Value, &'static str> {
    let host = app.clone();
    match tokio::task::spawn_blocking(move || network_data(&host, save.as_deref())).await {
        Ok(Ok(data)) => Ok(data),
        Ok(Err(e)) if e.kind() == io::ErrorKind::InvalidInput => {
            Err("请选择本机可用的 IPv4 地址。")
        }
        _ => Err("网络设置保存失败，请检查电脑上的目录权限。"),
    }
}

async fn panel(socket: &mut Socket, app: &Arc<App>) -> Result<(), ()> {
    let info = network(app, None).await.map_err(|_| ())?;
    let data = {
        let access = app.access.borrow();
        json!({
            "event":"host","urls":access.urls,"port":app.port,"sharedReady":*app.sessions.shared_ready.borrow(),
            "fingerprint":access.fingerprint,"caFingerprint":access.ca_fingerprint,
            "localUrl":app.local_url,"adapters":info["adapters"],"computer":info["computer"],
            "discoveryHostname":access.discovery,
        })
    };
    publish(socket, app.devices.panel(data).await).await
}

async fn execute(
    app: &Arc<App>,
    key: &str,
    scope: Scope,
    owner: bool,
    message: &Value,
) -> Result<Value, &'static str> {
    let failure = "无法保存设备授权。";
    match message["action"].as_str() {
        Some("saveUpdates" | "checkUpdates" | "downloadUpdate" | "restartUpdate") => {
            let updates = app
                .updates
                .as_ref()
                .filter(|_| owner)
                .ok_or("请在 Modex 桌面窗口管理更新。")?;
            return updates.handle(message);
        }
        Some("subscribe") => {
            return app
                .devices
                .subscribe(key.to_owned(), scope, message["subscription"].clone())
                .await
                .map(Value::Bool);
        }
        Some("openCacheFolder") => {
            app.uploads
                .open_folder(message["uploadId"].as_str().unwrap_or_default())
                .await
                .map_err(|_| "无法打开缓存文件夹，请重新统计。")?;
            return Ok(Value::Bool(true));
        }
        Some("cacheInfo" | "clearCache") => {
            let value = message
                .get("limitMB")
                .map(|n| n.as_u64().unwrap_or_default());
            let limit = app
                .uploads
                .limit(value)
                .await
                .map_err(|_| "操作失败，请刷新后重试。")?;
            let mut info = app
                .sessions
                .cache(app, key, scope, message["action"] == "clearCache")
                .await?;
            info["limitMB"] = limit.into();
            return Ok(info);
        }
        Some("network") => return network(app, None).await,
        Some("saveNetwork") => {
            let ip = message["address"]
                .as_str()
                .ok_or("请选择本机可用的 IPv4 地址。")?;
            return network(app, Some(ip.to_owned())).await;
        }
        Some("renewCode" | "revokeGuests" | "revokeDevice") if !owner => {
            return Err("请在 Modex 桌面窗口管理配对设备。");
        }
        Some("renewCode" | "revokeGuests") => {
            app.devices
                .renew(message["action"] == "revokeGuests")
                .await
                .map_err(|_| failure)?;
        }
        Some("revokeDevice") => {
            let id = message["deviceId"].as_str().ok_or("请选择设备。")?;
            app.devices
                .revoke(id.to_owned())
                .await
                .map_err(|_| failure)?;
        }
        _ => return Err("Rust Host 尚未接入此操作。"),
    }
    Ok(Value::Null)
}

// Each queue executes in order. Keep the stream alive across select! iterations
// so receiving another frame cannot cancel a command already in progress.
fn commands<'a>(
    app: &'a Arc<App>,
    key: &'a str,
    scope: Scope,
    socket: u64,
) -> (
    mpsc::Sender<Value>,
    impl Stream<Item = Result<Value, ()>> + 'a,
) {
    let (tx, rx) = mpsc::channel::<Value>(MAX_PENDING);
    let stream = stream::unfold(rx, move |mut rx| async move {
        let message = rx.recv().await?;
        let Some(identity) = app.devices.identify(key, scope).await else {
            return Some((Err(()), rx));
        };
        let id = &message["id"];
        let session_action = matches!(
            message["action"].as_str(),
            Some(
                "list"
                    | "history"
                    | "board"
                    | "open"
                    | "resume"
                    | "previewArchive"
                    | "create"
                    | "leave"
                    | "send"
                    | "edit"
                    | "stop"
                    | "answer"
                    | "approve"
                    | "receipt"
                    | "control"
                    | "models"
                    | "archive"
                    | "unarchive"
                    | "delete"
                    | "rename"
                    | "fork"
                    | "forkThread"
                    | "commands"
                    | "complete"
                    | "skillNames"
                    | "agents"
                    | "compact"
                    | "shell"
                    | "exitPlan"
                    | "pauseGoal"
                    | "hookSettings"
                    | "askSettings"
                    | "saveAskSettings"
                    | "openProject"
                    | "createProject"
            )
        );
        let reply = if session_action {
            // Keep the receipt alive even if the WebSocket is dropped during the call.
            let host = app.clone();
            let device = key.to_owned();
            let command = message.clone();
            let result = tokio::spawn(async move {
                host.sessions
                    .execute(&host, socket, &device, scope, &command)
                    .await
            })
            .await
            .unwrap_or(Err("会话服务暂时不可用，请刷新后重试。"));
            match result {
                Ok(mut packet) => {
                    packet["id"] = id.clone();
                    packet
                }
                Err(error) => json!({"id":id,"error":error}),
            }
        } else {
            match execute(app, key, scope, identity.panel, &message).await {
                Ok(value) => json!({"id":id,"result":value}),
                Err(error) => json!({"id":id,"error":error}),
            }
        };
        Some((Ok(reply), rx))
    });
    (tx, stream)
}

async fn serve(mut socket: Socket, app: &Arc<App>, key: String, scope: Scope) -> Result<(), ()> {
    let mut devices = app.devices.changes.subscribe();
    let mut uploads = app.devices.uploads(&key, scope).await.ok_or(())?;
    let mut send_uploads = true;
    let mut alerts = app.devices.alerts.subscribe();
    let mut subscribed = None;
    let mut access = app.access.subscribe();
    let mut shared_ready = app.sessions.shared_ready.clone();
    let identity = app.devices.identify(&key, scope).await.ok_or(())?;
    let mut updates = app
        .updates
        .as_ref()
        .filter(|_| identity.panel)
        .map(|manager| manager.events.subscribe());
    if let Some(receiver) = &mut updates {
        let initial = receiver.borrow_and_update().clone();
        publish(&mut socket, initial).await?;
        crate::installer::confirm();
    }
    let mut session = app.sessions.subscribe(identity.id);
    let (general, replies) = commands(app, &key, scope, session.id());
    let (history, pages) = commands(app, &key, scope, session.id());
    let (storage, reports) = commands(app, &key, scope, session.id());
    let mut responses = std::pin::pin!(stream::select(stream::select(replies, pages), reports));
    let mut pending = 0;
    let period = Duration::from_secs(25);
    let mut heartbeat = interval_at(Instant::now() + period, period);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();
    let mut update = true;
    loop {
        let Some(identity) = app.devices.identify(&key, scope).await else {
            return send(
                &mut socket,
                Message::Close(Some(CloseFrame {
                    code: CloseCode::from(4401),
                    reason: "".into(),
                })),
            )
            .await;
        };
        if identity.panel && update {
            panel(&mut socket, app).await?;
        }
        if subscribed != Some(identity.subscribed) {
            subscribed = Some(identity.subscribed);
            let inbox = app.devices.inbox(&key, scope).await.ok_or(())?;
            publish(&mut socket, inbox).await?;
        }
        if send_uploads {
            let ids: Vec<_> = uploads
                .borrow_and_update()
                .iter()
                .map(|file| file.id.clone())
                .collect();
            publish(&mut socket, json!({"event":"uploads","ids":ids})).await?;
            send_uploads = false;
        }
        update = false;
        tokio::select! {
            state=async {
                let Some(receiver)=&mut updates else{return std::future::pending().await};
                receiver.changed().await.map_err(|_|())?;
                Ok::<_,()>(receiver.borrow_and_update().clone())
            }=>{publish(&mut socket,state?).await?;}
            alert=alerts.recv()=>{
                let item=alert.map_err(|_|())?;
                if app.devices.identify(&key,scope).await.is_some(){publish(&mut socket,json!({"event":"alert","item":item})).await?;}
            }
            _ = session.stop.cancelled()=>return Err(()),
            Some(event)=session.events.recv()=>{
                if app.devices.identify(&key,scope).await.is_some(){publish(&mut socket,event).await?;}
            }
            changed = uploads.changed() => {
                send_uploads = changed.is_ok();
            }
            changed = devices.changed() => {
                changed.map_err(|_|())?;
                update = true;
            }
            changed = access.changed(), if identity.panel => {
                changed.map_err(|_|())?;
                update = true;
            }
            changed = shared_ready.changed(), if identity.panel => {
                changed.map_err(|_|())?;
                update = true;
            }
            _ = heartbeat.tick() => {
                if last_seen.elapsed() >= period * 3 { return Err(()); }
                send(&mut socket,Message::Ping(Bytes::new())).await?;
            }
            response = responses.next(), if pending > 0 => {
                pending -= 1;
                if app.devices.identify(&key,scope).await.is_some() {
                    publish(&mut socket, response.ok_or(())??).await?;
                }
            }
            incoming = socket.next() => {
                let frame = incoming.ok_or(())?.map_err(|_|())?;
                last_seen = Instant::now();
                match frame {
                    Message::Pong(_) => continue,
                    Message::Ping(_) => continue,
                    Message::Close(_) => {
                        let _ = timeout(Duration::from_secs(2),socket.flush()).await;
                        return Ok(());
                    }
                    _ => {}
                }
                let message: Value = serde_json::from_slice(&frame.into_data()).map_err(|_|())?;
                if !message["id"].as_str().is_some_and(|id| !id.is_empty() && id.encode_utf16().count() <= 64) {
                    return Err(());
                }
                if pending >= MAX_PENDING {
                    publish(&mut socket, json!({"id":message["id"],"error":"请求过多，请稍后重试。"})).await?;
                    continue;
                }
                let page = message["action"] == "history" || (message["action"] == "board"
                    && message["cursor"].as_str().is_some_and(|cursor| !cursor.is_empty())
                    && message["detailed"] != true);
                let queue = match message["action"].as_str() {
                    Some("cacheInfo" | "clearCache" | "openCacheFolder") => &storage,
                    _ if page => &history,
                    _ => &general,
                };
                queue.try_send(message).map_err(|_|())?;
                pending += 1;
            }
        }
    }
}
