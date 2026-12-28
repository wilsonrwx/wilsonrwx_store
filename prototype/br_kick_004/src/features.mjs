/**
 * 特征序列构建（2D，纯几何，不含任何识别模型）
 *
 * 所有长度量都除以当帧躯干长（肩中点到髋中点的距离），因此与坐标单位无关，
 * 也与人在画面里的远近无关。
 *
 * 体轴定义：
 *   u = normalize(肩中点 - 髋中点)          // 指向身体前方
 *   n = u 在图像平面内旋转 90°，取 n.y >= 0  // 体轴法向，本文称「垂直」
 *   某点相对髋中点的法向投影 / 躯干长 = 该点的「垂直位移」
 *
 * 法向取「图像向下」为正：机位翻转时符号会反，但本规则只用到振幅与膝间距，
 * 对整体符号不敏感；符号一致性留给标定阶段处理。
 */

import { normalizePoints } from './keypoints.mjs';

const DEG = 180 / Math.PI;

/** 向量 b 处、由 a-b-c 构成的夹角（度） */
export function angleAt(a, b, c) {
  const ax = a.x - b.x;
  const ay = a.y - b.y;
  const cx = c.x - b.x;
  const cy = c.y - b.y;
  const na = Math.hypot(ax, ay);
  const nc = Math.hypot(cx, cy);
  if (!(na > 1e-9) || !(nc > 1e-9)) return null;
  const cos = (ax * cx + ay * cy) / (na * nc);
  return Math.acos(Math.max(-1, Math.min(1, cos))) * DEG;
}

function dot(ax, ay, bx, by) {
  return ax * bx + ay * by;
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort(function (a, b) { return a - b; });
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function frameTime(frame, index, fps) {
  if (frame && Number.isFinite(frame.t)) return frame.t;
  if (frame && Number.isFinite(frame.time)) return frame.time;
  return index / fps;
}

function frameView(frame) {
  if (!frame) return null;
  return frame.view || frame.viewKey || frame.camera || null;
}

/** 内部线性插值：只填内部短缺口，不外推两端 */
function fillGaps(values, times, maxGapFrames) {
  const n = values.length;
  const out = Float64Array.from(values);
  const filled = new Uint8Array(n);
  let i = 0;
  while (i < n) {
    if (Number.isFinite(out[i])) { i++; continue; }
    let j = i;
    while (j < n && !Number.isFinite(out[j])) j++;
    const gap = j - i;
    if (i > 0 && j < n && gap <= maxGapFrames) {
      const v0 = out[i - 1];
      const v1 = out[j];
      const t0 = times[i - 1];
      const t1 = times[j];
      const span = Math.max(t1 - t0, 1e-9);
      for (let k = i; k < j; k++) {
        const w = (times[k] - t0) / span;
        out[k] = v0 + (v1 - v0) * w;
        filled[k] = 1;
      }
    }
    i = j;
  }
  return { values: out, filled };
}

/** 索引窗口中值滤波；中心无值则保持无值（不猜） */
function medianSmooth(values, win) {
  const n = values.length;
  const half = Math.max(0, Math.floor(win / 2));
  const out = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(values[i])) continue;
    const buf = [];
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) {
      if (Number.isFinite(values[k])) buf.push(values[k]);
    }
    if (!buf.length) continue;
    out[i] = median(buf);
  }
  return out;
}

/**
 * @param {Array} frames 逐帧关键点
 * @param {object} th 解析后的阈值
 * @returns {object} 特征序列
 */
export function buildFeatureSeries(frames, th) {
  const fps = Number.isFinite(th.fpsFallback) && th.fpsFallback > 0 ? th.fpsFallback : 30;
  const n = frames.length;
  const times = new Float64Array(n);
  const views = new Array(n).fill(null);
  const valid = new Uint8Array(n);
  const scores = new Float64Array(n).fill(NaN);

  const anklePerpMean = new Float64Array(n).fill(NaN);
  const ankleAxialMean = new Float64Array(n).fill(NaN);
  const anklePerpL = new Float64Array(n).fill(NaN);
  const anklePerpR = new Float64Array(n).fill(NaN);
  const kneeAngleMid = new Float64Array(n).fill(NaN);
  const kneeAbduction = new Float64Array(n).fill(NaN);
  const torsoLen = new Float64Array(n).fill(NaN);
  const hipWidth = new Float64Array(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    const frame = frames[i] || {};
    times[i] = frameTime(frame, i, fps);
    views[i] = frameView(frame);

    const src = frame.points || frame.keypoints || frame.kpts || frame.k;
    const pts = normalizePoints(src);
    if (!pts) continue;

    const minS = th.minPointScore;
    function P(name) {
      const p = pts[name];
      if (!p || !(p.score >= minS)) return null;
      return p;
    }

    const shL = P('left_shoulder');
    const shR = P('right_shoulder');
    const hiL = P('left_hip');
    const hiR = P('right_hip');
    if (!shL || !shR || !hiL || !hiR) continue;

    const shMid = { x: (shL.x + shR.x) / 2, y: (shL.y + shR.y) / 2 };
    const hiMid = { x: (hiL.x + hiR.x) / 2, y: (hiL.y + hiR.y) / 2 };
    const tx = shMid.x - hiMid.x;
    const ty = shMid.y - hiMid.y;
    const torso = Math.hypot(tx, ty);
    if (!(torso > 1e-9)) continue;
    const ux = tx / torso;
    const uy = ty / torso;
    // 图像平面法向，取 y 向下为正
    let nx = -uy;
    let ny = ux;
    if (ny < 0) { nx = -nx; ny = -ny; }

    torsoLen[i] = torso;
    hipWidth[i] = Math.hypot(hiL.x - hiR.x, hiL.y - hiR.y);

    const knL = P('left_knee');
    const knR = P('right_knee');
    const anL = P('left_ankle');
    const anR = P('right_ankle');

    // 膝角：髋-膝-踝
    const kAngL = knL && anL ? angleAt(hiL, knL, anL) : null;
    const kAngR = knR && anR ? angleAt(hiR, knR, anR) : null;
    if (kAngL != null && kAngR != null) kneeAngleMid[i] = (kAngL + kAngR) / 2;
    else kneeAngleMid[i] = kAngL != null ? kAngL : (kAngR != null ? kAngR : NaN);

    // 踝相对髋：体轴法向（垂直）与轴向
    function ankleAxis(an) {
      if (!an) return null;
      const dx = an.x - hiMid.x;
      const dy = an.y - hiMid.y;
      return {
        perp: dot(dx, dy, nx, ny) / torso,
        axial: dot(dx, dy, ux, uy) / torso
      };
    }
    const aL = ankleAxis(anL);
    const aR = ankleAxis(anR);
    if (aL) anklePerpL[i] = aL.perp;
    if (aR) anklePerpR[i] = aR.perp;
    if (aL && aR) {
      anklePerpMean[i] = (aL.perp + aR.perp) / 2;
      ankleAxialMean[i] = (aL.axial + aR.axial) / 2;
    }

    // 膝外展：左右膝在体轴法向的间距 / 躯干长
    if (knL && knR) {
      const sep = Math.abs(dot(knL.x - knR.x, knL.y - knR.y, nx, ny));
      kneeAbduction[i] = sep / torso;
    }

    // 有效帧要求：躯干 + 双踝（同步性与振幅都依赖双踝）
    valid[i] = aL && aR ? 1 : 0;
    if (valid[i]) {
      const used = [shL, shR, hiL, hiR, anL, anR].concat(knL ? [knL] : [], knR ? [knR] : []);
      let sum = 0;
      for (let k = 0; k < used.length; k++) sum += used[k].score;
      scores[i] = sum / used.length;
    }
  }

  // 短缺口线性插值 + 中值平滑
  const perpFill = fillGaps(anklePerpMean, times, th.maxGapFrames);
  const axialFill = fillGaps(ankleAxialMean, times, th.maxGapFrames);
  const perpLFill = fillGaps(anklePerpL, times, th.maxGapFrames);
  const perpRFill = fillGaps(anklePerpR, times, th.maxGapFrames);
  const kneeAngleFill = fillGaps(kneeAngleMid, times, th.maxGapFrames);
  const abdFill = fillGaps(kneeAbduction, times, th.maxGapFrames);

  const anklePerpS = medianSmooth(perpFill.values, th.smoothMedianFrames);
  const ankleAxialS = medianSmooth(axialFill.values, th.smoothMedianFrames);
  const anklePerpLS = medianSmooth(perpLFill.values, th.smoothMedianFrames);
  const anklePerpRS = medianSmooth(perpRFill.values, th.smoothMedianFrames);
  const kneeAngleS = medianSmooth(kneeAngleFill.values, th.smoothMedianFrames);
  const kneeAbductionS = medianSmooth(abdFill.values, th.smoothMedianFrames);

  // 质量统计只按原始有效帧计数，插值帧不计入有效
  let validCount = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  for (let i = 0; i < n; i++) {
    if (valid[i]) {
      validCount++;
      if (Number.isFinite(scores[i])) { scoreSum += scores[i]; scoreCount++; }
    }
  }

  return {
    n,
    times,
    views,
    valid,
    filled: perpFill.filled,
    scores,
    raw: {
      anklePerp: anklePerpMean,
      ankleAxial: ankleAxialMean,
      anklePerpL,
      anklePerpR,
      kneeAngle: kneeAngleMid,
      kneeAbduction
    },
    anklePerpS,
    ankleAxialS,
    anklePerpLS,
    anklePerpRS,
    kneeAngleS,
    kneeAbductionS,
    torsoLen,
    hipWidth,
    stats: {
      validCount,
      validRatio: n ? validCount / n : 0,
      meanScore: scoreCount ? scoreSum / scoreCount : 0
    }
  };
}

/** 双腿同步性：去均值后按能量归一化的 1 - 差异/总幅度 */
export function legSyncOver(series, i0, i1) {
  const L = [];
  const R = [];
  for (let i = i0; i <= i1; i++) {
    const l = series.anklePerpLS[i];
    const r = series.anklePerpRS[i];
    if (Number.isFinite(l) && Number.isFinite(r)) { L.push(l); R.push(r); }
  }
  if (L.length < 4) return null;
  const ml = L.reduce(function (a, b) { return a + b; }, 0) / L.length;
  const mr = R.reduce(function (a, b) { return a + b; }, 0) / R.length;
  let diff = 0;
  let denom = 0;
  for (let k = 0; k < L.length; k++) {
    const l = L[k] - ml;
    const r = R[k] - mr;
    diff += Math.abs(l - r);
    denom += Math.abs(l) + Math.abs(r);
  }
  if (denom < 1e-9) return null;
  return Math.max(0, Math.min(1, 1 - diff / denom));
}

/** 区间内某序列的极差 */
export function rangeOver(seriesArr, i0, i1) {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = i0; i <= i1; i++) {
    const v = seriesArr[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return hi >= lo ? hi - lo : null;
}

/** 区间内某序列的中位数 */
export function medianOver(seriesArr, i0, i1) {
  const buf = [];
  for (let i = i0; i <= i1; i++) {
    const v = seriesArr[i];
    if (Number.isFinite(v)) buf.push(v);
  }
  return median(buf);
}
