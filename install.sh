#!/usr/bin/env bash
# SAP Ticket Triage Agent installer for macOS and Linux.  Usage: ./install.sh   (or: bash install.sh)
cd "$(dirname "$0")" || exit 1
echo
echo " SAP Ticket Triage Agent - Installer"
echo " ==================================="
echo
need_node() {
  echo " The app and this installer need Node.js 22 or newer."
  if [ "$(uname)" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    read -r -p " Install Node.js now with Homebrew? [Y/n] " a
    case "$a" in [nN]*) ;; *) brew install node && exec "$0" "$@";; esac
  fi
  echo
  echo " Install Node.js 22 LTS, then run ./install.sh again:"
  echo "   macOS:          https://nodejs.org/en/download   (or: brew install node)"
  echo "   Linux (any):    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash"
  echo "                   then open a new terminal and run: nvm install 22"
  echo "   Debian/Ubuntu:  https://github.com/nodesource/distributions"
  exit 1
}
command -v node >/dev/null 2>&1 || need_node "$@"
major=$(node -p "process.versions.node.split('.')[0]")
if [ "$major" -lt 22 ]; then echo " Node.js $major is installed, but version 22 or newer is required."; need_node "$@"; fi
chmod +x start.sh start.command install.command 2>/dev/null
exec node installer/install.js "$@"
