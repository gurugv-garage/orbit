# ops-remote — standing up a cloud VM

> **Goal:** a Brain running on a machine you can create and destroy at will. One
> command from a bare box to a tested, health-checked, signed-off deployment.

The other two paths: [ops-local.md](ops-local.md) (dev on this Mac),
[ops-docker.md](ops-docker.md) (verify the scripts first).

## Before you start

Three things the script cannot do for you:

1. **Create the VM** — Ubuntu 24.04, x86_64, ≥2 vCPU / 4 GB (4 vCPU / 8 GB
   recommended), ≥15 GB disk. Any provider; nothing here is cloud-specific.
2. **Give it repo access** — add the box's SSH pubkey as a GitHub **deploy key**
   (read-only, scoped to this repo), or use an HTTPS remote with a token via
   `GIT_REMOTE`.
3. **Push your work.** The box clones from git and hard-resets to `origin`. Anything
   unpushed simply will not exist there — `orbit.sh remote` refuses to deploy while
   you have unpushed commits, rather than quietly deploying something else.

## Run it

```bash
export VM_IP=1.2.3.4
ops/orbit.sh remote bootstrap        # ships brain/.env, then runs everything on the box
```

Or on the box itself:

```bash
cp brain/.env.example brain/.env && $EDITOR brain/.env
ops/orbit.sh bootstrap
```

Then, any time:

```bash
ops/orbit.sh verify        # read-only health check, exit ≠ 0 on any failure
ops/orbit.sh update        # pull + rebuild + TEST + restart (tests gate the restart)
ops/orbit.sh reset         # clean slate, keeps brain/.env and your data
ops/orbit.sh firewall      # which ports to open, and why
ops/orbit.sh logs 100      # recent service logs
```

## What bootstrap does

Ten stages, each **idempotent and stamped** — a failed run resumes with `--resume`
rather than starting over, and `reset` clears the stamps for a genuine fresh start.

| # | Stage | Notes |
|---|---|---|
| 0 | preflight | capacity + network. **Fails before touching the box.** |
| 1 | toolchain | apt packages, Node 22 |
| 2 | repo | clone, or fetch + **hard reset** to origin (the box tracks git exactly) |
| 3 | secrets | requires `brain/.env`; validates the key; ensures the WebRTC vars |
| 4 | node deps | `npm ci`, then proves each native module actually **loads** — and rebuilds it from source if not |
| 5 | STT sidecar | faster-whisper + sherpa-onnx voice fingerprinting, weights pre-cached |
| 6 | vision | verifies the configured engine works here |
| 7 | **test gate** | typecheck + the full suite. **No services start if this fails.** |
| 8 | services | systemd units (or plain processes where systemd is absent) |
| 9 | health | waits for both ports, then the full check |
| 10 | builders | opt-in `--with-android` / `--with-firmware` |

It ends with a sign-off: commit, versions, test count, service state, every accumulated
warning, the port table, and the known limitations.

**The test gate is the point.** "Provisioned" has to mean "verified", so a failing
suite stops the run with services untouched — and `update` will not restart onto a
build that fails tests. It retries once first, so a flake does not block you but a
reproducible failure does.

## Ports — the one that bites

`ops/orbit.sh firewall --allow <cidr>` prints these with your IPs filled in. Most
providers filter *outside* the guest, so the security-group change matters as much
as `ufw`.

| Port | Proto | Scope |
|---|---|---|
| 22 | tcp | your admin IP only |
| **8099** | tcp | bot + admin IPs — ⚠ **unauthenticated, never `0.0.0.0/0`** |
| **40000-40100** | **udp** | bot + admin IPs — ⚠ omit and live A/V fails **silently** |
| 8078 / 8080 | tcp | localhost only — never open |

Two settings in `brain/.env` decide whether video works at all
([`sfu.ts:56-70`](../brain/server/src/modules/media/sfu.ts#L56-L70)):

- **`STUN_URL` unset** → the SFU offers only *host* candidates. Behind cloud NAT the
  phone gets addresses it can never reach; media never flows while the Brain keeps
  reporting healthy.
- **`ICE_PORT_RANGE` unset** → werift picks random ephemeral UDP ports, so there is no
  range to open and no firewall rule you can even write.

Bootstrap writes both, but a firewall that omits the UDP range undoes it.

## How a VM differs from your Mac

The MLX models are Apple-Silicon only, so two things change:

| | Mac | VM |
|---|---|---|
| Vision | `gemini` or `qwen` sidecar | **`gemini`** — the qwen sidecar cannot run |
| STT | parakeet (MLX) | **faster-whisper** — `parakeet-mlx` cannot run |
| Voice fingerprinting | ✅ | ✅ same sherpa-onnx model, CPU |

whisper is also the *better* VM default: it is the only engine exposing
`avg_logprob` / `no_speech_prob`, so Whisper's own hallucination rule can fire.
Parakeet **can** run here via ONNX (`--engine parakeet`, ~16-26× real-time on CPU)
if you measure it as better on your audio — it just returns no confidence metrics.

## When something goes wrong

```bash
ops/orbit.sh bootstrap --resume   # continue where it stopped
ops/orbit.sh logs 100             # what did the services say?
ops/orbit.sh verify               # what exactly is unhealthy?
ops/orbit.sh reset && ops/orbit.sh bootstrap   # blow it away, start clean
```

`reset` keeps `brain/.env` and `brain/.data` (DB, sessions, galleries). `--hard` also
clears toolchain caches; `--purge-data` deletes runtime data and demands typed
confirmation.

## Known limitations

- **No TLS, no WS auth token.** `:8099` accepts any connection; IP allowlisting is the
  only protection. Do not expose it publicly.
- **No TURN** — STUN only, so a symmetric-NAT client cannot connect. Wiring TURN needs
  a code change in `sfu.ts`.
- **Phone uplink is LAN-tuned** at 2.5 Mbps ≈ 800 GB/month on a metered link. Revert to
  burst-on-demand before sustained use.
- **Powering a node off may not stop billing** (true on E2E) — snapshot and terminate.

## State to back up

`brain/.data/orbit.db` (+ `-wal`), `brain/.data/brain/<bot>/`,
`brain/server/data/face-gallery.json`, `voice-gallery.json`, `data/recordings/`.
Everything else is rebuildable by `bootstrap`.
