@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js 20+ not found in PATH.
  echo Install Node.js 20+ first, then run this again.
  echo.
  pause
  exit /b 1
)

echo.
echo   Starting engineering check agent...
echo   Keep this window open while you use the page.
echo   Press Ctrl+C or close this window to stop it.
echo.

node bin\server.mjs --open

echo.
echo   Server stopped.
pause
