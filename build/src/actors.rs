//! Thread ownership lives on the Host. Browser subscriptions only select a view.
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Default)]
struct Thread {
    owner: u64,
    subscribers: HashSet<u64>,
    transcript: crate::transcript::Transcript,
    idle: Option<std::time::Instant>,
}
#[derive(Default)]
pub struct Actors {
    threads: HashMap<String, Thread>,
    selected: HashMap<u64, String>,
    readers: HashMap<u64, u64>,
    serial: u64,
    receipts: HashMap<String, VecDeque<(String, &'static str)>>,
}
impl Actors {
    pub fn reader(&mut self, socket: u64) -> u64 {
        *self.readers.entry(socket).or_insert_with(|| {
            self.serial += 1;
            self.serial
        })
    }
    pub fn owner(&self, id: &str) -> Option<u64> {
        self.threads.get(id).map(|a| a.owner)
    }
    pub fn select(&mut self, socket: u64, id: &str, owner: u64) {
        self.leave(socket);
        let thread = self.threads.entry(id.to_owned()).or_insert_with(|| Thread {
            owner,
            ..Default::default()
        });
        thread.subscribers.insert(socket);
        thread.idle = None;
        self.selected.insert(socket, id.to_owned());
        if self.readers.get(&socket) == Some(&owner) {
            self.readers.remove(&socket);
        }
    }
    pub fn selected(&self, socket: u64) -> Option<u64> {
        self.owner(self.selected.get(&socket)?)
    }
    pub fn leave(&mut self, socket: u64) {
        if let Some(id) = self.selected.remove(&socket)
            && let Some(actor) = self.threads.get_mut(&id)
        {
            actor.subscribers.remove(&socket);
            actor.transcript.leave(socket);
            if actor.subscribers.is_empty() {
                actor.idle = Some(std::time::Instant::now());
            }
        }
    }
    pub fn close(&mut self, socket: u64) -> Option<u64> {
        self.leave(socket);
        self.readers.remove(&socket)
    }
    pub fn forget(&mut self, id: &str) -> Option<u64> {
        let actor = self.threads.remove(id)?;
        for socket in actor.subscribers {
            self.selected.remove(&socket);
        }
        Some(actor.owner)
    }
    pub fn subscribers(&self, owner: u64) -> Vec<u64> {
        let mut sockets: Vec<u64> = self
            .readers
            .iter()
            .filter_map(|(&s, &r)| (r == owner).then_some(s))
            .collect();
        for actor in self.threads.values().filter(|a| a.owner == owner) {
            sockets.extend(&actor.subscribers);
        }
        sockets
    }
    pub fn transcript(&mut self, id: &str) -> Option<&mut crate::transcript::Transcript> {
        self.threads.get_mut(id).map(|a| &mut a.transcript)
    }
    pub fn event(&mut self, owner: u64, event: &Value) -> Vec<u64> {
        let targets = self.subscribers(owner);
        if let Some(thread) = self.threads.values_mut().find(|a| a.owner == owner) {
            match event["event"].as_str() {
                Some("update") => thread.transcript.update(&event["view"]),
                Some("delta") => thread.transcript.delta(event),
                _ => {}
            }
            if thread.subscribers.is_empty() {
                thread.idle = Some(std::time::Instant::now());
            }
        }
        targets
    }
    pub fn reap(&mut self) -> Vec<u64> {
        let mut retired = Vec::new();
        self.threads.retain(|_, actor| {
            let expired = actor.subscribers.is_empty()
                && actor
                    .idle
                    .is_some_and(|since| since.elapsed().as_secs() >= 300)
                && !actor.transcript.active();
            if expired {
                retired.push(actor.owner);
            }
            !expired
        });
        retired
    }
    pub fn receipt(&self, device: &str, id: &str) -> Value {
        let status = self
            .receipts
            .get(device)
            .and_then(|list| list.iter().find(|(key, _)| key == id))
            .map_or("unknown", |entry| entry.1);
        json!({"result":status})
    }
    pub fn start(&mut self, device: &str, id: &str) -> Result<(), &'static str> {
        let list = self.receipts.entry(device.to_owned()).or_default();
        if list.iter().any(|(key, _)| key == id) {
            return Err("此操作已提交，请刷新核对结果。");
        }
        if list.len() >= 500 {
            let index = list
                .iter()
                .position(|entry| entry.1 != "pending")
                .ok_or("请求过多，请稍后重试。")?;
            list.remove(index);
        }
        list.push_back((id.to_owned(), "pending"));
        Ok(())
    }
    pub fn settle(&mut self, device: &str, id: &str, result: Option<&Value>) {
        if let Some(entry) = self
            .receipts
            .get_mut(device)
            .and_then(|list| list.iter_mut().find(|(key, _)| key == id))
        {
            entry.1 = match result {
                None => "unknown",
                Some(reply) if reply["uncertain"] == true => "unknown",
                Some(reply) if reply.get("error").is_some() => "failed",
                _ => "accepted",
            };
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subscriptions_survive_view_replacement_and_receipts_are_device_scoped() {
        let mut state = Actors::default();
        let owner = state.reader(1);
        state.select(1, "a", owner);
        state.select(2, "a", owner);
        assert_eq!(state.close(1), None);
        assert_eq!(state.subscribers(owner), vec![2]);
        state.leave(2);
        assert_eq!(state.owner("a"), Some(owner));
        state.select(3, "a", owner);
        assert_eq!(state.selected(3), Some(owner));
        state.start("phone", "x").unwrap();
        assert!(state.start("phone", "x").is_err());
        state.settle("phone", "x", Some(&json!({"result":true})));
        assert_eq!(state.receipt("phone", "x")["result"], "accepted");
        assert_eq!(state.receipt("desktop", "x")["result"], "unknown");
        assert_eq!(state.forget("a"), Some(owner));
        assert_eq!(state.selected(3), None);
    }
}
