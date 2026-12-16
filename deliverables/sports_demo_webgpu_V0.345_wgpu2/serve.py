#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地静态服务器（Mac 真机测试用，仅监听 127.0.0.1）。

为什么不用 python3 -m http.server：
1. WebGPU / 摄像头要求安全上下文，localhost 满足；
2. jsep 版 ORT 的 .mjs 必须按 JavaScript MIME 返回，否则动态 import 失败；
3. wasm 多线程需要 SharedArrayBuffer，页面必须带 COOP/COEP 响应头。
"""

import http.server
import os
import sys
import threading
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
START_PORT = int(os.environ.get("PORT", "8123"))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "text/javascript; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".wasm": "application/wasm",
        ".onnx": "application/octet-stream",
        ".json": "application/json; charset=utf-8",
        ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # 多线程 wasm 需要 crossOriginIsolated；摄像头需要安全上下文（localhost 已满足）
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("[serve] " + (fmt % args) + "\n")


def main():
    os.chdir(ROOT)
    server = None
    port = START_PORT
    for candidate in range(START_PORT, START_PORT + 10):
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", candidate), Handler)
            port = candidate
            break
        except OSError:
            continue
    if server is None:
        print("端口 %d-%d 都被占用，请关闭占用程序后重试。" % (START_PORT, START_PORT + 9))
        sys.exit(1)

    url = "http://localhost:%d/camera.html" % port
    print("=" * 64)
    print("本地 WebGPU 测试站点已启动：%s" % url)
    print("主站（第 4 个 tab 是摄像头）：http://localhost:%d/index.html" % port)
    print("按 Ctrl+C 停止。")
    print("=" * 64)

    threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
