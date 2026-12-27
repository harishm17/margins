#!/usr/bin/env bash
# Runs commands that do not depend on each other at the same time, and fails if any of them fails.
#
#   scripts/side-by-side.sh "lint=npm run lint" "types=npx tsc --noEmit"
#
# Each argument is <name>=<command>. A command runs in bash with -e and pipefail, in the folder this script was called
# from. Its output is printed whole when it is its turn, in the order given; a failure does not stop the others, so one
# run shows everything that is broken.
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: $0 <name>=<command>..." >&2; exit 2; }

logs="$(mktemp -d)"
pids=()
for lane in "$@"; do
  # Its time is written last, by the shell that ran it: a command that failed or was killed leaves none.
  (SECONDS=0; bash -eo pipefail -c "${lane#*=}"; echo "$SECONDS" >"$logs/${#pids[@]}.seconds") \
    >"$logs/${#pids[@]}.log" 2>&1 </dev/null &
  pids+=("$!")
done

failed=()
for i in "${!pids[@]}"; do
  position=$((i + 1)); lane="${!position}"; name="${lane%%=*}"
  if wait "${pids[$i]}" && [ -f "$logs/$i.seconds" ]; then
    echo "::group::$name: passed in $(cat "$logs/$i.seconds") s"
    cat "$logs/$i.log"
    echo "::endgroup::"
  else
    # Not in a group, so the reason is open on the page.
    failed+=("$name")
    echo "== $name: FAILED"
    cat "$logs/$i.log"
  fi
done
if [ "${#failed[@]}" -gt 0 ]; then
  printf '::error::failed: %s\n' "${failed[*]}"
  exit 1
fi
