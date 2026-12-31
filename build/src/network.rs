use std::{fs, io, net::Ipv4Addr, path::Path, ptr, slice};
use windows_sys::Win32::{
    Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_NO_DATA},
    NetworkManagement::{IpHelper::*, Ndis::IfOperStatusUp},
    Networking::WinSock::{AF_INET, IpDadStatePreferred, SOCKADDR_IN},
};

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

// Windows reports the route and interface metrics separately. A missing
// default route puts the interface last within its group, as in network.mjs.
fn default_routes() -> Vec<(u32, u32)> {
    let mut table = ptr::null_mut();
    // SAFETY: IP Helper owns the variable-length table until FreeMibTable.
    unsafe {
        if GetIpForwardTable2(AF_INET, &mut table) != 0 {
            return Vec::new();
        }
        let entries = slice::from_raw_parts(
            ptr::addr_of!((*table).Table).cast::<MIB_IPFORWARD_ROW2>(),
            (*table).NumEntries as usize,
        );
        let routes = entries
            .iter()
            .filter(|row| row.DestinationPrefix.PrefixLength == 0)
            .map(|row| (row.InterfaceIndex, row.Metric))
            .collect();
        FreeMibTable(table.cast());
        routes
    }
}

fn virtual_adapter(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    [
        "vpn",
        "virtual",
        "vethernet",
        "hyper-v",
        "vmware",
        "wsl",
        "docker",
        "tailscale",
        "zerotier",
        "gamelan",
        "wireguard",
        "tap-",
    ]
    .iter()
    .any(|part| name.contains(part))
        || name
            .as_bytes()
            .windows(4)
            .any(|s| s.starts_with(b"tun") && s[3].is_ascii_digit())
}

pub fn adapters() -> io::Result<Vec<(Ipv4Addr, String)>> {
    let mut size = 15 * 1024u32;
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    // IP Helper writes an aligned linked list into one caller-owned buffer.
    let mut buffer = Vec::<u64>::new();
    let mut first;
    let mut retries = 3;
    loop {
        buffer.resize((size as usize).div_ceil(8), 0);
        first = buffer.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        // SAFETY: buffer contains at least size bytes and outlives the traversal.
        match unsafe { GetAdaptersAddresses(AF_INET.into(), flags, ptr::null(), first, &mut size) }
        {
            0 => break,
            ERROR_NO_DATA => return Ok(Vec::new()),
            ERROR_BUFFER_OVERFLOW if retries > 0 => retries -= 1,
            code => return Err(io::Error::from_raw_os_error(code as i32)),
        }
    }
    let routes = default_routes();
    let mut cards = Vec::new();
    // SAFETY: GetAdaptersAddresses succeeded. Each non-null link and UTF-16
    // friendly name belongs to buffer; no pointer escapes this function.
    unsafe {
        while let Some(adapter) = first.as_ref() {
            first = adapter.Next;
            if adapter.OperStatus != IfOperStatusUp {
                continue;
            }
            let index = adapter.Anonymous1.Anonymous.IfIndex;
            let metric = routes
                .iter()
                .filter(|(id, _)| *id == index)
                .map(|(_, cost)| cost.saturating_add(adapter.Ipv4Metric))
                .min()
                .unwrap_or(u32::MAX);
            let mut length = 0;
            let name = adapter.FriendlyName;
            let name = if name.is_null() {
                String::new()
            } else {
                while *name.add(length) != 0 {
                    length += 1;
                }
                String::from_utf16_lossy(slice::from_raw_parts(name, length))
            };
            let virtual_card = virtual_adapter(&name);
            let mut next = adapter.FirstUnicastAddress;
            while let Some(entry) = next.as_ref() {
                next = entry.Next;
                if entry.DadState != IpDadStatePreferred
                    || entry.Address.iSockaddrLength < size_of::<SOCKADDR_IN>() as i32
                {
                    continue;
                }
                let Some(socket) = entry.Address.lpSockaddr.cast::<SOCKADDR_IN>().as_ref() else {
                    continue;
                };
                let ip = Ipv4Addr::from(socket.sin_addr.S_un.S_addr.to_ne_bytes());
                if socket.sin_family == AF_INET && ip.is_private() {
                    cards.push((virtual_card, metric, ip, name.clone()));
                }
            }
        }
    }
    cards.sort_by_key(|&(virtual_card, metric, ..)| (virtual_card, metric));
    let mut ips = Vec::new();
    for (_, _, ip, name) in cards {
        if !ips.iter().any(|(existing, _)| *existing == ip) {
            ips.push((ip, name));
        }
    }
    Ok(ips)
}
