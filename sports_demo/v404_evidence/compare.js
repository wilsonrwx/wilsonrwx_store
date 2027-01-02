'use strict';
// A/B 对比：A=单线（DEMO 默认自动识别），B=开放曲线（同一份数据、同一套阈值）
// 直接抽取 app.js 里的真实函数执行，不重写判定逻辑。
// 另含回归证据：直线路径在 V0.403 与改动版上必须逐帧一致。
const fs = require('fs');
const path = require('path');

const DATA = '/home/trae/water404/data';
const BASE = '/home/trae/water404/src/app.js';
const MOD = '/home/trae/water404/build/app.js';

const FNS = [
  'lineYAt', 'medianOf', 'profileIsRegion', 'profileYAt', 'boxGapAgainstProfile',
  'computeWaterLine', 'judgeFrames', 'judgeFromGap', 'frameBoxes',
  'polySignedGap', 'planeCurveY', 'planeBoundaryAt', 'robustQuadFit',
  'planeProfileFromPoints', 'autoDetectWater', 'subjectPoint', 'headSpan',
  'planeAccum', 'planeSample', 'detectOpenSurface', 'detectClosedWindow',
  'autoDetectPlane', 'computePlaneFrames', 'judgeFramesPlane',
  'buildAlertCum', 'drownGap', 'drownUnavailableReason', 'judgeDrowning',
];
const VARS = ['WATER_BAND_FRAC', 'WATER_MEDIAN_WIN', 'WATER_UNCERT_MAX_SEC', 'WATER_MIN_RUN',
  'WATER_TRI_BAND', 'WATER_LONG_SEG_SEC', 'DROWN_DEFAULT'];

function extractOne(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('missing function ' + name);
  const j = src.indexOf('{', i);
  let depth = 0, end = -1;
  for (let k = j; k < src.length; k++) {
    const c = src[k];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  return src.slice(i, end);
}

function loadModule(appPath) {
  const src = fs.readFileSync(appPath, 'utf8');
  const fnNames = new Set([...src.matchAll(/function ([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]));
  const varMap = new Map();
  for (const m of src.matchAll(/\n  var ([A-Za-z_$][\w$]*) = ([^;]+);/g)) {
    if (!varMap.has(m[1])) varMap.set(m[1], m[2]);
  }
  const done = new Set();
  const chunks = [];
  const needVars = new Set(VARS);
  const queue = FNS.filter((n) => fnNames.has(n));
  while (queue.length) {
    const name = queue.shift();
    if (done.has(name)) continue;
    done.add(name);
    const body = extractOne(src, name);
    chunks.push(body);
    for (const m of body.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
      const id = m[1];
      if (['function', 'if', 'for', 'while', 'switch', 'catch'].indexOf(id) >= 0) continue;
      if (fnNames.has(id) && !done.has(id)) queue.push(id);
    }
    for (const m of body.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) needVars.add(m[1]);
  }
  const varSrc = [];
  for (const v of needVars) if (varMap.has(v)) varSrc.push('var ' + v + ' = ' + varMap.get(v) + ';');
  const shim = ['profileIsRegion', 'profileYAt', 'boxGapAgainstProfile'].every((n) => fnNames.has(n)) ? '' : `
      function profileIsRegion(p){ return false; }
      function profileYAt(p,u,dy){ return lineYAt(p.p1,p.p2,u)+(dy||0); }
      function boxGapAgainstProfile(p,b,dy){
        var g=Infinity, ly=0;
        [b.x,b.x+b.w*0.5,b.x+b.w].forEach(function(u){
          var yy=lineYAt(p.p1,p.p2,Math.max(0,Math.min(1,u)))+(dy||0);
          if(b.y-yy<g){g=b.y-yy;ly=yy;}
        });
        return {g:g,ly:ly};
      }`;
  const body = `
    var DIAG = false;
    var window = {};
    var location = { search: '' };
    var document = { createElement: function () { return { getContext: function () { return null; } }; } };
    var PHASE_CFG = { drown: { ok: false, cfg: null } };
    ${varSrc.join('\n')}
    ${shim}
    ${chunks.join('\n')}
    return { computeWaterLine, judgeFrames, autoDetectWater, autoDetectPlane,
             judgeDrowning, planeProfileFromPoints, polySignedGap, profileYAt,
             planeBoundaryAt, judgeFramesPlane, DROWN_DEFAULT };
  `;
  return new Function(body)();
}

function loadData() {
  const meta = JSON.parse(fs.readFileSync(path.join(DATA, 'meta.json'), 'utf8'));
  const edgeBuf = fs.readFileSync(path.join(DATA, 'edge.bin'));
  const planeBuf = fs.readFileSync(path.join(DATA, 'plane.bin'));
  return {
    meta,
    res: {
      count: meta.count, fps: meta.fps, nativeFps: meta.nativeFps,
      times: Float32Array.from(meta.times), srcW: meta.srcW, srcH: meta.srcH,
      duration: meta.dur, boxes: meta.boxes,
      edge: { bands: meta.bands, rows: meta.rows,
        data: new Uint8Array(edgeBuf.buffer, edgeBuf.byteOffset, edgeBuf.length) },
      plane: { gw: meta.gw, gh: meta.gh, count: meta.count,
        data: new Uint8Array(planeBuf.buffer, planeBuf.byteOffset, planeBuf.length) },
    },
  };
}

/** 截取一段帧，得到独立的 res（用于按镜头分别评估） */
function sliceRes(res, from, to) {
  const n = to - from;
  const rows = res.edge.rows, bands = res.edge.bands;
  const eg = new Uint8Array(n * rows * bands);
  eg.set(res.edge.data.subarray(from * rows * bands, (from + n) * rows * bands));
  const per = res.plane.gw * res.plane.gh * 3;
  const pg = new Uint8Array(n * per);
  pg.set(res.plane.data.subarray(from * per, (from + n) * per));
  return {
    count: n, fps: res.fps, nativeFps: res.nativeFps,
    times: res.times.slice(from, to), srcW: res.srcW, srcH: res.srcH,
    duration: (to - from) / res.fps,
    boxes: res.boxes.slice(from, to),
    edge: { bands, rows, data: eg },
    plane: { gw: res.plane.gw, gh: res.plane.gh, count: n, data: pg },
  };
}

function run(base, mod, res, label, srcH) {
  const out = { label, frames: res.count };
  const autoA = base.autoDetectWater(res);
  if (!autoA.ok) { out.error = 'A autoDetectWater: ' + autoA.reason; return out; }
  const pA = { kind: 'line', source: 'auto', p1: autoA.line.p1, p2: autoA.line.p2 };
  const wA = mod.computeWaterLine(res, pA);
  const jA = mod.judgeFrames(res, wA, pA);

  // 回归：同输入下基线版与改动版在直线路径必须一致
  const wB0 = base.computeWaterLine(res, pA);
  const jB0 = base.judgeFrames(res, wB0, pA);
  let reg = 0;
  for (let i = 0; i < res.count; i++) if (jA.tri[i] !== jB0.tri[i]) reg++;

  const autoP = base.autoDetectPlane(res);
  out.regTriDiff = reg;
  out.A = {
    slope: autoA.metrics.slope, angleDeg: autoA.metrics.angle, y: autoA.metrics.y,
    conf: autoA.metrics.confidence, counts: jA.counts, total: jA.total, longest: jA.longest,
    segN: jA.segs.length, dyP50: wA.stats.p50, dyP90: wA.stats.p90,
  };
  const cfg = base.DROWN_DEFAULT;
  const vA = mod.judgeDrowning(res, { ok: true, mode: 'side', profile: pA, water: wA, judge: jA }, cfg);
  out.A.verdict = vA.ok ? (vA.drowned ? 'DROWN' : 'NO') : ('NA:' + vA.reason);

  if (!autoP.ok) { out.Berror = 'autoDetectPlane: ' + (autoP.metrics ? autoP.metrics.reason : autoP.reason); return out; }
  const ap = autoP.profile;
  const pB = { kind: ap.kind, source: 'auto', curve: ap.curve, polyline: ap.polyline,
    dy: ap.dy, cx: ap.cx, cy: ap.cy, rx: ap.rx, ry: ap.ry, frames: ap.frames };
  const wB = mod.computeWaterLine(res, pB);
  if (!wB.ok) { out.Berror = 'computeWaterLine: ' + wB.reason; return out; }
  const jB = mod.judgeFrames(res, wB, pB);
  const vB = mod.judgeDrowning(res, { ok: true, mode: 'side', profile: pB, water: wB, judge: jB }, cfg);
  out.B = {
    geometry: autoP.metrics.geometry, conf: autoP.metrics.confidence,
    counts: jB.counts, total: jB.total, longest: jB.longest, segN: jB.segs.length,
    dyP50: wB.stats.p50, dyP90: wB.stats.p90,
  };
  out.B.verdict = vB.ok ? (vB.drowned ? 'DROWN' : 'NO') : ('NA:' + vB.reason);

  let flip = 0;
  const fromTo = {};
  let dsum = 0, dmax = 0, dn = 0;
  for (let i = 0; i < res.count; i++) {
    if (jA.tri[i] !== jB.tri[i]) { flip++; const k = jA.tri[i] + '->' + jB.tri[i]; fromTo[k] = (fromTo[k] || 0) + 1; }
    const a = jA.gapY[i], b = jB.gapY[i];
    if (!Number.isNaN(a) && !Number.isNaN(b)) { const d = Math.abs(a - b); dsum += d; dmax = Math.max(dmax, d); dn++; }
  }
  out.diff = {
    triFlip: flip, triFlipPct: +(flip / res.count * 100).toFixed(1), fromTo,
    totalDelta: +(jB.total - jA.total).toFixed(3),
    longestDelta: +(jB.longest - jA.longest).toFixed(3),
    verdictFlip: (vA.ok && vB.ok) ? ((!!vA.drowned) !== (!!vB.drowned)) : null,
    gapMeanPx: dn ? +(dsum / dn * srcH).toFixed(0) : null,
    gapMaxPx: +(dmax * srcH).toFixed(0),
  };
  const xs = [0, 0.25, 0.5, 0.75, 1];
  out.geom = xs.map((x) => ({ x,
    A: +mod.profileYAt(pA, x, 0).toFixed(4),
    B: +mod.profileYAt(pB, x, 0).toFixed(4),
    dPx: +((mod.profileYAt(pB, x, 0) - mod.profileYAt(pA, x, 0)) * srcH).toFixed(0) }));
  out.triA = Array.from(jA.tri);
  out.triB = Array.from(jB.tri);
  return out;
}

function main() {
  const { meta, res } = loadData();
  const base = loadModule(BASE);
  const mod = loadModule(MOD);
  console.log('clip: ' + meta.srcW + 'x' + meta.srcH + ' dur=' + meta.dur.toFixed(2) + 's' +
    ' sampled=' + meta.count + ' frames @' + meta.fps.toFixed(2) + 'fps' +
    ' canvas=' + meta.canvasW + 'x' + meta.canvasH);

  const FPS = meta.fps;
  const segs = [
    { label: '整片', from: 0, to: meta.count },
    { label: '镜头1 岸拍 0–1.76s', from: 0, to: Math.round(1.76 * FPS) },
    { label: '镜头2 水下 1.76–16.61s', from: Math.round(1.76 * FPS), to: Math.round(16.61 * FPS) },
    { label: '镜头3 岸拍 16.61–18.88s', from: Math.round(16.61 * FPS), to: meta.count },
  ];
  const results = [];
  for (const s of segs) {
    const r = run(base, mod, sliceRes(res, s.from, s.to), s.label, meta.srcH);
    results.push(r);
    console.log('\n========== ' + s.label + '  (' + r.frames + ' 帧) ==========');
    if (r.error) { console.log('  ' + r.error); continue; }
    console.log('  回归(直线路径 tri 不一致帧): ' + r.regTriDiff);
    console.log('  A 单线: 直线 y=' + r.A.y.toFixed(3) + ' 倾角=' + r.A.angleDeg.toFixed(2) +
      '° conf=' + r.A.conf + ' | 三态 水下/水上/不确定=' + JSON.stringify(r.A.counts) +
      ' | 总' + r.A.total.toFixed(2) + 's 最长' + r.A.longest.toFixed(2) + 's 段' + r.A.segN +
      ' | dy p50/p90=' + r.A.dyP50.toFixed(2) + '/' + r.A.dyP90.toFixed(2) + '%' + ' | 结论=' + r.A.verdict);
    if (!r.B) { console.log('  B: 识别不出 → ' + r.Berror); continue; }
    console.log('  B 曲线: 几何=' + r.B.geometry + ' conf=' + r.B.conf +
      ' | 三态=' + JSON.stringify(r.B.counts) + ' | 总' + r.B.total.toFixed(2) + 's 最长' +
      r.B.longest.toFixed(2) + 's 段' + r.B.segN + ' | dy p50/p90=' + r.B.dyP50.toFixed(2) + '/' +
      r.B.dyP90.toFixed(2) + '%' + ' | 结论=' + r.B.verdict);
    console.log('  差值: 三态翻转 ' + r.diff.triFlip + ' 帧(' + r.diff.triFlipPct + '%) ' +
      JSON.stringify(r.diff.fromTo) + ' | 总时长差 ' + r.diff.totalDelta + 's | 最长段差 ' +
      r.diff.longestDelta + 's | 结论翻转 ' + (r.diff.verdictFlip === null ? 'n/a' : r.diff.verdictFlip));
    console.log('  gapY |B-A|: 均值 ' + r.diff.gapMeanPx + 'px(4K) 最大 ' + r.diff.gapMaxPx + 'px(4K)');
    console.log('  几何: ' + r.geom.map((g) => 'x=' + g.x + ' A=' + g.A + ' B=' + g.B + ' Δ=' + g.dPx + 'px').join(' | '));
  }
  fs.writeFileSync('/home/trae/water404/out/compare.json', JSON.stringify({ meta: { frames: meta.count, fps: meta.fps, srcW: meta.srcW, srcH: meta.srcH }, results }));
  console.log('\n已写出 out/compare.json');
}

if (require.main === module) main();
module.exports = { loadModule, loadData, sliceRes, BASE, MOD };
