/* 摄像头实时骨骼点演示（V0.344 原型）
 * 独立入口：getUserMedia 取流 → 逐帧抽帧 → 复用 yolov8n-pose.onnx 单阶段推理
 * （该模型输出 56 = 4 框 + 1 人置信度 + 17×3 关键点，因此一次推理即得人体框与骨骼点）
 * → 叠加绘制到同一块 canvas。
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

  var MODEL_URL = ASSET_BASE + 'assets/models/yolov8n-pose.onnx';
  var MODEL_BYTES = 13484153;

  var IN_SIZE = 640;          // 与 app.js 的 DET_SIZE 一致
  var CONF_MIN = 0.35;        // 人体框置信度下限（同 app.js DET_SCORE_MIN）
  var KPT_MIN = 0.3;          // 关键点绘制下限（同 app.js KPT_SCORE_MIN）
  var IOU_MAX = 0.45;         // NMS 阈值（同 app.js）
  var MAX_PERSONS = 4;        // 每帧最多画几个人的骨骼
  var MIN_BOX_AREA = 0.0015;  // 过小框多为反光误检（同 app.js）
  var POSE_MIN_MEAN = 0.22;   // 关键点平均置信度下限，低于此值只画框

  var COCO_SKELETON = [
    [0, 1], [0, 2], [1, 3], [2, 4],
    [5, 6], [5, 7], [7, 9], [6, 8], [8, 10],
    [5, 11], [6, 12], [11, 12],
    [11, 13], [13, 15], [12, 14], [14, 16]
  ];
  var KPT_NAME = ['鼻', '左眼', '右眼', '左耳', '右耳', '左肩', '右肩', '左肘', '右肘',
    '左腕', '右腕', '左髋', '右髋', '左膝', '右膝', '左踝', '右踝'];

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
  var deviceWrap = $('camDeviceWrap');
  var deviceSelect = $('camDevice');
  var progressWrap = $('camProgress');
  var progressBar = $('camProgressBar');
  var logEl = $('camLog');

  // ---------------------------------------------------------------- 预处理器
  var prepCanvas = document.createElement('canvas');
  prepCanvas.width = IN_SIZE;
  prepCanvas.height = IN_SIZE;
  var prepCtx = prepCanvas.getContext('2d', { willReadFrequently: true });
  var prepBuf = new Float32Array(IN_SIZE * IN_SIZE * 3);

  // ---------------------------------------------------------------- 状态
  var session = null;
  var modelLoading = false;
  var sessionInput = 'images';
  var stream = null;
  var loopId = 0;
  var inferBusy = false;
  var running = false;

  var frameCount = 0;
  var fpsWindowAt = 0;
  var fps = 0;
  var lastCost = 0;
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

  // ---------------------------------------------------------------- 模型
  function fetchBuffer(url, onProgress) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var total = Number(res.headers.get('content-length') || 0) || MODEL_BYTES;
      if (!res.body || !res.body.getReader) {
        return res.arrayBuffer();
      }
      var reader = res.body.getReader();
      var chunks = [];
      var loaded = 0;
      return (function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var buf = new Uint8Array(loaded);
            var off = 0;
            chunks.forEach(function (c) { buf.set(c, off); off += c.length; });
            return buf.buffer;
          }
          chunks.push(r.value);
          loaded += r.value.length;
          if (onProgress && total) onProgress(loaded / total);
          return pump();
        });
      })();
    });
  }

  function loadModel() {
    if (session || modelLoading) return;
    modelLoading = true;
    btnRetryModel.hidden = true;
    setModel('加载中 0%');
    log('开始加载模型 ' + MODEL_URL);

    // 静态站点按扩展名推断 MIME，.mjs 会被当二进制；与 app.js 一致显式指定胶水与 wasm
    ort.env.wasm.wasmPaths = {
      mjs: new URL(ASSET_BASE + 'assets/ort/ort-wasm-simd-loader.js', document.baseURI).href,
      wasm: new URL(ASSET_BASE + 'assets/ort/ort-wasm-simd-threaded.wasm', document.baseURI).href
    };
    ort.env.wasm.numThreads = (self.crossOriginIsolated && navigator.hardwareConcurrency)
      ? Math.min(4, navigator.hardwareConcurrency) : 1;
    ort.env.wasm.simd = true;
    ort.env.logLevel = 'error';

    var t0 = performance.now();
    fetchBuffer(MODEL_URL, function (p) {
      setModel('下载中 ' + Math.round(p * 100) + '%');
      showProgress(p);
    }).then(function (buf) {
      setModel('初始化中…');
      return ort.InferenceSession.create(buf, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });
    }).then(function (s) {
      session = s;
      sessionInput = (s.inputNames && s.inputNames[0]) || 'images';
      modelLoading = false;
      showProgress(null);
      var sec = ((performance.now() - t0) / 1000).toFixed(1);
      setModel('就绪 · ' + sec + 's');
      log('模型就绪 · 输入 ' + JSON.stringify(s.inputNames) + ' · 输出 ' +
        JSON.stringify(s.outputNames) + ' · threads=' + ort.env.wasm.numThreads);
      setInfer('待机');
    }).catch(function (err) {
      modelLoading = false;
      showProgress(null);
      setModel('加载失败');
      btnRetryModel.hidden = false;
      log('模型加载失败：' + (err && err.message ? err.message : err));
    });
  }
  btnRetryModel.addEventListener('click', loadModel);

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
      fpsWindowAt = performance.now();
      frameCount = 0;
      loopId = requestAnimationFrame(tick);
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
    persons = [];
    personCount = 0;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    btnStart.hidden = false;
    btnStop.hidden = true;
    hud.hidden = true;
    showPlaceholder('摄像头已停止', '点击下方按钮重新开启。', '开启摄像头');
    setPerm('未开启');
    setInfer('待机');
    setFpsLabels(0);
    $('stPersons').textContent = '0';
    $('hudPersons').textContent = '0 人';
    log('摄像头已停止');
  }

  function setFpsLabels(v) {
    $('stFps').textContent = v.toFixed(1) + ' FPS';
    $('hudFps').textContent = v.toFixed(1) + ' FPS';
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

  // ---------------------------------------------------------------- 预处理
  /** 等比缩放 + 灰边填充到 640×640，输出 NCHW 0–1 张量 */
  function prepare() {
    var w = video.videoWidth;
    var h = video.videoHeight;
    if (!w || !h) return null;
    var r = Math.min(IN_SIZE / w, IN_SIZE / h);
    var nw = Math.round(w * r);
    var nh = Math.round(h * r);
    var ox = (IN_SIZE - nw) / 2;
    var oy = (IN_SIZE - nh) / 2;

    prepCtx.fillStyle = 'rgb(114,114,114)';
    prepCtx.fillRect(0, 0, IN_SIZE, IN_SIZE);
    prepCtx.drawImage(video, 0, 0, w, h, ox, oy, nw, nh);

    var px = prepCtx.getImageData(0, 0, IN_SIZE, IN_SIZE).data;
    var area = IN_SIZE * IN_SIZE;
    var data = prepBuf;
    for (var i = 0, p = 0; p < area; i += 4, p++) {
      data[p] = px[i] / 255;
      data[p + area] = px[i + 1] / 255;
      data[p + area * 2] = px[i + 2] / 255;
    }
    return { data: data, ox: ox, oy: oy, scale: r, w: w, h: h };
  }

  // ---------------------------------------------------------------- 解码
  /** 输出布局兼容 [1,56,8400] 与 [1,8400,56]；56 = 4 框 + 1 置信度 + 17×3 关键点 */
  function decode(tensor) {
    var o = tensor.data;
    var dims = tensor.dims;
    var C = 56;
    var channelMajor = dims.length === 3 && dims[1] === C;
    var n = channelMajor ? dims[2] : dims[1];
    var stride = channelMajor ? dims[2] : C;
    var cand = [];
    var i, ch;

    for (i = 0; i < n; i++) {
      var score = channelMajor ? o[4 * stride + i] : o[i * C + 4];
      if (score < CONF_MIN) continue;
      var cx = channelMajor ? o[i] : o[i * C];
      var cy = channelMajor ? o[stride + i] : o[i * C + 1];
      var bw = channelMajor ? o[stride * 2 + i] : o[i * C + 2];
      var bh = channelMajor ? o[stride * 3 + i] : o[i * C + 3];
      var k = new Float32Array(17 * 3);
      for (var j = 0; j < 17; j++) {
        var b = 5 + j * 3;
        k[j * 3] = channelMajor ? o[b * stride + i] : o[i * C + b];
        k[j * 3 + 1] = channelMajor ? o[(b + 1) * stride + i] : o[i * C + b + 1];
        k[j * 3 + 2] = channelMajor ? o[(b + 2) * stride + i] : o[i * C + b + 2];
      }
      cand.push({
        x1: cx - bw / 2, y1: cy - bh / 2, x2: cx + bw / 2, y2: cy + bh / 2,
        score: score, k: k
      });
    }

    // 人体单类 NMS
    cand.sort(function (a, b) { return b.score - a.score; });
    var kept = [];
    for (var c = 0; c < cand.length; c++) {
      var box = cand[c];
      var ok = true;
      for (var m = 0; m < kept.length; m++) {
        var a = kept[m];
        var ix = Math.max(0, Math.min(box.x2, a.x2) - Math.max(box.x1, a.x1));
        var iy = Math.max(0, Math.min(box.y2, a.y2) - Math.max(box.y1, a.y1));
        var inter = ix * iy;
        var uni = (box.x2 - box.x1) * (box.y2 - box.y1) +
          (a.x2 - a.x1) * (a.y2 - a.y1) - inter;
        if (uni > 0 && inter / uni > IOU_MAX) { ok = false; break; }
      }
      if (ok) kept.push(box);
      if (kept.length >= 6) break;
    }
    return kept;
  }

  /** letterbox 坐标 → 画面像素坐标 */
  function toImage(candList, prep) {
    var out = [];
    for (var i = 0; i < candList.length; i++) {
      var b = candList[i];
      var x1 = (b.x1 - prep.ox) / prep.scale;
      var y1 = (b.y1 - prep.oy) / prep.scale;
      var x2 = (b.x2 - prep.ox) / prep.scale;
      var y2 = (b.y2 - prep.oy) / prep.scale;
      var w = x2 - x1;
      var h = y2 - y1;
      if (!(w > 6) || !(h > 6) || w * h < MIN_BOX_AREA * prep.w * prep.h) continue;
      var k = new Float32Array(17 * 3);
      for (var j = 0; j < 17; j++) {
        // 关键点统一存画面归一化坐标（0–1），绘制时再乘画布宽高
        k[j * 3] = ((b.k[j * 3] - prep.ox) / prep.scale) / prep.w;
        k[j * 3 + 1] = ((b.k[j * 3 + 1] - prep.oy) / prep.scale) / prep.h;
        k[j * 3 + 2] = b.k[j * 3 + 2];
      }
      out.push({ x: x1, y: y1, w: w, h: h, score: b.score, k: k });
    }
    out.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
    return out;
  }

  // ---------------------------------------------------------------- 推理
  // 逐帧推理会产生大量张量，wasm 堆中的副本需显式回收（同 app.js）
  function disposeTensor(t) {
    try { if (t && typeof t.dispose === 'function') t.dispose(); } catch (e) {}
  }

  function infer() {
    if (inferBusy || !session || !running) return;
    var prep = prepare();
    if (!prep) return;
    inferBusy = true;
    var t0 = performance.now();
    var input = new ort.Tensor('float32', prep.data, [1, 3, IN_SIZE, IN_SIZE]);
    var held = null;
    var feed = {};
    feed[sessionInput] = input;

    session.run(feed).then(function (res) {
      held = res;
      var tensor = res[session.outputNames[0]];
      var list = toImage(decode(tensor), prep);
      persons = list;
      personCount = list.length;
      lastCost = performance.now() - t0;
      frameCount += 1;
      var now = performance.now();
      if (now - fpsWindowAt >= 1000) {
        fps = frameCount * 1000 / (now - fpsWindowAt);
        frameCount = 0;
        fpsWindowAt = now;
        setFpsLabels(fps);
        $('stCost').textContent = lastCost.toFixed(0) + ' ms';
        $('stPersons').textContent = String(personCount);
        $('hudPersons').textContent = personCount + ' 人';
      }
      setInfer('运行中 · ' + lastCost.toFixed(0) + ' ms');
    }).catch(function (err) {
      setInfer('推理失败');
      log('推理失败：' + (err && err.message ? err.message : err));
      running = false;
    }).then(function () {
      disposeTensor(input);
      if (held) {
        Object.keys(held).forEach(function (k) { disposeTensor(held[k]); });
      }
      inferBusy = false;
    });
  }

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

  // ---------------------------------------------------------------- 主循环
  function tick() {
    if (!running) return;
    loopId = requestAnimationFrame(tick);
    if (document.hidden) return;
    syncSize();
    drawFrame();
    if (!inferBusy && session && video.readyState >= 2) infer();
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
        cost: lastCost,
        persons: personCount,
        modelReady: !!session,
        sessionInput: sessionInput,
        perm: $('stPerm').textContent,
        device: $('stDevice').textContent,
        model: $('stModel').textContent,
        firstKpt: persons[0] ? Array.prototype.slice.call(persons[0].k, 0, 12) : null,
        firstBox: persons[0] ? [persons[0].x, persons[0].y, persons[0].w, persons[0].h] : null
      };
    }
  };
})();
