/* 摄像头实时骨骼点演示（V0.345 性能补丁）
 * 独立入口：getUserMedia 取流 → 主线程按 rAF 绘制 → 按节流频率把帧交给 Worker 推理
 * （yolov8n-pose.onnx 输出 56 = 4 框 + 1 人置信度 + 17×3 关键点，一次推理即得框与骨骼）
 * → 骨架用「最近一次」推理结果叠加，推理与视频刷新彻底解耦。
 *
 * 性能补丁要点：
 *   1. 推理、letterbox、张量化、解码/NMS 全部在 camera-worker.js 内完成，主线程只剩 drawImage + 骨架；
 *   2. 推理节流到 5/8/10/15 FPS（默认 8），视频刷新仍按显示器 rAF（30/60 FPS）走；
 *   3. 单帧只允许一个在飞请求（backpressure），不会排队堆积、不会重复创建 session；
 *   4. 面板新增 视频 FPS / 绘制 FPS / 推理 FPS / 单帧耗时 / EP / wasm 线程 / 主线程长任务。
 *
 * 边界：只做通用骨骼点演示，不接泳姿判错、不写 IndexedDB、不改「上传视频 → 判错」链路。
 */
(function () {
  'use strict';

  // 作为主站第 4 个 tab 时以 iframe 嵌入：隐藏本页工具条，画面按可用高度铺满
  var IS_EMBED = window.self !== window.top || /[?&]embed=1/.test(window.location.search);
  if (IS_EMBED) document.body.classList.add('is-embed');

  // 与 app.js 同口径：资源前缀由脚本自身 URL 推导，兼容本地根目录与静态挂载
  var ASSET_BASE = (function () {
    try {
      var s = document.currentScript;
      if (s && s.src) return new URL('.', s.src).pathname;
    } catch (e) {}
    return '/';
  })();

  var MODEL_URL = new URL(ASSET_BASE + 'assets/models/yolov8n-pose.onnx', document.baseURI).href;
  var WORKER_URL = new URL(ASSET_BASE + 'camera-worker.js', document.baseURI).href;

  var IN_SIZE = 640;          // 与 app.js 的 DET_SIZE 一致
  var CONF_MIN = 0.35;        // 人体框置信度下限（同 app.js DET_SCORE_MIN）
  var KPT_MIN = 0.3;          // 关键点绘制下限（同 app.js KPT_SCORE_MIN）
  var IOU_MAX = 0.45;         // NMS 阈值（同 app.js）
  var MAX_PERSONS = 4;        // 每帧最多画几个人的骨骼
  var MIN_BOX_AREA = 0.0015;  // 过小框多为反光误检（同 app.js）
  var POSE_MIN_MEAN = 0.22;   // 关键点平均置信度下限，低于此值只画框

  var DEFAULT_INFER_RATE = 8; // 推理目标帧率（5–10 FPS 足够，视频刷新不受影响）
  var RATES = [5, 8, 10, 15];

  var COCO_SKELETON = [
    [0, 1], [0, 2], [1, 3], [2, 4],
    [5, 6], [5, 7], [7, 9], [6, 8], [8, 10],
    [5, 11], [6, 12], [11, 12],
    [11, 13], [13, 15], [12, 14], [14, 16]
  ];

  // ---------------------------------------------------------------- DOM
  function $(id) { return document.getElementById(id); }
  var video = $('camVideo');
  var canvas = $('camCanvas');
  var ctx = canvas.getContext('2d');
  var placeholder = $('camPlaceholder');
  var hud = $('camHud');
  var btnStart = $('camStart');
  var btnStop = $('camStop');
  var btnRetryModel = $('camRetryModel');
  var swBones = $('swBones');
  var swBoxes = $('swBoxes');
  var swMirror = $('swMirror');
  var swWebgpu = $('camWebgpu');
  var rateSelect = $('camRate');
  var deviceWrap = $('camDeviceWrap');
  var deviceSelect = $('camDevice');
  var progressWrap = $('camProgress');
  var progressBar = $('camProgressBar');
  var logEl = $('camLog');

  // ---------------------------------------------------------------- 状态
  var worker = null;
  var workerReady = false;
  var workerBusy = false;
  var bitmapPending = false;
  var workerInfo = { ep: '—', threads: 0, input: 'images', output: 'output0' };
  var modelLoading = false;
  var preferWebgpu = true;   // 本地 WebGPU 测试构建：默认优先 WebGPU，失败由 Worker 自动回退 wasm

  var stream = null;
  var loopId = 0;
  var running = false;

  var inferRate = DEFAULT_INFER_RATE;
  var lastPostAt = 0;
  var inferSeq = 0;
  var inferDone = 0;

  // 指标窗口（每 1 秒结算一次，避免频繁写 DOM）
  var winAt = 0;
  var winInfer = 0;
  var winVideo = 0;
  var winDraw = 0;
  var fps = 0;            // 推理 FPS
  var videoFps = 0;       // 摄像头解码帧率（rVFC）
  var drawFps = 0;        // 主线程绘制帧率（rAF）
  var useVfc = false;
  var lastCost = 0;
  var lastRunMs = 0;
  var lastPrepMs = 0;

  var longCount = 0;
  var longMax = 0;

  var persons = [];
  var personCount = 0;

  function log(msg) {
    var t = new Date();
    var hh = ('0' + t.getHours()).slice(-2);
    var mm = ('0' + t.getMinutes()).slice(-2);
    var ss = ('0' + t.getSeconds()).slice(-2);
    logEl.textContent += '[' + hh + ':' + mm + ':' + ss + '] ' + msg + '\n';
    var lines = logEl.textContent.split('\n');
    if (lines.length > 40) logEl.textContent = lines.slice(-40).join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setPerm(text) { $('stPerm').textContent = text; }
  function setDevice(text) { $('stDevice').textContent = text; }
  function setModel(text) { $('stModel').textContent = text; }
  function setInfer(text) { $('stInfer').textContent = text; }

  function showProgress(pct) {
    if (pct == null) { progressWrap.hidden = true; return; }
    progressWrap.hidden = false;
    progressBar.style.width = Math.max(0, Math.min(100, pct * 100)).toFixed(1) + '%';
  }

  // ---------------------------------------------------------------- 主线程长任务
  // 只统计本页主线程的 longtask（>50ms）。改造前每帧都是 400ms+ 长任务，改造后应接近 0。
  try {
    if (typeof PerformanceObserver === 'function') {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (e) {
          if (e.duration > 50) {
            longCount += 1;
            if (e.duration > longMax) longMax = e.duration;
          }
        });
      }).observe({ entryTypes: ['longtask'] });
    }
  } catch (e) {}

  // ---------------------------------------------------------------- Worker
  function onWorkerMessage(e) {
    var m = e.data;
    if (!m || !m.type) return;
    if (m.type === 'log') { log(m.msg); return; }
    if (m.type === 'progress') {
      if (m.phase === 'download') {
        setModel('下载中 ' + Math.round((m.pct || 0) * 100) + '%');
        showProgress(m.pct);
      } else {
        setModel('初始化中…');
      }
      return;
    }
    if (m.type === 'ready') {
      workerReady = true;
      modelLoading = false;
      showProgress(null);
      workerInfo.ep = m.ep || 'wasm';
      workerInfo.threads = m.threads || 1;
      workerInfo.input = m.input || 'images';
      workerInfo.output = m.output || 'output0';
      setModel(m.reuse ? '就绪' : '就绪 · ' + (m.loadMs / 1000).toFixed(1) + 's');
      $('stEp').textContent = workerInfo.ep;
      $('stThreads').textContent = workerInfo.ep === 'webgpu'
        ? workerInfo.threads + '（wasm 备用）'
        : String(workerInfo.threads);
      log('模型就绪 · 输入 ' + JSON.stringify(workerInfo.input) + ' · 输出 ' +
        JSON.stringify(workerInfo.output) + ' · EP=' + workerInfo.ep +
        ' · threads=' + workerInfo.threads + ' · 推理目标 ' + inferRate + ' FPS');
      setInfer('待机');
      return;
    }
    if (m.type === 'result') {
      workerBusy = false;
      persons = m.persons || [];
      personCount = persons.length;
      lastCost = m.costMs || 0;
      lastRunMs = m.runMs || 0;
      lastPrepMs = m.prepMs || 0;
      inferDone += 1;
      winInfer += 1;
      setInfer('运行中 · ' + lastCost + ' ms（推理 ' + lastRunMs + ' ms）');
      return;
    }
    if (m.type === 'error') {
      workerBusy = false;
      modelLoading = false;
      showProgress(null);
      if (m.stage === 'run') {
        setInfer('推理失败');
      } else {
        setModel('加载失败');
        btnRetryModel.hidden = false;
      }
      log('推理' + (m.stage === 'run' ? '' : '模型加载') + '失败：' + m.message);
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(WORKER_URL);
    worker.onmessage = onWorkerMessage;
    worker.onerror = function (e) {
      modelLoading = false;
      showProgress(null);
      setModel('加载失败');
      setInfer('推理失败');
      btnRetryModel.hidden = false;
      log('Worker 异常：' + (e && e.message ? e.message : 'unknown'));
    };
    return worker;
  }

  /** 只创建一次 session；重新加载 / 切后端时整体重建 Worker，避免重复加载堆叠 */
  function loadModel() {
    if (modelLoading || workerReady) return;
    modelLoading = true;
    btnRetryModel.hidden = true;
    showProgress(0);
    setModel('加载中 0%');
    log('开始加载模型 ' + MODEL_URL);

    var threads = (self.crossOriginIsolated && navigator.hardwareConcurrency)
      ? Math.min(4, navigator.hardwareConcurrency) : 1;
    $('stThreads').textContent = String(threads);

    var tip = $('camPerfTip');
    if (tip) {
      tip.textContent = self.crossOriginIsolated
        ? '推理在 Web Worker 内完成，主线程只做视频绘制与骨架叠加。当前页面已满足 crossOriginIsolated，wasm 走多线程（' + threads + ' 线程）。'
        : '推理在 Web Worker 内完成，主线程只做视频绘制与骨架叠加，视频帧率不随推理耗时下降。当前页面 crossOriginIsolated 为 false，wasm 只能单线程；需站点下发 COOP/COEP 才能开多线程。';
    }

    ensureWorker().postMessage({
      type: 'init',
      opts: {
        modelUrl: MODEL_URL,
        preferWebgpu: preferWebgpu,
        numThreads: threads,
        inSize: IN_SIZE,
        confMin: CONF_MIN,
        iouMax: IOU_MAX,
        minBoxArea: MIN_BOX_AREA
      }
    });
  }

  function restartWorker(reason) {
    if (worker) {
      try { worker.terminate(); } catch (e) {}
      worker = null;
    }
    workerReady = false;
    workerBusy = false;
    bitmapPending = false;
    modelLoading = false;
    persons = [];
    personCount = 0;
    log('重建推理 Worker：' + reason);
    loadModel();
  }

  btnRetryModel.addEventListener('click', function () { restartWorker('手动重试'); });

  if (rateSelect) {
    rateSelect.value = String(DEFAULT_INFER_RATE);
    rateSelect.addEventListener('change', function () {
      inferRate = Number(rateSelect.value) || DEFAULT_INFER_RATE;
      log('推理目标帧率改为 ' + inferRate + ' FPS');
    });
  }

  if (swWebgpu) {
    swWebgpu.addEventListener('change', function () {
      preferWebgpu = !!swWebgpu.checked;
      restartWorker(preferWebgpu ? '尝试 WebGPU' : '回到 wasm');
    });
  }

  // ---------------------------------------------------------------- 摄像头
  function stopTracks() {
    if (!stream) return;
    stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null;
  }

  function describeError(err) {
    var name = err && err.name ? err.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return { perm: '已拒绝', msg: '摄像头权限被拒绝。请在浏览器地址栏的权限图标里改为「允许」后重试。' };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { perm: '无设备', msg: '未检测到摄像头设备。请接入 USB 摄像头或改用带摄像头的设备。' };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return { perm: '被占用', msg: '摄像头被其他应用占用（会议软件 / 其他浏览器标签页），请关闭后重试。' };
    }
    if (name === 'OverconstrainedError') {
      return { perm: '已授权', msg: '当前摄像头不支持所选分辨率参数，已回退默认参数，请重试。' };
    }
    if (name === 'SecurityError') {
      return { perm: '不支持', msg: '当前页面不是安全上下文。请用 https 或 http://localhost 打开。' };
    }
    return { perm: '失败', msg: '开启摄像头失败：' + (err && err.message ? err.message : err) };
  }

  function showPlaceholder(title, sub, btnText) {
    placeholder.hidden = false;
    $('camPhTitle').textContent = title;
    $('camPhSub').textContent = sub;
    btnStart.textContent = btnText || '开启摄像头';
  }

  function listDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return Promise.resolve([]);
    return navigator.mediaDevices.enumerateDevices().then(function (list) {
      var cams = list.filter(function (d) { return d.kind === 'videoinput'; });
      if (cams.length > 1) {
        deviceWrap.hidden = false;
        deviceSelect.innerHTML = '';
        cams.forEach(function (d, i) {
          var o = document.createElement('option');
          o.value = d.deviceId;
          o.textContent = d.label || ('摄像头 ' + (i + 1));
          deviceSelect.appendChild(o);
        });
      } else {
        deviceWrap.hidden = true;
      }
      return cams;
    }, function () { return []; });
  }

  /** 画布尺寸跟随时取景分辨率；video 元数据可能晚于 play() 到达，故在主循环里也复查一次 */
  function syncSize() {
    var w = video.videoWidth || 0;
    var h = video.videoHeight || 0;
    if (!w || !h) return;
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    $('stRes').textContent = w + ' × ' + h;
    $('hudRes').textContent = w + '×' + h;
    log('取景分辨率 ' + w + ' × ' + h);
  }

  function startCamera(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPerm('不支持');
      showPlaceholder('当前浏览器不支持摄像头', 'navigator.mediaDevices.getUserMedia 不可用。请用 Chrome / Edge 以 https 或 localhost 打开本页。', '重新检测');
      log('getUserMedia 不可用（非安全上下文或浏览器不支持）');
      return;
    }
    setPerm('请求中…');
    setInfer('待机');
    var video0 = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    if (deviceId) video0.deviceId = { exact: deviceId };
    var constraints = { audio: false, video: video0 };

    navigator.mediaDevices.getUserMedia(constraints).then(function (s) {
      stopTracks();
      stream = s;
      video.srcObject = s;
      var track = s.getVideoTracks()[0];
      var label = (track && track.label) || '默认摄像头';
      setPerm('已允许');
      setDevice(label);
      log('摄像头已开启：' + label);

      video.onloadedmetadata = syncSize;
      return video.play().catch(function () {});
    }).then(function () {
      placeholder.hidden = true;
      hud.hidden = false;
      btnStart.hidden = true;
      btnStop.hidden = false;
      // 切换设备会再次进入这里，先停掉上一条循环，避免两条 rAF 叠加
      if (loopId) cancelAnimationFrame(loopId);
      running = true;
      resetMetrics();
      loopId = requestAnimationFrame(tick);
      startVideoFpsProbe();
      // 模型只在首次进入/重建后加载一次，切设备不会重复下载
      if (!workerReady && !modelLoading) loadModel();
      listDevices();
    }).catch(function (err) {
      if (loopId) cancelAnimationFrame(loopId);
      loopId = 0;
      running = false;
      var d = describeError(err);
      setPerm(d.perm);
      setDevice(d.perm === '无设备' ? '无设备' : '不可用');
      showPlaceholder('无法开启摄像头', d.msg, '重试');
      log('getUserMedia 失败：' + (err && err.name ? err.name : '') + ' · ' +
        (err && err.message ? err.message : err));
    });
  }

  function stopCamera() {
    running = false;
    if (loopId) cancelAnimationFrame(loopId);
    loopId = 0;
    stopTracks();
    video.srcObject = null;
    workerBusy = false;
    bitmapPending = false;
    persons = [];
    personCount = 0;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    btnStart.hidden = false;
    btnStop.hidden = true;
    hud.hidden = true;
    showPlaceholder('摄像头已停止', '点击下方按钮重新开启。', '开启摄像头');
    setPerm('未开启');
    setInfer('待机');
    resetMetrics();
    $('stPersons').textContent = '0';
    $('hudPersons').textContent = '0 人';
    log('摄像头已停止');
  }

  /** 面板显示推理 FPS；画面 HUD 显示视频 FPS（用户感知的流畅度） */
  function setFpsLabels(infer, video) {
    $('stFps').textContent = infer.toFixed(1) + ' FPS';
    $('hudFps').textContent = (video == null ? infer : video).toFixed(1) + ' FPS';
  }

  function resetMetrics() {
    winAt = 0;
    winInfer = 0;
    winVideo = 0;
    winDraw = 0;
    fps = 0;
    videoFps = 0;
    drawFps = 0;
    inferDone = 0;
    lastCost = 0;
    setFpsLabels(0, 0);
    $('stCost').textContent = '-- ms';
    $('stVideoFps').textContent = '0.0 FPS';
    $('stDrawFps').textContent = '0.0 FPS';
  }

  /** 摄像头解码帧率：优先 requestVideoFrameCallback（真实解码帧），否则退回 rAF 计数 */
  function startVideoFpsProbe() {
    useVfc = typeof video.requestVideoFrameCallback === 'function';
    if (!useVfc) return;
    var cb = function () {
      winVideo += 1;
      if (running) video.requestVideoFrameCallback(cb);
    };
    video.requestVideoFrameCallback(cb);
  }

  btnStart.addEventListener('click', function () { startCamera(); });
  btnStop.addEventListener('click', stopCamera);
  deviceSelect.addEventListener('change', function () {
    if (!running) return;
    startCamera(deviceSelect.value);
  });

  swMirror.addEventListener('change', function () {
    canvas.classList.toggle('is-mirror', swMirror.checked);
  });

  // ---------------------------------------------------------------- 绘制
  function drawSkeleton(k, w, h, r) {
    var px = new Float32Array(17 * 2);
    var ok = new Uint8Array(17);
    var sum = 0;
    for (var i = 0; i < 17; i++) {
      var s = k[i * 3 + 2];
      if (s >= KPT_MIN) {
        px[i * 2] = k[i * 3] * w;
        px[i * 2 + 1] = k[i * 3 + 1] * h;
        ok[i] = 1;
        sum += s;
      }
    }
    var mean = sum / 17;
    if (mean < POSE_MIN_MEAN) return 0;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#325DE6';
    ctx.lineWidth = Math.max(1.5, r * 0.55);
    for (var s2 = 0; s2 < COCO_SKELETON.length; s2++) {
      var a = COCO_SKELETON[s2][0];
      var b = COCO_SKELETON[s2][1];
      if (!ok[a] || !ok[b]) continue;
      ctx.beginPath();
      ctx.moveTo(px[a * 2], px[a * 2 + 1]);
      ctx.lineTo(px[b * 2], px[b * 2 + 1]);
      ctx.stroke();
    }

    for (var j = 0; j < 17; j++) {
      if (!ok[j]) continue;
      ctx.beginPath();
      ctx.arc(px[j * 2], px[j * 2 + 1], r, 0, Math.PI * 2);
      ctx.fillStyle = '#F6C038';
      ctx.fill();
      ctx.lineWidth = Math.max(1, r * 0.3);
      ctx.strokeStyle = 'rgba(16,24,40,.55)';
      ctx.stroke();
    }
    return mean;
  }

  /** 主线程唯一的重活：video → canvas + 用最近一次推理结果叠骨架 */
  function drawFrame() {
    var w = canvas.width;
    var h = canvas.height;
    if (!w || !h) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (video.readyState >= 2) ctx.drawImage(video, 0, 0, w, h);

    var r = Math.max(3, h / 240);
    var shown = 0;
    for (var i = 0; i < persons.length && shown < MAX_PERSONS; i++) {
      var p = persons[i];
      if (swBoxes.checked) {
        ctx.strokeStyle = 'rgba(50,93,230,.95)';
        ctx.lineWidth = Math.max(1.5, r * 0.6);
        ctx.strokeRect(p.x, p.y, p.w, p.h);
        if (p.score) {
          ctx.font = '600 ' + Math.max(11, r * 3.2).toFixed(0) + 'px -apple-system, "PingFang SC", sans-serif';
          var label = p.score.toFixed(2);
          var tw = ctx.measureText(label).width;
          ctx.fillStyle = 'rgba(50,93,230,.9)';
          ctx.fillRect(p.x, Math.max(0, p.y - r * 4), tw + r * 1.4, r * 4);
          ctx.fillStyle = '#fff';
          ctx.fillText(label, p.x + r * 0.7, Math.max(r * 2.6, p.y - r * 1.2));
        }
      }
      if (swBones.checked) {
        if (drawSkeleton(p.k, w, h, r)) shown += 1;
      }
    }
  }

  // ---------------------------------------------------------------- 调度
  /** 推理节流：到点且上一帧已回才发新帧，保证 Worker 内永远只有 1 个在飞请求 */
  function maybeInfer(ts) {
    if (!running || !workerReady || workerBusy || bitmapPending) return;
    if (video.readyState < 2) return;
    if (ts - lastPostAt < 1000 / inferRate) return;
    lastPostAt = ts;
    bitmapPending = true;
    createImageBitmap(video).then(function (bmp) {
      bitmapPending = false;
      if (!running || !workerReady) {
        if (typeof bmp.close === 'function') bmp.close();
        return;
      }
      workerBusy = true;
      ensureWorker().postMessage({ type: 'frame', seq: ++inferSeq, bitmap: bmp }, [bmp]);
    }).catch(function (err) {
      bitmapPending = false;
      log('取帧失败：' + (err && err.message ? err.message : err));
    });
  }

  function updateMetrics(now) {
    if (!winAt) { winAt = now; return; }
    var secs = (now - winAt) / 1000;
    if (secs < 1) return;
    fps = winInfer / secs;
    drawFps = winDraw / secs;
    videoFps = useVfc ? (winVideo / secs) : drawFps;
    winInfer = 0;
    winVideo = 0;
    winDraw = 0;
    winAt = now;

    setFpsLabels(fps, videoFps);
    $('stVideoFps').textContent = videoFps.toFixed(1) + ' FPS';
    $('stDrawFps').textContent = drawFps.toFixed(1) + ' FPS';
    $('stCost').textContent = lastCost > 0
      ? (lastCost + ' ms（推理 ' + lastRunMs + ' / 预处理 ' + lastPrepMs + '）') : '-- ms';
    $('stLong').textContent = longCount + ' 次 · 最长 ' + Math.round(longMax) + ' ms';
    $('stPersons').textContent = String(personCount);
    $('hudPersons').textContent = personCount + ' 人';
  }

  function tick(ts) {
    if (!running) return;
    loopId = requestAnimationFrame(tick);
    if (document.hidden) return;
    syncSize();
    drawFrame();
    winDraw += 1;
    winVideo += useVfc ? 0 : 1;   // 无 rVFC 时用绘制帧近似视频帧率
    updateMetrics(ts);
    maybeInfer(ts);
  }

  // ---------------------------------------------------------------- 启动
  function boot() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPerm('不支持');
      showPlaceholder('当前环境无法调用摄像头',
        '浏览器在非安全上下文（http 且非 localhost）下会关闭 getUserMedia。请用 https 或 http://localhost 打开本页。',
        '重新检测');
      log('getUserMedia 不可用');
    } else {
      showPlaceholder('尚未开启摄像头',
        '点击下方按钮授权使用本机摄像头，实时识别 17 点人体骨骼并叠加显示。', '开启摄像头');
      // 未授权前 enumerateDevices 拿不到 label，这里只做能力探测
      listDevices();
    }
    if (swWebgpu) swWebgpu.checked = preferWebgpu;
    loadModel();
  }

  // 主站切走页签时通知停流（只停止取流，已加载的模型保留，回来即复用）
  // 内嵌模式下「进入页签」即开始取流：iframe 本身只在首次点开该 tab 时才加载，
  // 所以权限请求与模型下载都不会发生在打开主站的那一刻。
  var lastVisible = true;
  window.addEventListener('message', function (e) {
    if (e.origin !== window.location.origin) return;
    var d = e.data;
    if (!d || d.type !== 'camera-visibility') return;
    var vis = !!d.visible;
    if (vis === lastVisible) return;
    lastVisible = vis;
    if (vis) {
      startCamera();
    } else if (running) {
      stopCamera();
      log('已离开摄像头页签，取流已停止');
    }
  });

  boot();
  if (IS_EMBED) startCamera();

  window.__CAMERA_DEBUG__ = {
    status: function () {
      return {
        running: running,
        fps: fps,
        videoFps: videoFps,
        drawFps: drawFps,
        cost: lastCost,
        runMs: lastRunMs,
        prepMs: lastPrepMs,
        inferFrames: inferDone,
        inferRate: inferRate,
        persons: personCount,
        modelReady: workerReady,
        sessionInput: workerInfo.input,
        ep: workerInfo.ep,
        threads: workerInfo.threads,
        longCount: longCount,
        longMax: Math.round(longMax),
        crossOriginIsolated: !!self.crossOriginIsolated,
        perm: $('stPerm').textContent,
        device: $('stDevice').textContent,
        model: $('stModel').textContent,
        firstKpt: persons[0] ? Array.prototype.slice.call(persons[0].k, 0, 12) : null,
        firstBox: persons[0] ? [persons[0].x, persons[0].y, persons[0].w, persons[0].h] : null
      };
    }
  };
})();
