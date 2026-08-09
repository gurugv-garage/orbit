# brain — test plan

How to exercise the station against each real peer: the bot app on an
**emulator**, the bot app on a **physical device**, the **ESP32 firmware**, and
the **browser UI**. Plus a no-hardware smoke path.

All peers connect to the one WebSocket at `/ws` and speak the frame protocol in
[`server/src/core/protocol.ts`](server/src/core/protocol.ts). The station
tolerates any peer being absent — that's a thing to verify, not an error.

---

## 0. Bring up the station

```bash
npm install
npm run build && npm run start        # single process on :8099
# or: npm run dev                      # Vite :5173 proxying backend :8099
```

The banner prints exactly what to point clients at:

```
  UI       http://localhost:8099/
  WS       ws://localhost:8099/ws
  LAN      ws://192.168.1.10:8099/ws      ← ESP32 + physical phone
  emulator ws://10.0.2.2:8099/ws          ← Android AVD
```

`192.168.1.10` is this laptop's `ipconfig getifaddr en0`. The phone, the ESP32,
and the emulator must reach **one of these three** addresses:

| Peer | Connects to | Why |
|---|---|---|
| Browser (same laptop) | `localhost:8099` | local |
| Android **emulator** | `10.0.2.2:8099` | AVD's alias for the host loopback |
| Physical **phone** | `192.168.1.10:8099` | laptop's LAN IP; phone must be on the same Wi-Fi |
| **ESP32** | `192.168.1.10:8099` | same LAN IP |

If the laptop IP changes (new network), re-read it from the banner.

---

## 1. Browser UI (always available)

1. Open `http://localhost:8099/`.
2. Footer dot is **green / "connected"** → the UI's own WS is up.
3. Click every nav item; each view renders its title. (Smoke-verified in CI via
   Playwright: all six load, zero console errors, desktop + mobile layouts.)
4. Resize to a phone width (or DevTools device mode): sidebar collapses to a
   hamburger; cards go single-column.

**Pass:** all views render, connection indicator green, responsive at 390px.

### 1a. Tasks panel (automated, Playwright)

`npm run -w server e2e:console-tasks` drives the Brain console's TASKS panel in a
real Chromium against a live station (`:8099` must be up): run a definition from
the panel, watch a one-shot **complete** and a recurring task **fire**, **stop** /
**restart** / **pause** / **resume** via the panel buttons, confirm bad params are
**refused**, start a task from the **chat** (real LLM), and verify **end session**
**cascades** — stopping every running instance. Each step asserts against the same
REST the UI uses; screenshots → `/tmp/e2e-ct-*.png`. One-time:
`npx playwright install chromium`. `SKIP_CHAT=1` skips the LLM step for a
deterministic run.

**Pass:** `PASS ✅ all console task operations work`; zero orphan task processes.

---

## 2. No-hardware smoke (fake bot + body)

With the server up:

```bash
npm run smoke
```

This connects two short-lived WS peers: a fake **bot app** emitting agent-core
turns on `obs`, and a fake **ESP32 body** advertising a profile + reporting
state on `bodylink`.

Verify in the UI:
- **Overview** → Peers connected = at least 2 (`app` + `firmware` rows in roster).
- **Observability** → turns appear live, each with steps, model badge, tool calls.
- **BodyLink** → neck + foot controls render; moving a slider updates `cmd`, and
  `reported` tracks it (the fake body echoes).

`Ctrl-C` the smoke client → roster drops those peers within ~1s; the UI shows
"No peers" / "No body connected" gracefully. **This is the disconnection test.**

---

## 3. Bot app on the Android emulator

The app holds a WS connection and publishes agent-core `AgentEvent`s on the
`obs` topic (and listens on `config`).

1. Configure the app's station URL to **`ws://10.0.2.2:8099/ws`**.
2. Launch the AVD + app (`bot-desk-d1/app`: `./gradlew :app:installDebug`).
3. In **Overview**, confirm an `app` peer appears with the bot's id.
4. Speak/type to the bot to drive a turn. In **Observability**, the turn should
   stream in: `TurnStart → StepStart → (tool calls) → StepEnd → … → TurnEnd`,
   with the step's model + the `set_face`/`move_body`/etc. tool calls.
5. In **Config**, change an app-facing value (e.g. `gazeTracking`) → Save+push.
   Confirm the app receives the `config/changed` push (app-side log / behavior).

**Pass:** real agent turns reconstruct correctly; config push reaches the app.

---

## 4. Bot app on a physical device

Same as §3, but:
1. Phone on the **same Wi-Fi** as the laptop (and not on a guest VLAN that
   blocks LAN peer traffic — see PLAN.md §4 risk 6 re: bot VLAN).
2. Station URL → **`ws://192.168.1.10:8099/ws`** (the LAN address from the banner).
3. If using HTTPS (`npm run certs`), use `wss://…` and trust the self-signed
   cert on the device, or stay on `ws://` for bring-up.
4. Repeat the §3 observability + config checks.

**Pass:** identical behavior to the emulator over the real network. Watch for
Wi-Fi flakiness (PLAN.md §4 risk 5) — the StationClient auto-reconnects; the
roster should recover after a network blip without a restart.

---

## 5. ESP32 firmware (BodyLink over WS)

Per `bot-desk-d1/bodylink/DESIGN.md`, the ESP32 is a WS client that dials the
station, sends `hello` (role `firmware`) + its `profile`, then streams `state`
and obeys `command` frames. (USB is only for flashing/monitoring via PlatformIO,
**not** a station transport.)

1. Flash + monitor: `pio run -t upload && pio device monitor` (in
   `bot-desk-d1/body-firmware/dock_body_v0`).
2. Set the firmware's station URL → **`ws://192.168.1.10:8099/ws`**.
3. On boot the firmware should connect; **Overview** shows a `firmware` peer.
4. **BodyLink** view renders the real profile (parts, param ranges from the
   firmware's `profile`).
5. Drag a slider / press home → station relays a `set_target`; the servo moves;
   `reported` state from the firmware's `state` stream tracks the commanded value.
6. Power-cycle the ESP32 → peer drops, then reappears on reconnect; "No body
   connected" shows in between.

**Pass:** profile-driven console drives real servos; reported state matches;
clean reconnect.

---

## 6. All together

Run §3/§4 (a bot phone) + §5 (a body) + the browser simultaneously:
- Overview roster shows all peers with correct roles.
- Drive a turn that calls `move_body` on the bot → Observability shows the tool
  call; the **physical** body moves (the bot commands its own body — the
  station console is an independent path to the same body).
- Push a `body` config change → firmware applies it.
- Kill any one peer → the others are unaffected; UI degrades that section only.

---

## 7. LLM benchmark (which model can be the brain)

`modules/bench` runs candidate models against the **live brain code** — the real
`buildSystemPrompt`, the real tool schemas, the real turn-context block — and
scores each case objectively. Bot tools are stubbed to record the call and feed
back a canned result, so it measures the model's *decisions*, not actuation.

```bash
cd brain/server
npm run bench:cli -- --models gemini-2.5-flash-direct,local-qwen35-a3b --runs 2 --no-grade
npm run bench:cli -- --caps addressing,speech_discipline --runs 3   # scope to capabilities
```

Flags: `--models` (names from `bench/models.json`), `--caps`, `--runs`,
`--snapshot`, `--note`, `--no-grade`. Snapshots land in `bench/results/` and are
picked up by the console viewer via `index.json`. The CLI loads `brain/.env`
itself, so it runs headless — useful under `tmux` for a long local-model run.
The console path (`POST /api/bench/run`) does the same thing but needs the Brain up.

**Capabilities** (`bench/cases/*.json`, one file each): `move`,
`instruction_following`, `tool_calling`, `multistep`, `compute`, `chat`,
`face_memory`, `capabilities`, `vision`, plus the conversational set added
2026-08-09 — `addressing`, `self_thought`, `speech_discipline`,
`memory_grounding`. Prompts marked REAL in a case `note` are verbatim
utterances taken from `obs_turns`, not invented scenarios.

**Conversational assertions** (`Expect` in `types.ts`): `silent` (mood tag only,
no words — what OVERHEARD_FRAMING asks for), `maxSpeechChars` (the reply is
SPOKEN; tags are stripped before measuring), `moodTag`, `noTool`, `forbidTools`,
`anyOfTools`, `forbidKeywords`. A case may also carry `turn` framing
(`selfThought` / `overheard` / `grounding` / `context`) which the runner feeds
through `buildTurnContext` exactly as a live turn does — without it, addressing
and grounding cases test nothing real.

**Testing a local model.** `models.json` entries use a `resolveModel` spec, so
`openai-compatible/<id>@<baseUrl>` points at a LAN llama.cpp/Ollama:

```bash
llama-server -m ~/models/<model>.gguf --host 127.0.0.1 --port 8130 \
  -c 32768 --parallel 1 -ngl 999 --jinja --reasoning off --reasoning-budget 0
```

Thinking must be off — the runner asks for `thinkingLevel: 'off'`, but the
chat template decides, and a reasoning model will otherwise spend the whole
turn thinking. Prompt caching is on by default and matters: the static prefix
(system prompt + tool schemas) is prefilled once per server start and then
shared by every session, so only the first request after boot pays full price.

The 2026-08-09 run of this suite against a local model, and why the brain stayed
on Gemini, is written up in
[docs/decision-traces/local-conversational-model.md](../docs/decision-traces/local-conversational-model.md).

---

## Quick reference — endpoints

```
GET   /api/station/health      liveness + uptime
GET   /api/station/modules     registered modules
GET   /api/station/peers       live roster (post-hello peers only)
GET   /api/observability/sessions[/:id]
POST  /api/observability/events            (HTTP ingest alt to WS)
GET   /api/config  ·  PATCH /api/config/:scope
GET   /api/bodylink/profile · /state  ·  POST /api/bodylink/command
GET   /api/bench/results/:file · /images/:file
```
