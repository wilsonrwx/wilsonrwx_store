// 摄像头页性能采样（Node 18+，走 CDP，无需额外依赖）
//
// 用途：在 fake camera 下量化「视频帧率 / 推理帧率 / 单帧耗时 / long task」，
// 用于改造前后对比。探针由本脚本注入，不依赖页面自身实现，新旧版本可比。
//
// 前置：
//   cd sports_demo && python3 -m http.server 8099
//   Chrome --headless=new --remote-debugging-port=9447 --no-sandbox \
//     --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
//     --use-file-for-fake-video-capture=/tmp/person.y4m \
//     --autoplay-policy=no-user-gesture-required --user-data-dir=/tmp/chrome-perf
//
// 运行：node tests/camera-perf.mjs --cdp=9447 --url=http://127.0.0.1:8099/camera.html?embed=1 --seconds=15
import process from 'node:process';

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const PORT = args.cdp || 9222;
const PAGE = args.url || 'http://127.0.0.1:8099/camera.html?embed=1';
const SECONDS = Number(args.seconds || 15);
const LABEL = args.label || 'run';

const get = async p => (await fetch(`http://127.0.0.1:${PORT}${p}`)).json();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 探针：主线程 rAF 节奏 + longtask。两个指标都能反映「推理是否阻塞了绘制」。
const PROBE = `(function(){
  if (window.__PERF__) return;
  window.__PERF__ = { raf: [], long: [], longSupported: false, reset: function(){ this.raf.length = 0; this.long.length = 0; } };
  try {
    var po = new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) { window.__PERF__.long.push(Math.round(e.duration * 10) / 10); });
    });
    po.observe({ entryTypes: ['longtask'] });
    window.__PERF__.longSupported = true;
  } catch (e) { window.__PERF__.longErr = String(e); }
  var last = 0;
  function loop(t) {
    if (last) {
      var d = t - last;
      window.__PERF__.raf.push(Math.round(d * 10) / 10);
      if (window.__PERF__.raf.length > 20000) window.__PERF__.raf.splice(0, 5000);
    }
    last = t;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();`;

const targets = await get('/json/list');
const target = targets.find(t => t.type === 'page');
if (!target) { console.error('FAIL 找不到 page target'); process.exit(2); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const exceptions = [];
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id);
    m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
  } else if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
  return r.result.value;
};

await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
await send('Page.enable');
await send('Runtime.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
await send('Page.navigate', { url: PAGE });

// 等模型就绪且已开流（旧版推理是主线程串行，模型初始化可能要几十秒，给足时间）
const t0 = Date.now();
let ready = false;
while (Date.now() - t0 < 120000) {
  await sleep(1000);
  try {
    const st = await evaluate(`(function(){
      var d = window.__CAMERA_DEBUG__;
      if (!d) return null;
      var s = d.status();
      return { modelReady: s.modelReady, running: s.running, model: s.model };
    })()`);
    if (st && st.modelReady && st.running) {
      // 再等 2 秒让首个推理结果落盘，避免把模型初始化算进稳态
      await sleep(2000);
      ready = true;
      break;
    }
  } catch (e) { /* 页面还在跳转 */ }
}
if (!ready) { console.error('FAIL 模型或取流未就绪'); process.exit(3); }

// 清空探针窗口，开始稳态采样
await evaluate('window.__PERF__.reset(); 1');
const samples = [];
const samplesWanted = Math.round(SECONDS * 2);
for (let i = 0; i < samplesWanted; i++) {
  await sleep(500);
  const s = await evaluate(`(function(){
    var d = window.__CAMERA_DEBUG__ && window.__CAMERA_DEBUG__.status();
    return {
      t: performance.now(),
      st: d || null,
      hidden: document.hidden,
      isolated: self.crossOriginIsolated,
      cores: navigator.hardwareConcurrency || 0
    };
  })()`);
  samples.push(s);
}

const probe = await evaluate(`(function(){
  var p = window.__PERF__;
  return { raf: p.raf.slice(), long: p.long.slice(), longSupported: p.longSupported };
})()`);

const pct = (arr, q) => {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  return Math.round(a[Math.min(a.length - 1, Math.floor(q * a.length))] * 10) / 10;
};

const raf = probe.raf;
const span = raf.length > 1 ? raf.reduce((s, v) => s + v, 0) / 1000 : 0;
const videoFps = span > 0 ? Math.round(((raf.length - 1) / span) * 10) / 10 : 0;
const long = probe.long;
const longSum = Math.round(long.reduce((s, v) => s + v, 0));

const inferFpsSeries = samples.map(s => (s.st && typeof s.st.fps === 'number') ? s.st.fps : null).filter(v => v != null);
const costSeries = samples.map(s => (s.st && typeof s.st.cost === 'number') ? s.st.cost : null).filter(v => v != null);
const last = samples[samples.length - 1] || {};

const out = {
  label: LABEL,
  url: PAGE,
  seconds: SECONDS,
  videoFps,
  rafP50: pct(raf, 0.5),
  rafP95: pct(raf, 0.95),
  rafMax: raf.length ? Math.round(Math.max(...raf) * 10) / 10 : 0,
  rafOver50: raf.filter(v => v > 50).length,
  rafOver100: raf.filter(v => v > 100).length,
  rafSamples: raf.length,
  longSupported: probe.longSupported,
  longCount: long.length,
  longTotalMs: longSum,
  longMaxMs: long.length ? Math.max(...long) : 0,
  inferFps: inferFpsSeries.length ? Math.round((inferFpsSeries.reduce((a, b) => a + b, 0) / inferFpsSeries.length) * 10) / 10 : null,
  inferFpsLast: inferFpsSeries.length ? inferFpsSeries[inferFpsSeries.length - 1] : null,
  costAvgMs: costSeries.length ? Math.round(costSeries.reduce((a, b) => a + b, 0) / costSeries.length) : null,
  costMinMs: costSeries.length ? Math.round(Math.min(...costSeries)) : null,
  costMaxMs: costSeries.length ? Math.round(Math.max(...costSeries)) : null,
  persons: last.st ? last.st.persons : null,
  ep: last.st ? (last.st.ep || last.st.backend || null) : null,
  crossOriginIsolated: last.isolated,
  cores: last.cores,
  hidden: last.hidden,
  exceptions
};
console.log(JSON.stringify(out, null, 2));
ws.close();
process.exit(0);
