@echo off
rem Starts Vesper: installs it on first use, then runs it and opens the browser.
rem Options are passed to scripts\windows\start.ps1:
rem   start.bat -Port 1738   use another port (saved; the default is 1738)
rem   start.bat -Install     rebuild after "git pull"
rem   start.bat -NoBrowser   do not open the browser
setlocal
title Vesper
cd /d "%~dp0"
where powershell.exe >nul 2>nul || (echo Windows PowerShell was not found. & pause & exit /b 1)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start.ps1" %*
set "VESPER_EXIT=%ERRORLEVEL%"
if not "%VESPER_EXIT%"=="0" (
  echo.
  echo Vesper stopped with exit code %VESPER_EXIT%. The messages above say why.
  pause
)
exit /b %VESPER_EXIT%
