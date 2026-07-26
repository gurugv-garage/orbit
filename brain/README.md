# brain — central control & observability plane

The hub the orbiting components (bot phones, rover, firmware) talk to. One Node/TypeScript
process: an HTTP(S) server (browser UI + REST), **one WebSocket** every firmware
and app connects to, and an in-process event bus that ties a set of modules
together. Space-themed, dark, responsive browser UI.

> Renamed from **`plat`** (2026-06-02). The old `plat` was specced as a
> Python/Go real-time **media** brain (WebRTC SFU + STT + TTS + ROS2 bridge,
> see `../docs/plan.md` §5). That role is **not** this service — the media
> pipeline is a separate concern, slated to live as a sidecar later. This
> service is the **control plane**: observability, config, body console, and a
> supervisor. See `../docs/plan.md` §5.

## Layout

```
brain/
  server/        Node/TS backend — raw-WS hub + bus + modules + REST
    src/core/      protocol, bus, hub (ws), http, module contract
    src/modules/   observability, config, bodylink, bench, station
    src/dev/       smoke-client.ts — manual end-to-end poke (not part of runtime)
  web/           React + Vite + TS browser UI (space theme)
    src/lib/       station WS client + protocol mirror + hooks
    src/modules/   one view per backend module
    public/modules/bench.html  the bot-LLM benchmark viewer (moved here)
```

## Modules

| Module | Topic | What |
|---|---|---|
| **observability** | `obs` | Ingests agent-core's `AgentEvent` stream (Session ⊃ Turn ⊃ Step ⊃ LLM-call), reconstructs the tree, streams it live. Vocabulary mirrors `docs/brain.md`. |
| **config** | `config` | Central config: in-code defaults + runtime overrides, **pushed on change** over WS to the ESP32 + bot app (no polling). Flat keys declared in a registry (`brain*` keys = the bot's agent profile). |
| **bodylink** | `bodylink` | Direct body-control console, bypassing the phone app. Speaks the BodyLink `set_target` protocol (`bot-desk-d1/bodylink/DESIGN.md`); profile-driven sliders, live reported state. |
| **media** | `media` | In-process WebRTC **SFU** + a **processing tap** (in-process or sidecar). `docs/media-processing.md`. |
| **perception** | `perception` | On-device understanding on the media tap: five shared-format snapshot streams (👁 vision/🎙 speech/👤 identity/😮 emotion/🤖 bodymotion) → Gemini summarizer; the **Perception Studio** console (`/#perception`) is the playground. `../docs/perception-pipeline.md`. |
| **bench** | — | Serves the bot-LLM benchmark snapshots; the viewer is embedded in the UI. |
| **bots** | `station` | The Bot directory: registry grouping peers by bot name, declaration registry, function routing (`resolveFunction`); `GET /api/bots`. |
| **station** | `station` | Meta: health, module registry, live peer roster. |

Built since: the **brain** module (`agent` topic) hosts each bot's LLM loop
server-side (full cutover — the phone keeps no local loop). Design/risks:
[`../docs/decision-traces/server-brain-design.md`](../docs/decision-traces/server-brain-design.md); implementation plan:
[`../docs/decision-traces/server-brain-impl.md`](../docs/decision-traces/server-brain-impl.md).

## Connecting peers (the one WebSocket)

Everything connects to `/ws` and speaks the JSON frame protocol in
[`server/src/core/protocol.ts`](server/src/core/protocol.ts): `hello` →
`subscribe` → `publish` / receive `event`. Peer roles: `browser`, `device`
(phone app, ESP32), `task`, `fake`. A device names its bot with the `bot`
hello key (legacy `dock` accepted — see [PEER-CONTRACT.md](PEER-CONTRACT.md)).
Peers come and go freely; modules hold last-known
state, so the console tolerates anything being offline.

The startup banner prints the LAN + Android-emulator URLs to point clients at.

## Run

```bash
npm install            # workspaces: server + web

# dev — ONE port: backend serves the UI on :8099; web + server both rebuild on
# change. Everything (UI, /api, /ws, devices) is http://localhost:8099
npm run dev

# dev:split — two ports, Vite HMR (faster UI hot-reload): UI :5173 proxying to
# backend :8099. Use only if you want instant UI hot-reload.
npm run dev:split

# prod-style (single process): build the UI, serve it from the backend
npm run build
npm run start          # → http://localhost:8099

# optional: HTTPS (self-signed dev cert)
npm run certs && npm run start   # → https://localhost:8099

# manual end-to-end smoke (with the server up): fake bot + body peers
npm run smoke
```

Testing across emulator / physical device / firmware / browser:
see [TESTING.md](TESTING.md).

## Configuration (`brain/.env`)

Secrets + integration keys live in a gitignored `brain/.env` (KEY=VALUE
lines; a real environment variable wins over the file). Read at boot by
[server/src/main.ts](server/src/main.ts).

| Key | What |
|---|---|
| `GEMINI_API_KEY` | Google Gemini key (the default brain model). |
| `GEMINI_API_KEY_PAID_ACC` | optional paid-tier Gemini key (the always-paid / quota-fallback path). |
| `OPENROUTER_API_KEY` | OpenRouter key (for `openrouter/*` brain models). |
| `SLACK_BOT_TOKEN` | Slack **bot** token (`xoxb-…`). Enables the brain's `send_to_slack` tool and Slack delivery for `take_photo` / `record_video`. Unset → those Slack paths are simply off (the `send_to_slack` tool isn't even offered). |
| `SLACK_DEFAULT_CHANNEL` | optional channel id (`Cxxxx`) or `#name` used when a tool call doesn't name one. |
| `SLACK_APP_TOKEN` | optional Slack **app-level** token (`xapp-…`) for **inbound** Socket Mode — the bot *hearing* Slack. Unset → outbound still works; only inbound is off. (Ingest only for now; auto-responding is parked.) |

### Slack

The bot can post to Slack with three tools: `send_to_slack` (rich text /
Block Kit), `take_photo` (uploads the photo), and `record_video` (uploads the
clip when it's ready). All use the bot token above.

**Full token setup — [docs/slack.md](../docs/slack.md).** In short:

1. Create a Slack app at <https://api.slack.com/apps> → *From scratch*.
2. **OAuth & Permissions → Bot Token Scopes**: add `chat:write` (post messages)
   and `files:write` (upload photos/videos). Add `chat:write.public` if you want
   to post to public channels the bot hasn't been invited to.
3. **Install to Workspace** → copy the **Bot User OAuth Token** (`xoxb-…`).
4. Put it in `brain/.env`:
   ```
   SLACK_BOT_TOKEN=xoxb-xxxxxxxx
   SLACK_DEFAULT_CHANNEL=#orbit      # optional
   ```
5. **Invite the bot to the channel** in Slack: `/invite @YourApp` (required
   unless you added `chat:write.public`).
6. Restart the station (the `.env` is read at boot). Now ask the bot to "post
   hello to Slack" / "take a photo and send it to Slack".
