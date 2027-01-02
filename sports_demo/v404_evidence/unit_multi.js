'use strict';
// 多点路径单元验证：用构造的检测框与构造的水面几何，验证
//   1) 两点直线 / 三点开放曲线 / 四点闭合区域 三种 profile 的 gap 符号语义
//   2) 闭合区域走的是「区域内 = 水面之上 = gap 负」
//   3) 三态、分段、累计时长、超时累计都跟着同一个 gap
// 注意：本文件里的框是构造的，不是真实检测结果，只验证代码语义。
const { loadModule, MOD } = require('/home/trae/water404/compare.js');
const mod = loadModule(MOD);

function mkRes(boxes) {
  const n = boxes.length;
  return {
    count: n, fps: 30, times: Float32Array.from(boxes.map((_, i) => i / 30)),
    srcW: 3840, srcH: 2160, duration: n / 30, boxes,
    edge: { bands: 8, rows: 360, data: new Uint8Array(n * 360 * 8) },
    plane: null,
  };
}

function zeroWater(n) { return { ok: true, dy: new Float32Array(n) }; }

function tri(res, profile) {
  const w = zeroWater(res.count);
  const j = mod.judgeFrames(res, w, profile);
  return j;
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' -> ' + JSON.stringify(extra) : '')); }
}

// ---- 1) 两点直线：框整体在线下方 = 水下(2)，上方 = 水上(1)
const lineP = { kind: 'line', p1: { x: 0, y: 0.5 }, p2: { x: 1, y: 0.5 } };
const rLine = mkRes([
  [{ x: 0.4, y: 0.7, w: 0.1, h: 0.1 }],   // 完全在线下
  [{ x: 0.4, y: 0.2, w: 0.1, h: 0.1 }],   // 完全在线上
  [{ x: 0.4, y: 0.49, w: 0.1, h: 0.2 }],  // 压线
]);
const jLine = tri(rLine, lineP);
check('直线: 线上 0.70 -> 水下(2)', jLine.tri[0] === 2, jLine.tri[0]);
check('直线: 线上 0.20 -> 水上(1)', jLine.tri[1] === 1, jLine.tri[1]);
check('直线: 压线 -> 不确定(0)', jLine.tri[2] === 0, jLine.tri[2]);

// ---- 2) 三点开放曲线：y = 0.4 + 0.2*(x-0.5)^2 形状，两侧高中间低
const openP = { kind: 'open', curve: { a: 0.2, b: -0.2, c: 0.45 } }; // y(0)=0.45, y(0.5)=0.40, y(1)=0.45
const rOpen = mkRes([
  [{ x: 0.45, y: 0.60, w: 0.1, h: 0.1 }], // 曲线最低处下方 -> 水下
  [{ x: 0.45, y: 0.10, w: 0.1, h: 0.1 }], // 上方 -> 水上
]);
const jOpen = tri(rOpen, openP);
check('曲线: 曲线下方 -> 水下(2)', jOpen.tri[0] === 2, jOpen.tri[0]);
check('曲线: 曲线上方 -> 水上(1)', jOpen.tri[1] === 1, jOpen.tri[1]);

// ---- 3) 闭合区域：区域内 = 水面之上(1)；区域下方 = 水下(2)
const poly = [{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.1 }, { x: 0.8, y: 0.35 }, { x: 0.2, y: 0.35 }];
const polyP = { kind: 'poly', poly, curve: { a: 0, b: 0, c: 0.22 } };
const rPoly = mkRes([
  [{ x: 0.4, y: 0.15, w: 0.1, h: 0.1 }],  // 框上沿在区域内 -> 水面之上
  [{ x: 0.4, y: 0.60, w: 0.1, h: 0.1 }],  // 框上沿在区域下方 -> 水下
  [{ x: 0.05, y: 0.20, w: 0.05, h: 0.1 }],// 左侧区域外但同高度 -> 水下（区域外=水）
]);
const jPoly = tri(rPoly, polyP);
check('区域: 框上沿在区域内 -> 水上(1)', jPoly.tri[0] === 1, jPoly.tri[0]);
check('区域: 框上沿在区域下方 -> 水下(2)', jPoly.tri[1] === 2, jPoly.tri[1]);
check('区域: 水平方向在区域外 -> 水下(2)', jPoly.tri[2] === 2, jPoly.tri[2]);
check('区域: profileIsRegion 生效', mod.polySignedGap(poly, 0.5, 0.2) < 0 && mod.polySignedGap(poly, 0.5, 0.6) > 0);

// ---- 4) 分段与累计：连续 30 帧水下应得 1.000s，超时累计同步
const n = 60;
const boxes = [];
for (let i = 0; i < n; i++) boxes.push([{ x: 0.4, y: i >= 10 && i < 40 ? 0.7 : 0.2, w: 0.1, h: 0.1 }]);
const rSeg = mkRes(boxes);
const jSeg = tri(rSeg, polyP); // 用区域：y=0.7 在区域下方=水下，y=0.2 在区域内=水上
check('分段: 水下段数=1', jSeg.segs.length === 1, jSeg.segs.length);
check('分段: 时长≈1.000s', Math.abs(jSeg.total - 1.0) < 0.02, jSeg.total);
check('分段: 起点≈0.333s', Math.abs(jSeg.segs[0].startT - 1 / 3) < 0.02, jSeg.segs[0].startT);

console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
