use crate::Result;
use raw_window_handle::{HandleError, HasWindowHandle, Win32WindowHandle, WindowHandle};
use std::{cell::Cell, rc::Rc};
use std::{
    fs,
    io::{self, Write},
    num::NonZeroIsize,
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
};
use webview2_com::{Microsoft::Web::WebView2::Win32::ICoreWebView2_3, TrySuspendCompletedHandler};
use windows_core::Interface;
use windows_sys::Win32::{
    Foundation::*,
    Globalization::GetUserDefaultUILanguage,
    Graphics::{Dwm::*, Gdi::*},
    System::{Com::*, LibraryLoader::GetModuleHandleW, SystemServices::LANG_CHINESE},
    UI::{HiDpi::*, Shell::*, WindowsAndMessaging::*},
};
use wry::{
    NewWindowResponse, WebContext, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows,
};

const START: u32 = WM_APP + 1;
const PICK: u32 = WM_APP + 2;
const STOP: u32 = WM_APP + 3;
const WINDOW_STATE: u32 = WM_APP + 4;
const CLOSE_REQUEST: u32 = WM_APP + 5;
const TRAY_EVENT: u32 = WM_APP + 6;
const HIDE_TO_TRAY: u32 = WM_APP + 7;
const EXIT: u32 = WM_APP + 8;
const SHOW: u32 = WM_APP + 9;
const REFRESH_TRAY: u32 = WM_APP + 10;
// MAKEINTRESOURCEW(1) selects the icon embedded by build.rs.
const APPLICATION_ICON: *const u16 = std::ptr::without_provenance(1);

static ENGLISH: AtomicBool = AtomicBool::new(true);
static TASKBAR_CREATED: LazyLock<u32> =
    LazyLock::new(|| unsafe { RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()) });

fn system_language() -> &'static str {
    // The low ten bits of a Windows LANGID identify the language across regions.
    let id = unsafe { GetUserDefaultUILanguage() };
    if u32::from(id) & 0x03ff == LANG_CHINESE {
        "zh-CN"
    } else {
        "en"
    }
}

pub fn set_language(preference: &str) {
    let locale = match preference {
        "system" => system_language(),
        other => other,
    };
    ENGLISH.store(locale != "zh-CN", Ordering::Relaxed);
}

pub fn localized(zh: &'static str, en: &'static str) -> &'static str {
    if ENGLISH.load(Ordering::Relaxed) {
        en
    } else {
        zh
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

pub fn error(text: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(text).as_ptr(),
            wide("Modex").as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

fn pixels(value: i32) -> i32 {
    (value * unsafe { GetDpiForSystem() } as i32 + 48) / 96
}

fn folder(hwnd: HWND) -> Option<String> {
    let label = wide(localized(
        "选择项目目录，也可以新建文件夹。项目将出现在 Codex 和 Modex 中。",
        "Choose or create a project folder. It will appear in Codex and Modex.",
    ));
    let mut name = [0u16; 260];
    let mut path = [0u16; 260];
    unsafe {
        let info = BROWSEINFOW {
            hwndOwner: hwnd,
            pszDisplayName: name.as_mut_ptr(),
            lpszTitle: label.as_ptr(),
            ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
            ..Default::default()
        };
        let pidl = SHBrowseForFolderW(&info);
        if pidl.is_null() {
            return None;
        }
        let ok = SHGetPathFromIDListW(pidl, path.as_mut_ptr());
        CoTaskMemFree(pidl.cast());
        if ok == 0 {
            return None;
        }
    }
    let len = path.iter().position(|&c| c == 0)?;
    String::from_utf16(&path[..len]).ok()
}

struct Window(HWND);

impl HasWindowHandle for Window {
    fn window_handle(&self) -> std::result::Result<WindowHandle<'_>, HandleError> {
        let hwnd = NonZeroIsize::new(self.0 as isize).ok_or(HandleError::Unavailable)?;
        // The UI thread drops the child webview before destroying its parent window.
        Ok(unsafe { WindowHandle::borrow_raw(Win32WindowHandle::new(hwnd).into()) })
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        tray_icon(self.0, NIM_DELETE);
        unsafe {
            DestroyWindow(self.0);
        }
    }
}

fn tray_icon(hwnd: HWND, action: u32) -> bool {
    unsafe {
        let mut data = NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: 1,
            uFlags: NIF_ICON | NIF_MESSAGE | NIF_TIP,
            uCallbackMessage: TRAY_EVENT,
            hIcon: SendMessageW(hwnd, WM_GETICON, ICON_SMALL as usize, 0) as HICON,
            ..Default::default()
        };
        let tip = wide(localized(
            "Modex · 点击显示窗口",
            "Modex · Click to show window",
        ));
        data.szTip[..tip.len()].copy_from_slice(&tip);
        Shell_NotifyIconW(action, &data) != 0
    }
}

fn ensure_tray_icon(hwnd: HWND) -> bool {
    // The shell may have discarded the icon when Explorer restarted.
    tray_icon(hwnd, NIM_MODIFY) || tray_icon(hwnd, NIM_ADD)
}

fn restore_window(hwnd: HWND) {
    unsafe {
        ShowWindow(
            hwnd,
            if IsIconic(hwnd) != 0 {
                SW_RESTORE
            } else {
                SW_SHOW
            },
        );
        SetForegroundWindow(hwnd);
    }
}

fn request_show(hwnd: HWND) {
    unsafe {
        PostMessageW(hwnd, SHOW, 0, 0);
    }
}

// Every callback and timer is dispatched on the owning STA. A late completion
// must never suspend a newly restored window or cancel a newer hide timer.
#[derive(Default)]
struct TrayState {
    hidden: Cell<bool>,
    generation: Cell<usize>,
    pending: Cell<Option<usize>>,
    diagnostic: Option<PathBuf>,
}
impl TrayState {
    fn record(&self, operation: &str, generation: usize, status: i32, success: bool) {
        if let Some(path) = &self.diagnostic {
            let line = serde_json::json!({"operation":operation,"generation":generation,"hr":status,"success":success,"time":crate::devices::now()});
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(file, "{line}");
            }
        }
    }
    fn clear_timer(&self, hwnd: HWND) {
        if let Some(id) = self.pending.take() {
            unsafe {
                KillTimer(hwnd, id);
            }
        }
    }
    fn hide(self: &Rc<Self>, hwnd: HWND, view: &wry::WebView) {
        if self.hidden.replace(true) {
            return;
        }
        let generation = self.generation.get().wrapping_add(1).max(1);
        self.generation.set(generation);
        let state = Rc::clone(self);
        let handler = TrySuspendCompletedHandler::create(Box::new(move |result, suspended| {
            if state.pending.get() == Some(generation) {
                state.clear_timer(hwnd);
            }
            state.record(
                "callback",
                generation,
                result.as_ref().err().map_or(0, |e| e.code().0),
                suspended && result.is_ok(),
            );
            Ok(())
        }));
        let suspend = || -> windows_core::Result<()> {
            unsafe {
                view.controller().SetIsVisible(false)?;
                let core = view.webview().cast::<ICoreWebView2_3>()?;
                if SetTimer(hwnd, generation, 5000, None) != 0 {
                    self.pending.set(Some(generation));
                }
                core.TrySuspend(&handler)
            }
        };
        if let Err(error) = suspend() {
            self.clear_timer(hwnd);
            self.record("suspend", generation, error.code().0, false);
        }
    }
    fn show(&self, hwnd: HWND, view: Option<&wry::WebView>) {
        if self.hidden.replace(false)
            && let Some(view) = view
        {
            self.clear_timer(hwnd);
            let result = view
                .webview()
                .cast::<ICoreWebView2_3>()
                .and_then(|core| unsafe { core.Resume() });
            let visible = unsafe { view.controller().SetIsVisible(true) };
            let status = result.and(visible);
            self.record(
                "resume",
                self.generation.get(),
                status.as_ref().err().map_or(0, |e| e.code().0),
                status.is_ok(),
            );
        }
        restore_window(hwnd);
    }
}

fn tray_menu(hwnd: HWND) {
    unsafe {
        let popup = CreatePopupMenu();
        if popup.is_null() {
            return request_show(hwnd);
        }
        AppendMenuW(
            popup,
            MF_STRING,
            1,
            wide(localized("打开 Modex", "Open Modex")).as_ptr(),
        );
        AppendMenuW(
            popup,
            MF_STRING,
            2,
            wide(localized("退出 Modex", "Quit Modex")).as_ptr(),
        );
        let mut pos = POINT::default();
        GetCursorPos(&mut pos);
        SetForegroundWindow(hwnd);
        let action = TrackPopupMenu(
            popup,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            pos.x,
            pos.y,
            0,
            hwnd,
            null(),
        );
        DestroyMenu(popup);
        PostMessageW(hwnd, WM_NULL, 0, 0);
        match action {
            1 => request_show(hwnd),
            2 => {
                PostMessageW(hwnd, EXIT, 0, 0);
            }
            _ => {}
        }
    }
}

fn frame_width(hwnd: HWND) -> i32 {
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    (6 * dpi as i32 / 96).max(4)
}

fn frame_hit(hwnd: HWND, coordinates: LPARAM) -> LRESULT {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) };
    // Screen coordinates are signed on monitors to the left or above the primary.
    let x = coordinates as i16 as i32;
    let y = (coordinates >> 16) as i16 as i32;
    let edge = frame_width(hwnd);
    let hit = match (x < rect.left + edge, x >= rect.right - edge) {
        (true, _) if y < rect.top + edge => HTTOPLEFT,
        (true, _) if y >= rect.bottom - edge => HTBOTTOMLEFT,
        (true, _) => HTLEFT,
        (_, true) if y < rect.top + edge => HTTOPRIGHT,
        (_, true) if y >= rect.bottom - edge => HTBOTTOMRIGHT,
        (_, true) => HTRIGHT,
        _ if y < rect.top + edge => HTTOP,
        _ if y >= rect.bottom - edge => HTBOTTOM,
        _ => HTCLIENT,
    };
    hit as LRESULT
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe {
        match msg {
            WM_NCCALCSIZE => {
                // Keep a sizing border outside the child WebView, including while a dialog is open.
                if IsZoomed(hwnd) != 0 {
                    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                    let mut info = MONITORINFO {
                        cbSize: size_of::<MONITORINFO>() as u32,
                        ..Default::default()
                    };
                    if GetMonitorInfoW(monitor, &mut info) != 0 {
                        *(l as *mut RECT) = info.rcWork;
                    }
                } else {
                    let edge = frame_width(hwnd);
                    InflateRect(l as *mut RECT, -edge, -edge);
                }
                0
            }
            WM_NCHITTEST if IsZoomed(hwnd) == 0 => frame_hit(hwnd, l),
            WM_NCHITTEST => HTCLIENT as LRESULT,
            WM_NCACTIVATE => 1,
            WM_NCPAINT => {
                if IsZoomed(hwnd) == 0 {
                    let dc = GetWindowDC(hwnd);
                    if !dc.is_null() {
                        let mut rect = RECT::default();
                        GetWindowRect(hwnd, &mut rect);
                        OffsetRect(&mut rect, -rect.left, -rect.top);
                        let edge = frame_width(hwnd);
                        ExcludeClipRect(dc, edge, edge, rect.right - edge, rect.bottom - edge);
                        SetDCBrushColor(dc, GetWindowLongPtrW(hwnd, GWLP_USERDATA) as u32);
                        FillRect(dc, &rect, GetStockObject(DC_BRUSH));
                        ReleaseDC(hwnd, dc);
                    }
                }
                0
            }
            WM_SIZE => {
                if w != SIZE_MINIMIZED as usize {
                    PostMessageW(hwnd, WINDOW_STATE, w, 0);
                }
                DefWindowProcW(hwnd, msg, w, l)
            }
            WM_CLOSE => {
                PostMessageW(hwnd, CLOSE_REQUEST, 0, 0);
                0
            }
            TRAY_EVENT => {
                match l as u32 {
                    WM_LBUTTONUP => request_show(hwnd),
                    WM_RBUTTONUP => tray_menu(hwnd),
                    _ => {}
                }
                0
            }
            id if id != WM_NULL && id == *TASKBAR_CREATED => {
                // Explorer can send this broadcast directly to the window procedure.
                PostMessageW(hwnd, REFRESH_TRAY, 0, 0);
                0
            }
            WM_GETMINMAXINFO => {
                let info = &mut *(l as *mut MINMAXINFO);
                info.ptMinTrackSize = POINT {
                    x: pixels(660),
                    y: pixels(520),
                };
                0
            }
            WM_DPICHANGED => {
                let bounds = &*(l as *const RECT);
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    bounds.left,
                    bounds.top,
                    bounds.right - bounds.left,
                    bounds.bottom - bounds.top,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                );
                0
            }
            _ => DefWindowProcW(hwnd, msg, w, l),
        }
    }
}

fn window() -> Result<Window> {
    let class = wide("Modex.Host");
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let instance = GetModuleHandleW(null());
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: class.as_ptr(),
            lpfnWndProc: Some(window_proc),
            hIcon: LoadImageW(instance, APPLICATION_ICON, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE)
                as HICON,
            hCursor: LoadCursorW(null_mut(), IDC_ARROW),
            hbrBackground: GetStockObject(BLACK_BRUSH),
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let mut screen = RECT::default();
        if SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut screen as *mut RECT).cast(), 0) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let width = pixels(1440).min(screen.right - screen.left - 32);
        let height = pixels(920).min(screen.bottom - screen.top - 32);
        let hwnd = CreateWindowExW(
            0,
            class.as_ptr(),
            wide(localized("Modex · 主机管理", "Modex · Host management")).as_ptr(),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            (screen.left + screen.right - width) / 2,
            (screen.top + screen.bottom - height) / 2,
            width,
            height,
            null_mut(),
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            return Err(io::Error::last_os_error().into());
        }
        let icon =
            LoadImageW(instance, APPLICATION_ICON, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE) as HICON;
        SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, icon as LPARAM);
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, icon as LPARAM);
        title_theme(hwnd, true);
        Ok(Window(hwnd))
    }
}

fn window_command(hwnd: HWND, action: &str) {
    unsafe {
        let command = match action {
            "minimize" => SC_MINIMIZE,
            "maximize" if IsZoomed(hwnd) != 0 => SC_RESTORE,
            "maximize" => SC_MAXIMIZE,
            _ => return,
        };
        PostMessageW(hwnd, WM_SYSCOMMAND, command as usize, 0);
    }
}

fn title_theme(hwnd: HWND, dark: bool) {
    // Windows 11 accepts COLORREF values in BGR order. Older versions use the dark-mode flag.
    let background = if dark { 0x1e1e1e } else { 0xfaf6f5 };
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, background as isize);
        RedrawWindow(hwnd, null(), null_mut(), RDW_FRAME | RDW_INVALIDATE);
    }
    let colors = [
        (DWMWA_USE_IMMERSIVE_DARK_MODE, i32::from(dark)),
        (DWMWA_CAPTION_COLOR, background),
        (DWMWA_TEXT_COLOR, if dark { 0xf5f3f2 } else { 0x2b2320 }),
        (DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND),
    ];
    for (attribute, value) in colors {
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute as u32,
                (&value as *const i32).cast(),
                size_of::<i32>() as u32,
            );
        }
    }
}

pub enum PanelEvent {
    Ready(String),
    Show,
    Exit,
}

fn events(
    window: &Window,
    output: impl Iterator<Item = PanelEvent> + Send + 'static,
    dir: PathBuf,
    saved: &str,
) -> Result<()> {
    let hwnd = window.0;
    let handle = hwnd as usize;
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        for event in output {
            let message = match event {
                PanelEvent::Ready(url) => {
                    if send.send(url).is_err() {
                        break;
                    }
                    START
                }
                PanelEvent::Show => SHOW,
                PanelEvent::Exit => EXIT,
            };
            unsafe { PostMessageW(handle as HWND, message, 0, 0) };
        }
        unsafe {
            PostMessageW(handle as HWND, STOP, 0, 0);
        }
    });
    let preference = dir.with_file_name("close-mode");
    let mode = fs::read_to_string(&preference).unwrap_or_default();
    let language = dir.with_file_name("language");
    let init = format!(
        "window.modexCloseMode = {}; window.modexLanguage = {}; window.modexSystemLanguage = '{}';",
        serde_json::to_string(&mode)?,
        serde_json::to_string(saved)?,
        system_language()
    );
    let tray = Rc::new(TrayState {
        diagnostic: std::env::var_os("MODEX_WEBVIEW_TRACE")
            .map(|_| dir.with_file_name("webview-lifecycle.jsonl")),
        ..Default::default()
    });
    let mut context = WebContext::new(Some(dir));
    let mut webview: Option<wry::WebView> = None;
    let mut maximized = false;
    let mut msg = MSG::default();
    loop {
        let status = unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) };
        if status < 0 {
            return Err(io::Error::last_os_error().into());
        }
        if status == 0 {
            break;
        }
        match msg.message {
            STOP if msg.hwnd == hwnd => break,
            SHOW if msg.hwnd == hwnd => tray.show(hwnd, webview.as_ref()),
            WM_TIMER if msg.hwnd == hwnd && tray.pending.get() == Some(msg.wParam) => {
                tray.clear_timer(hwnd);
                tray.record("timeout", msg.wParam, 0, false);
            }
            EXIT if msg.hwnd == hwnd => break,
            CLOSE_REQUEST if msg.hwnd == hwnd => {
                let Some(view) = &webview else { break };
                view.evaluate_script("if (window.modexClose) window.modexClose(); else window.ipc.postMessage('exit')")?;
            }
            HIDE_TO_TRAY if msg.hwnd == hwnd => {
                if tray.hidden.get() {
                    continue;
                }
                if ensure_tray_icon(hwnd) {
                    unsafe {
                        ShowWindow(hwnd, SW_HIDE);
                    }
                    if let Some(view) = &webview {
                        tray.hide(hwnd, view);
                    }
                } else {
                    error(localized(
                        "无法添加系统托盘图标。请重试或在设置中选择直接退出。",
                        "Could not add a system tray icon. Try again or select Quit in Settings.",
                    ));
                }
            }
            REFRESH_TRAY if msg.hwnd == hwnd => {
                if !ensure_tray_icon(hwnd) && tray.hidden.get() {
                    tray.show(hwnd, webview.as_ref());
                }
            }
            START if msg.hwnd == hwnd && webview.is_none() => {
                let url: wry::http::Uri = receive.try_recv()?.parse()?;
                let origin = url
                    .authority()
                    .ok_or(localized("本机地址无效", "Invalid local address"))?
                    .to_string();
                let prefix = format!("http://{origin}/");
                let preference = preference.clone();
                let language = language.clone();
                let view = WebViewBuilder::new_with_web_context(&mut context)
                    // Software compositing keeps the WebView2 group within the desktop memory budget.
                    .with_additional_browser_args("--disable-gpu-compositing")
                    .with_initialization_script(&init)
                    .with_url(url.to_string())
                    .with_background_color((24, 24, 24, 255))
                    .with_navigation_handler(move |uri| uri.starts_with(&prefix))
                    .with_new_window_req_handler(|uri, _| {
                        if uri.starts_with("https://") || uri.starts_with("http://") {
                            unsafe {
                                ShellExecuteW(
                                    null_mut(),
                                    wide("open").as_ptr(),
                                    wide(&uri).as_ptr(),
                                    null(),
                                    null(),
                                    SW_SHOWNORMAL,
                                );
                            }
                        }
                        NewWindowResponse::Deny
                    })
                    .with_ipc_handler(move |request| {
                        if request.uri().authority().map(|a| a.as_str()) != Some(&origin)
                            || request.uri().path() != "/"
                        {
                            return;
                        }
                        match request.body().as_str() {
                            "tray" => unsafe {
                                PostMessageW(hwnd, HIDE_TO_TRAY, 0, 0);
                            },
                            "exit" => unsafe {
                                PostMessageW(hwnd, EXIT, 0, 0);
                            },
                            mode @ ("mode:ask" | "mode:tray" | "mode:exit") => {
                                if fs::write(&preference, &mode[5..]).is_err() {
                                    error(localized("本次设置仅在当前窗口生效，无法保存关闭选项。", "Could not save the close preference. It applies to this window only."));
                                }
                            }
                            "folder" => unsafe {
                                PostMessageW(hwnd, PICK, 0, 0);
                            },
                            value @ ("language:en" | "language:zh-CN" | "language:system") => {
                                let choice = &value[9..];
                                set_language(choice);
                                ensure_tray_icon(hwnd);
                                let _ = fs::write(&language, choice);
                                let title = wide(localized("Modex · 主机管理", "Modex · Host management"));
                                unsafe { SetWindowTextW(hwnd, title.as_ptr()); }
                            }
                            "light" => title_theme(hwnd, false),
                            "dark" => title_theme(hwnd, true),
                            action => window_command(hwnd, action),
                        }
                    })
                    .build(window)
                    .map_err(|e| format!("{} {e}", localized("请检查 Microsoft Edge WebView2 运行时。", "Check the Microsoft Edge WebView2 runtime.")))?;
                tray_icon(hwnd, NIM_ADD);
                unsafe {
                    ShowWindow(hwnd, SW_SHOW);
                }
                view.focus()?;
                webview = Some(view);
            }
            WINDOW_STATE if msg.hwnd == hwnd => {
                let zoomed = msg.wParam == SIZE_MAXIMIZED as usize;
                if zoomed != maximized
                    && let Some(view) = &webview
                {
                    maximized = zoomed;
                    view.evaluate_script(&format!(
                        "window.dispatchEvent(new CustomEvent('modex-maximized',{{detail:{zoomed}}}))"
                    ))?;
                }
            }
            PICK if msg.hwnd == hwnd => {
                if let Some(view) = &webview
                    && let Some(path) = folder(hwnd)
                {
                    let json = serde_json::to_string(&path)?;
                    view.evaluate_script(&format!(
                        "window.dispatchEvent(new CustomEvent('modex-folder',{{detail:{json}}}))"
                    ))?;
                }
            }
            _ => unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            },
        }
    }
    Ok(())
}

pub fn show(
    url: String,
    stopped: mpsc::Receiver<PanelEvent>,
    dir: PathBuf,
    saved: &str,
) -> Result<()> {
    fs::create_dir_all(&dir)?;
    let window = window()?;
    let output = std::iter::once(PanelEvent::Ready(url)).chain(stopped);
    events(&window, output, dir, saved)
}
