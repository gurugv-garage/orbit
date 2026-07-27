#!/usr/bin/env bash
# orbit.sh — stand up, verify, update, and tear down an orbit Brain on a box.
#
#   ops/orbit.sh bootstrap [flags]   fresh box → built, tested, running, signed off
#   ops/orbit.sh verify              read-only health check (exit≠0 on any failure)
#   ops/orbit.sh update [--rollback] pull + rebuild + TEST + restart (tests gate it)
#   ops/orbit.sh reset [--hard]      clean slate so bootstrap can start again
#   ops/orbit.sh firewall [--apply]  which ports to open, and why
#   ops/orbit.sh remote <cmd>        run any of the above on a VM over SSH
#
# `bootstrap` runs ON the target box and is self-contained: given git + network +
# a brain/.env, it needs nothing from your laptop. `remote` is the thin wrapper
# that ships .env over SSH and invokes it there.
#
# Design notes:
#  · Every stage is idempotent and stamped. A failed run is resumable
#    (--resume) or fully resettable (`reset`). Re-running is always safe.
#  · Tests GATE the sign-off. "Provisioned" must mean "verified", not "installed".
#  · Services run under systemd on a real VM, or as plain background processes in
#    a container (auto-detected) — so this same script is what gets tested.
#
# See ops/README.md and docs/operations/remote-deployment.md.

set -euo pipefail

# ══ config (override any of these via the environment) ═══════════════════════

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BRAIN_DIR="$REPO_DIR/brain"
SIDECAR_DIR="$REPO_DIR/models/perception-sidecar"
VENV_DIR="$SIDECAR_DIR/.venv-fw"
VISION_VENV="$SIDECAR_DIR/.venv-vision"

GIT_REMOTE="${GIT_REMOTE:-git@github.com:gurugv-garage/orbit.git}"
GIT_BRANCH="${GIT_BRANCH:-main}"

BRAIN_PORT="${BRAIN_PORT:-${PORT:-8099}}"
STT_PORT="${STT_PORT:-8078}"
VISION_PORT="${VISION_PORT:-8080}"
# Whisper size for the Linux sidecar. small.en is the tested default (~500MB, int8 CPU);
# base.en is ~4x smaller/faster if the box is tight, medium.en more accurate and slower.
STT_MODEL="${STT_MODEL:-small.en}"
# Speaker-embedding model for voice fingerprinting (sherpa-onnx TitaNet, CPU ONNX).
# Committed in the repo; engine-independent (works with whisper or parakeet).
EMBED_MODEL="${EMBED_MODEL:-nemo_en_titanet_small.onnx}"
ICE_RANGE="${ICE_PORT_RANGE:-40000-40100}"
STUN="${STUN_URL:-stun:stun.l.google.com:19302}"

STATE_DIR="${STATE_DIR:-/var/lib/orbit}"
LOG_DIR="${LOG_DIR:-/var/log/orbit}"
STAMPS="$STATE_DIR/stamps"
RUN_DIR="${RUN_DIR:-/run/orbit}"          # pidfiles when systemd is absent

# Minimum viable box. Enforced by preflight; see ops/README.md for the table.
MIN_RAM_MB=${MIN_RAM_MB:-3500}
MIN_DISK_GB=${MIN_DISK_GB:-15}
MIN_CPU=${MIN_CPU:-2}

# ══ output helpers ═══════════════════════════════════════════════════════════

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_HD=$'\033[1;36m'; C_OK=$'\033[32m'; C_WA=$'\033[33m'; C_ER=$'\033[31m'
  C_DIM=$'\033[2m'; C_B=$'\033[1m'; C_0=$'\033[0m'
else
  C_HD=''; C_OK=''; C_WA=''; C_ER=''; C_DIM=''; C_B=''; C_0=''
fi

say()  { printf '\n%s== %s ==%s\n' "$C_HD" "$*" "$C_0"; }
ok()   { printf '  %s✓%s %s\n' "$C_OK" "$C_0" "$*"; }
warn() { printf '  %s!%s %s\n' "$C_WA" "$C_0" "$*"; }
fail() { printf '  %s✗%s %s\n' "$C_ER" "$C_0" "$*" >&2; }
info() { printf '    %s%s%s\n' "$C_DIM" "$*" "$C_0"; }
die()  { fail "$*"; exit 1; }

# Warnings accumulate and are replayed in the sign-off — a warning scrolled past
# during a 10-minute install is a warning nobody read.
WARNINGS=()
note_warn() { WARNINGS+=("$*"); warn "$*"; }

# ══ small utilities ══════════════════════════════════════════════════════════

have() { command -v "$1" >/dev/null 2>&1; }

# Retry with backoff. Transient apt/pip/npm network failures are THE most common
# reason a provision run dies, and they almost always succeed on a second try.
retry() {
  local tries=$1 delay=$2; shift 2
  local n=1
  until "$@"; do
    if [ "$n" -ge "$tries" ]; then return 1; fi
    warn "attempt $n/$tries failed — retrying in ${delay}s: $*"
    sleep "$delay"; n=$((n+1)); delay=$((delay*2))
  done
}

as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi; }

# systemd present AND usable (a Docker container has neither, by default).
has_systemd() { [ -d /run/systemd/system ] && have systemctl; }

# ── stage stamps: the resume/idempotence spine ───────────────────────────────
stamped()   { [ -f "$STAMPS/$1.done" ]; }
stamp()     { as_root mkdir -p "$STAMPS"; echo "$(date -u +%FT%TZ)" | as_root tee "$STAMPS/$1.done" >/dev/null; }
unstamp()   { as_root rm -f "$STAMPS/$1.done"; }

# Run a stage unless it is already stamped (and --resume was passed).
# Usage: stage <name> <description>
stage() {
  STAGE_NAME=$1; STAGE_DESC=$2
  if [ "${RESUME:-0}" = 1 ] && stamped "$STAGE_NAME"; then
    say "$STAGE_DESC"; ok "already done (--resume) — skipping"
    return 1
  fi
  say "$STAGE_DESC"
  return 0
}

# ── .env read/write ──────────────────────────────────────────────────────────
env_get() { [ -f "$BRAIN_DIR/.env" ] && sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$BRAIN_DIR/.env" | head -1 || true; }

# Append KEY=VALUE only if KEY is absent — never clobber an operator's choice.
env_ensure() {
  local k=$1 v=$2
  grep -qE "^[[:space:]]*$k[[:space:]]*=" "$BRAIN_DIR/.env" 2>/dev/null && return 0
  printf '%s=%s\n' "$k" "$v" >> "$BRAIN_DIR/.env"
  info "set $k=$v"
}

# ── service control: systemd on a VM, plain processes in a container ─────────
# Keeping both behind one interface is what lets the Docker test exercise the
# real script rather than a stripped-down cousin of it.

svc_start_all() {
  if has_systemd; then
    as_root systemctl daemon-reload
    as_root systemctl enable --now orbit-stt brain
  else
    as_root mkdir -p "$RUN_DIR" "$LOG_DIR"
    _bg_start orbit-stt "$SIDECAR_DIR" \
      "$VENV_DIR/bin/python sidecar_fw.py --port $STT_PORT --model $STT_MODEL --device cpu --compute-type int8 --embed-model $EMBED_MODEL"
    _bg_start brain "$BRAIN_DIR" "npm run start"
  fi
}

svc_stop_all() {
  if has_systemd; then
    as_root systemctl disable --now brain orbit-stt 2>/dev/null || true
  else
    _bg_stop brain; _bg_stop orbit-stt
  fi
}

svc_restart_all() {
  if has_systemd; then as_root systemctl restart orbit-stt brain
  else _bg_stop brain; _bg_stop orbit-stt; svc_start_all; fi
}

svc_active() {   # svc_active <name>
  if has_systemd; then
    systemctl is-active --quiet "$1"
  else
    # A live PID is necessary but NOT sufficient — the process can be alive and
    # not serving. Require the port too, so a wedged service reads as down.
    local p="$RUN_DIR/$1.pid"
    [ -f "$p" ] || return 1
    kill -0 "$(cat "$p")" 2>/dev/null || return 1
    case "$1" in
      brain)     curl -fsS -m 5 "http://127.0.0.1:$BRAIN_PORT/api/bots" >/dev/null 2>&1 ;;
      orbit-stt) curl -fsS -m 5 "http://127.0.0.1:$STT_PORT/health"     >/dev/null 2>&1 ;;
      *) return 0 ;;
    esac
  fi
}

svc_enabled() {
  if has_systemd; then systemctl is-enabled --quiet "$1"; else svc_active "$1"; fi
}

svc_logs() {     # svc_logs <name> [lines]
  if has_systemd; then as_root journalctl -u "$1" -n "${2:-40}" --no-pager 2>/dev/null || true
  else tail -n "${2:-40}" "$LOG_DIR/$1.log" 2>/dev/null || true; fi
}

_bg_start() {    # _bg_start <name> <cwd> <command>
  local name=$1 cwd=$2 cmd=$3
  _bg_stop "$name"
  # main.ts exits when stdin closes and it is not a TTY (the dev-tree backstop),
  # so a detached launch dies instantly with "parent-exit — shutting down".
  # Holding stdin open is the documented workaround (perception-runbook §2b).
  #
  # Two traps to avoid here, both of which produce a pidfile that points at the
  # WRONG process — and a wrong pidfile means killing the service silently fails
  # and every health check reports a false green:
  #   · piping (`tail -f /dev/null | cmd`) records the pipeline wrapper;
  #   · `... &` + `$!` from inside a function records this script's own subshell.
  # So the child writes its OWN pid ($$ after setsid, before exec) and a FIFO
  # holds stdin open — main.ts exits on stdin close when not a TTY.
  local fifo="$RUN_DIR/$name.stdin" pidf="$RUN_DIR/$name.pid"
  as_root rm -f "$fifo"; as_root mkfifo "$fifo"
  as_root sh -c "exec sleep infinity > '$fifo'" >/dev/null 2>&1 &   # holds the write end
  as_root env -C "$cwd" NODE_ENV=production setsid sh -c \
    "echo \$\$ > '$pidf'; exec $cmd >> '$LOG_DIR/$name.log' 2>&1 < '$fifo'" >/dev/null 2>&1 &

  # Wait for the child to publish its pid rather than assuming it is instant.
  local i=0
  while [ "$i" -lt 50 ] && [ ! -s "$pidf" ]; do i=$((i+1)); sleep 0.1; done
  info "$name started (pid $(cat "$pidf" 2>/dev/null || echo '?'), log $LOG_DIR/$name.log)"
}

_bg_stop() {
  local p="$RUN_DIR/$1.pid"
  [ -f "$p" ] || return 0
  local pid; pid=$(cat "$p")
  # Kill the process group so spawned children don't orphan (the KillMode=
  # control-group equivalent).
  kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  sleep 1; kill -9 "$pid" 2>/dev/null || true
  as_root rm -f "$p"
}

# Poll a URL until it answers, rather than sleeping a guessed interval.
wait_http() {   # wait_http <url> <seconds> [label]
  local url=$1 secs=$2 label=${3:-$1} i=0
  while [ "$i" -lt "$secs" ]; do
    curl -fsS -m 3 "$url" >/dev/null 2>&1 && return 0
    i=$((i+1)); sleep 1
  done
  fail "timed out after ${secs}s waiting for $label"
  return 1
}

# ══════════════════════════════════════════════════════════════════════════════
#  bootstrap
# ══════════════════════════════════════════════════════════════════════════════

usage_bootstrap() {
  cat <<'EOF'
ops/orbit.sh bootstrap [flags]

  --with-android     also install JDK 17 + Android SDK and build the phone app
  --with-firmware    also install PlatformIO and build the ESP32 firmware
  --skip-tests       skip the typecheck+test gate (NOT recommended — the gate is
                     what makes the sign-off mean anything)
  --resume           skip stages already completed in a previous run
  --no-services      build and test only; do not start anything
  --yes              unattended (no prompts)
EOF
}

cmd_bootstrap() {
  local WITH_ANDROID=0 WITH_FIRMWARE=0 SKIP_TESTS=0 NO_SERVICES=0
  RESUME=0; ASSUME_YES=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --with-android)  WITH_ANDROID=1 ;;
      --with-firmware) WITH_FIRMWARE=1 ;;
      --skip-tests)    SKIP_TESTS=1 ;;
      --resume)        RESUME=1 ;;
      --no-services)   NO_SERVICES=1 ;;
      --yes|-y)        ASSUME_YES=1 ;;
      -h|--help)       usage_bootstrap; return 0 ;;
      *) die "unknown flag: $1  (see --help)" ;;
    esac
    shift
  done

  local T0; T0=$(date +%s)
  as_root mkdir -p "$STATE_DIR" "$LOG_DIR" "$STAMPS" "$RUN_DIR"
  as_root chmod 755 "$LOG_DIR"

  printf '\n%sorbit — bootstrap%s  %s\n' "$C_B" "$C_0" "$(date -u +%FT%TZ)"
  info "repo $REPO_DIR"
  info "mode $(has_systemd && echo 'systemd' || echo 'container (no systemd — plain processes)')"

  st_preflight "$WITH_ANDROID"
  st_toolchain
  st_repo
  st_secrets
  st_node_deps
  st_stt
  # Written as explicit if-blocks rather than `cond && stage || true`: under
  # `set -e` that idiom silently runs the WRONG branch if the middle command
  # returns non-zero, which for a test gate would be a dangerous failure mode.
  st_vision   # always: verifies the configured engine actually works on this box
  if [ "$SKIP_TESTS" = 1 ]; then
    note_warn "test gate SKIPPED (--skip-tests) — this build is UNVERIFIED"
  else
    st_test_gate
  fi
  if [ "$NO_SERVICES" = 1 ]; then
    note_warn "services not started (--no-services)"
  else
    st_services
    st_health
  fi
  if [ "$WITH_ANDROID" = 1 ]; then st_android; fi
  if [ "$WITH_FIRMWARE" = 1 ]; then st_firmware; fi

  signoff "$T0" "$WITH_ANDROID" "$WITH_FIRMWARE" "$SKIP_TESTS" "$NO_SERVICES"
}

# ── stage 0: preflight ───────────────────────────────────────────────────────
# Deliberately validates BEFORE touching the box, so an undersized machine fails
# in two seconds rather than twelve minutes into an npm install.
st_preflight() {
  local want_android=$1
  stage preflight "0/10  Preflight — is this machine capable?" || return 0
  local bad=0

  # OS
  if [ -r /etc/os-release ]; then
    . /etc/os-release
    info "os: ${PRETTY_NAME:-unknown}"
    case "${ID:-}" in
      ubuntu) [ "${VERSION_ID:-}" = "24.04" ] || note_warn "tested on Ubuntu 24.04; found ${VERSION_ID:-?} — apt package names may differ" ;;
      debian) note_warn "Debian detected — supported on a best-effort basis (Ubuntu 24.04 is the tested target)" ;;
      *) note_warn "untested distro '${ID:-?}' — expect apt/package divergence" ;;
    esac
  else
    note_warn "no /etc/os-release — cannot identify the distro"
  fi

  # Arch: arm64 works but has thinner prebuilt coverage for tfjs-node/onnxruntime.
  local arch; arch=$(uname -m)
  case "$arch" in
    x86_64|amd64) ok "arch $arch" ;;
    aarch64|arm64) note_warn "arch $arch — native prebuilds (tfjs-node, onnxruntime) are thinner than x86_64; a source build may be needed" ;;
    *) note_warn "arch $arch is unsupported — expect native module failures" ;;
  esac

  # CPU / RAM / disk
  local cpus ram_mb disk_gb
  cpus=$(nproc 2>/dev/null || echo 1)
  ram_mb=$(awk '/MemTotal/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)
  disk_gb=$(df -BG --output=avail "$REPO_DIR" 2>/dev/null | tail -1 | tr -dc '0-9' || echo 0)

  if [ "$cpus" -ge "$MIN_CPU" ]; then ok "cpu ${cpus} vCPU"; else fail "cpu ${cpus} vCPU — need ≥${MIN_CPU}"; bad=1; fi
  if [ "$ram_mb" -ge "$MIN_RAM_MB" ]; then ok "ram ${ram_mb} MB"; else fail "ram ${ram_mb} MB — need ≥${MIN_RAM_MB} MB"; bad=1; fi
  if [ "${disk_gb:-0}" -ge "$MIN_DISK_GB" ]; then ok "disk ${disk_gb} GB free"; else fail "disk ${disk_gb:-?} GB free — need ≥${MIN_DISK_GB} GB"; bad=1; fi

  # Opt-in stages have their own, much higher, bar. Refuse EARLY with the
  # measured reason rather than installing 10GB of torch that will be too slow.
  if [ "$want_android" = 1 ] && [ "$ram_mb" -lt 7500 ]; then
    note_warn "--with-android on ${ram_mb}MB: the Gradle daemon requests -Xmx4g and may OOM (8GB+ recommended)"
  fi

  # Required commands
  for c in git curl; do
    if have "$c"; then ok "$c present"; else fail "$c missing — install it first (apt-get install -y $c)"; bad=1; fi
  done

  # Network: check what we actually depend on, by name, so DNS/proxy/egress
  # problems surface here instead of as a confusing npm error later.
  for host in github.com registry.npmjs.org; do
    if curl -fsS -m 8 -o /dev/null "https://$host" 2>/dev/null; then ok "reach $host"
    else fail "cannot reach https://$host — check egress/DNS/proxy"; bad=1; fi
  done
  if curl -fsS -m 8 -o /dev/null https://huggingface.co 2>/dev/null; then ok "reach huggingface.co"
  else note_warn "cannot reach huggingface.co — the STT model download will fail"; fi

  [ "$bad" = 0 ] || { echo; die "preflight failed — nothing was changed on this machine. Fix the items above and re-run."; }
  stamp preflight
}

# ── stage 1: system toolchain ────────────────────────────────────────────────
st_toolchain() {
  stage toolchain "1/10  System packages (Node 22, ffmpeg, python3-venv, build tools)" || return 0
  export DEBIAN_FRONTEND=noninteractive

  retry 3 5 as_root apt-get update -qq || die "apt-get update failed after retries — check network/mirrors"

  # espeak-ng is a real dependency of `verify` (it synthesises the audio for the
  # end-to-end STT round-trip), not decoration.
  # Output goes to a log rather than /dev/null so a failure is diagnosable.
  if ! retry 3 5 as_root apt-get install -y -qq \
       ca-certificates curl git ffmpeg python3-pip python3-venv build-essential \
       espeak-ng lsof iproute2 > "$LOG_DIR/apt.log" 2>&1; then
    tail -20 "$LOG_DIR/apt.log" | sed 's/^/    /'
    die "apt-get install failed after retries — see $LOG_DIR/apt.log"
  fi
  ok "base packages"

  # Note the `|| true`: with `set -e`, a bare `have node && ...` would abort the
  # whole function on a box that simply has no node yet — which is every fresh box.
  local nodemaj=0
  if have node; then nodemaj=$(node -v | sed 's/^v//' | cut -d. -f1) || nodemaj=0; fi
  if [ "${nodemaj:-0}" -lt 22 ]; then
    info "installing Node 22 (found ${nodemaj:-none}, need ≥22)"
    local setup=/tmp/nodesource-setup.sh
    retry 3 5 curl -fsSL -o "$setup" https://deb.nodesource.com/setup_22.x || die "could not download the nodesource setup script"
    as_root bash "$setup" >/dev/null 2>&1 || die "nodesource setup failed"
    rm -f "$setup"
    retry 3 5 as_root apt-get install -y -qq nodejs >/dev/null || die "node install failed"
  fi
  ok "node $(node -v) / npm $(npm -v)"
  ok "ffmpeg $(ffmpeg -version 2>/dev/null | head -1 | cut -d' ' -f3)"
  stamp toolchain
}

# ── stage 2: repo ────────────────────────────────────────────────────────────
st_repo() {
  stage repo "2/10  Repository at $REPO_DIR" || return 0
  if [ -d "$REPO_DIR/.git" ]; then
    # Hard reset, not `pull --ff-only`. This box is disposable and must track
    # git exactly; local drift must never be able to block a deploy.
    git -C "$REPO_DIR" fetch --prune origin || die "git fetch failed — check the deploy key"
    if ! git -C "$REPO_DIR" rev-parse --verify "origin/$GIT_BRANCH" >/dev/null 2>&1; then
      die "branch origin/$GIT_BRANCH does not exist on the remote"
    fi
    local dirty; dirty=$(git -C "$REPO_DIR" status --porcelain | wc -l | tr -d ' ')
    [ "$dirty" != "0" ] && note_warn "discarding $dirty local change(s) — this box tracks origin/$GIT_BRANCH"
    git -C "$REPO_DIR" reset --hard "origin/$GIT_BRANCH" >/dev/null
    git -C "$REPO_DIR" clean -fdx -e brain/.env -e '*.venv*' -e brain/.data >/dev/null 2>&1 || true
  elif [ -d "$REPO_DIR" ] && [ -n "$(ls -A "$REPO_DIR" 2>/dev/null)" ]; then
    # The directory exists with content but is NOT a git checkout — e.g. the tree was
    # seeded by scp/rsync/docker-cp, or a previous clone was interrupted. `git clone`
    # refuses a non-empty target, so bootstrap would die here on every run. Adopt the
    # tree instead: init + fetch + hard-reset gives exactly the same end state as a
    # clone, without discarding a working directory the operator may have put there.
    note_warn "$REPO_DIR exists but is not a git checkout — adopting it (init + reset to origin/$GIT_BRANCH)"
    git -C "$REPO_DIR" init -q 2>/dev/null || die "git init failed in $REPO_DIR"
    git -C "$REPO_DIR" remote add origin "$GIT_REMOTE" 2>/dev/null \
      || git -C "$REPO_DIR" remote set-url origin "$GIT_REMOTE"
    if ! git -C "$REPO_DIR" fetch --depth 1 origin "$GIT_BRANCH"; then
      fail "cannot fetch $GIT_REMOTE — this box needs read access"
      info "  · add this box's SSH pubkey (~/.ssh/id_ed25519.pub) as a GitHub deploy key, or"
      info "  · use an HTTPS remote with a token:  GIT_REMOTE=https://<token>@github.com/<org>/orbit.git"
      exit 1
    fi
    git -C "$REPO_DIR" reset --hard FETCH_HEAD >/dev/null || die "reset to FETCH_HEAD failed"
  else
    mkdir -p "$(dirname "$REPO_DIR")"
    if ! git clone --branch "$GIT_BRANCH" "$GIT_REMOTE" "$REPO_DIR"; then
      fail "clone failed: $GIT_REMOTE"
      info "This box needs read access. Either:"
      info "  · add this box's SSH pubkey (~/.ssh/id_ed25519.pub) as a GitHub deploy key, or"
      info "  · use an HTTPS remote with a token:  GIT_REMOTE=https://<token>@github.com/<org>/orbit.git"
      exit 1
    fi
  fi
  ok "HEAD $(git -C "$REPO_DIR" log --oneline -1)"
  stamp repo
}

# ── stage 3: secrets ─────────────────────────────────────────────────────────
# Operator-supplied; never generated, never in git. Validated hard, because a
# bad key here surfaces much later as a confusing runtime failure.
st_secrets() {
  stage secrets "3/10  Secrets + environment ($BRAIN_DIR/.env)" || return 0
  if [ ! -f "$BRAIN_DIR/.env" ]; then
    fail "no $BRAIN_DIR/.env"
    info "Secrets never travel via git. Provide it, then re-run:"
    info "  · from your laptop:  ops/orbit.sh remote bootstrap   (ships .env for you)"
    info "  · or by hand:        cp brain/.env.example brain/.env  &&  \$EDITOR brain/.env"
    exit 1
  fi

  local key; key=$(env_get GEMINI_API_KEY)
  if [ -z "$key" ]; then
    fail "GEMINI_API_KEY is empty in $BRAIN_DIR/.env"
    info "The Brain boots without it, but every turn fails at call time."
    info "Get one at https://aistudio.google.com/apikey — see brain/.env.example"
    exit 1
  fi
  case "$key" in
    *your*|*xxx*|*XXX*|*changeme*|*REPLACE*|*'<'*) die "GEMINI_API_KEY looks like a placeholder ('$key') — set a real key" ;;
  esac
  [ "${#key}" -ge 20 ] || note_warn "GEMINI_API_KEY is only ${#key} chars — unusually short, check it"
  ok "GEMINI_API_KEY present (${#key} chars)"

  # Ensure the VM-critical values exist without overwriting operator choices.
  env_ensure HOST 0.0.0.0
  env_ensure PORT "$BRAIN_PORT"
  env_ensure PERCEPTION_SIDECAR_URL "http://127.0.0.1:$STT_PORT"
  env_ensure STUN_URL "$STUN"
  env_ensure ICE_PORT_RANGE "$ICE_RANGE"
  env_ensure ADDRESSED_CLASSIFIER 0     # MLX-only; stop it retrying on Linux

  # WebRTC sanity — the failure mode here is silence, so warn loudly.
  local r; r=$(env_get ICE_PORT_RANGE)
  local lo=${r%%-*} hi=${r##*-}
  if [ -n "$lo" ] && [ -n "$hi" ] && [ "$((hi-lo))" -lt 20 ]; then
    note_warn "ICE_PORT_RANGE=$r gives only $((hi-lo+1)) ports — one UDP port is used per peer connection (bot + each browser viewer)"
  fi
  [ -n "$(env_get STUN_URL)" ] || note_warn "STUN_URL is empty — behind cloud NAT, live A/V will fail SILENTLY"

  chmod 600 "$BRAIN_DIR/.env"
  ok ".env validated (chmod 600, $(grep -cE '^[A-Za-z_]+=' "$BRAIN_DIR/.env") keys)"
  stamp secrets
}

# ── stage 4: node dependencies + web build ───────────────────────────────────
st_node_deps() {
  stage node "4/10  npm install + web build" || return 0
  cd "$BRAIN_DIR"

  # NEVER --omit=dev: `npm run start` is `tsx src/main.ts`, and tsx/typescript
  # are devDependencies. Omitting them produces a box that installs cleanly and
  # then cannot start.
  # `npm ci` is preferred (exact, reproducible), but it hard-fails when the
  # lockfile is out of sync with package.json — e.g. a workspace rename that
  # never regenerated the lock. That must not be able to block a deploy, so fall
  # back to `npm install` and say so loudly rather than dying.
  _npm_ci()      { npm ci --no-audit --no-fund > "$LOG_DIR/npm.log" 2>&1; }
  _npm_install() { npm install --no-audit --no-fund > "$LOG_DIR/npm.log" 2>&1; }

  local installed=0
  if [ -f package-lock.json ]; then
    if retry 2 5 _npm_ci; then
      installed=1; ok "dependencies installed (npm ci — exact lockfile)"
    elif grep -q 'can only install packages when your package.json and package-lock.json' "$LOG_DIR/npm.log" 2>/dev/null; then
      note_warn "package-lock.json is OUT OF SYNC with package.json — falling back to 'npm install' (versions are resolved fresh, not pinned)"
      info "Fix at the source: run 'npm install --package-lock-only' in brain/ and commit the lockfile."
      grep -E '^npm error (Missing|Invalid)' "$LOG_DIR/npm.log" 2>/dev/null | head -5 | sed 's/^/    /' || true
    else
      note_warn "npm ci failed — wiping node_modules and retrying"
      rm -rf node_modules server/node_modules web/node_modules
    fi
  fi

  if [ "$installed" = 0 ]; then
    if ! retry 2 5 _npm_install; then
      note_warn "npm install failed — wiping node_modules and retrying once"
      rm -rf node_modules server/node_modules web/node_modules
      if ! _npm_install; then
        fail "npm install failed after a clean retry — see $LOG_DIR/npm.log"
        tail -25 "$LOG_DIR/npm.log" | sed 's/^/    /'
        info "Common causes: a native build needs build-essential+python3 (stage 1),"
        info "or node_modules was copied from another OS (tfjs-node ships .dylib on macOS)."
        exit 1
      fi
    fi
    ok "dependencies installed (npm install)"
  fi

  # Native modules are the ones that actually break on a fresh box — prove they
  # LOAD rather than trusting that the install printed no error. tfjs-node in
  # particular installs "successfully" while leaving a binding that cannot
  # dlopen (it fetches an x86_64 prebuilt even on arm64, and its own postinstall
  # swallows the node-pre-gyp failure).
  local nat_bad=0
  for m in better-sqlite3 @tensorflow/tfjs-node onnxruntime-node; do
    if node -e "require('$m')" >/dev/null 2>&1; then
      ok "native ok: $m"
      continue
    fi
    warn "native module '$m' did not load — rebuilding it from source"
    local pkg="$BRAIN_DIR/node_modules/$m"
    if [ -d "$pkg" ] && PATH="$BRAIN_DIR/node_modules/.bin:$PATH" \
         sh -c "cd '$pkg' && node-pre-gyp install --build-from-source" > "$LOG_DIR/native-$(basename "$m").log" 2>&1; then
      :
    else
      (cd "$BRAIN_DIR" && npm rebuild "$m" >> "$LOG_DIR/native-$(basename "$m").log" 2>&1) || true
    fi
    if node -e "require('$m')" >/dev/null 2>&1; then
      ok "native ok: $m (rebuilt from source)"
    else
      fail "native module failed to load even after a source rebuild: $m"
      tail -15 "$LOG_DIR/native-$(basename "$m").log" 2>/dev/null | sed 's/^/    /'
      nat_bad=1
    fi
  done
  if [ "$nat_bad" != 0 ]; then
    info "A source build needs build-essential + python3 (stage 1 installs both)."
    info "On arm64 this is expected extra work; x86_64 usually has a working prebuild."
    exit 1
  fi

  retry 2 5 npm run build >/dev/null || die "web build failed — run 'npm run build' in $BRAIN_DIR to see why"
  ok "web console built"
  stamp node
}

# ── stage 5: STT sidecar ─────────────────────────────────────────────────────
st_stt() {
  # NOT parakeet, though that is the Mac default: `parakeet-mlx` is an Apple-Silicon
  # MLX wheel and cannot run here at all. faster-whisper is the Linux port
  # (models/perception-sidecar/sidecar_fw.py), same /health + /transcribe contract, so
  # the Brain needs no change. It is also the better fit: Whisper exposes avg_logprob /
  # no_speech_prob / compression_ratio, which the hallucination gates in stt-watch.ts
  # read — under parakeet those come back null, so only the repetition-loop check runs.
  stage stt "5/10  STT sidecar (faster-whisper, :$STT_PORT)" || return 0
  [ -f "$SIDECAR_DIR/sidecar_fw.py" ] || die "missing $SIDECAR_DIR/sidecar_fw.py — is that commit pushed to origin/$GIT_BRANCH?"

  [ -d "$VENV_DIR" ] || python3 -m venv "$VENV_DIR" || die "venv creation failed (apt install python3-venv)"
  retry 2 5 "$VENV_DIR/bin/pip" install -q --upgrade pip || note_warn "pip self-upgrade failed (continuing)"
  # From requirements-linux.txt, not an inline list: the versions belong in the repo
  # next to the sidecar, where they are reviewable and pinnable, not buried in a script.
  local REQS="$SIDECAR_DIR/requirements-linux.txt"
  if [ -f "$REQS" ]; then
    retry 3 10 "$VENV_DIR/bin/pip" install -q -r "$REQS" || die "pip install -r requirements-linux.txt failed after retries"
  else
    note_warn "no requirements-linux.txt — falling back to an UNPINNED install"
    retry 3 10 "$VENV_DIR/bin/pip" install -q faster-whisper numpy || die "pip install faster-whisper failed after retries"
  fi
  "$VENV_DIR/bin/python" -c 'import faster_whisper, numpy' || die "faster-whisper imports but is broken"
  ok "faster-whisper installed"

  # Voice fingerprinting (speaker ID) — a SEPARATE sherpa-onnx model, engine-independent
  # and CPU-only. speech-watch.ts asks for it with {"embed": true} on final commits;
  # without it the field is simply absent and the bot silently stops recognising voices.
  # Non-fatal: STT still works, we just say so out loud instead of degrading quietly.
  if retry 2 10 "$VENV_DIR/bin/pip" install -q sherpa-onnx >/dev/null 2>&1 \
     && "$VENV_DIR/bin/python" -c 'import sherpa_onnx' 2>/dev/null; then
    if [ -f "$SIDECAR_DIR/$EMBED_MODEL" ]; then
      ok "voice fingerprinting ready ($EMBED_MODEL)"
    else
      note_warn "sherpa-onnx installed but $EMBED_MODEL is missing — voice fingerprinting OFF (speaker recognition will not work)"
    fi
  else
    note_warn "sherpa-onnx install failed — voice fingerprinting OFF (STT unaffected)"
  fi

  # Pre-download the weights so the first real request isn't a ~460MB stall that
  # looks like a hang.
  info "pre-downloading model '$STT_MODEL' (~500MB on first run)…"
  if retry 2 10 "$VENV_DIR/bin/python" -c "
from faster_whisper import WhisperModel
WhisperModel('$STT_MODEL', device='cpu', compute_type='int8')
print('ok')" >/dev/null 2>&1; then
    ok "model '$STT_MODEL' cached"
  else
    note_warn "model pre-download failed — the sidecar will fetch it on first use (slow first request)"
  fi
  stamp stt
}

# ── stage 6: vision (opt-in) ─────────────────────────────────────────────────
# The shipped Qwen2.5-VL sidecar is Apple-MLX only. This installs a CPU
# equivalent. Never fatal: vision-off is a supported configuration.
# Vision on Linux is no longer a gap: VISION_ENGINE=gemini calls the API in-process,
# so there is nothing to install and no sidecar to run. This stage just verifies the
# engine will actually work on this box, rather than letting it fail silently later —
# a broken vision path looks exactly like a quiet room.
st_vision() {
  stage vision "6/10  Vision engine" || return 0
  local engine; engine=$(env_get VISION_ENGINE); engine=${engine:-gemini}
  local model; model=$(env_get VISION_GEMINI_MODEL); model=${model:-gemini-2.5-flash-lite}

  if [ "$engine" = qwen ]; then
    note_warn "VISION_ENGINE=qwen needs the Apple-MLX sidecar, which does NOT run on Linux — vision will be OFF on this box"
    info "Set VISION_ENGINE=gemini in brain/.env for working vision here."
    stamp vision; return 0
  fi

  local key; key=$(env_get GEMINI_API_KEY)
  if [ -z "$key" ]; then
    note_warn "VISION_ENGINE=gemini but GEMINI_API_KEY is empty — vision falls back to the (absent) sidecar and will be OFF"
    stamp vision; return 0
  fi

  # Prove the exact model answers for THIS key: tiers get retired (2.0-flash-lite
  # already has), and discovering that at runtime means silent blindness.
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 20 \
    "https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}" \
    -H 'content-type: application/json' -d '{"contents":[{"parts":[{"text":"ok"}]}]}' 2>/dev/null || echo 000)
  if [ "$code" = 200 ]; then
    ok "vision engine: gemini · ${model} reachable (no sidecar, no local RAM)"
  else
    note_warn "vision model '${model}' returned HTTP ${code} — vision may be OFF. Check the key, or pick another tier with VISION_GEMINI_MODEL."
  fi
  stamp vision
}

# ── stage 7: the test gate ───────────────────────────────────────────────────
# This is what makes "done" mean something. No services start if this fails.
st_test_gate() {
  stage tests "7/10  Verify the build — typecheck + test suite" || return 0
  cd "$BRAIN_DIR"

  if npm run typecheck > "$LOG_DIR/typecheck.log" 2>&1; then
    ok "typecheck clean"
  else
    fail "typecheck FAILED — see $LOG_DIR/typecheck.log"
    tail -30 "$LOG_DIR/typecheck.log" | sed 's/^/    /'
    exit 1
  fi

  # The suite includes real WebRTC/timing tests that can flake under load on a
  # small or contended box (observed: an SFU fan-out test failing once, then
  # passing on re-run with no code change). A single flake must not block a
  # deploy, but a REPRODUCIBLE failure must — so retry once and only treat a
  # second, consistent failure as real.
  local attempt
  for attempt in 1 2; do
    if npm test --workspace server > "$LOG_DIR/tests.log" 2>&1; then
      # grep exits non-zero when it matches nothing, so guard every extraction.
      TESTS_PASSED=$(grep -oE '^# pass [0-9]+' "$LOG_DIR/tests.log" 2>/dev/null | tail -1 | grep -oE '[0-9]+' || echo '?')
      if [ "$attempt" = 1 ]; then
        ok "tests passed (${TESTS_PASSED})"
      else
        ok "tests passed on retry (${TESTS_PASSED})"
        note_warn "the test suite failed once then passed on retry — a flaky test, not a blocker. First-run failures are in $LOG_DIR/tests-attempt1.log"
      fi
      stamp tests
      return 0
    fi
    if [ "$attempt" = 1 ]; then
      cp "$LOG_DIR/tests.log" "$LOG_DIR/tests-attempt1.log" 2>/dev/null || true
      warn "test suite failed — retrying once to tell a flake from a real failure"
      grep -E '^not ok' "$LOG_DIR/tests.log" 2>/dev/null | head -5 | sed 's/^/    /' || true
    fi
  done

  fail "TESTS FAILED TWICE — refusing to start services on an unverified build"
  grep -E '^not ok|^# fail' "$LOG_DIR/tests.log" 2>/dev/null | head -20 | sed 's/^/    /'
  info "Full log: $LOG_DIR/tests.log (first attempt: $LOG_DIR/tests-attempt1.log)"
  info "To provision anyway (unverified): ops/orbit.sh bootstrap --resume --skip-tests"
  exit 1
  stamp tests
}

# ── stage 8: services ────────────────────────────────────────────────────────
st_services() {
  stage services "8/10  Install + start services" || return 0
  if has_systemd; then
    local user; user=$(id -un)
    for unit in brain orbit-stt; do
      local src="$REPO_DIR/ops/systemd/$unit.service"
      [ -f "$src" ] || die "missing unit file $src"
      sed -e "s|@REPO_DIR@|$REPO_DIR|g" -e "s|@USER@|$user|g" \
          -e "s|@STT_PORT@|$STT_PORT|g" -e "s|@STT_MODEL@|$STT_MODEL|g" \
          -e "s|@EMBED_MODEL@|$EMBED_MODEL|g" \
          "$src" | as_root tee "/etc/systemd/system/$unit.service" >/dev/null
      info "installed /etc/systemd/system/$unit.service"
    done
  else
    warn "no systemd — running services as plain background processes (container mode)"
  fi
  svc_start_all
  ok "services started"
  stamp services
}

# ── stage 9: health ──────────────────────────────────────────────────────────
st_health() {
  stage health "9/10  Health check" || return 0
  wait_http "http://127.0.0.1:$STT_PORT/health" 90 "STT sidecar" || { svc_logs orbit-stt 30; die "STT sidecar never became healthy"; }
  ok "STT sidecar responding"
  wait_http "http://127.0.0.1:$BRAIN_PORT/api/bots" 120 "Brain" || { svc_logs brain 40; die "Brain never became healthy"; }
  ok "Brain responding"
  run_health_checks || die "health checks failed — see above"
  stamp health
}

# ── stage 10: optional builders ──────────────────────────────────────────────
# Failures here are reported, never fatal: the Brain is already up and these
# toolchains are unrelated to running it.
st_android() {
  stage android "10a/10  Android SDK + app build (opt-in)" || return 0
  export DEBIAN_FRONTEND=noninteractive
  retry 3 5 as_root apt-get install -y -qq openjdk-17-jdk unzip >/dev/null || { note_warn "JDK install failed — Android build skipped"; return 0; }

  local SDK="${ANDROID_SDK_ROOT:-$HOME/android-sdk}"
  if [ ! -d "$SDK/cmdline-tools/latest" ]; then
    mkdir -p "$SDK/cmdline-tools"
    local z=/tmp/cmdline-tools.zip
    if ! retry 2 10 curl -fsSL -o "$z" https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip; then
      note_warn "cmdline-tools download failed — Android build skipped"; return 0
    fi
    unzip -q -o "$z" -d "$SDK/cmdline-tools" && mv -f "$SDK/cmdline-tools/cmdline-tools" "$SDK/cmdline-tools/latest"
    rm -f "$z"
  fi
  export ANDROID_SDK_ROOT="$SDK" ANDROID_HOME="$SDK"
  local SM="$SDK/cmdline-tools/latest/bin/sdkmanager"
  yes 2>/dev/null | "$SM" --licenses >/dev/null 2>&1 || true
  if ! "$SM" "platform-tools" "platforms;android-35" "build-tools;35.0.0" >/dev/null 2>&1; then
    note_warn "sdkmanager failed — Android build skipped"; return 0
  fi
  ok "Android SDK ready ($SDK)"

  local APP="$REPO_DIR/bot-desk-d1/app"
  grep -q '^sdk.dir=' "$APP/local.properties" 2>/dev/null || echo "sdk.dir=$SDK" >> "$APP/local.properties"
  if (cd "$APP" && ./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug > "$LOG_DIR/android.log" 2>&1); then
    ok "Android app: unit tests passed + debug APK built"
    ANDROID_RESULT="built + tested"
  else
    note_warn "Android build failed — see $LOG_DIR/android.log (the Brain is unaffected)"
    tail -15 "$LOG_DIR/android.log" | sed 's/^/    /'
    ANDROID_RESULT="FAILED"
    return 0
  fi
  stamp android
}

st_firmware() {
  stage firmware "10b/10  PlatformIO + firmware builds (opt-in)" || return 0
  if ! have pio; then
    retry 2 10 as_root pip3 install -q --break-system-packages platformio >/dev/null 2>&1 \
      || retry 2 10 as_root pip3 install -q platformio >/dev/null 2>&1 \
      || { note_warn "platformio install failed — firmware build skipped"; return 0; }
  fi
  ok "platformio $(pio --version 2>/dev/null | tail -1)"

  FIRMWARE_RESULT="built"
  # secrets.h is gitignored; without it the compile fails on a missing header.
  for d in "$REPO_DIR/bot-desk-d1/body-firmware/dock_body_v0" "$REPO_DIR/bot-rover-r1/poc"; do
    [ -d "$d" ] || continue
    [ -f "$d/include/secrets.h" ] || { [ -f "$d/include/secrets.h.example" ] && cp "$d/include/secrets.h.example" "$d/include/secrets.h" && info "seeded $(basename "$d")/include/secrets.h from the example"; }
    if (cd "$d" && pio run >> "$LOG_DIR/firmware.log" 2>&1); then
      ok "firmware built: $(basename "$d")"
    else
      note_warn "firmware build failed: $(basename "$d") — see $LOG_DIR/firmware.log"
      FIRMWARE_RESULT="FAILED"
    fi
  done
  stamp firmware
}

# ── sign-off ─────────────────────────────────────────────────────────────────
signoff() {
  local t0=$1 android=$2 firmware=$3 skip=$4 nosvc=$5
  local secs=$(( $(date +%s) - t0 ))
  local ip; ip=$(curl -fsS -m 5 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo '<this-host>')

  echo
  if [ "$nosvc" = 1 ]; then
    printf '%s%sORBIT BRAIN — BUILT (services not started)%s\n' "$C_B" "$C_WA" "$C_0"
  else
    printf '%s%sORBIT BRAIN — READY%s\n' "$C_B" "$C_OK" "$C_0"
  fi
  local commit; commit=$(git -C "$REPO_DIR" log --oneline -1 2>/dev/null || echo 'unknown (not a git checkout)')
  printf '  %-12s %s [%s]\n' commit "$commit" "$GIT_BRANCH"
  printf '  %-12s %s / npm %s\n' runtime "$(node -v)" "$(npm -v)"
  if [ "$skip" = 1 ]; then printf '  %-12s %sSKIPPED%s — this build is UNVERIFIED\n' tests "$C_WA" "$C_0"
  else printf '  %-12s %s passed · typecheck clean\n' tests "${TESTS_PASSED:-all}"; fi

  if [ "$nosvc" != 1 ]; then
    printf '  %-12s %s  http://%s:%s\n' brain "$(svc_active brain && echo active || echo 'NOT RUNNING')" "$ip" "$BRAIN_PORT"
    printf '  %-12s %s  faster-whisper %s (localhost:%s) — parakeet is Apple-MLX only\n' stt "$(svc_active orbit-stt && echo active || echo 'NOT RUNNING')" "$STT_MODEL" "$STT_PORT"
    local emb; emb=$(curl -fsS -m 5 "http://127.0.0.1:$STT_PORT/health" 2>/dev/null | grep -o '"embed_model": *"[^"]*"' | cut -d'"' -f4)
    printf '  %-12s %s\n' voice-id "${emb:-OFF — speaker recognition will not work}"
  fi
  local veng; veng=$(env_get VISION_ENGINE); veng=${veng:-gemini}
  if [ "$veng" = gemini ]; then
    local vmod; vmod=$(env_get VISION_GEMINI_MODEL); vmod=${vmod:-gemini-2.5-flash-lite}
    printf '  %-12s gemini · %s (in-process, no sidecar)\n' vision "$vmod"
  else
    printf '  %-12s qwen sidecar — Apple-MLX only, so OFF on Linux (set VISION_ENGINE=gemini)\n' vision
  fi
  [ "$android" = 1 ]  && printf '  %-12s %s\n' android "${ANDROID_RESULT:-skipped}"   || printf '  %-12s skipped (--with-android)\n' android
  [ "$firmware" = 1 ] && printf '  %-12s %s\n' firmware "${FIRMWARE_RESULT:-skipped}" || printf '  %-12s skipped (--with-firmware)\n' firmware
  printf '  %-12s %dm %ds\n' elapsed $((secs/60)) $((secs%60))

  if [ ${#WARNINGS[@]} -gt 0 ]; then
    printf '\n%sWARNINGS (%d)%s\n' "$C_WA" "${#WARNINGS[@]}" "$C_0"
    for w in "${WARNINGS[@]}"; do printf '  · %s\n' "$w"; done
  fi

  print_ports "$ip"

  printf '\n%sKNOWN LIMITATIONS%s\n' "$C_B" "$C_0"
  echo '  · no TLS and no WS auth token — :8099 accepts ANY connection.'
  echo '    IP allowlisting is the only protection.  (remote-deployment.md §10.6)'
  echo '  · no TURN — STUN only. A symmetric-NAT or UDP-blocked client cannot'
  echo '    connect at all; wiring TURN needs a code change in media/sfu.ts.'
  echo '  · the phone uplink is LAN-tuned at 2.5 Mbps ≈ 800 GB/month on a metered'
  echo '    link — revert to burst-on-demand before sustained use.  (§6.1)'
  echo '  · vision runs via the Gemini API here (VISION_ENGINE=gemini) — the local qwen'
  echo '    sidecar is Apple-MLX only and cannot run on this box.'

  printf '\n%sNEXT%s\n' "$C_B" "$C_0"
  echo "  ops/orbit.sh verify              re-check health any time"
  echo "  ops/orbit.sh update              pull + rebuild + test + restart"
  echo "  ops/orbit.sh firewall --apply    apply local ufw rules"
  echo "  point the phone at  http://$ip:$BRAIN_PORT  (STATION_URL in local.properties)"
  echo
}

# ══════════════════════════════════════════════════════════════════════════════
#  firewall — the port table
# ══════════════════════════════════════════════════════════════════════════════

print_ports() {
  local ip=${1:-<this-host>}
  printf '\n%sOPEN THESE PORTS%s   (cloud firewall / security group — most providers filter OUTSIDE the guest)\n' "$C_B" "$C_0"
  printf '  %-18s %-6s %s\n' 'PORT' 'PROTO' 'SCOPE'
  printf '  %-18s %-6s %s\n' '22'    'tcp'  'your admin IP only'
  printf '  %-18s %-6s %s\n' "$BRAIN_PORT" 'tcp'  "bot + admin IPs  ${C_WA}⚠ UNAUTHENTICATED — never 0.0.0.0/0${C_0}"
  printf '  %-18s %-6s %s\n' "$ICE_RANGE" 'udp'  "bot + admin IPs  ${C_WA}⚠ omit this and live A/V fails SILENTLY${C_0}"
  printf '  %-18s %-6s %s\n' "$STT_PORT,$VISION_PORT" 'tcp'  'localhost only — NEVER open these'
  printf '\n  %sWhy the UDP range matters:%s the SFU pins media to ICE_PORT_RANGE. Without it\n' "$C_DIM" "$C_0"
  printf '  %swerift picks random ephemeral ports and no firewall rule is even writable.\n' "$C_DIM"
  printf '  Without STUN_URL the SFU offers host candidates only, so behind cloud NAT the\n'
  printf '  phone gets addresses it can never reach — the Brain looks healthy and video\n'
  printf '  simply never arrives.  (brain/server/src/modules/media/sfu.ts:56-70)%s\n' "$C_0"
}

cmd_firewall() {
  local apply=0 allow=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply) apply=1 ;;
      --allow) shift; allow+=("$1") ;;
      -h|--help) echo "ops/orbit.sh firewall [--allow <cidr>]... [--apply]"; return 0 ;;
      *) allow+=("$1") ;;
    esac
    shift
  done
  local ip; ip=$(curl -fsS -m 5 https://api.ipify.org 2>/dev/null || echo '<this-host>')
  print_ports "$ip"

  if [ ${#allow[@]} -eq 0 ]; then
    printf '\n%sTo generate ufw commands, pass the IPs allowed to reach the Brain:%s\n' "$C_B" "$C_0"
    echo "  ops/orbit.sh firewall --allow 203.0.113.7/32 --allow 198.51.100.0/24 [--apply]"
    echo
    warn "refusing to suggest opening $BRAIN_PORT to 0.0.0.0/0 — it is unauthenticated"
    return 0
  fi

  printf '\n%sufw rules%s\n' "$C_B" "$C_0"
  local cmds=()
  for cidr in "${allow[@]}"; do
    cmds+=("ufw allow from $cidr to any port $BRAIN_PORT proto tcp")
    cmds+=("ufw allow from $cidr to any port ${ICE_RANGE/-/:} proto udp")
  done
  for c in "${cmds[@]}"; do echo "  $c"; done
  echo "  (deny everything else by default: ufw default deny incoming)"

  if [ "$apply" = 1 ]; then
    have ufw || die "ufw not installed (apt-get install -y ufw)"
    say "Applying"
    for c in "${cmds[@]}"; do as_root $c; done
    ok "ufw rules applied — remember the cloud-side security group too"
  fi
}

# ══════════════════════════════════════════════════════════════════════════════
#  verify
# ══════════════════════════════════════════════════════════════════════════════

# Shared by `verify` and bootstrap's stage 9.
run_health_checks() {
  local fails=0
  chk() { if eval "$2" >/dev/null 2>&1; then ok "$1"; else fail "$1"; fails=$((fails+1)); fi; }

  say "Services"
  chk "brain active"      "svc_active brain"
  chk "orbit-stt active"  "svc_active orbit-stt"
  if has_systemd; then
    chk "brain enabled on boot"     "svc_enabled brain"
    chk "orbit-stt enabled on boot" "svc_enabled orbit-stt"
  else
    warn "no systemd — 'enabled on boot' is not applicable in container mode"
  fi

  say "Ports"
  chk "brain listening on :$BRAIN_PORT" "ss -ltn 2>/dev/null | grep -q ':$BRAIN_PORT '"
  chk "stt listening on :$STT_PORT"     "ss -ltn 2>/dev/null | grep -q ':$STT_PORT '"

  say "HTTP"
  chk "STT /health"       "curl -fsS -m 5 http://127.0.0.1:$STT_PORT/health"
  chk "Brain /api/bots"   "curl -fsS -m 10 http://127.0.0.1:$BRAIN_PORT/api/bots"

  # The real proof: synthesise audio, push it through the sidecar, read it back.
  # An HTTP 200 on /health only proves the process is alive, not that it transcribes.
  say "End-to-end STT (espeak-ng → ffmpeg → /transcribe)"
  local text=''
  local probe=/tmp/orbit-stt-probe.py
  cat > "$probe" <<'PY'
import base64, json, sys, urllib.request
port = sys.argv[1]
pcm = open('/tmp/orbit-v.pcm', 'rb').read()
req = urllib.request.Request(
    f'http://127.0.0.1:{port}/transcribe',
    data=json.dumps({'pcm_b64': base64.b64encode(pcm).decode(), 'sample_rate': 16000}).encode(),
    headers={'content-type': 'application/json'})
print(json.loads(urllib.request.urlopen(req, timeout=60).read()).get('text', ''))
PY
  if (cd /tmp && espeak-ng -w orbit-v.wav 'verification one two three' 2>/dev/null \
      && ffmpeg -y -i orbit-v.wav -ar 16000 -ac 1 -f s16le orbit-v.pcm 2>/dev/null); then
    text=$("$VENV_DIR/bin/python" "$probe" "$STT_PORT" 2>/dev/null) || text=''
  else
    warn "could not synthesise probe audio (espeak-ng/ffmpeg missing?)"
  fi
  rm -f "$probe"
  if echo "$text" | grep -qiE 'one two three|1,? ?2,? ?3|123'; then
    ok "transcribed → \"$(echo "$text" | tr -d '\n' | sed 's/^ *//')\""
  else
    fail "transcribe returned unexpected text → \"$(echo "$text" | tr -d '\n')\""
    fails=$((fails+1))
  fi

  # The WS hub is the transport every device actually uses — HTTP being up does
  # not prove it works.
  say "WebSocket hub"
  local ws
  ws=$(cd "$BRAIN_DIR" && node -e '
    const WebSocket = require("ws");
    const ws = new WebSocket("ws://127.0.0.1:'"$BRAIN_PORT"'/ws");
    const t = setTimeout(() => { console.log("TIMEOUT"); process.exit(0); }, 10000);
    ws.on("message", m => { const j = JSON.parse(m); console.log(j.t === "welcome" ? "WELCOME" : j.t); clearTimeout(t); process.exit(0); });
    ws.on("open", () => ws.send(JSON.stringify({ t: "hello", role: "verify", id: "verify-probe" })));
    ws.on("error", e => { console.log("ERR " + e.message); process.exit(0); });
  ' 2>/dev/null) || ws="ERR"
  if [ "$ws" = "WELCOME" ]; then ok "hello → welcome"
  else fail "WS handshake failed (got '$ws')"; fails=$((fails+1)); fi

  say "Voice fingerprinting"
  local eh; eh=$(curl -fsS -m 5 "http://127.0.0.1:$STT_PORT/health" 2>/dev/null || echo '')
  if echo "$eh" | grep -q '"embed_model": *"[^"]'; then
    ok "speaker embedding enabled ($(echo "$eh" | grep -o '"embed_model": *"[^"]*"' | cut -d'"' -f4))"
  else
    warn "speaker embedding OFF — the bot will not recognise voices (STT still works)"
  fi

  say "Configuration"
  [ -n "$(env_get STUN_URL)" ] && ok "STUN_URL set" || { warn "STUN_URL empty — live A/V will fail silently behind NAT"; }
  [ -n "$(env_get ICE_PORT_RANGE)" ] && ok "ICE_PORT_RANGE set ($(env_get ICE_PORT_RANGE))" || warn "ICE_PORT_RANGE empty — media uses unfirewallable random ports"

  return $fails
}

cmd_verify() {
  printf '\n%sorbit — verify%s  %s\n' "$C_B" "$C_0" "$(date -u +%FT%TZ)"
  info "repo $REPO_DIR ($(git -C "$REPO_DIR" log --oneline -1 2>/dev/null || echo 'not a git repo'))"
  local f=0
  run_health_checks || f=$?
  say "Result"
  if [ "$f" -eq 0 ]; then ok "ALL CHECKS PASSED"; return 0
  else fail "$f check(s) failed"
       info "logs: ops/orbit.sh logs   ·   re-provision: ops/orbit.sh bootstrap --resume"
       return 1; fi
}

cmd_logs() {
  local n=${2:-60}
  say "brain (last $n)";     svc_logs brain "$n"
  say "orbit-stt (last $n)"; svc_logs orbit-stt "$n"
}

# ══════════════════════════════════════════════════════════════════════════════
#  update — tests gate the restart
# ══════════════════════════════════════════════════════════════════════════════

cmd_update() {
  local rollback=0 skip_tests=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --rollback) rollback=1 ;;
      --skip-tests) skip_tests=1 ;;
      -h|--help) echo "ops/orbit.sh update [--rollback] [--skip-tests]"; return 0 ;;
      *) die "unknown flag: $1" ;;
    esac
    shift
  done

  local prev_file="$STATE_DIR/previous-commit"
  local target
  if [ "$rollback" = 1 ]; then
    [ -f "$prev_file" ] || die "no previous commit recorded — nothing to roll back to"
    target=$(cat "$prev_file")
    say "Rolling back to $target"
  else
    say "Updating from origin/$GIT_BRANCH"
  fi

  local current; current=$(git -C "$REPO_DIR" rev-parse HEAD)
  info "current: $(git -C "$REPO_DIR" log --oneline -1)"

  git -C "$REPO_DIR" fetch --prune origin || die "git fetch failed"
  [ "$rollback" = 1 ] || target="origin/$GIT_BRANCH"

  if [ "$rollback" != 1 ] && [ "$(git -C "$REPO_DIR" rev-parse "$target")" = "$current" ]; then
    ok "already up to date — nothing to do"
    return 0
  fi

  git -C "$REPO_DIR" reset --hard "$target" >/dev/null || die "reset to $target failed"
  ok "now at $(git -C "$REPO_DIR" log --oneline -1)"

  cd "$BRAIN_DIR"
  say "Rebuild"
  if [ -f package-lock.json ]; then retry 2 5 npm ci --no-audit --no-fund || die "npm ci failed"
  else retry 2 5 npm install --no-audit --no-fund || die "npm install failed"; fi
  npm run build >/dev/null || die "web build failed"
  ok "rebuilt"

  # The gate: a failing build must NOT take down the running service.
  if [ "$skip_tests" = 1 ]; then
    note_warn "tests skipped (--skip-tests)"
  else
    say "Test gate"
    if npm run typecheck > "$LOG_DIR/typecheck.log" 2>&1 && npm test --workspace server > "$LOG_DIR/tests.log" 2>&1; then
      ok "typecheck + tests passed"
    else
      fail "TESTS FAILED at $(git -C "$REPO_DIR" log --oneline -1)"
      grep -E '^not ok|error TS' "$LOG_DIR/tests.log" "$LOG_DIR/typecheck.log" 2>/dev/null | head -20 | sed 's/^/    /'
      warn "the running service was NOT restarted and is still serving the previous build"
      info "roll the working tree back with:  ops/orbit.sh update --rollback"
      exit 1
    fi
  fi

  echo "$current" > "$prev_file" 2>/dev/null || as_root sh -c "echo '$current' > '$prev_file'"

  say "Restart"
  svc_restart_all
  wait_http "http://127.0.0.1:$STT_PORT/health" 90 "STT sidecar" || die "STT did not come back"
  wait_http "http://127.0.0.1:$BRAIN_PORT/api/bots" 120 "Brain" || die "Brain did not come back"
  ok "services restarted"

  cmd_verify
  echo
  ok "UPDATED → $(git -C "$REPO_DIR" log --oneline -1)"
  info "roll back with: ops/orbit.sh update --rollback"
}

# ══════════════════════════════════════════════════════════════════════════════
#  reset — the clean slate
# ══════════════════════════════════════════════════════════════════════════════

cmd_reset() {
  local hard=0 purge=0 yes=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --hard) hard=1 ;;
      --purge-data) purge=1 ;;
      --yes|-y) yes=1 ;;
      -h|--help) cat <<'EOF'
ops/orbit.sh reset [--hard] [--purge-data] [--yes]

  (default)      stop services, drop stamps, remove node_modules + venvs + build
                 output.  KEEPS brain/.env and brain/.data (your DB and sessions).
  --hard         also remove toolchain caches (~/.gradle, ~/.platformio, Android
                 SDK, the HuggingFace model cache).
  --purge-data   ALSO DELETE brain/.data + brain/server/data — the sqlite DB,
                 sessions, face/voice galleries and recordings. Irreversible.
EOF
        return 0 ;;
      *) die "unknown flag: $1" ;;
    esac
    shift
  done

  say "Reset (hard=$hard purge-data=$purge)"
  if [ "$purge" = 1 ] && [ "$yes" != 1 ]; then
    warn "--purge-data DELETES the sqlite DB, sessions, face/voice galleries and recordings."
    printf '  Type %sDELETE%s to confirm: ' "$C_B" "$C_0"
    local a; read -r a
    [ "$a" = "DELETE" ] || die "aborted"
  fi

  svc_stop_all; ok "services stopped"
  if has_systemd; then
    as_root rm -f /etc/systemd/system/brain.service /etc/systemd/system/orbit-stt.service
    as_root systemctl daemon-reload
    ok "systemd units removed"
  fi

  as_root rm -rf "$STAMPS"; ok "stage stamps cleared"
  rm -rf "$BRAIN_DIR/node_modules" "$BRAIN_DIR/server/node_modules" "$BRAIN_DIR/web/node_modules" \
         "$BRAIN_DIR/web/dist" "$BRAIN_DIR"/*.tsbuildinfo 2>/dev/null || true
  ok "node_modules + build output removed"
  rm -rf "$VENV_DIR" "$VISION_VENV" 2>/dev/null || true; ok "python venvs removed"

  if [ "$hard" = 1 ]; then
    rm -rf "$HOME/.gradle" "$HOME/.platformio" "$HOME/android-sdk" \
           "$HOME/.cache/huggingface" "$REPO_DIR"/*/.pio 2>/dev/null || true
    ok "toolchain + model caches removed"
  fi

  if [ "$purge" = 1 ]; then
    rm -rf "$BRAIN_DIR/.data" "$BRAIN_DIR/server/data" "$BRAIN_DIR/var" 2>/dev/null || true
    ok "runtime data purged"
  else
    info "kept: brain/.env, brain/.data (use --purge-data to remove)"
  fi

  echo
  ok "clean slate — re-provision with:  ops/orbit.sh bootstrap"
}

# ══════════════════════════════════════════════════════════════════════════════
#  remote — the laptop-side wrapper
# ══════════════════════════════════════════════════════════════════════════════

cmd_remote() {
  local sub=${1:-bootstrap}; shift || true
  : "${VM_IP:?set VM_IP to the target VM public IP, e.g. export VM_IP=1.2.3.4}"
  local VM_USER="${VM_USER:-root}"
  local SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
  local RDIR="${REMOTE_REPO_DIR:-/root/code/orbit}"
  local SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -i "$SSH_KEY" "$VM_USER@$VM_IP")
  local LOCAL_REPO; LOCAL_REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

  say "Remote: $VM_USER@$VM_IP  ($RDIR)"
  "${SSH[@]}" 'echo "  reachable: $(hostname)"' || die "cannot SSH — check VM_IP / SSH_KEY / the port-22 firewall rule"

  if [ "$sub" = bootstrap ]; then
    # The box hard-resets to origin, so anything unpushed simply will not exist
    # there. Catch that here rather than as a baffling missing-file error later.
    local unpushed
    unpushed=$(git -C "$LOCAL_REPO" log --oneline "origin/$GIT_BRANCH..HEAD" 2>/dev/null | wc -l | tr -d ' ')
    if [ "${unpushed:-0}" != "0" ]; then
      warn "$unpushed local commit(s) are NOT pushed to origin/$GIT_BRANCH:"
      git -C "$LOCAL_REPO" log --oneline "origin/$GIT_BRANCH..HEAD" 2>/dev/null | sed 's/^/      /'
      info "The VM clones from git — these changes will NOT be there. Push them first."
      if [ -t 0 ]; then
        printf '  Continue anyway? [y/N] '; local a; read -r a
        [ "$a" = y ] || [ "$a" = Y ] || die "aborted — push first, then re-run"
      fi
    fi

    [ -f "$LOCAL_REPO/brain/.env" ] || die "no local brain/.env to ship — cp brain/.env.example brain/.env and fill it in"
    info "shipping brain/.env → $RDIR/brain/.env"
    "${SSH[@]}" "mkdir -p '$RDIR/brain'"
    scp -q -o BatchMode=yes -i "$SSH_KEY" "$LOCAL_REPO/brain/.env" "$VM_USER@$VM_IP:$RDIR/brain/.env"
    "${SSH[@]}" "chmod 600 '$RDIR/brain/.env'"
    ok ".env shipped"

    # Seed the repo on a truly fresh box so ops/orbit.sh exists to be run.
    "${SSH[@]}" "[ -d '$RDIR/.git' ]" 2>/dev/null || {
      info "no repo on the VM yet — cloning $GIT_REMOTE"
      "${SSH[@]}" "mkdir -p \$(dirname '$RDIR') && git clone --branch '$GIT_BRANCH' '$GIT_REMOTE' '$RDIR'" \
        || die "clone failed on the VM — add its SSH pubkey as a GitHub deploy key"
    }
  fi

  say "Running: orbit.sh $sub $*"
  # -t gives a TTY so progress streams live rather than arriving in one lump.
  ssh -t -o ConnectTimeout=15 -i "$SSH_KEY" "$VM_USER@$VM_IP" \
    "cd '$RDIR' && REPO_DIR='$RDIR' GIT_BRANCH='$GIT_BRANCH' ops/orbit.sh $sub $*"
}

# ══════════════════════════════════════════════════════════════════════════════

usage() {
  cat <<'EOF'
orbit.sh — provision, verify, update and tear down an orbit Brain.

  ops/orbit.sh bootstrap [flags]    fresh box → built, tested, running, signed off
  ops/orbit.sh verify               read-only health check (exit≠0 on failure)
  ops/orbit.sh update [--rollback]  pull + rebuild + test + restart (tests gate it)
  ops/orbit.sh reset [--hard]       clean slate, then bootstrap again
  ops/orbit.sh firewall [--apply]   which ports to open, and why
  ops/orbit.sh logs [n]             recent service logs
  ops/orbit.sh remote <cmd> [...]   run any of the above on a VM over SSH

Bootstrap flags: --with-android --with-firmware
                 --skip-tests --resume --no-services --yes

Typical first run, from your laptop:
  export VM_IP=1.2.3.4
  ops/orbit.sh remote bootstrap

On the box itself:
  cp brain/.env.example brain/.env && $EDITOR brain/.env
  ops/orbit.sh bootstrap

Requirements, recovery and the port table: ops/README.md
EOF
}

main() {
  local cmd=${1:-}; shift || true
  case "$cmd" in
    bootstrap) cmd_bootstrap "$@" ;;
    verify)    cmd_verify "$@" ;;
    update)    cmd_update "$@" ;;
    reset)     cmd_reset "$@" ;;
    firewall)  cmd_firewall "$@" ;;
    logs)      cmd_logs "$@" ;;
    remote)    cmd_remote "$@" ;;
    ''|-h|--help|help) usage ;;
    *) fail "unknown command: $cmd"; echo; usage; exit 2 ;;
  esac
}

main "$@"
