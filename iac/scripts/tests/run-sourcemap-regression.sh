#!/usr/bin/env bash
# run-sourcemap-regression.sh
#
# End-to-end local regression for the Compass frontend source-map packaging
# fix. It drives the REAL iac/scripts/build-and-upload-fe.sh four times in the
# same workspace against local stand-ins:
#
#   * mock-sentry-receiver.mjs  — accepts sentry-cli sourcemap uploads and
#                                 stores the artifact bundle per publish run;
#   * mock-archive-receiver.mjs — the "archive receiver" behind a `gcloud`
#                                 shim (fake-gcloud.mjs), able to reject a
#                                 configured build run explicitly.
#
# Scenario covered (mirrors the task acceptance):
#   phase 0  no SENTRY_AUTH_TOKEN -> archive delivered, Sentry receives nothing
#   run 1    build 7101 / PUBLIC_URL=/compass-reg-one/  -> accepted
#            + archive inventory/map-free checks
#            + entry + lazy-chunk positions resolve to exact repo file/line/col
#            + `yarn analyze --json` report A recorded
#   run 2    build 7102 / PUBLIC_URL=/compass-reg-two/  -> receiver rejects
#            -> script exits non-zero, run-1 archive hash unchanged, pointer
#               still on run 1, `yarn analyze --json` report B == A
#   run 3    build 7103 / PUBLIC_URL=/compass-reg-three/ -> accepted
#            + mapping checks for the new materials
#            + `yarn analyze --json` report C now covers run 3 and differs A
#
# The script is read-only with respect to tracked source files (it runs the
# normal builds, which only rewrite frontend-new/build and the gitignored
# frontend-new/.release-analysis store). All receivers and extracted archives
# live under a fresh mktemp directory.
#
# Usage: bash iac/scripts/tests/run-sourcemap-regression.sh
# Requires: node (with the frontend deps installed), yarn, curl, unzip, sha256sum.

set -u -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"          # iac/scripts/tests
SCRIPTS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"                        # iac/scripts
IAC_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"                         # iac
REPO_ROOT="$(cd "$IAC_DIR/.." && pwd)"                             # repository root
FE_DIR="$REPO_ROOT/frontend-new"
TESTS_DIR="$SCRIPT_DIR"
HELPERS="$TESTS_DIR/regression-helpers.mjs"
PUBLISH_SCRIPT="$SCRIPTS_DIR/build-and-upload-fe.sh"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
log()  { echo -e "${GREEN}[regression]${NC} $*"; }
warn() { echo -e "${YELLOW}[regression]${NC} $*"; }
fail() { echo -e "${RED}[regression] FAILED:${NC} $*" >&2; echo "work dir retained at: ${WORK:-<not created>}" >&2; exit 1; }

command -v node >/dev/null || fail "node is required"
command -v yarn >/dev/null || fail "yarn is required"
command -v curl >/dev/null || fail "curl is required"
command -v unzip >/dev/null || fail "unzip is required"
command -v sha256sum >/dev/null || fail "sha256sum is required"
[ -x "$FE_DIR/node_modules/.bin/react-scripts" ] || fail "frontend dependencies are not installed (run: yarn install in $FE_DIR)"
[ -f "$PUBLISH_SCRIPT" ] || fail "publish script not found: $PUBLISH_SCRIPT"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/compass-sourcemap-regression.XXXXXX")"
mkdir -p "$WORK/bin" "$WORK/logs" "$WORK/extract" "$WORK/sentry-bundle"
SENTRY_STATE="$WORK/sentry-state"
ARCHIVE_STATE="$WORK/archive-state"
log "work directory: $WORK"

SERVER_PIDS=()
cleanup() {
  local pid
  for pid in "${SERVER_PIDS[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  rm -f "$REPO_ROOT/frontend-build.tar.gz" 2>/dev/null || true
}
trap cleanup EXIT

pick_free_port() {
  node -e 'const net=require("node:net");const s=net.createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p));});'
}

SENTRY_PORT="$(pick_free_port)"
ARCHIVE_PORT="$(pick_free_port)"
log "starting mock Sentry receiver on $SENTRY_PORT and mock archive receiver on $ARCHIVE_PORT"

node "$TESTS_DIR/mock-sentry-receiver.mjs" --state-dir "$SENTRY_STATE" --port "$SENTRY_PORT" \
  >"$WORK/logs/mock-sentry.log" 2>&1 &
SERVER_PIDS+=("$!")
node "$TESTS_DIR/mock-archive-receiver.mjs" --state-dir "$ARCHIVE_STATE" --port "$ARCHIVE_PORT" \
  >"$WORK/logs/mock-archive.log" 2>&1 &
SERVER_PIDS+=("$!")

for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$SENTRY_PORT/healthz" >/dev/null 2>&1 \
     && curl -sf "http://127.0.0.1:$ARCHIVE_PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
curl -sf "http://127.0.0.1:$SENTRY_PORT/healthz" >/dev/null || fail "mock Sentry receiver did not start (see $WORK/logs/mock-sentry.log)"
curl -sf "http://127.0.0.1:$ARCHIVE_PORT/healthz" >/dev/null || fail "mock archive receiver did not start (see $WORK/logs/mock-archive.log)"

# gcloud shim: the publish script calls `gcloud`; route it to the mock archive.
cat > "$WORK/bin/gcloud" <<EOF
#!/usr/bin/env bash
exec node "$TESTS_DIR/fake-gcloud.mjs" "\$@"
EOF
chmod +x "$WORK/bin/gcloud"

export MOCK_ARCHIVE_URL="http://127.0.0.1:$ARCHIVE_PORT"
export MOCK_GCLOUD_LOG="$WORK/logs/gcloud.log"
export PATH="$WORK/bin:$PATH"
SENTRY_URL="http://127.0.0.1:$SENTRY_PORT"

# Start from a deterministic analysis store and no leftover local tarball.
rm -rf "$FE_DIR/.release-analysis"
rm -f "$REPO_ROOT/frontend-build.tar.gz"

helper() { node "$HELPERS" "$@"; }

sentry_state() { curl -sf "http://127.0.0.1:$SENTRY_PORT/control/state"; }
archive_hashes() { curl -sf "http://127.0.0.1:$ARCHIVE_PORT/control/hashes"; }
set_reject() { curl -sf -X POST "http://127.0.0.1:$ARCHIVE_PORT/control/reject" -H 'content-type: application/json' -d "{\"runs\":[$(printf '"%s",' "$@" | sed 's/,$//')]}" >/dev/null; }
begin_sentry_run() { curl -sf -X POST "http://127.0.0.1:$SENTRY_PORT/control/begin?run=$1" >/dev/null; }

# Run the publish script exactly as CI does (4 positional args), from repo root
# so the relative ./frontend-build.tar.gz and the gcloud shim behave like CI.
run_publish() {
  local build_run=$1 public_url=$2 token=$3 logfile=$4
  local token_env=()
  if [ -n "$token" ]; then token_env=(SENTRY_AUTH_TOKEN="$token"); else token_env=(-u SENTRY_AUTH_TOKEN); fi
  (
    cd "$REPO_ROOT"
    env "${token_env[@]}" \
      SENTRY_URL="$SENTRY_URL" \
      PUBLIC_URL="$public_url" \
      REG_BUILD_RUN="$build_run" \
      MOCK_ARCHIVE_URL="$MOCK_ARCHIVE_URL" \
      MOCK_GCLOUD_LOG="$MOCK_GCLOUD_LOG" \
      PATH="$PATH" \
      bash "$PUBLISH_SCRIPT" local-region local-project "$WORK/logs/report-$build_run.md" "$build_run"
  ) >"$logfile" 2>&1
  return $?
}

extract_archive() {
  local run=$1
  local dir="$WORK/extract/$run"
  mkdir -p "$dir"
  unzip -q "$ARCHIVE_STATE/accepted/$run/frontend-build.tar.gz" -d "$dir" 2>/dev/null || \
    tar -xzf "$ARCHIVE_STATE/accepted/$run/frontend-build.tar.gz" -C "$dir"
  # The artifact is a tar.gz produced by tar; the unzip fallback above is only
  # a safety net. Ensure extraction actually populated index.html.
  [ -f "$dir/index.html" ] || tar -xzf "$ARCHIVE_STATE/accepted/$run/frontend-build.tar.gz" -C "$dir"
  echo "$dir"
}

extract_sentry_bundle() {
  local run=$1
  local dir="$WORK/sentry-bundle/$run"
  mkdir -p "$dir"
  unzip -q "$SENTRY_STATE/receipts/$run/artifact-bundle.zip" -d "$dir"
  echo "$dir/files/_/_"
}

current_pointer_release() {
  node -e 'const fs=require("node:fs");const p=process.argv[1];try{console.log(JSON.parse(fs.readFileSync(p,"utf8")).releaseId||"")}catch{console.log("")}' "$FE_DIR/.release-analysis/current.json"
}

run_analyze() {
  local raw_out=$1; shift
  # Extra env (e.g. a black-hole proxy to prove analysis stays offline).
  ( cd "$FE_DIR" && env "$@" yarn analyze --json ) >"$raw_out" 2>"$raw_out.err"
}

############################################################
# Phase 0 — no Sentry upload settings: archive still delivered,
# the diagnostic receiver must receive no build upload.
############################################################
log "Phase 0: publish build 9000 without SENTRY_AUTH_TOKEN"
BEFORE_SENTRY=$(sentry_state)
run_publish 9000 "/compass-no-sentry/" "" "$WORK/logs/publish-9000.log"
RC0=$?
[ "$RC0" -eq 0 ] || { tail -60 "$WORK/logs/publish-9000.log"; fail "phase 0 publish failed (exit $RC0)"; }
sleep 0.5
AFTER_SENTRY=$(sentry_state)
echo "$AFTER_SENTRY" | grep -q '"chunkUploadRequests":0' || fail "Sentry receiver got chunk uploads without token: $AFTER_SENTRY"
echo "$AFTER_SENTRY" | grep -q '"assembleRequests":0' || fail "Sentry receiver got assemble requests without token: $AFTER_SENTRY"
archive_hashes | grep -q '"9000"' || fail "archive receiver did not accept run 9000"
DIR9000="$(extract_archive 9000)"
helper verify-archive --archive-dir "$DIR9000" --build-number 9000 --public-url "/compass-no-sentry/" >"$WORK/logs/verify-9000.json" || { cat "$WORK/logs/verify-9000.json"; fail "archive 9000 inventory/map checks failed"; }
log "Phase 0 OK: map-free archive 9000 delivered; Sentry received nothing"

############################################################
# Run 1 — successful publish with Sentry configured (build 7101).
# The archive receiver is told to reject only run 7102 next.
############################################################
log "Run 1: publish build 7101 (PUBLIC_URL=/compass-reg-one) with Sentry upload"
set_reject 7102
begin_sentry_run 7101
run_publish 7101 "/compass-reg-one/" "local-test-sentry-token" "$WORK/logs/publish-7101.log"
RC1=$?
[ "$RC1" -eq 0 ] || { tail -80 "$WORK/logs/publish-7101.log"; fail "run 1 publish failed (exit $RC1)"; }

archive_hashes | grep -q '"7101"' || fail "archive receiver did not accept run 7101"
HASH1_BEFORE="$(sha256sum "$ARCHIVE_STATE/accepted/7101/frontend-build.tar.gz" | awk '{print $1}')"
[ -n "$HASH1_BEFORE" ] || fail "could not hash accepted run 7101 archive"
POINTER1="$(current_pointer_release)"
[ -n "$POINTER1" ] || fail "analysis pointer not activated after run 1"
node -e 'const m=require(process.argv[1]); if(String(m.buildNumber)!=="7101") throw new Error("pointer release buildNumber="+m.buildNumber);' "$FE_DIR/.release-analysis/releases/$POINTER1/release.json" || fail "pointer does not reference build 7101"

DIR7101="$(extract_archive 7101)"
helper verify-archive --archive-dir "$DIR7101" --build-number 7101 --public-url "/compass-reg-one/" >"$WORK/logs/verify-7101.json" || { cat "$WORK/logs/verify-7101.json"; fail "archive 7101 inventory/map checks failed"; }
BUNDLE7101="$(extract_sentry_bundle 7101)"
[ -f "$SENTRY_STATE/receipts/7101/artifact-bundle.zip" ] || fail "Sentry receiver did not store run 7101 bundle"
helper check-mappings --archive-dir "$DIR7101" --bundle-dir "$BUNDLE7101" --repo-root "$REPO_ROOT" >"$WORK/mappings-7101.json" || { cat "$WORK/mappings-7101.json"; fail "run 1 source-map resolution check failed"; }
log "Run 1 mapping resolution:"
cat "$WORK/mappings-7101.json"

log "Run 1: recording offline yarn analyze --json report A"
run_analyze "$WORK/report-A.raw"
[ -s "$WORK/report-A.raw" ] || fail "analyze report A is empty (see $WORK/report-A.err)"
helper extract-report "$WORK/report-A.raw" "$WORK/report-A.json" >"$WORK/logs/extract-A.log" || { cat "$WORK/report-A.raw"; fail "could not extract report A JSON"; }
helper assert-report-covers-archive "$WORK/report-A.json" "$DIR7101" || fail "report A does not cover every run-1 archive script"
cp "$WORK/report-A.json" "$WORK/report-A.snapshot.json"

############################################################
# Run 2 — same workspace, new PUBLIC_URL + build number, archive
# receiver explicitly rejects. The publish must fail non-zero,
# the run-1 archive must stay byte-identical, and analyze must
# still report the run-1 archive attribution unchanged.
############################################################
log "Run 2: publish build 7102 (PUBLIC_URL=/compass-reg-two) expecting receiver rejection"
begin_sentry_run 7102
run_publish 7102 "/compass-reg-two/" "local-test-sentry-token" "$WORK/logs/publish-7102.log"
RC2=$?
if [ "$RC2" -eq 0 ]; then
  tail -80 "$WORK/logs/publish-7102.log"
  fail "run 2 was expected to fail but exited 0"
fi
log "Run 2 exited non-zero as expected (exit $RC2)"
grep -qi "rejected" "$WORK/logs/publish-7102.log" || warn "publish log does not mention receiver rejection (check $WORK/logs/publish-7102.log)"

[ ! -e "$ARCHIVE_STATE/accepted/7102" ] || fail "rejected run 7102 stored an accepted archive"
HASH1_AFTER="$(sha256sum "$ARCHIVE_STATE/accepted/7101/frontend-build.tar.gz" | awk '{print $1}')"
[ "$HASH1_AFTER" = "$HASH1_BEFORE" ] || fail "previously delivered run-1 archive changed: $HASH1_BEFORE -> $HASH1_AFTER"
POINTER2="$(current_pointer_release)"
[ "$POINTER2" = "$POINTER1" ] || fail "analysis pointer moved after rejected run: $POINTER1 -> $POINTER2"
[ ! -e "$REPO_ROOT/frontend-build.tar.gz" ] || fail "local tarball was not cleaned up after failed publish"
# The Sentry side did receive run 2 materials (rejection happened at archive upload).
[ -f "$SENTRY_STATE/receipts/7102/artifact-bundle.zip" ] || warn "Sentry did not receive run 7102 bundle (ordering assumption)"

log "Run 2: running offline yarn analyze --json (black-hole proxy, no rebuild)"
run_analyze "$WORK/report-B.raw" HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost
helper extract-report "$WORK/report-B.raw" "$WORK/report-B.json" >"$WORK/logs/extract-B.log" || { cat "$WORK/report-B.raw"; fail "could not extract report B JSON"; }
helper assert-reports-equal "$WORK/report-A.snapshot.json" "$WORK/report-B.json" || fail "analyze report changed after the rejected publish"
helper assert-report-covers-archive "$WORK/report-B.json" "$DIR7101" || fail "report B does not still cover the accepted run-1 archive"
log "Run 2 OK: run-1 archive untouched and analyze report identical"

############################################################
# Run 3 — one more successful publish (build 7103), receiver
# accepts again. Analyze must now describe the new archive.
############################################################
log "Run 3: publish build 7103 (PUBLIC_URL=/compass-reg-three) expecting success"
set_reject
begin_sentry_run 7103
run_publish 7103 "/compass-reg-three/" "local-test-sentry-token" "$WORK/logs/publish-7103.log"
RC3=$?
[ "$RC3" -eq 0 ] || { tail -80 "$WORK/logs/publish-7103.log"; fail "run 3 publish failed (exit $RC3)"; }

archive_hashes | grep -q '"7103"' || fail "archive receiver did not accept run 7103"
POINTER3="$(current_pointer_release)"
[ "$POINTER3" != "$POINTER1" ] || fail "analysis pointer did not advance to run 3"
node -e 'const m=require(process.argv[1]); if(String(m.buildNumber)!=="7103") throw new Error("pointer release buildNumber="+m.buildNumber);' "$FE_DIR/.release-analysis/releases/$POINTER3/release.json" || fail "pointer does not reference build 7103"

DIR7103="$(extract_archive 7103)"
helper verify-archive --archive-dir "$DIR7103" --build-number 7103 --public-url "/compass-reg-three/" >"$WORK/logs/verify-7103.json" || { cat "$WORK/logs/verify-7103.json"; fail "archive 7103 inventory/map checks failed"; }
BUNDLE7103="$(extract_sentry_bundle 7103)"
helper check-mappings --archive-dir "$DIR7103" --bundle-dir "$BUNDLE7103" --repo-root "$REPO_ROOT" >"$WORK/mappings-7103.json" || { cat "$WORK/mappings-7103.json"; fail "run 3 source-map resolution check failed"; }
log "Run 3 mapping resolution:"
cat "$WORK/mappings-7103.json"

log "Run 3: recording yarn analyze --json report C"
run_analyze "$WORK/report-C.raw"
helper extract-report "$WORK/report-C.raw" "$WORK/report-C.json" >"$WORK/logs/extract-C.log" || { cat "$WORK/report-C.raw"; fail "could not extract report C JSON"; }
helper assert-report-covers-archive "$WORK/report-C.json" "$DIR7103" || fail "report C does not cover every run-3 archive script"
helper assert-reports-differ "$WORK/report-A.snapshot.json" "$WORK/report-C.json" || fail "report C did not change to the new release"
# Report C must name the run-3 entry bundle hash found in the run-3 archive.
ENTRY7103="$(node -e 'console.log(require(process.argv[1]).entry)' "$WORK/logs/verify-7103.json")"
grep -q "$ENTRY7103" "$WORK/report-C.json" || fail "report C does not list run-3 entry $ENTRY7103"

log ""
log "============================================================"
log "SOURCE-MAP REGRESSION PASSED"
log "  phase 0 (no Sentry token): archive 9000 delivered, 0 uploads"
log "  run 1 (7101 accepted): mappings + analyze report A verified"
log "  run 2 (7102 rejected): exit $RC2, run-1 tar sha256=$HASH1_BEFORE unchanged"
log "  run 2 analyze B == A (offline)"
log "  run 3 (7103 accepted): mappings + analyze report C == new archive"
log "  artifacts/logs retained in: $WORK"
log "============================================================"
