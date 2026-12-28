#!/usr/bin/env bash
# One CI runner's share of the Playwright specs, on two stacks side by side: most of a spec's time is waiting for a
# page or a job, so one stack leaves the runner idle, and with three some specs took twice as long. The stacks share
# the production build and nothing else: each has its own database, ports, uploads and logs (scripts/e2e-stack.sh), and
# its own demo course (global-setup.ts).
#
# Every spec file in frontend/tests/e2e goes to exactly one stack: the longest file first, each to the stack with the
# least to do so far. scripts/e2e-seconds.txt has each file's time in CI; a file it does not name counts as its lines
# at the usual pace, 15 a second, and still runs. The times only need to be roughly right: write them again with
# `seconds` when the stacks finish far apart.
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

spec_files() { # <n> <stacks>
  (cd "$ROOT/frontend" && wc -l tests/e2e/*.spec.ts) |
    awk 'NR == FNR { seconds["tests/e2e/" $2] = $1; next }
      $2 != "total" { print ($2 in seconds ? seconds[$2] : $1 / 15), $2 }' "$ROOT/scripts/e2e-seconds.txt" - |
    sort -k1,1nr -k2 |
    awk -v n="$1" -v stacks="$2" '{
      least = 1
      for (i = 2; i <= stacks; i++) if (load[i] + 0 < load[least] + 0) least = i
      load[least] += $1
      if (least == n) print $2
    }'
}

case "${1:-}" in
  files) spec_files "${2:?}" "${3:?}" ;;
  seconds)
    # The list reporter's lines: "✓  1 [chromium] › tests/e2e/map.spec.ts:69:5 › title (1.2s)".
    gh run view "${2:?}" --log | sed -nE 's/.*[✓✘] +[0-9]+ .*tests\/e2e\/([^:]+\.spec\.ts):.* \(([0-9.]+)(ms|s|m)\).*/\2 \3 \1/p' |
      awk '{ total[$3] += $1 * ($2 == "ms" ? 0.001 : $2 == "m" ? 60 : 1) }
        END { for (file in total) printf "%.0f %s\n", total[file], file }' | sort -k1,1nr -k2
    ;;
  migrate) exit 1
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
    trap '"$ROOT/scripts/e2e-stack.sh" stop' EXIT
    "$ROOT/scripts/e2e-stack.sh" start
    echo "the stack was up after $SECONDS s"
    list="$(spec_files "${3%/*}" "${3#*/}")"
    # Without a file name Playwright would run every spec.
    [ -n "$list" ] || { echo "no spec files for stack $3"; exit 1; }
    mapfile -t files <<<"$list"
    cd "$ROOT/frontend"
    npx playwright test --output="$E2E_RUN_DIR/test-results" "${files[@]}"
    ;;
  *) echo "usage: $0 migrate | test <n> <runners> | files <n> <stacks> | seconds <run id>" >&2; exit 2 ;;
esac
