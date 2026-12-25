@echo off
rem Starts the Weraje Ale name recorder and opens it in the browser. Keep this window open while recording.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed - https://nodejs.org & pause & exit /b 1)
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:8890"
node server.mjs
pause
