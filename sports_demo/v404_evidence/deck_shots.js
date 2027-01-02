'use strict';
// 岸拍镜头：autoDetectWater（直线）直接失败，按用户允许的构造基线：
// 先用 app 自己的 detectOpenSurface 拟合出曲线，再在曲线上取 x=0.05 / x=0.95 两点作为「单线」基线。
// 注意：这是构造基线，不是人工标定。
const fs = require('fs');
const { loadModule, loadData, sliceRes, BASE, MOD } = require('/home/trae/water404/compare.js');

const { meta, res } = loadData();
const base = loadModule(BASE);
const mod = loadModule(MOD);
const FPS = meta.fps;
const cfg = base.DROWN_DEFAULT;

function runSeg(from, to, label) {
  const s = sliceRes(res, from, to);
  const out = { label, frames: s.count };
  const autoA = base.autoDetectWater(s);
  out.lineAuto = autoA.ok ? 'ok slope=' + autoA.metrics.slope.toFixed(3) : 'FAIL ' + autoA.reason;
  const autoP = base.autoDetectPlane(s);
  out.curveAuto = autoP.ok ? 'ok geometry=' + autoP.metrics.geometry +
    ' conf=' + autoP.metrics.confidence : 'FAIL ' + (autoP.metrics ? autoP.metrics.reason : autoP.reason);
  if (!autoP.ok) return out;
  const ap = autoP.profile;
  const pB = { kind: ap.kind, source: 'auto', curve: ap.curve, polyline: ap.polyline,
    dy: ap.dy, cx: ap.cx, cy: ap.cy, rx: ap.rx, ry: ap.ry, frames: ap.frames };
  // 构造的单线基线：曲线上取两点
  const y0 = mod.profileYAt(pB, 0.05, 0), y1 = mod.profileYAt(pB, 0.95, 0);
  const pA = { kind: 'line', source: 'constructed', p1: { x: 0.05, y: y0 }, p2: { x: 0.95, y: y1 } };
  out.baseline = 'constructed（曲线取两点） y(0.05)=' + y0.toFixed(4) + ' y(0.95)=' + y1.toFixed(4) +
    ' 斜率=' + ((y1 - y0) / 0.9).toFixed(4);
  const wA = mod.computeWaterLine(s, pA);
  const jA = wA.ok ? mod.judgeFrames(s, wA, pA) : null;
  const wB = mod.computeWaterLine(s, pB);
  const jB = wB.ok ? mod.judgeFrames(s, wB, pB) : null;
  if (!jA || !jB) { out.error = 'judgeFrames failed'; return out; }
  const vA = mod.judgeDrowning(s, { ok: true, mode: 'side', profile: pA, water: wA, judge: jA }, cfg);
  const vB = mod.judgeDrowning(s, { ok: true, mode: 'side', profile: pB, water: wB, judge: jB }, cfg);
  out.A = { counts: jA.counts, total: +jA.total.toFixed(3), longest: +jA.longest.toFixed(3),
    verdict: vA.ok ? (vA.drowned ? 'DROWN' : 'NO') : 'NA' };
  out.B = { counts: jB.counts, total: +jB.total.toFixed(3), longest: +jB.longest.toFixed(3),
    verdict: vB.ok ? (vB.drowned ? 'DROWN' : 'NO') : 'NA' };
  let flip = 0; const ft = {};
  for (let i = 0; i < s.count; i++) if (jA.tri[i] !== jB.tri[i]) { flip++; const k = jA.tri[i] + '->' + jB.tri[i]; ft[k] = (ft[k] || 0) + 1; }
  out.diff = { triFlip: flip, fromTo: ft, totalDelta: +(jB.total - jA.total).toFixed(3),
    longestDelta: +(jB.longest - jA.longest).toFixed(3),
    verdictFlip: (vA.ok && vB.ok) ? ((!!vA.drowned) !== (!!vB.drowned)) : null };
  out.geom = [0, 0.5, 1].map((x) => ({ x, A: +mod.profileYAt(pA, x, 0).toFixed(4),
    B: +mod.profileYAt(pB, x, 0).toFixed(4),
    dPx: +((mod.profileYAt(pB, x, 0) - mod.profileYAt(pA, x, 0)) * meta.srcH).toFixed(0) }));
  return out;
}

const segs = [
  { label: '镜头1 岸拍 0–1.76s', from: 0, to: Math.round(1.76 * FPS) },
  { label: '镜头3 岸拍 16.61–18.88s', from: Math.round(16.61 * FPS), to: meta.count },
];
const all = segs.map((s) => runSeg(s.from, s.to, s.label));
for (const r of all) {
  console.log('\n===== ' + r.label + ' (' + r.frames + ' 帧) =====');
  console.log('  A 自动直线: ' + r.lineAuto);
  console.log('  B 自动曲线: ' + r.curveAuto);
  if (r.error) { console.log('  ' + r.error); continue; }
  if (!r.A) continue;
  console.log('  基线: ' + r.baseline);
  console.log('  A 单线(构造): 三态=' + JSON.stringify(r.A.counts) + ' 总' + r.A.total + 's 最长' + r.A.longest + 's 结论=' + r.A.verdict);
  console.log('  B 曲线:       三态=' + JSON.stringify(r.B.counts) + ' 总' + r.B.total + 's 最长' + r.B.longest + 's 结论=' + r.B.verdict);
  console.log('  差值: 三态翻转 ' + r.diff.triFlip + ' 帧 ' + JSON.stringify(r.diff.fromTo) +
    ' | 总时长差 ' + r.diff.totalDelta + 's | 最长段差 ' + r.diff.longestDelta + 's | 结论翻转 ' + r.diff.verdictFlip);
  console.log('  几何: ' + r.geom.map((g) => 'x=' + g.x + ' Δ=' + g.dPx + 'px').join(' | '));
}
fs.writeFileSync('/home/trae/water404/out/deck_shots.json', JSON.stringify(all));
