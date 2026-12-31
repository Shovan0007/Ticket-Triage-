#!/usr/bin/env bash
# Start the SAP Ticket Triage Agent. Press Ctrl+C to stop everything.
cd "$(dirname "$0")" || exit 1
echo
echo " Starting the SAP Ticket Triage Agent..."
echo " Open http://localhost:3000 when it says \"Everything is running\"."
echo " Admin sign-in: username admin, password chosen during installation"
echo " Press Ctrl+C to stop everything."
echo
exec npm run dev -- "$@"
