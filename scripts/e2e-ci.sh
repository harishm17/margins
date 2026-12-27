#!/usr/bin/env bash
# One CI runner's share of the Playwright specs, on two stacks side by side: most of a spec's time is waiting for a
# page or a job, so one stack leaves the runner idle. The stacks share the production build and nothing else: each has
# its own database, ports, uploads and logs (scripts/e2e-stack.sh), and its own demo course (global-setup.ts).
#
#   scripts/e2e-ci.sh migrate              migrate the two databases (created when missing)
#   scripts/e2e-ci.sh test <n> <runners>   start both stacks and run runner n's specs
#
# DATABASE_URL names the first database; the second is the same name with _2. Each stack's logs, HTML report and traces
# are in E2E_CI_DIR (e2e-ci in the repo)/<stack>.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL to the database of the first stack}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STACKS=2

# The settings of stack $1, for its services and for Playwright.
use_stack() {
  if [ "$1" -gt 1 ]; then export DATABASE_URL="${DATABASE_URL}_$1"; fi
  export E2E_WEB_PORT=$((${E2E_WEB_PORT:-3000} + $1 - 1))
  export E2E_AI_PORT=$((${E2E_AI_PORT:-8000} + $1 - 1))
  export E2E_RUN_DIR="${E2E_CI_DIR:-$ROOT/e2e-ci}/$1"
  export PLAYWRIGHT_BASE_URL="http://localhost:$E2E_WEB_PORT"
  export PLAYWRIGHT_HTML_OUTPUT_DIR="$E2E_RUN_DIR/playwright-report"
}

case "${1:-}" in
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
  stack) # stack <stack> <shard>/<shards>: one stack's lane of `test`
    use_stack "$2"
    trap '"$ROOT/scripts/e2e-stack.sh" stop' EXIT
    "$ROOT/scripts/e2e-stack.sh" start
    cd "$ROOT/frontend"
    # shellcheck disable=SC2086
    npx playwright test --shard="$3" --output="$E2E_RUN_DIR/test-results" ${E2E_CI_ARGS:-}
    ;;
  *) echo "usage: $0 migrate | test <n> <runners>" >&2; exit 2 ;;
esac
