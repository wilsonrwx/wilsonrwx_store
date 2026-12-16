#!/bin/bash
# 《冠军路》技术 DEMO 本地启动脚本（V0.346-dev · MediaPipe 摄像头版）
# 双击运行：在本目录起一个只监听 127.0.0.1 的静态服务器，并用默认浏览器打开。
# 说明：MediaPipe 的 wasm / ES module / 模型都通过 fetch 加载，必须走 http，
#       直接双击 index.html 用 file:// 打开会失败。
cd "$(dirname "$0")" || exit 1
PORT=8765
echo "站点目录：$(pwd)"
echo "地址：http://127.0.0.1:${PORT}/index.html"
python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null' EXIT INT TERM
sleep 1
open "http://127.0.0.1:${PORT}/index.html"
echo "服务已启动，按 Ctrl+C 停止。"
wait $PID
