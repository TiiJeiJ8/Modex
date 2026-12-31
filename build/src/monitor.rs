//! Task transitions are shared across the background reader and live threads.
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

#[derive(Default)]
pub struct Monitor {
    seen: VecDeque<String>,
    waiting: HashMap<String, Wait>,
    occurrence: u64,
}
struct Wait {
    turn: Value,
    kind: String,
    anonymous: bool,
}
impl Monitor {
    fn remember(&mut self, id: &str) -> bool {
        if self.seen.iter().any(|seen| seen == id) {
            return false;
        }
        if self.seen.len() >= 500 {
            self.seen.pop_front();
        }
        self.seen.push_back(id.to_owned());
        true
    }
    pub fn observe(&mut self, task: &Value) -> Vec<Value> {
        let Some(thread) = task["id"].as_str() else {
            return vec![];
        };
        let turn = &task["turnId"];
        let kind = task["status"].as_str().unwrap_or_default();
        let mut ids = Vec::new();
        let prefix = format!("{}:{}:{}", thread, label(turn), kind);
        if matches!(kind, "waiting" | "approval") {
            let same = self
                .waiting
                .get(thread)
                .filter(|prior| prior.turn == *turn && prior.kind == kind);
            let mut anonymous = same.is_some_and(|prior| prior.anonymous);
            let requests = task["requests"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            if requests.is_empty() && same.is_none() {
                self.occurrence += 1;
                anonymous = true;
                ids.push(format!("{prefix}:event-{}", self.occurrence));
            }
            for request in requests {
                let id = format!("{prefix}:request-{}", label(request));
                if anonymous {
                    self.remember(&id);
                    anonymous = false;
                } else {
                    ids.push(id);
                }
            }
            self.waiting.insert(
                thread.to_owned(),
                Wait {
                    turn: turn.clone(),
                    kind: kind.to_owned(),
                    anonymous,
                },
            );
        } else {
            self.waiting.remove(thread);
            if matches!(kind, "completed" | "failed") {
                ids.push(prefix);
            }
        }
        ids.into_iter().filter(|id|self.remember(id)).map(|id|{
            let mut item=json!({"id":id,"threadId":thread,"title":task["title"],"kind":kind,"time":crate::devices::now()});
            if let Some(automatic)=task.get("automaticTitle"){item["automaticTitle"]=automatic.clone();}
            item
        }).collect()
    }
}
fn label(value: &Value) -> String {
    value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| value.to_string())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn polling_and_live_requests_share_one_notification() {
        let mut monitor = Monitor::default();
        let mut task = json!({"id":"thread","turnId":"turn","status":"waiting"});
        assert_eq!(monitor.observe(&task).len(), 1);
        task["requests"] = json!([1]);
        assert!(monitor.observe(&task).is_empty());
        task["requests"] = json!([1, 2]);
        assert_eq!(
            monitor.observe(&task)[0]["id"],
            "thread:turn:waiting:request-2"
        );
        task["status"] = json!("completed");
        assert_eq!(monitor.observe(&task).len(), 1);
        assert!(monitor.observe(&task).is_empty());
    }
}
