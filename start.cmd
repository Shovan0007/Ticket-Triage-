@echo off
cd /d "%~dp0"
title SAP Ticket Triage Agent (press Ctrl+C to stop)
echo.
echo  Starting the SAP Ticket Triage Agent...
echo  Open http://localhost:3000 when it says "Everything is running".
echo  Admin sign-in: username admin, password chosen during installation
echo  Press Ctrl+C to stop everything.
echo.
call npm run dev -- %*
echo.
pause
