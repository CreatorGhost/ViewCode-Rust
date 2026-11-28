# Phone connections: reliability audit

What can break or get stuck in a phone's connection to a computer, traced through the code,
with what handles each case and how we know. Covers **Quick connect** (the computer's own
relay on its owner's Cloudflare account, [remote-access.md](remote-access.md#quick-connect))
and the transport under it, shared with PandaCode Connect: the end-to-end encrypted stack in
`src-tauri/src/remote*`, the relay Worker in `relay/src`, and the phone's client in
`mobile/src/connect`.

"How we know" names the test that shows it. Nothing here has run against real Cloudflare or a
real phone yet; [the last section](#what-only-a-real-phone-and-real-cloudflare-can-show) lists
what therefore stays unknown and how to check it by hand.

## The life of a connection

1. **Pairing code.** The computer makes a one-time token (`quick_connect/pairing.rs`
   `Ledger::issue`), gives the relay only `SHA-256(relayCode)` (`POST /v1/self/pairings`,
   `relay/src/self.ts` `parsePairingOffer`, `offerPairing`) and shows the link as a QR code.
2. **Relay registration.** The phone reads the link (`mobile/src/connect/quick-connect.ts`
   `parseLink`, `linkFromParams`), registers with that relay (`pairWithRelay` →
   `POST /v1/self/pair` → `handleSelf` → the Durable Object's `/internal/self/pair`,
   `redeemPairing`) and gets a relay token whose end is the pairing's end (30 days).
3. **Computer's confirmation.** The phone connects (`socket-core.ts`), waits for presence to
   list the computer under the key the link pinned, and sends `pair.redeem` with the host code,
   sealed to that key (`redeemOnHost`). The computer checks it (`remote/grants.rs` `redeem` →
   `quick_connect::redeem_host_code` → `Ledger::redeem`) and grants its scope.
4. **Use.** Requests, replies and events cross the relay sealed (`remote/crypto.rs`,
   `mobile/src/connect/crypto.ts`); the phone subscribes to tasks and follows events by `seq`
   (`mobile/src/store/replay.ts`, `remote/host.rs`).
5. **End.** The pairing lapses after 30 days, or the computer removes the phone, or the phone
   forgets the computer.

## Failures, one by one

| # | Failure | Where | Handled? | What the user is told; recovery | How we know |
|---|---|---|---|---|---|
| 1 | Code used after its 5 minutes | `self.ts` `pairingVerdict`; `pairing.rs` `Ledger::redeem` | Yes (before) | Phone: "This code has expired or was already used. Make a new code…" | `relay/test/self.test.ts`, `pairing.rs` tests, `e2e.test.ts` "codes" |
| 2 | Code used by a second device | same | Yes (before) | Same message on the second device; the first stays paired | same |
| 3 | The phone's reply was lost after the relay spent the code (network drop, app killed) | `redeemPairing`, `/internal/self/pair` | **Fixed.** Before: a retry got `401` and the phone needed a new code. Now the device that spent a code (same id and key) may redeem it again for 10 minutes past its expiry and gets the same registration back, its end unchanged (`REDEEM_AGAIN_MS`, `used_by`, relay schema 6) | Nothing to tell: the retry works | `self.test.ts` "pairing rules", "pairing: one use…"; `e2e.test.ts` "codes" |
| 4 | The computer's reply to `pair.redeem` was lost | `Ledger::redeem`, `grants.rs` `redeem` | **Fixed.** Before: `Used`. Now the device that spent it gets its *current* scope again (never wider, nothing if removed or blocked since); no second grant, no second "paired" notice | Nothing to tell | `pairing.rs` `the_phone_that_spent_a_code_may_repeat_it…`, `grants.rs` `a_repeated_pairing_code_answers_the_current_scope…`, `quick_connect_stream_tests.rs` `a_phone_pairs_over_the_wire…`, `e2e.test.ts` |
| 5 | Phone app closed between relay registration and the computer's yes | `client.ts` `pairQuick`, presence handler | **New** (the phone side did not exist). The record is saved as `pairing` with only the derived host code; the next connect that sees the computer online finishes it (`finishPairing`) | Settings and sign-in show "Waiting for the computer to confirm" | Code reading; `redeemOnHost` retry in `quick-connect.test.ts`. The restart itself needs a real phone |
| 6 | Computer app restarted while a code was showing | `pairing.rs` (ledger in memory), `quick_connect::resume` | **Fixed.** The ledger forgets codes on restart, but the relay kept its copy, so a phone could register with the relay and then be refused by the computer (half paired). At launch the relay's waiting copies are now cancelled | Phone: the code-ended message; make a new code | Code reading (needs the app); the relay's `DELETE /v1/self/pairings` is covered by `self.test.ts` |
| 7 | Phone loses network or switches Wi-Fi ↔ cellular (socket goes half-open) | `socket-core.ts` | **Fixed.** Before: a ping every 30 s and a dead socket noticed only when nothing arrived for 75 s, checked at the next ping (up to ~105 s). Now a ping every 25 s that anything must answer within 10 s (≤ 35 s), like the desktop | "Reconnecting…" banner, then it catches up by itself | `mobile/tests/socket-core.test.ts`, `e2e.test.ts` "half-open" |
| 8 | Computer loses network | `remote/socket.rs` `drive` | Yes (before): ping 25 s, answer within 10 s, checked every 2 s, a write that can't go out in 10 s | Phone: "The computer is offline"; calls fail with "That computer is offline." | **New test**: `quick_connect_stream_tests.rs` (paused clock, in-memory relay): found in 35–37 s; a stuck peer dropped at the 10 s write deadline |
| 9 | Computer sleeps and wakes | `socket.rs` `slept` | Yes (before): wall clock vs monotonic, reconnect at once | Brief "offline" on the phone | `socket.rs` `sleep_and_a_dead_socket_are_found_in_seconds` |
| 10 | Phone sleeps / app backgrounded | `socket-core.ts` `appState` | Yes (before, now tested): closed after 30 s in the background; foreground reconnects at once; after a short background a 4 s probe | "Reconnecting…" for a moment | `socket-core.test.ts` "foreground…" |
| 11 | Computer app restarts (new event journal) | `host.rs` epoch; `replay.ts` `Cursors` | Yes (before): the phone resubscribes on presence, sees a new epoch, is told `gap` and copies messages instead of replaying | Nothing; the thread reloads | `e2e.test.ts` "desktop restarts" |
| 12 | Worker redeployed (all sockets closed) | `account.ts`; both sockets | Yes: close 1012 after a stable socket reconnects at once; state is in the object's SQLite | Brief "Reconnecting…" | `e2e.test.ts` "evicted… redeployed"; `quick_connect_stream_tests.rs` close codes |
| 13 | Durable Object evicted from memory | `account.ts` (hibernation) | Yes: sockets survive with their attachments; rate buckets reseed from them; the signing key is in storage | Nothing | `e2e.test.ts` "evicted" (a fresh object over the same storage and sockets) |
| 14 | Host secret rotated ("Redeploy with a new secret") | `self.ts` (tokens signed with the object's own key) | Yes (before): phones stay paired and connected; the old secret is refused | Nothing on the phone | `e2e.test.ts` "rotated"; `self.test.ts` |
| 15 | The relay refuses the **computer's** token (its row lost: storage reset, Worker recreated) | `remote.rs` `sign_out_local` → `quick_connect::relay_signed_out` | **Fixed.** Before: Quick connect stayed off until the user turned it on again. Now the computer registers again with the host secret by itself, backing off 1 s → 60 s with jitter; a refused secret is final and shows "The relay does not accept this computer's secret. Redeploy with a new secret to fix it." | Desktop: that message in Connect phone; phones reconnect once the computer is back | `quick_connect` `registering_again_backs_off…` (schedule and finality). The loop needs the running app |
| 16 | Pairing reaches its 30-day end while the phone is connected | `account.ts` `expire`, `alarm`, `webSocketMessage` | **Fixed.** Before: the end was enforced only when some request or frame woke the object; pings are answered by the runtime without waking it, so an idle phone stayed connected and listed as online past its end, and frames were still forwarded to it. Now the object sets an alarm for the next end, and a frame to a lapsed device ends it at once | Phone: "Pairing ended after 30 days. Make a new code on the computer and scan it to pair again." No retries | `e2e.test.ts` "30-day end", `self.test.ts` `nextExpiryMs` |
| 17 | Phone removed on the computer | `quick_connect_revoke_device`; relay `revoke` (4001) | Yes (relay, before); **new** on the phone: 4001 stops retrying and is told apart from an ended pairing (token end vs now, and the close reason). The computer also forgets the code that phone spent, so it cannot come back on it | Phone: "This phone was removed on the computer…" | `e2e.test.ts` "second phone"; `quick-connect.test.ts` `refusal`; `pairing.rs` `forget_device` |
| 18 | Two phones | relay rows, host grants | Yes: independent rows and grants; removing one leaves the other. **New:** a phone shows only its computer from presence, not the other phones paired with it | — | `e2e.test.ts` "second phone" |
| 19 | The same phone paired twice | `deviceIdFor`, `upsertComputer`; relay `register` (keeps `gen`, fresh 30 days); `grant_at_least` | Yes: the same computer keeps its record and the phone's device id there, so pairing again renews instead of adding a second row; a narrower code never takes access away | — | `quick-connect.test.ts`; `e2e.test.ts` (pairs again after the end); `grants.rs` |
| 20 | Clock skew | `rpc.ts` `Replay`, `host.rs` replay window (±60 s); token `exp` (relay clock); ledger expiry (desktop clock) | Partly. App messages outside ±60 s are dropped, and a dropped reply fails its call at once with "That computer's reply was stale or repeated… check their clocks." That only clears by fixing the clock. A phone clock far ahead can also think a valid token has expired. A desktop more than 5 minutes off the Worker can see a code expire early or late | The stale message above | `rpc.test.ts`, `socket.rs` `every_sealed_message_is_stamped…` |
| 21 | Duplicate, reordered or replayed frames | nonce + `ts` both ways; reply ids; event `seq` and `Cursors`; host `Answers` cache | Yes (before): replays dropped, replies matched by id, events at or before the newest `seq` dropped | — | `e2e.test.ts` (exact event lists after every drop, nothing twice); `replay.test.ts`; `rpc.test.ts` |
| 22 | Half-open socket that never errors | see 7, 8; relay `isStale`/`reap` (75 s) | Clients: yes (≤ 35 s both, tested). The relay may list a vanished phone as online for up to 75 s and forward into the void; the phone replays what it missed on reconnect | — | `e2e.test.ts` "half-open" (the event sent into the dead socket arrives after reconnect) |
| 23 | Back-pressure, large messages (long transcripts, images) | relay frame cap 256 KiB; host pages ≤ 180 KiB and packed; image chunks ≤ 120 KiB; desktop outbox 512 frames ("Too much is waiting…"); phone requests ≤ 110 KiB; relay rate 20/s burst 100 → `undeliverable: rate` | Yes (before). The write deadline that ends a stuck socket is **now tested** | "Too many requests to that computer. Try again in a moment." | `quick_connect_stream_tests.rs`; existing paging and attachment tests |
| 24 | Reconnect storms | `socket.rs` `backoff`/`jitter`; `backoff.ts` | **Fixed on the phone.** The phone had capped backoff but no jitter, so phones that lost the relay together came back together. Now 75–125 % like the desktop. 4000 waits a minute; reset only after 30 s up. Re-registration (15) and `pair.redeem` retries (8 s steps, 60 s deadline) are capped too | — | `socket-core.test.ts` "back off…with jitter" |
| 25 | Stale "running" after a missed `run.finished` | `reduce.ts` `fromSubscribe`, `fromList`, `staleLists`; replay pages carry `run.finished` | Yes (before): the replay brings it back, a gap copies messages, and lists refresh every 15 s while a run shows; a list that shows the run ended settles the live view | — | `mobile/tests/reduce.test.ts`, `replay.test.ts` |
| 26 | Push notifications on a self-hosted relay | `relay/src/push.ts` (no APNs/FCM keys there) | None, by design. **New:** the phone no longer registers its push token with a computer's own relay; Settings says "Your relay doesn't send them yet" | Updates arrive when the app is opened | `ui/push.ts` (code reading) |
| 27 | A turn started from the phone for an agent that is off or blocked on the computer | `remote/start.rs` `require_installed`, `admit_turn`; `host.rs` `Call::Send`; `lib.rs` admission | Yes: `task.start` already passed the launch gate naming the computer. **Fixed:** a `task.send` that starts a turn now does too, so the phone shows "Claude is not enabled. Turn it on in Settings → Providers before using it. (on Ada's Mac)", not a sentence that reads like the phone's own settings | That refusal on the message; the outbox holds it for a manual retry | `providers/launch_gate_tests.rs` (`admit_turn`, with stand-in binaries never executed) |
| 28 | The computer reappears under another key (reinstalled, lost its key file) | `client.ts` `applyDevices` | **New:** the phone talks only to the key the link pinned; another key under that id is ignored and the phone says "This computer's identity changed since you paired. Make a new code on it and scan it again." | That message | Code reading; pinning in `e2e.test.ts` (`Phone.call` refuses another key) |
| 29 | Token refresh on a self-hosted relay | `client.ts` `refreshIfDue` | **Fixed:** the refresh can't extend a pairing, so the phone no longer asks at every connect in the pairing's last week | — | Code reading |
| 30 | Unbounded queues and timers | phone: one ping timer, one retry, call deadlines on an injectable clock (`Pending`); relay pairings pruned and capped at 8; desktop ledger pruned hourly and capped at 8; one re-registration loop at a time | Yes | — | `socket-core.test.ts` "timers are bounded"; `e2e.test.ts` "frames stay bounded" |

## What changed, in short

- **Relay** (`relay/src/self.ts`, `account.ts`): idempotent pairing redemption for the
  same device (schema 6); an alarm that ends pairings on time; frames to a lapsed device end
  it.
- **Desktop** (`src-tauri/src/quick_connect/`, `remote/`): idempotent `pair.redeem` that never
  widens access; stale relay codes cancelled at launch; re-registering after its own relay
  signs it out; `task.send` passes the launch gate naming the computer; the socket loop is
  `socket::drive` over a `Link` trait on tokio's clock, tested against an in-memory relay.
- **Phone** (`mobile/src/connect/`, `mobile/src/app/quick-connect.tsx`): the Quick connect
  pairing path; several paired computers; connection words; heartbeat with a 10 s deadline;
  jittered backoff; socket logic with an injectable clock.

## Tests that prove it, with no network

- `relay/test/e2e.test.ts` runs the Worker's real code in process (`relay/test/harness/edge.ts`
  stands in for the Durable Object's SQLite, alarm and hibernatable sockets) with the phone's
  real client modules at both ends and a test clock. It covers pairing and messages; either
  side dropping, with replay and nothing lost or twice; a half-open socket; eviction and
  redeploy; a rotated secret; used, expired and repeated codes; a second phone and revoke; a
  desktop restart; and the 30-day end.
- `src-tauri/src/remote/quick_connect_stream_tests.rs` runs the desktop's socket loop against
  an in-memory fake relay on tokio's paused clock: frames, heartbeat, write deadline, close
  codes, and pairing over the wire with a repeat.
- Unit tests: `mobile/tests/socket-core.test.ts`, `mobile/tests/quick-connect.test.ts`,
  `relay/test/self.test.ts`, `pairing.rs`, `grants.rs`, `quick_connect` (re-registration).

## Still open

- **No network-change signal on the phone.** The app has no NetInfo module, so a Wi-Fi ↔
  cellular switch is found by the heartbeat (≤ 35 s) or by foregrounding, not at once.
  Adding `@react-native-community/netinfo` (or Expo's equivalent) and calling
  `reconnectNow()` on a change would close this; it needs a native rebuild.
- **No in-app QR scanner.** The system Camera opens the link (iOS and most Android cameras
  open custom-scheme QR codes). An in-app scanner needs `expo-camera`, a new native module.
- **Clock skew over 60 s** between phone and computer breaks every call until a clock is
  fixed (20). The message says so.
- A queued message (sent while a run is busy) that later meets a disabled agent fails on the
  computer at delivery; the phone sees the run end but not that sentence.
- The relay may list a vanished phone as online for up to 75 s (22).

## What only a real phone and real Cloudflare can show

These depend on behaviour no test here reproduces: Cloudflare's WebSocket and hibernation
runtime, its alarm timing, iOS and Android networking and suspension, and the system camera's
handling of `pandacode://` links. Steps for the owner, on a Mac and a phone, with a development
build of the mobile app (`cd mobile && npx expo run:ios` or `run:android`):

1. **Set up and pair.** On the Mac: Connect phone → Anywhere → Quick connect → Connect with
   Cloudflare; finish the checklist. Open the phone's Camera on the QR code; tap the banner.
   The app shows "Pair with a computer" with the Mac's name; tap Pair. Expect the inbox, and
   the Mac's Paired phones to list the phone. Check Settings → Computers shows "In use ·
   Connected".
2. **Messages.** Open a task on the phone, send a prompt; watch it stream; stop it from the phone.
3. **Phone network.** With a run streaming, turn on Airplane mode for 20 s, then off. Expect
   "Reconnecting…" then the stream to continue with nothing missing or doubled. Repeat by
   walking out of Wi-Fi onto cellular. Note how long the banner stays (it should clear within
   about 35 s of the network being back, sooner on foregrounding).
4. **Mac network and sleep.** Turn the Mac's Wi-Fi off for a minute: the phone shows "The
   computer is offline", then catches up. Close the lid for 5 minutes, open it: same.
5. **App lifecycle.** Background the phone app for 10 s and for 2 minutes; force-quit it
   mid-run and reopen. Quit PandaCode on the Mac mid-run and reopen it.
6. **Interrupted pairing.** Make a new code, scan it, and force-quit the phone app as soon as
   it says "Waiting for the computer to confirm". Reopen it: it should finish pairing by
   itself. Then make a code, quit PandaCode on the Mac, reopen it and scan the old code: the
   phone should say the code expired or was used.
7. **Codes.** Scan a code twice with the same phone (fine), with a second phone (refused),
   and after 5 minutes (refused).
8. **Second phone.** Pair a second phone; both see the same run; revoke one in Settings →
   Remote access → Paired phones: it says "This phone was removed…" and stops; the other
   carries on.
9. **Redeploy and rotate.** On the Mac: ⋯ → Redeploy relay, then ⋯ → Redeploy with a new
   secret. The phone should show "Reconnecting…" briefly each time and stay paired.
10. **Launch gate.** In Settings → Providers on the Mac, turn off the agent a task uses; send
    a prompt from the phone. Expect "… is not enabled. Turn it on in Settings → Providers
    before using it. (on <Mac>)".
11. **The 30-day end** cannot be waited out by hand. To check the alarm path, deploy a test
    copy of the Worker with `SELF_DEVICE_TTL_SECONDS` set to 300 in `relay/src/limits.ts`,
    pair, leave the phone open and idle: after 5 minutes it should say "Pairing ended…" and
    disappear from the Mac's list.
12. **Push.** On a Quick connect computer, Settings → Notifications should read "Your relay
    doesn't send them yet", and no notification arrives when a run finishes with the app closed.
