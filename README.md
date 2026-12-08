# RelayZero

**RelayZero** is an end-to-end encrypted P2P and blind-relay file transfer suite (**Web App**, **Windows `.exe` Desktop App**, **Android `.apk` Mobile App**, and **Unlimited Self-Hostable Relay Server**) built with **all AlterSend Pro features unlocked free by default** — zero 1 GB relay caps, zero 1 GB web-link locks, zero 1 MB/s client speed throttling, **up to 1 Gbps+ multi-lane throughput**, and **full-speed background transfers**.

---

## AlterSend Pro Feature Audit (`denislupookov/altersend`)

After inspecting `https://github.com/denislupookov/altersend.git`, here are every paid **Pro** gate and limitation found in the source repository:

| Capability | AlterSend Free | AlterSend Pro (\$6.99/mo or \$69.99/yr) | Where Gated in AlterSend Source | RelayZero (Free) |
|---|---|---|---|---|
| **Direct P2P Transfer** | Unlimited | Unlimited | `packages/domain/src/account/core/plans.ts` | **Unlimited** (Direct WebRTC DataChannel + LAN direct) |
| **App-to-App Relay Size Cap** | **1 GB limit** (`NATIVE_RELAY_MAX_BYTES = 1024 ** 3`) | Unlimited | `packages/domain/src/constants/transfer.ts`, `relay/relayLimit.ts`, `relay/relayAllowance.ts`, `RelayLimitNote.tsx`, `announce.ts` | **Unlimited (`null` cap)** via built-in multi-lane blind relay |
| **Web Share Link Size Cap** | **1 GB limit** (`WEB_LINK_MAX_BYTES = 1024 ** 3`) | Unlimited | `packages/domain/src/constants/transfer.ts`, `apps/desktop/.../CopyLinkButton.tsx`, `apps/web/src/transfer/relay.ts` | **Unlimited (`null` cap)** — share web links of any size |
| **Relay Speed Throttle** | **Throttled to 1 MB/s** (`FREE_RELAY_BYTES_PER_SECOND = 1024 ** 2`) | Full speed + dedicated `proRelays` | `packages/core/src/worklet/transfer/drive.ts` (`RateLimiter`), `packages/core/src/worklet/relay/config.ts` | **Unthrottled up to 1 Gbps+** (1 MiB chunks, 16-fiber pipeline, 4 parallel lanes) |
| **Background Speed** | Tray / App lifecycle | Tray / App lifecycle | Desktop tray + Mobile app | **Unthrottled Background Mode** (Web Worker sleep, Electron `backgroundThrottling: false` + `powerSaveBlocker` + Tray, Android `ForegroundService` + `WifiLock` + `PARTIAL_WAKE_LOCK`) |
| **Browser Sending** | Receive-only (`apps/web`) | Receive-only (`apps/web`) | `apps/web/src/App.tsx` | **Full Send & Receive in any browser** |

---

## Project Structure

- **`packages/protocol` (`@relayzero/protocol`)**:
  - `crypto.ts`: 64-char hex join codes, SHA-256 discovery IDs, ephemeral ECDH P-256 + HKDF-SHA256 + join-code-bound AES-256-GCM session encryption, mutual HMAC-SHA256 `topicProof`, and automatic `@noble` fallback for plain-HTTP LAN URLs.
  - `chunker.ts`: 1 MiB fixed chunking + `ChunkBitmap` resume tracking.
  - `limits.ts`: Explicit `null` limits (`RELAY_MAX_BYTES = null`, `WEB_LINK_MAX_BYTES = null`, `RELAY_THROTTLE_BYTES_PER_SEC = null`), 4 parallel relay lanes, 16-chunk sliding window.
- **`apps/server` (`@relayzero/server`)**:
  - Multi-lane WebSocket signaling & blind binary relay (`RelayZeroServer`, `perMessageDeflate: false`, `TCP_NODELAY`) with `/health`, `/limits.json`, `/info.json` (LAN URLs), and static web serving.
- **`apps/web` (`@relayzero/web`)**:
  - React + Tailwind UI for Send, Receive, Paired Devices, and Settings.
  - Dedicated Web Worker timer helper prevents background-tab throttling; supports WebRTC DataChannels + 4-lane E2E blind relay + WakeLock + disk streaming.
- **`apps/desktop` (`@relayzero/desktop`)**:
  - Electron desktop app + Windows `.exe` (`RelayZero Setup 1.0.0.exe` and `RelayZero-Portable-1.0.0-x64.exe` in `apps/desktop/release/`).
  - Embeds `RelayZeroServer`, disables Chromium background throttling (`backgroundThrottling: false`, `--disable-renderer-backgrounding`), holds `powerSaveBlocker` during transfers, and minimizes to the Windows System Tray so background transfers stay full-speed.
- **`apps/android` (`RelayZeroAndroid`)**:
  - Native Kotlin Android app + `.apk` (`apps/android/app/build/outputs/apk/`).
  - Runs `TransferForegroundService` (`dataSync`, `PARTIAL_WAKE_LOCK`, `WifiLock`), embeds `LocalRelayServer` (`http://127.0.0.1:8787/` + LAN Wi-Fi HTTP/WebSocket relay), and streams multi-GB downloads straight to `Downloads/RelayZero` via `MediaStore`.

---

## Build & Run Commands

```sh
npm install
npm run build
npm run typecheck
npm test

# Start Web UI + Unlimited Blind Relay at http://localhost:8787
npm start

# Launch Electron Desktop app
npm run desktop

# Package Windows installers (.exe) into apps/desktop/release/
npm run dist:exe
```
