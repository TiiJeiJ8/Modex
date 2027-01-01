//! Platform entry points used by the Host and the desktop launcher.
#[cfg(windows)]
mod windows;
#[cfg(all(windows, feature = "desktop"))]
pub(crate) use windows::panel;
#[cfg(windows)]
pub(crate) use windows::{
    computer_name, control, filesystem, installer, network, paths, private_file, process,
};

pub enum PanelEvent {
    #[cfg(feature = "desktop")]
    Ready(String),
    Show,
    Exit,
}

pub enum UiMode {
    #[cfg(feature = "desktop")]
    Desktop,
    Console,
}

impl UiMode {
    pub fn run(
        self,
        host: crate::host::Host,
        #[cfg(feature = "desktop")] language: &str,
    ) -> crate::Result<()> {
        match self {
            Self::Console => {
                host.console()?;
                host.wait()?;
            }
            #[cfg(feature = "desktop")]
            Self::Desktop => {
                let mut host = host;
                let result = panel::show(
                    host.launch_url(),
                    host.stopped.take().expect("new host"),
                    paths::data()?.join("WebView"),
                    language,
                );
                let shutdown = host.shutdown();
                result?;
                shutdown?;
            }
        }
        Ok(())
    }
}
