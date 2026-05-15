@echo off
REM AI Browser Agent Native Host install script (Windows)
REM NOTE: For a more reliable experience prefer install.ps1 (see README).

setlocal EnableDelayedExpansion

echo ===================================
echo  AI Browser Agent Native Host Setup
echo ===================================
echo.

REM Determine script directory
set "SCRIPT_DIR=%~dp0"
set "HOST_NAME=ai_browser_agent"

REM Locate node.exe dynamically via `where`
set "NODE_PATH="
for /f "usebackq delims=" %%P in (`where node 2^>nul`) do (
    if not defined NODE_PATH set "NODE_PATH=%%P"
)

if not defined NODE_PATH (
    echo X Node.js 18+ is required
    echo   Please install it from https://nodejs.org/
    pause
    exit /b 1
)

for /f "tokens=1" %%v in ('"!NODE_PATH!" -v') do set "NODE_VER=%%v"
echo Node.js: !NODE_PATH! (!NODE_VER!)

REM Install dependencies
echo.
echo Installing dependencies...
pushd "%SCRIPT_DIR%"
call npm install --production 2>nul || call npm install
if errorlevel 1 (
    echo X Failed to install native host dependencies
    popd
    pause
    exit /b 1
)
popd

REM Get extension ID
echo.
set /p "EXTENSION_ID=Enter your Chrome extension ID: "

if "%EXTENSION_ID%"=="" (
    echo X Extension ID cannot be empty
    pause
    exit /b 1
)

REM Rewrite run.bat to use the resolved node.exe
set "RUN_BAT=%SCRIPT_DIR%run.bat"
(
    echo @echo off
    echo setlocal
    echo cd /d "%%~dp0"
    echo "!NODE_PATH!" "%%~dp0index.js"
) > "!RUN_BAT!"

REM Generate manifest
set "HOST_PATH=%SCRIPT_DIR%run.bat"
set "HOST_PATH=%HOST_PATH:\=\\%"

(
echo {
echo   "name": "%HOST_NAME%",
echo   "description": "AI Browser Agent Native Host - Terminal Operations",
echo   "path": "%HOST_PATH%",
echo   "type": "stdio",
echo   "allowed_origins": [
echo     "chrome-extension://%EXTENSION_ID%/"
echo   ]
echo }
) > "%SCRIPT_DIR%manifest.json"

REM Write registry entries
echo.
echo Writing Native Messaging registry entries...

set "REG_KEY=HKCU\Software\Google\Chrome\NativeMessagingHosts\%HOST_NAME%"
reg add "%REG_KEY%" /ve /t REG_SZ /d "%SCRIPT_DIR%manifest.json" /f >nul

set "REG_KEY_EDGE=HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%HOST_NAME%"
reg add "%REG_KEY_EDGE%" /ve /t REG_SZ /d "%SCRIPT_DIR%manifest.json" /f >nul 2>nul

echo.
echo ===================================
echo  Setup complete
echo ===================================
echo.
echo Next steps:
echo   1. Restart Chrome completely
echo   2. Open the AI Browser Agent extension
echo   3. Try: "执行本地命令 dir"
echo.
echo Runner path:   !RUN_BAT!
echo Manifest path: %SCRIPT_DIR%manifest.json
echo.
pause
