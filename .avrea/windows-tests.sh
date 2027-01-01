#!/usr/bin/env bash
# windows-tests.sh <list>: run the listed test files (one per line) on Windows, one at a time.
#
# One test decrypts a cookie with a key that Windows ties to the user account (DPAPI). Avrea's
# Windows runners refuse to create such a key for any program. While they do, this leaves out that
# one test, says so, and runs the rest of its file. Once the runner can do it, the test runs again.
set -euo pipefail
list=$1
dpapi_file=browse/test/cookie-import-node.test.ts

dpapi_works() {
  # shellcheck disable=SC2016 # $null belongs to PowerShell.
  powershell.exe -NoProfile -NonInteractive -Command 'Add-Type -AssemblyName System.Security; [void][System.Security.Cryptography.ProtectedData]::Protect([byte[]](1,2,3), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)' > /dev/null 2>&1
}

mkdir -p "$TEMP"
if grep -qxF "$dpapi_file" "$list" && ! dpapi_works; then
  echo "::warning::Left out the 'real DPAPI' test in $dpapi_file: this runner cannot create a DPAPI key for its user."
  bun test "$dpapi_file" -t '^(?!.*with real DPAPI)'
  grep -vxF "$dpapi_file" "$list" > "$list.rest" || true
  list=$list.rest
fi
if [ -s "$list" ]; then
  GSTACK_FREE_JOBS=1 GSTACK_FREE_RETRY_FLAKY=1 bun run scripts/test-free-shards.ts --files-from "$list"
fi
