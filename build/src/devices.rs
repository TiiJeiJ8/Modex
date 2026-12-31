use crate::push::{Keys, valid_subscription};
use crate::uploads::{Pending, Upload};
use data_encoding::{BASE64URL_NOPAD, HEXLOWER};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs, io,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, watch};

pub const LIFETIME: u64 = 12 * 60 * 60;
const PAIR_MS: u64 = 300_000;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes)
}

pub fn token_key(value: &str) -> String {
    HEXLOWER.encode(digest(&SHA256, value.as_bytes()).as_ref())
}

pub fn write_json(path: &Path, data: &impl Serialize) -> io::Result<()> {
    let temp = path.with_extension(HEXLOWER.encode(&random::<16>()?));
    let mut file = crate::private_file::create(&temp)?;
    let result = (|| {
        file.write_all(&serde_json::to_vec(data)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

struct Pairing {
    code: String,
    ticket: String,
    tries: u8,
    until: u64,
}

impl Pairing {
    fn new() -> io::Result<Self> {
        // Discard the incomplete final interval to keep all eight digits uniform.
        const COUNT: u32 = 100_000_000;
        let value = loop {
            let n = u32::from_le_bytes(random()?);
            if n < (u32::MAX / COUNT) * COUNT {
                break n % COUNT;
            }
        };
        Ok(Self {
            code: format!("{value:08}"),
            ticket: BASE64URL_NOPAD.encode(&random::<24>()?),
            tries: 5,
            until: now() + PAIR_MS,
        })
    }

    fn active(&self, at: u64) -> bool {
        self.tries > 0 && at < self.until
    }

    fn accept(&mut self, input: &[u8], at: u64) -> Result<(), PairError> {
        if !self.active(at) {
            return Err(PairError::Expired);
        }
        if input != self.code.as_bytes() && input != self.ticket.as_bytes() {
            self.tries -= 1;
            return Err(PairError::Invalid);
        }
        self.tries = 0;
        Ok(())
    }
}

pub enum PairError {
    Expired,
    Invalid,
    Storage,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub enum Scope {
    Panel,
    Local,
    Lan,
    #[default]
    Discovery,
}

#[derive(Clone, Serialize, Deserialize)]
struct Guest {
    key: String,
    id: String,
    name: String,
    expires: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subscription: Option<Value>,
    #[serde(skip)]
    revision: u64,
    #[serde(skip)]
    delivery_stop: tokio_util::sync::CancellationToken,
    #[serde(skip)]
    alerts: Vec<Value>,
    #[serde(skip)]
    scope: Scope,
    #[serde(skip, default = "empty_uploads")]
    uploads: watch::Sender<Vec<Upload>>,
}

fn empty_uploads() -> watch::Sender<Vec<Upload>> {
    watch::channel(Vec::new()).0
}

impl Guest {
    fn valid(&self, at: u64) -> bool {
        let hex = |input: &str, len| {
            input.len() == len
                && input
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        hex(&self.key, 64)
            && hex(&self.id, 24)
            && self.expires > at
            && self.expires <= at + LIFETIME * 1000
    }
}

struct Store {
    path: PathBuf,
    host_id: String,
}

type Guests = BTreeMap<String, Guest>;

impl Store {
    fn restore(&self, keys: &mut Keys) -> io::Result<Guests> {
        let mut guests = Guests::new();
        let mut file = match crate::private_file::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(guests),
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let Ok(saved) = serde_json::from_slice::<Value>(&bytes) else {
            return Ok(guests);
        };
        if saved["hostId"] != self.host_id {
            return Ok(guests);
        }
        let Some(items) = saved["guests"].as_array() else {
            return Ok(guests);
        };
        crate::private_file::restrict(&file)?;
        drop(file);
        let restored = Keys::restore(&saved["push"]);
        let mut invalid = false;
        let at = now();
        for item in items {
            if let Ok(mut guest) = Guest::deserialize(item)
                && guest.valid(at)
            {
                if let Some(subscription) = &guest.subscription
                    && (restored.is_none() || !valid_subscription(subscription))
                {
                    guest.subscription = None;
                    invalid = true;
                }
                guests.insert(guest.key.clone(), guest);
            }
        }
        if let Some(restored) = restored {
            *keys = restored;
        }
        if invalid || guests.len() != items.len() {
            self.persist(&guests, keys)?;
        }
        Ok(guests)
    }

    fn persist(&self, guests: &Guests, keys: &Keys) -> io::Result<()> {
        let at = now();
        let saved: Vec<_> = guests
            .values()
            .filter(|g| g.scope == Scope::Discovery && g.expires > at)
            .collect();
        let mut data = json!({"hostId": self.host_id, "guests": saved});
        if saved.iter().any(|g| g.subscription.is_some()) {
            data["push"] = keys.stored();
        }
        write_json(&self.path, &data)
    }
}

struct Launch {
    path: String,
    target: &'static str,
    until: u64,
}

struct Devices {
    keys: Keys,
    pairing: Pairing,
    panel: bool,
    launch: Option<Launch>,
    guests: Guests,
    store: Option<Store>,
}

impl Devices {
    fn authorize(&mut self, scope: Scope, name: String) -> io::Result<String> {
        let token = BASE64URL_NOPAD.encode(&random::<32>()?);
        let key = token_key(&token);
        let guest = Guest {
            key: key.clone(),
            id: HEXLOWER.encode(&random::<12>()?),
            name,
            expires: if scope == Scope::Panel {
                u64::MAX
            } else {
                now() + LIFETIME * 1000
            },
            scope,
            subscription: None,
            revision: 0,
            delivery_stop: Default::default(),
            alerts: Vec::new(),
            uploads: empty_uploads(),
        };
        self.guests.insert(key.clone(), guest);
        if scope == Scope::Discovery {
            let result = self
                .store
                .as_ref()
                .ok_or_else(|| io::Error::other("Missing device store"))
                .and_then(|store| store.persist(&self.guests, &self.keys));
            if let Err(error) = result {
                self.guests.remove(&key);
                return Err(error);
            }
        }
        Ok(token)
    }

    fn remove(&mut self, filter: impl Fn(&Guest) -> bool) -> io::Result<()> {
        let removed: Vec<_> = self
            .guests
            .extract_if(.., |_, guest| filter(guest))
            .collect();
        if removed.iter().any(|(_, g)| g.scope == Scope::Discovery)
            && let Some(store) = &self.store
            && let Err(error) = store.persist(&self.guests, &self.keys)
        {
            self.guests.extend(removed);
            return Err(error);
        }
        for (_, guest) in removed {
            guest.delivery_stop.cancel();
        }
        Ok(())
    }

    fn lookup(&self, key: &str, scope: Scope) -> Option<&Guest> {
        let guest = self.guests.get(key)?;
        let allowed = match guest.scope {
            Scope::Panel | Scope::Local => scope == Scope::Local,
            Scope::Discovery => scope == Scope::Discovery,
            Scope::Lan => matches!(scope, Scope::Lan | Scope::Discovery),
        };
        (allowed && guest.expires > now()).then_some(guest)
    }

    fn launch(&mut self, target: &'static str) -> io::Result<String> {
        let path = format!("/open/{}", HEXLOWER.encode(&random::<24>()?));
        self.launch = Some(Launch {
            path: path.clone(),
            target,
            until: now() + 60_000,
        });
        Ok(path)
    }
}

pub struct Identity {
    pub id: String,
    pub panel: bool,
    pub subscribed: bool,
}

#[derive(Clone)]
pub struct Registry {
    pub public_key: String,
    state: Arc<Mutex<Devices>>,
    pub changes: watch::Sender<()>,
    pub alerts: tokio::sync::broadcast::Sender<Value>,
    delivery: Arc<tokio::sync::Semaphore>,
}

impl Registry {
    pub fn start(storage: Option<(PathBuf, String)>, console: bool) -> io::Result<(Self, String)> {
        let store = storage.map(|(path, host_id)| Store { path, host_id });
        let mut keys = Keys::generate()?;
        let guests = store
            .as_ref()
            .map(|store| store.restore(&mut keys))
            .transpose()?
            .unwrap_or_default();
        let mut devices = Devices {
            keys,
            pairing: Pairing::new()?,
            panel: !console,
            guests,
            store,
            launch: None,
        };
        let initial = if console {
            devices.pairing.code.clone()
        } else {
            devices.launch("/")?
        };
        let registry = Self {
            public_key: devices.keys.public.clone(),
            state: Arc::new(Mutex::new(devices)),
            changes: watch::channel(()).0,
            alerts: tokio::sync::broadcast::channel(64).0,
            delivery: Arc::new(tokio::sync::Semaphore::new(8)),
        };
        Ok((registry, initial))
    }

    // Move the lock into the worker. Even a disconnected client cannot cancel
    // a rename between committing the file and updating the live registry.
    async fn change<T: Send + 'static>(
        &self,
        apply: impl FnOnce(&mut Devices) -> T + Send + 'static,
    ) -> io::Result<T> {
        let mut state = self.state.clone().lock_owned().await;
        let changes = self.changes.clone();
        Ok(tokio::task::spawn_blocking(move || {
            let result = apply(&mut state);
            changes.send_replace(());
            result
        })
        .await?)
    }

    pub async fn identify(&self, key: &str, scope: Scope) -> Option<Identity> {
        let state = self.state.lock().await;
        state.lookup(key, scope).map(|guest| Identity {
            id: guest.id.clone(),
            panel: guest.scope == Scope::Panel,
            subscribed: guest.subscription.is_some(),
        })
    }

    pub async fn subscribe(
        &self,
        key: String,
        scope: Scope,
        subscription: Value,
    ) -> Result<bool, &'static str> {
        let failure = "无法保存设备授权。";
        if !subscription.is_null() && !valid_subscription(&subscription) {
            return Err("当前浏览器的推送服务不可用。");
        }
        self.change(move |state| {
            let guest = state.lookup(&key, scope).ok_or(failure)?;
            let persistent = guest.scope == Scope::Discovery;
            let enabled = !subscription.is_null();
            let current = &mut state.guests.get_mut(&key).ok_or(failure)?.subscription;
            let previous = std::mem::replace(current, enabled.then_some(subscription));
            if persistent
                && state
                    .store
                    .as_ref()
                    .is_none_or(|store| store.persist(&state.guests, &state.keys).is_err())
            {
                state.guests.get_mut(&key).unwrap().subscription = previous;
                return Err(failure);
            }
            let guest = state.guests.get_mut(&key).ok_or(failure)?;
            guest.delivery_stop.cancel();
            guest.delivery_stop = Default::default();
            guest.revision += 1;
            Ok(enabled)
        })
        .await
        .map_err(|_| failure)?
    }

    pub async fn has_subscribers(&self) -> bool {
        let state = self.state.lock().await;
        state
            .guests
            .values()
            .any(|guest| guest.expires > now() && guest.subscription.is_some())
    }

    pub async fn inbox(&self, key: &str, scope: Scope) -> Option<Value> {
        let state = self.state.lock().await;
        let guest = state.lookup(key, scope)?;
        Some(
            json!({"event":"inbox","items":guest.alerts,"publicKey":self.public_key,"subscribed":guest.subscription.is_some()}),
        )
    }

    pub async fn notify(&self, item: Value, stop: tokio_util::sync::CancellationToken) {
        let mut state = self.state.lock().await;
        let at = now();
        let keys = state.keys.clone();
        for guest in state.guests.values_mut().filter(|g| g.expires > at) {
            guest.alerts.insert(0, item.clone());
            guest.alerts.truncate(30);
            let Some(subscription) = guest.subscription.clone() else {
                continue;
            };
            let key = guest.key.clone();
            let revision = guest.revision;
            let retired = guest.delivery_stop.clone();
            let remaining =
                std::time::Duration::from_millis(guest.expires.saturating_sub(at).min(8000));
            let registry = self.clone();
            let keys = keys.clone();
            let item = item.clone();
            let stop = stop.clone();
            tokio::spawn(async move {
                let deadline = tokio::time::Instant::now() + remaining;
                let guard = tokio::select! {
                    _=retired.cancelled()=>return,
                    _=tokio::time::sleep_until(deadline)=>return,
                    _=stop.cancelled()=>return,
                    guard=registry.delivery.acquire()=>guard,
                };
                let Ok(_permit) = guard else { return };
                if !registry
                    .state
                    .lock()
                    .await
                    .guests
                    .get(&key)
                    .is_some_and(|g| g.revision == revision && g.expires > now())
                {
                    return;
                }
                let status = tokio::select! {
                    biased;
                    _ = retired.cancelled() => return,
                    _ = tokio::time::sleep_until(deadline) => return,
                    status = crate::push::deliver(keys, subscription, item, stop.clone()) => status,
                };
                if let Some(status) = status {
                    tokio::select! {
                        _=stop.cancelled()=>{},
                        _=tokio::time::timeout(std::time::Duration::from_secs(8),registry.provider_status(key,revision,status))=>{},
                    }
                }
            });
        }
        let _ = self.alerts.send(item);
    }

    async fn provider_status(
        &self,
        key: String,
        revision: u64,
        status: hyper::StatusCode,
    ) -> io::Result<()> {
        if !matches!(
            status,
            hyper::StatusCode::NOT_FOUND | hyper::StatusCode::GONE
        ) {
            return Ok(());
        }
        self.change(move |state| {
            let Some(guest) = state.guests.get_mut(&key) else {
                return Ok(());
            };
            if guest.revision != revision || guest.subscription.is_none() {
                return Ok(());
            }
            let previous = guest.subscription.take();
            if guest.scope == Scope::Discovery
                && let Some(store) = &state.store
                && let Err(e) = store.persist(&state.guests, &state.keys)
            {
                state.guests.get_mut(&key).unwrap().subscription = previous;
                return Err(e);
            }
            let guest = state.guests.get_mut(&key).unwrap();
            guest.delivery_stop.cancel();
            guest.revision += 1;
            Ok(())
        })
        .await?
    }

    pub async fn uploads(&self, key: &str, scope: Scope) -> Option<watch::Receiver<Vec<Upload>>> {
        let state = self.state.lock().await;
        Some(state.lookup(key, scope)?.uploads.subscribe())
    }

    pub async fn forget_uploads(&self, removed: &std::collections::HashSet<String>) {
        let state = self.state.lock().await;
        for guest in state.guests.values() {
            guest.uploads.send_if_modified(|files| {
                let before = files.len();
                files.retain(|f| !removed.contains(&f.id));
                files.len() != before
            });
        }
    }

    pub async fn add_upload(&self, key: &str, scope: Scope, pending: Pending) -> Option<Value> {
        // Recheck after the last byte. Revocation and publication share this lock.
        let state = self.state.lock().await;
        let guest = state.lookup(key, scope)?;
        let file = pending.commit();
        let data = file.descriptor();
        guest.uploads.send_modify(|files| files.push(file));
        Some(data)
    }

    pub async fn pair(
        &self,
        input: Vec<u8>,
        scope: Scope,
        name: String,
    ) -> Result<String, PairError> {
        self.change(move |state| {
            state.pairing.accept(&input, now())?;
            if state.panel {
                state.pairing = Pairing::new().map_err(|_| PairError::Storage)?;
            }
            state.authorize(scope, name).map_err(|_| PairError::Storage)
        })
        .await
        .map_err(|_| PairError::Storage)?
    }

    pub async fn launch(&self, target: &'static str) -> io::Result<String> {
        self.state.lock().await.launch(target)
    }

    pub async fn open(
        &self,
        path: &str,
        key: &str,
        name: String,
    ) -> io::Result<Option<(&'static str, Option<String>)>> {
        let mut state = self.state.lock().await;
        if !state
            .launch
            .as_ref()
            .is_some_and(|l| l.path == path && now() < l.until)
        {
            return Ok(None);
        }
        let target = state.launch.take().unwrap().target;
        let token = if state.panel {
            Some(state.authorize(Scope::Panel, name)?)
        } else if state.lookup(key, Scope::Local).is_none() {
            Some(state.authorize(Scope::Local, name)?)
        } else {
            None
        };
        self.changes.send_replace(());
        Ok(Some((target, token)))
    }

    pub async fn logout(&self, key: String, scope: Scope) -> io::Result<()> {
        self.change(move |state| {
            if state.lookup(&key, scope).is_some() {
                state.remove(|g| g.key == key)?;
            }
            Ok(())
        })
        .await?
    }

    pub async fn revoke(&self, id: String) -> io::Result<()> {
        self.change(move |state| state.remove(|g| g.scope != Scope::Panel && g.id == id))
            .await?
    }

    pub async fn renew(&self, revoke_all: bool) -> io::Result<String> {
        self.change(move |state| {
            let pairing = Pairing::new()?;
            if revoke_all {
                state.remove(|g| g.scope != Scope::Panel)?;
                state.launch = None;
            }
            state.pairing = pairing;
            Ok(state.pairing.code.clone())
        })
        .await?
    }

    pub async fn expire(&self) {
        let at = now();
        if self
            .state
            .lock()
            .await
            .guests
            .values()
            .any(|g| g.expires <= at)
        {
            let _ = self
                .change(move |state| state.remove(|g| g.expires <= at))
                .await;
        }
    }

    pub async fn panel(&self, mut data: Value) -> Value {
        let state = self.state.lock().await;
        let at = now();
        let guests: Vec<_> = state
            .guests
            .values()
            .filter(|g| g.scope != Scope::Panel && g.expires > at)
            .map(|g| json!({"id":g.id, "name":g.name, "expires":g.expires}))
            .collect();
        data["devices"] = guests.len().into();
        data["guests"] = guests.into();
        let pairing = &state.pairing;
        let active = pairing.active(at);
        data["code"] = if active { pairing.code.as_str() } else { "" }.into();
        data["ticket"] = if active { pairing.ticket.as_str() } else { "" }.into();
        data["until"] = if active { pairing.until } else { 0 }.into();
        data
    }
}

pub fn device_name(agent: &str) -> String {
    let platform = ["iPhone", "iPad", "Android", "Windows", "Macintosh", "Linux"]
        .into_iter()
        .find(|name| agent.contains(name));
    let browser = ["Edg", "Firefox", "CriOS", "Chrome", "Safari"]
        .into_iter()
        .filter_map(|name| Some((agent.find(&format!("{name}/"))?, name)))
        .min()
        .map(|(_, name)| name);
    let names = [platform, browser]
        .into_iter()
        .flatten()
        .map(|name| match name {
            "Macintosh" => "macOS",
            "Edg" => "Edge",
            "CriOS" => "Chrome",
            _ => name,
        })
        .collect::<Vec<_>>();
    if names.is_empty() {
        "浏览器".to_owned()
    } else {
        names.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_pairing_methods_share_a_deadline_and_attempt_budget() {
        let mut pair = Pairing::new().unwrap();
        assert!(pair.code.len() == 8 && pair.code.bytes().all(|b| b.is_ascii_digit()));
        assert!(
            pair.ticket.len() == 32
                && BASE64URL_NOPAD
                    .decode(pair.ticket.as_bytes())
                    .unwrap()
                    .len()
                    == 24
        );
        for _ in 0..5 {
            assert!(matches!(
                pair.accept(b"wrong", now()),
                Err(PairError::Invalid)
            ));
        }
        let code = pair.code.clone();
        assert!(matches!(
            pair.accept(code.as_bytes(), now()),
            Err(PairError::Expired)
        ));
        let mut next = Pairing::new().unwrap();
        let ticket = next.ticket.clone();
        assert!(matches!(
            next.accept(ticket.as_bytes(), next.until),
            Err(PairError::Expired)
        ));
        assert!(next.accept(ticket.as_bytes(), next.until - 1).is_ok());
        let code = next.code.clone();
        assert!(matches!(
            next.accept(code.as_bytes(), now()),
            Err(PairError::Expired)
        ));
    }

    #[tokio::test]
    async fn launcher_only_creates_one_local_session() {
        let (registry, path) = Registry::start(None, false).unwrap();
        assert!(
            registry
                .open("/open/invalid", "", "".into())
                .await
                .unwrap()
                .is_none()
        );
        let (target, token) = registry.open(&path, "", "".into()).await.unwrap().unwrap();
        assert_eq!(target, "/");
        assert!(registry.open(&path, "", "".into()).await.unwrap().is_none());
        let key = token_key(&token.unwrap());
        assert!(registry.identify(&key, Scope::Local).await.unwrap().panel);
        assert!(registry.identify(&key, Scope::Lan).await.is_none());
        assert!(registry.identify(&key, Scope::Discovery).await.is_none());
        registry.renew(true).await.unwrap();
        assert!(registry.identify(&key, Scope::Local).await.is_some());
        let path = registry.launch("/#tasks").await.unwrap();
        registry.state.lock().await.launch.as_mut().unwrap().until = now();
        assert!(registry.open(&path, "", "".into()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn replacing_or_revoking_a_grant_cancels_its_deliveries() {
        let (registry, code) = Registry::start(None, true).unwrap();
        let token = registry
            .pair(code.into_bytes(), Scope::Local, "phone".into())
            .await
            .ok()
            .unwrap();
        let key = token_key(&token);
        let item = json!({"endpoint":"https://web.push.apple.com/test","keys":{"p256dh":Keys::generate().unwrap().public,"auth":BASE64URL_NOPAD.encode(&[1;16])}});
        registry
            .subscribe(key.clone(), Scope::Local, item.clone())
            .await
            .unwrap();
        let first = registry.state.lock().await.guests[&key]
            .delivery_stop
            .clone();
        registry
            .subscribe(key.clone(), Scope::Local, item)
            .await
            .unwrap();
        let second = registry.state.lock().await.guests[&key]
            .delivery_stop
            .clone();
        assert!(first.is_cancelled() && !second.is_cancelled());
        registry.logout(key, Scope::Local).await.unwrap();
        assert!(second.is_cancelled());
        assert!(!registry.has_subscribers().await);
    }

    #[tokio::test]
    async fn only_current_subscription_is_retired_by_a_permanent_provider_error() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("devices-4521.json");
        let storage = Some((path.clone(), "0123456789abcdef01234567".to_owned()));
        let (registry, code) = Registry::start(storage.clone(), true).unwrap();
        let token = registry
            .pair(code.into_bytes(), Scope::Discovery, "phone".into())
            .await
            .ok()
            .unwrap();
        let key = token_key(&token);
        let item = json!({"endpoint":"https://web.push.apple.com/test","keys":{"p256dh":Keys::generate().unwrap().public,"auth":BASE64URL_NOPAD.encode(&[1;16])}});
        for (index, status) in [hyper::StatusCode::NOT_FOUND, hyper::StatusCode::GONE]
            .into_iter()
            .enumerate()
        {
            let revision = 1 + index as u64 * 2;
            assert!(
                registry
                    .subscribe(key.clone(), Scope::Discovery, item.clone())
                    .await
                    .unwrap()
            );
            registry
                .provider_status(key.clone(), revision - 1, status)
                .await
                .unwrap();
            registry
                .provider_status(
                    key.clone(),
                    revision,
                    hyper::StatusCode::SERVICE_UNAVAILABLE,
                )
                .await
                .unwrap();
            assert!(
                registry
                    .identify(&key, Scope::Discovery)
                    .await
                    .unwrap()
                    .subscribed
            );
            registry
                .provider_status(key.clone(), revision, status)
                .await
                .unwrap();
            let (reopened, _) = Registry::start(storage.clone(), true).unwrap();
            assert!(
                !reopened
                    .identify(&key, Scope::Discovery)
                    .await
                    .unwrap()
                    .subscribed
            );
            let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert!(saved.get("push").is_none());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn restore_filters_foreign_and_expired_records_and_preserves_push_fields() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("devices-4521.json");
        let host = "0123456789abcdef01234567".to_owned();
        let key = token_key("fixture");
        let at = now();
        let push = Keys::generate().unwrap().stored();
        let subscription = json!({"endpoint":"https://web.push.apple.com/test",
            "keys":{"p256dh":Keys::generate().unwrap().public,"auth":BASE64URL_NOPAD.encode(&[0;16])}});
        let guest = json!({"id":"abcdefabcdefabcdefabcdef","key":key,"name":"iPhone","expires":at+60_000,"subscription":subscription});
        let mut stale = guest.clone();
        stale["key"] = token_key("expired").into();
        stale["expires"] = at.into();
        let mut invalid = guest.clone();
        invalid["key"] = token_key("future").into();
        invalid["expires"] = (at + 86_400_000).into();
        write_json(
            &path,
            &json!({"hostId":host,"guests":[guest,stale,invalid,null],"push":push}),
        )
        .unwrap();
        let (other, _) = Registry::start(Some((path.clone(), "another".into())), true).unwrap();
        assert!(other.identify(&key, Scope::Discovery).await.is_none());
        let (registry, _) = Registry::start(Some((path.clone(), host)), true).unwrap();
        assert!(registry.identify(&key, Scope::Discovery).await.is_some());
        for scope in [Scope::Local, Scope::Lan] {
            assert!(registry.identify(&key, scope).await.is_none());
        }
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["guests"], json!([guest]));
        assert_eq!(saved["push"], push);
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(
            registry
                .subscribe(key.clone(), Scope::Discovery, Value::Null)
                .await
                .is_err()
        );
        assert!(
            registry
                .identify(&key, Scope::Discovery)
                .await
                .unwrap()
                .subscribed
        );
        assert!(
            registry
                .logout(key.clone(), Scope::Discovery)
                .await
                .is_err()
        );
        assert!(registry.identify(&key, Scope::Discovery).await.is_some());
        let code = registry.renew(false).await.unwrap();
        assert!(matches!(
            registry
                .pair(code.into_bytes(), Scope::Discovery, "".into())
                .await,
            Err(PairError::Storage)
        ));
        assert_eq!(registry.state.lock().await.guests.len(), 1);
        fs::remove_dir(&path).unwrap();
        registry
            .logout(key.clone(), Scope::Discovery)
            .await
            .unwrap();
        assert!(registry.identify(&key, Scope::Discovery).await.is_none());
        fs::remove_dir_all(dir).unwrap();
    }
}
