#!/usr/bin/env bash
# Map FLOP testnet validators to public IPv4, /24, ASN and provider.
#
#   1. Export the validator set and session keys from chain state (read-only RPC, ~20s, every run).
#   2. Compare with the cache (data/cache.json). Only if some validator is new, rotated its session
#      keys, or has stale data: build Parity's subp2p-explorer (pinned commit) and run
#      `authority-check`, which looks up authority-discovery records in the p2p DHT.
#   3. Fold any fresh results into the cache and build the CSV and a summary of provider
#      concentration and shared /24 subnets. ASN/provider lookups are cached per IP.
#
# Usage: ./run.sh [--refresh] [--no-crawl] [--skip-build] [--skip-crawl REPORT.json] [-h|--help]
#   --refresh        crawl even if the cache is up to date (re-checks every validator)
#   --no-crawl       never crawl; build the CSV from the cache only
#   --skip-build     reuse the existing subp2p-explorer binary
#   --skip-crawl F   import an existing authority-check report instead of crawling
# Env:   MAX_AGE_DAYS=7         re-check validators whose cached IP is older than this
#        NEGATIVE_TTL_HOURS=24  re-check validators that had no public IP after this long
#        ASN_TTL_DAYS=30        reuse an IP's ASN/provider lookup for this long
#        TIMEOUT=600            DHT crawl time in seconds
#        BACKEND=libp2p         p2p stack for the crawl (libp2p | litep2p)
#        LOG_LEVEL=info         debug | info | warn | error (Node steps)
#        FLOP_RPC, FLOP_EXPLORER, FLOP_GENESIS  override network endpoints
#
# Output (owner-only files, keep them internal): output/<timestamp>/ and output/latest
#   validators-onchain.csv, [authority-report.json], validators-with-ips.csv, summary.txt
# Cache: data/cache.json   Logs: logs/run-<timestamp>.log

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_DIR="$ROOT/output/$TS"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/run-$TS.log"
TOOL_DIR="$ROOT/vendor/subp2p-explorer"
TOOL_REPO="https://github.com/lexnv/subp2p-explorer"
TOOL_COMMIT="8a02789937a374ffd586d503dc67781eb2c9ad65"
TOOL_BIN="$TOOL_DIR/target/release/subp2p-explorer-cli"  # binary name from cli/Cargo.toml [[bin]]
CACHE="$ROOT/data/cache.json"

FLOP_RPC="${FLOP_RPC:-https://testnet.flop.network/}"
FLOP_WS="${FLOP_WS:-wss://testnet.flop.network}"
FLOP_GENESIS="${FLOP_GENESIS:-0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800}"
BOOTNODES="${BOOTNODES:-/dns4/boot-eu-1.testnet.flop.network/tcp/30333/p2p/12D3KooWDAiKaoMzEWHJBaRuGcgfdZCv4YH8MeH893p5rvXbPCmy,/dns4/boot-sg-1.testnet.flop.network/tcp/30333/p2p/12D3KooWDjyav9hUeEmcYwr1XZ3AG8XtohQQDegW2cBYWsz6HSSR}"
TIMEOUT="${TIMEOUT:-600}"
BACKEND="${BACKEND:-libp2p}"
export FLOP_RPC FLOP_GENESIS LOG_LEVEL="${LOG_LEVEL:-info}"

SKIP_BUILD=0
REPORT_IN=""
REFRESH=0
NO_CRAWL=0

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --refresh) REFRESH=1; shift ;;
    --no-crawl) NO_CRAWL=1; shift ;;
    --skip-crawl) REPORT_IN="${2:?--skip-crawl needs a report.json path}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

mkdir -p "$LOG_DIR" "$OUT_DIR"
chmod 700 "$OUT_DIR"
umask 077
# Everything (stdout and stderr, including child tools) goes to the terminal and the log file.
exec > >(tee -a "$LOG_FILE") 2>&1

log()  { printf '%s %-5s [run] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$2"; }
info() { log INFO "$1"; }
warn() { log WARN "$1"; }
die()  { log ERROR "$1"; exit 1; }
trap 'log ERROR "failed at line $LINENO: $BASH_COMMAND (exit $?)"; log ERROR "log: $LOG_FILE"' ERR

STEP_START=0
step()     { STEP_START=$SECONDS; info "=== $1 ==="; }
step_end() { info "done in $((SECONDS - STEP_START))s"; }

need() { command -v "$1" >/dev/null 2>&1 || die "missing dependency: $1 ($2)"; }

info "FLOP validator IP mapper; run $TS"
info "rpc=$FLOP_RPC timeout=${TIMEOUT}s backend=$BACKEND out=$OUT_DIR"

# ---------------------------------------------------------------------------
step "0/3 preflight"
need node "install Node.js 20+"
need npm "comes with Node.js"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$node_major" -ge 20 ]] || die "Node.js 20+ required, found $(node -v)"
if [[ ! -d "$ROOT/node_modules/@polkadot/api" ]]; then
  info "installing Node dependencies (npm install)"
  (cd "$ROOT" && npm install --no-fund --no-audit --loglevel=error)
fi
genesis_live="$(curl -fsS --max-time 30 -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"chain_getBlockHash","params":[0]}' "$FLOP_RPC" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result))')" \
  || die "cannot reach $FLOP_RPC"
[[ "$genesis_live" == "$FLOP_GENESIS" ]] || die "genesis mismatch: RPC reports $genesis_live, expected $FLOP_GENESIS"
info "RPC reachable, genesis matches FLOP testnet"
step_end

# ---------------------------------------------------------------------------
step "1/3 export validators from chain state"
ONCHAIN_CSV="$OUT_DIR/validators-onchain.csv"
node "$ROOT/lib/validators.mjs" "$ONCHAIN_CSV"
step_end

# ---------------------------------------------------------------------------
build_tool() {
  need git "needed to fetch subp2p-explorer"
  need cargo "install Rust via https://rustup.rs"
  need protoc "protobuf compiler, needed to build litep2p: brew install protobuf (macOS) or apt install protobuf-compiler"
  if [[ ! -d "$TOOL_DIR/.git" ]]; then
    info "fetching $TOOL_REPO at $TOOL_COMMIT"
    mkdir -p "$TOOL_DIR"
    git -C "$TOOL_DIR" init -q
    git -C "$TOOL_DIR" remote add origin "$TOOL_REPO"
  fi
  git -C "$TOOL_DIR" fetch -q --depth 1 origin "$TOOL_COMMIT"
  git -C "$TOOL_DIR" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$TOOL_DIR" rev-parse HEAD)" == "$TOOL_COMMIT" ]] || die "subp2p-explorer checkout is not the pinned commit"
  BUILD_LOG="$LOG_DIR/build-$TS.log"
  info "building subp2p-explorer (release); first build takes several minutes; full output: $BUILD_LOG"
  rm -f "$TOOL_BIN"
  if ! (cd "$TOOL_DIR" && cargo build --release --locked -p subp2p-explorer-cli) >"$BUILD_LOG" 2>&1; then
    warn "build with --locked failed, retrying without it"
    (cd "$TOOL_DIR" && cargo build --release -p subp2p-explorer-cli) >>"$BUILD_LOG" 2>&1 || true
  fi
  if [[ ! -x "$TOOL_BIN" ]]; then
    log ERROR "build failed; last lines of $BUILD_LOG:"
    grep -E -A12 '^error' "$BUILD_LOG" | tail -40 || tail -40 "$BUILD_LOG"
    die "build failed; full output in $BUILD_LOG"
  fi
  info "build ok: $TOOL_BIN"
}

REPORT=""
if [[ -n "$REPORT_IN" ]]; then
  step "2/3 import existing crawl report $REPORT_IN"
  [[ -s "$REPORT_IN" ]] || die "report not found or empty: $REPORT_IN"
  REPORT="$OUT_DIR/authority-report.json"
  cp "$REPORT_IN" "$REPORT"
  step_end
else
  step "2/3 check cache, crawl the DHT only if needed"
  NEEDED="$(node "$ROOT/lib/plan.mjs" "$ONCHAIN_CSV" "$CACHE")"
  if [[ "$NO_CRAWL" -eq 1 ]]; then
    info "--no-crawl: skipping crawl ($NEEDED validators would need a lookup)"
  elif [[ "$NEEDED" -eq 0 && "$REFRESH" -eq 0 ]]; then
    info "cache is up to date for every validator; no crawl needed (use --refresh to force one)"
  else
    [[ "$REFRESH" -eq 1 ]] && info "--refresh: crawling all validators"
    # The DHT crawl always covers the whole authority set (the tool has no per-validator filter),
    # so every validator found is refreshed in the cache, not only the ones that triggered it.
    if [[ "$SKIP_BUILD" -eq 1 && -x "$TOOL_BIN" ]]; then
      info "using existing build at $TOOL_BIN"
    elif [[ -x "$TOOL_BIN" && "$(git -C "$TOOL_DIR" rev-parse HEAD 2>/dev/null)" == "$TOOL_COMMIT" ]]; then
      info "reusing existing build at pinned commit ${TOOL_COMMIT:0:7}"
    else
      build_tool
    fi
    REPORT="$OUT_DIR/authority-report.json"
    info "crawling for up to ${TIMEOUT}s (validators without a DHT record will show no IP)"
    "$TOOL_BIN" authority-check \
      --url "$FLOP_WS" \
      --genesis "${FLOP_GENESIS#0x}" \
      --bootnodes "$BOOTNODES" \
      --address-format substrate \
      --timeout "$TIMEOUT" \
      --network-backend "$BACKEND" \
      --json "$REPORT" \
      > "$OUT_DIR/authority-check.txt"
    [[ -s "$REPORT" ]] || die "authority-check produced no report; see $OUT_DIR/authority-check.txt"
    info "human-readable crawl output: $OUT_DIR/authority-check.txt"
  fi
  step_end
fi

# ---------------------------------------------------------------------------
step "3/3 update cache, add /24 and ASN/provider, write CSV"
FINAL_CSV="$OUT_DIR/validators-with-ips.csv"
SUMMARY="$OUT_DIR/summary.txt"
node "$ROOT/lib/merge-ips.mjs" ${REPORT:+--report "$REPORT"} "$ONCHAIN_CSV" "$CACHE" "$FINAL_CSV" "$SUMMARY"
ln -sfn "$OUT_DIR" "$ROOT/output/latest"
step_end

info "finished in ${SECONDS}s"
info "CSV:     $FINAL_CSV"
info "summary: $SUMMARY"
info "cache:   $CACHE"
info "log:     $LOG_FILE"
warn "these files map other operators' validators to IPs; keep them internal"
