#!/usr/bin/env bash
# One CI runner's share of the Playwright specs, on two stacks side by side: most of a spec's time is waiting for a
# page or a job, so one stack leaves the runner idle, and with three some specs took twice as long. The stacks share
# the production build and nothing else: each has its own database, ports, uploads and logs (scripts/e2e-stack.sh), and
# its own demo course (global-setup.ts).
#
# One manifest, made once for the whole run (the e2e-manifest job), names every test Playwright finds and gives every
# spec file to exactly one stack: the longest file first, each to the stack with the least to do so far
# (scripts/e2e-lanes.mjs). It is made with an environment of its own, not a stack's, so a test that only some
# environments have cannot fall between two stacks. After the specs one job (e2e-verified) reads the results of all the
# stacks and fails if a test of the manifest was not run, or if a stack had another manifest or finds other tests in its
# own environment. A skipped test was not run: make CI able to run it. Only if that is impossible, name it in
# e2e-allowed-skips.json with the reason ("topic.spec.ts › its full title": "why").
#
# scripts/e2e-seconds.txt has each file's time in CI; a file it does not name counts as its lines at the usual pace, 15 a
# second, and still runs. The times only need to be roughly right: write them again with `seconds` when the stacks
# finish far apart.
#
# A failed test is tried twice more in CI (playwright.config.ts). One that then passed does not fail the job, but it is a
# warning on the run and is listed in the summary of e2e-verified.
#
#   scripts/e2e-ci.sh manifest <runners>   make the manifest
#   scripts/e2e-ci.sh fetch-manifest       in CI: wait for the one this run's e2e-manifest job makes, and download it
#   scripts/e2e-ci.sh migrate              migrate the two databases (created when missing)
#   scripts/e2e-ci.sh test <n> <runners>   start both stacks and run runner n's specs
#   scripts/e2e-ci.sh verify <folder>      check the results of all the runners, which are in this folder
#   scripts/e2e-ci.sh seconds <run id>     each spec file's time in that CI run, for scripts/e2e-seconds.txt
#
# DATABASE_URL names the first database; the second is the same name with _2. Everything is written to E2E_CI_DIR (e2e-ci
# in the repo): the manifest, and each stack's results, logs, HTML report and traces in a folder with its number.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACKS=2
DIR="${E2E_CI_DIR:-$ROOT/e2e-ci}"
MANIFEST="$DIR/manifest.json"

# The settings of stack $1, for its services and for Playwright.
use_stack() {
  : "${DATABASE_URL:?set DATABASE_URL to the database of the first stack}"
  if [ "$1" -gt 1 ]; then export DATABASE_URL="${DATABASE_URL}_$1"; fi
  export E2E_WEB_PORT=$((${E2E_WEB_PORT:-3000} + $1 - 1))
  export E2E_AI_PORT=$((${E2E_AI_PORT:-8000} + $1 - 1))
  export E2E_RUN_DIR="$DIR/$1"
  export PLAYWRIGHT_BASE_URL="http://localhost:$E2E_WEB_PORT"
  export PLAYWRIGHT_HTML_OUTPUT_DIR="$E2E_RUN_DIR/playwright-report"
}

# Every test Playwright finds, as JSON in $1; the other arguments are the `env` command that starts it. Some specs read
# the demo course's ids while they load, and it is not made yet.
list_tests() {
  local out="$1"
  shift
  (
    cd "$ROOT/frontend"
    "$@" E2E_DEMO_IDS='{"course":"-","setupCourse":"-","topics":["-","-","-","-"],"mathTopic":"-"}' \
      PLAYWRIGHT_JSON_OUTPUT_FILE="$out" npx playwright test --list --reporter=json >/dev/null ||
      { echo "Playwright could not list the tests:"; jq -r '.errors[].message' "$out"; exit 1; } >&2
  )
}

manifest_hash() { sha256sum "$MANIFEST" | cut -d' ' -f1; }

case "${1:-}" in
  manifest)
    stacks=$((${2:?} * STACKS))
    mkdir -p "$DIR"
    # Nothing else of the caller's environment, so the list is the same wherever it is made.
    list_tests "$DIR/tests.json" env -i PATH="$PATH" HOME="$HOME" CI=true
    node "$ROOT/scripts/e2e-lanes.mjs" manifest "$DIR/tests.json" "$stacks" >"$MANIFEST"
    echo "manifest $(manifest_hash): $(jq '.tests | length' "$MANIFEST") tests in $(jq '.lanes | add | length' "$MANIFEST") files, for $stacks stacks"
    ;;
  fetch-manifest)
    : "${GITHUB_RUN_ID:?only for a CI run}" "${GITHUB_REPOSITORY:?}"
    mkdir -p "$DIR"
    log="$DIR/fetch-manifest.log"
    ended=""
    until timeout 60 gh run download "$GITHUB_RUN_ID" -R "$GITHUB_REPOSITORY" -n e2e-manifest -D "$DIR" 2>"$log"; do
      # Looked for once more after the job had ended, and it is not there.
      if [ "$ended" = success ] && grep -qE 'no (valid artifacts found|artifact matches)' "$log"; then
        echo "::error::the e2e-manifest job succeeded, but its list of the tests is gone (it is kept for 7 days): re-run all jobs"
        exit 1
      fi
      ended="$(timeout 60 gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
        --jq '.jobs[] | select(.name == "e2e-manifest") | .conclusion // empty' 2>>"$log")" || ended=""
      if [ -n "$ended" ] && [ "$ended" != success ]; then
        echo "::error::there is no list of the tests: the e2e-manifest job ended with $ended"
        exit 1
      fi
      if [ "$SECONDS" -ge 600 ]; then
        echo "::error::the list of the tests did not come within $SECONDS s: $(tail -n 1 "$log")"
        exit 1
      fi
      sleep 3
    done
    echo "manifest $(manifest_hash), here after $SECONDS s"
    ;;
  verify)
    # Without any result there is no folder; the check then names every stack.
    mkdir -p "${2:?}"
    node "$ROOT/scripts/e2e-lanes.mjs" verify "$MANIFEST" "$2"
    ;;
  seconds)
    # The list reporter's lines: "✓  1 [chromium] › tests/e2e/map.spec.ts:69:5 › title (1.2s)".
    gh run view "${2:?}" --log | sed -nE 's/.*[✓✘] +[0-9]+ .*tests\/e2e\/([^:]+):.* \(([0-9.]+)(ms|s|m)\).*/\2 \3 \1/p' |
      awk '{ total[$3] += $1 * ($2 == "ms" ? 0.001 : $2 == "m" ? 60 : 1) }
        END { for (file in total) printf "%.0f %s\n", total[file], file }' | sort -k1,1nr -k2
    ;;
  migrate)
    cd "$ROOT/frontend"
    for stack in $(seq "$STACKS"); do (use_stack "$stack"; npx prisma migrate deploy); done
    ;;
  test)
    [ -s "$MANIFEST" ] || { echo "there is no $MANIFEST: make it with $0 manifest ${3:?}" >&2; exit 1; }
    lanes=()
    for stack in $(seq "$STACKS"); do
      lanes+=("specs $(((${2:?} - 1) * STACKS + stack))/$((${3:?} * STACKS))=$ROOT/scripts/e2e-ci.sh stack $stack $((($2 - 1) * STACKS + stack))/$(($3 * STACKS))")
    done
    exec "$ROOT/scripts/side-by-side.sh" "${lanes[@]}"
    ;;
  stack) # stack <stack> <n>/<stacks>: one stack's lane of `test`
    use_stack "$2"
    mkdir -p "$E2E_RUN_DIR"
    rm -f "$E2E_RUN_DIR/lane.json" "$E2E_RUN_DIR/results.json"
    echo "stack $3, manifest $(manifest_hash)"
    node "$ROOT/scripts/e2e-lanes.mjs" files "$MANIFEST" "${3%/*}" "${3#*/}" >"$E2E_RUN_DIR/specs.txt"
    # What this stack finds in its own environment, for e2e-verified to compare. Beside the start of the stack, so it adds
    # no time.
    list_tests "$E2E_RUN_DIR/tests.json" env &
    listing=$!
    trap '"$ROOT/scripts/e2e-stack.sh" stop' EXIT
    "$ROOT/scripts/e2e-stack.sh" start
    echo "the stack was up after $SECONDS s"
    wait "$listing"
    node "$ROOT/scripts/e2e-lanes.mjs" lane "$MANIFEST" "${3%/*}" "$E2E_RUN_DIR/tests.json" >"$E2E_RUN_DIR/lane.json"
    cd "$ROOT/frontend"
    # --test-list takes exact paths. A file name as an argument is a regular expression, which can match other files too.
    # (A test has to be written in its spec file: --test-list leaves one made by a helper out, and e2e-verified fails.)
    PLAYWRIGHT_JSON_OUTPUT_FILE="$E2E_RUN_DIR/results.json" \
      npx playwright test --output="$E2E_RUN_DIR/test-results" --test-list="$E2E_RUN_DIR/specs.txt"
    ;;
  *)
    echo "usage: $0 manifest <runners> | fetch-manifest | migrate | test <n> <runners> | verify <folder> | seconds <run id>" >&2
    exit 2
    ;;
esac
