《冠军路》摄像头 WebGPU 本地测试包 · Mac 真机步骤
========================================================================
构建口径：基于线上 V0.345（https://37j9fxco3g2crbn6cw1.traesite.cn/）
构建性质：本地静态测试包，未发布线上，未修改应用版本号（仍为 V0.345）
改动范围：仅摄像头链路（camera.html / camera.js / camera-worker.js），
          判错链路、4 个 tab、17 点骨骼与现有 UI 均未改动。

一、包内关键文件
------------------------------------------------------------------------
camera-worker.js                    推理 Worker：优先 webgpu，失败自动回退 wasm
camera.js                           摄像头页：默认勾选 WebGPU，显示实际 EP / 线程
camera.html                         摄像头页：默认勾选「尝试 WebGPU」
assets/ort/webgpu/ort.webgpu.min.js                ORT 1.19.2 jsep 构建（312 KB）
assets/ort/webgpu/ort-wasm-simd-threaded.jsep.mjs  胶水（45 KB）
assets/ort/webgpu/ort-wasm-simd-threaded.jsep.wasm jsep wasm（约 20.3 MB）
assets/models/yolov8n-pose.onnx      YOLOv8n-pose，17 点（约 12.9 MB）
assets/ort/ort.min.js 等             主站「待判视频」链路原样保留，未改
serve.py / 启动.command              本地服务器（localhost + COOP/COEP + 正确 MIME）

二、启动（推荐，解压即跑）
------------------------------------------------------------------------
1. 解压整个文件夹（不要只把 html 拖出来，assets 目录必须同级）。
2. 双击「启动.command」。
   - 若 macOS 提示无法打开：右键 → 打开；或终端执行：
       cd <解压目录>
       python3 serve.py
   - 若没有 python3：先执行 xcode-select --install。
3. 脚本会自动打开：
       http://localhost:8123/camera.html
   主站入口（第 4 个 tab 是摄像头）：
       http://localhost:8123/index.html
   端口被占用时会自动切到 8124–8132，以终端打印的地址为准。
4. 不要用 file:// 直接打开，也不要用 python3 -m http.server：
   - file:// 不是安全上下文，getUserMedia 会被浏览器关闭；
   - 普通 http.server 不返回 COOP/COEP，也不保证 .mjs 的 MIME，
     会导致 wasm 多线程或 jsep 胶水加载失败。

三、Mac 真机测试步骤
------------------------------------------------------------------------
1. 浏览器
   - 推荐 Chrome / Edge 113+ 或 Safari 18+（macOS 14/15）。
   - 先在地址栏打开 chrome://gpu，搜索 WebGPU：
       "WebGPU: Hardware accelerated" 表示可用；
       若为 Disabled / Software only，先不要看性能，按第四节排查。
   - 也可在摄像头页控制台执行：!!navigator.gpu
       true  = 浏览器暴露了 WebGPU；
       false = 后续必然回退 wasm。
2. 打开摄像头页后先看右侧「性能」卡片：
   - 「尝试 WebGPU（实验，失败自动回退 wasm）」应默认处于勾选状态。
   - Execution Provider 初始为「—」，模型加载完成后才会变成实际值。
3. 点击画面中的「开启摄像头」，允许摄像头权限。
4. 等待模型下载/初始化完成（本地服务器通常几秒；首次走 WebGPU 还会编译
   着色器，可能更久，页面有进度条和「初始化中…」提示）。
5. 看 Execution Provider 与线程数：
   - EP = webgpu                 → WebGPU 会话创建成功；
   - EP = wasm（WebGPU 回退）    → WebGPU 创建失败，已自动回退 wasm；
   - EP = wasm（WebGPU 不可用）  → 浏览器未暴露 navigator.gpu；
   - EP = wasm                   → 手动取消了 WebGPU 勾选。
   - 线程数：始终显示实际配置的 wasm 线程数；
     WebGPU 时显示「4（wasm 备用）」这类形式（数字是 wasm 回退/CPU 节点线程）；
     wasm 时直接显示数字。走 serve.py（COOP/COEP）时通常为 2–4；
     若为 1，说明页面未 crossOriginIsolated。
6. 看单帧耗时与帧率（至少观察 10 秒）：
   - 单帧推理耗时：形如「xx ms（推理 xx / 预处理 xx）」；
   - 推理 FPS：默认目标 8 FPS，可切 5/8/10/15；
   - 视频 FPS / 绘制 FPS：应接近摄像头帧率，不随推理耗时明显下降。
   - 记录一组 WebGPU 与一组 wasm 的「单帧推理耗时 / 推理 FPS」用于对比。
7. 对比两个后端：
   - 取消勾选 WebGPU → Worker 自动重建并改走 wasm；
   - 再勾选 → Worker 重建并重新尝试 WebGPU；
   - 右侧日志会打印「重建推理 Worker：尝试 WebGPU / 回到 wasm」。
8. 失败回退日志（重点确认）：
   - 正常 WebGPU：
       尝试 WebGPU EP…
       WebGPU EP 就绪
       模型就绪 · … · EP=webgpu · threads=4
   - WebGPU 创建失败：
       尝试 WebGPU EP…
       WebGPU EP 创建失败（<原因>），自动回退 wasm
       模型就绪 · … · EP=wasm（WebGPU 回退） · threads=<n>
   - 浏览器无 navigator.gpu：
       当前浏览器未提供 navigator.gpu（需 Chrome/Edge 113+ 或 Safari 18+，
       且 https / localhost），自动回退 wasm
9. 判错链路回归（只点一下，不做完整判错）：
   打开 http://localhost:8123/index.html，确认 4 个 tab 都在、可切换；
   摄像头 tab 能正常嵌入并取流。本次未改 app.js / 判错规则 / 版本号。

四、如果 EP 一直是 wasm（WebGPU 没生效）
------------------------------------------------------------------------
按顺序排查：
1. 是否用 https 或 localhost 打开？http://192.168.x.x 不是安全上下文。
2. Chrome/Edge 是否 113+；Safari 是否 18+。
   Safari：开发 → 功能标志 → 确认 WebGPU 已启用。
3. chrome://gpu 里 WebGPU 是否为 Hardware accelerated；
   若显示 Software only / Disabled，说明当前机器或驱动没有可用 GPU 适配器。
4. 是否开了「节能/低功耗」或外接显卡切换；可重启浏览器再试。
5. 看页面日志中的具体失败原因（会原样打印）。
6. 如果是远程桌面 / 虚拟机 / 无头环境，WebGPU 往往不可用，回退 wasm 属预期。

五、本次验证边界（重要）
------------------------------------------------------------------------
- 沙箱内没有跑 WebGPU 性能测试，也没有启动软件适配器；只做了静态构建、
  文件完整性和一次短时 wasm 回退验证。
- 因此所有 WebGPU 性能数字必须在 Mac 真机上自行采集，不能引用沙箱结论。
- 本包未发布线上、未改线上版本号；线上仍是 V0.345。
- 线上「待判视频」链路依赖的 rtmw-m-256.onnx / rtmpose-hand5.onnx 在
  V0.345 线上本身就是 404，本次原样保留、未补文件；摄像头页不依赖它们。
