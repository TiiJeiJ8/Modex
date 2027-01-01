//! Opt-in Codex event hints. The normal history reader remains authoritative.
use crate::{
    devices::{now, write_json},
    views::{list, text},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const EVENTS: [&str; 7] = [
    "UserPromptSubmit",
    "PreModelRequest",
    "PostModelRequest",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "Interrupt",
];
const FLAG: &str = " --modex-hook-v1";
fn home() -> io::Result<PathBuf> {
    env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|p| p.join(".codex")))
        .filter(|p| p.is_absolute())
        .ok_or_else(invalid)
}
fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn command() -> io::Result<String> {
    let exe = env::current_exe()?;
    let path = crate::paths::display_path(exe.to_str().ok_or_else(invalid)?);
    if path
        .chars()
        .any(|c| c.is_control() || matches!(c, '"' | '%' | '!' | '$' | '`'))
    {
        return Err(invalid());
    }
    Ok(format!("\"{path}\"{FLAG}"))
}
fn ours(handler: &Value) -> bool {
    handler["type"] == "command"
        && text(&handler["command"])
            .strip_suffix(FLAG)
            .and_then(|s| s.strip_prefix('"'))
            .and_then(|s| s.strip_suffix('"'))
            .is_some_and(|s| Path::new(s).is_absolute() && !s.contains('"'))
}
fn read(path: &Path) -> io::Result<Value> {
    match fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(
            bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes),
        )?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e),
    }
}
fn configure(root: &Path, op: &str, cmd: &str) -> io::Result<Value> {
    let path = root.join("hooks.json");
    if path.is_symlink() {
        return Err(invalid());
    }
    let _lock = if op == "status" {
        None
    } else {
        fs::create_dir_all(root)?;
        let file = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join(".modex-hooks.lock"))?;
        file.try_lock().map_err(io::Error::other)?;
        Some(file)
    };
    let original = read(&path)?;
    let mut updated = original.clone();
    let hooks = updated
        .as_object_mut()
        .ok_or_else(invalid)?
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(invalid)?;
    let mut count = 0;
    for event in EVENTS {
        if let Some(rows) = hooks.get_mut(event) {
            let groups = rows.as_array_mut().ok_or_else(invalid)?;
            let was_empty = groups.is_empty();
            groups.retain_mut(|group| {
                let Some(handlers) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
                    return true;
                };
                let before = handlers.len();
                handlers.retain(|handler| {
                    if !ours(handler) {
                        return true;
                    }
                    count += 1;
                    false
                });
                before == 0 || !handlers.is_empty()
            });
            if !was_empty && groups.is_empty() {
                hooks.remove(event);
            }
        }
        if op != "remove" {
            hooks
                .entry(event)
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .ok_or_else(invalid)?
                .push(json!({"hooks":[{"type":"command","command":cmd,"timeout":3}]}));
        }
    }
    let enabled = root.join(".modex-events");
    if enabled.is_symlink() {
        return Err(invalid());
    }
    if op != "status" && original != updated && (count > 0 || op != "remove") {
        if read(&path)? != original {
            return Err(invalid());
        }
        write_json(&path, &updated)?;
    }
    if op == "enable" || op == "repair" {
        fs::create_dir_all(&enabled)?;
    }
    if op == "remove" && enabled.is_dir() {
        collect(root);
        let _ = fs::remove_dir(&enabled);
    }
    let installed = op != "remove" && (op != "status" || count > 0);
    Ok(
        json!({"installed":installed,"repair":installed && (!enabled.is_dir() || (op=="status" && updated!=original))}),
    )
}
pub async fn settings(op: &str) -> Result<Value, &'static str> {
    if !matches!(op, "status" | "enable" | "repair" | "remove") {
        return Err("无效操作。");
    }
    let op = op.to_owned();
    tokio::task::spawn_blocking(move || configure(&home()?, &op, &command()?))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or("无法更新 Codex Hooks，请检查 hooks.json 的格式和写入权限。")
}
pub fn trust(data: &Value) -> &'static str {
    let Ok(cmd) = command() else { return "unknown" };
    let mut events = std::collections::HashSet::new();
    for hook in list(&data["data"]).iter().flat_map(|g| list(&g["hooks"])) {
        if hook["command"] != cmd || hook["source"] != "user" {
            continue;
        }
        if hook["enabled"] != true || !matches!(text(&hook["trustStatus"]), "trusted" | "managed") {
            return "pending";
        }
        events.insert(text(&hook["eventName"]));
    }
    if EVENTS
        .iter()
        .all(|name| events.iter().any(|e| e.eq_ignore_ascii_case(name)))
    {
        "trusted"
    } else {
        "unknown"
    }
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
// Called before Host startup. Discard prompts, tool arguments and model output.
pub fn notify() -> io::Result<()> {
    let input: Value = serde_json::from_reader(io::stdin().lock().take(8 * 1024 * 1024))?;
    let event = text(&input["hook_event_name"]);
    let thread = text(&input["session_id"]);
    let turn = text(&input["turn_id"]);
    if !EVENTS.contains(&event) || !id(thread) || !id(turn) {
        return Ok(());
    }
    let dir = home()?.join(".modex-events");
    if !dir.is_dir() || dir.is_symlink() {
        return Ok(());
    }
    let path = dir.join(format!("modex-{thread}.json"));
    write_json(
        &path,
        &json!({"event":event,"thread":thread,"turn":turn,"at":now()}),
    )
}
fn collect(root: &Path) -> Vec<Value> {
    let dir = root.join(".modex-events");
    let mut out = Vec::new();
    if dir.is_symlink() {
        return out;
    }
    let Ok(files) = fs::read_dir(&dir) else {
        return out;
    };
    for entry in files.flatten() {
        let name = entry.file_name();
        let Some(key) = name
            .to_str()
            .and_then(|s| s.strip_prefix("modex-"))
            .and_then(|s| s.strip_suffix(".json"))
        else {
            continue;
        };
        if !id(key) || !entry.file_type().is_ok_and(|ty| ty.is_file()) {
            continue;
        }
        let claim = dir.join(format!("{}.pending", uuid::Uuid::new_v4()));
        if fs::rename(entry.path(), &claim).is_err() {
            continue;
        }
        if let Ok(file) = fs::File::open(&claim)
            && let Ok(data) = serde_json::from_reader::<_, Value>(file.take(512))
            && data["thread"] == key
            && id(text(&data["turn"]))
            && EVENTS.contains(&text(&data["event"]))
            && data["at"]
                .as_u64()
                .is_some_and(|t| t.abs_diff(now()) < 120_000)
        {
            out.push(json!({"type":"hook","thread":key,"turn":data["turn"],"event":data["event"],"at":data["at"]}));
        }
        let _ = fs::remove_file(claim);
    }
    out
}
// A Stop can arrive before history commits. Only mark an unread completion for the
// exact turn confirmed by the local history database.
#[derive(Default)]
pub struct Activity {
    pub last: u64,
    finished: HashMap<String, (String, u64)>,
}
impl Activity {
    pub fn record(&mut self, row: &Value) {
        let at = row["at"].as_u64().unwrap_or_default();
        self.last = self.last.max(at);
        self.finished
            .retain(|_, (_, time)| now().saturating_sub(*time) < 120_000);
        if row["confirmed"] == true {
            self.finished.insert(
                text(&row["thread"]).to_owned(),
                (text(&row["turn"]).to_owned(), at),
            );
        }
    }
    pub fn annotate(&self, threads: &mut [Value]) {
        if self.finished.is_empty() {
            return;
        }
        for row in threads {
            if matches!(text(&row["status"]), "idle" | "history")
                && let Some((turn, at)) = self.finished.get(text(&row["id"]))
                && now().saturating_sub(*at) < 120_000
            {
                row["finishedTurn"] = turn.clone().into();
            }
        }
    }
}

async fn confirm(root: PathBuf, mut row: Value, tx: mpsc::Sender<Value>) {
    for delay in [300, 600, 1200, 2400] {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        if tx.is_closed() {
            return;
        }
        let home = root.clone();
        let thread = text(&row["thread"]).to_owned();
        let Ok(Ok(turn)) =
            tokio::task::spawn_blocking(move || crate::catalog::latest(&home, &thread, false))
                .await
        else {
            continue;
        };
        if turn["id"] == row["turn"]
            && matches!(
                text(&turn["status"]),
                "completed" | "interrupted" | "failed"
            )
        {
            row["confirmed"] = (turn["status"] == "completed").into();
            let _ = tx.send(row).await;
            return;
        }
    }
}
pub fn notices(stop: CancellationToken) -> mpsc::Receiver<Value> {
    let (tx, rx) = mpsc::channel(32);
    let Ok(root) = home() else { return rx };
    tokio::spawn(async move {
        let mut seen = HashMap::new();
        loop {
            let delay = if root.join(".modex-events").is_dir() {
                180
            } else {
                1500
            };
            tokio::select! { _=stop.cancelled()=>break,_=tokio::time::sleep(Duration::from_millis(delay))=>{} }
            if delay == 1500 {
                continue;
            }
            let path = root.clone();
            let rows = tokio::task::spawn_blocking(move || collect(&path))
                .await
                .unwrap_or_default();
            if rows.is_empty() {
                continue;
            }
            seen.retain(|_, time: &mut u64| now().saturating_sub(*time) < 2000);
            for row in rows {
                let key = (
                    row["thread"].clone(),
                    row["turn"].clone(),
                    row["event"].clone(),
                );
                if seen
                    .get(&key)
                    .is_some_and(|time| now().saturating_sub(*time) < 300)
                {
                    continue;
                }
                seen.insert(key, now());
                if matches!(text(&row["event"]), "Stop" | "Interrupt") {
                    tokio::spawn(confirm(root.clone(), row.clone(), tx.clone()));
                }
                if tx.send(row).await.is_err() {
                    return;
                }
            }
        }
    });
    rx
}
