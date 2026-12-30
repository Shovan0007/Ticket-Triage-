@echo off
setlocal
cd /d "%~dp0"
title SAP Ticket Triage Agent - Installer
echo.
echo  SAP Ticket Triage Agent - Installer
echo  ===================================
echo.
where node >nul 2>nul
if errorlevel 1 goto nonode
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODEMAJOR=%%v
if %NODEMAJOR% LSS 22 goto oldnode
node installer\install.js %*
echo.
pause
exit /b %errorlevel%

:oldnode
echo  Node.js %NODEMAJOR% is installed, but version 22 or newer is required.
goto getnode

:nonode
echo  Node.js is not installed. The app and this installer need Node.js 22 or newer.

:getnode
echo.
where winget >nul 2>nul
if errorlevel 1 goto manualnode
choice /C YN /M " Install Node.js LTS now with winget (Microsoft's package manager)"
if errorlevel 2 goto manualnode
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
echo.
echo  Node.js installed. Close this window and double-click install.cmd again
echo  (Windows only picks up the new PATH in a new window).
echo.
pause
exit /b 0

:manualnode
echo  Opening https://nodejs.org - install the LTS version, then double-click install.cmd again.
start "" "https://nodejs.org/en/download"
echo.
pause
exit /b 1
