# ops — stand up a Brain on a cloud box, at will

One script, [`orbit.sh`](orbit.sh), takes a **fresh Ubuntu 24.04 VM** from "has git
and a network" to "Brain built, tested, running, and signed off" — then updates,
verifies, or tears it down on command.

```bash
# from your laptop (ships brain/.env over SSH, runs everything on the box)
export VM_IP=1.2.3.4
ops/orbit.sh remote bootstrap

# or on the box itself
cp brain/.env.example brain/.env && $EDITOR brain/.env
ops/orbit.sh bootstrap
```

| Command | What it does |
|---|---|
| `orbit.sh bootstrap` | Fresh box → toolchain, repo, deps, build, **tests**, services, sign-off. Idempotent; `--resume` continues a failed run. |
| `orbit.sh verify` | Read-only health check. Exit ≠ 0 on any failure. |
| `orbit.sh update` | Pull, rebuild, **test**, restart. Tests gate the restart. `--rollback` reverts. |
| `orbit.sh reset` | Clean slate so `bootstrap` can start over. `--hard`, `--purge-data`. |
| `orbit.sh firewall` | Prints exactly which ports to open and why. `--apply` writes ufw rules. |
| `orbit.sh logs [n]` | Recent service logs. |
| `orbit.sh remote <cmd>` | Run any of the above on a VM over SSH. |

Bootstrap flags: `--with-android` `--with-firmware`
`--skip-tests` `--resume` `--no-services` `--yes`.

**Three paths, one script.** Each has its own walkthrough — goals, steps, and the
choices available at each one:

| Path | What |
|---|---|
| [`orbit.sh`](orbit.sh) | the one script — every subcommand below |
| [`systemd/`](systemd/) | unit templates installed by `bootstrap` (`@PLACEHOLDER@`s substituted) |
| [`test/`](test/) | the container harness that verifies all of this |

| Doc | For |
|---|---|
| [ops-local.md](ops-local.md) | running the Brain on this Mac (MLX models, the richest setup) |
| [ops-docker.md](ops-docker.md) | verifying these scripts on a bare container before a real VM |
| [ops-remote.md](ops-remote.md) | standing up a cloud VM you can create and destroy at will |

The design, cost model and decision log live in
[../docs/operations/remote-deployment.md](../docs/operations/remote-deployment.md).

## Machine requirements

Checked by preflight **before** anything is installed, so an undersized box fails
in seconds rather than twelve minutes into an npm install.

| | Minimum | Notes |
|---|---|---|
| OS | Ubuntu 24.04 LTS | Debian/other warn and continue |
| Arch | x86_64 | arm64 works, but native modules may need a source build |
| vCPU | 2 (4 recommended) | |
| RAM | 4 GB (8 GB recommended) | Brain idles ~610 MB, STT sidecar ~350 MB |
| Disk | 15 GB (25 GB recommended) | +8 GB `--with-android`, +4 GB `--with-firmware` |
| Network | outbound 443 | github.com, registry.npmjs.org, huggingface.co |
| Access | a repo clone credential | deploy key, or an HTTPS token in `GIT_REMOTE` |

## Ports to open

`orbit.sh firewall` prints this with your IPs filled in. Most clouds filter
*outside* the guest, so the security-group change matters as much as `ufw`.

| Port | Proto | Scope |
|---|---|---|
| 22 | tcp | your admin IP only |
| **8099** | tcp | bot + admin IPs — ⚠ **unauthenticated, never `0.0.0.0/0`** |
| **40000-40100** | **udp** | bot + admin IPs — ⚠ omit and live A/V fails **silently** |
| 8078 / 8080 | tcp | localhost only — never open |

### Why WebRTC is the one that bites

From [`sfu.ts:56-70`](../brain/server/src/modules/media/sfu.ts#L56-L70):

- **`STUN_URL` unset** → the SFU offers only *host* candidates. Behind cloud NAT
  the phone receives addresses it can never reach, so media never flows — while
  the Brain keeps reporting healthy. Silent failure.
- **`ICE_PORT_RANGE` unset** → werift picks random ephemeral UDP ports, so there
  is no range to open and no firewall rule you can even write.
- One UDP port is used **per peer connection** (the streaming bot, plus each
  browser viewer). 100 ports is ample; bootstrap warns under 20.
- **TURN is not wired.** `ICE_SERVERS` reads `STUN_URL` only, so a symmetric-NAT
  or UDP-blocked client cannot fall back at all — that needs a code change.

Both values are written into `brain/.env` by the secrets stage.

## What bootstrap does

Ten stamped stages. Each is idempotent, logs to `/var/log/orbit/`, and records a
stamp in `/var/lib/orbit/stamps/` so `--resume` skips it next time.

| # | Stage | Notes |
|---|---|---|
| 0 | preflight | capacity + network. Fails before touching the box. |
| 1 | toolchain | apt packages, Node 22 via nodesource |
| 2 | repo | clone, or `fetch` + **hard reset** to origin (the box is disposable) |
| 3 | secrets | requires `brain/.env`; validates `GEMINI_API_KEY`; ensures the WebRTC vars |
| 4 | node deps | `npm ci` (falls back to `npm install` on a stale lock), then verifies native modules actually **load** and rebuilds them from source if not |
| 5 | STT sidecar | faster-whisper venv + pre-cached `small.en` weights, **plus sherpa-onnx for voice fingerprinting** (`--embed-model`; without it speaker recognition silently stops). Defaults to whisper rather than the Mac's parakeet: `parakeet-mlx` is Apple-Silicon only, and whisper is the only engine exposing `avg_logprob`/`no_speech_prob` so Whisper's own hallucination rule can fire. Parakeet *can* run here via ONNX (`--engine parakeet`, ~16x real-time on CPU) if you have measured it as better on your audio |
| 6 | vision | verifies the configured engine works here (Gemini tier reachable, or warns that `qwen` needs Apple Silicon); never fatal |
| 7 | **test gate** | `typecheck` + the server suite. **No services start if this fails.** |
| 8 | services | systemd units, or plain processes where systemd is absent |
| 9 | health | waits for both ports, then runs the full check |
| 10 | builders | opt-in Android / firmware; failures are reported, not fatal |

Then it prints a sign-off: commit, versions, test count, service state, every
accumulated warning, the port table, and the known limitations.

**The test gate is the point.** "Provisioned" has to mean "verified", so a
failing suite stops the run with services untouched — and `update` will not
restart a service onto a build that fails tests.

## When something goes wrong

```bash
ops/orbit.sh bootstrap --resume   # continue where it stopped
ops/orbit.sh logs 100             # what did the services say?
ops/orbit.sh verify               # what exactly is unhealthy?
ops/orbit.sh reset && ops/orbit.sh bootstrap   # blow it away, start clean
```

`reset` keeps `brain/.env` and `brain/.data` (your DB, sessions, galleries).
`--hard` also clears toolchain caches; `--purge-data` deletes the runtime data
and demands typed confirmation.

## Testing changes to these scripts

Everything here is exercised against a real, bare Ubuntu 24.04 container — no
mocks, and the same code path you deploy:

```bash
ops/test/run.sh              # bootstrap → verify → idempotence → faults → reset
ops/test/run.sh bootstrap    # just the install-to-green run
ops/test/run.sh faults       # fault injection only
ops/test/run.sh shell        # drop into the box by hand
ops/test/run.sh --amd64      # emulate x86_64 (the real VM arch)
```

The container has no systemd, which is deliberate: `orbit.sh` detects that and
runs services as plain processes, so the test covers the real script rather than
a stripped-down variant.

## Known limitations

- **No TLS, no WS auth token.** `:8099` accepts any connection; IP allowlisting
  is the only protection. (remote-deployment.md §10.6)
- **No TURN** — STUN only.
- **Vision runs via the Gemini API on Linux** (`VISION_ENGINE=gemini`, the
  default) — an in-process call, no sidecar and no local RAM, ~₹76/month at the
  measured call rate. The local `qwen` engine is Apple-MLX only and cannot run
  here. Note the console's *sidecar* buttons still hardcode the MLX `sidecar.py`
  and do not work on Linux; the STT sidecar is managed by systemd instead.
- **Phone uplink is LAN-tuned** at 2.5 Mbps ≈ 800 GB/month on a metered link.
  Revert to burst-on-demand before sustained cloud use. (§6.1)
- On E2E, **powering a node off does not stop billing** — snapshot and terminate
  instead. (§14)

## Legacy

`config.sh`, `provision.sh` and `verify.sh` are the previous laptop-driven scripts.
`orbit.sh remote` replaces them and drops their `scp` of two then-unpushed source
files — the box now tracks git exactly, and `remote` refuses to deploy unpushed
commits.

**They are deliberately still here.** `orbit.sh` is verified against a container,
not yet against the live VM; until it has provisioned that box successfully, these
remain the only path with a real deployment behind them. Delete them after the
first successful `orbit.sh remote bootstrap` — not before.
