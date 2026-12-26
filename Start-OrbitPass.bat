@echo off
rem OrbitPass launcher - clears inherited Electron mode flags and starts the widget
setlocal
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
endlocal
