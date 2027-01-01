use crate::platform::PanelEvent;
use std::{io, sync::mpsc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    runtime::Builder,
    time::timeout,
};
use windows_sys::Win32::System::{
    Console::{ATTACH_PARENT_PROCESS, AttachConsole},
    WindowsProgramming::GetUserNameW,
};

pub fn attach_console() {
    // SAFETY: Windows provides the parent process identifier constant.
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

pub fn interrupt(console: bool) -> io::Result<Option<tokio::signal::windows::CtrlC>> {
    console.then(tokio::signal::windows::ctrl_c).transpose()
}

pub fn bind(port: u16) -> io::Result<NamedPipeServer> {
    // The pipe also excludes a Node Host listening on another interface.
    ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .reject_remote_clients(true)
        .create(control_name("host", port)?)
}

pub async fn wait_for_interrupt(signal: Option<tokio::signal::windows::CtrlC>) {
    if let Some(mut signal) = signal {
        signal.recv().await;
    } else {
        std::future::pending::<()>().await;
    }
}

pub fn control_name(role: &str, port: u16) -> io::Result<String> {
    let mut name = [0u16; 257]; // UNLEN plus the terminating null.
    let mut len = name.len() as u32;
    if unsafe { GetUserNameW(name.as_mut_ptr(), &mut len) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let user = String::from_utf16_lossy(&name[..len as usize - 1]);
    Ok(format!(r"\\.\pipe\modex-{user}-{role}-{port}"))
}

// The standalone shared service counts one live control pipe per Host.
// Dropping this future detaches us, even on a console interrupt.
pub async fn attach_shared(name: &str) {
    loop {
        if let Ok(mut pipe) = ClientOptions::new().open(name)
            && pipe.write_all(b"host\n").await.is_ok()
        {
            let _ = pipe.read_u8().await;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

pub fn signal(role: &str, port: u16, exit: bool) -> io::Result<bool> {
    let name = control_name(role, port)?;
    Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async move {
            let exchange = async {
                let mut pipe = match ClientOptions::new().open(name) {
                    Ok(pipe) => pipe,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
                    Err(e) => return Err(e),
                };
                pipe.write_all(if exit { b"exit\n" } else { b"show\n" })
                    .await?;
                let mut response = [0u8; 2];
                pipe.read_exact(&mut response).await?;
                if &response == b"ok" {
                    return Ok(true);
                }
                if !exit && &response == b"ru" {
                    pipe.read_exact(&mut response).await?;
                    return Ok(&response == b"st");
                }
                Ok(false)
            };
            timeout(Duration::from_secs(3), exchange).await?
        })
}
pub async fn serve_control(
    mut pipe: NamedPipeServer,
    events: &mpsc::Sender<PanelEvent>,
    panel: bool,
) -> io::Result<()> {
    loop {
        pipe.connect().await?;
        // Keep ownership even when a client disconnects mid-command. Wait for the
        // client to read the reply before DisconnectNamedPipe discards pending bytes.
        let mut exit = false;
        let exchange = async {
            let mut command = [0; 5];
            pipe.read_exact(&mut command).await?;
            match &command {
                b"exit\n" => {
                    exit = true;
                    pipe.write_all(b"ok").await?;
                }
                b"show\n" => {
                    if panel {
                        let _ = events.send(PanelEvent::Show);
                    }
                    pipe.write_all(b"rust").await?;
                }
                _ => return Ok::<(), io::Error>(()),
            }
            let _ = pipe.read_u8().await;
            Ok(())
        };
        let _ = timeout(Duration::from_secs(2), exchange).await;
        if exit {
            return Ok(());
        }
        pipe.disconnect()?;
    }
}
