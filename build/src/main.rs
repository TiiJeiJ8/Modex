#![windows_subsystem = "windows"]

mod panel;

use flate2::read::GzDecoder;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose,
};
use std::{
    env, fs,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{self, Command},
};
use time::{Duration, OffsetDateTime};
use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole};

const HIDDEN: u32 = 0x08000000;
const APP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.tar.gz"));
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn runtime(base: PathBuf) -> Result<PathBuf> {
    let mut hash = DefaultHasher::new();
    APP.hash(&mut hash);
    let destination = base.join(format!("{:016x}", hash.finish()));
    if destination.is_dir() {
        return Ok(destination);
    }
    fs::create_dir_all(&base)?;
    let staging = base.join(format!(
        "{}.{}",
        process::id(),
        OffsetDateTime::now_utc().unix_timestamp_nanos()
    ));
    fs::create_dir(&staging)?;
    let result = tar::Archive::new(GzDecoder::new(APP))
        .unpack(&staging)
        .and_then(|_| fs::rename(&staging, &destination));
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&staging);
        if !destination.is_dir() {
            return Err(error.into());
        }
    }
    Ok(destination)
}

fn node() -> Result<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = env::var_os("PATH") {
        candidates.extend(
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .map(|p| p.join("node.exe")),
        );
    }
    if let Some(user) = env::var_os("USERPROFILE") {
        candidates
            .push(PathBuf::from(user).join(
                ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe",
            ));
    }
    for path in candidates {
        if path.is_file() && compatible(&path) {
            return Ok(path);
        }
    }
    let output = Command::new("powershell.exe").creation_flags(HIDDEN)
        .args(["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"]).output()?;
    let path = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim())
        .join("app/resources/cua_node/bin/node.exe");
    if path.is_absolute() && compatible(&path) {
        return Ok(path);
    }
    Err(panel::localized(
        "未找到可用的 Node.js。请安装 Node.js 22.16 或更高版本，或使用自带 Node.js 的 Codex Desktop。",
        "Could not find Node.js. Install Node.js 22.16 or later or use Codex Desktop with its bundled Node.js.",
    ).into())
}

fn compatible(path: &PathBuf) -> bool {
    Command::new(path).creation_flags(HIDDEN)
        .args(["-e", "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>22||major===22&&minor>=16?0:1)"])
        .output().is_ok_and(|result| result.status.success())
}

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

fn persistent_ca() -> Result<(String, KeyPair)> {
    let base = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("无法定位本机应用目录")?)
        .join("Modex/certificates");
    let folder = base.join("root");
    let read_ca = || -> Result<(String, KeyPair)> {
        let cert = fs::read_to_string(folder.join("root-ca.pem"))?;
        let key = KeyPair::from_pem(&fs::read_to_string(folder.join("root-ca-key.pem"))?)?;
        Ok((cert, key))
    };
    if folder.is_dir() {
        return read_ca();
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
        fs::write(staging.join("root-ca-key.pem"), key.serialize_pem())?;
        fs::rename(&staging, &folder)?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&staging);
        if !folder.is_dir() {
            return Err(error);
        }
    }
    read_ca()
}

// Return a leaf certificate signed by the persistent local CA to the host over
// its private pipe. The CA key never leaves this launcher process.
fn certificate(addresses: &[String]) -> Result<()> {
    let now = OffsetDateTime::now_utc();
    let (ca_pem, ca_key) = persistent_ca()?;
    let issuer = Issuer::from_ca_cert_pem(&ca_pem, ca_key)?;
    let mut params = CertificateParams::new(addresses.to_vec())?;
    params.distinguished_name = DistinguishedName::new();
    params.distinguished_name.push(DnType::CommonName, "Modex");
    params.not_before = now - Duration::minutes(5);
    params.not_after = now + Duration::days(365);
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.use_authority_key_identifier_extension = true;
    let key = KeyPair::generate()?;
    let cert = params.signed_by(&key, &issuer)?;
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
    let folder = runtime(app.join("runtime"))?;
    let mut host = Command::new(node()?);
    host.env("MODEX_LAUNCHER_PID", process::id().to_string())
        .env("MODEX_LAUNCHER", env::current_exe()?)
        .env_remove("MODEX_PANEL")
        .arg("--disable-warning=ExperimentalWarning");
    if exit {
        host.arg(folder.join("src/service.mjs"));
    } else {
        host.arg(folder.join("src/host.mjs")).arg("--auto-shared");
    }
    host.args(args);
    if console {
        Ok(host.status()?.code().unwrap_or(1))
    } else {
        panel::show(host, app.join("WebView"), &language)
    }
}

fn main() {
    let args: Vec<_> = env::args().skip(1).collect();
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
