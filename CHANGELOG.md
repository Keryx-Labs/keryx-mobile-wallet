# Changelog — Keryx Mobile Wallet

All notable changes to the mobile app. Format loosely follows Keep a Changelog.

## [1.3.0] — 2026-12-28 — First Contact (DAA 189,350,000)

### Added
- **Nine-tier lineup** with Cerno-27B (decisions) and Qwen4-35B-A3B, a 64k-token context and answers
  of up to 4,096 tokens. Conversations go on with the new version of their model.
- **Dollar prices** paid at the network's KRX rate, shown before sending; the app asks before paying more.
- **Long decisions** sent in parts, and compressed answers.
- **Mining:** holder brackets up to 240 days, strikes and suspensions per tier.

### Changed
- **Network fee** of 0.003 KRX, or more for a transaction with many coins. The send screen shows the
  exact fee before signing.
- Keryx facts and the embedded whitepaper are up to date.

### Fixed
- Plain numbers no longer trigger the content filter.
- Questions about Keryx carry more facts.

## [1.2.0] — 2026-12-08 (H18 models, decisions)

### Added
- **H18 lineup:** the eight tiers of the network, from Gemma-4-26B-A4B to DeepSeek-V4.1-Flash, with
  the fixed price of each model (0.5 to 4 KRX). The app follows the lineup of the current block.
- **Decisions** with Kev-4B and GLiDE-9B: yes / no, one option among several, or a score, with an
  optional context. The answer shows the probability of each option.
- **Search the web and ask again** when a model says it lacks current information.
- **Miner agreement** under each answer ("3 / 4 miners agree").

### Changed
- **Web search on by default** for most questions; small talk, writing tasks, calculations and pasted
  code are not searched.
- The default model is the largest one with miners online.
- Keryx facts and the embedded whitepaper (v1.7) are up to date.

### Fixed
- Requests that must not be sent are refused before anything is paid.
- Decisions restored from the chain after a reinstall open as decisions.

## [1.1.0] — 2026-11-09 (private AI chat, mining tab)

### Added
- **Private AI chat.** Requests are sealed to the miners of the chosen model and their answers are
  sealed back to you; only this wallet can read them. Fixed price per model, live miner counts.
- **Chat features from the website:** conversation threads with follow-ups, Continue for cut answers,
  optional web search with sources, Keryx facts for questions about the network, reply in your language.
- **Answers rendered as Markdown** (lists, tables, code, links).
- **Recovery of private requests** from the chain after a reinstall; unlock them to read the answers.
- **Mining tab**, shown when one of your addresses mined in the last 24 h: holder-reward bracket from the
  node with the full ladder, last-24 h income and burn, model-tier mix, inference service standing, and
  Consolidate.

### Changed
- **No password once unlocked:** sending, AI requests and consolidation sign with the unlocked session.
- **Consolidate is always on the wallet screen;** the "I own a miner" setting is gone.
- **Balances and sends go through a node** when one is reachable; history stays on the gateway.
- Design aligned with the website and the desktop wallet.

### Fixed
- Coins on addresses without gateway history are now counted in the balance.
- Holder-reward bracket uses the current (H15) table and the node's figures.
- The open AI conversation is kept when switching tabs.
- Wallet engine no longer fails with "memory access out of bounds" when the app boots twice.
- Storage plugin could hang on some devices.

## [1.0.9] — 2026-08-31 (network sync)

Sync with the current Keryx network. Balance / history / send / receive / price / settings / persistence
were unaffected (endpoints + tx format unchanged) and are untouched.

### Fixed
- **AI inference requests were being rejected — updated for the H8 "reward routing" hard fork.** Since
  H8 (mainnet DAA 79,210,000; network is now ~88.2M) an AiRequest's escrow output[1] MUST be the
  canonical keyless reward vault (`OP_RETURN "aivault"`), and the reward is minted by the coinbase to
  the miner that answers. The wallet still built the old CSV-pay-to-pubkey escrow, which consensus now
  rejects. `ai/tx.ts` now emits the vault escrow. The reward is therefore paid to the answering miner
  (no longer reclaimable) — the AI-tab notice and escrow handling were updated to match. The legacy
  reclaim path is kept for any pre-H8 escrow a user might still hold.
- **AI model lineup was stale (H4 → H6).** EXAONE-4.0-1.2B and Mistral-7B-v0.3 are no longer served;
  Qwen3.5-9B and Gemma-4-12B were added (GLM-4-9B, Qwen3.6-27B, Kimi-Linear-48B unchanged). Minimums
  re-synced from params.rs `INFERENCE_REWARD_MINIMUMS_V2_H6`.

### Added
- **Dynamic model list.** The model picker now fetches the live lineup from the gateway's
  `/api/v1/capabilities` feed (which now publishes model + model_id), so it tracks network model
  changes without an app update. The bundled H6 list is the offline fallback and the per-model
  minimum-reward source (capabilities doesn't include minimums). The max_tokens surcharge is unchanged.

### Tests
- Updated the model registry (H6), AiRequest escrow (routed vault) and reclaim (legacy CSV) tests; added
  a `fetchLiveModels` test (parse capabilities, safe default for unknown models, fallback on error).
  **117 tests pass, tsc + Vite build clean.**

## [1.0.8] — 2026-08-09

### Fixed
- **Hotfix for a boot hang introduced in 1.0.7.** The new durable-storage init (`initDurable`) awaited
  the native `@capacitor/preferences` plugin at the very start of boot with no timeout; if that native
  call didn't respond on a device, the app hung on the loading screen and never started. Every
  Preferences call is now time-boxed and boot proceeds regardless (falling back to localStorage), so a
  slow/unavailable plugin can no longer block startup. Durable persistence + migration still apply once
  the plugin responds. (1.0.7 was withdrawn as latest.)

## [1.0.7] — 2026-08-09

### Fixed
- **"Recent requests" (and escrows / address book) no longer disappear after an app update.** That
  state lived only in WebView `localStorage`, which Capacitor can evict or orphan across updates
  (the seed was already mirrored to secure storage for exactly this reason). Moved AI history, escrow
  records, the address book and consolidation progress to a **durable store** backed by
  `@capacitor/preferences` (native, survives updates / WebView resets), with a one-time migration from
  `localStorage` and an in-memory cache for synchronous reads. Corrupt/missing caches fail safe; no
  secrets are stored.
- **Multi-batch Consolidate is now durable and resumable — it no longer stops when the app is
  suspended/closed.** The batch loop's progress is persisted to a durable, chain-state-driven session.
  After app suspension / process death / reboot the wallet detects the interrupted run (a "Resume"
  action appears) and continues from the REAL UTXO state: it waits for the in-flight batch to confirm
  and then sweeps the rest. Because consolidation is a self-send it is idempotent — the design never
  re-broadcasts blindly, can't double-spend consumed inputs, and can't be tricked into "finished" by a
  transient empty/failed gateway read (the earlier partial-read fix is preserved) or into an endless
  loop by newly-mined rewards (batch cap). Handles broadcast-with-lost-response, already-confirmed,
  still-pending, rejected, and changing UTXO sets.

### Added
- **On-chain recovery after reinstall/restore.** `recoverFromChain()` reconstructs AI request history
  and unspent escrow records from the wallet's OWN subnetwork-0300 transactions (identified by the
  change-back-to-self output[0] + empty-address CSV escrow at output[1] + parsable payload), detects
  already-reclaimed escrows (their outpoint appears as an input of a later tx), dedupes, and reconciles
  the local caches. Runs automatically (read-only, idempotent) after unlock/import, so a fresh restore
  recovers reclaimable rewards and the request list even though local storage was wiped. Local storage
  is now a cache; the source of truth is reconstructable from chain.

### Tests
- `durable` (migration + WebView-reset survival), `recovery` (empty store → rescan → escrow + history
  recovered → maturity → reclaim; reclaimed escrows not resurrected), `consolidateResume` (resume after
  a simulated kill: no re-broadcast of the pending batch, no double-spend, correct completion, no
  leftover session). **115 tests pass, tsc clean; Send / Consolidate / AI / escrow reclaim and the
  v1.0.5–1.0.6 fixes all intact.**

## [1.0.6] — 2026-08-03

### Fixed
- **AiRequest rejected: "missing escrow output[1] (required for UTXO escrow design)".** Keryx moved AI
  requests from the old fee-based model to a **UTXO-escrow** design: consensus (keryx-node
  `utxo_validation.rs::check_ai_request_tx_payload_rules`) now requires **outputs[1]** to be a
  **CSV-pay-to-pubkey escrow** worth ≥ `inference_reward`, with the on-chain fee only covering
  `priority_fee`. Our builder still burned `reward + priority_fee` as the fee and emitted no escrow.
  Rebuilt `src/mobile/ai/tx.ts`: output[0] = change, output[1] = escrow (CSV-p2pk to the requester's
  own pubkey, value = reward, locked ~36,000 blocks / ~1h like the rest of the network), fee = priority
  fee (or the mass minimum). The v1.0.5 token-scaled minimum reward is unchanged; Send/Consolidate are
  untouched.

### Added
- **Escrow reclaim — escrowed rewards are never left stuck.** The reward locked in each AiRequest
  escrow returns to the wallet after its CSV window. The wallet tracks escrow outpoints locally
  (they aren't indexed under a normal address), **auto-sweeps** any matured escrows on the next AI
  request, and offers a **"Reclaim" action** (with a held/claimable summary) in the AI tab. Reclaim
  builds a CSV-satisfying spend and signs the escrow input with `createInputSignature` (the escrow is
  the user's own key). New `signEscrowReclaim`, `MobileWallet.escrowSummary()`/`reclaimEscrows()`, and
  `src/mobile/ai/escrow.ts`.

### Tests
- `tests/aiEscrow.test.ts` (escrow output vs a replica of the node's `is_csv_pay_to_pubkey`/escrow/fee
  rules), `tests/aiEscrowReclaim.test.ts` (full lifecycle: request → escrow → reclaim spend,
  real WASM signing, sequence/signature validated), and `tests/escrowStore.test.ts`. **108 tests pass,
  tsc clean; Send/Consolidate and the v1.0.5 reward-min fix unaffected.**

## [1.0.5] — 2026-07-26

### Fixed
- **AI requests no longer rejected with "inference_reward below minimum".** The consensus minimum
  reward scales with `max_tokens` (the node adds a surcharge of 0.05 KRX per 64-token step on top of
  the model base — keryx-node `inference/src/ai_payload.rs`), but the app validated only against the
  flat model base. With the default 256 tokens this made even the default reward too low for some
  models (e.g. GLM-4-9B needs 1.7 KRX, not 1.5). The AI screen now computes the effective minimum as
  `base + ceil(max_tokens / 64) × 0.05 KRX`, uses it for the shown minimum, validation, and the
  auto-filled reward (bumped up when the model or length changes). New `effectiveMinRewardSompi()`
  helper + tests (incl. the exact 256-token/GLM case).

## [1.0.4] — 2026-07-20

### Added
- **Mining insight for miner mode.** A new wallet-screen card (shown only when "I own a miner" is on)
  summarizes recent mining: KRX mined in the last 24h, number of reward coins, and how many are still
  maturing. It also shows the **holder-reward keep rate** — whether you're keeping the full reward or
  burning part of it because your balance is low relative to what you mine — computed with keryx-node's
  exact ratio-reward brackets (`RATIO_REWARD_BPS_V2`, active since the H4 / coin_age activation), and
  tells you how much more KRX to hold to reach the next bracket. Tap to expand the breakdown.
  Production is estimated from recent coinbase UTXOs and the tier (GPU) factor is excluded, so the
  rate is labelled an estimate. New `src/mobile/mining.ts` + tests locking the bracket math.

## [1.0.3] — 2026-07-15

### Changed
- **AI model lineup updated to the current H4 network models.** The on-chain lineup switched at the
  H4 hard fork (activation DAA 54,766,000, now passed), so the registry was re-synced from keryx-node
  `params.rs` (`INFERENCE_REWARD_MINIMUMS_V2_H4`): **EXAONE-4.0-1.2B** (0.5), **Mistral-7B-v0.3** (1.0),
  **GLM-4-9B-0414** (1.5, default), **Qwen3.6-27B** (2.5) and **Kimi-Linear-48B** (4.0 KRX min). The
  previous (H2) models were stale and could be rejected by consensus. model_ids and minimum rewards
  are mirrored verbatim; a test locks them in.

### Fixed
- **Immature mining rewards are no longer used when sending or paying for AI inference.** Matching the
  desktop wallet, a freshly-mined coinbase reward that hasn't reached maturity (1000 DAA) is skipped in
  coin selection for Send and AI requests, so a miner's transaction is no longer rejected by the node
  with a "coinbase maturity" error. (Consolidate already did this.)

## [1.0.2] — 2026-07-15

### Added
- **In-app update check.** The sideloaded Android build now checks the public GitHub Releases API on
  launch and shows a dismissible "Update available" banner (per-version dismissal) when a newer
  release is published, plus a "Check for updates" action and the installed version in Settings.
  It reads only the public releases list and never downloads or installs anything — "Update" opens the
  release page in the system browser, where the user installs the new APK manually. URLs are built
  locally from the tag rather than trusted from the API body. Native-only; no-op on web.

## [1.0.1] — 2026-07-15

### Fixed
- **Consolidate now reliably compounds the *whole* eligible UTXO set.** The multi-batch auto-loop
  could stop after the first 80-input batch when a gateway read hiccupped right after a broadcast: a
  partial/failed UTXO fetch was mistaken for "all inputs consumed", ending the loop early (so only ~80
  coins got compounded). The batch-confirmation wait now trusts only a COMPLETE read of the UTXO set
  before advancing, and never treats a failed fetch as an empty wallet — so a large miner wallet is
  swept batch after batch until a single coin remains, as intended. Added a regression test that
  injects a transient read failure mid-run (87 tests pass).

## [0.1.0] — 2026-07-13 (first working Android build)

Mobile (Android/iOS) build of the Keryx Wallet, on **Capacitor + React**, reusing the desktop
wallet‑core (WASM SDK) unchanged.

### Added
- **Capacitor shell** (`capacitor.config.ts`) wrapping the existing Vite/React frontend for
  WKWebView (iOS) and Android WebView; `app.keryx.wallet` id shared with desktop.
- **Mobile platform layer** (`src/mobile/`):
  - `platform.ts` — native/web + capability detection.
  - `nodeValidation.ts` — strict transport rule: remote nodes require `wss://`; `ws://` loopback is
    off by default on mobile (dev opt‑in).
  - `secureStore.ts` — Keychain (iOS) / Keystore‑backed EncryptedSharedPreferences (Android)
    abstraction with an in‑memory web fallback.
  - `seedVault.ts` — mirrors the *encrypted* seed blob into secure storage to survive WKWebView
    localStorage eviction, and restores it on launch.
  - `biometric.ts` — Face ID / Touch ID / fingerprint unlock; password held only behind the OS
    biometric gate, never in app storage.
  - `autoLock.ts` — inactivity timeout (reuses `autoLockMinutes`) + lock‑on‑background.
  - `sendConfirmation.ts` — frozen "confirm == sign" model with address/network/amount validation.
  - `index.ts` — `initMobile()` single wiring entry point; keeps the shared wallet‑core free of any
    Capacitor imports.
- **OS‑level transport enforcement**: Android `network_security_config.xml` (cleartext banned, dev
  loopback carve‑out) and iOS ATS snippet (`NSAllowsArbitraryLoads=false`).
- **Tests** (vitest): node‑endpoint validation, send‑confirmation flow, secure‑storage + seed‑vault,
  **real WASM crypto** (encrypt/decrypt round‑trip, wrong‑password rejection, 24‑word create/import,
  `keryx:` address prefix), and a static **no‑secrets‑in‑logs** guard.
- **Docs**: `MOBILE_ARCHITECTURE.md`, `MOBILE_SECURITY.md`, `MOBILE_BUILD.md`, this changelog.

### Security
- No secret (seed, mnemonic, password, private key, raw signing data) is logged or persisted in
  plaintext. Cryptography is the audited wallet‑core, not a re‑implementation.
- Mobile requires a `wss://` node endpoint for remote connections.

### Not yet done / known gaps
- Native platforms are not generated in this scaffold (`npx cap add android|ios` on the target OS).
- Touch/responsive polish of the reused desktop screens is pending.
- App‑switcher redaction native flags (`FLAG_SECURE` / iOS cover view) are documented manual steps.
- No signed release builds; iOS build requires macOS + Xcode.

### Added (increment 2 — node/price/trade/donate + AI-ready nav)
- **Automatic node selection with failover** (`src/mobile/nodes.ts`): official `wss://` candidates
  from `VITE_KERYX_NODES`/`OFFICIAL_NODES`, picks the first reachable+synced+`--utxoindex` node.
  Manual endpoint entry moved out of the main flow into Advanced/Developer.
- **Automatic KRX price** (`src/mobile/price.ts`): NonKYC public ticker (`KRX_USDT`), no source
  picker, advisory display only; `krxToUsd()` helper.
- **Trade KRX** (`src/mobile/externalLinks.ts`): opens NonKYC (app scheme if available, else the
  referral link) in the system browser; block-explorer tx/address links from keryx-labs.com.
- **Donate**: address surfaced only under About → Support development.
- **AI-ready navigation** (`src/mobile/features.ts`): feature flags + section registry with a
  reserved, disabled `AI` tab (pay-per-inference client design documented, not implemented).
- Deps: `@capacitor/browser`, `@capacitor/app-launcher`. Tests: nodes failover, external links,
  price parsing, nav flags (total 42 passing).

### Open items
- **Official public `wss://` node URL(s)** needed to fill `OFFICIAL_NODES` / `VITE_KERYX_NODES` —
  required before a real phone can read balances or broadcast.
- React shell wiring of `initMobile()` + mobile bottom-nav is the next step (see MOBILE_BUILD.md).

### Changed (increment 3 — REST Gateway as the default network layer)
- **Node endpoint removed from the normal user flow.** The wallet now defaults to the **Keryx REST
  Gateway** (`https://keryx-labs.com/api/v1`) for reads + broadcast. No node setup for users.
- **`ChainProvider` abstraction** (`src/mobile/chain/`): `RestGatewayProvider` (default) +
  `DirectNodeProvider` (reserved stub for a future Advanced wRPC/`wss://` mode). The wss node
  auto-select/validation is retained for that Advanced path only.
- **REST reads** (`restGateway.ts`): info, balance, utxos, address/history, transaction — shapes
  verified live; amounts parsed to `bigint`.
- **Broadcast** (`broadcast.ts`): snake_case body reverse-engineered against the live gateway and
  verified (node accepted the schema, rejecting only a throwaway orphan). u64 serialized as bare
  integer literals (lossless above 2^53).
- **Local signer** (`signer.ts`): reuses the SDK's `createTransaction`/`calculateTransactionFee`/
  `signTransaction` offline; emits the broadcast body. No crypto re-implemented; keys never leave
  the device. Covered by a real-WASM test.
- Tests: broadcast mapping + bigint-safety, REST parsers (recorded real responses), offline
  sign→body e2e (real WASM). **Total 51 passing across 12 suites.**

### Resolved
- The earlier open item "official public `wss://` node URL(s) needed" is **no longer a blocker** for
  the MVP — the REST Gateway is the default. wss:// node URLs are only needed if/when the optional
  DirectNode mode is enabled.

### Added (increment 4 — working React shell + REST wallet-core)
- **REST-backed wallet-core** (`src/mobile/wallet/`): `mobileWallet.ts` (create/import, unlock with
  wrong-password rejection, balance, history, local-sign send, wipe), `derivation.ts` (HD receive/
  change keys+addresses, matching desktop), `wasm.ts` (WASM bootstrap + `keryx:` prefix check).
- **React mobile shell** (`src/mobile/ui/`): `WalletProvider` (state/actions), `MobileApp` (phase
  machine + bottom nav from `features.ts`), and screens Onboarding / Unlock / Home / Send / Receive /
  Activity / Settings. Entry `src/main.mobile.tsx`.
- Send flow: form → confirm (freeze) → password → **local sign** (`signSpend`) → REST `broadcast`.
- Home shows balance + auto USD (NonKYC) + Trade; Receive shows QR; Activity links to the explorer;
  Settings has biometric enable, About→Donate, and wallet removal.
- Tests: `mobileWallet` (create→unlock→send over a fake chain, real WASM) + `format` helpers.
  **Total 60 passing across 14 suites.** Whole app graph bundles cleanly (esbuild import/export check).

### Still to do
- Run `npm install && npm run build` on your machine (full `tsc` type-check) and `npx cap add android`
  for the APK; apply `FLAG_SECURE` / `allowBackup=false` / ATS as documented.
- HD scan currently uses a fixed window (20 receive + 20 change); extend to a proper gap-limit scan.
- On-device pass: biometric plugin binding, WKWebView eviction soak (iOS), real send against mainnet.

### Added (increment 5 — AI inference tab)
- **On-chain AI inference client** (`src/mobile/ai/`, `ui/screens/Ai*.tsx`): pick a model, pay in
  KRX, and get a verifiable answer. The app builds & **signs an `AiRequest`** (subnetwork `0300`)
  locally, broadcasts via the gateway, discovers the miner's answer through `GET /api/v1/infer`
  (matched by tx id), fetches the result body from the Keryx IPFS gateway (`/ipfs/<cid>`), and fires
  a **local notification** when it's ready.
- **AI request history** (`ai/history.ts`, localStorage `keryx.ai.history.v1`): past interactions are
  listed and tappable to reload the answer; a one-time cost warning that can be dismissed.
- **Demo/screenshot flag** (`VITE_DEMO`) that bootstraps a throwaway state for store/marketing shots.

### Added (increment 6 — UX polish + iOS parity config)
- **UX**: de-duplicated the unlock/biometric prompt, widened the AI layout, moved the Network endpoint
  into **Advanced/Developer**, reworded the biometric toggle to "Biometric unlock enabled", and
  stopped re-locking the wallet when opening external links (Trade / X / website / explorer). Only
  launch-unlock, revealing the recovery phrase, signing/sending, consolidating and submitting an AI
  request now require authorization.
- **Wallet data caching** (`walletCache.ts`, `keryx.cache.overview.v1`): last balance/history render
  instantly on launch, then a background sync (stale-while-revalidate).
- **iOS parity config** (`scripts/ios-configure.sh`, `resources/ios/`): Face ID
  (`NSFaceIDUsageDescription`), app-switcher privacy blur (`AppDelegate.swift` — iOS has no
  `FLAG_SECURE`), camera usage string, the iOS app icon set, and a manual `workflow_dispatch`-only
  macOS build workflow + `docs/IOS_BUILD.md`.

### Added (increment 7 — Consolidate, Send QR scanner, address book, official icon)
- **Consolidate (compound UTXOs)** for miners, reproducing the official desktop behavior researched
  from `keryx-desktop-wallet`: a **self-send** that sweeps the largest UTXOs into a single output,
  spending only the network fee. `signer.ts` adds `consolidateInfo()`/`signConsolidate()` with
  largest-first selection, `MAX_TX_INPUTS = 80`, mass-based min fee, and a **1000-DAA coinbase
  maturity** filter so immature mining outputs are skipped. Gated behind an opt-in **"I own a miner"**
  setting (`minerMode.ts`, `keryx.minerMode.v1`).
- **Send QR scanner** (`qr.ts`, `ui/screens/QrScanner.tsx`): scan a recipient with the camera; parses
  and validates Keryx targets and rejects wrong-network addresses. Never auto-sends.
- **Address book** (`addressBook.ts`, `keryx.addrbook.v1`): local-only saved contacts with labels +
  recent recipients, save-after-send, add/edit/delete, dedupe. No phone-contacts access.
- **Official Keryx app icon** (Android adaptive foreground/background/monochrome + legacy, all
  densities; notification icon `ic_stat_keryx`; iOS `AppIcon.appiconset`) generated from branding.

### Changed (increment 8 — QR native-lib removal, Consolidate multi-batch + UI)
- **Removed the MLKit barcode scanner** in favor of a **pure-JS `jsQR`** decode over the WebView
  camera (`@capacitor/camera` for permission). This drops the native `.so` libraries that triggered
  Android's **16 KB page-size compatibility warning** and ~20 MB of bloat — the APK is back to ~14 MB
  with no native barcode libs.
- **Consolidate is now multi-batch**: one tap consolidates the **entire eligible set**, not just the
  first 80. `MobileWallet.consolidate(password, onProgress)` authorizes once, then loops batch by
  batch — broadcasting, then `waitForBatchConfirmed()` polls the gateway UTXO set until the batch's
  inputs are consumed — until ≤1 mature coin remains, matching the desktop `waitForInputsConsumed`
  loop. Returns `{ txids, batches, remaining, totalInputs, totalFeeSompi }`.
- **Consolidate UI**: a subtle wallet-screen row (`ConsolidateRow.tsx`) — label + merge icon + live
  UTXO **count pill** — with an inline prepare → biometric → broadcast flow and a background count
  refresh; the modal (`Consolidate.tsx`) shows a loading skeleton and live `Batch N · M left`
  progress. The "I own a miner" toggle moved to **Advanced**; recipient add/edit/delete lives in the
  Recipients picker.
- App icon refined to a **full-bleed circular badge** rendered from the official `logo.png`.

### Tests
- Added suites for QR parsing, address book, AI history, wallet cache, Consolidate sizing, and the
  **multi-batch Consolidate loop** (a stateful fake chain that consumes each batch's inputs and adds
  the change output; asserts multiple batches, strictly decreasing progress, and ≤1 UTXO left).
  **86 tests pass; `tsc --noEmit` clean.**

### Shipped
- Built and installed on-device (Pixel 9). Android CI (`.github/workflows/android.yml`) green on push.
