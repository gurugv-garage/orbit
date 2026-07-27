#!/usr/bin/env bash
# run.sh — exercise ops/orbit.sh against a real, bare Ubuntu 24.04 container.
#
#   ops/test/run.sh                 full bootstrap → verify → idempotence → reset
#   ops/test/run.sh bootstrap       just the bootstrap-to-green run
#   ops/test/run.sh faults          fault-injection suite (the interesting one)
#   ops/test/run.sh shell           drop into the box to poke at it by hand
#   ops/test/run.sh clean           remove the container and image
#
#   --amd64      emulate x86_64 (the real VM arch; slow under QEMU on Apple silicon)
#   --keep       leave the container running afterwards for inspection
#
# The container gets the local WORKING TREE bind-mounted at /repo and copied in,
# so this tests the code you are editing right now — not whatever is on origin.
# Because of that, bootstrap runs with the `repo` stage pre-stamped (there is
# nothing to clone); every other stage runs for real.
#
# A real GEMINI_API_KEY is NOT required: a syntactically valid dummy satisfies
# the secrets stage, and nothing in the test path makes a provider call.

set -euo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
IMAGE=orbit-ops-test
NAME=orbit-ops-test
PLATFORM=""
KEEP=0

C_HD=$'\033[1;36m'; C_OK=$'\033[32m'; C_ER=$'\033[31m'; C_WA=$'\033[33m'; C_B=$'\033[1m'; C_0=$'\033[0m'
say()  { printf '\n%s━━ %s ━━%s\n' "$C_HD" "$*" "$C_0"; }
ok()   { printf '%s  ✓ %s%s\n' "$C_OK" "$*" "$C_0"; }
bad()  { printf '%s  ✗ %s%s\n' "$C_ER" "$*" "$C_0"; }
warn() { printf '%s  ! %s%s\n' "$C_WA" "$*" "$C_0"; }

PASS=0; FAIL=0
check() { if "$@" >/dev/null 2>&1; then ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi; }

ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --amd64) PLATFORM="--platform=linux/amd64" ;;
    --keep)  KEEP=1 ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done
MODE=${ARGS[0]:-all}

docker info >/dev/null 2>&1 || { bad "Docker daemon is not running — start Docker Desktop"; exit 1; }

# ── container lifecycle ──────────────────────────────────────────────────────

build_image() {
  say "Building test image ($( [ -n "$PLATFORM" ] && echo x86_64-emulated || echo native ))"
  docker build $PLATFORM -q -t "$IMAGE" -f "$REPO/ops/test/Dockerfile" "$REPO/ops/test" >/dev/null
  ok "image $IMAGE"
}

start_box() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  say "Starting a fresh bare box"
  # --privileged is NOT used: we want the ordinary unprivileged-VM code path.
  docker run -d --name "$NAME" $PLATFORM \
    -v "$REPO:/repo:ro" \
    -e NO_COLOR=1 \
    "$IMAGE" sleep infinity >/dev/null

  # Copy the working tree in (a bind-mount is read-only and the build writes).
  # Excluding node_modules matters: the local tree holds macOS .dylib native
  # builds that would silently poison the Linux install.
  docker exec "$NAME" mkdir -p /root/code/orbit
  docker exec "$NAME" sh -c '
    cd /repo && tar -cf - \
      --exclude=node_modules --exclude=.git --exclude="*.venv*" \
      --exclude=.data --exclude=.pio --exclude=build --exclude=.gradle \
      --exclude=dist --exclude=scrap-plan \
      . | (cd /root/code/orbit && tar -xf -)'
  docker exec "$NAME" chmod +x /root/code/orbit/ops/orbit.sh

  # There is no clone to do — the tree is already here. Pre-stamp `repo` so the
  # stage is skipped, and mark git safe for the ownership check.
  docker exec "$NAME" mkdir -p /var/lib/orbit/stamps
  docker exec "$NAME" sh -c 'echo pre-seeded > /var/lib/orbit/stamps/repo.done'
  docker exec "$NAME" git config --global --add safe.directory /root/code/orbit
  ok "box up, working tree copied in"
}

# stderr is merged INSIDE the container: orbit.sh writes failures via fail() to stderr,
# and a `2>&1` outside the pipe does not capture them (docker exec has already split the
# streams), so greps for error text silently never match.
# `|| true` matters as much as the stderr merge: these tests deliberately run commands
# that EXIT NON-ZERO (a rejected flag, a blocked deploy), and under `set -e` a failing
# left-hand side aborts the pipeline before grep ever sees the output. The assertion is
# the grep, not the exit code.
box() { docker exec -e NO_COLOR=1 "$NAME" bash -lc "cd /root/code/orbit && { $*; } 2>&1" || true; }
box_q() { docker exec -e NO_COLOR=1 "$NAME" bash -lc "cd /root/code/orbit && $*" >/dev/null 2>&1; }
# box() deliberately swallows the exit code (its assertions are greps). When the EXIT
# CODE itself is the assertion — "verify must fail on a dead service" — use this instead;
# using box() there silently passes every time, which is how a false green gets shipped.
box_rc() { docker exec -e NO_COLOR=1 "$NAME" bash -lc "cd /root/code/orbit && $*" >/dev/null 2>&1; }

seed_env() {
  docker exec "$NAME" sh -c 'cp /root/code/orbit/brain/.env.example /root/code/orbit/brain/.env
    sed -i "s|^GEMINI_API_KEY=.*|GEMINI_API_KEY=AIzaSyTEST-not-a-real-key-000000000000000|" /root/code/orbit/brain/.env'
  ok "brain/.env seeded (dummy key — no provider calls happen in these tests)"
}

teardown() {
  if [ "$KEEP" = 1 ]; then
    warn "container '$NAME' left running (--keep). Enter it: docker exec -it $NAME bash"
  else
    docker rm -f "$NAME" >/dev/null 2>&1 || true
  fi
}
# --keep must survive an early abort, so parse it before anything can fail.
trap teardown EXIT

# ── test suites ──────────────────────────────────────────────────────────────

t_preflight_guard() {
  say "TEST: preflight refuses an impossible request before touching the box"
  LABEL="an unknown flag is rejected"
  if box "ops/orbit.sh bootstrap --with-nonsense --yes" 2>&1 | grep -q "unknown flag"; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi

  LABEL="a missing .env fails fast with instructions"
  box_q "mv brain/.env /tmp/env.bak" || true
  if box "ops/orbit.sh bootstrap --yes --resume" 2>&1 | grep -q "Secrets never travel via git"; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi
  box_q "mv /tmp/env.bak brain/.env" || true

  LABEL="a placeholder GEMINI_API_KEY is rejected"
  box_q "sed -i 's|^GEMINI_API_KEY=.*|GEMINI_API_KEY=your-key-here|' brain/.env"
  if box "ops/orbit.sh bootstrap --yes --resume" 2>&1 | grep -q "looks like a placeholder"; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi
  seed_env >/dev/null
}

t_bootstrap() {
  say "TEST: full bootstrap on a bare box (installs everything; this is the slow one)"
  local t0; t0=$(date +%s)
  if docker exec -e NO_COLOR=1 "$NAME" bash -lc \
       'cd /root/code/orbit && ops/orbit.sh bootstrap --yes --resume 2>&1' | tee /tmp/orbit-bootstrap.log; then
    ok "bootstrap exited 0 after $(( $(date +%s) - t0 ))s"; PASS=$((PASS+1))
  else
    bad "bootstrap FAILED after $(( $(date +%s) - t0 ))s"; FAIL=$((FAIL+1))
    tail -40 /tmp/orbit-bootstrap.log
    return 1
  fi

  LABEL="sign-off reports READY";            check grep -q "ORBIT BRAIN — READY" /tmp/orbit-bootstrap.log
  LABEL="test gate ran and passed";          check grep -qE "tests +[0-9]+ passed|typecheck clean" /tmp/orbit-bootstrap.log
  LABEL="port table printed";                check grep -q "OPEN THESE PORTS" /tmp/orbit-bootstrap.log
  LABEL="UDP/WebRTC warning present";        check grep -q "fails SILENTLY" /tmp/orbit-bootstrap.log
  LABEL="known limitations printed";         check grep -q "KNOWN LIMITATIONS" /tmp/orbit-bootstrap.log
  LABEL="brain answers /api/bots";           check docker exec "$NAME" curl -fsS -m 10 http://127.0.0.1:8099/api/bots
  LABEL="stt sidecar answers /health";       check docker exec "$NAME" curl -fsS -m 10 http://127.0.0.1:8078/health
}

t_verify() {
  say "TEST: verify passes against the running box"
  LABEL="verify exits 0"
  if box_rc "ops/orbit.sh verify > /tmp/v.log 2>&1"; then docker exec "$NAME" cat /tmp/v.log > /tmp/orbit-verify.log 2>/dev/null
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); tail -30 /tmp/orbit-verify.log; fi
  LABEL="end-to-end STT transcribed the probe";  check grep -q "transcribed →" /tmp/orbit-verify.log
  LABEL="WS hub handshake succeeded";            check grep -q "hello → welcome" /tmp/orbit-verify.log
  LABEL="ALL CHECKS PASSED";                     check grep -q "ALL CHECKS PASSED" /tmp/orbit-verify.log
}

t_idempotence() {
  say "TEST: re-running bootstrap is a safe, fast no-op"
  local t0; t0=$(date +%s)
  LABEL="second bootstrap exits 0"
  if box_rc "ops/orbit.sh bootstrap --yes --resume > /tmp/o.log 2>&1"; then docker exec "$NAME" cat /tmp/o.log > /tmp/orbit-boot2.log 2>/dev/null
    local d=$(( $(date +%s) - t0 ))
    ok "$LABEL (${d}s)"; PASS=$((PASS+1))
    LABEL="second run skipped completed stages"; check grep -q "already done" /tmp/orbit-boot2.log
    [ "$d" -lt 180 ] && ok "  and it was fast (${d}s)" || warn "  second run took ${d}s — slower than expected"
  else
    bad "$LABEL"; FAIL=$((FAIL+1)); tail -30 /tmp/orbit-boot2.log
  fi
  LABEL="services still healthy after re-run"; check docker exec "$NAME" curl -fsS -m 10 http://127.0.0.1:8099/api/bots
}

t_faults() {
  say "TEST: fault injection + recovery"

  LABEL="a failing test BLOCKS the update and leaves the old build serving"
  # Written with `docker cp`, NOT a quoted heredoc through `bash -lc`: the nested
  # quotes were mangled in transit, the file was never created, and the test then
  # "passed nothing" while reporting a failure. A fault-injection test that fails to
  # inject its fault is worse than no test — so assert the file really landed.
  local ft=/tmp/injected.test.ts
  printf "%s\n" "import { test } from 'node:test';" \
    "test('deliberate failure', () => { throw new Error('injected'); });" > "$ft"
  docker exec "$NAME" mkdir -p /root/code/orbit/brain/server/src/__faulttest__
  docker cp "$ft" "$NAME:/root/code/orbit/brain/server/src/__faulttest__/injected.test.ts" >/dev/null
  if ! docker exec "$NAME" test -s /root/code/orbit/brain/server/src/__faulttest__/injected.test.ts; then
    bad "$LABEL — could not inject the failing test (harness bug)"; FAIL=$((FAIL+1)); return
  fi
  local before; before=$(docker exec "$NAME" curl -fsS -m 10 http://127.0.0.1:8099/api/bots 2>/dev/null | head -c 20)
  # --resume, and drop ONLY the tests stamp: a bare `bootstrap --yes` re-runs stage 2,
  # which in this container has no origin to fetch from, so it would die before ever
  # reaching the gate we are trying to test.
  docker exec "$NAME" rm -f /var/lib/orbit/stamps/tests.done
  if box "ops/orbit.sh bootstrap --yes --resume" | grep -q "TESTS FAILED"; then
    ok "$LABEL — bootstrap refused"; PASS=$((PASS+1))
  else bad "$LABEL"; FAIL=$((FAIL+1)); fi
  LABEL="the previously-running Brain was left untouched"
  if [ -n "$before" ] && docker exec "$NAME" curl -fsS -m 10 http://127.0.0.1:8099/api/bots >/dev/null 2>&1; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi
  box_q "rm -rf brain/server/src/__faulttest__"

  LABEL="interrupted install resumes instead of restarting from zero"
  box_q "rm -f /var/lib/orbit/stamps/node.done && rm -rf brain/web/dist"
  if box_rc "ops/orbit.sh bootstrap --yes --resume > /tmp/o.log 2>&1"; then docker exec "$NAME" cat /tmp/o.log > /tmp/orbit-resume.log 2>/dev/null
    ok "$LABEL"; PASS=$((PASS+1))
    LABEL="  earlier stages were skipped on resume"; check grep -q "already done" /tmp/orbit-resume.log
  else bad "$LABEL"; FAIL=$((FAIL+1)); tail -25 /tmp/orbit-resume.log; fi

  LABEL="a crashed service is detected by verify"
  box_q "kill -9 \$(cat /run/orbit/brain.pid) 2>/dev/null" || true
  sleep 2
  if box_rc "ops/orbit.sh verify"; then
    bad "$LABEL — verify wrongly reported healthy"; FAIL=$((FAIL+1))
  else ok "$LABEL"; PASS=$((PASS+1)); fi

  LABEL="bootstrap --resume brings the killed service back"
  box_q "rm -f /var/lib/orbit/stamps/services.done /var/lib/orbit/stamps/health.done"
  if box_rc "ops/orbit.sh bootstrap --yes --resume > /tmp/o.log 2>&1"; then docker exec "$NAME" cat /tmp/o.log > /tmp/orbit-recover.log 2>/dev/null
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); tail -25 /tmp/orbit-recover.log; fi
}

t_reset() {
  say "TEST: reset gives a genuine clean slate, and bootstrap works again after it"
  LABEL="reset exits 0"
  if box_rc "ops/orbit.sh reset --yes > /tmp/r.log 2>&1"; then docker exec "$NAME" cat /tmp/r.log > /tmp/orbit-reset.log 2>/dev/null; ok "$LABEL"; PASS=$((PASS+1))
  else bad "$LABEL"; FAIL=$((FAIL+1)); tail -20 /tmp/orbit-reset.log; fi

  LABEL="node_modules removed";  check docker exec "$NAME" sh -c '[ ! -d /root/code/orbit/brain/node_modules ]'
  LABEL="stamps cleared";        check docker exec "$NAME" sh -c '[ ! -d /var/lib/orbit/stamps ] || [ -z "$(ls -A /var/lib/orbit/stamps 2>/dev/null)" ]'
  LABEL="brain/.env PRESERVED";  check docker exec "$NAME" sh -c '[ -f /root/code/orbit/brain/.env ]'
  LABEL="services stopped";      check sh -c "! docker exec $NAME curl -fsS -m 5 http://127.0.0.1:8099/api/bots >/dev/null 2>&1"

  say "TEST: bootstrap from the clean slate (the 'blow it away and start again' path)"
  docker exec "$NAME" sh -c 'mkdir -p /var/lib/orbit/stamps && echo pre-seeded > /var/lib/orbit/stamps/repo.done'
  LABEL="re-bootstrap after reset exits 0"
  if box_rc "ops/orbit.sh bootstrap --yes --resume > /tmp/rb.log 2>&1"; then docker exec "$NAME" cat /tmp/rb.log > /tmp/orbit-reboot.log 2>/dev/null
    ok "$LABEL"; PASS=$((PASS+1))
    LABEL="  and reaches READY"; check grep -q "ORBIT BRAIN — READY" /tmp/orbit-reboot.log
  else bad "$LABEL"; FAIL=$((FAIL+1)); tail -30 /tmp/orbit-reboot.log; fi
}

t_firewall() {
  say "TEST: firewall subcommand"
  LABEL="refuses to suggest 0.0.0.0/0 for the unauthenticated port"
  if box "ops/orbit.sh firewall" 2>&1 | grep -q "refusing to suggest"; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi
  LABEL="emits ufw rules for an explicit allowlist"
  if box "ops/orbit.sh firewall --allow 203.0.113.7/32" 2>&1 | grep -q "ufw allow from 203.0.113.7/32 to any port 40000:40100 proto udp"; then
    ok "$LABEL"; PASS=$((PASS+1)); else bad "$LABEL"; FAIL=$((FAIL+1)); fi
}

summary() {
  printf '\n%s══ RESULT ══%s\n' "$C_B" "$C_0"
  printf '  passed %s%d%s   failed %s%d%s\n' "$C_OK" "$PASS" "$C_0" "$( [ "$FAIL" -gt 0 ] && echo "$C_ER" || echo "$C_0")" "$FAIL" "$C_0"
  [ "$FAIL" -eq 0 ] && ok "ALL TESTS PASSED" || bad "$FAIL test(s) failed"
  echo
  [ "$FAIL" -eq 0 ]
}

# ── main ─────────────────────────────────────────────────────────────────────

case "$MODE" in
  clean)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker rmi -f "$IMAGE" >/dev/null 2>&1 || true
    KEEP=1; ok "container + image removed"; exit 0 ;;
  shell)
    build_image; start_box; seed_env; KEEP=1
    warn "entering the box — run: ops/orbit.sh bootstrap --yes --resume"
    docker exec -it "$NAME" bash -lc 'cd /root/code/orbit && exec bash'; exit 0 ;;
  bootstrap)
    build_image; start_box; seed_env; t_bootstrap && t_verify; summary ;;
  faults)
    build_image; start_box; seed_env; t_preflight_guard; t_bootstrap && t_faults; summary ;;
  all)
    build_image; start_box; seed_env
    t_preflight_guard
    t_firewall
    if t_bootstrap; then t_verify; t_idempotence; t_faults; t_reset; fi
    summary ;;
  *) bad "unknown mode: $MODE"; sed -n '3,12p' "$0"; exit 2 ;;
esac
