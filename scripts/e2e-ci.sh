#!/usr/bin/env bash
# One CI runner's share of the Playwright specs, on two stacks side by side: most of a spec's time is waiting for a
# page or a job, so one stack leaves the runner idle. The stacks share the production build and nothing else: each has
# its own database, ports, uploads and logs (scripts/e2e-stack.sh), and its own demo course (global-setup.ts).
#
# Every spec file in frontend/tests/e2e goes to exactly one stack: the longest file first, each to the stack with the
# fewest lines so far. Lines follow a file's running time closely; Playwright's own --shard counts tests, and one of
# its shards took 141 s when another took 84.
#
#   scripts/e2e-ci.sh migrate              migrate the two databases (created when missing)
#   scripts/e2e-ci.sh test <n> <runners>   start both stacks and run runner n's specs
#   scripts/e2e-ci.sh files <n> <stacks>   the spec files of stack n of all the runners' stacks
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
  (cd "$ROOT/frontend" && wc -l tests/e2e/*.spec.ts) | awk '$2 != "total"' | sort -k1,1nr -k2 |
    awk -v n="$1" -v stacks="$2" '{
      least = 1
      for (i = 2; i <= stacks; i++) if (lines[i] + 0 < lines[least] + 0) least = i
      lines[least] += $1
      if (least == n) print $2
    }'
}

case "${1:-}" in
  files) spec_files "${2:?}" "${3:?}" ;;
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
    trap '"$ROOT/scripts/e2e-stack.sh" stop' EXIT
    "$ROOT/scripts/e2e-stack.sh" start
    list="$(spec_files "${3%/*}" "${3#*/}")"
    # Without a file name Playwright would run every spec.
    [ -n "$list" ] || { echo "no spec files for stack $3"; exit 1; }
    mapfile -t files <<<"$list"
    cd "$ROOT/frontend"
    npx playwright test --output="$E2E_RUN_DIR/test-results" "${files[@]}"
    ;;
  *) echo "usage: $0 migrate | test <n> <runners> | files <n> <stacks>" >&2; exit 2 ;;
esac
