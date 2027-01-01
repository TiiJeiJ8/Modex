pub(crate) mod control;
pub(crate) mod filesystem;
pub(crate) mod installer;
pub(crate) mod network;
#[cfg(feature = "desktop")]
pub(crate) mod panel;
pub(crate) mod paths;
pub(crate) mod private_file;
pub(crate) mod process;

pub(crate) fn computer_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Modex".into())
}
