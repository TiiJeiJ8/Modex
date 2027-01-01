use crate::platform::{
    filesystem::{self, Identity, delete_on_close, directory, identity, invalid_path, open_read},
    paths,
};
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
    fs::{self, File},
    io::{self, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
use tokio::{io::AsyncReadExt, sync::mpsc, task::spawn_blocking};
use tokio_util::io::ReaderStream;
use unicode_normalization::UnicodeNormalization;

const MAX_SIZE: u64 = 50 * 1024 * 1024;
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
    if paths::reserved_name(&name) {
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

pub struct Cache {
    scope: PathBuf,
    pub admission: tokio::sync::Mutex<()>,
    pub activity: tokio::sync::RwLock<()>,
}

impl Cache {
    pub fn new(port: u16, shared_port: u16, shared_only: bool) -> io::Result<Self> {
        let suffix = if shared_only { "-shared" } else { "" };
        let scope = crate::platform::paths::upload_root(&fs::canonicalize(std::env::temp_dir())?)
            .join(format!("host-{port}-{shared_port}{suffix}"));
        Ok(Self {
            scope,
            admission: Default::default(),
            activity: Default::default(),
        })
    }

    fn lock(scope: &Path, create: bool) -> io::Result<[File; 2]> {
        Ok([
            directory(scope.parent().ok_or_else(invalid_path)?, create)?,
            directory(scope, create)?,
        ])
    }

    pub async fn limit(&self, value: Option<u64>) -> io::Result<u64> {
        let scope = self.scope.clone();
        spawn_blocking(move || {
            let _locks = Self::lock(&scope, true)?;
            let path = scope.join("limit-mb");
            if let Some(mb) = value {
                if !(1..=1024).contains(&mb) {
                    return Err(invalid_path());
                }
                let staging = scope.join(uuid::Uuid::new_v4().to_string());
                let mut file = private_file::create(&staging)?;
                write!(file, "{mb}")?;
                drop(file);
                fs::rename(staging, path)?;
                return Ok(mb);
            }
            let mut buf = String::new();
            match open_read(&path) {
                Ok(file) => {
                    identity(&file)?;
                    std::io::Read::read_to_string(&mut std::io::Read::take(file, 5), &mut buf)?;
                    buf.parse::<u64>()
                        .ok()
                        .filter(|n| (1..=1024).contains(n))
                        .ok_or_else(invalid_path)
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(1024),
                Err(err) => Err(err),
            }
        })
        .await?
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
        let limit = self
            .limit(None)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let (usage, _) = self
            .inspect(HashSet::new(), false, None)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if usage["bytes"].as_u64().unwrap_or_default() + size > limit * 1048576 {
            return Err(StatusCode::INSUFFICIENT_STORAGE);
        }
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
        eligible: Option<HashSet<String>>,
    ) -> io::Result<(Value, HashSet<String>)> {
        let scope = self.scope.clone();
        spawn_blocking(move || Self::scan(&scope, &pins, clear, eligible.as_ref())).await?
    }

    fn valid_id(id: &str) -> bool {
        id.len() == 32
            && id
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    }

    pub async fn open_folder(&self, id: &str) -> io::Result<()> {
        if !Self::valid_id(id) {
            return Err(invalid_path());
        }
        let _activity = self.activity.read().await;
        let scope = self.scope.clone();
        let folder = scope.join(id);
        spawn_blocking(move || {
            let _locks = Self::lock(&scope, false)?;
            let _guard = directory(&folder, false)?;
            let path = paths::display_path(folder.to_str().ok_or_else(invalid_path)?);
            crate::platform::process::open_folder(Path::new(path))
        })
        .await?
    }

    fn stored_file(folder: &Path, remove: bool) -> io::Result<Option<(u64, std::ffi::OsString)>> {
        let _guard = directory(folder, false)?;
        let mut files = fs::read_dir(folder)?;
        let Some(file) = files.next().transpose()? else {
            return Ok(None);
        };
        if files.next().is_some() || !file.file_type()?.is_file() {
            return Ok(None);
        }
        let reader = if remove {
            filesystem::open_for_delete(&file.path())?
        } else {
            open_read(&file.path())?
        };
        identity(&reader)?;
        let size = reader.metadata()?.len();
        if remove {
            delete_on_close(&reader)?;
        }
        Ok(Some((size, file.file_name())))
    }

    fn scan(
        scope: &Path,
        pins: &HashSet<String>,
        clear: bool,
        eligible: Option<&HashSet<String>>,
    ) -> io::Result<(Value, HashSet<String>)> {
        let _locks = Self::lock(scope, true)?;
        // Finish enumeration before deleting anything so an iterator error cannot
        // hide earlier removals from the device registry.
        let entries = fs::read_dir(scope)?.collect::<io::Result<Vec<_>>>()?;
        let mut removed = HashSet::new();
        let mut unknown = 0u64;
        let mut retained = Vec::new();
        let (mut count, mut bytes, mut failed, mut protected) = (0u64, 0u64, 0u64, 0u64);
        for entry in entries {
            let id = entry.file_name();
            let Some(id) = id.to_str() else { continue };
            if !Self::valid_id(id) {
                continue;
            }
            let pinned = pins.contains(id);
            let uncertain = !pinned && eligible.is_some_and(|ids| !ids.contains(id));
            let remove = clear && !pinned && !uncertain;
            let path = entry.path();
            match Self::stored_file(&path, remove) {
                Ok(Some(_)) if remove => {
                    removed.insert(id.to_owned());
                    let _ = fs::remove_dir(&path);
                }
                Ok(Some((size, name))) => {
                    count += 1;
                    bytes += size;
                    protected += u64::from(pinned);
                    unknown += u64::from(uncertain);
                    if pinned || uncertain {
                        let reason = if pinned { "protected" } else { "unknown" };
                        retained.push(json!({"id":id,"name":name.to_string_lossy(),"bytes":size,"reason":reason}));
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                    ) => {}
                Err(error) => {
                    // A download can deny DELETE while remaining readable. Skip unfinished writers.
                    if remove && let Ok(Some((size, name))) = Self::stored_file(&path, false) {
                        count += 1;
                        bytes += size;
                        retained.push(json!({"id":id,"name":name.to_string_lossy(),"bytes":size,"reason":"failed"}));
                    } else if filesystem::sharing_violation(&error) {
                        continue;
                    } else {
                        retained.push(json!({"id":id,"reason":"failed"}));
                    }
                    failed += 1;
                }
                Ok(None) => {}
            }
        }
        Ok((
            json!({"count":count,"bytes":bytes,"protected":protected,"unknown":unknown,"removed":removed.len(),"failed":failed,"retained":retained}),
            removed,
        ))
    }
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
        let file = filesystem::create_upload(&pending.folder.join(&name))?;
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
                    item["file"] = paths::display_path(path).into();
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
        } else if !paths::same_path(
            paths::display_path(path.to_str().ok_or_else(invalid_path)?),
            self.file.to_str().ok_or_else(invalid_path)?,
        ) {
            return Err(invalid_path());
        }
        filesystem::open_canonical(&path)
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
    use std::env;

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
            Cache::scan(&scope, &HashSet::new(), false, None).unwrap().0["count"],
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
            Cache::scan(&scope, &HashSet::new(), false, None).unwrap().0["bytes"],
            16
        );
        assert_eq!(
            Cache::scan(
                &root.join("host-1111-2222-shared"),
                &HashSet::new(),
                false,
                None
            )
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
        let scope = saved.scope.clone();
        let path = scope.join(&saved.id).join(&saved.name);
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
        let (info, removed) = Cache::scan(&scope, &HashSet::new(), true, None).unwrap();
        assert!(removed.is_empty());
        assert_eq!(
            info["retained"],
            json!([{"id":id,"name":"split.png","bytes":16,"reason":"failed"}])
        );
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
