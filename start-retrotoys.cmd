@echo off
rem RetroToys: double-click launcher for the PowerShell dev server.
rem Uses -ExecutionPolicy Bypass because a fresh Windows profile is often "Restricted".
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\start-dev.ps1" %*
set "code=%ERRORLEVEL%"
if not "%code%"=="0" pause
exit /b %code%
