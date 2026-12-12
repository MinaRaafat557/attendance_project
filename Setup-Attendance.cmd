@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0hardware\terminal_lan\attendance.ps1" -Mode Setup %*
set "result=%ERRORLEVEL%"
echo.
pause
exit /b %result%
