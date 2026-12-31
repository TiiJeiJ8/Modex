#![windows_subsystem = "windows"]

mod actors;
mod assets;
mod catalog;
mod decisions;
mod devices;
mod discovery;
mod host;
mod installer;
mod monitor;
mod native;
mod network;
mod panel;
mod private_file;
mod push;
mod rpc;
mod session;
mod socket;
mod transcript;
mod updates;
mod uploads;
mod views;
mod workspaces;

use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose, PublicKeyData,
};
use std::{
    env, fs, io,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    process,
};
use time::{Duration, OffsetDateTime};
use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole};

const HIDDEN: u32 = 0x08000000;
const APP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.tar.gz"));
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn local_ca_params(now: OffsetDateTime) -> CertificateParams {
    let mut params = CertificateParams::default();
    params.distinguished_name = DistinguishedName::new();
    params
        .distinguished_name
        .push(DnType::CommonName, "Modex Local CA");
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params.not_before = now - Duration::minutes(5);
    params.not_after = now + Duration::days(3650);
    params
}

fn read_ca(folder: &Path) -> Result<(String, KeyPair)> {
    use std::io::Read;
    let pem = fs::read_to_string(folder.join("root-ca.pem"))?;
    let mut file = private_file::open(&folder.join("root-ca-key.pem"))?;
    let mut encoded = String::new();
    file.read_to_string(&mut encoded)?;
    let key = KeyPair::from_pem(&encoded)?;
    // rcgen's Issuer assumes its caller has already validated the CA and signing key.
    let (_, root) =
        x509_parser::pem::parse_x509_pem(pem.as_bytes()).map_err(|_| "Invalid Modex CA file.")?;
    let cert = root
        .parse_x509()
        .map_err(|_| "Invalid Modex CA certificate.")?;
    if !cert.is_ca()
        || !cert.validity().is_valid()
        || cert
            .key_usage()?
            .is_some_and(|usage| !usage.value.key_cert_sign())
        || cert.public_key().raw != key.subject_public_key_info()
    {
        return Err("The Modex CA is invalid, expired or does not match its key.".into());
    }
    private_file::restrict(&file)?;
    Ok((pem, key))
}

fn persistent_ca() -> Result<(String, KeyPair)> {
    let base = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("无法定位本机应用目录")?)
        .join("Modex/certificates");
    let folder = base.join("root");
    if folder.is_dir() {
        return read_ca(&folder);
    }

    fs::create_dir_all(&base)?;
    let staging = base.join(format!(
        ".root-{}-{}",
        process::id(),
        OffsetDateTime::now_utc().unix_timestamp_nanos()
    ));
    fs::create_dir(&staging)?;
    let result = (|| -> Result<()> {
        let params = local_ca_params(OffsetDateTime::now_utc());
        let key = KeyPair::generate()?;
        let cert = params.self_signed(&key)?;
        fs::write(staging.join("root-ca.pem"), cert.pem())?;
        use std::io::Write;
        private_file::create(&staging.join("root-ca-key.pem"))?
            .write_all(key.serialize_pem().as_bytes())?;
        fs::rename(&staging, &folder)?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&staging);
        if !folder.is_dir() {
            return Err(error);
        }
    }
    read_ca(&folder)
}

fn signed_leaf(
    addresses: &[String],
    ca_pem: &str,
    ca_key: KeyPair,
) -> Result<(rcgen::Certificate, KeyPair)> {
    let now = OffsetDateTime::now_utc();
    let issuer = Issuer::from_ca_cert_pem(ca_pem, ca_key)?;
    let mut params = CertificateParams::new(addresses.to_vec())?;
    params.distinguished_name = DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, "Modex");
    params.not_before = now - Duration::minutes(5);
    params.not_after = now + Duration::days(365);
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.use_authority_key_identifier_extension = true;
    let key = KeyPair::generate()?;
    let cert = params.signed_by(&key, &issuer)?;
    Ok((cert, key))
}

// Compatibility entry point for the certificate setup tool.
fn certificate(addresses: &[String]) -> Result<()> {
    let (ca_pem, ca_key) = persistent_ca()?;
    let (cert, key) = signed_leaf(addresses, &ca_pem, ca_key)?;
    serde_json::to_writer(
        io::stdout(),
        &serde_json::json!({
            "cert": format!("{}{}", cert.pem(), ca_pem),
            "key": key.serialize_pem(),
            "ca": ca_pem
        }),
    )?;
    Ok(())
}

fn run(args: &[String], console: bool, exit: bool) -> Result<i32> {
    let app =
        PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Could not locate the local app folder")?)
            .join("Modex");
    let language = fs::read_to_string(app.join("language")).unwrap_or_default();
    panel::set_language(&language);
    let args: Vec<_> = args
        .iter()
        .filter(|arg| arg.as_str() != "--host-backend=rust")
        .collect();
    let language = language.as_str();
    let app = app.as_path();
    let mut port = 4521;
    let mut shared_port = 4522;
    let mut auto_shared = true;
    let mut shared_only = false;
    let mut chat = false;
    let mut projects = Vec::new();
    let mut address = None;
    let mut local_ca = false;
    let mut hostname = None;
    let mut cert = None;
    let mut key = None;
    let mut args = args.iter().map(|arg| arg.as_str());
    while let Some(arg) = args.next() {
        let (name, value) = arg
            .split_once('=')
            .map_or((arg, None), |(k, v)| (k, Some(v)));
        match name {
            "--console" | "--exit" | "--auto-shared" if value.is_none() => {}
            "--ui" if value.is_none() => chat = true,
            "--shared-only" if value.is_none() => shared_only = true,
            "--local-ca" if value.is_none() => local_ca = true,
            "--project" => {
                let path = value
                    .or_else(|| args.next())
                    .ok_or("--project requires a directory.")?;
                let project = std::path::absolute(path)?;
                if !project.is_dir() {
                    return Err("--project requires a directory.".into());
                }
                projects.push(project);
            }
            "--hostname" => {
                let name = value
                    .or_else(|| args.next())
                    .ok_or("--hostname requires a DNS name.")?;
                hostname = Some(network::hostname(name)?);
            }
            "--port" | "--shared-port" => {
                let number = value
                    .or_else(|| args.next())
                    .filter(|value| value.bytes().all(|byte| byte.is_ascii_digit()))
                    .and_then(|value| value.parse::<u16>().ok())
                    .filter(|port| *port != 0)
                    .ok_or_else(|| format!("{name} must be between 1 and 65535."))?;
                if name == "--port" {
                    port = number;
                } else {
                    auto_shared = false;
                    shared_port = number;
                }
            }
            "--lan" => {
                address = Some(
                    value
                        .or_else(|| args.next())
                        .and_then(|value| value.parse::<Ipv4Addr>().ok())
                        .ok_or("--lan requires an IPv4 address.")?,
                );
            }
            "--cert" => {
                cert = Some(
                    value
                        .or_else(|| args.next())
                        .ok_or("--cert requires a PEM file.")?,
                )
            }
            "--key" => {
                key = Some(
                    value
                        .or_else(|| args.next())
                        .ok_or("--key requires a PEM file.")?,
                )
            }
            _ => {
                return Err(
                    "The Rust Host accepts --console, --project, --port, --shared-port, --shared-only, --lan, --hostname, --local-ca, --cert and --key."
                        .into(),
                );
            }
        }
    }
    if exit {
        let stopped =
            host::signal("host", port, true)? || host::signal("shared", shared_port, true)?;
        println!(
            "{}",
            if stopped {
                "已请求退出 Modex。"
            } else {
                "指定端口上没有运行中的 Modex。"
            }
        );
        return Ok(0);
    }
    if !console && host::signal("host", port, false)? {
        return Ok(0);
    }
    let config = env::var_os("MODEX_CONFIG_DIR")
        .filter(|path| !path.is_empty())
        .map_or_else(|| app.to_owned(), PathBuf::from);
    let network = network::Network::load(&config, address)?;
    let network_config = network.status;
    let tls = match (local_ca, cert, key) {
        (false, None, None) => host::Certificate::Automatic(app.join("certificates/root")),
        (true, None, None) => host::Certificate::Existing(app.join("certificates/root")),
        (false, Some(cert), Some(key)) => {
            host::Certificate::Pem(cert.into(), key.into(), hostname.clone())
        }
        _ => return Err("Specify either --local-ca or both --cert and --key.".into()),
    };
    if hostname.is_some() && !matches!(tls, host::Certificate::Pem(..)) {
        return Err("--hostname requires --cert and --key.".into());
    }
    if network.address == Ipv4Addr::LOCALHOST && !matches!(tls, host::Certificate::Automatic(_)) {
        return Err("TLS options require a LAN listener.".into());
    }
    let options = host::HostConfig {
        chat,
        network,
        tls,
        shared_port,
        auto_shared,
        shared_only,
        projects,
        directory: config.clone(),
    };
    let (codex_on_path, app_server) = host::diagnostics();
    let probe = app.join("rust-probe").join(port.to_string());
    let mut host = host::Host::start(port, console, options)?;
    let id = host::host_id(&config)?;
    let origin = host.origin();
    let mut diagnostic = serde_json::json!({
        "backend": "rust", "origin": origin, "networkConfig": network_config,
        "hostId": id, "port": port, "codexOnPath": codex_on_path, "appServer": app_server,
        "diagnosticsDirectory": format!("%LOCALAPPDATA%/Modex/rust-probe/{port}")
    });
    if let Some(first) = host.lan_origins.first() {
        diagnostic["lanOrigin"] = first.as_str().into();
        diagnostic["lanOrigins"] = serde_json::json!(host.lan_origins);
    }
    fs::create_dir_all(&probe)?;
    fs::write(probe.join("diagnostics.json"), diagnostic.to_string())?;
    if console {
        println!("Modex {diagnostic}");
        host.console()?;
        host.wait()?;
    } else {
        let result = panel::show(
            host.launch_url(),
            host.stopped.take().expect("new host"),
            app.join("WebView"),
            language,
        );
        let shutdown = host.shutdown();
        result?;
        shutdown?;
    }
    Ok(0)
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.as_slice() == ["--install-update"] {
        process::exit(if installer::run().is_ok() { 0 } else { 1 });
    }
    let exit = args.iter().any(|arg| arg == "--exit");
    let console = exit || args.iter().any(|arg| arg == "--console");
    let signing = args.first().is_some_and(|arg| arg == "--certificate");
    if console {
        unsafe {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
    let result = if signing {
        certificate(&args[1..]).map(|_| 0)
    } else {
        run(&args, console, exit)
    };
    match result {
        Ok(code) => process::exit(code),
        Err(error) => {
            if console || signing {
                eprintln!("Modex  {error}");
            } else {
                panel::error(&error.to_string());
            }
            process::exit(1);
        }
    }
}
