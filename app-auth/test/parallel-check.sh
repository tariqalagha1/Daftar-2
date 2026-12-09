#!/usr/bin/env bash
# Run test suites in parallel on purpose, to prove dynamic port allocation
# prevents the collisions that fixed ports 8791-8801 used to cause.
set -u
cd "$(dirname "$0")"
suites=("$@")
if [ ${#suites[@]} -eq 0 ]; then suites=(json-money inventory backup-restore); fi
pids=()
for s in "${suites[@]}"; do
  node "test/$s.mjs" > "/tmp/suite-$s.log" 2>&1 &
  pids+=($!)
done
rc=0
for i in "${!suites[@]}"; do
  if wait "${pids[$i]}"; then :; else rc=1; fi
  echo "### ${suites[$i]}"
  tail -2 "/tmp/suite-${suites[$i]}.log"
done
exit $rc
