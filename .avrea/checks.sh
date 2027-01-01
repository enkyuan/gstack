#!/usr/bin/env bash
# The checks of ci.yml that run no test suite, side by side on one machine.
# ci.yml has installed the dependencies and sets:
#   BASE          the commit this change is compared with: a pull request's base, or main before the push
#   PR_NUMBER, PR_HEAD_SHA, PR_AUTHOR   set on pull requests only
set -euo pipefail
cd "$(dirname "$0")/.."
source .avrea/parallel.sh
# test/bun-entry-isolation.test.ts requires this line and the flags that use it.
GSTACK_BUN_CONFIG=/dev/null; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSTACK_BUN_CONFIG=NUL; fi ;; esac

# A push that rewrote main names a commit this checkout lacks; compare with the parent then.
BASE=$(git rev-parse --verify --quiet "$BASE^{commit}" || git rev-parse HEAD^1)

ACTIONLINT_VERSION=1.7.11
ACTIONLINT_SHA256=900919a84f2229bac68ca9cd4103ea297abc35e9689ebb842c6e34a3d1b01b0a
SHELLCHECK_VERSION=0.11.0
SHELLCHECK_SHA256=b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6

# Both linters as pinned release binaries: the image's shellcheck is older.
tools=$RUNNER_TEMP/lint-tools
mkdir -p "$tools"
fetch() { curl -fsSL --retry 3 --retry-all-errors --retry-delay 2 --max-time 60 "$1" -o "$2"; }
fetch "https://github.com/rhysd/actionlint/releases/download/v$ACTIONLINT_VERSION/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" "$tools/actionlint.tgz" &
fetch "https://github.com/koalaman/shellcheck/releases/download/v$SHELLCHECK_VERSION/shellcheck-v$SHELLCHECK_VERSION.linux.x86_64.tar.gz" "$tools/shellcheck.tgz" &
wait
printf '%s  %s\n' "$ACTIONLINT_SHA256" "$tools/actionlint.tgz" "$SHELLCHECK_SHA256" "$tools/shellcheck.tgz" | sha256sum -c -
tar -xzf "$tools/actionlint.tgz" -C "$tools" actionlint
tar -xzf "$tools/shellcheck.tgz" -C "$tools" --strip-components=1 "shellcheck-v$SHELLCHECK_VERSION/shellcheck"

# Same rule as .github/workflows/actionlint.yml: these ShellCheck codes only suggest a tidier way
# to write the same thing, so they do not fail.
workflow_lint() {
  local style='^shellcheck reported issue in this script: SC(1135|2000|2001|2002|2003|2004|2006|2007|2116|2126|2129|2143|2219|2233|2234|2235|2236|2237|2268|2321|2322|2323|2331|2335):style:'
  "$tools/actionlint" -shellcheck "$tools/shellcheck" -color -ignore "$style"
  "$tools/actionlint" -config-file .avrea/actionlint.yaml -shellcheck "$tools/shellcheck" -color -ignore "$style" .avrea/workflows/*.yml
}

shell_lint() {
  "$tools/shellcheck" --severity=error setup scripts/build.sh scripts/build-app.sh scripts/write-version-files.sh \
    browse/scripts/build-node-server.sh scripts/ubicloud/ubi-runner.sh scripts/ubicloud/setup-free-suite.sh scripts/ubicloud/test-free.sh
  "$tools/shellcheck" --external-sources --severity=warning .avrea/*.sh
}

typecheck() { bun run typecheck; }
typecheck_tests() { bun run typecheck:test; }

# Added lines only. The excluded paths hold planted credential-shaped strings.
credential_scan() {
  git diff --unified=0 --no-color "$BASE" HEAD -- . ':(exclude)test/fixtures/**' ':(exclude)browse/test/fixtures/**' \
    ':(exclude)docs/evals/**' ':(exclude)test/helpers/security-bench*' | node .github/scripts/gate-secret-scan.mjs
}

# Findings are warnings; it fails only when the lint itself breaks.
changelog_wording() { bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" bin/gstack-prose-lint CHANGELOG.md --unreleased --annotate; }

# The list of test files allowed to take over 60 s may only shrink against BASE.
slow_test_ratchet() { GSTACK_FREE_SEED_BASE=$BASE bun test test/free-seed-ratchet.test.ts; }

# A docs-only pull request: the links on the lines it added resolve.
doc_links() {
  local code=0
  bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" bin/gstack-docs-only --base "$BASE" --head HEAD || code=$?
  case $code in
    0) ;;
    1) echo 'Not docs only: nothing to check.'; return ;;
    *) return "$code" ;;
  esac
  git diff --name-only -z --diff-filter=AMR "$BASE" HEAD -- '*.md' | xargs -0 -r bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" scripts/check-doc-links.ts --base "$BASE"
}

# The pull request leaves VERSION alone and brings a changelog fragment (changelog.d/README.md).
# Reading the versions that other open pull requests claim needs a GitHub token, which Avrea CI
# does not provide, so that half of the gate reports itself offline.
version_gate() {
  local head=$RUNNER_TEMP/pr-head gate=$PWD
  git worktree add -q --detach "$head" "$PR_HEAD_SHA"
  echo '{"offline":true}' > "$RUNNER_TEMP/next.json"
  cd "$head"
  PR_VERSION=$(tr -d '[:space:]' < VERSION) BASE_REF=main HEAD_SHA=$PR_HEAD_SHA PR_CHANGED_FILES=$(git diff --name-only "$BASE" "$PR_HEAD_SHA") \
    bun --no-env-file --config="${GSTACK_BUN_CONFIG:-/dev/null}" --tsconfig-override="${GSTACK_BUN_CONFIG:-/dev/null}" "$gate/scripts/compare-pr-version.ts" "$RUNNER_TEMP/next.json" "$PR_NUMBER"
}

start workflow-lint workflow_lint
start shell-lint shell_lint
start typecheck typecheck
start typecheck-tests typecheck_tests
start credential-scan credential_scan
start changelog-wording changelog_wording
start slow-test-ratchet slow_test_ratchet
if [ -n "${PR_NUMBER:-}" ]; then
  start doc-links doc_links
  start version-gate version_gate
fi
status=0
finish || status=1

# Last and alone, because it rewrites the generated SKILL.md files the checks above read.
skill_docs() {
  bun run gen:skill-docs --host all
  git diff --exit-code || { echo 'Generated SKILL.md files are stale. Run: bun run gen:skill-docs --host all'; return 1; }
  local strays
  strays=$(git status --porcelain --untracked-files=all | grep '^??' || true)
  [ -z "$strays" ] || { echo "The generator wrote files that are neither committed nor ignored:"; echo "$strays"; return 1; }
}
start skill-docs skill_docs
finish || status=1
exit "$status"
