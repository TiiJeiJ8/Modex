use std::{
    env, io,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tokio::process::{Child, Command as AsyncCommand};
const HIDDEN: u32 = 0x08000000;

pub fn background(exe: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.creation_flags(HIDDEN);
    cmd
}

pub fn open_folder(path: &Path) -> io::Result<()> {
    let root = env::var_os("SystemRoot").ok_or(io::ErrorKind::NotFound)?;
    background(&PathBuf::from(root).join("explorer.exe"))
        .arg(path)
        .spawn()?;
    Ok(())
}

pub fn open_browser(url: &str) -> io::Result<()> {
    let root = env::var_os("SystemRoot").ok_or(io::ErrorKind::NotFound)?;
    background(&PathBuf::from(root).join("System32/rundll32.exe"))
        .args(["url.dll,FileProtocolHandler", url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

fn desktop_folder() -> io::Result<PathBuf> {
    let shell = PathBuf::from(env::var_os("SystemRoot").ok_or(io::ErrorKind::NotFound)?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let output = background(&shell)
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"])
        .output()?;
    let folder = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
    if output.status.success() && folder.is_absolute() {
        return Ok(folder.join("app"));
    }
    Err(io::ErrorKind::NotFound.into())
}

pub async fn open_desktop(endpoint: &str) -> io::Result<()> {
    let exe = tokio::task::spawn_blocking(desktop_folder)
        .await??
        .join("ChatGPT.exe");
    let profile = super::paths::data()?.join("Desktop");
    AsyncCommand::new(exe)
        .arg(format!("--user-data-dir={}", profile.display()))
        .env("CODEX_ELECTRON_USER_DATA_PATH", profile)
        .env("CODEX_APP_SERVER_WS_URL", endpoint)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

fn codex() -> io::Result<AsyncCommand> {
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
            return Ok(AsyncCommand::new(binary));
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
                    return Ok(AsyncCommand::new(exe));
                }
            }
        }
    }
    let path = desktop_folder()?.join("resources/codex.exe");
    if path.is_absolute() && path.is_file() {
        return Ok(AsyncCommand::new(path));
    }
    Err(io::ErrorKind::NotFound.into())
}
pub async fn launch(args: &[&str], pipe: bool) -> io::Result<Child> {
    let mut cmd = tokio::task::spawn_blocking(codex).await??;
    let stream = || if pipe { Stdio::piped() } else { Stdio::null() };
    cmd.creation_flags(HIDDEN)
        .arg("app-server")
        .args(args)
        .kill_on_drop(true)
        .stdin(stream())
        .stdout(stream())
        .stderr(Stdio::null())
        .spawn()
}

pub fn wait_for_exit(pid: u32) -> io::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    };
    // SAFETY: the process handle is opened solely for waiting and closed exactly once.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(87) && pid != 0 {
                return Ok(());
            }
            return Err(error);
        }
        let status = WaitForSingleObject(handle, 60000);
        CloseHandle(handle);
        if status != WAIT_OBJECT_0 {
            return Err(io::ErrorKind::TimedOut.into());
        }
    }
    Ok(())
}

// Only check that the CLI recognizes the command. Never start a shared
// service or include the CLI's environment-dependent output in diagnostics.
fn app_server_probe(exe: &Path) -> &'static str {
    let Ok(mut child) = background(exe)
        .args(["app-server", "--help"])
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
