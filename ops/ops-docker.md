# ops-docker — verifying the provisioning scripts

> **Goal:** prove `ops/orbit.sh` works on a machine that has *nothing* — before you
> point it at a real VM. This is a test of the **scripts**, not a way to run the Brain.

The other two paths: [ops-local.md](ops-local.md) (dev on this Mac),
[ops-remote.md](ops-remote.md) (a real cloud VM).

## Why bother

Provisioning bugs only appear on a machine that lacks things your laptop has. This
harness has caught, on real runs:

- a **stale `package-lock.json`** — `npm ci` failed on *every* fresh clone
- **`@tensorflow/tfjs-node` installing "successfully" but unable to load**
- **flaky SFU tests** (a fixed 30 ms sleep) that would block every deploy
- **bootstrap dying** when the repo directory exists but isn't a git checkout

None were visible on a laptop with a warm `node_modules`.

## Run it

```bash
ops/test/run.sh              # everything: bootstrap → verify → faults → reset
ops/test/run.sh bootstrap    # just install-to-green
ops/test/run.sh faults       # fault injection only
ops/test/run.sh shell        # drop into the box and poke by hand
ops/test/run.sh clean        # remove the container and image

  --keep      leave the container up afterwards (needed to read logs)
  --amd64     emulate x86_64 — the real VM arch, but ~5x slower under Rosetta
```

Takes ~20-50 min on arm64. Most of that is real work: ~300 MB of apt, ~1000 npm
packages, a C++ compile of tfjs-node, a ~500 MB Whisper model, and the full test suite.

## What each phase asserts

| Phase | The question it answers |
|---|---|
| **Guards** | Does it refuse a bad flag, a missing `.env`, a placeholder API key — *before* touching the box? |
| **Bootstrap** | Can it go from bare Ubuntu to a running, health-checked Brain? |
| **Verify** | Does `verify` prove real function — an actual STT transcription and a WS handshake, not just open ports? |
| **Idempotence** | Is a second run a fast no-op rather than a re-install? |
| **Fault injection** | Does a failing test **block the deploy** and leave the old build serving? |
| **Crash recovery** | Is a killed service *detected*, and does `--resume` bring it back? |
| **Reset** | Does a clean slate preserve `brain/.env` and your data, then rebuild to READY? |

## How the container differs from a VM

Both are deliberate; know them before reading a result.

- **No systemd.** `orbit.sh` detects this and runs services as plain processes. Same
  code path otherwise; the unit files are validated separately with
  `systemd-analyze verify`.
- **No git remote.** The working tree is copied in and the `repo` stage is pre-stamped,
  so you are testing *the code you are editing*, not `origin/main`.
- **arm64 by default** (on an Apple Mac). This is the *harder* case — arm64 is where
  tfjs-node has no prebuilt binary and must compile. x86_64 is better supported.
- **A dummy API key.** Nothing in the test path makes a provider call.

## Reading a failure

The distinction that matters: **is the script wrong, or is the test wrong?** Both
happen, and the second is more dangerous — a test that silently passes is worse than
no test. Real examples from this harness:

- stderr was invisible through `docker exec`, so *every* error assertion could never pass
- fault injection wrote nothing, so it "tested" an absent fault
- `|| true` made the helper always exit 0, so **seven** exit-code assertions passed
  unconditionally — including *"a crashed service is detected"*

So when something fails, reproduce it by hand in the container before changing code:

```bash
ops/test/run.sh bootstrap --keep     # keep the box alive
docker exec -it orbit-ops-test bash
cd /root/code/orbit && ops/orbit.sh verify      # run the real thing yourself
cat /var/log/orbit/tests.log                    # what the gate actually saw
ls /var/lib/orbit/stamps/                       # which stages are done
```

## What this does NOT prove

- **x86_64**, unless you ran `--amd64`. And Rosetta has its own quirks, so a real VM
  is still the honest test.
- **systemd** start/enable-on-boot.
- **WebRTC media**, which needs a real phone and a firewall.
- **Anything not yet pushed** — the VM path clones from git, this one copies your tree.
