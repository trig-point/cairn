@echo off
setlocal
set "ERRORLEVEL="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -KeepWindowOpen %*
set "code=%ERRORLEVEL%"
exit /b %code%
