//! Notifications on paired phones (web push: RFC 8030, 8291, 8292). A phone's page subscribes with
//! this computer's key and kaptn keeps the subscription with the device (remote.rs); when an agent or
//! the Captain needs the user, or an alert comes, each subscribed phone gets one, encrypted for that
//! phone (the push service carrying it can't read it).
use axum::http;
use base64ct::{Base64UrlUnpadded as B64, Encoding};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A phone's subscription, as its browser gives it (`PushSubscription.toJSON()`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Sub {
    pub endpoint: String,
    pub keys: SubKeys,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SubKeys {
    pub p256dh: String,
    pub auth: String,
}

/// Who the push services may contact about kaptn's notifications (VAPID asks for one).
const CONTACT: &str = "https://github.com/alafca/kaptn";
/// How long a push service keeps trying to deliver one: "needs you" an hour later is still news,
/// a day later it isn't.
const TTL: Duration = Duration::from_secs(3600);

/// The key, once read or made; one at a time: two made at once would leave a phone subscribed to
/// the one not kept.
static KEY: Mutex<Option<SigningKey>> = Mutex::new(None);

/// This computer's key for signing its notifications: made once, kept in the state dir (as the
/// daemon's token is). One that's there but can't be read is an error, never replaced: the phones
/// subscribed with it would stop getting notifications.
fn key() -> anyhow::Result<SigningKey> {
    let mut kept = KEY.lock().unwrap();
    if let Some(k) = kept.as_ref() {
        return Ok(k.clone());
    }
    let path = crate::state_dir().join("push-key");
    let key = match std::fs::read_to_string(&path) {
        Ok(text) => B64::decode_vec(text.trim()).ok().and_then(|raw| SigningKey::from_slice(&raw).ok()).ok_or_else(|| anyhow::anyhow!("{} isn't a key", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
            crate::files::write_atomic(&path, B64::encode_string(&key.to_bytes()).as_bytes())?;
            key
        }
        Err(e) => return Err(e.into()),
    };
    *kept = Some(key.clone());
    Ok(key)
}

fn public_of(key: &SigningKey) -> String {
    B64::encode_string(key.verifying_key().to_encoded_point(false).as_bytes())
}

/// The key a phone subscribes with (the page's `applicationServerKey`).
pub fn public_key() -> anyhow::Result<String> {
    Ok(public_of(&key()?))
}

/// The `Authorization` a push service wants: a token for its own address, signed with `key`.
fn vapid(key: &SigningKey, endpoint: &http::Uri, now_s: u64) -> anyhow::Result<String> {
    let aud = format!("{}://{}", endpoint.scheme_str().unwrap_or("https"), endpoint.authority().ok_or_else(|| anyhow::anyhow!("no host in {endpoint}"))?);
    let part = |v: serde_json::Value| B64::encode_string(v.to_string().as_bytes());
    let unsigned = format!("{}.{}", part(serde_json::json!({"typ": "JWT", "alg": "ES256"})), part(serde_json::json!({"aud": aud, "exp": now_s + 12 * 3600, "sub": CONTACT})));
    let signature: Signature = key.sign(unsigned.as_bytes());
    Ok(format!("vapid t={unsigned}.{}, k={}", B64::encode_string(&signature.to_bytes()), public_of(key)))
}

/// A subscription's parts, checked: an https push service, the phone's key, its 16-byte secret.
fn parts(sub: &Sub) -> anyhow::Result<(http::Uri, p256::PublicKey, web_push_native::Auth)> {
    let bad = |what: &str| anyhow::anyhow!("a phone's subscription has a bad {what}");
    let endpoint = sub.endpoint.parse::<http::Uri>().ok().filter(|u| u.scheme_str() == Some("https") && u.host().is_some() && sub.endpoint.len() <= 2048).ok_or_else(|| bad("address"))?;
    let public = B64::decode_vec(&sub.keys.p256dh).ok().and_then(|k| p256::PublicKey::from_sec1_bytes(&k).ok()).ok_or_else(|| bad("key"))?;
    let auth = B64::decode_vec(&sub.keys.auth).ok().filter(|a| a.len() == 16).ok_or_else(|| bad("secret"))?;
    Ok((endpoint, public, web_push_native::Auth::clone_from_slice(&auth)))
}

/// Whether `sub` is one notifications can go to (asked before it's kept).
pub fn check(sub: &Sub) -> anyhow::Result<()> {
    parts(sub).map(|_| ())
}

/// The request bringing `body` to the phone that subscribed with `sub`, encrypted for it; urgent,
/// so a phone lying idle gets it at once.
fn request(key: &SigningKey, sub: &Sub, body: &[u8]) -> anyhow::Result<http::Request<Vec<u8>>> {
    let (endpoint, public, auth) = parts(sub)?;
    let mut req = web_push_native::WebPushBuilder::new(endpoint.clone(), public, auth).with_valid_duration(TTL).build(body)?;
    let headers = req.headers_mut();
    headers.insert(http::header::AUTHORIZATION, vapid(key, &endpoint, crate::resume::now() as u64)?.parse()?);
    headers.insert("urgency", http::HeaderValue::from_static("high"));
    Ok(req)
}

/// Sends `req`, with curl (Windows 10 and later, macOS and Linux have it): the push service's
/// answer, as its HTTP status.
// ponytail: curl, not an HTTP client in kaptn (TLS and all) for one POST now and then; one in kaptn
// if curl ever isn't there.
fn post(req: &http::Request<Vec<u8>>) -> anyhow::Result<u16> {
    use std::io::Write;
    let mut c = std::process::Command::new("curl");
    // -g: the address is the phone's, taken as it is (no [] {} patterns).
    c.args(["-sS", "-g", "--max-time", "20", "--data-binary", "@-", "-o", if cfg!(windows) { "NUL" } else { "/dev/null" }, "-w", "%{http_code}"]);
    for (name, value) in req.headers() {
        c.arg("-H").arg(format!("{name}: {}", value.to_str()?));
    }
    c.arg(req.uri().to_string()).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // CREATE_NO_WINDOW
    let mut child = c.spawn().map_err(|e| anyhow::anyhow!("curl: {e}"))?;
    let wrote = child.stdin.take().expect("piped").write_all(req.body());
    let out = child.wait_with_output()?;
    // Not reached (no network, a name that doesn't resolve, the time up): curl says why.
    anyhow::ensure!(out.status.success(), "curl: {}", String::from_utf8_lossy(&out.stderr).trim());
    wrote?;
    String::from_utf8_lossy(&out.stdout).trim().parse().map_err(|_| anyhow::anyhow!("curl said no status"))
}

/// Where a tapped notification takes the phone.
pub enum Open {
    Pane(u32),
    Thread(u64),
    Now,
}

/// The same notification again this soon isn't sent (a pane going back and forth between asking
/// and working, an alert repeated in a loop).
const AGAIN_AFTER: Duration = Duration::from_secs(30);
static SENT: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());

/// Whether `what` wasn't sent in the last `AGAIN_AFTER` (and it's noted as sent now).
// ponytail: only the same one again is held back; many different ones (an agent sending alert
// after alert) all go. A cap per minute if that's ever seen.
fn fresh(what: &str) -> bool {
    let mut sent = SENT.lock().unwrap();
    sent.retain(|(_, at)| at.elapsed() < AGAIN_AFTER);
    let new = !sent.iter().any(|(w, _)| w == what);
    if new {
        sent.push((what.into(), Instant::now()));
    }
    new
}

/// A notification on every phone that asked for them, while remote access is on: `title`, `body`,
/// and where tapping it goes. Sent in the background; a phone whose subscription ended (it was
/// turned off there, or the browser dropped it) is taken off.
pub fn tell(st: &crate::engine::St, title: &str, body: &str, open: Open) {
    let open = match open {
        Open::Pane(id) => format!("pane={id}"),
        Open::Thread(id) => format!("thread={id}"),
        Open::Now => String::new(),
    };
    let body = serde_json::json!({"title": title, "body": body.chars().take(200).collect::<String>(), "open": open}).to_string();
    if !st.settings.lock().unwrap().remote || !fresh(&body) {
        return;
    }
    std::thread::spawn(move || {
        let subs = crate::remote::subscriptions();
        if subs.is_empty() {
            return;
        }
        let key = match key() {
            Ok(k) => k,
            Err(e) => return eprintln!("notifications: {e}"),
        };
        for (device, sub) in subs {
            match request(&key, &sub, body.as_bytes()).and_then(|r| post(&r)) {
                Ok(200..=299) => {}
                // Gone (unsubscribed, or expired): taken off, unless the phone has a new one by now.
                Ok(404 | 410) => crate::remote::drop_push(&device, &sub).unwrap_or_else(|e| eprintln!("notifications: {e}")),
                Ok(code) => eprintln!("notifications: the push service answered {code} for {device}"),
                Err(e) => eprintln!("notifications: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::elliptic_curve::sec1::ToEncodedPoint;

    #[test]
    fn a_notification_is_signed_and_encrypted_for_the_phone() {
        let key = SigningKey::from_slice(&[7u8; 32]).unwrap();
        // A phone's keys, as its browser would make them.
        let phone = p256::SecretKey::from_slice(&[9u8; 32]).unwrap();
        let sub = Sub { endpoint: "https://fcm.googleapis.com/fcm/send/abc".into(), keys: SubKeys { p256dh: B64::encode_string(phone.public_key().to_encoded_point(false).as_bytes()), auth: B64::encode_string(&[1u8; 16]) } };
        let req = request(&key, &sub, b"{\"title\":\"hi\"}").unwrap();
        assert_eq!(req.headers()["content-encoding"], "aes128gcm");
        let auth = req.headers()["authorization"].to_str().unwrap();
        let (token, public) = auth.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        // The token is for the push service's own address, and checks out with the key it names.
        let parts: Vec<&str> = token.split('.').collect();
        let claims: serde_json::Value = serde_json::from_slice(&B64::decode_vec(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        use p256::ecdsa::signature::Verifier;
        let verifying = p256::ecdsa::VerifyingKey::from_sec1_bytes(&B64::decode_vec(public).unwrap()).unwrap();
        let signature = Signature::from_slice(&B64::decode_vec(parts[2]).unwrap()).unwrap();
        assert!(verifying.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature).is_ok());
        // Only the phone reads it.
        let read = web_push_native::decrypt(req.body().clone(), &phone, &web_push_native::Auth::clone_from_slice(&[1u8; 16])).unwrap();
        assert_eq!(read, b"{\"title\":\"hi\"}");
        let plain = Sub { endpoint: "http://example.com/x".into(), ..sub };
        assert!(request(&key, &plain, b"x").is_err(), "only to an https push service");
    }
}
