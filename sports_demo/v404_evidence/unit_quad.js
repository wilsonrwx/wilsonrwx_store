'use strict';
// V0.404 四点四边形路径单测 + 自动路径不被污染的证据
// 覆盖：四边形内 / 外 / 边界；自交重排；面积过小拒绝；自动分支只产出 kind=line
const fs = require('fs');
const { loadModule, loadData, sliceRes, BASE, MOD } = require('/home/trae/water404/compare.js');

const mod = loadModule(MOD);
const srcMod = fs.readFileSync(MOD, 'utf8');
const srcBase = fs.readFileSync(BASE, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}

function mkRes(boxes) {
  const n = boxes.length;
  return {
    count: n, fps: 30, times: Float32Array.from(boxes.map((_, i) => i / 30)),
    srcW: 3840, srcH: 2160, duration: n / 30, boxes,
    edge: { bands: 8, rows: 360, data: new Uint8Array(n * 360 * 8) }, plane: null,
  };
}
function zeroWater(n) { return { ok: true, dy: new Float32Array(n) }; }

// 四边形：x∈[0.2,0.8]，y∈[0.1,0.35]
const QUAD = [{ x: 0.2, y: 0.35 }, { x: 0.2, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.35 }];
const prof = mod.planeProfileFromPoints(QUAD);
check('四点 -> kind=poly（不是 open）', prof.kind === 'poly', prof.kind);
check('四点 -> 四条边（poly.length=4）', prof.poly && prof.poly.length === 4, prof.poly && prof.poly.length);
check('四点 -> 面积≈0.15', prof.area && Math.abs(prof.area - 0.15) < 1e-6, prof.area);

// 区域内 / 区域外 / 边界
const r1 = mkRes([
  [{ x: 0.45, y: 0.20, w: 0.10, h: 0.10 }],  // 框上沿在四边形内 -> 水面之上(1)
  [{ x: 0.45, y: 0.60, w: 0.10, h: 0.10 }],  // 在四边形下方 -> 水下(2)
  [{ x: 0.45, y: 0.10, w: 0.10, h: 0.10 }],  // 框上沿正好压在上边界 y=0.1 -> 不确定(0)
]);
const j1 = mod.judgeFrames(r1, zeroWater(r1.count), prof);
check('四边形内 -> 水面之上(1)', j1.tri[0] === 1, j1.tri[0]);
check('四边形外(下方) -> 水下(2)', j1.tri[1] === 2, j1.tri[1]);
check('四边形边界 -> 不确定(0)', j1.tri[2] === 0, j1.tri[2]);

// 自交：按点击顺序是蝴蝶结 -> 应被极角重排成合法四边形
const BOWTIE = [{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.35 }, { x: 0.8, y: 0.1 }, { x: 0.2, y: 0.35 }];
const bt = mod.planeProfileFromPoints(BOWTIE);
check('自交 -> 重排后仍为 poly', bt.kind === 'poly', bt.kind);
check('自交 -> 已标记 reordered', bt.reordered === true, bt.reordered);
check('自交 -> 重排后不自交（面积=0.15）', bt.area && Math.abs(bt.area - 0.15) < 1e-6, bt.area);

// 面积过小：四个点挤在一起（0.01 x 0.01）
const TINY = [{ x: 0.50, y: 0.50 }, { x: 0.51, y: 0.50 }, { x: 0.51, y: 0.51 }, { x: 0.50, y: 0.51 }];
const ty = mod.planeProfileFromPoints(TINY);
check('面积<2% -> invalid', ty.kind === 'invalid', ty.kind);
check('面积<2% -> 给了原因', /2%/.test(ty.reason || ''), ty.reason);

// 三点 -> 开放曲线（精确过三点），且不再落到 poly
const THREE = [{ x: 0.1, y: 0.30 }, { x: 0.5, y: 0.20 }, { x: 0.9, y: 0.30 }];
const th = mod.planeProfileFromPoints(THREE);
check('三点 -> kind=open', th.kind === 'open', th.kind);
const y05 = th.curve.a * 0.25 + th.curve.b * 0.5 + th.curve.c;
check('三点曲线过中间点(0.5,0.20)', Math.abs(y05 - 0.20) < 1e-6, y05);
const y01 = th.curve.a * 0.01 + th.curve.b * 0.1 + th.curve.c;
check('三点曲线过左点(0.1,0.30)', Math.abs(y01 - 0.30) < 1e-6, y01);

// 三点过于集中 -> invalid
const CLUSTER = [{ x: 0.50, y: 0.50 }, { x: 0.5001, y: 0.52 }, { x: 0.5002, y: 0.48 }];
check('三点过于集中 -> invalid', mod.planeProfileFromPoints(CLUSTER).kind === 'invalid');

// 自动路径：autoDetectWater 只能产出直线，源码里自动分支不得写 open/poly
const { meta, res } = loadData();
const s2 = sliceRes(res, Math.round(1.76 * meta.fps), Math.round(16.61 * meta.fps));
const autoA = mod.autoDetectWater(s2);
check('自动识别成功且只返回 line(p1,p2)', autoA.ok && !!autoA.line.p1 && !!autoA.line.p2, autoA.reason);
check('自动识别返回值里没有 open/poly 几何', !autoA.curve && !autoA.polyline && !autoA.poly);

const autoFnBody = (() => {
  const i = srcMod.indexOf('function autoDetectWater(');
  let j = srcMod.indexOf('{', i), d = 0;
  for (let k = j; k < srcMod.length; k++) { if (srcMod[k] === '{') d++; else if (srcMod[k] === '}') { d--; if (!d) return srcMod.slice(i, k + 1); } }
})();
check('autoDetectWater 函数体内不含 kind: open/poly', !/kind:\s*'(open|poly|closed)'/.test(autoFnBody));

// 自动分支构造 profile 时显式写死 line
const autoApplyBlocks = srcMod.match(/name: '自动识别'[\s\S]{0,220}?\}, 'auto'\)/g) || [];
check('自动分支构造 profile 都显式 kind: line', autoApplyBlocks.length > 0 &&
  autoApplyBlocks.every((b) => /kind:\s*'line'/.test(b)), autoApplyBlocks.length);

// 阈值口径未被改动：与 V0.403 逐字一致
function grab(src, name) {
  const m = src.match(new RegExp('var ' + name + ' = ([^;]+);'));
  return m ? m[1] : null;
}
for (const k of ['WATER_TRI_BAND', 'WATER_MIN_RUN', 'WATER_BAND_FRAC', 'PLANE_BAND']) {
  check('阈值未变 ' + k, grab(srcMod, k) === grab(srcBase, k), [grab(srcBase, k), grab(srcMod, k)]);
}
check('minHoldSec 默认未变', /minHoldSec: 20/.test(srcMod) && /minHoldSec: 20/.test(srcBase));

console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
