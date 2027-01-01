pub use crate::platform::network::adapters;
use std::{fs, io, net::Ipv4Addr, path::Path};

pub struct Network {
    pub status: &'static str,
    pub address: Ipv4Addr,
    pub addresses: Vec<Ipv4Addr>,
    pub configured: Ipv4Addr,
    pub overridden: bool,
}

impl Network {
    pub fn load(directory: &Path, requested: Option<Ipv4Addr>) -> crate::Result<Self> {
        let saved = fs::read(directory.join("network.json"));
        let (status, configured) = match saved {
            Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|json| json["address"].as_str()?.parse::<Ipv4Addr>().ok())
            {
                // Older Modex versions used 127.0.0.0 for automatic selection.
                Some(ip) if ip.octets() == [127, 0, 0, 0] => ("loaded", Ipv4Addr::UNSPECIFIED),
                Some(ip) => ("loaded", ip),
                None => ("invalid", Ipv4Addr::LOCALHOST),
            },
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                ("default", Ipv4Addr::UNSPECIFIED)
            }
            Err(_) => ("unreadable", Ipv4Addr::LOCALHOST),
        };
        let configured = if !configured.is_unspecified()
            && configured != Ipv4Addr::LOCALHOST
            && !adapters()?.iter().any(|(ip, _)| ip == &configured)
        {
            if requested.is_none() {
                return Ok(Self {
                    status: "unavailable",
                    address: Ipv4Addr::LOCALHOST,
                    configured: Ipv4Addr::LOCALHOST,
                    overridden: false,
                    addresses: Vec::new(),
                });
            }
            Ipv4Addr::LOCALHOST
        } else {
            configured
        };
        let address = requested.unwrap_or(configured);
        let mut addresses = Vec::new();
        if address != Ipv4Addr::LOCALHOST {
            if address.is_unspecified() {
                addresses = automatic_addresses()?;
            } else if requested.is_none() || adapters()?.iter().any(|(ip, _)| *ip == address) {
                addresses.push(address);
            } else {
                return Err(
                    "--lan must be 0.0.0.0, 127.0.0.1 or an assigned private IPv4 address.".into(),
                );
            }
        }
        Ok(Self {
            status,
            address,
            addresses,
            configured,
            overridden: requested.is_some(),
        })
    }
}

pub fn automatic_addresses() -> io::Result<Vec<Ipv4Addr>> {
    let mut addresses = vec![Ipv4Addr::LOCALHOST];
    addresses.extend(adapters()?.into_iter().map(|(ip, _)| ip));
    Ok(addresses)
}

pub fn hostname(input: &str) -> crate::Result<String> {
    let name = input.to_ascii_lowercase();
    let valid = name.len() <= 253
        && name != "localhost"
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && name
            .rsplit('.')
            .next()
            .is_some_and(|suffix| suffix.bytes().any(|b| b.is_ascii_alphabetic()));
    if !valid {
        return Err("--hostname requires a LAN DNS name.".into());
    }
    Ok(name)
}
