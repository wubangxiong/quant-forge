@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QuantForge

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或以上版本：https://nodejs.org
  pause
  exit /b 1
)

rem 如需离线联调（不调用真实 DeepSeek，仅演示界面与回测链路），取消下一行注释：
rem set LLM_MOCK=1
rem 如不想在页面「设置」里填 Key，可取消下一行注释并改成自己的 Key：
rem set DEEPSEEK_API_KEY=sk-xxxxxxxx

echo 正在启动 QuantForge ...（按 Ctrl+C 停止服务）
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep 2; Start-Process 'http://127.0.0.1:8787/'"
node server.js
pause
