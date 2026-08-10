# orbit — personal robotics platform

Multi-device personal robotics on the **one-Brain model**
([docs/inprogress/terminology.md](docs/inprogress/terminology.md) — the domain
vocabulary): one central **Brain** (`brain/`, the Node/TS server + console)
with a distributed body of **BotComponents**; **Bots** are the applications a
user talks to, each a binding of components. Hardware folders are named
`bot-<kind>-<model>` (desk companions `bot-desk-d1/`, sensory rovers
`bot-rover-r1/`); model is name-only, no logic is model-aware. The orbit root
is the repo root; all paths in these docs are relative to it.

## Layout

| Folder | What | State |
|---|---|---|
| `docs/` | PLAN.md (architecture + decision log), TODO.md (progress) — **read these first**; `inprogress/terminology.md` (the v2 domain model), `decision-traces/` (why a thing was built, as it happened), `modules/` (frozen as-built docs, e.g. [runtime-bot-binding](docs/modules/runtime-bot-binding.md)) | living |
| `bot-desk-d1/` | Desk companion hardware, model d1: an Android phone (face UI, camera/mic, TTS) + an ESP32 servo body. **All intelligence lives in the Brain** ([docs/decision-traces/server-brain-impl.md](docs/decision-traces/server-brain-impl.md)); phone and ESP32 are both Brain WS clients and never talk to each other | **active** |
| `bot-rover-r1/` | Sensory rover hardware, model r1 (no wheels yet): XIAO ESP32-S3 Sense camera+mic board streaming to the Brain over a binary WS; OTA-capable (poll model). [bot-rover-r1/README.md](bot-rover-r1/README.md). (The old ROS2 `node-rover/` is retired — git history only) | **active** |
| `brain/` | The **Brain** — central intelligence + control plane (renamed from `orbit-station`): Node/TS, one WebSocket for all firmware/apps, browser console. See module list below | **active** |
| `ops/` | Deployment: **`orbit.sh`** (`bootstrap`/`verify`/`update`/`reset`/`firewall`/`remote`) takes a bare Ubuntu box to a tested, running Brain; `systemd/` units, `test/` container harness. Per-path guides: [ops-local.md](ops/ops-local.md), [ops-docker.md](ops/ops-docker.md), [ops-remote.md](ops/ops-remote.md) | **active** |

## Domain words (used everywhere below)

- **Brain** — the one entity; `brain/` is its code. There is exactly one.
- **BotComponent** — a physical endpoint (phone app, ESP32 body, rover board).
  Its **definition** is the wire `kind` (e.g. `dock-android-app`,
  `dock-body-fw-c3`, `rover-esp32-sense`) — declared in
  `brain/server/src/core/definitions.ts` (streams, caps, config; the OTA target).
- **Bot** — what a user interacts with: a named binding of components
  (e.g. `dock-redmi`, a *bot-desk-d1*). Today's code/wire word for a bot
  instance is still `bot` (legacy `dock` accepted on the wire).
- Routing is by **declaration** (`Directory.resolveFunction` — streams a
  definition emits / command surfaces it consumes); `caps` is display-only.

## bot-desk-d1 (desk companion)

A phone runs a sideloaded Android/Kotlin/Compose app that is the bot's FACE:
camera/mic capture, TTS voicing, and the face UI. The agentic loop (LLM with
tool-calling) runs in the Brain (`modules/brain/`, embedding upstream TS pi);
the app's `RemoteBrain` ships turn-requests up the WS (`StationLink` — code
name unchanged) and renders `speak`/`tool-call`/`turn-status` frames as UX.
Body motion is Brain-driven too — the phone only displays a ~1 Hz body digest.
Wire protocol + design: [docs/decision-traces/server-brain-impl.md](docs/decision-traces/server-brain-impl.md).
Brain **extension capabilities** (Skills, Extensions/`registerTool`, Custom
Models/Providers — committed goal, not yet built):
[docs/decision-traces/server-brain-selfmod.md](docs/decision-traces/server-brain-selfmod.md).

Subfolders: **`app/`** (the Android app — Gradle root, see below),
**`body-firmware/`** (the ESP32 servo controller, `dock_body_v0`),
**`bodylink/`** (the original phone↔ESP32 protocol — `DESIGN.md` + a `sim/`
body simulator; §3 message shapes still define the Brain↔ESP32 `bodylink`
topic), **`hardware/`** (physical build — `3dprinting/`).

### Build & run (bot-desk-d1/app — Gradle root is `bot-desk-d1/app/`)

```bash
cd bot-desk-d1/app
cp local.properties.template local.properties   # then fill in SDK path + STATION_URL/DOCK_NAME
./gradlew :app:installDebug                       # build + sideload to a connected phone
./gradlew test                                    # unit tests (pure-JVM, no device)
```

One Gradle module, **`:app`** — Compose UI, perception capture, audio, the WS
link (`StationLink`) and the brain facade (`RemoteBrain`). No LLM transport,
no API keys: model + persona + provider keys are Brain config (`brain/.env` +
the config console). Debug builds register `DebugTestReceiver` — drive turns
over adb: `adb shell am broadcast -a dev.orbit.dock.debug.SAY -e text '…'`
(or headless via REST: `POST /api/brain/:bot/debug/hear {text}`).

### Firmware (bot-desk-d1/body-firmware/dock_body_v0)

ESP32 (Seeed XIAO, S3 + C3 variants from one tree) servo controller, native
**ESP-IDF** via **PlatformIO**. Build/flash with `pio run` / `pio run -t
upload`. Dual-slot OTA partitions + rollback; after the first cabled flash,
updates are over-the-air from the Brain (`station_ota.c`, push-offer model —
[docs/ota.md](docs/ota.md)). Build/version in `include/version.h`
(`BL_FW_BUILD` is the OTA gate). `.vscode/` include paths are machine-specific
(regenerated by PlatformIO; gitignored).

## bot-rover-r1 (sensory rover)

XIAO ESP32-S3 Sense (OV3660 camera + PDM mic) streaming JPEG/PCM to the Brain
over a **binary WS** at `/sense` (an ESP32 can't do WebRTC). The Brain's sense
module is a pure **transport adapter**: it registers the board as a
BotComponent (claimable like any device) and feeds decoded buffers into the
perception seam — the SAME processors (STT + addressed-gate, face/identity,
vision snapshots) run on it once it's claimed into a bot. OTA is **poll-based**
(`station_ota.c` polls `/api/ota/rover/latest` hourly; `RV_FW_BUILD` in
`include/version.h`). Ingest hygiene (DC filter + gain for the quiet PDM mic)
is applied at the adapter, endpointing knobs live per-source in speech-watch
(`SENSE_*` envs). [bot-rover-r1/README.md](bot-rover-r1/README.md).

## brain (the Brain — central intelligence + control plane)

Node/TS, npm workspaces: **`server/`** (raw-WS hub + in-process bus + modules +
REST) and **`web/`** (React + Vite + TS browser console, space-themed). One
process, one WebSocket (`/ws`) for the phone app + ESP32 bodies + browser
(plus the binary `/sense` ingest for rover boards).

```bash
cd brain
npm install
npm run dev      # single port :8099 (backend serves UI; both rebuild on change)
npm run dev:split # two ports: Vite UI :5173 proxying :8099 (faster UI hot-reload)
npm run build && npm run start   # single process, served from :8099
npm run smoke    # manual end-to-end: fake bot + body peers (server must be up)
```

Modules each own a bus topic + REST mount (`/api/<module>`): **brain** (the
LLM loop — per-bot pi agent sessions, remote tool RPC to the phone, persisted
bounded sessions; `GET /api/brain/:bot/sessions`; test console = the web UI's
Brain view; also owns **tasks** — background jobs run as separate OS processes
connecting back over the WS `tasks` topic, [docs/tasks.md](docs/tasks.md)),
**bots** (the registry — Bots, components, bindings; declaration routing via
`resolveFunction`; `GET /api/bots`, `/api/bots/defs` = the declaration
registry, `/api/bots/roster` = raw peers + topic subscriptions), observability
(Session/Turn/Step trace ingest — vocabulary in [docs/brain.md](docs/brain.md)),
config (defaults + push-on-change to firmware/app; `brain*` keys = a bot's
brain profile), bodylink (the motion executor — the ONLY body command path — +
console), bench (LLM results viewer), **ota** (self-update for ESP32 bodies +
rover + Android app — [docs/ota.md](docs/ota.md); targets = component
definition `kind`s; bodies/app get push offers, the rover polls), media
(in-process WebRTC **SFU** — the phone streams live A/V; the console's "Live
Wall" fans it out; a **processing tap** lets STT/vision/recording observe each
stream — [docs/media-processing.md](docs/media-processing.md)), **sense** (the
rover's binary ingest → roster + perception seam), **perception** (the
understanding pipeline on the media tap + decoded-source seam: shared-format
snapshot streams — 👁 vision (**two live-switchable engines**: Gemini in-process,
or qwen2.5-VL via the MLX sidecar), 🎙 speech (**live-switchable** parakeet-tdt /
whisper, both MLX; faster-whisper `sidecar_fw.py` is the Linux port; + optional
diarized Gemini re-transcribe), 👤 identity + 😮 emotion (face-api — also fed into
the vision prompt so the describer can name who it sees), 🤖 bodymotion
(proprioception), plus enriched/sound/summary — eight kinds total, fused on
demand by a Gemini summarizer; the **Perception Studio** console
(`/#perception`) is the iterate-and-review playground with takes (A/B replay) —
[docs/perception-pipeline.md](docs/perception-pipeline.md) as-built design,
[docs/perception-to-brain.md](docs/perception-to-brain.md) the agent plug-in
(thoughts/grounding/memory/tools/gate — Phases 1-5 built),
[docs/operations/perception-runbook.md](docs/operations/perception-runbook.md)
**how to run + test end-to-end** (sidecars, Brain, phone),
[models/BENCHMARKS.md](models/BENCHMARKS.md) model numbers). See
[brain/README.md](brain/README.md) and [brain/TESTING.md](brain/TESTING.md).

## Conventions

- **NEVER match phrases to infer intent — that needs an explicit sign-off.**
  This is an LLM system: deciding *what someone meant* ("did they ask me to do
  something later?", "is this belief about the robot's own health?") is
  JUDGMENT, and judgment belongs to a model. Code owns MECHANICS — scheduling,
  dedup, gates, clocks, storage. A regex over natural language doing a model's
  job is brittle by construction: it misses the phrasing nobody enumerated, and
  it fails silently. If you think you need one anyway, **ask first and get an
  explicit yes**, then record it in [docs/stupid-hacks.md](docs/stupid-hacks.md)
  with what it costs. Matching a LITERAL, specified string is not this — a wake
  word ("hey orbit") *is* the spec, not an inference about meaning.
- **This is a PUBLIC repo.** Never commit anything sensitive — no secrets, API
  keys, or tokens (those live in `.env` / `local.properties`, gitignored), and
  no personal identifiers either: real phone numbers, personal emails, live
  server IPs/hostnames, or account IDs (Meta WABA/App-ID, etc.). Use
  placeholders (`+15551234567`, `1.2.3.4`, `you@example.com`) in docs, tests,
  and comments. When in doubt, redact and ask.
- **Don't `git commit` or `git push` without explicit permission.** Before a
  commit, show what's staged and confirm. Push is separate from commit.
- **Never commit `local.properties`** (SDK path, station URL, signing
  passwords — gitignored) or **`brain/.env`** (LLM provider keys).
  Templates: `local.properties.template`; `.env` keys are read by
  `server/src/main.ts` (GEMINI_API_KEY, OPENROUTER_API_KEY, SLACK_BOT_TOKEN +
  SLACK_DEFAULT_CHANNEL for the Slack tools — see
  [docs/slack.md](docs/slack.md), …).
- Benchmark snapshots (`bench/results/<name>.json`) ARE committed as durable
  history; the transient `latest.json` mirror + `*.log` are not.
- **Code names lag domain names on purpose.** `StationLink`, `station_ota.c`,
  the `station` bus topic, `STATION_URL`/`DOCK_NAME` build config: still the
  literal identifiers in code/config — renamed opportunistically, not
  speculatively. The domain vocabulary is terminology.md's.
- **Docs TOCs are auto-generated** — long docs (over ~150 lines) carry a
  `<!-- TOC -->…<!-- /TOC -->` block built by `node docs/bin/gen-toc.mjs` (zero-dep).
  Don't hand-edit the block; after changing headings, re-run the script (or
  `--check` to detect a stale TOC). Anchors match GitHub's slug algorithm.
