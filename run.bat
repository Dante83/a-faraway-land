@echo off
rem Starts the A-Faraway-Land editor, installing its dependencies first if they are missing.
rem Uses pnpm when it is installed, otherwise npm.
cd /d "%~dp0editor"

where pnpm >nul 2>nul
if %errorlevel%==0 (set PM=pnpm) else (
  where npm >nul 2>nul
  if errorlevel 1 (
    echo Node.js is required, it includes npm: https://nodejs.org/
    exit /b 1
  )
  set PM=npm
)

if not exist node_modules (
  echo Installing editor dependencies with %PM%...
  call %PM% install
)

call %PM% run dev
