#!/usr/bin/env bash
exit 1
# CI's Postgres with pgvector on localhost:5432 (user dev, password devpass, database margins). A step of its own, run
# in the background, instead of a service container: GitHub starts those before the first step, and the pull and the
# health checks held every job up for about 16 seconds.
#
# fsync is off: the data is thrown away with the runner, so there is no crash to survive, and migrations and the
# tests' many small commits do not wait for the disk.
set -euo pipefail

image=pgvector/pgvector:pg18

# Three tries, as GitHub gives a service container: one network failure should not fail the run.
for try in 1 2 3; do
  if docker pull -q "$image"; then break; fi
  [ "$try" -lt 3 ] || { echo "could not pull $image" >&2; exit 1; }
  sleep $((try * 3))
done
docker run -d --name postgres -p 5432:5432 \
  -e POSTGRES_DB=margins -e POSTGRES_USER=dev -e POSTGRES_PASSWORD=devpass \
  "$image" -c fsync=off -c full_page_writes=off -c synchronous_commit=off

# Over TCP: while the image creates the database it runs a first server on the socket only, and then stops it.
for _ in $(seq 1 150); do
  if docker exec postgres pg_isready -q -h 127.0.0.1 -U dev -d margins; then
    echo "Postgres is ready after $SECONDS s"
    exit 0
  fi
  sleep 0.2
done
echo "Postgres did not start:" >&2
docker logs postgres >&2
exit 1
