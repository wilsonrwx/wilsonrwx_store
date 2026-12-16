/* 摄像头页 · 姿态推理 Worker（V0.345 · 本地 WebGPU 测试构建 wgpu2）
 *
 * 目的：把「letterbox + 张量化 + ONNX 推理 + 解码/NMS」从主线程搬到这里，
 * 主线程只保留 video → canvas 绘制与骨架叠加，视频帧率不再被推理阻塞。
 *
 * 协议（main → worker）：
 *   { type:'init', opts:{ modelUrl, preferWebgpu, windowHasGpu, numThreads, inSize, confMin, iouMax, minBoxArea } }
 *   { type:'frame', seq, bitmap }   // ImageBitmap，零拷贝转移
 * 协议（worker → main）：
 *   { type:'progress', phase:'download'|'init', pct }
 *   { type:'ready', ep, epDetail, build, ortVersion, threads, input, output, loadMs }
 *   { type:'result', seq, persons, costMs, runMs, prepMs, ep }
 *   { type:'error', stage, message, epDetail }
 *   { type:'log', msg }
 *
 * 注意：本 Worker 只持有一个 session（不会因每帧重复创建），推理频率由主线程节流。
 */
'use strict';

var WORKER_BUILD = 'V0.345-wgpu2';

// WebGPU 版：ORT 1.22.0 jsep 构建（同时含 webgpu / wasm 两个 EP）。
// 1.22.0 是最后一个仍使用 jsep 三件套的 WebGPU 构建（1.23+ 改用 asyncify）。
// 该构建的 wasm 胶水与二进制必须成对使用 jsep 文件，不能复用非 jsep 的 ort-wasm-simd-*。
// 带 ?v= 是为了避免浏览器复用上一版同名 jsep 文件导致 JS/wasm 版本错配。
var VQ = '?v=0.345-wgpu2';
var ORT_PATH = new URL('assets/ort/webgpu/ort.webgpu.min.js' + VQ, self.location.href).href;
var WASM_MJS = new URL('assets/ort/webgpu/ort-wasm-simd-threaded.jsep.mjs' + VQ, self.location.href).href;
var WASM_BIN = new URL('assets/ort/webgpu/ort-wasm-simd-threaded.jsep.wasm' + VQ, self.location.href).href;

var session = null;
var inputName = 'images';
var outputName = 'output0';
var ep = 'wasm';
var epDetail = '';
var ortLoaded = false;
var cfg = {
  inSize: 640,
  confMin: 0.35,
  iouMax: 0.45,
  minBoxArea: 0.0015
};

// 640×640 的 letterbox 画布与张量缓冲在 Worker 内复用，避免每帧分配
var canvas = null;
var cctx = null;
var f32 = null;

function post(msg) { self.postMessage(msg); }
function log(msg) { post({ type: 'log', msg: msg }); }

function errText(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  return e.message ? e.message : String(e);
}

function ortVersion() {
  try {
    return (ort.env.versions && (ort.env.versions.common || ort.env.versions.web)) || '?';
  } catch (e) { return '?'; }
}

function gpuEnvText(opts) {
  return 'Worker: navigator.gpu=' + (typeof navigator.gpu) +
    ' · secure=' + !!self.isSecureContext +
    ' · COI=' + !!self.crossOriginIsolated +
    ' · 主线程 navigator.gpu=' + (opts && opts.windowHasGpu ? '有' : '无') +
    ' · UA=' + (navigator.userAgent || '?');
}

function createWasmSession(buf) {
  return ort.InferenceSession.create(buf, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all'
  });
}

/** 先自己 requestAdapter，再把 adapter 注入 ORT；session 创建失败时保留原始错误。 */
function createWebgpuSession(buf, opts) {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    return Promise.reject(new Error(
      'Worker 内 navigator.gpu 不存在（主线程 ' + (opts && opts.windowHasGpu ? '有' : '无') +
      '）；请确认 Chrome/Edge 144+ 或 Safari 26+、页面为 https/localhost，' +
      '且未用 --disable-features=WebGPU 或企业策略禁用 Worker WebGPU'
    ));
  }
  if (!ort.env.webgpu) {
    return Promise.reject(new Error('ort.env.webgpu 不存在：当前 ort.webgpu.min.js 未注册 WebGPU EP'));
  }

  log('WebGPU: navigator.gpu 存在，requestAdapter()…');
  var adapterPromise;
  try {
    adapterPromise = navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  } catch (e) {
    return Promise.reject(new Error('requestAdapter() 同步失败：' + errText(e)));
  }

  return adapterPromise.then(function (adapter) {
    if (!adapter) {
      log('WebGPU: high-performance 适配器为空，改用默认参数再试…');
      return navigator.gpu.requestAdapter();
    }
    return adapter;
  }).then(function (adapter) {
    if (!adapter) throw new Error('requestAdapter() 返回 null（无可用 GPU 适配器；检查 chrome://gpu 与图形加速设置）');

    var info = {};
    try { info = adapter.info || {}; } catch (e) {}
    var infoText = [info.vendor, info.architecture, info.device, info.description]
      .filter(Boolean).join(' / ') || '（浏览器未暴露 adapter.info）';
    var featureText = '?';
    try { featureText = Array.from(adapter.features || []).slice(0, 8).join(', ') || '（无）'; } catch (e) {}
    log('WebGPU 适配器：' + infoText + ' · features: ' + featureText);

    // 注入同一个 adapter，避免 ORT 内部再次 requestAdapter 时选到别的适配器/软件适配器
    try {
      ort.env.webgpu.adapter = adapter;
      ort.env.webgpu.powerPreference = 'high-performance';
    } catch (e) {
      log('WebGPU: 注入 ort.env.webgpu.adapter 失败（继续让 ORT 自行申请）：' + errText(e));
    }

    log('WebGPU: 创建 session（strict webgpu）…');
    return ort.InferenceSession.create(buf, {
      executionProviders: ['webgpu'],
      graphOptimizationLevel: 'all'
    }).then(function (s) {
      log('WebGPU EP 就绪（strict webgpu）');
      return { session: s, ep: 'webgpu', detail: 'adapter: ' + infoText };
    }, function (err) {
      var first = errText(err);
      log('strict webgpu 失败：' + first + '；尝试 webgpu+wasm（部分节点回退 CPU）…');
      return ort.InferenceSession.create(buf, {
        executionProviders: ['webgpu', 'wasm'],
        graphOptimizationLevel: 'all'
      }).then(function (s) {
        log('WebGPU EP 就绪（webgpu+wasm，部分节点 CPU）');
        return {
          session: s,
          ep: 'webgpu+wasm（部分节点 CPU）',
          detail: 'strict webgpu 失败: ' + first
        };
      }, function (err2) {
        throw new Error('strict webgpu: ' + first + ' · webgpu+wasm: ' + errText(err2));
      });
    });
  });
}

function ortEnsure() {
  if (ortLoaded) return;
  importScripts(ORT_PATH);
  ortLoaded = true;
}

function fetchBuffer(url, onProgress) {
  return fetch(url).then(function (res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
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

function setupBuffers(inSize) {
  if (canvas && canvas.width === inSize) return;
  canvas = new OffscreenCanvas(inSize, inSize);
  cctx = canvas.getContext('2d', { willReadFrequently: true });
  f32 = new Float32Array(inSize * inSize * 3);
}

function init(opts) {
  cfg = {
    inSize: opts.inSize || 640,
    confMin: opts.confMin != null ? opts.confMin : 0.35,
    iouMax: opts.iouMax != null ? opts.iouMax : 0.45,
    minBoxArea: opts.minBoxArea != null ? opts.minBoxArea : 0.0015
  };
  setupBuffers(cfg.inSize);

  if (session) {
    post({
      type: 'ready', ep: ep,
      threads: ort.env.wasm.numThreads || opts.numThreads || 1,
      input: inputName, output: outputName, loadMs: 0, reuse: true
    });
    return;
  }

  var t0 = performance.now();
  try {
    ortEnsure();
  } catch (e) {
    post({ type: 'error', stage: 'ort', message: '加载 onnxruntime-web 失败：' + (e && e.message ? e.message : e) });
    return;
  }

  // jsep 构建：胶水与 wasm 都指向 assets/ort/webgpu/，wasm fallback 也复用同一套文件
  ort.env.wasm.wasmPaths = { mjs: WASM_MJS, wasm: WASM_BIN };
  ort.env.wasm.numThreads = opts.numThreads || 1;
  ort.env.wasm.simd = true;
  ort.env.logLevel = 'error';

  post({ type: 'progress', phase: 'download', pct: 0 });
  fetchBuffer(opts.modelUrl, function (p) {
    post({ type: 'progress', phase: 'download', pct: p });
  }).then(function (buf) {
    post({ type: 'progress', phase: 'init', pct: 1 });

    // 默认优先 WebGPU；navigator.gpu 缺失、无可用适配器或 session 创建失败都如实回退 wasm。
    var hasWebgpu = typeof navigator !== 'undefined' && !!navigator.gpu;
    if (opts.preferWebgpu && !hasWebgpu) {
      log('当前浏览器未提供 navigator.gpu（需 Chrome/Edge 113+ 或 Safari 18+，且 https / localhost），自动回退 wasm');
    }
    if (opts.preferWebgpu && hasWebgpu) {
      log('尝试 WebGPU EP…');
      return ort.InferenceSession.create(buf, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all'
      }).then(function (s) {
        ep = 'webgpu';
        log('WebGPU EP 就绪');
        return s;
      }, function (err) {
        log('WebGPU EP 创建失败（' + (err && err.message ? err.message : err) + '），自动回退 wasm');
        ep = 'wasm（WebGPU 回退）';
        return ort.InferenceSession.create(buf, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
      });
    }
    ep = opts.preferWebgpu ? 'wasm（WebGPU 不可用）' : 'wasm';
    return ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
  }).then(function (s) {
    session = s;
    inputName = (s.inputNames && s.inputNames[0]) || 'images';
    outputName = (s.outputNames && s.outputNames[0]) || 'output0';
    post({
      type: 'ready',
      ep: ep,
      // 始终回传实际配置的 wasm 线程数；WebGPU 时它是 CPU 备用/回退线程
      threads: ort.env.wasm.numThreads || 1,
      input: inputName,
      output: outputName,
      loadMs: Math.round(performance.now() - t0)
    });
  }).catch(function (err) {
    session = null;
    post({ type: 'error', stage: 'init', message: (err && err.message ? err.message : String(err)) });
  });
}

/** 输出布局兼容 [1,56,8400] 与 [1,8400,56]；56 = 4 框 + 1 置信度 + 17×3 关键点 */
function decode(tensor) {
  var o = tensor.data;
  var dims = tensor.dims;
  var C = 56;
  var channelMajor = dims.length === 3 && dims[1] === C;
  var n = channelMajor ? dims[2] : dims[1];
  var stride = channelMajor ? dims[2] : C;
  var cand = [];
  var i;

  for (i = 0; i < n; i++) {
    var score = channelMajor ? o[4 * stride + i] : o[i * C + 4];
    if (score < cfg.confMin) continue;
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
      if (uni > 0 && inter / uni > cfg.iouMax) { ok = false; break; }
    }
    if (ok) kept.push(box);
    if (kept.length >= 6) break;
  }
  return kept;
}

/** letterbox 坐标 → 画面像素坐标；关键点存归一化坐标（0–1），绘制时乘画布宽高 */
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
    if (!(w > 6) || !(h > 6) || w * h < cfg.minBoxArea * prep.w * prep.h) continue;
    var k = new Float32Array(17 * 3);
    for (var j = 0; j < 17; j++) {
      k[j * 3] = ((b.k[j * 3] - prep.ox) / prep.scale) / prep.w;
      k[j * 3 + 1] = ((b.k[j * 3 + 1] - prep.oy) / prep.scale) / prep.h;
      k[j * 3 + 2] = b.k[j * 3 + 2];
    }
    out.push({ x: x1, y: y1, w: w, h: h, score: b.score, k: k });
  }
  out.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
  return out;
}

function disposeTensor(t) {
  try { if (t && typeof t.dispose === 'function') t.dispose(); } catch (e) {}
}

function runFrame(msg) {
  if (!session) { post({ type: 'error', stage: 'run', message: '模型尚未就绪' }); return; }
  var t0 = performance.now();
  var bmp = msg.bitmap;
  var w = bmp.width;
  var h = bmp.height;
  var IN = cfg.inSize;
  var scale = Math.min(IN / w, IN / h);
  var nw = Math.round(w * scale);
  var nh = Math.round(h * scale);
  var ox = (IN - nw) / 2;
  var oy = (IN - nh) / 2;

  cctx.fillStyle = 'rgb(114,114,114)';
  cctx.fillRect(0, 0, IN, IN);
  cctx.drawImage(bmp, 0, 0, w, h, ox, oy, nw, nh);
  if (typeof bmp.close === 'function') bmp.close();

  var px = cctx.getImageData(0, 0, IN, IN).data;
  var area = IN * IN;
  var data = f32;
  for (var i = 0, p = 0; p < area; i += 4, p++) {
    data[p] = px[i] / 255;
    data[p + area] = px[i + 1] / 255;
    data[p + area * 2] = px[i + 2] / 255;
  }
  var prepMs = performance.now() - t0;

  var input = new ort.Tensor('float32', data, [1, 3, IN, IN]);
  var feed = {};
  feed[inputName] = input;
  var t1 = performance.now();

  session.run(feed).then(function (res) {
    var runMs = performance.now() - t1;
    var list = toImage(decode(res[outputName]), { ox: ox, oy: oy, scale: scale, w: w, h: h });
    Object.keys(res).forEach(function (k) { disposeTensor(res[k]); });
    disposeTensor(input);
    post({
      type: 'result',
      seq: msg.seq,
      persons: list,
      costMs: Math.round(performance.now() - t0),
      runMs: Math.round(runMs),
      prepMs: Math.round(prepMs),
      ep: ep
    });
  }).catch(function (err) {
    disposeTensor(input);
    post({ type: 'error', stage: 'run', message: (err && err.message ? err.message : String(err)) });
  });
}

self.onmessage = function (e) {
  var m = e.data;
  if (!m || !m.type) return;
  if (m.type === 'init') init(m.opts || {});
  else if (m.type === 'frame') runFrame(m);
};
