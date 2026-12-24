# Gordian

> Agent-native Chromium browser & control runtime with managed permissions, accessibility snapshots, and isolated task contexts.

Gordian is a clean-slate browser runtime designed specifically for AI agents rather than human desktop browsing sessions retrofitted with automation hooks.

## Why Gordian?

Traditional agent browsers (including desktop-coupled wrappers and legacy Playwright/Puppeteer scripts) frequently fail in production due to five structural issues:

1. **Desktop App & Private IPC Coupling** — Tying browser control to a monolithic GUI application or proprietary IPC (such as private Mojo bridges) prevents headless daemon deployment, remote orchestration, and clean process supervision.
2. **Permission Prompt Deadlocks** — Unmanaged browser permission prompts (geolocation, notifications, clipboard, mic/camera) freeze page flows or require brittle UI clicking.
3. **Token-Heavy DOM Dumps & Automation Detection** — Raw HTML/DOM serialization floods agent context windows with layout noise, while naive automation flags expose `navigator.webdriver` and inconsistent fingerprints.
4. **Session Cross-Contamination & Cookie Loss** — Sharing one mutable profile across concurrent tasks causes account mix-ups ("串号") or accidental cookie wipes during cleanup.
5. **Indiscriminate Human Handoff** — Treating routine dialogs like blockers wastes human attention, while lacking a clean suspend/resume protocol when genuine CAPTCHA or 2FA gates appear.

## Core Architecture

Gordian solves these at the runtime boundary:

- **Standalone Chromium Daemon + Standard CDP/WebSocket**: Launches and supervises upstream **latest Stable Chrome / Chrome for Testing** as an independent OS daemon communicating strictly over standard Chrome DevTools Protocol (CDP) WebSockets—no desktop shell lock-in, no private Mojo IPC, and **no legacy or custom-patched Chromium source fork**.
- **Automated Native Permission Matrix**: Boots Chromium with `--deny-permission-prompts` as a hard safety floor, then enforces origin-scoped policies deterministically via CDP `Browser.grantPermissions` and `Browser.setPermission`.
- **Accessibility Tree `@ref` Snapshots + CDP Anti-Detection**: Compresses CDP `Accessibility.getFullAXTree` into deterministic, high-signal `@e1` / `@e2` interactive snapshots with minimal token overhead, paired with coherent CDP-level stealth masking.
- **Base Profile Templates + Isolated Task Contexts**: Separates read-only/versioned auth templates from ephemeral per-task `BrowserContext` instances (`Target.createBrowserContext`), preventing cross-task session leakage and accidental profile corruption.
- **Targeted Async Takeover Protocol**: Suspends execution and emits a remote takeover ticket **only** for genuine human gates (`captcha`, `2fa`, `manual_login`), preserving the live isolated context until resumed or cancelled.

See [docs/architecture.md](./docs/architecture.md) for the full design specification.

## Project Layout

```text
Gordian/
├── docs/
│   └── architecture.md        # Detailed runtime architecture & protocol design
├── src/
│   ├── index.ts               # Public runtime & SDK exports
│   ├── cli.ts                 # `gordian` CLI entrypoint
│   ├── cdp/
│   │   └── client.ts          # Multiplexed CDP over WebSocket client (zero external deps)
│   ├── daemon/
│   │   ├── types.ts           # Chrome / Chrome for Testing launch plan & CDP types
│   │   └── daemon.ts          # Persistent Chrome daemon & connection pool
│   ├── runtime/
│   │   ├── gordian.ts        # GordianRuntime & TaskSession orchestrator
│   │   └── page.ts            # EGO-parity GordianPage (AX @ref, files, mouse/kbd, eval)
│   ├── permissions/
│   │   └── policy.ts          # --deny-permission-prompts baseline + CDP permission matrix
│   ├── snapshot/
│   │   └── ax-snapshot.ts     # Accessibility tree @ref compiler & iframe subtree resolver
│   ├── stealth/
│   │   └── cdp-stealth.ts     # CDP anti-detection profile (no Runtime.enable on main world)
│   ├── context/
│   │   ├── isolation.ts       # Base templates, per-task BrowserContext & isolated downloads
│   │   ├── profile-store.ts   # Persistent profiles, EGO/Chrome discovery & EPERM guidance
│   │   └── cookie-import.ts   # macOS Keychain Cookie decryptor & CDP injection
│   ├── extensions/
│   │   └── manager.ts         # Unpacked CDP extension loader (Extensions.loadUnpacked)
│   └── takeover/
│       └── protocol.ts        # CAPTCHA / 2FA detection & async suspend/resume state machine
└── tests/
    ├── cookie-import.test.ts  # macOS Safe Storage & Chrome 130+ cookie decryption tests
    ├── e2e-chrome.test.ts     # Real local Chrome E2E suite & latency benchmark
    ├── isolation.test.ts
    ├── permissions.test.ts
    ├── profile-store.test.ts
    ├── snapshot.test.ts
    └── takeover.test.ts
```

## Build and install on macOS

Use Node.js 22.12 or later, Python 3 and the Xcode Command Line Tools. No signing certificate is required for a local build.

```bash
npm ci
npm run install:mac
open /Applications/Gordian.app
```

`install:mac` replaces any existing installation after signature verification. To build in `release/` without installing, run `npm run package:mac`.

The build prefers Apple Development, then Developer ID Application, with Hardened Runtime enabled. Without either identity it signs the app and its components ad-hoc without Hardened Runtime. Keychain access may need approval again after rebuilding. For distribution to other Macs, use Developer ID signing and notarization separately.

To force a local build on a developer Mac, run `GORDIAN_SIGN_IDENTITY=- npm run package:mac`. To select a specific Apple identity, set the same variable to its full name or SHA-1 fingerprint. An invalid selection or a signing failure stops the build.

## Quick Start

```bash
npm install
npm run typecheck
npm test

# Start persistent daemon (default: headful in background without stealing focus; pass --headless for headless)
gordian daemon start --extension /path/to/unpacked-ext
gordian daemon start --headless
gordian daemon restart
gordian open https://example.com
gordian snapshot
gordian fill @e4 "user@example.com"
gordian upload @e8 /abs/path/to/file.pdf
gordian click @e10

# Multi-step Node scripting (EGO-parity `taskSpace()` runner)
gordian run -e '
const task = await taskSpace("inspect");
const page = await task.newPage("https://example.com");
console.log((await page.snapshot()).formatText());
'

# Human takeover for 2FA / CAPTCHA (live Web UI screencast OR explicit foreground headful Chrome)
gordian handoff --wait --port 43110
gordian handoff --headful
gordian daemon headless
gordian daemon headful
gordian daemon stop

# Import into a new desktop profile. Choose the Chrome profile where you are signed in.
gordian profile sources
gordian profile import --source "Default" --new "Chrome Work" --items history,cookies
gordian profile switch chrome-work
# In that profile, open gordian://settings/history or press Cmd+Y to search imported visits.

# Discover local Chrome / EGO Lite profiles and decrypt macOS cookies on import
gordian profile discover
gordian profile import --from ego --name work-ego --decrypt-cookies
```

## Status

**v0.3 implemented and verified end-to-end against local Google Chrome** (`npm test`: 7 suites / 20 tests passing), adding:
- **Default Headful Non-Focus-Stealing Runtime + Explicit `--headless`**: Launches headful Chrome in the background on macOS via `open -g -n` and creates/drives targets with `Target.createTarget({ background: true })` (never calling `Page.bringToFront` or stealing foreground focus during normal automation; `gordian daemon start --headless` opts into `--headless=new`, and `gordian daemon restart` cleanly restarts the daemon).
- **Live Visual Takeover Console (`TakeoverServer`)**: Embedded zero-dep HTTP + WebSocket server streaming live CDP `Page.startScreencast` frames to `/takeover/<ticketId>`, relaying live mouse/wheel/keyboard/OTP text back into the suspended isolated `BrowserContext`, plus `gordian handoff --wait` and `gordian daemon headful|headless` switching.
- **EGO-Parity CLI & Node Script Runner**: `gordian run -e` / `gordian run <script.mjs>` with injected `taskSpace()`, multi-task/multi-tab CLI (`--task`, `tab`, `task`), `select`, `upload`, `hover`, `press`, `scroll`, `wait`, `back`, `reload`, `text`, `dialog`, rich selectors (`loc=role:`, `loc=href:`, `ref=`, `>> nth=`, shadow DOM), and macOS editing key chords (`ControlOrMeta+a/c/v/x/z`).
- **macOS Safe Storage & Resilient Profile Seeding**: Keychain cookie decryption (`PBKDF2-SHA1` + `AES-128-CBC` + Chrome 130+ host-hash prefix support), per-cookie fallback injection via `Storage.setCookies` / `Network.setCookies`, and automatic profile cookie seeding into CLI/task isolated contexts.
- **`Citro Labs/ego lite` Discovery & Unpacked Extensions**: Profile & extension inventory scanning with `EPERM`/`EACCES` Full Disk Access guidance, CDP `Extensions.loadUnpacked` (`enableInIncognito: true`), `TaskSession.openExtensionPage(id, pagePath)`, and stale `DevToolsActivePort` cleanup.
