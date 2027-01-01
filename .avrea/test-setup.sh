#!/usr/bin/env bash
# Prepares a Linux runner for the free test suite: packages, Chromium, generated files and the
# binaries that the suite drives.
set -euo pipefail
cd "$(dirname "$0")/.."
source .avrea/parallel.sh

# Some tests create repositories, and a pull request's checkout has no local main while a push has.
git config --global user.email free-tests-ci@gstack.test
git config --global user.name 'Free Tests CI'
git config --global init.defaultBranch main
git config --global --add safe.directory '*'
git checkout -q -B main
# Avrea clones from its own mirror; the tests read the Git host from this address.
git remote set-url origin "https://github.com/$GITHUB_REPOSITORY"

system_packages() {
  # Xvfb for headed browsers, poppler for the PDF tests, an emoji font for the render test, zsh for the portability tests.
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xvfb x11-utils poppler-utils fonts-noto-color-emoji zsh
}

chromium() {
  npx playwright install chromium
  local chrome
  chrome=$(node -p 'require("playwright").chromium.executablePath()')
  # Chromium keeps its sandbox on, which needs its helper to be setuid root.
  sudo install -T -o root -g root -m 4755 "${chrome%/*}/chrome_sandbox" "${chrome%/*}/chrome-sandbox"
}

bun install --frozen-lockfile
start system-packages system_packages
start chromium chromium
start host-skill-docs bun run gen:skill-docs --host all
start xterm-assets bun run vendor:xterm
start node-server bash browse/scripts/build-node-server.sh
finish
start binaries bun run build:gates
finish
