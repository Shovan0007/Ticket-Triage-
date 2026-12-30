#!/usr/bin/env bash
# macOS: double-click to install.
cd "$(dirname "$0")" || exit 1
bash ./install.sh
echo
read -r -p "Press Enter to close this window."
