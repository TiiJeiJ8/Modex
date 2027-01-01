//! Read only the Codex-owned state used by the catalog and active-turn scan.
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::path::Path;

fn open(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(500))?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
    Ok(db)
}
fn settings(home: &Path) -> Option<Value> {
    let db = open(&home.join(".codex-global-state.sqlite")).ok()?;
    let mut query=db.prepare("SELECT key,value FROM settings WHERE key IN ('local-projects','project-order','thread-project-assignments','projectless-thread-ids','pinned-thread-ids','app-server-pinned-thread-order-v1','unified-sidebar-project-order-v1','app-server-project-id-by-legacy-project-id-by-host','electron-saved-workspace-roots','electron-workspace-root-labels')").ok()?;
    let mut rows = query.query([]).ok()?;
    let mut state = serde_json::Map::new();
    while let Some(row) = rows.next().ok()? {
        let key: String = row.get(0).ok()?;
        let value: String = row.get(1).ok()?;
        state
            .entry(key)
            .or_insert(serde_json::from_str(&value).ok()?);
    }
    (!state.is_empty()).then_some(Value::Object(state))
}
fn active(home: &Path) -> rusqlite::Result<Value> {
    let db = open(&home.join("thread_history_1.sqlite"))?;
    let mut query=db.prepare("SELECT t.thread_id,t.turn_id,(SELECT MAX(i.created_at_ms) FROM thread_items i
        WHERE i.thread_id=t.thread_id AND i.turn_id=t.turn_id) AS last_item_ms FROM thread_turns t
        WHERE t.status='inProgress' AND t.completed_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM thread_turns newer WHERE newer.thread_id=t.thread_id AND newer.rollout_ordinal>t.rollout_ordinal)
        AND (t.started_at>=?1 OR last_item_ms>=?1*1000)")?;
    let since = crate::devices::now() / 1000 - 86400;
    let entries = query
        .query_map([since], |row| {
            let thread: String = row.get(0)?;
            let turn: String = row.get(1)?;
            let last: Option<i64> = row.get(2)?;
            Ok(json!([thread,{"turnId":turn,"lastItemMs":last}]))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Value::Array(entries))
}
// Read terminal exceptions in one pass, including chats that have never been opened here.
pub fn issues(home: &Path) -> rusqlite::Result<std::collections::HashMap<String, String>> {
    let db = open(&home.join("thread_history_1.sqlite"))?;
    let mut query = db.prepare(
        "SELECT t.thread_id, t.status FROM thread_turns t
         WHERE t.status IN ('failed','interrupted') AND NOT EXISTS
         (SELECT 1 FROM thread_turns newer WHERE newer.thread_id=t.thread_id
          AND newer.rollout_ordinal>t.rollout_ordinal)",
    )?;
    query
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

// A second app-server can report an interrupted tail while Desktop is still writing it.
// Keep the status and public items on one read snapshot and never read reasoning payloads.
pub fn latest(home: &Path, thread: &str, include_items: bool) -> rusqlite::Result<Value> {
    let mut db = open(&home.join("thread_history_1.sqlite"))?;
    let tx = db.transaction()?;
    let mut turn = tx.query_row(
        "SELECT turn_id,status,started_at,completed_at FROM thread_turns
        WHERE thread_id=?1 ORDER BY rollout_ordinal DESC LIMIT 1",
        [thread],
        |row| {
            Ok(
                json!({"id":row.get::<_,String>(0)?,"status":row.get::<_,String>(1)?,
            "startedAt":row.get::<_,Option<i64>>(2)?,"completedAt":row.get::<_,Option<i64>>(3)?}),
            )
        },
    )?;
    let since = crate::devices::now() / 1000 - 86400;
    if turn["status"] == "inProgress"
        && (turn["completedAt"].is_number()
            || turn["startedAt"].as_u64().unwrap_or_default() < since)
    {
        let recent: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM thread_items WHERE thread_id=?1 AND turn_id=?2 AND created_at_ms>=?3)",
            rusqlite::params![thread, turn["id"].as_str(), since*1000], |row| row.get(0))?;
        if !recent || turn["completedAt"].is_number() {
            return Ok(Value::Null);
        }
    }
    if !include_items {
        return Ok(turn);
    }
    if let Ok(mut query) = tx.prepare("SELECT item_json FROM thread_items WHERE thread_id=?1 AND turn_id=?2
        AND item_type IN ('userMessage','agentMessage','commandExecution','mcpToolCall','dynamicToolCall','fileChange')
        ORDER BY rollout_ordinal DESC LIMIT 128") {
        let mut rows = query.query([Some(thread),turn["id"].as_str()])?;
        let mut items = vec![];
        while let Some(row) = rows.next()? {
            if let Ok(item) = serde_json::from_str::<Value>(&row.get::<_,String>(0)?) && item["id"].is_string() {
                items.push(item);
            }
        }
        items.reverse();
        turn["items"] = items.into();
    }
    Ok(turn)
}

// Only positive, terminal references can release old uploads during a partial service scan.
pub fn upload_usage(home: &Path) -> rusqlite::Result<Vec<(String, bool)>> {
    let db = open(&home.join("thread_history_1.sqlite"))?;
    let mut query = db.prepare(
        "SELECT i.item_json,t.status FROM thread_items i
        LEFT JOIN thread_turns t ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id
        WHERE i.item_type='userMessage' AND instr(i.item_json,'modex-uploads')>0",
    )?;
    let mut rows = query.query([])?;
    let mut usage = vec![];
    while let Some(row) = rows.next()? {
        let raw: String = row.get(0)?;
        let item: Value = serde_json::from_str(&raw).map_err(|_| rusqlite::Error::InvalidQuery)?;
        let status: Option<String> = row.get(1)?;
        let finished = matches!(
            status.as_deref(),
            Some("completed" | "failed" | "interrupted")
        );
        usage.extend(
            crate::views::input_uploads(crate::views::list(&item["content"]))
                .map(|id| (id, finished)),
        );
    }
    Ok(usage)
}

fn origins(home: &Path) -> rusqlite::Result<Value> {
    let db = open(&home.join("state_5.sqlite"))?;
    let mut query = db.prepare("SELECT id, attached_thread_parent_id FROM threads WHERE attached_thread_parent_id IS NOT NULL AND thread_source='user' AND archived=0")?;
    let mut origins = json!({});
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        origins[id] = row.get::<_, String>(1)?.into();
    }
    Ok(origins)
}

pub fn read(home: &Path, kind: &str) -> Value {
    if !home.is_absolute() {
        return Value::Null;
    }
    match kind {
        "origins" => origins(home).unwrap_or_default(),
        "active" => active(home).unwrap_or_else(|_| json!([])),
        "settings" => settings(home).unwrap_or_else(|| {
            let mut state = std::fs::read(home.join(".codex-global-state.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .unwrap_or_else(|| json!({}));
            if let Some(Value::Object(base)) = state
                .get_mut("electron-persisted-atom-state")
                .map(Value::take)
            {
                let mut merged = base;
                if let Value::Object(fields) = state {
                    merged.extend(fields)
                }
                return Value::Object(merged);
            }
            state
        }),
        _ => Value::Null,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_is_read_only_and_ignores_superseded_turns() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        assert_eq!(read(&dir, "active"), json!([]));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let path = dir.join("thread_history_1.sqlite");
        Connection::open(&path).unwrap().execute_batch("CREATE TABLE thread_turns(thread_id,turn_id,status,completed_at,started_at,rollout_ordinal);CREATE TABLE thread_items(thread_id,turn_id,created_at_ms);INSERT INTO thread_turns VALUES('a','old','inProgress',NULL,unixepoch(),1),('a','new','inProgress',NULL,unixepoch(),2);").unwrap();
        assert!(
            open(&path)
                .unwrap()
                .execute_batch("DELETE FROM thread_turns")
                .is_err()
        );
        assert_eq!(
            read(&dir, "active"),
            json!([["a",{"turnId":"new","lastItemMs":null}]])
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
