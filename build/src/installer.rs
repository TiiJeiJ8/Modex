//! A sibling copy of the launcher finishes the swap after the original exits.
use crate::private_file;
use data_encoding::HEXLOWER;
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{self, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

fn hash(data: &[u8]) -> String {
    HEXLOWER.encode(digest(&SHA256, data).as_ref())
}
fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = private_file::create(path)?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn swap_rollback_and_changed_download() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let target = dir.join("Modex.exe");
        let file = dir.join("update.download");
        let old = b"MZold";
        let new = b"MZnew";
        let job = Job {
            pid: process::id(),
            original: hash(old),
            digest: hash(new),
            args: vec![],
            restart: true,
            failure: dir.join("failed"),
        };
        fs::write(&target, old).unwrap();
        fs::write(&file, b"bad").unwrap();
        assert!(install(&target, &file, &job, || Ok(())).is_err());
        assert_eq!(fs::read(&target).unwrap(), old);
        fs::write(&file, new).unwrap();
        assert!(install(&target, &file, &job, || Err(io::ErrorKind::TimedOut.into())).is_err());
        assert_eq!(fs::read(&target).unwrap(), old);
        fs::write(&file, new).unwrap();
        install(&target, &file, &job, || Ok(())).unwrap();
        assert_eq!(fs::read(&target).unwrap(), new);
        assert!(stage(old, 5, &hash(new)).is_err());
        assert!(stage(new, 4, &hash(new)).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
pub fn confirm() {
    if let Some(path) = env::var_os("MODEX_UPDATE_READY") {
        let _ = write_new(Path::new(&path), b"ready");
    }
}
#[derive(Serialize, Deserialize)]
struct Job {
    pid: u32,
    original: String,
    digest: String,
    args: Vec<String>,
    restart: bool,
    failure: PathBuf,
}
pub struct Staged {
    path: PathBuf,
    digest: String,
    handed_off: bool,
}
impl Drop for Staged {
    fn drop(&mut self) {
        if !self.handed_off {
            let _ = fs::remove_file(&self.path);
        }
    }
}
pub fn stage(data: &[u8], size: usize, expected: &str) -> Result<Staged, &'static str> {
    if data.len() != size || !data.starts_with(b"MZ") || hash(data) != expected {
        return Err("integrity");
    }
    let launcher = env::current_exe().map_err(|_| "download")?;
    let path = launcher.with_added_extension(format!("{}.download", Uuid::new_v4()));
    write_new(&path, data).map_err(|_| "download")?;
    Ok(Staged {
        path,
        digest: expected.into(),
        handed_off: false,
    })
}
impl Staged {
    pub fn handoff(&mut self, directory: &Path, restart: bool, original: &str) -> io::Result<()> {
        let helper = self.path.with_added_extension("installer.exe");
        let bytes = fs::read(env::current_exe()?)?;
        if hash(&bytes) != original {
            return Err(io::Error::other("Launcher changed"));
        }
        let job = Job {
            pid: process::id(),
            original: original.into(),
            digest: self.digest.clone(),
            args: env::args().skip(1).collect(),
            restart,
            failure: directory.join("update-failed"),
        };
        write_new(&helper, &bytes)?;
        let result = (|| {
            let mut child = Command::new(&helper)
                .arg("--install-update")
                .creation_flags(crate::HIDDEN)
                .env_remove("MODEX_UPDATE_READY")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let mut pipe = child.stdin.take().unwrap();
            serde_json::to_writer(&mut pipe, &job)?;
            pipe.flush()?;
            // The helper waits for the launcher's process handle before replacing files.
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(helper);
        } else {
            self.handed_off = true;
        }
        result
    }
}
pub fn current_digest() -> io::Result<String> {
    Ok(hash(&fs::read(env::current_exe()?)?))
}
fn replace(source: &Path, destination: &Path) -> io::Result<()> {
    for attempt in 0..=20 {
        match fs::rename(source, destination) {
            Err(e) if attempt < 20 && matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                thread::sleep(Duration::from_millis(250))
            }
            result => return result,
        }
    }
    unreachable!()
}
fn launch(path: &Path, args: &[String], signal: Option<&Path>) -> io::Result<()> {
    let mut command = Command::new(path);
    command
        .args(args)
        .env_remove("MODEX_UPDATE_READY")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(signal) = signal {
        command.env("MODEX_UPDATE_READY", signal);
    }
    let mut child = command.spawn()?;
    let Some(signal) = signal else { return Ok(()) };
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if fs::read(signal).is_ok_and(|v| v == b"ready") {
            let _ = fs::remove_file(signal);
            return Ok(());
        }
        if child.try_wait()?.is_some() || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_file(signal);
            return Err(io::Error::other("No startup receipt"));
        }
        thread::sleep(Duration::from_millis(100));
    }
}
fn install(
    launcher: &Path,
    staged: &Path,
    job: &Job,
    verify: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let backup = staged.with_added_extension("previous");
    let original = fs::read(launcher)?;
    if hash(&original) != job.original || hash(&fs::read(staged)?) != job.digest {
        return Err(io::Error::other("Update verification failed"));
    }
    write_new(&backup, &original)?;
    if let Err(e) = replace(staged, launcher) {
        let _ = fs::remove_file(backup);
        return Err(e);
    }
    if let Err(e) = verify() {
        if hash(&fs::read(launcher)?) == job.digest {
            replace(&backup, launcher)?;
        }
        return Err(e);
    }
    let _ = fs::remove_file(backup);
    Ok(())
}
fn wait_for_exit(pid: u32) -> io::Result<()> {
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
pub fn run() -> io::Result<()> {
    let helper = env::current_exe()?;
    let staged = helper.with_extension("").with_extension("");
    let stem = staged.with_extension("");
    let launcher = stem.with_extension("");
    if helper != staged.with_added_extension("installer.exe")
        || staged.extension().is_none_or(|s| s != "download")
        || stem
            .extension()
            .and_then(|s| s.to_str())
            .and_then(|s| Uuid::parse_str(s).ok())
            .is_none()
        || launcher
            .extension()
            .is_none_or(|s| !s.eq_ignore_ascii_case("exe"))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let job: Job = serde_json::from_reader(io::stdin().take(1024 * 1024))?;
    let config = env::var_os("MODEX_CONFIG_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Modex")))
        .ok_or(io::ErrorKind::InvalidInput)?;
    if job.failure != config.join("update-failed") || job.pid == 0 || job.pid == process::id() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if let Err(error) = wait_for_exit(job.pid) {
        let _ = fs::remove_file(&staged);
        let _ = fs::write(&job.failure, b"failed");
        return Err(error);
    }
    let signal = staged.with_added_extension(format!("{}.ready", Uuid::new_v4()));
    let result = install(&launcher, &staged, &job, || {
        if job.restart {
            launch(&launcher, &job.args, Some(&signal))
        } else {
            Ok(())
        }
    });
    if result.is_err() {
        let _ = fs::write(&job.failure, b"failed");
        if job.restart && fs::read(&launcher).is_ok_and(|bytes| hash(&bytes) == job.original) {
            let _ = launch(&launcher, &job.args, None);
        }
    }
    let _ = fs::remove_file(staged);
    result
}
// Only retire earlier helper copies of this launcher. An executing Windows
// image cannot be removed, so its cleanup is deferred to the following launch.
pub fn retire_helpers(launcher: &Path) {
    let Some(parent) = launcher.parent() else {
        return;
    };
    let Some(name) = launcher.file_name().and_then(|s| s.to_str()) else {
        return;
    };
    let prefix = format!("{name}.");
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let file = entry.file_name();
        let Some(id) = file
            .to_str()
            .and_then(|s| s.strip_prefix(&prefix))
            .and_then(|s| s.strip_suffix(".download.installer.exe"))
        else {
            continue;
        };
        if Uuid::parse_str(id).is_err() || !entry.file_type().is_ok_and(|ty| ty.is_file()) {
            continue;
        }
        let path = entry.path();
        if !path.with_extension("").with_extension("").exists() {
            let _ = fs::remove_file(path);
        }
    }
}
