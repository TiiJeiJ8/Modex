//! Materialised browser snapshot for one thread, independent of its readers.
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub struct Transcript {
    view: Value,
    pages: HashMap<String, Value>,
    cursors: HashMap<u64, Value>,
}
impl Transcript {
    pub fn reset(&mut self, mut view: Value) {
        if view["retainBefore"] == true {
            let previous = self.view["turns"].as_array();
            if let Some(turns) = view["turns"].as_array_mut()
                && let Some(first) = turns.first()
                && let Some(previous) = previous
                && let Some(index) = previous.iter().position(|turn| turn["id"] == first["id"])
            {
                turns.splice(..0, previous[..index].iter().cloned());
            }
        }
        self.pages.clear();
        for cursor in self.cursors.values_mut() {
            *cursor = view["historyCursor"].clone();
        }
        view["retainBefore"] = false.into();
        self.view = view;
    }
    pub fn subscribe(&mut self, socket: u64) {
        self.cursors
            .insert(socket, self.view["historyCursor"].clone());
    }
    pub fn attach(&mut self, socket: u64) -> Value {
        self.subscribe(socket);
        self.view.clone()
    }
    pub fn leave(&mut self, socket: u64) {
        self.cursors.remove(&socket);
    }
    pub fn history(&mut self, socket: u64, cursor: &Value) -> Result<Option<Value>, &'static str> {
        let invalid = "会话状态已变化，请刷新后再操作。";
        let key = cursor.as_str().filter(|s| !s.is_empty()).ok_or(invalid)?;
        if self.cursors.get(&socket) != Some(cursor) {
            return Err(invalid);
        }
        let Some(page) = self.pages.get(key) else {
            return Ok(None);
        };
        self.cursors.insert(socket, page["historyCursor"].clone());
        Ok(Some(page.clone()))
    }
    pub fn record_page(&mut self, socket: u64, cursor: &Value, page: &Value) {
        if self.cursors.get(&socket) != Some(cursor) {
            return;
        }
        self.pages
            .insert(cursor.as_str().unwrap_or_default().to_owned(), page.clone());
        self.cursors.insert(socket, page["historyCursor"].clone());
    }
    pub fn active(&self) -> bool {
        self.view["turn"]["status"] == "inProgress"
            || matches!(
                self.view["status"].as_str(),
                Some("waiting" | "approval" | "active")
            )
    }
    pub fn update(&mut self, state: &Value) {
        if state["id"] != self.view["id"] || !state.is_object() {
            return;
        }
        if state["turns"].is_array() {
            self.reset(state.clone());
            return;
        }
        // Optional snapshot fields disappear on completion, including questions and goals.
        for key in ["turn", "goal", "mode", "effort", "model", "automaticTitle"] {
            if state.get(key).is_none() {
                self.view.as_object_mut().unwrap().remove(key);
            }
        }
        self.view
            .as_object_mut()
            .unwrap()
            .extend(state.as_object().unwrap().clone());
        let turn = &state["turn"];
        if !turn.is_object() {
            return;
        }
        let Some(turns) = self.view["turns"].as_array_mut() else {
            return;
        };
        if let Some(last) = turns.last_mut().filter(|last| last["id"] == turn["id"]) {
            *last = turn.clone();
        } else {
            turns.push(turn.clone());
        }
    }
    pub fn delta(&mut self, event: &Value) {
        if self.view["id"] != event["threadId"] || self.view["turn"]["id"] != event["turnId"] {
            return;
        }
        let Some(text) = event["delta"].as_str() else {
            return;
        };
        let Some(items) = self.view["turn"]["items"].as_array_mut() else {
            return;
        };
        if let Some(item) = items.iter_mut().find(|item| item["id"] == event["itemId"]) {
            if let Value::String(content) = &mut item["text"] {
                content.push_str(text);
            }
            if let Some(resources) = event.get("resources") {
                item["resources"] = resources.clone();
            }
        }
    }
    pub fn snapshot(&mut self, socket: u64, state: &Value) -> Value {
        self.update(state);
        self.attach(socket)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn independent_pages_and_corrected_final_snapshot() {
        let mut t = Transcript::default();
        let turn = json!({"id":"a","status":"inProgress","items":[{"id":"m","text":"one"}]});
        t.reset(json!({"id":"t","turn":turn,"turns":[turn],"historyCursor":"p"}));
        t.attach(1);
        t.attach(2);
        let cursor = json!("p");
        let page = json!({"turns":[],"historyCursor":null});
        t.record_page(1, &cursor, &page);
        assert!(t.history(1, &cursor).is_err());
        assert_eq!(t.history(2, &cursor), Ok(Some(page)));
        t.delta(&json!({"threadId":"t","turnId":"a","itemId":"m","delta":" two"}));
        assert_eq!(t.view["turn"]["items"][0]["text"], "one two");
        t.update(&json!({"id":"t","turn":{"id":"a","status":"completed","items":[{"id":"m","text":"one two three"}]}}));
        let view = t.attach(3);
        assert_eq!(view["turns"][0], view["turn"]);
        assert!(!t.active());
    }
}
