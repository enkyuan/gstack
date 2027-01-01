#!/usr/bin/env bash
# skip-dpapi-test.sh: call before running tests on Windows.
#
# One test decrypts a cookie with a key that Windows ties to the user account (DPAPI). Avrea's
# Windows runners refuse to create such a key for any program. While they do, this turns that one
# test off in the job's checkout and says so; every other test still runs. Once the runner can
# create a key, this does nothing. It fails if it cannot find the test.
set -euo pipefail
file=browse/test/cookie-import-node.test.ts

# shellcheck disable=SC2016 # $null belongs to PowerShell.
if powershell.exe -NoProfile -NonInteractive -Command 'Add-Type -AssemblyName System.Security; [void][System.Security.Cryptography.ProtectedData]::Protect([byte[]](1,2,3), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)' > /dev/null 2>&1; then
  exit 0
fi
sed -i.orig "/with real DPAPI/s/test\.skipIf(process\.platform !== 'win32')(/test.skipIf(true)(/" "$file"
rm "$file.orig"
grep -q "test\.skipIf(true)(.*with real DPAPI" "$file" || { echo "::error::$file has changed; update $0"; exit 1; }
echo "::warning::Turned off the 'real DPAPI' test in $file: this runner cannot create a DPAPI key for its user."
