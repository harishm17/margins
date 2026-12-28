#!/usr/bin/env bash
# The stack the Playwright specs run against: the web app (a production build) and the AI service
# with the mock LLM (no API calls, no cost), both on the database in DATABASE_URL. CI uses this
# script, and so can a laptop.
#
#   scripts/e2e-stack.sh start    start both in the background and wait until they answer
#   scripts/e2e-stack.sh stop     stop them
#   scripts/e2e-stack.sh build    build the web app when a source of it changed since the last build
#
# Before `start`: the database is migrated (cd frontend && npx prisma migrate deploy), the web app is
# built (cd frontend && npm run build) and the AI service has its dependencies (cd ai-service && uv sync).
# `start` refuses a build older than the web app's sources: specs run on it would test code that is not there.
# The web app runs with ENABLE_TEST_LOGIN=true, the local-only test sign-in the specs use (students sign in
# with Google only, which a test cannot do; frontend/src/lib/auth/test-login.ts), and with a made-up Google
# client so the sign-in page shows its Google button. NEXTAUTH_URL is on localhost, which the test sign-in needs.
# It reads the AI status uncached (AI_STATUS_CACHE_MS=0), so a spec that marks AI unavailable sees it at once,
# and the AI service reaps every 5 seconds and looks again at a job waiting for the AI after 5 seconds (30 in
# production, JOB_AI_WAIT_RECHECK_SECONDS), so a job that waited for the AI is sent again soon after it is back.
# The specs reuse a few signed-in students for many courses, so the per-student caps on courses, voice sessions and
# generation requests (frontend/src/lib/api/quota.ts) are raised here; the caps themselves are tested in quota.db.test.ts.
# Use a database of its own for the stack and the specs (for example margins_e2e, migrated): the AI service's reaper
# sends any pending job in its database, so a database shared with `npm test` or a dev server lets their jobs, and
# the shared AI status, leak into the specs. Export the same E2E_RUN_DIR to the stack and to Playwright.
# Settings, all optional except DATABASE_URL:
#   E2E_WEB_PORT (3000)  E2E_AI_PORT (8000)  E2E_RUN_DIR (.e2e in the repo: logs, pids, uploads)
# The web app also gets E2E_HOLD_DIR=$RUN/hold, which lets a spec hold the app's own job before it is sent (src/lib/tasks/dispatch.ts).
# The web app allows 1000 voice turns a minute (VOICE_TURNS_PER_MINUTE; 30 in production): the voice specs all sign in as one account
# and together send more than 30 turns in a minute, which the turn limiter answers with "You're going a little fast".
# Both servers keep an idle connection open for 2 minutes. By default they close it after about 5 seconds, and a request that
# reuses it at that moment can fail with ECONNRESET, as Playwright 1.64's request client did (topic.spec.ts, 2026-12-03).
# Playwright 1.66 did not in the same measurement; Next 16.5 still closes them.
# Then run the specs with PLAYWRIGHT_BASE_URL=http://localhost:$E2E_WEB_PORT and the same DATABASE_URL.
# The model behind the AI service, E2E_LLM_PROVIDER:
#   mock (the default)  canned answers, no API key, no cost: CI and the Playwright specs
#   replay              recorded answers from E2E_CASSETTE_DIR (the workflow suite, frontend/tests/workflows);
#                       E2E_WRITE_SLOTS=<folder> also writes each recording served, with the call's slot, into that folder
#                       (seeding a logical-key folder from an old one, no model calls; replay_provider.py)
#                       E2E_REPLAY_MISS=record calls the real model for a request with no recording and stores it
#                       (it needs ANTHROPIC_API_KEY, from the shell or ai-service/.env, and costs money)
#   anthropic           the real model on every call (costs money)
# With mock, replay or record the service runs with LLM_STRICT_SLOTS=1: a model call that states no slot (llm/slot.py) fails.
# With mock or replay, a provider error code written to $RUN/llm-fault fails every model call with that error until the
# file is emptied: a staged outage (ai-service/app/services/llm/staged_fault.py; the e2e specs and WF11). start empties it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEB_PORT="${E2E_WEB_PORT:-3000}"
AI_PORT="${E2E_AI_PORT:-8000}"
RUN="${E2E_RUN_DIR:-$ROOT/.e2e}"
TOKEN="e2e-internal-token"
PROVIDER="${E2E_LLM_PROVIDER:-mock}"

# The AI service's model settings, as `env` arguments (no spaces inside a value).
llm_env() {
  case "$PROVIDER" in
    mock) echo "-u ANTHROPIC_API_KEY LLM_PROVIDER=mock LLM_STRICT_SLOTS=1" ;;
    replay)
      : "${E2E_CASSETTE_DIR:?E2E_LLM_PROVIDER=replay needs E2E_CASSETTE_DIR, the folder of recordings}"
      case "${E2E_REPLAY_MISS:-error}" in
        error) echo "-u ANTHROPIC_API_KEY LLM_PROVIDER=replay LLM_CASSETTE_DIR=$E2E_CASSETTE_DIR LLM_REPLAY_MISS=error LLM_STRICT_SLOTS=1${E2E_WRITE_SLOTS:+ LLM_REPLAY_WRITE_SLOTS=$E2E_WRITE_SLOTS}" ;;
        record) echo "LLM_PROVIDER=replay LLM_CASSETTE_DIR=$E2E_CASSETTE_DIR LLM_REPLAY_MISS=record LLM_STRICT_SLOTS=1" ;;
        *) echo "E2E_REPLAY_MISS must be error or record, not $E2E_REPLAY_MISS" >&2; return 2 ;;
      esac ;;
    anthropic) echo "LLM_PROVIDER=anthropic" ;;
    *) echo "E2E_LLM_PROVIDER must be mock, replay or anthropic, not $PROVIDER" >&2; return 2 ;;
  esac
}

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

wait_http() {
  local name="$1" url="$2" log="$3"
  for _ in $(seq 1 120); do
    if curl -fsS -o /dev/null --max-time 2 "$url"; then
      echo "$name is up ($url)"
      return 0
    fi
    sleep 1
  done
  echo "$name did not answer at $url; last lines of $log:" >&2
  tail -n 40 "$log" >&2 || true
  return 1
}

# The first web app source newer than its production build (or a note that there is no build); empty when the build is current.
newer_source() {
  [ -f "$ROOT/frontend/.next/BUILD_ID" ] || { echo "frontend/.next (there is no build)"; return 0; }
  (cd "$ROOT/frontend" && find src public prisma/schema.prisma next.config.js postcss.config.mjs package.json package-lock.json tsconfig.json \
    -type f -newer .next/BUILD_ID -print -quit 2>/dev/null) || true
}

build() {
  local newer
  newer="$(newer_source)"
  if [ -z "$newer" ]; then
    echo "the web app's build is current"
    return 0
  fi
  echo "building the web app: $newer changed since the last build"
  (cd "$ROOT/frontend" && npm run build)
}

start() {
  : "${DATABASE_URL:?set DATABASE_URL to the migrated e2e database}"
  local newer
  newer="$(newer_source)"
  if [ -n "$newer" ] && ! alive "$RUN/web.pid"; then
    echo "The web app's build is older than $newer: run scripts/e2e-stack.sh build first." >&2
    return 1
  fi
  mkdir -p "$RUN/uploads" "$RUN/hold"
  # No staged outage left over from an earlier run.
  : >"$RUN/llm-fault"
  local model_env
  model_env="$(llm_env)"

  if alive "$RUN/ai.pid"; then
    echo "AI service already running"
  else
    (
      cd "$ROOT/ai-service"
      # Word splitting is wanted: the model settings are several env arguments.
      # shellcheck disable=SC2086
      exec setsid env $model_env \
        AI_INTERNAL_TOKEN="$TOKEN" \
        ENVIRONMENT=development \
        JOB_REAPER_INTERVAL_SECONDS=5 \
        LLM_FAULT_FILE="$RUN/llm-fault" \
        JOB_AI_WAIT_RECHECK_SECONDS=5 \
        LOCAL_UPLOADS_DIR="$RUN/uploads" \
        FRONTEND_URL="http://localhost:$WEB_PORT" \
        AI_SERVICE_URL="http://127.0.0.1:$AI_PORT" \
        uv run uvicorn app.main:app --port "$AI_PORT" --timeout-keep-alive 120 \
        >"$RUN/ai.log" 2>&1
    ) &
    echo $! >"$RUN/ai.pid"
  fi

  if alive "$RUN/web.pid"; then
    echo "web app already running"
  else
    (
      cd "$ROOT/frontend"
      exec setsid env \
        AI_SERVICE_URL="http://127.0.0.1:$AI_PORT" \
        AI_INTERNAL_TOKEN="$TOKEN" \
        ENVIRONMENT=development \
        NEXTAUTH_URL="http://localhost:$WEB_PORT" \
        NEXTAUTH_SECRET="e2e-secret-e2e-secret-e2e-secret-32" \
        SPEND_KEY_SECRET="e2e-spend-key-secret-e2e-spend-key" \
        ENABLE_TEST_LOGIN=true \
        GOOGLE_OAUTH_CLIENT_ID="e2e-not-a-real-client.apps.googleusercontent.com" \
        GOOGLE_OAUTH_CLIENT_SECRET="e2e-not-a-real-google-secret" \
        AI_STATUS_CACHE_MS=0 \
        LOCAL_UPLOADS_DIR="$RUN/uploads" \
        E2E_HOLD_DIR="$RUN/hold" \
        VOICE_TURNS_PER_MINUTE=1000 \
        QUOTA_COURSES=1000 \
        QUOTA_VOICE_SESSIONS_PER_DAY=1000 \
        QUOTA_GENERATION_JOBS_PER_DAY=10000 \
        NEXT_TELEMETRY_DISABLED=1 \
        npx next start --port "$WEB_PORT" --keepAliveTimeout 120000 \
        >"$RUN/web.log" 2>&1
    ) &
    echo $! >"$RUN/web.pid"
  fi

  wait_http "AI service" "http://127.0.0.1:$AI_PORT/health" "$RUN/ai.log"
  wait_http "web app" "http://127.0.0.1:$WEB_PORT/login" "$RUN/web.log"
}

stop_one() {
  local name="$1" file="$RUN/$1.pid"
  if alive "$file"; then
    local pid
    pid="$(cat "$file")"
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    kill -0 "$pid" 2>/dev/null && kill -KILL -- "-$pid" 2>/dev/null || true
    echo "stopped $name"
  fi
  rm -f "$file"
}

case "${1:-}" in
  start) start ;;
  stop) stop_one web; stop_one ai ;;
  build) build ;;
  *) echo "usage: $0 start|stop|build" >&2; exit 2 ;;
esac
