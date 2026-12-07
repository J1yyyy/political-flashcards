@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20.10 or newer is required.
  pause
  exit /b 1
)
node -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>20 || (major===20 && minor>=10) ? 0 : 1)"
if errorlevel 1 (
  echo Node.js 20.10 or newer is required.
  pause
  exit /b 1
)
node server.mjs --open
pause
