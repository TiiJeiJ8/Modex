use bytes::Bytes;
use flate2::read::GzDecoder;
use http_body_util::{BodyExt, Full, combinators::UnsyncBoxBody};
use hyper::{HeaderMap, Method, Response, StatusCode, header};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap},
    io::{self, Read},
    ops::Range,
    path::Path,
};

pub type Body = UnsyncBoxBody<Bytes, io::Error>;

#[derive(Deserialize)]
struct Manifest {
    version: String,
    files: BTreeMap<String, (String, String)>,
}

struct Asset {
    mime: String,
    content: Bytes,
}

pub struct Assets {
    etag: String,
    files: HashMap<String, Asset>,
}

impl Assets {
    pub fn load(archive: &[u8]) -> io::Result<Self> {
        let mut archive = tar::Archive::new(GzDecoder::new(archive));
        let mut entries = archive.entries()?;
        let mut read = |path: &str| -> io::Result<Vec<u8>> {
            let mut entry = entries.next().ok_or(io::ErrorKind::UnexpectedEof)??;
            if !entry.header().entry_type().is_file() || entry.path()?.as_ref() != Path::new(path) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Expected {path} in Modex archive"),
                ));
            }
            let mut bytes = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        let manifest: Manifest = serde_json::from_slice(&read("web/assets.json")?)?;
        let mut files = HashMap::with_capacity(manifest.files.len());
        for (url, (file, mime)) in manifest.files {
            let content = Bytes::from(read(&file)?);
            files.insert(url, Asset { mime, content });
        }
        Ok(Self {
            etag: format!("\"{}\"", manifest.version),
            files,
        })
    }

    pub fn serve(
        &self,
        path: &str,
        method: &Method,
        headers: &HeaderMap,
        mut reply: hyper::http::response::Builder,
    ) -> Response<Body> {
        let Some(asset) = self.files.get(path) else {
            return finish(reply.status(StatusCode::NOT_FOUND), method, Bytes::new());
        };
        reply = reply.header(header::CONTENT_TYPE, &asset.mime);
        let cacheable = !matches!(path, "/" | "/sw.js");
        if path == "/sw.js" {
            reply = reply.header("Service-Worker-Allowed", "/");
        }
        if cacheable {
            let cache = if asset.mime == "font/woff2" {
                "private, max-age=604800"
            } else {
                "private, no-cache"
            };
            reply = reply
                .header(header::CACHE_CONTROL, cache)
                .header(header::ETAG, &self.etag);
            if headers
                .get(header::IF_NONE_MATCH)
                .is_some_and(|v| v == self.etag.as_str())
            {
                return reply
                    .status(StatusCode::NOT_MODIFIED)
                    .body(Body::default())
                    .unwrap();
            }
        }
        reply = reply.header(header::ACCEPT_RANGES, "bytes");
        let size = asset.content.len() as u64;
        let mut content = asset.content.clone();
        let mut ranges = headers.get_all(header::RANGE).iter();
        if let Some(value) = ranges.next()
            && headers
                .get(header::IF_RANGE)
                .is_none_or(|v| cacheable && v == self.etag.as_str())
        {
            let range = value.to_str().ok().and_then(|s| byte_range(s, size));
            let Some(range) = range.filter(|_| ranges.next().is_none()) else {
                reply = reply
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"));
                return finish(reply, method, Bytes::new());
            };
            reply = reply.status(StatusCode::PARTIAL_CONTENT).header(
                header::CONTENT_RANGE,
                format!("bytes {}-{}/{size}", range.start, range.end - 1),
            );
            content = content.slice(range.start as usize..range.end as usize);
        }
        finish(reply, method, content)
    }
}

pub fn finish(
    mut reply: hyper::http::response::Builder,
    method: &Method,
    content: Bytes,
) -> Response<Body> {
    if !reply
        .headers_ref()
        .unwrap()
        .contains_key(header::CACHE_CONTROL)
    {
        reply = reply.header(header::CACHE_CONTROL, "no-store");
    }
    let reply = reply.header(header::CONTENT_LENGTH, content.len());
    let body = if method == Method::HEAD {
        Bytes::new()
    } else {
        content
    };
    let body = Full::new(body)
        .map_err(|never| match never {})
        .boxed_unsync();
    reply.body(body).expect("valid response headers")
}

// The HTTP end is inclusive. Both in-memory slices and file readers use an
// exclusive upper bound, including open-ended and suffix requests.
pub fn byte_range(value: &str, size: u64) -> Option<Range<u64>> {
    fn number(value: &str) -> Option<u64> {
        if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        Some(value.parse().unwrap_or(u64::MAX))
    }
    let (first, last) = value.strip_prefix("bytes=")?.split_once('-')?;
    let range = if first.is_empty() {
        size.saturating_sub(number(last)?)..size
    } else {
        let end = if last.is_empty() {
            size
        } else {
            number(last)?.saturating_add(1).min(size)
        };
        number(first)?..end
    };
    (!range.is_empty()).then_some(range)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_byte_ranges_follow_the_resource_contract() {
        assert_eq!(byte_range("bytes=0-0", 5), Some(0..1));
        assert_eq!(byte_range("bytes=3-", 5), Some(3..5));
        assert_eq!(byte_range("bytes=-2", 5), Some(3..5));
        assert_eq!(byte_range("bytes=-10", 5), Some(0..5));
        assert_eq!(byte_range("bytes=1-9999999999999999999999", 5), Some(1..5));
        assert_eq!(byte_range("bytes=0-", 0), None);
        for value in [
            "bytes=-",
            "bytes=5-",
            "bytes=-0",
            "bytes=4-3",
            "bytes=1-2,3-4",
            "bytes=+1-2",
            "pages=0-1",
            "bytes=1--",
        ] {
            assert_eq!(byte_range(value, 5), None, "{value}");
        }
    }
}
