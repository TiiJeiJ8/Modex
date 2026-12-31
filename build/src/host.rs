use crate::{
    assets::{Assets, Body, finish},
    devices::{self, PairError, Registry, Scope},
    discovery::Discovery,
    network::Network,
    uploads::Cache,
};
use bytes::Bytes;
use http_body_util::{BodyExt, Limited};
use hyper::{Method, Request, Response, StatusCode, body::Incoming, header};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{
    convert::Infallible,
    env, fs, io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{
        TcpListener,
        windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    },
    runtime::Builder,
    sync::{Semaphore, oneshot, watch},
    time::timeout,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        crypto::ring as tls_ring,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    },
};
use tokio_util::sync::CancellationToken;
use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;

#[derive(Clone)]
pub enum Certificate {
    Automatic(PathBuf),
    Existing(PathBuf),
    Pem(PathBuf, PathBuf, Option<String>),
}

pub struct HostConfig {
    pub chat: bool,
    pub network: Network,
    pub shared_port: u16,
    pub auto_shared: bool,
    pub shared_only: bool,
    pub projects: Vec<PathBuf>,
    pub tls: Certificate,
    pub directory: PathBuf,
}

#[derive(Clone)]
struct RootCa {
    pem: Bytes,
    der: Bytes,
    fingerprint: String,
}

fn fingerprint(der: &[u8]) -> String {
    let hash = ring::digest::digest(&ring::digest::SHA256, der);
    hash.as_ref()
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

impl RootCa {
    fn profile(&self) -> Bytes {
        let id = self.fingerprint.replace(':', "");
        let certificate = data_encoding::BASE64.encode(&self.der);
        let root_uuid = uuid::Uuid::new_v4();
        let profile_uuid = uuid::Uuid::new_v4();
        Bytes::from(format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
<key>PayloadCertificateFileName</key><string>modex-local-ca.cer</string>
<key>PayloadContent</key><data>{certificate}</data>
<key>PayloadDisplayName</key><string>Modex Local CA</string>
<key>PayloadIdentifier</key><string>app.modex.localca.{id}</string>
<key>PayloadType</key><string>com.apple.security.root</string>
<key>PayloadUUID</key><string>{root_uuid}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></array>
<key>PayloadDescription</key><string>Trust Modex local HTTPS certificates.</string>
<key>PayloadDisplayName</key><string>Modex Local CA</string>
<key>PayloadIdentifier</key><string>app.modex.profile.{id}</string>
<key>PayloadOrganization</key><string>Modex</string>
<key>PayloadRemovalDisallowed</key><false/>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadUUID</key><string>{profile_uuid}</string>
<key>PayloadVersion</key><integer>1</integer>
</dict></plist>"#
        ))
    }
}

struct Lan {
    ca: Option<RootCa>,
    fingerprint: String,
    addresses: Vec<Ipv4Addr>,
    acceptor: TlsAcceptor,
    discovery_name: Option<String>,
    hostname: Option<String>,
    health: Bytes,
    id: String,
    source: Certificate,
}

impl HostConfig {
    fn prepare(&self) -> crate::Result<Option<Lan>> {
        let id = match host_id(&self.directory)? {
            Some(id) => id,
            None if matches!(self.tls, Certificate::Existing(_)) => {
                return Err(
                    "An existing Modex host identity is required for local CA reuse.".into(),
                );
            }
            None => create_host_id(&self.directory)?,
        };
        match Lan::issue(&self.tls, &id, self.network.addresses.clone()) {
            Ok(lan) => Ok(Some(lan)),
            Err(_)
                if self.network.address.is_unspecified()
                    && matches!(self.tls, Certificate::Automatic(_)) =>
            {
                eprintln!("Modex  Cannot issue LAN certificate, using 127.0.0.1.");
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }
}

impl Lan {
    fn issue(source: &Certificate, id: &str, addresses: Vec<Ipv4Addr>) -> crate::Result<Self> {
        let name = discovery_name(id);
        let (chain, key, ca) = match source {
            Certificate::Pem(cert, key, _) => {
                let chain = CertificateDer::pem_file_iter(cert)?.collect::<Result<Vec<_>, _>>()?;
                (chain, PrivateKeyDer::from_pem_file(key)?, None)
            }
            source => {
                let (ca_pem, ca_key) = if let Certificate::Existing(folder) = source {
                    crate::read_ca(folder)?
                } else {
                    crate::persistent_ca()?
                };
                let mut names: Vec<_> = addresses.iter().map(ToString::to_string).collect();
                names.push(name.clone());
                let (cert, key) = crate::signed_leaf(&names, &ca_pem, ca_key)?;
                let chain = vec![
                    cert.der().clone(),
                    CertificateDer::from_pem_slice(ca_pem.as_bytes())?,
                ];
                let ca = RootCa {
                    fingerprint: fingerprint(&chain[1]),
                    der: Bytes::copy_from_slice(&chain[1]),
                    pem: Bytes::from(ca_pem),
                };
                (
                    chain,
                    PrivateKeyDer::Pkcs8(key.serialize_der().into()),
                    Some(ca),
                )
            }
        };
        let leaf = chain.first().ok_or("Missing server certificate.")?;
        let fingerprint = fingerprint(leaf);
        let parsed = tokio_rustls::rustls::server::ParsedCertificate::try_from(leaf)?;
        let covers = |dns: &str| {
            let Ok(server_name) = tokio_rustls::rustls::pki_types::ServerName::try_from(dns) else {
                return false;
            };
            tokio_rustls::rustls::client::verify_server_name(&parsed, &server_name).is_ok()
        };
        let covers_name = covers(&name);
        let hostname = match source {
            Certificate::Pem(_, _, Some(hostname)) if covers(hostname) => Some(hostname.clone()),
            Certificate::Pem(_, _, Some(_)) => {
                return Err("Certificate does not cover --hostname.".into());
            }
            _ => None,
        };
        #[allow(deprecated)]
        let provider = tls_ring::default_provider();
        let tls = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(chain, key)?;
        let health = Bytes::from(serde_json::json!({ "id": id, "status": "online" }).to_string());
        Ok(Lan {
            ca,
            fingerprint,
            addresses,
            acceptor: TlsAcceptor::from(Arc::new(tls)),
            discovery_name: covers_name.then_some(name),
            hostname,
            health,
            id: id.to_owned(),
            // A network refresh can renew a leaf, never generate a different CA.
            source: match source {
                Certificate::Automatic(folder) => Certificate::Existing(folder.clone()),
                other => other.clone(),
            },
        })
    }

    fn can_publish(&self) -> bool {
        self.discovery_name.is_some() && self.addresses.iter().any(Ipv4Addr::is_private)
    }

    async fn publish(&self, port: u16) -> Option<Discovery> {
        if !self.can_publish() {
            return None;
        }
        let published = Discovery::start(
            &self.id,
            self.discovery_name.as_deref()?,
            port,
            &self.addresses,
        )
        .await;
        if published.is_none() {
            eprintln!("Modex  无法刷新局域网发现名，将自动重试。");
        }
        published
    }

    fn refresh(&self, addresses: Vec<Ipv4Addr>) -> crate::Result<Option<Self>> {
        if self.addresses == addresses {
            return Ok(None);
        }
        Self::issue(&self.source, &self.id, addresses).map(Some)
    }

    async fn next(self: Arc<Self>) -> io::Result<Self> {
        let mut wait = 5;
        loop {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            let active = self.clone();
            let update = tokio::task::spawn_blocking(move || {
                let next = crate::network::automatic_addresses()?;
                active
                    .refresh(next)
                    .map_err(|error| io::Error::other(error.to_string()))
            })
            .await?;
            match update {
                Ok(Some(replacement)) => return Ok(replacement),
                Ok(None) => wait = 5,
                Err(_) => {
                    if wait == 5 {
                        eprintln!("Modex  Cannot refresh LAN addresses, retrying.");
                    }
                    wait = 10;
                }
            }
        }
    }
}

pub fn host_id(directory: &Path) -> crate::Result<Option<String>> {
    let saved = match fs::read_to_string(directory.join("host-id")) {
        Ok(saved) => saved,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let id = saved.trim();
    if id.len() != 24
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Invalid Modex host identity.".into());
    }
    Ok(Some(id.to_owned()))
}

fn discovery_name(id: &str) -> String {
    format!("modex-{id}.local")
}

fn create_host_id(directory: &Path) -> crate::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes[4..])?;
    let id = format!("{:024x}", u128::from_be_bytes(bytes));
    fs::create_dir_all(directory)?;
    // Different ports may start together. Publish a complete file without
    // replacing the identity another process has already installed.
    let staging = directory.join(format!(".host-{id}"));
    fs::write(&staging, &id)?;
    let result = fs::hard_link(&staging, directory.join("host-id"));
    let _ = fs::remove_file(staging);
    match result {
        Ok(()) => Ok(id),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            host_id(directory)?.ok_or_else(|| "Missing Modex host identity.".into())
        }
        Err(error) => Err(error.into()),
    }
}

async fn local_listener(port: u16, shared: u16) -> io::Result<TcpListener> {
    let bind = |port| TcpListener::bind((Ipv4Addr::LOCALHOST, port));
    if let Some(preferred) = port.checked_add(2).filter(|p| *p != shared) {
        match bind(preferred).await {
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                ) => {}
            result => return result,
        }
    }
    // Hold excluded ephemeral allocations until Windows selects a distinct port.
    let mut excluded = Vec::new();
    loop {
        let listener = bind(0).await?;
        if ![port, shared].contains(&listener.local_addr()?.port()) {
            return Ok(listener);
        }
        excluded.push(listener);
    }
}

async fn bind_primary(port: u16, config: &HostConfig) -> io::Result<TcpListener> {
    let address = config.network.address;
    match TcpListener::bind((address, port)).await {
        Ok(socket) => Ok(socket),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::AddrInUse
                    | io::ErrorKind::AddrNotAvailable
                    | io::ErrorKind::PermissionDenied
            ) && matches!(config.tls, Certificate::Automatic(_))
                && !address.is_loopback() =>
        {
            eprintln!("Modex  LAN listener unavailable, using 127.0.0.1.");
            TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await
        }
        Err(error) => Err(error),
    }
}

pub struct Host {
    address: SocketAddr,
    pub lan_origins: Vec<String>,
    initial: String,
    commands: tokio::sync::mpsc::Sender<String>,
    shutdown: Option<oneshot::Sender<()>>,
    worker: Option<thread::JoinHandle<io::Result<()>>>,
    pub stopped: Option<mpsc::Receiver<crate::panel::PanelEvent>>,
}

struct Ready {
    address: SocketAddr,
    lan_origins: Vec<String>,
    initial: String,
}

pub struct App {
    panel: bool,
    pub devices: Registry,
    pub uploads: Cache,
    pub sessions: crate::session::Sessions,
    pub updates: Option<Arc<crate::updates::Updates>>,
    pub network: Network,
    pub directory: PathBuf,
    pub port: u16,
    shared_port: u16,
    pub local_url: String,
    pub access: watch::Sender<Access>,
    assets: Assets,
    ca: Option<RootCa>,
}

#[derive(Clone)]
pub struct Access {
    pub urls: Vec<String>,
    pub address: IpAddr,
    pub discovery: Option<String>,
    pub fingerprint: Option<String>,
    pub ca_fingerprint: Option<String>,
}

impl Access {
    fn new(lan: Option<&Lan>, address: SocketAddr, advertised: bool) -> Self {
        let mut urls = Vec::new();
        let mut discovery = None;
        if let Some(lan) = lan {
            let origin = |name: &str| {
                if address.port() == 443 {
                    format!("https://{name}")
                } else {
                    format!("https://{name}:{}", address.port())
                }
            };
            if let Some(hostname) = &lan.hostname
                && lan.addresses.iter().any(|ip| !ip.is_loopback())
            {
                urls.push(origin(hostname));
            }
            if advertised && let Some(name) = &lan.discovery_name {
                discovery = Some(name.clone());
                if !urls.contains(&origin(name)) {
                    urls.push(origin(name));
                }
            }
            urls.extend(lan.addresses.iter().map(|ip| origin(&ip.to_string())));
        } else {
            urls.push(local_origin(address));
        }
        Self {
            address: address.ip(),
            urls,
            discovery,
            fingerprint: lan.map(|lan| lan.fingerprint.clone()),
            ca_fingerprint: lan
                .and_then(|lan| lan.ca.as_ref())
                .map(|ca| ca.fingerprint.clone()),
        }
    }
}

fn local_origin(address: SocketAddr) -> String {
    if address.port() == 80 {
        format!("http://{}", address.ip())
    } else {
        format!("http://{address}")
    }
}

async fn run(
    port: u16,
    console: bool,
    config: HostConfig,
    ready: &mpsc::SyncSender<Ready>,
    panel_events: &mpsc::Sender<crate::panel::PanelEvent>,
    stop: oneshot::Receiver<()>,
    commands: tokio::sync::mpsc::Receiver<String>,
) -> io::Result<()> {
    let primary = bind_primary(port, &config).await?;
    let address = primary.local_addr()?;
    let port = address.port();
    // The pipe also excludes a Node Host listening on another interface.
    let control = ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .reject_remote_clients(true)
        .create(control_name("host", port)?)?;
    let tls = if address.ip().is_loopback() {
        None
    } else {
        config
            .prepare()
            .map_err(|e| io::Error::other(e.to_string()))?
    };
    let (listener, lan_listener) = if tls.is_some() {
        (
            local_listener(port, config.shared_port).await?,
            Some(primary),
        )
    } else if address.ip().is_loopback() {
        (primary, None)
    } else {
        drop(primary);
        (TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?, None)
    };
    let local = listener.local_addr()?;
    let primary_address = if tls.is_some() { address } else { local };
    let storage = tls
        .as_ref()
        .filter(|lan| lan.discovery_name.is_some())
        .map(|lan| {
            (
                config.directory.join(format!("devices-{port}.json")),
                lan.id.clone(),
            )
        });
    let startup = timeout(
        Duration::from_secs(8),
        tokio::task::spawn_blocking(move || Registry::start(storage, console)),
    )
    .await
    .map_err(|_| io::ErrorKind::TimedOut)?;
    let (devices, mut initial) = startup??;
    if !console && !config.chat {
        initial = devices.launch("/#tasks").await?;
    }
    let shared_port = crate::rpc::select_port(config.shared_port, config.auto_shared).await?;
    let shared_control = control_name("shared", shared_port)?;
    if console && shared_port != config.shared_port {
        println!("默认共享端口不可用，已改用 {shared_port}");
    }
    let sessions = crate::session::Sessions::new(
        shared_port,
        config.shared_only,
        config.directory.clone(),
        config.projects,
        devices.clone(),
    );
    let access = Access::new(tls.as_ref(), primary_address, false);
    let lan_origins = access
        .urls
        .iter()
        .filter(|url| url.starts_with("https://") && !url.starts_with("https://127."))
        .cloned()
        .collect();
    let app = Arc::new(App {
        panel: !console,
        updates: if console {
            None
        } else {
            Some(crate::updates::Updates::start(&config.directory)?)
        },
        sessions,
        devices,
        uploads: Cache::new(port, shared_port, config.shared_only)?,
        port,
        directory: config.directory,
        network: config.network,
        shared_port,
        local_url: local_origin(local),
        access: watch::channel(access).0,
        assets: Assets::load(crate::APP)?,
        ca: tls.as_ref().and_then(|lan| lan.ca.clone()),
    });
    let interrupt = console.then(tokio::signal::windows::ctrl_c).transpose()?;
    let available = Ready {
        address: local,
        lan_origins,
        initial,
    };
    let published = if console && let Some(lan) = &tls {
        lan.publish(port).await
    } else {
        None
    };
    if ready.send(available).is_err() {
        return Ok(());
    }
    let result = tokio::select! {
        _ = stop => Ok(()),
        () = wait_for_interrupt(interrupt) => Ok(()),
        () = async {match &app.updates{Some(updates)=>updates.restart.cancelled().await,None=>std::future::pending().await}}=>Ok(()),
        result = serve_control(control,panel_events,!console) => result,
        () = attach_shared(&shared_control) => Ok(()),
        result = serve_local(listener,app.clone()) => result,
        result = serve_lan(lan_listener.zip(tls),published,console,app.clone()) => result,
        () = console_commands(commands,&app), if console => Ok(()),
        () = expire_devices(&app.devices) => Ok(()),
    };
    app.sessions.shutdown().await;
    if let Some(updates) = &app.updates {
        updates.close();
    }
    result
}

async fn expire_devices(devices: &Registry) {
    loop {
        tokio::time::sleep(Duration::from_secs(25)).await;
        devices.expire().await;
    }
}

fn print_pairing(code: &str) {
    println!("配对码 {code}  ·  5 分钟内有效，使用一次后失效");
}

async fn console_commands(mut commands: tokio::sync::mpsc::Receiver<String>, app: &App) {
    while let Some(command) = commands.recv().await {
        let command = command.trim().to_ascii_lowercase();
        match command.as_str() {
            "q" | "quit" | "exit" => return,
            "d" => {
                if crate::rpc::open_desktop(app.shared_port).await.is_err() {
                    eprintln!("Modex  请确认共享服务已启动且已安装 Codex Desktop。");
                }
            }
            "r" | "p" => match app.devices.renew(command == "r").await {
                Ok(code) => print_pairing(&code),
                Err(_) => eprintln!("Modex  无法更新设备授权。"),
            },
            "m" | "b" => {
                let target = if command == "b" { "/#tasks" } else { "/" };
                if let Ok(path) = app.devices.launch(target).await {
                    let url = format!("{}{path}", app.local_url);
                    if Command::new("rundll32.exe")
                        .args(["url.dll,FileProtocolHandler", &url])
                        .creation_flags(crate::HIDDEN)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .is_err()
                    {
                        eprintln!("Modex  请手动打开本机地址并输入配对码。");
                    }
                }
            }
            _ => {}
        }
    }
    std::future::pending().await
}

impl Host {
    pub fn start(port: u16, console: bool, config: HostConfig) -> io::Result<Self> {
        let (ready, status) = mpsc::sync_channel(1);
        let (shutdown, stop) = oneshot::channel();
        let (finished, stopped) = mpsc::channel();
        let (commands, input) = tokio::sync::mpsc::channel(8);
        let worker = thread::Builder::new()
            .name("modex-host".into())
            .spawn(move || {
                let result = Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .and_then(|rt| {
                        rt.block_on(run(port, console, config, &ready, &finished, stop, input))
                    });
                drop(ready);
                let _ = finished.send(crate::panel::PanelEvent::Exit);
                result
            })?;
        match status.recv() {
            Ok(Ready {
                address,
                lan_origins,
                initial,
            }) => Ok(Self {
                address,
                lan_origins,
                initial,
                commands,
                shutdown: Some(shutdown),
                worker: Some(worker),
                stopped: Some(stopped),
            }),
            Err(_) => {
                join(worker)?;
                Err(io::Error::other("Rust Host exited before startup"))
            }
        }
    }

    pub fn origin(&self) -> String {
        local_origin(self.address)
    }

    pub fn launch_url(&self) -> String {
        format!("{}{}", self.origin(), self.initial)
    }

    pub fn console(&self) -> io::Result<()> {
        print_pairing(&self.initial);
        println!(
            "输入 m 打开主界面，b 打开看板，d 打开 Codex Desktop，p 换码，r 撤销全部设备并换码，q 或 exit 退出。按回车执行。"
        );
        let sender = self.commands.clone();
        thread::Builder::new()
            .name("modex-console".into())
            .spawn(move || {
                for line in io::stdin().lines().map_while(Result::ok) {
                    if sender.blocking_send(line).is_err() {
                        break;
                    }
                }
            })?;
        Ok(())
    }

    pub fn wait(mut self) -> io::Result<()> {
        self.worker.take().map_or(Ok(()), join)
    }

    pub fn shutdown(mut self) -> io::Result<()> {
        self.stop()
    }

    fn stop(&mut self) -> io::Result<()> {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.worker.take().map_or(Ok(()), join)
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

fn join(worker: thread::JoinHandle<io::Result<()>>) -> io::Result<()> {
    worker
        .join()
        .map_err(|_| io::Error::other("Rust Host thread panicked"))?
}

async fn wait_for_interrupt(signal: Option<tokio::signal::windows::CtrlC>) {
    if let Some(mut signal) = signal {
        signal.recv().await;
    } else {
        std::future::pending::<()>().await;
    }
}

fn control_name(role: &str, port: u16) -> io::Result<String> {
    let mut name = [0u16; 257]; // UNLEN plus the terminating null.
    let mut len = name.len() as u32;
    if unsafe { GetUserNameW(name.as_mut_ptr(), &mut len) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let user = String::from_utf16_lossy(&name[..len as usize - 1]);
    Ok(format!(r"\\.\pipe\modex-{user}-{role}-{port}"))
}

// The standalone shared service counts one live control pipe per Host.
// Dropping this future detaches us, even on a console interrupt.
async fn attach_shared(name: &str) {
    loop {
        if let Ok(mut pipe) = ClientOptions::new().open(name)
            && pipe.write_all(b"host\n").await.is_ok()
        {
            let _ = pipe.read_u8().await;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

pub fn signal(role: &str, port: u16, exit: bool) -> io::Result<bool> {
    let name = control_name(role, port)?;
    Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            let exchange = async {
                let mut pipe = match ClientOptions::new().open(name) {
                    Ok(pipe) => pipe,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
                    Err(e) => return Err(e),
                };
                pipe.write_all(if exit { b"exit\n" } else { b"show\n" })
                    .await?;
                let mut response = [0u8; 2];
                pipe.read_exact(&mut response).await?;
                if &response == b"ok" {
                    return Ok(true);
                }
                if !exit && &response == b"ru" {
                    pipe.read_exact(&mut response).await?;
                    return Ok(&response == b"st");
                }
                Ok(false)
            };
            timeout(Duration::from_secs(3), exchange).await?
        })
}
async fn serve_control(
    mut pipe: NamedPipeServer,
    events: &mpsc::Sender<crate::panel::PanelEvent>,
    panel: bool,
) -> io::Result<()> {
    loop {
        pipe.connect().await?;
        // Keep ownership even when a client disconnects mid-command. Wait for the
        // client to read the reply before DisconnectNamedPipe discards pending bytes.
        let mut exit = false;
        let exchange = async {
            let mut command = [0; 5];
            pipe.read_exact(&mut command).await?;
            match &command {
                b"exit\n" => {
                    exit = true;
                    pipe.write_all(b"ok").await?;
                }
                b"show\n" => {
                    if panel {
                        let _ = events.send(crate::panel::PanelEvent::Show);
                    }
                    pipe.write_all(b"rust").await?;
                }
                _ => return Ok::<(), io::Error>(()),
            }
            let _ = pipe.read_u8().await;
            Ok(())
        };
        let _ = timeout(Duration::from_secs(2), exchange).await;
        if exit {
            return Ok(());
        }
        pipe.disconnect()?;
    }
}

struct Site {
    secure: bool,
    address: String,
    discovery_name: Option<String>,
    hostname: Option<String>,
    host_id: Option<String>,
    health: Bytes,
    cookie: String,
}

impl Site {
    fn token(&self, request: &Request<Incoming>) -> String {
        request
            .headers()
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|part| part.trim().split_once('='))
            .find(|(key, _)| *key == self.cookie)
            .filter(|(_, value)| !value.is_empty())
            .map(|(_, value)| devices::token_key(value))
            .unwrap_or_default()
    }

    fn cookie(&self, token: &str, age: Option<u64>) -> String {
        let max_age = age.map_or_else(String::new, |s| format!("; Max-Age={s}"));
        let secure = if self.secure { "; Secure" } else { "" };
        format!(
            "{}={token}; Path=/{max_age}; HttpOnly; SameSite=Strict{secure}",
            self.cookie
        )
    }

    fn scope(&self, authority: &str) -> Scope {
        if !self.secure {
            Scope::Local
        } else if self.discovery_name.as_deref() == Some(authority) {
            Scope::Discovery
        } else {
            Scope::Lan
        }
    }

    fn authority<'a>(&'a self, request: &Request<Incoming>) -> Option<&'a str> {
        let mut hosts = request.headers().get_all(header::HOST).iter();
        let host = hosts.next()?.to_str().ok()?;
        if request.uri().authority().is_some() || hosts.next().is_some() {
            return None;
        }
        let host = match self.secure {
            true if !self.address.contains(':') => host.strip_suffix(":443").unwrap_or(host),
            false if !self.address.contains(':') => host.strip_suffix(":80").unwrap_or(host),
            _ => host,
        };
        if host == self.address {
            return Some(&self.address);
        }
        [self.discovery_name.as_deref(), self.hostname.as_deref()]
            .into_iter()
            .flatten()
            .find(|name| host.eq_ignore_ascii_case(name))
    }

    fn same_origin(&self, request: &Request<Incoming>, authority: &str) -> bool {
        let scheme = if self.secure { "https" } else { "http" };
        let expected = format!("{scheme}://{authority}");
        let mut origins = request.headers().get_all(header::ORIGIN).iter();
        origins
            .next()
            .is_some_and(|value| value == expected.as_str())
            && origins.next().is_none()
    }
}

async fn serve_local(listener: TcpListener, app: Arc<App>) -> io::Result<()> {
    let address = listener.local_addr()?;
    let site = Arc::new(Site {
        address: app.local_url.trim_start_matches("http://").to_owned(),
        secure: false,
        discovery_name: None,
        hostname: None,
        host_id: None,
        health: Bytes::from_static(br#"{"status":"online"}"#),
        cookie: format!("modexLocal{}", address.port()),
    });
    serve(
        &listener,
        Arc::new(Semaphore::new(32)),
        None,
        app,
        move |_| Some(site.clone()),
    )
    .await
}

async fn serve_lan(
    lan: Option<(TcpListener, Lan)>,
    mut published: Option<Discovery>,
    mut attempted: bool,
    app: Arc<App>,
) -> io::Result<()> {
    let Some((listener, lan)) = lan else {
        return std::future::pending().await;
    };
    let address = listener.local_addr()?;
    let connections = Arc::new(Semaphore::new(32));
    let mut lan = Arc::new(lan);
    loop {
        let advertised = published.is_some();
        let sites = lan_sites(&lan, address.port(), advertised);
        app.access
            .send_replace(Access::new(Some(&lan), address, advertised));
        let monitor = async {
            if let Some(service) = &published {
                service.failed().await;
                eprintln!("Modex  局域网发现名不可用，请使用网卡地址。");
                None
            } else {
                if attempted {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
                lan.publish(address.port()).await
            }
        };
        tokio::select! {
            result = serve(&listener, connections.clone(), Some(lan.acceptor.clone()), app.clone(), |ip| sites.get(&ip).cloned()) => return result,
            next = lan.clone().next(), if address.ip().is_unspecified() => {
                published = None;
                attempted = false;
                lan = Arc::new(next?);
            }
            registration = monitor, if lan.can_publish() => {
                published = registration;
                attempted = true;
            }
        }
    }
}

fn lan_sites(
    lan: &Lan,
    port: u16,
    advertised: bool,
) -> std::collections::HashMap<IpAddr, Arc<Site>> {
    let authority = |host: &str| {
        if port == 443 {
            host.to_owned()
        } else {
            format!("{host}:{port}")
        }
    };
    let mut sites = std::collections::HashMap::new();
    for &ip in &lan.addresses {
        let discoverable = advertised && !ip.is_loopback();
        let site = Site {
            secure: true,
            address: authority(&ip.to_string()),
            discovery_name: lan
                .discovery_name
                .as_deref()
                .filter(|_| discoverable)
                .map(authority),
            hostname: lan
                .hostname
                .as_deref()
                .filter(|name| {
                    !ip.is_loopback()
                        && (discoverable || Some(*name) != lan.discovery_name.as_deref())
                })
                .map(authority),
            health: lan.health.clone(),
            host_id: discoverable.then(|| lan.id.clone()),
            cookie: "modex".to_owned(),
        };
        sites.insert(IpAddr::V4(ip), Arc::new(site));
    }
    sites
}

#[derive(Clone)]
pub struct Connection {
    pub app: Arc<App>,
    pub stop: CancellationToken,
    _permit: Arc<tokio::sync::OwnedSemaphorePermit>,
}

async fn serve(
    listener: &TcpListener,
    connections: Arc<Semaphore>,
    tls: Option<TlsAcceptor>,
    app: Arc<App>,
    site_for: impl Fn(IpAddr) -> Option<Arc<Site>>,
) -> io::Result<()> {
    let stop = CancellationToken::new();
    let _cancel = stop.clone().drop_guard();
    loop {
        let (stream, _) = listener.accept().await?;
        let Some(site) = stream
            .local_addr()
            .ok()
            .and_then(|addr| site_for(addr.ip()))
        else {
            continue;
        };
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let connection = Connection {
            app: app.clone(),
            stop: stop.clone(),
            _permit: Arc::new(permit),
        };
        let tls = tls.clone();
        tokio::spawn(async move {
            if let Some(acceptor) = tls {
                if let Ok(Ok(stream)) =
                    timeout(Duration::from_secs(5), acceptor.accept(stream)).await
                {
                    serve_http(stream, site, connection).await;
                }
            } else {
                serve_http(stream, site, connection).await;
            }
        });
    }
}

async fn serve_http(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    site: Arc<Site>,
    connection: Connection,
) {
    let stop = connection.stop.clone();
    let service = hyper::service::service_fn(move |request| {
        let site = site.clone();
        let connection = connection.clone();
        async move { Ok::<_, Infallible>(reply(request, &site, connection).await) }
    });
    let http = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5))
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades();
    tokio::select! {
        _ = stop.cancelled() => {},
        _ = timeout(Duration::from_secs(60), http) => {},
    }
}

fn device_name(request: &Request<Incoming>) -> String {
    let agent = request
        .headers()
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok());
    devices::device_name(agent.unwrap_or_default())
}

async fn reply(request: Request<Incoming>, site: &Site, connection: Connection) -> Response<Body> {
    let method = request.method().clone();
    let response = Response::builder()
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer");
    let Some(authority) = site.authority(&request) else {
        return finish(
            response.status(StatusCode::BAD_REQUEST),
            &method,
            Bytes::new(),
        );
    };
    let path = request
        .uri()
        .path_and_query()
        .map_or("", |uri| uri.as_str());
    let policy = if path == "/diagram.html" {
        "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox allow-scripts".to_owned()
    } else {
        let scheme = if site.secure { "wss" } else { "ws" };
        format!(
            "default-src 'self'; worker-src 'self' blob:; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'; connect-src 'self' {scheme}://{authority}"
        )
    };
    let mut response = response.header(header::CONTENT_SECURITY_POLICY, policy);
    let scope = site.scope(authority);
    let empty = |builder: hyper::http::response::Builder, status: StatusCode| {
        finish(builder.status(status), &method, Bytes::new())
    };
    let app = &connection.app;
    let registry = &app.devices;
    if method == Method::GET && scope == Scope::Local && path.starts_with("/open/") {
        match registry
            .open(path, &site.token(&request), device_name(&request))
            .await
        {
            Ok(Some((target, token))) => {
                if let Some(token) = token {
                    let age = (!app.panel).then_some(devices::LIFETIME);
                    response = response.header(header::SET_COOKIE, site.cookie(&token, age));
                }
                return empty(
                    response.header(header::LOCATION, target),
                    StatusCode::SEE_OTHER,
                );
            }
            Ok(None) => return empty(response, StatusCode::NOT_FOUND),
            Err(_) => return empty(response, StatusCode::INTERNAL_SERVER_ERROR),
        }
    }
    if method == Method::POST || request.headers().contains_key(header::UPGRADE) {
        if !site.same_origin(&request, authority) {
            return empty(response, StatusCode::FORBIDDEN);
        }
        if method == Method::GET && path == "/api" {
            let key = site.token(&request);
            if registry.identify(&key, scope).await.is_none() {
                return empty(response, StatusCode::UNAUTHORIZED);
            }
            return crate::socket::upgrade(request, connection, key, scope);
        }
        if method == Method::POST && path == "/upload" {
            let key = site.token(&request);
            if registry.identify(&key, scope).await.is_none() {
                return empty(response, StatusCode::UNAUTHORIZED);
            }
            let pending = match app.uploads.receive(request).await {
                Ok(file) => file,
                Err(status) => return empty(response, status),
            };
            let _activity = app.uploads.activity.read().await;
            let Some(data) = registry.add_upload(&key, scope, pending).await else {
                return empty(response, StatusCode::UNAUTHORIZED);
            };
            return finish(
                response
                    .status(StatusCode::CREATED)
                    .header(header::CONTENT_TYPE, "application/json"),
                &method,
                Bytes::from(data.to_string()),
            );
        }
        if method == Method::POST && path == "/pair" {
            let name = device_name(&request);
            let read = Limited::new(request.into_body(), 32).collect();
            let input = match timeout(Duration::from_secs(5), read).await {
                Ok(Ok(input)) => input.to_bytes().to_vec(),
                Ok(Err(_)) => return empty(response, StatusCode::BAD_REQUEST),
                Err(_) => return empty(response, StatusCode::REQUEST_TIMEOUT),
            };
            match registry.pair(input, scope, name).await {
                Ok(token) => {
                    return empty(
                        response.header(
                            header::SET_COOKIE,
                            site.cookie(&token, Some(devices::LIFETIME)),
                        ),
                        StatusCode::NO_CONTENT,
                    );
                }
                Err(PairError::Invalid) => return empty(response, StatusCode::FORBIDDEN),
                Err(PairError::Expired) => return empty(response, StatusCode::GONE),
                Err(PairError::Storage) => {
                    return empty(response, StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
        if method == Method::POST && path == "/logout" {
            if registry.logout(site.token(&request), scope).await.is_err() {
                return empty(response, StatusCode::INTERNAL_SERVER_ERROR);
            }
            return empty(
                response.header(header::SET_COOKIE, site.cookie("", Some(0))),
                StatusCode::NO_CONTENT,
            );
        }
    }
    if !matches!(method, Method::GET | Method::HEAD) || (path == "/auth" && method == Method::HEAD)
    {
        let allow = if path == "/auth" { "GET" } else { "GET, HEAD" };
        return empty(
            response.header(header::ALLOW, allow),
            StatusCode::METHOD_NOT_ALLOWED,
        );
    }
    if path == "/health" {
        return finish(
            response.header(header::CONTENT_TYPE, "application/json; charset=utf-8"),
            &method,
            site.health.clone(),
        );
    }
    if path == "/auth" {
        if let Some(id) = &site.host_id {
            response = response.header("x-modex-host", id);
        }
        let Some(identity) = registry.identify(&site.token(&request), scope).await else {
            return empty(response, StatusCode::UNAUTHORIZED);
        };
        return empty(
            response
                .header("x-modex-device", identity.id)
                .header("x-modex-version", env!("MODEX_VERSION")),
            StatusCode::NO_CONTENT,
        );
    }
    if method == Method::GET && matches!(path, "/ca.crt" | "/ca.mobileconfig") {
        let Some(ca) = &app.ca else {
            return empty(response, StatusCode::UNAUTHORIZED);
        };
        if registry
            .identify(&site.token(&request), scope)
            .await
            .is_none()
        {
            return empty(response, StatusCode::UNAUTHORIZED);
        }
        let (mime, file, data) = if path == "/ca.crt" {
            (
                "application/x-x509-ca-cert",
                "modex-local-ca.crt",
                ca.pem.clone(),
            )
        } else {
            (
                "application/x-apple-aspen-config",
                "modex-local-ca.mobileconfig",
                ca.profile(),
            )
        };
        return finish(
            response.header(header::CONTENT_TYPE, mime).header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{file}\""),
            ),
            &method,
            data,
        );
    }
    if path.starts_with("/upload/") || path.starts_with("/resource/") {
        let key = site.token(&request);
        if path.starts_with("/resource/") {
            let Some(identity) = registry.identify(&key, scope).await else {
                return empty(response, StatusCode::UNAUTHORIZED);
            };
            let Some(resource) = app.sessions.resource(&identity.id, path).await else {
                return empty(response, StatusCode::NOT_FOUND);
            };
            if registry.identify(&key, scope).await.is_none() {
                return empty(response, StatusCode::UNAUTHORIZED);
            }
            return resource.serve(&method, request.headers(), response).await;
        }
        let Some(files) = registry.uploads(&key, scope).await else {
            return empty(response, StatusCode::UNAUTHORIZED);
        };
        let Some(id) = path.strip_prefix("/upload/") else {
            return empty(response, StatusCode::NOT_FOUND);
        };
        let file = files.borrow().iter().find(|file| file.id == id).cloned();
        let Some(file) = file else {
            return empty(response, StatusCode::NOT_FOUND);
        };
        return file.serve(&method, request.headers(), response).await;
    }
    app.assets.serve(path, &method, request.headers(), response)
}

// Only check that the CLI recognizes the command. Never start a shared
// service or include the CLI's environment-dependent output in diagnostics.
fn app_server_probe(exe: &Path) -> &'static str {
    let Ok(mut child) = Command::new(exe)
        .args(["app-server", "--help"])
        .creation_flags(crate::HIDDEN)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return "launch-failed";
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    let failure = loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return "command-available",
            Ok(Some(_)) => return "command-failed",
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            Ok(None) => break "timeout",
            Err(_) => break "wait-failed",
        }
    };
    let _ = child.kill();
    let _ = child.wait();
    failure
}

pub fn diagnostics() -> (bool, &'static str) {
    let codex = env::var_os("PATH").and_then(|path| {
        env::split_paths(&path)
            .filter(|path| path.is_absolute())
            .map(|path| path.join("codex.exe"))
            .find(|path| path.is_file())
    });
    let app_server = codex.as_deref().map_or("cli-not-found", app_server_probe);
    (codex.is_some(), app_server)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpStream,
    };

    fn local_config() -> HostConfig {
        let directory = env::temp_dir().join("modex-test-loopback");
        HostConfig {
            chat: false,
            network: Network::load(&directory, Some(Ipv4Addr::LOCALHOST)).unwrap(),
            shared_port: 4522,
            auto_shared: true,
            shared_only: false,
            projects: Vec::new(),
            tls: Certificate::Automatic(directory.clone()),
            directory,
        }
    }

    fn request(address: SocketAddr, method: &str, path: &str) -> String {
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        reply
    }

    #[test]
    fn network_refresh_replaces_lan_sites_and_keeps_the_original_identity() {
        let root = env::temp_dir().join(format!(
            "modex-network-test-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let key = rcgen::KeyPair::generate().unwrap();
        let ca = crate::local_ca_params(time::OffsetDateTime::now_utc())
            .self_signed(&key)
            .unwrap();
        fs::write(root.join("root-ca-key.pem"), key.serialize_pem()).unwrap();
        fs::write(root.join("root-ca.pem"), ca.pem()).unwrap();
        let id = "0123456789abcdef01234567";
        let local = Ipv4Addr::LOCALHOST;
        let old_ip = Ipv4Addr::new(192, 168, 1, 2);
        let new_ip = Ipv4Addr::new(10, 0, 0, 2);
        let lan = Lan::issue(
            &Certificate::Existing(root.clone()),
            id,
            vec![local, old_ip],
        )
        .unwrap();
        assert!(lan.refresh(vec![local, old_ip]).unwrap().is_none());
        let offline = lan.refresh(vec![local]).unwrap().unwrap();
        let sites = lan_sites(&offline, 4521, true);
        assert_eq!(sites.len(), 1);
        assert!(sites[&IpAddr::V4(local)].discovery_name.is_none());
        let online = offline.refresh(vec![local, new_ip]).unwrap().unwrap();
        let sites = lan_sites(&online, 4521, true);
        assert!(!sites.contains_key(&IpAddr::V4(old_ip)));
        let site = &sites[&IpAddr::V4(new_ip)];
        assert_eq!(site.health, lan.health);
        assert_eq!(
            site.discovery_name.as_deref(),
            Some("modex-0123456789abcdef01234567.local:4521")
        );
        fs::remove_file(root.join("root-ca.pem")).unwrap();
        assert!(online.refresh(vec![local, old_ip]).is_err());
        assert!(!root.join("root-ca.pem").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn control_keeps_ownership_across_incomplete_and_split_commands() {
        use std::fs::OpenOptions;
        let host = Host::start(0, false, local_config()).unwrap();
        let name = control_name("host", host.address.port()).unwrap();
        let connect = || {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match OpenOptions::new().read(true).write(true).open(&name) {
                    Ok(pipe) => break pipe,
                    Err(_) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
                    Err(error) => panic!("Control connection failed: {error}"),
                }
            }
        };
        connect().write_all(b"ex").unwrap();
        {
            let mut pipe = connect();
            pipe.write_all(b"sh").unwrap();
            pipe.write_all(b"ow\n").unwrap();
            let mut owner = [0u8; 4];
            pipe.read_exact(&mut owner).unwrap();
            assert_eq!(&owner, b"rust");
        }
        {
            let mut pipe = connect();
            pipe.write_all(b"exit\n").unwrap();
            let mut reply = [0u8; 2];
            pipe.read_exact(&mut reply).unwrap();
            assert_eq!(&reply, b"ok");
        }
        host.stopped
            .as_ref()
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        host.wait().unwrap();
    }

    #[test]
    fn serves_loopback_health_and_releases_its_port() {
        let host = Host::start(0, false, local_config()).unwrap();
        let address = host.address;
        assert!(address.ip().is_loopback());
        let get = request(address, "GET", "/health");
        assert!(get.starts_with("HTTP/1.1 200"));
        assert!(get.ends_with(r#"{"status":"online"}"#));
        let head = request(address, "HEAD", "/health");
        assert!(head.starts_with("HTTP/1.1 200"));
        assert_eq!(head.split_once("\r\n\r\n").unwrap().1, "");
        assert!(request(address, "GET", "/").contains("id=\"workspace\""));
        assert!(request(address, "GET", "/health?x=1").starts_with("HTTP/1.1 404"));
        assert!(request(address, "POST", "/health").starts_with("HTTP/1.1 403"));
        assert!(request(address, "DELETE", "/health").starts_with("HTTP/1.1 405"));
        assert!(Host::start(address.port(), false, local_config()).is_err());
        host.shutdown().unwrap();
        Host::start(address.port(), false, local_config())
            .unwrap()
            .shutdown()
            .unwrap();
    }
}
