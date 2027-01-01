# shellcheck shell=bash
# Source this file to run checks side by side: `start <name> <command...>` for each one, then
# `finish`. Each check's output is printed whole with its exit code and seconds: first the checks
# that passed, then the ones that failed. `finish` returns 1 when any check failed.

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

parallel_print() {
  echo "::group::$1: exit $2, $(cat "$PARALLEL_LOGS/$1.seconds" 2> /dev/null || echo '?') s"
  cat "$PARALLEL_LOGS/$1.log"
  echo '::endgroup::'
}

finish() {
  local failed=() codes=() at code
  for at in "${!PARALLEL_NAMES[@]}"; do
    code=0
    wait "${PARALLEL_PIDS[$at]}" || code=$?
    codes+=("$code")
    [ "$code" -ne 0 ] || parallel_print "${PARALLEL_NAMES[$at]}" 0
  done
  for at in "${!PARALLEL_NAMES[@]}"; do
    if [ "${codes[$at]}" -ne 0 ]; then
      parallel_print "${PARALLEL_NAMES[$at]}" "${codes[$at]}"
      failed+=("${PARALLEL_NAMES[$at]}")
    fi
  done
  PARALLEL_NAMES=()
  PARALLEL_PIDS=()
  [ "${#failed[@]}" -eq 0 ] || { echo "::error::Failed: ${failed[*]}"; return 1; }
}
