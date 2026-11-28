//! Quick connect: reach this computer from the phone through a relay on the user's **own**
//! Cloudflare account (docs/remote-access.md, "Quick connect"). The flow is ViewCode's,
//! step for step: sign in to Cloudflare from the app, the app deploys the relay Worker into
//! that account, shows a link/QR code, and the phone pairs with no account of its own.
//!
//! The relay is this repository's `relay/` Worker in its self-hosted mode, so frames stay
//! end-to-end encrypted and the remote stack (`crate::remote`) is reused as it is. The
//! per-deployment host secret lives in `secret_store` and as a Worker secret; it never
//! reaches the webview and is never logged. Nothing here runs a tool or touches the network
//! until the user starts setup.
mod node;
pub(crate) mod pairing;
mod process;
mod setup;
#[cfg(all(test, unix))]
mod setup_stream_tests;
mod state;
mod tools;
mod worker;
mod wrangler;

use crate::remote::self_relay;
use crate::Result;
use serde_json::{json, Value};
use setup::{DeployOptions, Fail, Operation, Prepared, Probe, Problem, SetupState};
use state::{Config, Device, Event, Mode};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tauri::{Emitter, Manager};

const SECRET_SERVICE: &str = "pandacode-quick-connect";
const SECRET_ACCOUNT: &str = "host-secret";
/// Emitted with the full status whenever anything in it changes.
const STATUS_EVENT: &str = "quick-connect://status";
/// Emitted when a phone finishes pairing: `{ deviceId, name, scope }`.
const PAIRED_EVENT: &str = "quick-connect://paired";
const NOT_SET_UP: &str = "Set up Quick connect first.";

struct Inner {
    config: Config,
    setup: SetupState,
    cancel: Arc<AtomicBool>,
    /// What `quick_connect_continue` and `quick_connect_choose_account` repeat.
    pending: Option<DeployOptions>,
    ledger: pairing::Ledger,
    /// Which Node the last run used: "system" or "downloaded".
    tools: Option<(&'static str, String)>,
}

pub(crate) struct QuickConnect {
    dir: PathBuf,
    inner: Mutex<Inner>,
}

impl QuickConnect {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn quick(app: &tauri::AppHandle) -> tauri::State<'_, QuickConnect> {
    app.state::<QuickConnect>()
}

fn host_secret() -> Option<String> {
    crate::secret_store::get(SECRET_SERVICE, SECRET_ACCOUNT)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Loads the settings. A computer that has Quick connect on points the remote stack at its
/// own relay; must run before `remote::setup`. No network, no process.
pub(crate) fn setup(app: &tauri::AppHandle, dir: &std::path::Path) {
    let config = state::load(dir);
    self_relay::set_relay(config.active_relay().map(|relay| relay.url.clone()));
    app.manage(QuickConnect {
        dir: dir.to_owned(),
        inner: Mutex::new(Inner { config, setup: SetupState::idle(), cancel: Arc::default(), pending: None, ledger: Default::default(), tools: None }),
    });
}

/// After `remote::setup`: a computer whose relay token is gone (it expired while the app
/// was closed) registers again with the host secret. Only when Quick connect is on.
///
/// Pairing codes live in this computer's memory, so a code shown before this launch can no
/// longer be confirmed here; its copy on the relay is ended too, so a phone that scans it is
/// told at once that the code is over instead of being left half paired.
pub(crate) fn resume(app: &tauri::AppHandle) {
    let Some(relay) = quick(app).lock().config.active_relay().cloned() else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(secret) = host_secret() else { return };
        if !self_relay::attached(&app) {
            let _ = self_relay::attach(&app, &relay.url, &secret).await;
            emit(&app);
        }
        if self_relay::attached(&app) && quick(&app).lock().ledger.waiting_until(chrono::Utc::now().timestamp()).is_none() {
            let _ = self_relay::call(&relay.url, &secret, reqwest::Method::DELETE, "/v1/self/pairings", None).await;
        }
    });
}

/// How long to wait before the `attempt`-th try (from 0) to register with the relay again:
/// 1 s, 2 s, 4 s… up to a minute, spread over 75–125 % (`random` in 0..1), as the socket does.
pub(crate) fn reattach_wait(attempt: u32, random: f64) -> Duration {
    let base = Duration::from_secs(1u64 << attempt.min(6)).min(Duration::from_secs(60));
    base.mul_f64(0.75 + 0.5 * random.clamp(0.0, 1.0))
}

/// Whether a failed registration is final: the relay refused the host secret itself (it was
/// replaced by another install, or the Worker was redeployed without it). Anything else (no
/// network, the relay down) is tried again.
pub(crate) fn reattach_final(error: &str) -> bool {
    error == self_relay::REFUSED
}

static REATTACHING: AtomicBool = AtomicBool::new(false);

/// The relay refused this computer's token (its registration was lost: the Worker's storage
/// was reset, say). With the host secret this computer can register again on its own, so it
/// does, with backoff, while Quick connect is on. A refused secret is final and says so:
/// "Redeploy with a new secret".
pub(crate) fn relay_signed_out(app: &tauri::AppHandle) {
    if REATTACHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut attempt = 0;
        loop {
            let (relay, running) = {
                let state = quick(&app);
                let inner = state.lock();
                (inner.config.active_relay().cloned(), inner.setup.is_running())
            };
            // Turned off, removed, set up again by hand, or already back: nothing to do.
            let (Some(relay), Some(secret)) = (relay.filter(|_| !running), host_secret()) else { break };
            if self_relay::attached(&app) {
                break;
            }
            match self_relay::attach(&app, &relay.url, &secret).await {
                Ok(()) => break,
                Err(error) if reattach_final(&error) => {
                    quick(&app).lock().setup = SetupState::Unreachable { problem: Problem::CredentialRejected, message: Problem::CredentialRejected.unreachable_message().into(), details: None };
                    break;
                }
                Err(_) => {}
            }
            tokio::time::sleep(reattach_wait(attempt, (uuid::Uuid::new_v4().as_u128() % 1000) as f64 / 1000.0)).await;
            attempt += 1;
        }
        REATTACHING.store(false, Ordering::SeqCst);
        emit(&app);
    });
}

/// Where a file on disk says Tailscale is installed. Looks; never runs anything.
fn tailscale_installed() -> bool {
    crate::providers::tool_path("tailscale").is_some() || ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale", "/usr/sbin/tailscale", "C:\\Program Files\\Tailscale\\tailscale.exe"].iter().any(|path| std::path::Path::new(path).is_file())
}

const NEEDS_LISTENER: &str = "Not available yet: this needs the app's local network listener, which is not built.";

fn status(app: &tauri::AppHandle) -> Value {
    let (attached, connected, shared, seen) = (self_relay::attached(app), self_relay::connected(app), self_relay::shared_signed_in(app), self_relay::presence(app));
    let state = quick(app);
    let inner = state.lock();
    let now = chrono::Utc::now().timestamp();
    let devices = device_views(&inner.config.devices, &seen, now_ms());
    json!({
        "stage": inner.config.stage(),
        "mode": inner.config.mode,
        "enabled": inner.config.enabled,
        "relay": inner.config.relay,
        "attached": attached,
        "connected": connected,
        "setup": inner.setup,
        "canContinue": inner.pending.is_some(),
        "tools": inner.tools.as_ref().map(|(source, version)| json!({"source": source, "nodeVersion": version})),
        "devices": devices,
        "pairing": inner.ledger.waiting_until(now).map(|expires| json!({"expiresAt": expires * 1000})),
        "modes": {
            "quickConnect": {"available": true},
            "sameWifi": {"available": false, "reason": NEEDS_LISTENER},
            "tailscale": {"available": false, "installed": tailscale_installed(), "reason": NEEDS_LISTENER},
        },
        // The older GitHub-based shared relay: hidden unless asked for, or already in use.
        "legacyConnect": {"visible": inner.config.legacy_connect_visible || shared, "signedIn": shared},
    })
}

/// The paired phones as the list shows them, as ViewCode's Authorized clients does: when
/// each was last connected and when its pairing ends. A phone whose 30 days are over is not
/// listed (it is no longer paired; `prune_lapsed` forgets it).
fn device_views(devices: &[Device], seen: &std::collections::HashMap<String, self_relay::Seen>, now: i64) -> Vec<Value> {
    devices
        .iter()
        .filter_map(|device| {
            let presence = seen.get(&device.id).cloned().unwrap_or_default();
            let expires_at = device.expires_at(presence.expires_at);
            (expires_at > now).then(|| json!({"deviceId": device.id, "name": device.name, "platform": device.platform, "fingerprint": device.fingerprint, "scope": device.scope, "pairedAt": device.paired_at, "online": presence.online, "lastSeen": presence.last_seen, "expiresAt": expires_at}))
        })
        .collect()
}

/// Forgets phones whose pairing has ended: their rows and what they were allowed to do
/// here. The relay has already stopped accepting them; this only tidies this computer.
fn prune_lapsed(app: &tauri::AppHandle) {
    let (seen, now) = (self_relay::presence(app), now_ms());
    let lapsed: Vec<String> = quick(app).lock().config.devices.iter().filter(|device| device.expires_at(seen.get(&device.id).and_then(|seen| seen.expires_at)) <= now).map(|device| device.id.clone()).collect();
    for id in lapsed {
        crate::remote::grants::forget(app, &id);
        if let Err(error) = record(app, Event::Revoked(id)) {
            eprintln!("{error}");
        }
    }
}

fn emit(app: &tauri::AppHandle) {
    let _ = app.emit(STATUS_EVENT, status(app));
}

/// Applies a state-machine event, saves it and keeps the remote stack's relay in step.
fn record(app: &tauri::AppHandle, event: Event) -> Result<()> {
    let state = quick(app);
    let (config, changed) = {
        let mut inner = state.lock();
        let changed = inner.config.apply(event);
        (inner.config.clone(), changed)
    };
    if changed {
        state::save(&state.dir, &config)?;
        emit(app);
    }
    Ok(())
}

struct AppHost {
    app: tauri::AppHandle,
    cancel: Arc<AtomicBool>,
}

impl setup::Host for AppHost {
    fn publish(&self, state: SetupState) {
        quick(&self.app).lock().setup = state;
        emit(&self.app);
    }

    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn prepare(&self, progress: &dyn Fn(&str)) -> std::result::Result<Prepared, Fail> {
        let finder = tools::Finder {
            node: crate::providers::tool_path("node"),
            npx: crate::providers::tool_path("npx"),
            downloads: quick(&self.app).dir.join("quick-connect").join("node"),
            dist: node::NODE_DIST.into(),
            version: node::PINNED_NODE,
            release: node::target().and_then(node::release_for),
        };
        let tools = tools::prepare(&finder, &self.cancel, progress)?;
        let (source, version) = (if matches!(tools.launcher, wrangler::Launcher::System { .. }) { "system" } else { "downloaded" }, tools.node_version);
        quick(&self.app).lock().tools = Some((source, format!("{}.{}.{}", version.0, version.1, version.2)));
        let staged = worker::stage(&std::env::temp_dir())?;
        let session = wrangler::Session { launcher: tools.launcher, node_version: tools.node_version, cwd: staged.dir.clone(), account_id: None, cancel: self.cancel.clone() };
        Ok(Prepared { session, staged })
    }

    fn read_secret(&self) -> Option<String> {
        host_secret()
    }

    fn write_secret(&self, secret: &str) -> Result<()> {
        crate::secret_store::set(SECRET_SERVICE, SECRET_ACCOUNT, secret)
    }

    fn remove_secret(&self) {
        crate::secret_store::remove(SECRET_SERVICE, SECRET_ACCOUNT);
    }

    fn relay(&self) -> Option<state::Relay> {
        quick(&self.app).lock().config.relay.clone()
    }

    fn record(&self, event: Event) -> Result<()> {
        record(&self.app, event)
    }

    fn probe(&self, url: &str, secret: &str) -> Probe {
        match crate::cloud::http::block(self_relay::probe(url, secret)) {
            Ok((status, self_hosted)) => setup::classify_probe(status, self_hosted),
            Err(refused) => Probe::Problem(if refused { Problem::NetworkRefused } else { Problem::Transient }),
        }
    }

    fn attach(&self, url: &str, secret: &str) -> Result<()> {
        crate::cloud::http::block(self_relay::attach(&self.app, url, secret))
    }

    fn detach(&self) {
        quick(&self.app).lock().ledger.cancel_all(chrono::Utc::now().timestamp());
        self_relay::detach(&self.app);
    }

    fn pause(&self, seconds: u64) -> bool {
        let until = std::time::Instant::now() + Duration::from_secs(seconds);
        while std::time::Instant::now() < until {
            if self.cancelled() {
                return false;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        !self.cancelled()
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

/// Claims the single slot and runs `operation` off the async runtime; its end state is
/// published as the setup state, so closing the window does not stop it.
fn launch(app: &tauri::AppHandle, operation: Operation) -> Result<Value> {
    if matches!(operation, Operation::Deploy(_) | Operation::Reuse) && self_relay::shared_signed_in(app) {
        return Err("Sign out of PandaCode Connect before using Quick connect.".into());
    }
    let cancel = {
        let state = quick(app);
        let mut inner = state.lock();
        if inner.setup.is_running() {
            return Err("Quick connect setup is already running.".into());
        }
        inner.cancel = Arc::default();
        inner.pending = None;
        inner.setup = SetupState::Running { step: setup::Step::CheckingTools, step_started_at: now_ms(), message: "Getting ready…".into(), sign_in: None, problem: None };
        inner.cancel.clone()
    };
    emit(app);
    let host = AppHost { app: app.clone(), cancel };
    tauri::async_runtime::spawn_blocking(move || {
        let pending = setup::run(&host, operation);
        let state = quick(&host.app);
        let mut inner = state.lock();
        inner.pending = pending;
        // Whatever happened, the slot is free again.
        if inner.setup.is_running() {
            inner.setup = SetupState::idle();
        }
        drop(inner);
        emit(&host.app);
    });
    Ok(status(app))
}

// ---- Hooks from the remote stack ----

pub(crate) fn is_host_code(code: &str) -> bool {
    pairing::looks_like_host_code(code)
}

/// Host side of a Quick connect pairing: checks and spends the code a phone derived from
/// the link shown here. Returns the scope that pairing grants, and whether `device` already
/// spent it (a repeat after a lost reply, which grants nothing new).
pub(crate) fn redeem_host_code(app: &tauri::AppHandle, code: &str, device: &str, now: i64) -> Result<(String, bool)> {
    quick(app).lock().ledger.redeem(code, device, now).map(|redeemed| (redeemed.scope, redeemed.again)).map_err(|_| "That pairing code is not valid or has expired.".to_string())
}

/// A phone redeemed its pairing: remember it and tell the window.
pub(crate) fn paired(app: &tauri::AppHandle, id: &str, name: &str, platform: &str, fingerprint: &str, scope: &str) {
    let device = Device { id: id.into(), name: name.into(), platform: platform.into(), fingerprint: fingerprint.into(), scope: scope.into(), paired_at: now_ms() };
    if let Err(error) = record(app, Event::Paired(device)) {
        eprintln!("{error}");
    }
    let _ = app.emit(PAIRED_EVENT, json!({"deviceId": id, "name": name, "scope": scope}));
}

// ---- IPC ----

/// Everything the Connect phone UI shows. Reads memory only.
#[tauri::command]
pub async fn quick_connect_status(app: tauri::AppHandle) -> Value {
    prune_lapsed(&app);
    status(&app)
}

/// "Connect with Cloudflare": tools, sign-in, deploy, secret, verify, connect. Also the
/// redeploys. `rotateSecret` makes a new host secret; paired phones stay paired, because
/// their credentials are not signed with it.
#[tauri::command]
pub async fn quick_connect_start_setup(app: tauri::AppHandle, rotate_secret: Option<bool>) -> Result<Value> {
    launch(&app, Operation::Deploy(DeployOptions { rotate_secret: rotate_secret.unwrap_or(false), account_id: None }))
}

/// Step 1 on its own: find Node.js 22+ or download the pinned release.
#[tauri::command]
pub async fn quick_connect_prepare_tools(app: tauri::AppHandle) -> Result<Value> {
    launch(&app, Operation::Tools)
}

/// Steps 1–2 on their own: the Cloudflare sign-in, through wrangler.
#[tauri::command]
pub async fn quick_connect_sign_in(app: tauri::AppHandle) -> Result<Value> {
    launch(&app, Operation::SignIn)
}

/// After `needs-subdomain`, once the account has a workers.dev address: deploy again.
#[tauri::command]
pub async fn quick_connect_continue(app: tauri::AppHandle) -> Result<Value> {
    let pending = quick(&app).lock().pending.clone().ok_or("There is nothing to continue.")?;
    launch(&app, Operation::Deploy(pending))
}

/// Answers `needs-account`: deploy on this account, which is then remembered.
#[tauri::command]
pub async fn quick_connect_choose_account(app: tauri::AppHandle, account_id: String) -> Result<Value> {
    if account_id.is_empty() || account_id.len() > 64 || !account_id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("That is not a Cloudflare account.".into());
    }
    let pending = quick(&app).lock().pending.clone().ok_or("There is nothing to continue.")?;
    launch(&app, Operation::Deploy(DeployOptions { account_id: Some(account_id), ..pending }))
}

/// Stops the running operation and the tool it started, or dismisses a finished one.
#[tauri::command]
pub async fn quick_connect_cancel(app: tauri::AppHandle) -> Value {
    {
        let state = quick(&app);
        let mut inner = state.lock();
        if inner.setup.is_running() {
            inner.cancel.store(true, Ordering::SeqCst);
        } else {
            inner.setup = SetupState::idle();
            inner.pending = None;
        }
    }
    emit(&app);
    status(&app)
}

/// Turns a deployed relay off (it stays on Cloudflare; this computer disconnects) or on again.
#[tauri::command]
pub async fn quick_connect_set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<Value> {
    if enabled {
        return launch(&app, Operation::Reuse);
    }
    if quick(&app).lock().setup.is_running() {
        return Err("Quick connect setup is already running.".into());
    }
    quick(&app).lock().ledger.cancel_all(chrono::Utc::now().timestamp());
    self_relay::detach(&app);
    record(&app, Event::Enabled(false))?;
    Ok(status(&app))
}

/// Deletes the relay from the Cloudflare account and forgets it here; `localOnly` forgets
/// it here without contacting Cloudflare.
#[tauri::command]
pub async fn quick_connect_remove(app: tauri::AppHandle, local_only: Option<bool>) -> Result<Value> {
    launch(&app, Operation::Remove { local_only: local_only.unwrap_or(false) })
}

/// A new one-time pairing: `{ link, expiresAt, scope }`. `link` is also the QR code's
/// content. Valid five minutes, single use. Never logged.
#[tauri::command]
pub async fn quick_connect_pairing_create(app: tauri::AppHandle, scope: Option<String>) -> Result<Value> {
    let scope = scope.unwrap_or_else(|| "full".into());
    if !matches!(scope.as_str(), "view" | "control" | "full") {
        return Err("A pairing can give view, control or full access.".into());
    }
    let relay = quick(&app).lock().config.active_relay().cloned().ok_or(NOT_SET_UP)?;
    if !self_relay::attached(&app) {
        return Err("This computer is not connected to its relay yet. Turn Quick connect on again.".into());
    }
    let secret = host_secret().ok_or(NOT_SET_UP)?;
    let (device_id, public_key, name) = self_relay::identity(&app)?;
    let offer = quick(&app).lock().ledger.issue(&scope, chrono::Utc::now().timestamp())?;
    self_relay::call(&relay.url, &secret, reqwest::Method::POST, "/v1/self/pairings", Some(json!({"codeHash": offer.relay_code_hash, "ttlSeconds": pairing::TTL_SECONDS}))).await?;
    emit(&app);
    let link = pairing::link(&pairing::Host { relay: &relay.url, device_id: &device_id, public_key: &public_key, name: &name }, &offer.token);
    Ok(json!({"link": link, "expiresAt": offer.expires_at * 1000, "scope": scope}))
}

/// Ends every pairing nobody has used yet, here and on the relay.
#[tauri::command]
pub async fn quick_connect_pairing_cancel(app: tauri::AppHandle) -> Result<Value> {
    let relay = quick(&app).lock().config.relay.clone();
    quick(&app).lock().ledger.cancel_all(chrono::Utc::now().timestamp());
    emit(&app);
    if let (Some(relay), Some(secret)) = (relay, host_secret()) {
        self_relay::call(&relay.url, &secret, reqwest::Method::DELETE, "/v1/self/pairings", None).await?;
    }
    Ok(status(&app))
}

/// The phones paired through Quick connect: online now, last connected, and when each
/// pairing ends (30 days after it was made).
#[tauri::command]
pub async fn quick_connect_devices(app: tauri::AppHandle) -> Vec<Value> {
    prune_lapsed(&app);
    let seen = self_relay::presence(&app);
    device_views(&quick(&app).lock().config.devices, &seen, now_ms())
}

/// Removes a paired phone: its relay registration (so its credential stops working at
/// once), what it was allowed to do here, and its row.
#[tauri::command]
pub async fn quick_connect_revoke_device(app: tauri::AppHandle, device_id: String) -> Result<Value> {
    if !quick(&app).lock().config.devices.iter().any(|device| device.id == device_id) {
        return Err("That phone is not paired with this computer.".into());
    }
    if !self_relay::attached(&app) {
        return Err("This computer is not connected to its relay yet. Turn Quick connect on again.".into());
    }
    match crate::remote::remote_revoke_device(app.clone(), device_id.clone()).await {
        Ok(_) => {}
        // Already gone from the relay: finish removing it here.
        Err(error) if error == "Relay: device not found" => {}
        Err(error) => return Err(error),
    }
    crate::remote::grants::forget(&app, &device_id);
    quick(&app).lock().ledger.forget_device(&device_id);
    record(&app, Event::Revoked(device_id))?;
    Ok(status(&app))
}

/// Chooses how the phone reaches this computer: `quickConnect`, `sameWifi` or `tailscale`.
/// Only stores the choice; it never starts Tailscale or anything else.
#[tauri::command]
pub async fn quick_connect_set_mode(app: tauri::AppHandle, mode: String) -> Result<Value> {
    let mode = Mode::parse(&mode)?;
    let state = quick(&app);
    let config = {
        let mut inner = state.lock();
        inner.config.mode = mode;
        inner.config.clone()
    };
    state::save(&state.dir, &config)?;
    emit(&app);
    Ok(status(&app))
}

/// Whether Settings offers the older GitHub-based PandaCode Connect again. Off by default.
#[tauri::command]
pub async fn quick_connect_set_legacy_connect_visible(app: tauri::AppHandle, visible: bool) -> Result<Value> {
    let state = quick(&app);
    let config = {
        let mut inner = state.lock();
        inner.config.legacy_connect_visible = visible;
        inner.config.clone()
    };
    state::save(&state.dir, &config)?;
    emit(&app);
    Ok(status(&app))
}

#[cfg(test)]
mod tests {
    use super::*;
    use state::PAIRING_LIFETIME_MS;

    #[test]
    fn registering_again_backs_off_to_a_minute_and_stops_only_on_a_refused_secret() {
        let s = Duration::from_secs;
        assert_eq!(reattach_wait(0, 0.5), s(1));
        assert_eq!(reattach_wait(1, 0.5), s(2));
        assert_eq!(reattach_wait(5, 0.5), s(32));
        assert_eq!(reattach_wait(6, 0.5), s(60));
        assert_eq!(reattach_wait(40, 0.5), s(60), "capped, and no overflow");
        assert_eq!((reattach_wait(3, 0.0), reattach_wait(3, 1.0)), (Duration::from_millis(6000), s(10)));
        assert!(reattach_final(self_relay::REFUSED));
        assert!(!reattach_final("Could not reach the relay. Check your connection."));
        assert!(!reattach_final("The relay did not answer in time."));
    }

    fn phone(id: &str, paired_at: i64) -> Device {
        Device { id: id.into(), name: "Phone".into(), platform: "ios".into(), fingerprint: "f".into(), scope: "full".into(), paired_at }
    }

    #[test]
    fn the_device_list_shows_last_seen_and_expiry_and_drops_lapsed_pairings() {
        let day = 24 * 60 * 60 * 1000;
        let devices = [phone("fresh", 0), phone("relay-says", 0), phone("lapsed", 0)];
        let seen = std::collections::HashMap::from([
            ("fresh".to_string(), self_relay::Seen { online: true, last_seen: Some(5), expires_at: None }),
            // The relay's end is later than this computer would have guessed: it wins.
            ("lapsed".to_string(), self_relay::Seen { online: false, last_seen: Some(9), expires_at: Some(29 * day) }),
            ("relay-says".to_string(), self_relay::Seen { online: false, last_seen: None, expires_at: Some(31 * day) }),
        ]);
        let listed = device_views(&devices, &seen, 30 * day - 1);
        assert_eq!(listed.iter().map(|row| row["deviceId"].as_str().unwrap()).collect::<Vec<_>>(), ["fresh", "relay-says"]);
        assert_eq!((listed[0]["online"].as_bool(), listed[0]["lastSeen"].as_i64(), listed[0]["expiresAt"].as_i64()), (Some(true), Some(5), Some(PAIRING_LIFETIME_MS)));
        assert_eq!((listed[1]["lastSeen"].is_null(), listed[1]["expiresAt"].as_i64()), (true, Some(31 * day)));
        // At day 30 exactly a pairing made at 0 is over; only the relay's later one is left.
        assert_eq!(device_views(&devices, &seen, 30 * day).len(), 1);
        // Before any presence frame, nothing is online and the end is counted from pairing.
        let quiet = device_views(&devices, &Default::default(), day);
        assert_eq!(quiet.len(), 3);
        assert!(quiet.iter().all(|row| row["online"] == false && row["expiresAt"] == PAIRING_LIFETIME_MS));
    }
}
