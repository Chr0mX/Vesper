@echo off
rem Removes what an older Vesper installation left outside this folder:
rem C:\ProgramData\Vesper (move it here or delete it, you are asked first), the machine
rem variable VESPER_DATA_DIR, an old background task and firewall rules for old ports.
setlocal
title Vesper clean-up
cd /d "%~dp0"
where powershell.exe >nul 2>nul || (echo Windows PowerShell was not found. & pause & exit /b 1)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\cleanup-old.ps1"
exit /b %ERRORLEVEL%
