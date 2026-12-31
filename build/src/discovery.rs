use mdns_sd::{DaemonEvent, IfKind, Receiver, ServiceDaemon, ServiceInfo};
use std::{
    net::{IpAddr, Ipv4Addr},
    time::Duration,
};

pub struct Discovery {
    daemon: ServiceDaemon,
    events: Receiver<DaemonEvent>,
    hostname: String,
}

impl Discovery {
    pub async fn start(id: &str, name: &str, port: u16, interfaces: &[Ipv4Addr]) -> Option<Self> {
        let addresses: Vec<_> = interfaces
            .iter()
            .copied()
            .filter(Ipv4Addr::is_private)
            .map(IpAddr::V4)
            .collect();
        let service = Self::register(id, name, port, &addresses).ok()?;
        let announced = tokio::time::timeout(Duration::from_secs(5), service.announcement()).await;
        matches!(announced, Ok(true)).then_some(service)
    }

    fn register(id: &str, name: &str, port: u16, addresses: &[IpAddr]) -> mdns_sd::Result<Self> {
        let hostname = format!("{name}.");
        let properties = [("id", id), ("health", "online")];
        let mut service = ServiceInfo::new(
            "_modex._tcp.local.",
            &format!("Modex {} {port}", &id[..8]),
            &hostname,
            addresses,
            port,
            &properties[..],
        )?;
        let interfaces: Vec<_> = addresses.iter().copied().map(IfKind::Addr).collect();
        service.set_interfaces(interfaces.clone());
        let daemon = ServiceDaemon::new()?;
        let events = match daemon.monitor() {
            Ok(events) => events,
            Err(error) => {
                let _ = daemon.shutdown();
                return Err(error);
            }
        };
        let registration = Self {
            daemon,
            events,
            hostname,
        };
        registration.daemon.disable_interface(IfKind::All)?;
        registration.daemon.enable_interface(interfaces)?;
        registration.daemon.register(service)?;
        Ok(registration)
    }

    async fn announcement(&self) -> bool {
        while let Ok(event) = self.events.recv_async().await {
            match event {
                DaemonEvent::Announce(..) => return true,
                DaemonEvent::Error(_) => break,
                DaemonEvent::NameChange(change)
                    if change.original.eq_ignore_ascii_case(&self.hostname) =>
                {
                    break;
                }
                _ => {}
            }
        }
        false
    }

    pub async fn failed(&self) {
        while self.announcement().await {}
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        // shutdown sends goodbye records for every service on the daemon.
        if let Ok(stopped) = self.daemon.shutdown() {
            let _ = stopped.recv_timeout(Duration::from_millis(500));
        }
    }
}
