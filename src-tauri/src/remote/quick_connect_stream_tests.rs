//! The desktop's relay socket loop (`socket::drive`, the code every Quick connect and Connect
//! socket runs) against an in-memory fake relay that speaks the relay's frames: presence,
//! `{from, to, body}` forwarding, the `ping`/`pong` auto-response and its close codes. In the
//! style of the provider `*_stream_tests.rs`, but nothing is spawned: the "network" is a tokio
//! duplex pipe and time is tokio's paused clock, so a 35-second heartbeat runs in no time and
//! nothing sleeps. The end-to-end test with the real Worker is `relay/test/e2e.test.ts`.
use super::*;
use crate::quick_connect::pairing::{host_code, Ledger, Refusal};
use crate::remote::crypto;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::DuplexStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame, Role};
use tokio_tungstenite::WebSocketStream;

/// The app's side of a socket, recorded.
#[derive(Default)]
struct FakeLink {
    frames: Mutex<Vec<String>>,
    outbox: Mutex<Option<mpsc::Sender<String>>>,
    renewed: AtomicUsize,
}

impl Link for FakeLink {
    fn opened(&self, outbox: mpsc::Sender<String>) -> Option<bool> {
        *self.outbox.lock().unwrap() = Some(outbox);
        Some(true)
    }
    fn frame(&self, text: &str) {
        self.frames.lock().unwrap().push(text.to_owned());
    }
    fn renew(&self) {
        self.renewed.fetch_add(1, Ordering::SeqCst);
    }
    fn refresh(&self) {}
}

impl FakeLink {
    async fn send(&self, text: String) {
        let outbox = self.outbox.lock().unwrap().clone().expect("open");
        outbox.send(text).await.unwrap();
    }
}

/// What the test does with the fake relay.
struct Relay {
    /// Frames the relay sends the desktop.
    to_desktop: mpsc::Sender<Message>,
    /// Frames the desktop sent (pings answered by the relay itself are not listed).
    from_desktop: mpsc::UnboundedReceiver<String>,
    /// Half-open: frames from the desktop vanish and nothing answers, but nothing closes either.
    silent: Arc<AtomicBool>,
}

async fn socket_pair(buffer: usize) -> (WebSocketStream<DuplexStream>, WebSocketStream<DuplexStream>) {
    let (client, server) = tokio::io::duplex(buffer);
    (WebSocketStream::from_raw_socket(client, Role::Client, None).await, WebSocketStream::from_raw_socket(server, Role::Server, None).await)
}

/// Starts the fake relay on `server`. `reads` false: it never reads (a stuck peer).
fn relay(mut server: WebSocketStream<DuplexStream>, reads: bool) -> Relay {
    let (to_desktop, mut inject) = mpsc::channel::<Message>(64);
    let (got, from_desktop) = mpsc::unbounded_channel();
    let silent = Arc::new(AtomicBool::new(false));
    let quiet = silent.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                message = inject.recv() => match message {
                    Some(message) => if server.send(message).await.is_err() { break },
                    None => break,
                },
                incoming = server.next(), if reads => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if quiet.load(Ordering::SeqCst) {
                            continue;
                        }
                        if text.as_str() == "ping" {
                            if server.send(Message::text("pong")).await.is_err() { break }
                        } else if got.send(text.to_string()).is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                },
            }
        }
    });
    Relay { to_desktop, from_desktop, silent }
}

fn start(link: &Arc<FakeLink>, client: WebSocketStream<DuplexStream>) -> tokio::task::JoinHandle<Outcome> {
    let link = link.clone();
    tokio::spawn(async move { drive(link.as_ref(), client, true).await })
}

/// Lets the in-memory pipe and both tasks run without moving the clock.
async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn frames_flow_both_ways_and_answered_pings_keep_the_socket() {
    let (client, server) = socket_pair(64 * 1024).await;
    let mut relay = relay(server, true);
    let link = Arc::new(FakeLink::default());
    let running = start(&link, client);
    relay.to_desktop.send(Message::text(r#"{"kind":"presence","devices":[]}"#)).await.unwrap();
    settle().await;
    assert_eq!(link.frames.lock().unwrap().as_slice(), [r#"{"kind":"presence","devices":[]}"#]);
    link.send(r#"{"to":"phone","body":"x"}"#.into()).await;
    assert_eq!(relay.from_desktop.recv().await.as_deref(), Some(r#"{"to":"phone","body":"x"}"#));
    // Ten minutes of answered pings: still up, and the subscriptions were renewed.
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert!(!running.is_finished());
    assert_eq!(link.renewed.load(Ordering::SeqCst), 1);
    // The app drops the outbox (stop, sign-out): the socket closes on its own.
    link.outbox.lock().unwrap().take();
    assert!(matches!(running.await.unwrap(), Outcome::Closed { code: None, .. }));
}

#[tokio::test(start_paused = true)]
async fn a_half_open_socket_is_found_within_a_ping_and_its_deadline() {
    let (client, server) = socket_pair(64 * 1024).await;
    let relay = relay(server, true);
    let link = Arc::new(FakeLink::default());
    relay.silent.store(true, Ordering::SeqCst);
    let began = tokio::time::Instant::now();
    let outcome = start(&link, client).await.unwrap();
    let took = began.elapsed();
    assert!(matches!(outcome, Outcome::Closed { code: None, .. }), "{outcome:?}");
    assert!(took > PING + PONG && took <= PING + PONG + CHECK, "noticed after {took:?}");
    // And then it reconnects at once: the socket had been up for under 30 s, so no wait yet.
    assert_eq!(backoff(Duration::ZERO, &outcome).map(|(wait, _)| wait), Some(Duration::ZERO));
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_stops_reading_is_dropped_at_the_write_deadline() {
    // A tiny pipe the relay never drains: a large frame cannot be written.
    let (client, server) = socket_pair(1024).await;
    let _relay = relay(server, false);
    let link = Arc::new(FakeLink::default());
    let running = start(&link, client);
    settle().await;
    let began = tokio::time::Instant::now();
    link.send("x".repeat(64 * 1024)).await;
    let outcome = running.await.unwrap();
    assert!(matches!(outcome, Outcome::Closed { code: None, .. }));
    assert!(began.elapsed() <= WRITE + CHECK, "{:?}", began.elapsed());
}

#[tokio::test(start_paused = true)]
async fn the_relay_ending_a_pairing_or_replacing_the_socket_is_heard_and_obeyed() {
    for (code, reason) in [(4001u16, "expired"), (4001, "revoked"), (4000, "replaced by a newer connection"), (1012, "service restart")] {
        let (client, server) = socket_pair(64 * 1024).await;
        let relay = relay(server, true);
        let link = Arc::new(FakeLink::default());
        let running = start(&link, client);
        tokio::time::sleep(Duration::from_secs(45)).await;
        relay.to_desktop.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }))).await.unwrap();
        let outcome = running.await.unwrap();
        assert!(matches!(outcome, Outcome::Closed { code: Some(c), .. } if c == code), "{outcome:?}");
        let next = backoff(Duration::from_secs(4), &outcome);
        match code {
            // Revoked or lapsed: no retry at all (the app signs this socket out).
            4001 => assert_eq!(next, None),
            // Replaced: at least a minute, so two copies never fight over the device.
            4000 => assert!(next.unwrap().0 >= MAX_BACKOFF),
            // A redeploy after a stable socket: back at once.
            _ => assert_eq!(next.unwrap().0, Duration::ZERO),
        }
    }
}

/// A sealed app message between two devices, as `socket::stamp` and `seal` make it.
fn sealed(key: &crypto::Key, from: &str, to: &str, message: Value) -> String {
    let body = crypto::seal(key, from, to, stamp(&message, chrono::Utc::now().timestamp_millis()).to_string().as_bytes()).unwrap();
    json!({"from": from, "to": to, "body": body}).to_string()
}

#[tokio::test(start_paused = true)]
async fn a_phone_pairs_over_the_wire_and_may_repeat_its_code_after_a_lost_reply() {
    let (client, server) = socket_pair(64 * 1024).await;
    let mut relay = relay(server, true);
    let link = Arc::new(FakeLink::default());
    let _running = start(&link, client);
    let (desktop, phone, intruder) = (crypto::generate(), crypto::generate(), crypto::generate());
    let (desktop_id, phone_id, intruder_id) = ("3f2b8c1e-9a4d-4e0b-8c55-0a1b2c3d4e5f", "7a1c9d2e-5b6f-4a3b-9c8d-1e2f3a4b5c6d", "9b2d0e3f-6c7a-4b4c-8d9e-2f3a4b5c6d7e");
    let mut ledger = Ledger::default();
    let offer = ledger.issue("full", 1_000).unwrap();

    // The host's part, as host.rs and grants.rs do it: open with the sender's key, redeem, answer.
    let answer = |ledger: &mut Ledger, text: &str, keys: &[(&str, &x25519_dalek::StaticSecret)]| -> String {
        let frame: Value = serde_json::from_str(text).unwrap();
        let from = frame["from"].as_str().unwrap();
        let (_, secret) = keys.iter().find(|(id, _)| *id == from).unwrap();
        let key = crypto::pair_key(&desktop, desktop_id, &crypto::public_key(secret), from).unwrap();
        let request: Value = serde_json::from_slice(&crypto::open(&key, from, desktop_id, frame["body"].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(request["method"], "pair.redeem");
        let reply = match ledger.redeem(request["params"]["code"].as_str().unwrap(), from, 1_010) {
            Ok(redeemed) => json!({"type": "res", "id": request["id"], "ok": true, "result": {"scope": redeemed.scope}}),
            Err(_) => json!({"type": "res", "id": request["id"], "ok": false, "error": "That pairing code is not valid or has expired."}),
        };
        let body = crypto::seal(&key, desktop_id, from, stamp(&reply, 0).to_string().as_bytes()).unwrap();
        json!({"to": from, "body": body}).to_string()
    };
    let ask = |secret: &x25519_dalek::StaticSecret, id: &str, code: &str| {
        let key = crypto::pair_key(secret, id, &crypto::public_key(&desktop), desktop_id).unwrap();
        Message::text(sealed(&key, id, desktop_id, json!({"type": "req", "id": uuid::Uuid::new_v4().to_string(), "method": "pair.redeem", "params": {"code": code}})))
    };
    let open_reply = |secret: &x25519_dalek::StaticSecret, id: &str, text: &str| -> Value {
        let frame: Value = serde_json::from_str(text).unwrap();
        assert_eq!(frame["to"], id);
        let key = crypto::pair_key(secret, id, &crypto::public_key(&desktop), desktop_id).unwrap();
        serde_json::from_slice(&crypto::open(&key, desktop_id, id, frame["body"].as_str().unwrap()).unwrap()).unwrap()
    };
    let keys = [(phone_id, &phone), (intruder_id, &intruder)];
    let code = host_code(&offer.token);
    // The phone's request reaches the desktop's socket, and its answer goes back through the relay.
    for attempt in 0..2 {
        relay.to_desktop.send(ask(&phone, phone_id, &code)).await.unwrap();
        settle().await;
        let text = link.frames.lock().unwrap().pop().expect("the request arrived");
        link.send(answer(&mut ledger, &text, &keys)).await;
        let reply = open_reply(&phone, phone_id, &relay.from_desktop.recv().await.unwrap());
        assert_eq!((reply["ok"].as_bool(), reply["result"]["scope"].as_str()), (Some(true), Some("full")), "attempt {attempt}: a repeat gets the same answer");
    }
    // Another device with the same code is refused.
    relay.to_desktop.send(ask(&intruder, intruder_id, &code)).await.unwrap();
    settle().await;
    let text = link.frames.lock().unwrap().pop().unwrap();
    link.send(answer(&mut ledger, &text, &keys)).await;
    assert_eq!(open_reply(&intruder, intruder_id, &relay.from_desktop.recv().await.unwrap())["ok"], false);
    assert_eq!(ledger.redeem(&code, intruder_id, 1_011), Err(Refusal::Used));
}
