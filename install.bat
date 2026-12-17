@echo off
setlocal
chcp 65001 >nul 2>&1
title Agent Live Explorer - Orca IDE Installer

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

set "SKIP_PAUSE=0"
for %%A in (%*) do (
  if /I "%%~A"=="--no-pause" set "SKIP_PAUSE=1"
  if /I "%%~A"=="-NoPause" set "SKIP_PAUSE=1"
  if /I "%%~A"=="--help" set "SKIP_PAUSE=1"
  if /I "%%~A"=="-Help" set "SKIP_PAUSE=1"
  if /I "%%~A"=="-h" set "SKIP_PAUSE=1"
  if /I "%%~A"=="--check-only" set "SKIP_PAUSE=1"
  if /I "%%~A"=="-CheckOnly" set "SKIP_PAUSE=1"
)

if "%SKIP_PAUSE%"=="0" (
  echo.
  pause
)

exit /b %EXIT_CODE%
