#!/bin/bash
# macOS：双击本文件即可启动本地测试站点（会自动打开摄像头页）。
# 若提示“无法打开”，请在“系统设置 → 隐私与安全性”允许，或右键 → 打开。
cd "$(dirname "$0")" || exit 1

if ! command -v python3 >/dev/null 2>&1; then
  echo "未找到 python3。请先安装 Xcode Command Line Tools：xcode-select --install"
  echo "按任意键关闭…"
  read -n 1 -s
  exit 1
fi

exec python3 serve.py
