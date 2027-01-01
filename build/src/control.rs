//! Device-scoped write access. The session actor serializes decisions with turn events.
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

pub const BLOCKED: &str = "当前设备仅可查看此会话，请先核对控制权。";
pub const CHANGED: &str = "会话状态已变化，请刷新后再操作。";
#[derive(Default)]
pub struct Control {
    turn: Option<String>,
    running: bool,
    uncertain: bool,
    writer: Option<String>,
    read_only: HashSet<String>,
    release: bool,
    waiter: Option<String>,
    reserved_until: Option<Instant>,
    pub revision: u64,
}
impl Control {
    pub fn observe(&mut self, view: &Value) {
        let turn = &view["turn"];
        let status = view["status"].as_str().unwrap_or_default();
        let running = turn["status"] == "inProgress"
            || matches!(status, "active" | "approval" | "waiting")
            || view["externalTurnId"].is_string();
        let id = view["externalTurnId"]
            .as_str()
            .or_else(|| turn["id"].as_str());
        if matches!(status, "conflict" | "unknown") || status.is_empty() && !turn.is_object() {
            self.invalidate();
            return;
        }
        if self.turn.as_deref() == id && running == self.running && !self.uncertain {
            return;
        }
        if self.running && (!running || self.turn.as_deref() != id) {
            if let Some(writer) = self.writer.take()
                && self.release
            {
                self.read_only.insert(writer);
            }
            self.release = false;
            if !running && self.waiter.is_some() {
                self.reserved_until = Some(Instant::now() + Duration::from_secs(30));
            }
        }
        if running && (self.reserved_until.take().is_some() || self.turn.as_deref() != id) {
            self.waiter = None;
        }
        self.turn = id.map(str::to_owned);
        self.running = running;
        self.uncertain = false;
        self.revision += 1;
    }
    pub fn needs_check(&self) -> bool {
        self.running && (self.writer.is_none() || self.waiter.is_some() || self.release)
    }
    pub fn can_retire(&self) -> bool {
        self.read_only.is_empty() && self.waiter.is_none() && !self.running
    }
    pub fn invalidate(&mut self) {
        if !self.uncertain {
            self.uncertain = true;
            self.revision += 1;
        }
    }
    pub fn claim(&mut self, view: &Value, device: &str) {
        self.observe(view);
        if self.running && view["turn"]["status"] == "inProgress" {
            self.writer = Some(device.into());
        }
        if self.waiter.as_deref() == Some(device) {
            self.waiter = None;
            self.reserved_until = None;
        }
        self.revision += 1;
    }
    pub fn expire(&mut self) -> bool {
        if self.reserved_until.is_some_and(|at| Instant::now() >= at) {
            self.waiter = None;
            self.reserved_until = None;
            self.revision += 1;
            return true;
        }
        false
    }
    fn mode(&self, d: &str) -> &'static str {
        if self.uncertain {
            "checking"
        } else if self.read_only.contains(d) {
            "readonly"
        } else if self.reserved_until.is_some() {
            if self.waiter.as_deref() == Some(d) {
                "reserved"
            } else {
                "held"
            }
        } else if !self.running {
            "idle"
        } else if self.writer.as_deref() == Some(d) {
            "local"
        } else if self.waiter.as_deref() == Some(d) {
            "waiting"
        } else if self.writer.is_some() {
            "remote"
        } else {
            "external"
        }
    }
    pub fn snapshot(&self, d: &str) -> Value {
        json!({"mode":self.mode(d),"revision":self.revision,"release":self.release&&self.writer.as_deref()==Some(d),"queued":self.waiter.is_some()})
    }
    pub fn permit(&self, d: &str, action: &str) -> Result<(), &'static str> {
        match self.mode(d) {
            "idle" | "reserved" => Ok(()),
            "local"
                if matches!(
                    action,
                    "send" | "approve" | "answer" | "stop" | "pauseGoal" | "exitPlan" | "shell"
                ) =>
            {
                Ok(())
            }
            _ => Err(BLOCKED),
        }
    }
    pub fn change(&mut self, d: &str, op: &str) -> Result<(), &'static str> {
        match (self.mode(d), op) {
            ("idle" | "reserved" | "remote" | "held", "release") => {
                self.read_only.insert(d.into());
                if self.waiter.as_deref() == Some(d) {
                    self.waiter = None;
                    self.reserved_until = None;
                }
            }
            ("readonly", "restore") => {
                self.read_only.remove(d);
            }
            ("local", "after") => self.release = true,
            ("local", "keep") => self.release = false,
            ("remote", "wait") if self.waiter.is_none() => self.waiter = Some(d.into()),
            ("waiting" | "reserved", "cancel") => {
                self.waiter = None;
                self.reserved_until = None;
            }
            ("local", "transfer") if self.waiter.is_some() => {
                self.writer = self.waiter.take();
                self.release = false;
            }
            _ => return Err(CHANGED),
        }
        self.revision += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reservation_is_bounded_and_release_is_per_device() {
        let mut c = Control::default();
        let live = json!({"status":"active","turn":{"id":"a","status":"inProgress"}});
        c.claim(&live, "a");
        c.change("a", "after").unwrap();
        c.change("b", "wait").unwrap();
        assert!(c.change("c", "wait").is_err());
        assert!(c.permit("b", "stop").is_err());
        c.invalidate();
        assert!(c.permit("a", "stop").is_err());
        c.observe(&live);
        c.observe(&json!({"status":"idle","turn":{"id":"a","status":"completed"}}));
        assert_eq!(c.mode("a"), "readonly");
        assert_eq!(c.mode("b"), "reserved");
        assert!(c.permit("c", "send").is_err());
        c.reserved_until = Some(Instant::now());
        assert!(c.expire());
        assert_eq!(c.mode("c"), "idle");
        c.change("a", "restore").unwrap();
        assert!(c.permit("a", "send").is_ok());
    }
    #[test]
    fn external_turn_cannot_inherit_a_local_writer() {
        let mut c = Control::default();
        c.claim(
            &json!({"status":"active","turn":{"id":"a","status":"inProgress"}}),
            "a",
        );
        c.change("b", "wait").unwrap();
        c.observe(&json!({"status":"active","turn":{"id":"b","status":"inProgress"}}));
        assert_eq!(c.mode("b"), "external");
        assert!(c.change("b", "wait").is_err());
        assert!(c.change("a", "release").is_err());
        assert_eq!(c.mode("a"), "external");
        assert!(c.change("a", "transfer").is_err());
        c.observe(&json!({"status":"idle","turn":{"id":"b","status":"completed"}}));
        assert_eq!(c.mode("b"), "idle");
    }
}
