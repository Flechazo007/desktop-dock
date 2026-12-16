@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo 正在安装依赖...
  call npm install
)
echo 启动桌面收纳坞（关闭此窗口即退出程序）...
"node_modules\electron\dist\electron.exe" . --dev
pause
