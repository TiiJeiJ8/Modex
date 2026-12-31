use crate::devices::random;
use bytes::Bytes;
use data_encoding::BASE64URL_NOPAD;
use http_body_util::Full;
use hyper::{Request, StatusCode, client::conn::http1};
use hyper_util::rt::TokioIo;
use p256::{PublicKey, SecretKey, elliptic_curve::sec1::ToEncodedPoint};
use ring::{aead, agreement, hkdf, rand::SystemRandom, signature};
use serde_json::{Value, json};
use std::{io, sync::Arc, time::Duration};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, pki_types::ServerName},
};
use tokio_util::sync::CancellationToken;
use url::Url;

#[derive(Clone)]
pub struct Keys {
    secret: SecretKey,
    pub public: String,
}

impl Keys {
    fn from_secret(secret: SecretKey) -> Self {
        let point = secret.public_key().to_encoded_point(false);
        let public = BASE64URL_NOPAD.encode(point.as_bytes());
        Self { secret, public }
    }

    pub fn generate() -> io::Result<Self> {
        loop {
            if let Ok(secret) = SecretKey::from_slice(&random::<32>()?) {
                return Ok(Self::from_secret(secret));
            }
        }
    }

    pub fn restore(saved: &Value) -> Option<Self> {
        let bytes = decode(&saved["privateKey"])?;
        let keys = Self::from_secret(SecretKey::from_slice(&bytes).ok()?);
        (saved["publicKey"] == keys.public).then_some(keys)
    }

    pub fn stored(&self) -> Value {
        json!({"publicKey": self.public, "privateKey": BASE64URL_NOPAD.encode(&self.secret.to_bytes())})
    }
}

fn decode(value: &Value) -> Option<Vec<u8>> {
    BASE64URL_NOPAD
        .decode(value.as_str()?.trim_end_matches('=').as_bytes())
        .ok()
}

pub fn valid_subscription(subscription: &Value) -> bool {
    const PROVIDERS: [&str; 4] = [
        "fcm.googleapis.com",
        "push.services.mozilla.com",
        "web.push.apple.com",
        "notify.windows.com",
    ];
    let Some(endpoint) = subscription["endpoint"].as_str() else {
        return false;
    };
    if subscription.to_string().encode_utf16().count() > 4096 {
        return false;
    }
    let Ok(url) = Url::parse(endpoint) else {
        return false;
    };
    let Some(host) = url.domain() else {
        return false;
    };
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !PROVIDERS.iter().any(|provider| {
            host == *provider
                || host
                    .strip_suffix(provider)
                    .is_some_and(|s| s.ends_with('.'))
        })
    {
        return false;
    }
    let keys = &subscription["keys"];
    decode(&keys["p256dh"])
        .is_some_and(|point| point.len() == 65 && PublicKey::from_sec1_bytes(&point).is_ok())
        && decode(&keys["auth"]).is_some_and(|auth| auth.len() >= 16)
}

const DEADLINE: Duration = Duration::from_secs(8);

struct Length(usize);
impl hkdf::KeyType for Length {
    fn len(&self) -> usize {
        self.0
    }
}
fn expand<const N: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Option<[u8; N]> {
    let mut bytes = [0u8; N];
    prk.expand(info, Length(N)).ok()?.fill(&mut bytes).ok()?;
    Some(bytes)
}

// RFC 8291 uses a single RFC 8188 record with a fresh application-server
// key for every message. The long-lived VAPID key signs only the JWT.
fn encrypt(receiver: &[u8], auth: &[u8], mut payload: Vec<u8>) -> Option<Vec<u8>> {
    if payload.len() > 3993 {
        return None;
    }
    let secret =
        agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &SystemRandom::new())
            .ok()?;
    let sender = secret.compute_public_key().ok()?;
    let public = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, receiver);
    let ikm = agreement::agree_ephemeral(secret, &public, |shared| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(shared);
        expand::<32>(&prk, &[b"WebPush: info\0", receiver, sender.as_ref()])
    })
    .ok()??;
    let salt = random::<16>().ok()?;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(&ikm);
    let key = expand::<16>(&prk, &[b"Content-Encoding: aes128gcm\0"])?;
    let nonce = expand::<12>(&prk, &[b"Content-Encoding: nonce\0"])?;
    let cipher = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_128_GCM, &key).ok()?);
    payload.push(2);
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut payload,
        )
        .ok()?;
    let mut body = Vec::with_capacity(86 + payload.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&4096u32.to_be_bytes());
    body.push(65);
    body.extend_from_slice(sender.as_ref());
    body.extend(payload);
    Some(body)
}

impl Keys {
    fn request(
        &self,
        subscription: &Value,
        item: &Value,
    ) -> Option<(String, Request<Full<Bytes>>)> {
        if !valid_subscription(subscription) {
            return None;
        }
        let url = Url::parse(subscription["endpoint"].as_str()?).ok()?;
        let host = url.domain()?.to_owned();
        let kind = item["kind"].as_str()?;
        if !matches!(kind, "waiting" | "approval" | "failed" | "completed") {
            return None;
        }
        let thread_id = item["threadId"].as_str()?;
        if thread_id.is_empty() {
            return None;
        }
        let payload = json!({"kind":kind,"threadId":thread_id})
            .to_string()
            .into_bytes();
        let keys = &subscription["keys"];
        let body = encrypt(&decode(&keys["p256dh"])?, &decode(&keys["auth"])?, payload)?;
        let claims = json!({"aud":url.origin().ascii_serialization(),"exp":crate::devices::now()/1000+43200,"sub":"mailto:modex@localhost.localdomain"});
        let header = BASE64URL_NOPAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let signed = format!(
            "{header}.{}",
            BASE64URL_NOPAD.encode(claims.to_string().as_bytes())
        );
        let rng = SystemRandom::new();
        let pair = signature::EcdsaKeyPair::from_private_key_and_public_key(
            &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
            &self.secret.to_bytes(),
            &BASE64URL_NOPAD.decode(self.public.as_bytes()).ok()?,
            &rng,
        )
        .ok()?;
        let signature = pair.sign(&rng, signed.as_bytes()).ok()?;
        let token = format!(
            "vapid t={signed}.{}, k={}",
            BASE64URL_NOPAD.encode(signature.as_ref()),
            self.public
        );
        let request = Request::post(&url[url::Position::BeforePath..url::Position::AfterQuery])
            .header("Host", &host)
            .header("Authorization", token)
            .header("TTL", "300")
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .header("Urgency", "normal")
            .header("Content-Length", body.len())
            .body(Full::new(Bytes::from(body)))
            .ok()?;
        Some((host, request))
    }
}

async fn post(host: String, request: Request<Full<Bytes>>) -> Option<StatusCode> {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let stream = tokio::net::TcpStream::connect((host.as_str(), 443))
        .await
        .ok()?;
    exchange(host, request, stream, roots).await
}

async fn exchange(
    host: String,
    request: Request<Full<Bytes>>,
    stream: tokio::net::TcpStream,
    roots: RootCertStore,
) -> Option<StatusCode> {
    #[allow(deprecated)]
    let provider = tokio_rustls::rustls::crypto::ring::default_provider();
    let config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .ok()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let tls = TlsConnector::from(Arc::new(config))
        .connect(ServerName::try_from(host).ok()?, stream)
        .await
        .ok()?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(tls)).await.ok()?;
    // Drive both futures in the same cancellation scope. Redirects are never followed.
    let response = sender.send_request(request);
    tokio::pin!(response);
    tokio::select! {
        result=&mut response=>Some(result.ok()?.status()),
        _=connection=>Some(response.await.ok()?.status()),
    }
}

pub async fn deliver(
    keys: Keys,
    subscription: Value,
    item: Value,
    stop: CancellationToken,
) -> Option<StatusCode> {
    let job = async move {
        let (host, request) =
            tokio::task::spawn_blocking(move || keys.request(&subscription, &item))
                .await
                .ok()??;
        post(host, request).await
    };
    bounded(stop, DEADLINE, job).await
}

async fn bounded(
    stop: CancellationToken,
    deadline: Duration,
    job: impl Future<Output = Option<StatusCode>>,
) -> Option<StatusCode> {
    tokio::select! {
        biased;
        _=stop.cancelled()=>None,
        status=tokio::time::timeout(deadline,job)=>status.ok().flatten(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn provider_tls_request_is_interoperable_and_cancellable() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_rustls::rustls::{ServerConfig, pki_types::PrivatePkcs8KeyDer};
        let host = "web.push.apple.com";
        let receiver = Keys::generate().unwrap();
        let keys = Keys::generate().unwrap();
        let auth = random::<16>().unwrap();
        let sub = json!({"endpoint":"https://web.push.apple.com/test?q=one", "keys":{"p256dh":receiver.public,"auth":BASE64URL_NOPAD.encode(&auth)}});
        let item = json!({"kind":"completed","threadId":"fixture","title":"local only","text":"local only"});
        assert!(
            keys.request(&sub, &json!({"kind":"unknown","threadId":"fixture"}))
                .is_none()
        );
        let (name, request) = keys.request(&sub, &item).unwrap();
        let cert = rcgen::generate_simple_self_signed(vec![host.into()]).unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(cert.cert.der().clone()).unwrap();
        #[allow(deprecated)]
        let provider = tokio_rustls::rustls::crypto::ring::default_provider();
        let tls = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![cert.cert.der().clone()],
                PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()).into(),
            )
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let provider = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = tokio_rustls::TlsAcceptor::from(Arc::new(tls))
                .accept(stream)
                .await
                .unwrap();
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                assert!(header.len() < 8192);
                header.push(stream.read_u8().await.unwrap());
            }
            let header = String::from_utf8(header).unwrap();
            assert!(header.starts_with("POST /test?q=one HTTP/1.1"));
            let get = |name: &str| {
                header
                    .lines()
                    .filter_map(|l| l.split_once(": "))
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .unwrap()
                    .1
                    .to_string()
            };
            assert_eq!(get("content-encoding"), "aes128gcm");
            assert_eq!(get("ttl"), "300");
            assert_eq!(get("host"), host);
            let mut body = vec![0; get("content-length").parse().unwrap()];
            stream.read_exact(&mut body).await.unwrap();
            stream
                .write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
            (get("authorization"), body)
        });
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        assert_eq!(
            bounded(
                CancellationToken::new(),
                DEADLINE,
                exchange(name, request, stream, roots)
            )
            .await,
            Some(StatusCode::GONE)
        );
        let (authorization, body) = provider.await.unwrap();
        let (token, public_key) = authorization
            .strip_prefix("vapid t=")
            .unwrap()
            .split_once(", k=")
            .unwrap();
        assert_eq!(public_key, keys.public);
        let (content, sig) = token.rsplit_once('.').unwrap();
        let decode = |data: &str| BASE64URL_NOPAD.decode(data.as_bytes()).unwrap();
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, decode(public_key))
            .verify(content.as_bytes(), &decode(sig))
            .unwrap();
        let claims: Value =
            serde_json::from_slice(&decode(content.split_once('.').unwrap().1)).unwrap();
        assert_eq!(claims["aud"], "https://web.push.apple.com");
        assert_eq!(claims["sub"], "mailto:modex@localhost.localdomain");
        assert!(
            (43180..=43200)
                .contains(&(claims["exp"].as_u64().unwrap() - crate::devices::now() / 1000))
        );
        // Use the same independent receiver implementation as the Node adapter.
        // Only randomly generated test material crosses this local pipe.
        let mut child=std::process::Command::new("node").arg("-e").arg(r#"
            const {createECDH}=require('node:crypto')
            const ece=require('http_ece')
            const data=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
            const privateKey=createECDH('prime256v1')
            privateKey.setPrivateKey(Buffer.from(data.key,'base64url'))
            const plain=ece.decrypt(Buffer.from(data.body,'base64url'),{privateKey,authSecret:Buffer.from(data.auth,'base64url'),version:'aes128gcm'})
            require('node:assert/strict').deepEqual(JSON.parse(plain),{kind:'completed',threadId:'fixture'})
        "#).stdin(std::process::Stdio::piped()).spawn().unwrap();
        let fixture = json!({"key":receiver.stored()["privateKey"],"auth":sub["keys"]["auth"],"body":BASE64URL_NOPAD.encode(&body)});
        serde_json::to_writer(child.stdin.take().unwrap(), &fixture).unwrap();
        assert!(child.wait().unwrap().success());
        let stop = CancellationToken::new();
        stop.cancel();
        assert_eq!(
            bounded(stop, DEADLINE, std::future::ready(Some(StatusCode::OK))).await,
            None
        );
        assert_eq!(
            bounded(
                CancellationToken::new(),
                Duration::from_millis(10),
                std::future::pending()
            )
            .await,
            None
        );
    }

    #[test]
    fn validates_provider_keys_and_saved_vapid_pair() {
        let pair = Keys::generate().unwrap();
        let mut saved = pair.stored();
        assert!(Keys::restore(&saved).is_some_and(|key| key.public == pair.public));
        saved["publicKey"] = Keys::generate().unwrap().public.into();
        assert!(Keys::restore(&saved).is_none());
        let mut item =
            json!({"keys":{"p256dh":pair.public, "auth":BASE64URL_NOPAD.encode(&[0;16])}});
        for domain in [
            "fcm.googleapis.com",
            "updates.push.services.mozilla.com",
            "web.push.apple.com",
            "wns.notify.windows.com",
        ] {
            item["endpoint"] = format!("https://{domain}/test").into();
            assert!(valid_subscription(&item));
        }
        for endpoint in [
            "https://fcm.googleapis.com.invalid",
            "https://badweb.push.apple.com",
            "http://web.push.apple.com",
            "https://user@notify.windows.com",
            "https://notify.windows.com:8443",
        ] {
            item["endpoint"] = endpoint.into();
            assert!(!valid_subscription(&item));
        }
        item["endpoint"] = "https://web.push.apple.com/test".into();
        item["keys"]["p256dh"] = BASE64URL_NOPAD.encode(&[0; 65]).into();
        assert!(!valid_subscription(&item));
    }
}
