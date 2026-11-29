@echo off
chcp 65001 >nul
for %%I in ("%~dp0..\server") do set "CCGADESKTOP_DIR=%%~fI"
cd /d "%~dp0"
echo ============================================
echo  cc-GAdesktop Desktop
echo  server: %CCGADESKTOP_DIR%
echo ============================================
if not exist "node_modules\electron" (
  echo [!] 还没有安装依赖，请先运行: npm install
  pause
  exit /b 1
)
call npm start
