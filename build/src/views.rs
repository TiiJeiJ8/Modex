//! V1 browser projections. Never expose upstream protocol objects as resources.
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::LazyLock,
};
pub const ASK: &str = r###"# Modex Ask
For this turn, keep the user’s task, language, chosen Skills, their workflow and deliverables. Use native request_user_input cards for decisions throughout the task, including Skill questionnaires normally written as numbered lists.
If the request is just /ask, ask about the most important unresolved decision in context, or clarify the topic first. Otherwise check available facts yourself and ask only for decisions or missing information that matter.
Ask 1–3 independent questions per call with short headers and 2–3 distinct options each. When you have a recommendation, put it first and explain the tradeoff. Allow a custom answer when supported.
Wait for answers before proceeding with dependent work. Follow up with more calls as needed, respecting custom answers and keeping unanswered decisions open. For genuinely open-ended questions or if the tool is unavailable or fails, explain briefly and ask in plain text, then wait.

"###;
pub const NO_ASK: &str = r###"# Modex No Ask
For this turn, do not call request_user_input or any other interactive question tool. Do not pause for a questionnaire, including one from a Skill. Preserve the task, language and deliverables.
Check available facts, use reasonable reversible assumptions and state material assumptions in your result. If essential information or authorization is missing, complete independent work and report the blocker. Never infer consent or bypass required approvals.

"###;
pub const ANNOTATIONS: &str = r###"# Response annotations:
Each item contains text selected from an earlier Codex response and may include a user comment. Use the selections as context and address the comments in order. Refer to each with `:codex-annotation{index="N" id="ID"}` using its one-based array position and exact id (omit id if absent).
<response-annotations>
"###;

pub fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
pub fn pick(v: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|k| v.get(k).map(|value| (k.to_string(), value.clone())))
            .collect(),
    )
}
pub fn merge(v: &mut Value, other: Value) {
    if let (Some(dst), Value::Object(src)) = (v.as_object_mut(), other) {
        dst.extend(src)
    }
}
pub fn status(v: &Value) -> &'static str {
    match text(&v["type"]) {
        "active"
            if list(&v["activeFlags"])
                .iter()
                .any(|f| f == "waitingOnApproval") =>
        {
            "approval"
        }
        "active"
            if list(&v["activeFlags"])
                .iter()
                .any(|f| f == "waitingOnUserInput") =>
        {
            "waiting"
        }
        "active" => "active",
        "idle" => "idle",
        _ => "unknown",
    }
}
fn body(raw: &str) -> (&str, Option<bool>, Vec<&str>, Option<Value>) {
    let (raw, policy) = if let Some(s) = raw.strip_prefix(NO_ASK) {
        (s, Some(false))
    } else if let Some(s) = raw.strip_prefix(ASK) {
        (s, Some(true))
    } else {
        (raw, None)
    };
    if (raw
        .trim_start()
        .starts_with("# Files mentioned by the user:")
        || raw.trim_start().starts_with("# Response annotations:"))
        && let Some((prefix, request)) = raw.split_once("\n\n## My request:\n")
    {
        let files = prefix
            .lines()
            .take_while(|line| !line.starts_with("# Response annotations:"))
            .filter_map(|line| line.strip_prefix("- "))
            .collect();
        let notes = prefix
            .split_once("<response-annotations>")
            .and_then(|(_, s)| s.split_once("</response-annotations>"))
            .and_then(|(s, _)| serde_json::from_str(s).ok());
        return (request, policy, files, notes);
    }
    (raw, policy, vec![], None)
}
pub fn summary(raw: &Value) -> Value {
    let mut info = pick(raw, &["id", "cwd", "projectId", "historyMode", "model"]);
    let mut title = text(&raw["name"]).trim();
    let preview = text(&raw["preview"]).trim();
    if title.is_empty() {
        title = body(preview).0.trim();
    }
    if title.is_empty()
        || title.starts_with("# Files mentioned by the user:")
        || title.starts_with("# Response annotations:")
    {
        info["automaticTitle"] = true.into();
        title = if preview.is_empty() {
            "新会话"
        } else {
            "附件会话"
        };
    }
    info["title"] = title.chars().take(120).collect::<String>().into();
    let cwd = text(&raw["cwd"]);
    info["project"] = Path::new(cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(cwd)
        .into();
    info["desktop"] = (raw["originator"] == "Codex Desktop").into();
    info["status"] = status(&raw["status"]).into();
    for (src, dst) in [
        ("reasoningEffort", "effort"),
        ("createdAt", "created"),
        ("updatedAt", "updated"),
    ] {
        if let Some(val) = raw.get(src) {
            info[dst] = val.clone();
        }
    }
    info
}
pub fn redact(s: &str) -> String {
    static SECRETS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)-----BEGIN [\w ]*PRIVATE KEY-----.*?(?:-----END [\w ]*PRIVATE KEY-----|$)|\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,})\b|((?:\b(?:Bearer|Basic)\s+|\b[\w-]*(?:password|passphrase|token|secret|cookie|api[_-]?key|authorization|credential|private[_-]?key)["']?\s*(?:[=:]\s*|\s+)))(?:"[^"]*"|'[^']*'|[^\s,;]+)"#).unwrap()
    });
    SECRETS.replace_all(s, "$1[已隐藏]").into_owned()
}
pub fn input_uploads(parts: &[Value]) -> impl Iterator<Item = String> + '_ {
    parts.iter().flat_map(|part| {
        text(part.get("path").unwrap_or(&part["text"]))
            .lines()
            .filter_map(|line| {
                upload_id(Path::new(line.strip_prefix("- ").unwrap_or(line))).map(str::to_owned)
            })
    })
}

pub fn upload_id(file: &Path) -> Option<&str> {
    let folder = file.parent()?;
    let id = folder.file_name()?.to_str()?;
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let root = crate::platform::paths::upload_root(&std::env::temp_dir());
    let scope = folder.parent()?;
    (scope == root
        || (scope.parent() == Some(root.as_path())
            && scope.file_name()?.to_str()?.starts_with("host-")))
    .then_some(id)
}
#[derive(Default)]
pub struct Files {
    pub cwd: PathBuf,
    pub files: HashMap<String, Value>,
    urls: HashMap<PathBuf, String>,
}
impl Files {
    fn register(&mut self, target: &str, image: bool) -> Option<Value> {
        if target.is_empty() || target.len() > 8192 {
            return None;
        }
        let local = crate::platform::paths::resource_target(target);
        static LINE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?:#L\d+(?:C\d+)?|:\d+(?::\d+)?)$").unwrap());
        let decoded;
        let stripped;
        let path = if image || upload_id(Path::new(local)).is_some() {
            local
        } else {
            decoded = percent_encoding::percent_decode_str(local)
                .decode_utf8()
                .ok()?;
            stripped = LINE.replace(&decoded, "");
            stripped.as_ref()
        };
        if !crate::platform::paths::allowed_resource_path(path) {
            return None;
        }
        let file = std::path::absolute(self.cwd.join(path)).ok()?;
        let ext = file
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let upload = upload_id(&file);
        let mime = match ext.as_str() {
            _ if upload.is_some() && !image => None,
            "png" => Some("image/png"),
            "jpg" | "jpeg" => Some("image/jpeg"),
            "gif" => Some("image/gif"),
            "webp" => Some("image/webp"),
            "avif" => Some("image/avif"),
            "webm" => Some("video/webm"),
            "mp4" => Some("video/mp4"),
            "mov" => Some("video/quicktime"),
            "mp3" => Some("audio/mpeg"),
            "wav" => Some("audio/wav"),
            "m4a" => Some("audio/mp4"),
            "md" | "txt" | "pdf" | "csv" | "docx" | "pptx" | "xlsx" | "js" | "mjs" | "jsx"
            | "ts" | "tsx" | "vue" | "css" | "html" | "py" | "go" | "rs" | "java" | "c" | "h"
            | "cpp" | "cs" | "json" => None,
            _ => return None,
        };
        let kind = mime.and_then(|s| s.split_once('/')).map_or("file", |p| p.0);
        if image && kind != "image" {
            return None;
        }
        let root = if let Ok(relative) = file.strip_prefix(&self.cwd) {
            if relative.iter().any(|part| {
                let name = part.to_string_lossy().to_ascii_lowercase();
                name.starts_with('.')
                    || matches!(
                        name.split('.').next(),
                        Some("secret" | "secrets" | "credential" | "credentials")
                    )
            }) {
                return None;
            }
            Some(self.cwd.clone())
        } else if upload.is_some() || image {
            None
        } else if mime.is_some() && file.starts_with(std::env::temp_dir()) {
            Some(std::env::temp_dir())
        } else {
            return None;
        };
        let url = self.urls.entry(file.clone()).or_insert_with(|| {
            format!(
                "/resource/{}",
                data_encoding::BASE64URL_NOPAD
                    .encode(&crate::devices::random::<18>().expect("system rng"))
            )
        });
        self.files
            .insert(url.clone(), json!({"file":file,"root":root,"mime":mime}));
        let mut item =
            json!({"target":target,"url":url,"kind":kind,"name":file.file_name()?.to_str()?});
        if let Some(id) = upload {
            item["uploadId"] = id.into();
        }
        Some(item)
    }
    pub fn links(&mut self, s: &str) -> Option<Value> {
        if !s.contains("](") {
            return None;
        }
        static LINKS: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\]\(<?([^)>\n]+)>?\)").unwrap());
        let mut values = Vec::new();
        for capture in LINKS.captures_iter(s) {
            if let Some(item) = self.register(&capture[1], false)
                && !values.contains(&item)
            {
                values.push(item);
            }
        }
        Some(Value::Array(values))
    }
}

pub fn marker(kind: &str, name: &str) -> String {
    let prefix = if kind == "skill" { '$' } else { '@' };
    if name.contains(char::is_whitespace) {
        format!("{prefix}\"{name}\"")
    } else {
        format!("{prefix}{name}")
    }
}
fn user(raw: &Value, files: &mut Files) -> Value {
    let mut parts = vec![];
    let mut images = vec![];
    let mut mentions = vec![];
    let mut remote = 0;
    for part in list(&raw["content"]) {
        match text(&part["type"]) {
            "text" => {
                parts.push(text(&part["text"]));
                for element in list(part.get("text_elements").unwrap_or(&part["textElements"])) {
                    let value = text(&element["placeholder"]);
                    if value.starts_with(['@', '$']) {
                        let kind = if value.starts_with('$') {
                            "skill"
                        } else {
                            "file"
                        };
                        let m =
                            json!({"marker":value,"name":value[1..].trim_matches('"'),"type":kind});
                        if !mentions.contains(&m) {
                            mentions.push(m)
                        }
                    }
                }
            }
            "skill" => {
                let name = text(&part["name"]);
                let m = json!({"marker":marker("skill",name),"name":name,"type":"skill"});
                if !mentions.contains(&m) {
                    mentions.push(m)
                }
            }
            "mention" => {}
            "localImage" => {
                if let Some(image) = files.register(text(&part["path"]), true) {
                    images.push(image)
                } else {
                    parts.push("[附件]")
                }
            }
            kind => {
                if kind == "image" {
                    remote += 1
                }
                parts.push("[附件]")
            }
        }
    }
    let original = parts.join("\n");
    let (message, ask, paths, notes) = body(&original);
    let uploads = paths.iter().all(|p| upload_id(Path::new(p)).is_some());
    if uploads {
        images.extend(paths.into_iter().filter_map(|p| files.register(p, false)));
    }
    let visible = if uploads || !images.is_empty() || notes.is_some() {
        message
    } else {
        &original
    };
    let mut item =
        json!({"role":"user","text":visible,"images":images,"attachments":images.len()+remote});
    if let Some(ask) = ask {
        item["ask"] = ask.into()
    }
    if let Some(notes) = notes {
        item["annotations"] = notes
    }
    if !mentions.is_empty() {
        item["mentions"] = mentions.into()
    }
    item
}
pub fn change(raw: &Value) -> Value {
    let diff = text(&raw["diff"]);
    let kind = raw["kind"]["type"].as_str().unwrap_or("update");
    let (mut added, mut removed) = (0, 0);
    for line in diff.lines() {
        if kind == "add" || (kind == "update" && line.starts_with('+') && !line.starts_with("+++ "))
        {
            added += 1
        }
        if kind == "delete"
            || (kind == "update" && line.starts_with('-') && !line.starts_with("--- "))
        {
            removed += 1
        }
    }
    json!({"path":raw["path"],"kind":kind,"added":added,"removed":removed,"diff":diff.chars().take(50000).collect::<String>(),"clipped":diff.encode_utf16().count()>50000})
}
fn issue(raw: &Value, output: &str) -> Option<(&'static str, &'static str)> {
    let nonzero = raw["exitCode"].as_i64().is_some_and(|v| v != 0);
    let failed =
        raw["status"] == "failed" || raw["success"] == false || !raw["error"].is_null() || nonzero;
    let output = output.to_lowercase();
    match text(&raw["status"]) {
        "denied" | "declined" | "rejected" => Some(("approvalDenied", "授权已拒绝")),
        "interrupted" | "cancelled" | "canceled" => Some(("interrupted", "执行已中断")),
        _ if !failed => None,
        _ if [
            "access denied",
            "access is denied",
            "permission denied",
            "operation not permitted",
            "eacces",
            "eperm",
            "权限不足",
            "拒绝访问",
            "权限被拒绝",
        ]
        .iter()
        .any(|w| output.contains(w)) =>
        {
            Some(("permissionDenied", "权限不足"))
        }
        _ if [
            "enoent",
            "enotdir",
            "eisdir",
            "erofs",
            "no such file or directory",
            "找不到指定的文件",
        ]
        .iter()
        .any(|w| output.contains(w)) =>
        {
            Some(("fileAccess", "文件访问异常"))
        }
        _ if raw["type"] == "commandExecution" && nonzero => Some(("commandExit", "命令非零退出")),
        _ if raw["type"] == "commandExecution" => Some(("commandError", "命令执行异常")),
        _ if raw["type"] == "error" => Some(("turnError", "本轮执行失败")),
        _ => Some(("toolError", "工具调用异常")),
    }
}
pub fn item(raw: &Value, files: &mut Files, running: bool, sequence: usize) -> Option<Value> {
    let kind = text(&raw["type"]);
    let mut result = match kind {
        "reasoning" => return None,
        "userMessage" => user(raw, files),
        "agentMessage" | "plan" => {
            let mut item = pick(raw, &["text", "phase"]);
            item["role"] = if kind == "plan" { "plan" } else { "agent" }.into();
            if let Some(links) = files.links(text(&raw["text"])) {
                item["resources"] = links
            }
            item
        }
        "fileChange" => {
            json!({"role":"changes","files":list(&raw["changes"]).iter().map(change).collect::<Vec<_>>()})
        }
        "commandExecution" => {
            let mut item = pick(raw, &["exitCode", "durationMs"]);
            merge(
                &mut item,
                json!({"role":"tool","kind":"command","label":redact(text(&raw["command"])).chars().take(512).collect::<String>()}),
            );
            if running
                && let Some(action) = list(&raw["commandActions"])
                    .iter()
                    .rev()
                    .find(|a| matches!(text(&a["type"]), "read" | "listFiles" | "search"))
            {
                item["action"] = pick(action, &["type"]);
                if action["type"] == "read" {
                    item["action"]["name"] = text(action.get("name").unwrap_or(&action["path"]))
                        .rsplit(['/', '\\'])
                        .next()
                        .unwrap_or_default()
                        .into();
                }
            }
            item
        }
        "contextCompaction" => json!({"role":"tool","kind":kind}),
        "imageView" | "imageGeneration" => {
            let path = raw["path"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| text(&raw["savedPath"]));
            let mut item =
                json!({"role":"tool","kind":kind,"label":path.rsplit(['/', '\\']).next()});
            if let Some(image) = files.register(path, true) {
                item["image"] = image
            }
            item
        }
        "webSearch" => {
            json!({"role":"tool","kind":"search","label":text(&raw["query"]).chars().take(300).collect::<String>()})
        }
        "subAgentActivity" => {
            json!({"role":"tool","kind":"call","agentTool":raw["kind"],"label":format!("子智能体 · {}",text(&raw["agentPath"]))})
        }
        "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" => {
            let label = [raw.get("server").unwrap_or(&raw["namespace"]), &raw["tool"]]
                .into_iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" · ");
            let mut item = json!({"role":"tool","kind":"call","label":label});
            if kind == "collabAgentToolCall" {
                item["agentTool"] = raw["tool"].clone()
            }
            item
        }
        "error" => json!({"role":"tool","kind":"error","label":redact(text(&raw["error"]))}),
        _ => {
            let mut item = json!({"role":"system","kind":"unknown","label":kind});
            if let Some(s) = raw["text"].as_str().or(raw["message"].as_str()) {
                item["text"] = redact(s).into()
            }
            item
        }
    };
    merge(
        &mut result,
        pick(raw, &["id", "startedAtMs", "completedAtMs"]),
    );
    result["status"] = raw["status"]
        .as_str()
        .unwrap_or(if running { "inProgress" } else { "completed" })
        .into();
    result["sourceType"] = kind.into();
    result["sequence"] = sequence.into();
    result["layer"] = match text(&result["role"]) {
        "agent" if result["phase"] == "commentary" => "execution",
        "user" | "agent" | "plan" => "output",
        "system" => "system",
        _ if kind == "contextCompaction" => "system",
        _ if result["image"].is_object() => "output",
        _ => "execution",
    }
    .into();
    if matches!(text(&result["role"]), "tool" | "changes") {
        if let Some(ms) = raw.get("durationMs") {
            result["durationMs"] = ms.clone();
        }
        let output = [
            "aggregatedOutput",
            "error",
            "result",
            "contentItems",
            "agentsStates",
        ]
        .iter()
        .map(|k| &raw[*k])
        .find(|v| !v.is_null())
        .map(|v| {
            redact(
                &v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string()),
            )
        });
        if let Some((category, label)) = issue(raw, output.as_deref().unwrap_or_default()) {
            result["issue"] = label.into();
            result["issueCategory"] = category.into();
        }
        if (kind == "commandExecution" || result.get("issue").is_some())
            && let Some(output) = output
        {
            result["output"] = output
                .chars()
                .skip(output.chars().count().saturating_sub(16000))
                .collect::<String>()
                .into();
        }
    }
    Some(result)
}
pub fn decisions(turn: &mut Value, records: &[Value]) {
    let id = turn["id"].clone();
    let Some(items) = turn["items"].as_array_mut() else {
        return;
    };
    let mut next = 0;
    for record in records.iter().filter(|r| r["turnId"] == id) {
        items.retain(|i| i["id"] != record["id"]);
        let index = items
            .iter()
            .position(|i| i["id"] == record["afterItemId"])
            .map(|n| n + 1)
            .unwrap_or_else(|| record["position"].as_u64().unwrap_or(items.len() as u64) as usize)
            .max(next)
            .min(items.len());
        let label = if record["status"] == "skipped" {
            "已跳过提问".to_owned()
        } else {
            list(&record["fields"])
                .iter()
                .map(|f| {
                    list(&record["answers"][text(&f["id"])]["answers"])
                        .iter()
                        .map(text)
                        .collect::<Vec<_>>()
                        .join("、")
                })
                .collect::<Vec<_>>()
                .join(" · ")
        };
        let mut entry = record.clone();
        merge(
            &mut entry,
            json!({"role":"decision","sourceType":"modexDecision","layer":"decision","text":label}),
        );
        if let Some(at) = record.get("submittedAtMs") {
            entry["completedAtMs"] = at.clone();
        }
        items.insert(index, entry);
        next = index + 1;
    }
    for (index, item) in items.iter_mut().enumerate() {
        item["sequence"] = index.into();
    }
}
pub fn turn(raw: &Value, files: &mut Files, records: &[Value]) -> Value {
    let mut result = pick(
        raw,
        &["id", "status", "startedAt", "completedAt", "durationMs"],
    );
    let mut items = vec![];
    let tail = list(&raw["items"]).last();
    let active = raw["status"] == "inProgress";
    for entry in list(&raw["items"]) {
        if let Some(item) = item(
            entry,
            files,
            active && entry["type"] == "contextCompaction" && Some(entry) == tail,
            items.len(),
        ) {
            items.push(item)
        }
    }
    if let Some(error) = raw["error"]["message"].as_str() {
        result["error"] = redact(error).into();
        if raw["status"] == "failed" && !items.iter().any(|i| i["sourceType"] == "error") {
            items.push(json!({"id":format!("{}-error",text(&raw["id"])),"sourceType":"error","role":"tool","kind":"error","layer":"execution","sequence":items.len(),"status":"failed","label":redact(error),"issue":"本轮执行失败","issueCategory":"turnError"}));
        }
    }
    result["thinking"] = (active
        && tail.is_none_or(|i| i["type"] == "reasoning" || i["type"] == "userMessage"))
    .into();
    result["items"] = items.into();
    decisions(&mut result, records);
    result
}
