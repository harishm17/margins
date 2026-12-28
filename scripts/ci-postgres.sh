#!/usr/bin/env bash
# CI's Postgres with pgvector on localhost:5432 (user dev, password devpass, database margins). A step of its own, run
# in the background, instead of a service container: GitHub starts those before the first step, and the pull and the
# health checks held every job up for about 16 seconds.
#
# It is ready when a query sent the way the job will send its own, to the job's DATABASE_URL, is answered: the port is
# open on the runner, the password is accepted, and the server is the version production runs, with pgvector.
#
# fsync is off: the data is thrown away with the runner, so there is no crash to survive, and migrations and the
# tests' many small commits do not wait for the disk.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL to the database the job uses}"

image=pgvector/pgvector:pg18
version=18

# Three tries, as GitHub gives a service container: one network failure should not fail the run.
for try in 1 2 3; do
  if docker pull -q "$image"; then break; fi
  [ "$try" -lt 3 ] || { echo "could not pull $image" >&2; exit 1; }
  sleep $((try * 3))
done
docker run -d --name postgres -p 5432:5432 \
  -e POSTGRES_DB=margins -e POSTGRES_USER=dev -e POSTGRES_PASSWORD=devpass \
  "$image" -c fsync=off -c full_page_writes=off -c synchronous_commit=off

# The server's major version and the pgvector it can install. Bounded: 2 seconds to connect, 5 for the answer.
ask() {
  PGCONNECT_TIMEOUT=2 timeout 5 psql "$DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -c "
    SELECT current_setting('server_version_num')::int / 10000,
           (SELECT default_version FROM pg_available_extensions WHERE name = 'vector')"
}

error="$(mktemp)"
until answer="$(ask 2>"$error")"; do
  if [ "$SECONDS" -ge 90 ]; then
    echo "Postgres did not answer on DATABASE_URL within $SECONDS s. The last try: $(cat "$error")" >&2
    docker logs postgres >&2
    exit 1
  fi
  sleep 0.2
done
if [ "${answer%%|*}" != "$version" ] || [ -z "${answer#*|}" ]; then
  echo "expected Postgres $version with pgvector, found Postgres ${answer%%|*}, pgvector ${answer#*|}" >&2
  exit 1
fi
echo "Postgres ${answer%%|*} with pgvector ${answer#*|} is ready after $SECONDS s"
