#!/usr/bin/env bash
# One CI runner's share of the Playwright specs, on two stacks side by side: most of a spec's time is waiting for a
# page or a job, so one stack leaves the runner idle, and with three some specs took twice as long. The stacks share
# the production build and nothing else: each has its own database, ports, uploads and logs (scripts/e2e-stack.sh), and
# its own demo course (global-setup.ts).
#
# Every spec file that Playwright finds goes to exactly one stack: the longest file first, each to the stack with the
# least to do so far (scripts/e2e-lanes.mjs). Each runner makes all the stacks' lists and checks that they hold every
# file once; after the specs, the job fails if a test of its own lists was not run. scripts/e2e-seconds.txt has each
# file's time in CI; a file it does not name counts as its lines at the usual pace, 15 a second, and still runs. The
# times only need to be roughly right: write them again with `seconds` when the stacks finish far apart.
#
# A failed test is tried twice more in CI (playwright.config.ts). One that then passed does not fail the job, but it is a
# warning on the run and is listed in the job's summary.
#
#   scripts/e2e-ci.sh migrate              migrate the two databases (created when missing)
#   scripts/e2e-ci.sh test <n> <runners>   start both stacks and run runner n's specs
#   scripts/e2e-ci.sh files <n> <stacks>   the spec files of stack n of all the runners' stacks
#   scripts/e2e-ci.sh seconds <run id>     each spec file's time in that CI run, for scripts/e2e-seconds.txt
#
# DATABASE_URL names the first database; the second is the same name with _2. Each stack's logs, HTML report and traces
# are in E2E_CI_DIR (e2e-ci in the repo)/<stack>.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACKS=2

# The settings of stack $1, for its services and for Playwright.
use_stack() {
  : "${DATABASE_URL:?set DATABASE_URL to the database of the first stack}"
  if [ "$1" -gt 1 ]; then export DATABASE_URL="${DATABASE_URL}_$1"; fi
  export E2E_WEB_PORT=$((${E2E_WEB_PORT:-3000} + $1 - 1))
  export E2E_AI_PORT=$((${E2E_AI_PORT:-8000} + $1 - 1))
  export E2E_RUN_DIR="${E2E_CI_DIR:-$ROOT/e2e-ci}/$1"
  export PLAYWRIGHT_BASE_URL="http://localhost:$E2E_WEB_PORT"
  export PLAYWRIGHT_HTML_OUTPUT_DIR="$E2E_RUN_DIR/playwright-report"
}

# Every test Playwright finds, as JSON in $1. Some specs read the demo course's ids while they load, and it is not made yet.
list_tests() {
  (
    cd "$ROOT/frontend"
    export E2E_DEMO_IDS='{"course":"-","setupCourse":"-","topics":["-","-","-","-"],"mathTopic":"-"}'
    PLAYWRIGHT_JSON_OUTPUT_FILE="$1" npx playwright test --list --reporter=json >/dev/null ||
      { echo "Playwright could not list the tests:"; jq -r '.errors[].message' "$1"; exit 1; } >&2
  )
}

case "${1:-}" in
  files)
    tests="$(mktemp)"
    trap 'rm -f "$tests"' EXIT
    list_tests "$tests"
    node "$ROOT/scripts/e2e-lanes.mjs" plan "$tests" "${2:?}" "${3:?}"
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
    lanes=()
    for stack in $(seq "$STACKS"); do
      lanes+=("specs $(((${2:?} - 1) * STACKS + stack))/$((${3:?} * STACKS))=$ROOT/scripts/e2e-ci.sh stack $stack $((($2 - 1) * STACKS + stack))/$(($3 * STACKS))")
    done
    exec "$ROOT/scripts/side-by-side.sh" "${lanes[@]}"
    ;;
  stack) # stack <stack> <n>/<stacks>: one stack's lane of `test`
    use_stack "$2"
    mkdir -p "$E2E_RUN_DIR"
    # Beside the start of the stack, so it adds no time.
    list_tests "$E2E_RUN_DIR/tests.json" &
    listing=$!
    trap '"$ROOT/scripts/e2e-stack.sh" stop' EXIT
    "$ROOT/scripts/e2e-stack.sh" start
    echo "the stack was up after $SECONDS s"
    wait "$listing"
    node "$ROOT/scripts/e2e-lanes.mjs" plan "$E2E_RUN_DIR/tests.json" "${3%/*}" "${3#*/}" >"$E2E_RUN_DIR/specs.txt"
    cd "$ROOT/frontend"
    # --test-list takes exact paths. A file name as an argument is a regular expression, which can match other files too.
    # (A test has to be written in its spec file: --test-list leaves one made by a helper out, and `report` then fails.)
    code=0
    PLAYWRIGHT_JSON_OUTPUT_FILE="$E2E_RUN_DIR/results.json" \
      npx playwright test --output="$E2E_RUN_DIR/test-results" --test-list="$E2E_RUN_DIR/specs.txt" || code=$?
    node "$ROOT/scripts/e2e-lanes.mjs" report "$E2E_RUN_DIR"/{tests.json,specs.txt,results.json} || code=1
    exit "$code"
    ;;
  *) echo "usage: $0 migrate | test <n> <runners> | files <n> <stacks> | seconds <run id>" >&2; exit 2 ;;
esac
