@echo off
rem Updates Vesper from GitHub (git pull), rebuilds and starts it again. Data and settings are kept.
rem   update.bat -NoBrowser   do not open the browser afterwards
setlocal
title Vesper update
cd /d "%~dp0"
where powershell.exe >nul 2>nul || (echo Windows PowerShell was not found. & pause & exit /b 1)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\update.ps1" %*
set "VESPER_EXIT=%ERRORLEVEL%"
if not "%VESPER_EXIT%"=="0" (
  echo.
  echo The update stopped with exit code %VESPER_EXIT%. The messages above say why.
  pause
)
exit /b %VESPER_EXIT%
