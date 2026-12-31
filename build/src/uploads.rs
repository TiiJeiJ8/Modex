use crate::{
    assets::{Body, byte_range, finish},
    devices::random,
    private_file,
};
use bytes::Bytes;
use data_encoding::HEXLOWER;
use futures_util::TryStreamExt;
use http_body_util::{BodyExt, StreamBody};
use hyper::{
    HeaderMap, Method, Request, Response, StatusCode,
    body::{Frame, Incoming},
    header,
    http::response::Builder,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    env,
    fs::{self, File, OpenOptions},
    io::{self, Seek, SeekFrom, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use tokio::{io::AsyncReadExt, sync::mpsc, task::spawn_blocking};
use tokio_util::io::ReaderStream;
use unicode_normalization::UnicodeNormalization;
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_WRITE,
    FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FileDispositionInfo,
    GetFileInformationByHandle, SetFileInformationByHandle, WRITE_DAC,
};

const MAX_SIZE: u64 = 20 * 1024 * 1024;
const MAX_ATTACHMENTS: usize = 8;
const INVALID_ATTACHMENT: &str = "附件已失效，请移除后重新选择。";
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~')
    .remove(b'!')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

fn filename(headers: &HeaderMap) -> Result<String, StatusCode> {
    let mut names = headers.get_all("x-file-name").iter();
    let Some(value) = names.next() else {
        return Ok("file".into());
    };
    let value = value.to_str().map_err(|_| StatusCode::BAD_REQUEST)?;
    if names.next().is_some()
        || value.split('%').skip(1).any(|part| {
            !part
                .get(..2)
                .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let decoded = percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let cleaned: String = decoded
        .nfc()
        .map(|c| match c {
            '\\'
            | '/'
            | ':'
            | '*'
            | '?'
            | '"'
            | '<'
            | '>'
            | '|'
            | '\0'..='\x1f'
            | '\x7f'
            | '\u{2028}'
            | '\u{2029}' => '_',
            _ => c,
        })
        .collect();
    let trim = |c: char| c == '.' || c.is_whitespace() || c == '\u{feff}';
    let cleaned = cleaned.trim_matches(trim);
    // Recheck the basename after truncation, which can uncover a reserved name.
    let skip = cleaned.chars().count().saturating_sub(100);
    let mut name = cleaned
        .chars()
        .skip(skip)
        .collect::<String>()
        .trim_start_matches(trim)
        .to_owned();
    if name.is_empty() {
        return Ok("file".into());
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_lowercase();
    if matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$"
    ) || matches!(
        stem.as_bytes(),
        [b'c', b'o', b'm', b'0'..=b'9'] | [b'l', b'p', b't', b'0'..=b'9']
    ) {
        if name.chars().count() == 100 {
            name.pop();
        }
        name.insert(0, '_');
    }
    Ok(name)
}

fn image_type(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    match bytes {
        [0x89, b'P', b'N', b'G', 13, 10, 26, 10, ..] => Some(("png", "image/png")),
        [0xff, 0xd8, 0xff, ..] => Some(("jpg", "image/jpeg")),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(("gif", "image/gif")),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some(("webp", "image/webp")),
        _ => None,
    }
}

fn invalid_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid attachment path")
}

// Open each component relative to the canonical temp directory in order.
// Excluding FILE_SHARE_DELETE prevents renames while opening the next component.
fn directory(path: &Path, create: bool) -> io::Result<File> {
    if create
        && let Err(e) = fs::create_dir(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    let handle = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let info = handle.metadata()?;
    if !info.is_dir() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid_path());
    }
    Ok(handle)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    volume: u32,
    index: u64,
    created: u64,
}

fn identity(file: &File) -> io::Result<Identity> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle remains open and info is a writable Win32 output buffer.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.nNumberOfLinks != 1
        || !file.metadata()?.is_file()
    {
        return Err(invalid_path());
    }
    Ok(Identity {
        volume: info.dwVolumeSerialNumber,
        index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        created: (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
            | u64::from(info.ftCreationTime.dwLowDateTime),
    })
}

fn open_read(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

pub struct Cache {
    scope: PathBuf,
    pub activity: tokio::sync::RwLock<()>,
}

impl Cache {
    pub fn new(port: u16, shared_port: u16, shared_only: bool) -> io::Result<Self> {
        let suffix = if shared_only { "-shared" } else { "" };
        let scope = fs::canonicalize(env::temp_dir())?
            .join("modex-uploads")
            .join(format!("host-{port}-{shared_port}{suffix}"));
        Ok(Self {
            scope,
            activity: Default::default(),
        })
    }

    fn lock(scope: &Path, create: bool) -> io::Result<[File; 2]> {
        Ok([
            directory(scope.parent().ok_or_else(invalid_path)?, create)?,
            directory(scope, create)?,
        ])
    }

    pub async fn receive(&self, request: Request<Incoming>) -> Result<Pending, StatusCode> {
        let size = request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| (1..=MAX_SIZE).contains(n))
            .ok_or(StatusCode::PAYLOAD_TOO_LARGE)?;
        let name = filename(request.headers())?;
        let scope = self.scope.clone();
        let mut body = request.into_body();
        // Backpressure bounds queued data. On cancellation an incomplete body
        // fails the size check and an unclaimed Pending rolls back on drop.
        let (send, recv) = mpsc::channel(2);
        let writer = spawn_blocking(move || Pending::write(scope, name, size, recv));
        let mut received = 0;
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|_| StatusCode::BAD_REQUEST)?;
            if let Ok(chunk) = frame.into_data()
                && !chunk.is_empty()
            {
                received += chunk.len() as u64;
                if received > size {
                    return Err(StatusCode::PAYLOAD_TOO_LARGE);
                }
                send.send(chunk)
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            }
        }
        if received != size {
            return Err(StatusCode::BAD_REQUEST);
        }
        drop(send);
        writer
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    }

    pub async fn inspect(
        &self,
        pins: HashSet<String>,
        clear: bool,
    ) -> io::Result<(Value, HashSet<String>)> {
        let scope = self.scope.clone();
        spawn_blocking(move || Self::scan(&scope, &pins, clear)).await?
    }

    fn stored_file(folder: &Path, remove: bool) -> io::Result<Option<u64>> {
        let _guard = directory(folder, false)?;
        let mut files = fs::read_dir(folder)?;
        let Some(file) = files.next().transpose()? else {
            return Ok(None);
        };
        if files.next().is_some() || !file.file_type()?.is_file() {
            return Ok(None);
        }
        let reader = if remove {
            OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES | DELETE)
                .share_mode(0)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(file.path())?
        } else {
            open_read(&file.path())?
        };
        identity(&reader)?;
        let size = reader.metadata()?.len();
        if remove {
            delete_on_close(&reader)?;
        }
        Ok(Some(size))
    }

    fn scan(
        scope: &Path,
        pins: &HashSet<String>,
        clear: bool,
    ) -> io::Result<(Value, HashSet<String>)> {
        let _locks = Self::lock(scope, true)?;
        // Finish enumeration before deleting anything so an iterator error cannot
        // hide earlier removals from the device registry.
        let entries = fs::read_dir(scope)?.collect::<io::Result<Vec<_>>>()?;
        let mut removed = HashSet::new();
        let (mut count, mut bytes, mut failed, mut protected) = (0u64, 0u64, 0u64, 0u64);
        for entry in entries {
            let id = entry.file_name();
            let Some(id) = id.to_str() else { continue };
            if id.len() != 32
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            {
                continue;
            }
            let pinned = pins.contains(id);
            let remove = clear && !pinned;
            let path = entry.path();
            match Self::stored_file(&path, remove) {
                Ok(Some(_)) if remove => {
                    removed.insert(id.to_owned());
                    let _ = fs::remove_dir(&path);
                }
                Ok(Some(size)) => {
                    count += 1;
                    bytes += size;
                    protected += u64::from(pinned);
                }
                Err(e) if e.raw_os_error() == Some(32) => {
                    // An open download can deny DELETE while remaining readable.
                    // Count it as retained. An unfinished exclusive writer stays invisible.
                    if remove && let Ok(Some(size)) = Self::stored_file(&path, false) {
                        count += 1;
                        bytes += size;
                        failed += 1;
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                    ) => {}
                Err(_) => failed += 1,
                Ok(None) => {}
            }
        }
        Ok((
            json!({"count":count,"bytes":bytes,"protected":protected,"removed":removed.len(),"failed":failed}),
            removed,
        ))
    }
}

fn delete_on_close(file: &File) -> io::Result<()> {
    let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the caller owns this exclusive handle and the disposition buffer.
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&delete as *const FILE_DISPOSITION_INFO).cast(),
            size_of_val(&delete) as u32,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[derive(Clone)]
pub struct Upload {
    pub id: String,
    name: String,
    mime: Option<&'static str>,
    size: u64,
    scope: PathBuf,
    identity: Identity,
}

pub struct Pending {
    upload: Option<Upload>,
    file: Option<File>,
    folder: PathBuf,
    guard: Option<File>,
    _parents: [File; 2],
}

impl Pending {
    fn write(
        scope: PathBuf,
        mut name: String,
        size: u64,
        mut recv: mpsc::Receiver<Bytes>,
    ) -> io::Result<Self> {
        let next = |recv: &mut mpsc::Receiver<Bytes>| {
            recv.blocking_recv()
                .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))
        };
        let mut prefix = Vec::with_capacity(12);
        let mut rest = Bytes::new();
        while prefix.len() < size.min(12) as usize {
            rest = next(&mut recv)?;
            let take = rest.len().min(12 - prefix.len());
            prefix.extend_from_slice(&rest.split_to(take));
        }
        let mime = image_type(&prefix).map(|(extension, mime)| {
            let lower = name.to_ascii_lowercase();
            if !lower.ends_with(&format!(".{extension}"))
                && !(extension == "jpg" && lower.ends_with(".jpeg"))
            {
                name.push('.');
                name.push_str(extension);
            }
            mime
        });
        let parents = Cache::lock(&scope, true)?;
        let id = HEXLOWER.encode(&random::<16>()?);
        let folder = scope.join(&id);
        fs::create_dir(&folder)?;
        let mut pending = Self {
            upload: None,
            file: None,
            guard: None,
            folder,
            _parents: parents,
        };
        pending.guard = match directory(&pending.folder, false) {
            Ok(guard) => Some(guard),
            Err(error) => {
                let _ = fs::remove_dir(&pending.folder);
                return Err(error);
            }
        };
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES | WRITE_DAC | DELETE)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(pending.folder.join(&name))?;
        pending.file = Some(file);
        let file = pending.file.as_mut().unwrap();
        private_file::restrict(file)?;
        let identity = identity(file)?;
        file.write_all(&prefix)?;
        file.write_all(&rest)?;
        while let Some(chunk) = recv.blocking_recv() {
            file.write_all(&chunk)?;
        }
        if file.metadata()?.len() != size {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        pending.upload = Some(Upload {
            id,
            name,
            mime,
            size,
            scope,
            identity,
        });
        Ok(pending)
    }

    pub fn commit(mut self) -> Upload {
        drop(self.file.take());
        drop(self.guard.take());
        self.upload.take().expect("completed upload")
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if self.guard.is_none() {
            return;
        }
        if let Some(file) = self.file.take() {
            let _ = delete_on_close(&file);
        }
        drop(self.guard.take());
        let _ = fs::remove_dir(&self.folder);
    }
}

impl Upload {
    pub async fn for_send(
        owned: &tokio::sync::watch::Receiver<Vec<Self>>,
        attachments: &Value,
    ) -> Result<(Vec<Value>, Vec<File>), &'static str> {
        let ids = attachments
            .as_array()
            .filter(|items| items.len() <= MAX_ATTACHMENTS)
            .ok_or("每次最多发送 8 个附件。")?;
        if ids.is_empty() {
            return Ok((Vec::new(), Vec::new()));
        }
        let mut files = Vec::with_capacity(ids.len());
        {
            let owned = owned.borrow();
            for id in ids {
                let id = id.as_str().ok_or(INVALID_ATTACHMENT)?;
                let file = owned
                    .iter()
                    .find(|file| file.id == id)
                    .ok_or(INVALID_ATTACHMENT)?;
                files.push(file.clone());
            }
        }
        // Keep the verified handles together so an earlier file cannot be
        // replaced or removed while the rest of the submission is checked.
        spawn_blocking(move || -> io::Result<_> {
            let handles = files
                .iter()
                .map(Upload::open)
                .collect::<io::Result<Vec<_>>>()?;
            let items = files
                .iter()
                .map(|file| {
                    let mut item = file.descriptor();
                    let path = file.scope.join(&file.id).join(&file.name);
                    let path = path.to_str().ok_or_else(invalid_path)?;
                    item["file"] = path.strip_prefix(r"\\?\").unwrap_or(path).into();
                    Ok(item)
                })
                .collect::<io::Result<Vec<_>>>()?;
            Ok((items, handles))
        })
        .await
        .map_err(|_| INVALID_ATTACHMENT)?
        .map_err(|_| INVALID_ATTACHMENT)
    }

    pub fn descriptor(&self) -> Value {
        let kind = if self.mime.is_some() { "image" } else { "file" };
        json!({"id":self.id,"name":self.name,"kind":kind,"size":self.size,"url":format!("/upload/{}",self.id)})
    }

    fn open(&self) -> io::Result<File> {
        let _parents = Cache::lock(&self.scope, false)?;
        let folder = self.scope.join(&self.id);
        let _guard = directory(&folder, false)?;
        let file = open_read(&folder.join(&self.name))?;
        if identity(&file)? != self.identity || file.metadata()?.len() != self.size {
            return Err(invalid_path());
        }
        Ok(file)
    }

    pub async fn serve(
        self,
        method: &Method,
        headers: &HeaderMap,
        reply: Builder,
    ) -> Response<Body> {
        let size = self.size;
        let mime = self.mime;
        let name = self.name.clone();
        let Ok(Ok(file)) = spawn_blocking(move || self.open()).await else {
            return finish(reply.status(StatusCode::NOT_FOUND), method, Bytes::new());
        };
        serve_file(file, size, &name, mime, method, headers, reply)
    }
}

#[derive(serde::Deserialize)]
pub struct Resource {
    file: PathBuf,
    root: Option<PathBuf>,
    mime: Option<String>,
}

impl Resource {
    fn open(&self) -> io::Result<File> {
        if !self.file.is_absolute() {
            return Err(invalid_path());
        }
        let path = fs::canonicalize(&self.file)?;
        if let Some(root) = &self.root {
            let root = fs::canonicalize(root)?;
            let relative = path.strip_prefix(root).map_err(|_| invalid_path())?;
            for part in relative.iter() {
                let name = part.to_str().ok_or_else(invalid_path)?.to_ascii_lowercase();
                if name.starts_with('.')
                    || matches!(
                        name.split('.').next(),
                        Some("secret" | "secrets" | "credential" | "credentials")
                    )
                {
                    return Err(invalid_path());
                }
            }
        } else {
            let actual = path.to_str().ok_or_else(invalid_path)?;
            if !actual
                .strip_prefix(r"\\?\")
                .unwrap_or(actual)
                .eq_ignore_ascii_case(self.file.to_str().ok_or_else(invalid_path)?)
            {
                return Err(invalid_path());
            }
        }
        // Pin each canonical directory through the final open, preventing a
        // junction swap between the containment check and the file read.
        let mut guards = Vec::new();
        for parent in path
            .ancestors()
            .skip(1)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            if parent.parent().is_some() {
                guards.push(directory(parent, false)?);
            }
        }
        let file = open_read(&path)?;
        identity(&file)?;
        Ok(file)
    }
    pub async fn serve(
        self,
        method: &Method,
        headers: &HeaderMap,
        reply: Builder,
    ) -> Response<Body> {
        let Ok(Ok((file, size, resource))) = spawn_blocking(move || -> io::Result<_> {
            let file = self.open()?;
            let size = file.metadata()?.len();
            Ok((file, size, self))
        })
        .await
        else {
            return finish(reply.status(StatusCode::NOT_FOUND), method, Bytes::new());
        };
        let name = resource
            .file
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        serve_file(
            file,
            size,
            &name,
            resource.mime.as_deref(),
            method,
            headers,
            reply,
        )
    }
}

fn serve_file(
    mut file: File,
    size: u64,
    name: &str,
    mime: Option<&str>,
    method: &Method,
    headers: &HeaderMap,
    mut reply: Builder,
) -> Response<Body> {
    let disposition = if mime.is_some() {
        "inline"
    } else {
        "attachment"
    };
    let filename = format!(
        "{disposition}; filename*=UTF-8''{}",
        utf8_percent_encode(name, URI_COMPONENT)
    );
    let mut ranges = headers.get_all(header::RANGE).iter();
    let range = if let Some(value) = ranges.next() {
        let range = value.to_str().ok().and_then(|s| byte_range(s, size));
        let Some(range) = range.filter(|_| ranges.next().is_none()) else {
            return finish(
                reply
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}")),
                method,
                Bytes::new(),
            );
        };
        reply = reply.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{size}", range.start, range.end - 1),
        );
        range
    } else {
        0..size
    };
    let len = range.end - range.start;
    let body = if method == Method::HEAD {
        Body::default()
    } else {
        if range.start > 0 && file.seek(SeekFrom::Start(range.start)).is_err() {
            return finish(
                reply.status(StatusCode::INTERNAL_SERVER_ERROR),
                method,
                Bytes::new(),
            );
        }
        let reader = tokio::fs::File::from_std(file).take(len);
        let stream = ReaderStream::with_capacity(reader, 64 * 1024).map_ok(Frame::data);
        StreamBody::new(stream).boxed_unsync()
    };
    reply
        .header(
            header::CONTENT_TYPE,
            mime.unwrap_or("application/octet-stream"),
        )
        .header(header::CONTENT_DISPOSITION, filename)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, len)
        .body(body)
        .expect("valid attachment headers")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{Registry, Scope, token_key};

    fn stage(scope: &Path, size: u64) -> io::Result<Pending> {
        let (sender, receiver) = mpsc::channel(3);
        for bytes in [b"\x89PN".as_slice(), b"G\r\n\x1a\n", b"abcdefgh"] {
            sender.try_send(Bytes::from_static(bytes)).unwrap();
        }
        drop(sender);
        Pending::write(scope.to_owned(), "split".into(), size, receiver)
    }

    #[test]
    fn short_writes_and_unclaimed_success_are_rolled_back() {
        let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let scope = root.join("host-1111-2222");
        assert!(stage(&scope, 17).is_err());
        assert_eq!(fs::read_dir(&scope).unwrap().count(), 0);
        let pending = stage(&scope, 16).unwrap();
        let upload = pending.upload.as_ref().unwrap();
        assert_eq!(upload.name, "split.png");
        assert_eq!(
            Cache::scan(&scope, &HashSet::new(), false).unwrap().0["count"],
            0
        );
        drop(pending);
        assert_eq!(fs::read_dir(&scope).unwrap().count(), 0);
        let saved = stage(&scope, 16).unwrap().commit();
        assert!(saved.open().is_ok());
        let path = scope.join(&saved.id).join(&saved.name);
        let second = root.join("copy.png");
        fs::hard_link(&path, &second).unwrap();
        assert!(saved.open().is_err());
        fs::remove_file(second).unwrap();
        assert_eq!(
            Cache::scan(&scope, &HashSet::new(), false).unwrap().0["bytes"],
            16
        );
        assert_eq!(
            Cache::scan(&root.join("host-1111-2222-shared"), &HashSet::new(), false)
                .unwrap()
                .0["count"],
            0
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn attachments_are_scoped_and_held_together_until_release() {
        let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let scope = root.join("host-1111-2222");
        let saved = spawn_blocking(move || stage(&scope, 16).unwrap().commit())
            .await
            .unwrap();
        let path = saved.scope.join(&saved.id).join(&saved.name);
        let id = saved.id.clone();
        let (_, owned) = tokio::sync::watch::channel(vec![saved]);
        let (_, other) = tokio::sync::watch::channel(Vec::new());
        let eight = json!(vec![&id; 8]);
        assert!(Upload::for_send(&other, &eight).await.is_err());
        assert!(
            Upload::for_send(&owned, &json!(vec![&id; 9]))
                .await
                .is_err()
        );
        assert!(Upload::for_send(&owned, &json!([id, null])).await.is_err());
        let (_, handles) = Upload::for_send(&owned, &eight).await.unwrap();
        assert_eq!(handles.len(), 8);
        assert!(fs::rename(&path, path.with_extension("old")).is_err());
        drop(handles);
        fs::rename(&path, path.with_extension("old")).unwrap();
        fs::write(&path, [0; 16]).unwrap();
        assert!(Upload::for_send(&owned, &eight).await.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn revocation_between_post_and_commit_discards_the_file() {
        let root = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let scope = root.join("host-1111-2222");
        let (registry, code) = Registry::start(None, true).unwrap();
        let token = registry
            .pair(code.into_bytes(), Scope::Local, "test".into())
            .await
            .ok()
            .unwrap();
        let key = token_key(&token);
        let path = scope.clone();
        let pending = spawn_blocking(move || stage(&path, 16))
            .await
            .unwrap()
            .unwrap();
        registry.logout(key.clone(), Scope::Local).await.unwrap();
        assert!(
            registry
                .add_upload(&key, Scope::Local, pending)
                .await
                .is_none()
        );
        assert_eq!(fs::read_dir(scope).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }
}
