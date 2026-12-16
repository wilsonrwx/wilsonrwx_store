/* 摄像头实时骨骼点演示（V0.346-dev · MediaPipe 轻模型）
 *
 * 双引擎，默认 MediaPipe：
 *   1. mediapipe（默认）：@mediapipe/tasks-vision + pose_landmarker_lite.task，
 *      输出 33 个 landmarks，优先 GPU delegate，初始化失败自动回退 CPU；
 *      资源全部本地化在 assets/mediapipe/（wasm + task），不走外网 CDN。
 *   2. onnx（回退开关）：V0.345 原链路，yolov8n-pose.onnx 17 点，
 *      推理在 camera-worker.js 内完成，代码与阈值保持原样。
 *
 * 共同点：视频刷新按显示器 rAF 走，推理按 5/8/10/15 FPS 节流；
 * 面板显示 delegate、单帧耗时、推理 FPS、视频 FPS、主线程长任务。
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

  var MP_DIR = new URL(ASSET_BASE + 'assets/mediapipe/', document.baseURI).href;
  var MP_WASM_DIR = MP_DIR + 'wasm';
  var MP_BUNDLE_URL = MP_DIR + 'vision_bundle.mjs?v=0.346-dev';
  var MP_MODEL_URL = MP_DIR + 'pose_landmarker_lite.task';

  var MODEL_URL = new URL(ASSET_BASE + 'assets/models/yolov8n-pose.onnx', document.baseURI).href;
  var WORKER_URL = new URL(ASSET_BASE + 'camera-worker.js', document.baseURI).href;

  var IN_SIZE = 640;          // ONNX 回退链路的输入尺寸，与 app.js 的 DET_SIZE 一致
  var CONF_MIN = 0.35;        // 人体框置信度下限（同 app.js DET_SCORE_MIN）
  var KPT_MIN = 0.3;          // ONNX 关键点绘制下限（同 app.js KPT_SCORE_MIN）
  var IOU_MAX = 0.45;         // NMS 阈值（同 app.js）
  var MAX_PERSONS = 4;        // ONNX 每帧最多画几个人的骨骼
  var MIN_BOX_AREA = 0.0015;  // 过小框多为反光误检（同 app.js）
  var POSE_MIN_MEAN = 0.22;   // ONNX 关键点平均置信度下限，低于此值只画框

  // MediaPipe：lite 模型内部输入 256×256，单姿态；可见度低于 0.5 的点不画
  var MP_NUM_POSES = 1;
  var MP_VIS_MIN = 0.5;
  var MP_SKELETON = [
    [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8], [9, 10],
    [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19],
    [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
    [11, 23], [12, 24], [23, 24],
    [23, 25], [24, 26], [25, 27], [26, 28],
    [27, 29], [28, 30], [29, 31], [30, 32], [27, 31], [28, 32]
  ];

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
  var engineSelect = $('camEngine');
  var deviceWrap = $('camDeviceWrap');
  var deviceSelect = $('camDevice');
  var progressWrap = $('camProgress');
  var progressBar = $('camProgressBar');
  var logEl = $('camLog');

  // ---------------------------------------------------------------- 状态
  var ENGINE_MP = 'mediapipe';
  var ENGINE_ONNX = 'onnx';
  var engine = ENGINE_MP;

  var worker = null;
  var workerReady = false;
  var workerBusy = false;
  var bitmapPending = false;
  var workerInfo = { ep: '—', threads: 0, input: 'images', output: 'output0' };
  var modelLoading = false;
  var preferWebgpu = false;

  // MediaPipe 状态
  var mp = null;              // PoseLandmarker 实例
  var mpLoading = false;
  var mpReady = false;
  var mpDelegate = '—';       // GPU / CPU
  var mpDelegateNote = '';    // GPU 失败原因等，只进日志
  var mpGpuFailed = false;
  var mpPoses = [];           // 每帧的 33 点归一化坐标
  var mpError = '';
  var mpLastTs = 0;
  var mpLoadT0 = 0;
  // 仅用于沙箱 / 排障：?mp=CPU 或 ?mp=GPU 强制 delegate；正常不传
  var mpForceDelegate = (function () {
    var v = (new URLSearchParams(window.location.search).get('mp') || '').toUpperCase();
    return (v === 'CPU' || v === 'GPU') ? v : '';
  })();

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
  // 只统计本页主线程的 longtask（>50ms）。MediaPipe 在主线程同步推理，
  // 单帧耗时超过 50ms 时会体现在这里；ONNX 回退链路应接近 0。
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

  // ---------------------------------------------------------------- MediaPipe
  function engineLabel() {
    return engine === ENGINE_MP ? 'MediaPipe · lite' : 'ONNX · yolov8n-pose';
  }

  function setEnginePanel() {
    if (engine === ENGINE_MP) {
      $('stEp').textContent = mpDelegate === '—' ? '—' : mpDelegate + (mpGpuFailed ? '（GPU 回退）' : '');
      $('stThreads').textContent = engineLabel();
      $('stInput').textContent = '256 × 256';
      $('hudEngine').textContent = 'MediaPipe 33 点';
    } else {
      $('stEp').textContent = workerInfo.ep;
      $('stThreads').textContent = engineLabel() + ' · ' + workerInfo.threads + ' 线程';
      $('stInput').textContent = IN_SIZE + ' × ' + IN_SIZE;
      $('hudEngine').textContent = 'ONNX 17 点';
    }
    if (engineSelect) engineSelect.value = engine;
    if (swWebgpu) {
      var wrap = $('camWebgpuWrap');
      if (wrap) wrap.hidden = engine !== ENGINE_ONNX;
    }
  }

  /** 带进度地把本地 .task 读成 Uint8Array（5.6 MB，避免 createFromOptions 内静默等待） */
  function fetchModelBuffer(url, onProgress) {
    return fetch(url, { cache: 'force-cache' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status + ' · ' + url);
      var total = Number(res.headers.get('content-length') || 0) || 0;
      if (!res.body || !res.body.getReader) return res.arrayBuffer();
      var reader = res.body.getReader();
      var chunks = [];
      var loaded = 0;
      return (function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var buf = new Uint8Array(loaded);
            var off = 0;
            chunks.forEach(function (c) { buf.set(c, off); off += c.length; });
            return buf;
          }
          chunks.push(r.value);
          loaded += r.value.length;
          if (onProgress) onProgress(total ? loaded / total : 0);
          return pump();
        });
      })();
    });
  }

  function createMp(visionMod, fileset, modelBuffer, delegate) {
    return visionMod.PoseLandmarker.createFromOptions(fileset, {
      baseOptions: {
        modelAssetBuffer: modelBuffer,
        delegate: delegate
      },
      runningMode: 'VIDEO',
      numPoses: MP_NUM_POSES,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
      outputSegmentationMasks: false
    });
  }

  function loadMediaPipe() {
    if (mpLoading || mpReady) return;
    mpLoading = true;
    mpError = '';
    mpLoadT0 = performance.now();
    btnRetryModel.hidden = true;
    showProgress(0);
    setModel('加载中 0%');
    setInfer('待机');
    $('stEp').textContent = '—';
    $('stThreads').textContent = engineLabel();
    $('stInput').textContent = '256 × 256';
    log('开始加载 MediaPipe Pose Landmarker（本地资源 ' + MP_DIR + '）');

    var visionMod = null;
    var fileset = null;
    import(MP_BUNDLE_URL).then(function (mod) {
      log('tasks-vision 已载入：' + (mod && mod.PoseLandmarker ? 'vision_bundle.mjs' : '缺少 PoseLandmarker 导出'));
      if (!mod || !mod.PoseLandmarker || !mod.FilesetResolver) {
        throw new Error('vision_bundle.mjs 未导出 PoseLandmarker / FilesetResolver');
      }
      visionMod = mod;
      setModel('初始化 wasm…');
      return mod.FilesetResolver.forVisionTasks(MP_WASM_DIR);
    }).then(function (fs) {
      fileset = fs;
      return fetchModelBuffer(MP_MODEL_URL, function (p) {
        setModel('模型 ' + Math.round(p * 100) + '%');
        showProgress(p);
      });
    }).then(function (modelBuffer) {
      setModel('创建 Pose Landmarker…');
      var order = mpForceDelegate ? [mpForceDelegate] : ['GPU', 'CPU'];
      var lastErr = null;
      return (function tryNext(i) {
        if (i >= order.length) throw lastErr || new Error('delegate 均不可用');
        var d = order[i];
        return createMp(visionMod, fileset, modelBuffer, d).then(function (instance) {
          mp = instance;
          mpDelegate = d;
          if (d === 'CPU' && !mpForceDelegate) {
            mpGpuFailed = true;
            mpDelegateNote = lastErr ? String(lastErr.message || lastErr) : 'GPU delegate 初始化失败';
            log('GPU delegate 不可用，已回退 CPU：' + mpDelegateNote);
          } else if (d === 'CPU') {
            mpGpuFailed = false;
            mpDelegateNote = 'query ?mp=CPU 强制';
            log('按 ?mp=CPU 强制使用 CPU delegate');
          } else {
            log('delegate=GPU 初始化成功');
          }
          return instance;
        }, function (err) {
          lastErr = err || new Error('unknown');
          log(d + ' delegate 初始化失败：' + (lastErr.message || lastErr));
          return tryNext(i + 1);
        });
      })(0);
    }).then(function () {
      var loadMs = Math.round(performance.now() - mpLoadT0);
      mpReady = true;
      mpLoading = false;
      showProgress(null);
      setModel('就绪 · ' + (loadMs / 1000).toFixed(1) + 's');
      setEnginePanel();
      setInfer('待机');
      log('MediaPipe 就绪 · delegate=' + mpDelegate + ' · 33 landmarks · 加载 ' + loadMs + ' ms' +
        ' · 推理目标 ' + inferRate + ' FPS');
    }).catch(function (err) {
      mpLoading = false;
      mpReady = false;
      mpError = err && err.message ? err.message : String(err);
      showProgress(null);
      setModel('加载失败');
      setInfer('推理失败');
      btnRetryModel.hidden = false;
      log('MediaPipe 加载失败：' + mpError);
      // 本地资源缺失 / wasm 不被支持时，回退到原 ONNX 17 点链路，保证演示可用
      if (engine === ENGINE_MP) {
        engine = ENGINE_ONNX;
        log('已自动切到 ONNX 17 点回退链路');
        setEnginePanel();
        loadModel();
      }
    });
  }

  /** 单帧 MediaPipe 推理：主线程同步，耗时即用户感知的单帧成本 */
  function runMediaPipe(ts) {
    if (!mp || !mpReady) return;
    var t0 = performance.now();
    var stamp = Math.max(mpLastTs + 1, Math.round(t0));
    mpLastTs = stamp;
    try {
      var res = mp.detectForVideo(video, stamp);
      var cost = performance.now() - t0;
      mpPoses = (res && res.landmarks) ? res.landmarks : [];
      personCount = mpPoses.length;
      lastCost = Math.round(cost);
      lastRunMs = lastCost;
      lastPrepMs = 0;
      inferDone += 1;
      winInfer += 1;
      setInfer('运行中 · ' + lastCost + ' ms（' + mpDelegate + '）');
    } catch (err) {
      setInfer('推理失败');
      if (inferDone === 0) log('MediaPipe 推理失败：' + (err && err.message ? err.message : err));
    }
  }

  // ---------------------------------------------------------------- ONNX Worker（回退）
  function onWorkerMessage(e) {
    var m = e.data;
    if (!m || !m.type) return;
    if (m.type === 'log') { log(m.msg); return; }
    if (m.type === 'progress') {
      if (engine !== ENGINE_ONNX) return;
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
      if (engine === ENGINE_ONNX) setEnginePanel();
      log('模型就绪 · 输入 ' + JSON.stringify(workerInfo.input) + ' · 输出 ' +
        JSON.stringify(workerInfo.output) + ' · EP=' + workerInfo.ep +
        ' · threads=' + workerInfo.threads + ' · 推理目标 ' + inferRate + ' FPS');
      setInfer('待机');
      return;
    }
    if (m.type === 'result') {
      workerBusy = false;
      if (engine !== ENGINE_ONNX) return;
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

    var tip = $('camPerfTip');
    if (tip) {
      tip.textContent = self.crossOriginIsolated
        ? 'ONNX 回退：推理在 Web Worker 内完成，主线程只做视频绘制与骨架叠加。当前页面已满足 crossOriginIsolated，wasm 走多线程（' + threads + ' 线程）。'
        : 'ONNX 回退：推理在 Web Worker 内完成，主线程只做视频绘制与骨架叠加。当前页面 crossOriginIsolated 为 false，wasm 只能单线程；需站点下发 COOP/COEP 才能开多线程。';
    }
    if (engine === ENGINE_ONNX) setEnginePanel();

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

  function switchEngine(next, reason) {
    if (next !== ENGINE_MP && next !== ENGINE_ONNX) return;
    if (next === engine) return;
    engine = next;
    persons = [];
    mpPoses = [];
    personCount = 0;
    lastCost = 0;
    lastPostAt = 0;
    setEnginePanel();
    log('推理引擎切到 ' + (engine === ENGINE_MP ? 'MediaPipe 33 点' : 'ONNX 17 点回退') +
      (reason ? '（' + reason + '）' : ''));

    if (engine === ENGINE_MP) {
      resetMetrics();
      if (mpReady) {
        setModel('就绪');
        setInfer('待机');
      } else {
        loadMediaPipe();
      }
    } else {
      resetMetrics();
      if (workerReady) {
        setModel('就绪');
        setInfer('待机');
        setEnginePanel();
      } else {
        loadModel();
      }
    }
  }

  btnRetryModel.addEventListener('click', function () {
    if (engine === ENGINE_MP && !mpReady) {
      mpLoading = false;
      loadMediaPipe();
    } else {
      restartWorker('手动重试');
    }
  });

  if (rateSelect) {
    rateSelect.value = String(DEFAULT_INFER_RATE);
    rateSelect.addEventListener('change', function () {
      inferRate = Number(rateSelect.value) || DEFAULT_INFER_RATE;
      log('推理目标帧率改为 ' + inferRate + ' FPS');
    });
  }

  if (engineSelect) {
    engineSelect.value = engine;
    engineSelect.addEventListener('change', function () {
      switchEngine(engineSelect.value, '面板切换');
    });
  }

  if (swWebgpu) {
    swWebgpu.addEventListener('change', function () {
      preferWebgpu = !!swWebgpu.checked;
      if (engine === ENGINE_ONNX) restartWorker(preferWebgpu ? '尝试 WebGPU' : '回到 wasm');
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
      if (engine === ENGINE_MP) {
        if (!mpReady && !mpLoading) loadMediaPipe();
      } else if (!workerReady && !modelLoading) {
        loadModel();
      }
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
    mpPoses = [];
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
  function setFpsLabels(infer, videoFpsVal) {
    $('stFps').textContent = infer.toFixed(1) + ' FPS';
    $('hudFps').textContent = (videoFpsVal == null ? infer : videoFpsVal).toFixed(1) + ' FPS';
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
  /** MediaPipe 33 点：归一化坐标 × 画布尺寸；可见度 < 0.5 的点与连线不画 */
  function drawMpSkeleton(pose, w, h, r) {
    var px = new Float32Array(33 * 2);
    var ok = new Uint8Array(33);
    var sum = 0;
    var vis = 0;
    for (var i = 0; i < 33; i++) {
      var p = pose[i];
      if (!p) continue;
      var v = (p.visibility == null) ? 1 : p.visibility;
      if (v >= MP_VIS_MIN) {
        px[i * 2] = p.x * w;
        px[i * 2 + 1] = p.y * h;
        ok[i] = 1;
        sum += v;
        vis += 1;
      }
    }
    if (vis < 4) return 0;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#325DE6';
    ctx.lineWidth = Math.max(1.5, r * 0.55);
    for (var s = 0; s < MP_SKELETON.length; s++) {
      var a = MP_SKELETON[s][0];
      var b = MP_SKELETON[s][1];
      if (!ok[a] || !ok[b]) continue;
      ctx.beginPath();
      ctx.moveTo(px[a * 2], px[a * 2 + 1]);
      ctx.lineTo(px[b * 2], px[b * 2 + 1]);
      ctx.stroke();
    }

    for (var j = 0; j < 33; j++) {
      if (!ok[j]) continue;
      ctx.beginPath();
      ctx.arc(px[j * 2], px[j * 2 + 1], r, 0, Math.PI * 2);
      ctx.fillStyle = '#F6C038';
      ctx.fill();
      ctx.lineWidth = Math.max(1, r * 0.3);
      ctx.strokeStyle = 'rgba(16,24,40,.55)';
      ctx.stroke();
    }
    return sum / vis;
  }

  /** 33 点外接框：lite 模型不直接给框，用可见点推导，仅作视觉参考 */
  function mpBounds(pose, w, h) {
    var minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, n = 0;
    for (var i = 0; i < 33; i++) {
      var p = pose[i];
      if (!p) continue;
      var v = (p.visibility == null) ? 1 : p.visibility;
      if (v < MP_VIS_MIN) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      n += 1;
    }
    if (n < 6) return null;
    var padX = (maxX - minX) * 0.04;
    var padY = (maxY - minY) * 0.04;
    return {
      x: (minX - padX) * w,
      y: (minY - padY) * h,
      w: (maxX - minX + padX * 2) * w,
      h: (maxY - minY + padY * 2) * h
    };
  }

  function drawOnnxSkeleton(k, w, h, r) {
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

    if (engine === ENGINE_MP) {
      for (var m = 0; m < mpPoses.length && m < MP_NUM_POSES; m++) {
        var pose = mpPoses[m];
        if (!pose) continue;
        if (swBoxes.checked) {
          var b = mpBounds(pose, w, h);
          if (b) {
            ctx.strokeStyle = 'rgba(50,93,230,.95)';
            ctx.lineWidth = Math.max(1.5, r * 0.6);
            ctx.strokeRect(b.x, b.y, b.w, b.h);
          }
        }
        if (swBones.checked) drawMpSkeleton(pose, w, h, r);
      }
      return;
    }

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
        if (drawOnnxSkeleton(p.k, w, h, r)) shown += 1;
      }
    }
  }

  // ---------------------------------------------------------------- 调度
  /** 推理节流：到点且上一帧已回才发新帧，保证 Worker 内永远只有 1 个在飞请求 */
  function maybeInfer(ts) {
    if (!running) return;
    if (video.readyState < 2) return;
    if (ts - lastPostAt < 1000 / inferRate) return;

    if (engine === ENGINE_MP) {
      if (!mpReady) return;
      lastPostAt = ts;
      runMediaPipe(ts);
      return;
    }

    if (!workerReady || workerBusy || bitmapPending) return;
    lastPostAt = ts;
    bitmapPending = true;
    createImageBitmap(video).then(function (bmp) {
      bitmapPending = false;
      if (!running || !workerReady || engine !== ENGINE_ONNX) {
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
    if (engine === ENGINE_MP) {
      $('stCost').textContent = lastCost > 0 ? (lastCost + ' ms（' + mpDelegate + '）') : '-- ms';
    } else {
      $('stCost').textContent = lastCost > 0
        ? (lastCost + ' ms（推理 ' + lastRunMs + ' / 预处理 ' + lastPrepMs + '）') : '-- ms';
    }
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
        '点击下方按钮授权使用本机摄像头，实时识别 33 点人体骨骼并叠加显示。', '开启摄像头');
      // 未授权前 enumerateDevices 拿不到 label，这里只做能力探测
      listDevices();
    }
    if (swWebgpu) swWebgpu.checked = preferWebgpu;
    setEnginePanel();
    loadMediaPipe();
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
        engine: engine,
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
        modelReady: engine === ENGINE_MP ? mpReady : workerReady,
        delegate: engine === ENGINE_MP ? mpDelegate : workerInfo.ep,
        sessionInput: workerInfo.input,
        ep: engine === ENGINE_MP ? mpDelegate : workerInfo.ep,
        threads: workerInfo.threads,
        longCount: longCount,
        longMax: Math.round(longMax),
        crossOriginIsolated: !!self.crossOriginIsolated,
        perm: $('stPerm').textContent,
        device: $('stDevice').textContent,
        model: $('stModel').textContent,
        mpLandmarks: mpPoses[0] ? mpPoses[0].length : 0,
        mpError: mpError,
        firstKpt: persons[0] ? Array.prototype.slice.call(persons[0].k, 0, 12) : null,
        firstBox: persons[0] ? [persons[0].x, persons[0].y, persons[0].w, persons[0].h] : null
      };
    }
  };
})();
