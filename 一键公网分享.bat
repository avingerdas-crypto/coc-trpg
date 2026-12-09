@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动跑团服务器...
start "COC Server" node server.js
timeout /t 2 >nul
echo.
echo ==== 正在创建免费公网链接（Cloudflare Quick Tunnel，无需注册）====
echo 稍等几秒，看到 https://xxxx.trycloudflare.com 后，把它发给朋友即可。
echo 关闭此窗口即停止公网访问；存档保存在 data\rooms\ 中，不会丢失。
echo.
bin\cloudflared.exe tunnel --no-autoupdate --url http://127.0.0.1:7700
echo.
echo ==== Cloudflare 不可用（可能是 429 限流），改用 localhost.run 备用隧道 ====
echo 看到 https://xxxx.lhr.life 后发给朋友（免费版网址会定期更换）。
echo.
ssh -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -R 80:127.0.0.1:7700 nokey@localhost.run
pause
