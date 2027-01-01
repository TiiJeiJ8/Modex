use std::{
    env, io,
    path::{Path, PathBuf},
};

pub fn data() -> io::Result<PathBuf> {
    env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("Modex"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "Could not locate the local app folder",
            )
        })
}

// The override applies to Host configuration only. Certificates and WebView
// profiles are shared by launches using different configuration directories.
pub fn config() -> io::Result<PathBuf> {
    env::var_os("MODEX_CONFIG_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .map_or_else(data, Ok)
}

pub fn diagnostics_label(port: u16) -> String {
    format!("%LOCALAPPDATA%/Modex/rust-probe/{port}")
}

pub fn standalone() -> PathBuf {
    PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default()).join(".modex/standalone")
}

pub fn upload_root(temp: &Path) -> PathBuf {
    temp.join("modex-uploads")
}

pub fn is_upload_root(path: &Path) -> bool {
    // Older history can use TEMP directly. New uploads use the resolved long path.
    static ROOTS: std::sync::LazyLock<[PathBuf; 2]> = std::sync::LazyLock::new(|| {
        let temp = env::temp_dir();
        let resolved = temp.canonicalize().unwrap_or_else(|_| temp.clone());
        [upload_root(&temp), upload_root(&resolved)]
    });
    ROOTS.iter().any(|root| {
        path == root
            || path
                .to_str()
                .zip(root.to_str())
                .is_some_and(|(a, b)| same_path(display_path(a), display_path(b)))
    })
}

pub fn local_project(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
}

pub fn reserved_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_lowercase();
    matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) || matches!(
        stem.as_bytes(),
        [b'c', b'o', b'm', b'0'..=b'9'] | [b'l', b'p', b't', b'0'..=b'9']
    )
}

pub fn display_path(path: &str) -> &str {
    path.strip_prefix(r"\\?\").unwrap_or(path)
}
pub fn same_path(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

pub fn workspace_key(path: &str) -> String {
    path.trim_start_matches(r"\\?\")
        .replace('/', r"\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub fn resource_target(target: &str) -> &str {
    // Accept verbatim drive paths from Codex, but never UNC or device paths.
    target
        .strip_prefix(r"\\?\")
        .filter(|p| {
            p.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && p.get(1..3) == Some(":\\")
        })
        .unwrap_or(target)
}
pub fn allowed_resource_path(path: &str) -> bool {
    !(path.starts_with(r"\\")
        || path.starts_with("//")
        || path.chars().any(char::is_control)
        || path.get(2..).is_some_and(|s| s.contains(':')))
}
