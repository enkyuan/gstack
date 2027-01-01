# shellcheck shell=bash
# Source this file to run checks side by side: `start <name> <command...>` for each one, then
# `finish`. Each check's output is printed whole, in the order the checks were started, with its
# exit code and seconds. `finish` returns 1 when any check failed.

PARALLEL_LOGS=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/parallel.XXXXXX")
PARALLEL_NAMES=()
PARALLEL_PIDS=()

start() {
  local name=$1
  shift
  (
    began=$SECONDS
    # A check may be a function, and it must stop at its first failing line. `set -e` only works
    # there when the subshell is a plain command: not part of an `if`, `&&` or `||`.
    set +e
    (set -euo pipefail; "$@") > "$PARALLEL_LOGS/$name.log" 2>&1
    code=$?
    echo "$((SECONDS - began))" > "$PARALLEL_LOGS/$name.seconds"
    exit "$code"
  ) &
  PARALLEL_NAMES+=("$name")
  PARALLEL_PIDS+=("$!")
}

finish() {
  local failed=() at name code
  for at in "${!PARALLEL_NAMES[@]}"; do
    name=${PARALLEL_NAMES[$at]}
    code=0
    wait "${PARALLEL_PIDS[$at]}" || code=$?
    echo "::group::$name: exit $code, $(cat "$PARALLEL_LOGS/$name.seconds" 2> /dev/null || echo '?') s"
    cat "$PARALLEL_LOGS/$name.log"
    echo '::endgroup::'
    if [ "$code" -ne 0 ]; then
      failed+=("$name")
      echo "::error::$name failed (exit $code)"
    fi
  done
  PARALLEL_NAMES=()
  PARALLEL_PIDS=()
  [ "${#failed[@]}" -eq 0 ] || { echo "Failed: ${failed[*]}"; return 1; }
}
