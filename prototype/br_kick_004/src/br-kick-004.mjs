/**
 * BR-KICK-004「蛙泳腿后附加蝶泳腿」2D 检测原型（V0.1）
 *
 * 口径假设（规则卡与规则定义表未随仓库提供，见设计说明第 2 节）：
 *   - 单个完整蛙泳周期内只允许一次蛙泳蹬腿；蹬夹结束后的滑行段不得再出现蝶泳腿。
 *   - 出发与转身后、第一次蛙泳蹬腿之前，允许一次蝶泳腿；该次不得判违规。
 *   - 判定的对象是「动作模式」，不是关节角测量；2D 只输出事件与证据帧，不输出评分。
 *
 * 本模块不依赖任何运行时、模型或 DOM，可在 node 与浏览器 ESM 环境直接使用。
 */

import { VIEW_KEYS } from './keypoints.mjs';
import {
  resolveThresholds,
  thresholdsForView,
  viewGrade,
  provenanceOf,
  THRESHOLD_VERSION
} from './thresholds.mjs';
import { buildFeatureSeries, legSyncOver, rangeOver, medianOver } from './features.mjs';

export const RULE_ID = 'BR-KICK-004';
export const RULE_NAME = '蛙泳腿后附加蝶泳腿';
export const RULE_VERSION = 'V0.2';

/** 规则定义表里三条记录的名称带 context 后缀 */
const RULE_NAME_BY_CONTEXT = {
  swim: '蛙泳腿后附加蝶泳腿（游程内）',
  start: '蛙泳腿后附加蝶泳腿（出发窗口）',
  turn: '蛙泳腿后附加蝶泳腿（转身窗口）'
};

const CONTEXT_LABEL = { swim: '途中游', start: '出发', turn: '转身' };
const CONTEXT_ALLOWED = ['swim', 'start', 'turn'];
const EVENT_TYPES = ['start', 'turn', 'finish'];

const PHASE_ALIASES = {
  entry: 'entry', 入水: 'entry', 入水与前伸: 'entry',
  out: 'out', pull: 'out', push: 'out', catch: 'out', 抱水: 'out', 推水: 'out', 抱水与推水: 'out',
  in: 'in', 收手: 'in', 收腿: 'in', 收手收腿: 'in',
  kick: 'kick', 蹬腿: 'kick', 蹬夹: 'kick', 蹬夹与滑行: 'kick',
  glide: 'glide', 滑行: 'glide',
  // 规则定义表 V0.1「阶段枚举登记」新增：事件层水下段（草案，未生效）
  underwater: 'underwater', 水下段: 'underwater'
};

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function round(v, digits) {
  if (!Number.isFinite(v)) return null;
  const p = Math.pow(10, digits);
  return Math.round(v * p) / p;
}

/** 广播常用时间码：HH:MM:SS.mmm */
export function formatTimecode(sec) {
  if (!Number.isFinite(sec)) return null;
  const neg = sec < 0;
  let ms = Math.round(Math.abs(sec) * 1000);
  const h = Math.floor(ms / 3600000); ms -= h * 3600000;
  const m = Math.floor(ms / 60000); ms -= m * 60000;
  const s = Math.floor(ms / 1000); ms -= s * 1000;
  const pad = function (v, w) { return String(v).padStart(w, '0'); };
  return (neg ? '-' : '') + pad(h, 2) + ':' + pad(m, 2) + ':' + pad(s, 2) + '.' + pad(ms, 3);
}

function normPhase(raw) {
  if (raw == null) return null;
  const key = String(raw).trim().toLowerCase().replace(/[\s_\-]/g, '');
  if (PHASE_ALIASES[key]) return PHASE_ALIASES[key];
  if (key === '1') return 'entry';
  if (key === '2') return 'out';
  if (key === '3') return 'in';
  if (key === '4') return 'kick';
  return null;
}

function frameOfTime(times, t) {
  if (!Number.isFinite(t) || !times.length) return null;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < times.length; i++) {
    const d = Math.abs(times[i] - t);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

function medianDt(times) {
  const d = [];
  for (let i = 1; i < times.length; i++) {
    const v = times[i] - times[i - 1];
    if (v > 0) d.push(v);
  }
  if (!d.length) return 1 / 30;
  d.sort(function (a, b) { return a - b; });
  return d[d.length >> 1];
}

function normalizeSegments(rawSegs, times, n, warnings) {
  const out = [];
  if (!Array.isArray(rawSegs)) {
    if (rawSegs != null) warnings.push('phases 不是数组，已忽略');
    return out;
  }
  rawSegs.forEach(function (raw, idx) {
    if (!raw || typeof raw !== 'object') {
      warnings.push('阶段 #' + idx + ' 不是对象，已忽略');
      return;
    }
    const phase = normPhase(raw.phase != null ? raw.phase : (raw.key != null ? raw.key : raw.name));
    if (!phase) {
      warnings.push('阶段 #' + idx + ' 的 phase 无法识别，已忽略');
      return;
    }
    let sf = null;
    let ef = null;
    if (Number.isFinite(raw.startFrame)) sf = raw.startFrame;
    else if (Number.isFinite(raw.from)) sf = raw.from;
    else if (Number.isFinite(raw.startT)) sf = frameOfTime(times, raw.startT);
    else if (Number.isFinite(raw.s)) sf = frameOfTime(times, raw.s);

    if (Number.isFinite(raw.endFrame)) ef = raw.endFrame;
    else if (Number.isFinite(raw.to)) ef = raw.to;
    else if (Number.isFinite(raw.endT)) ef = frameOfTime(times, raw.endT);
    else if (Number.isFinite(raw.e)) ef = frameOfTime(times, raw.e);

    if (!Number.isFinite(sf) || !Number.isFinite(ef)) {
      warnings.push('阶段 #' + idx + '（' + phase + '）缺少起止位置，已忽略');
      return;
    }
    const a = clamp(Math.round(sf), 0, n - 1);
    const b = clamp(Math.round(ef), 0, n - 1);
    if (b <= a) {
      warnings.push('阶段 #' + idx + '（' + phase + '）起止非法，已忽略');
      return;
    }
    if (raw.phase === '蹬夹与滑行' || raw.phase === '蹬夹') {
      warnings.push('阶段 «蹬夹与滑行» 已整体视为 kick：若未单独标出滑行段起点，本规则将无可用窗口');
    }
    out.push({
      phase,
      startFrame: a,
      endFrame: b,
      startT: times[a],
      endT: times[b],
      source: raw.source || raw.evidence || ''
    });
  });
  out.sort(function (x, y) { return x.startFrame - y.startFrame; });
  return out;
}

function normalizeContextWindows(raw, times, n, warnings) {
  const out = [];
  if (raw == null) return out;
  const list = Array.isArray(raw) ? raw : [raw];
  list.forEach(function (w, idx) {
    if (!w || typeof w !== 'object') return;
    const ctx = CONTEXT_ALLOWED.indexOf(w.context) >= 0 ? w.context : null;
    if (!ctx) {
      warnings.push('contextWindows #' + idx + ' 的 context 非法，已忽略');
      return;
    }
    let sf = null;
    let ef = null;
    if (Number.isFinite(w.startFrame)) sf = w.startFrame;
    else if (Number.isFinite(w.startT)) sf = frameOfTime(times, w.startT);
    if (Number.isFinite(w.endFrame)) ef = w.endFrame;
    else if (Number.isFinite(w.endT)) ef = frameOfTime(times, w.endT);
    if (!Number.isFinite(sf) || !Number.isFinite(ef)) {
      warnings.push('contextWindows #' + idx + ' 缺少起止位置，已忽略');
      return;
    }
    const a = clamp(Math.round(sf), 0, n - 1);
    const b = clamp(Math.round(ef), 0, n - 1);
    if (b <= a) {
      warnings.push('contextWindows #' + idx + ' 起止非法，已忽略');
      return;
    }
    out.push({ context: ctx, startFrame: a, endFrame: b });
  });
  return out;
}

function contextForWindow(win, contextWindows, globalContext) {
  let best = null;
  let bestOverlap = 0;
  for (const cw of contextWindows) {
    const a = Math.max(win.startFrame, cw.startFrame);
    const b = Math.min(win.endFrame, cw.endFrame);
    const ov = b - a;
    if (ov > bestOverlap) { bestOverlap = ov; best = cw.context; }
  }
  return best || globalContext;
}

function buildWindows(segments, times, totalFrames, th, warnings) {
  const fps = 1 / Math.max(medianDt(times), 1e-9);
  const margin = Math.max(1, Math.round(th.windowMarginSec * fps));
  const minFrames = Math.max(2, Math.round(th.minWindowSec * fps));
  const windows = [];
  const glides = segments.filter(function (s) { return s.phase === 'glide'; });
  const kicks = segments.filter(function (s) { return s.phase === 'kick'; });
  const underwaters = segments.filter(function (s) { return s.phase === 'underwater'; });

  function pushWindow(startFrame, endFrame, source, relation, extra) {
    const a = clamp(startFrame, 0, totalFrames - 1);
    const b = clamp(endFrame, 0, totalFrames - 1);
    if (b <= a) {
      warnings.push('蹬夹段之后没有可用的滑行窗口（需把「蹬夹与滑行」拆成 kick/glide 或提供 kickReleaseT）');
      return;
    }
    if (b - a < minFrames) {
      warnings.push('窗口过短（' + (b - a + 1) + ' 帧），已跳过：来源 ' + source);
      return;
    }
    const kickBefore = kicks.some(function (k) { return k.endFrame <= a + margin; });
    windows.push({
      startFrame: a,
      endFrame: b,
      startT: times[a],
      endT: times[b],
      source,
      relation: relation || (kickBefore ? 'after-kick' : 'before-first-kick'),
      hadKickBefore: kickBefore,
      hasKickAfter: !!(extra && extra.hasKickAfter)
    });
  }

  // 规则卡 2.2：start / turn 的判定单元是「事件窗口」= 入水/离壁 → 第一次蹬夹结束。
  // 阶段序列里给了 underwater 段就用它；没有则退回蹬夹前的 glide 段（近似，需在告警里说明）。
  underwaters.forEach(function (u) {
    const kick = kicks.filter(function (k) { return k.startFrame >= u.startFrame; })[0];
    const endFrame = kick ? kick.endFrame : u.endFrame;
    if (!kick) {
      warnings.push('underwater 段之后未见 kick 段：按规则卡 2.2 应记 na（window_truncated）');
    }
    pushWindow(u.startFrame, endFrame, 'phase-underwater', 'event-window', { hasKickAfter: !!kick });
  });

  if (glides.length) {
    glides.forEach(function (g) { pushWindow(g.startFrame, g.endFrame, 'phase-glide'); });
  } else if (kicks.length) {
    kicks.forEach(function (k) {
      const next = segments.filter(function (s) { return s.startFrame > k.endFrame - 1e-9; })[0];
      const startFrame = k.endFrame + margin;
      const endFrame = next ? next.startFrame : totalFrames - 1;
      pushWindow(startFrame, endFrame, 'kick-tail');
    });
  } else if (!underwaters.length) {
    warnings.push('阶段序列里既没有 glide / kick，也没有 underwater，无法定位判定窗口');
  }

  // 窗口去重：事件窗（underwater）优先，完全落在事件窗内的 glide 窗被丢弃
  const events = windows.filter(function (w) { return w.relation === 'event-window'; });
  const rest = windows.filter(function (w) {
    if (w.relation === 'event-window') return false;
    return !events.some(function (e) { return w.startFrame >= e.startFrame && w.endFrame <= e.endFrame; });
  });
  const merged = events.concat(rest);
  merged.sort(function (x, y) { return x.startFrame - y.startFrame; });

  const dedup = [];
  for (const w of merged) {
    const last = dedup[dedup.length - 1];
    if (last && w.startFrame <= last.endFrame && last.relation === w.relation) {
      if (w.endFrame > last.endFrame) {
        last.endFrame = w.endFrame;
        last.endT = times[w.endFrame];
      }
      continue;
    }
    dedup.push(w);
  }
  return dedup;
}

/** 在 (a,b) 开区间内找 |偏基线| 最小的有效帧；找不到时回退中点 */
function argMinAbsDev(absDev, a, b) {
  let best = -1;
  let bestV = Infinity;
  for (let i = a + 1; i < b; i++) {
    const v = absDev[i];
    if (Number.isFinite(v) && v < bestV) { bestV = v; best = i; }
  }
  return best >= 0 ? best : Math.round((a + b) / 2);
}

function minOver(arr, a, b) {
  let v = Infinity;
  for (let i = a; i <= b; i++) if (Number.isFinite(arr[i]) && arr[i] < v) v = arr[i];
  return v === Infinity ? null : v;
}

function maxOver(arr, a, b) {
  let v = -Infinity;
  for (let i = a; i <= b; i++) if (Number.isFinite(arr[i]) && arr[i] > v) v = arr[i];
  return v === -Infinity ? null : v;
}

function overlapRatio(a, b) {
  const lo = Math.max(a.startFrame, b.startFrame);
  const hi = Math.min(a.endFrame, b.endFrame);
  const inter = Math.max(0, hi - lo + 1);
  const minLen = Math.min(a.endFrame - a.startFrame + 1, b.endFrame - b.startFrame + 1);
  return minLen > 0 ? inter / minLen : 0;
}

function detectPulses(series, i0, i1, th, viewTh, cap, ctx) {
  const vals = series.anklePerpS;
  const validIdx = [];
  for (let i = i0; i <= i1; i++) if (Number.isFinite(vals[i])) validIdx.push(i);
  if (validIdx.length < 5) {
    return { pulses: [], rejected: [{ code: 'insufficient-valid-frames' }] };
  }

  const P = viewTh.pulse;
  const pulses = [];
  const rejected = [];
  const maxPulses = P.maxPulsesPerWindow;
  // 配置表把最短相位拆成 swim / window 两列；规则卡 4.5 当前都记 0.20 s
  const minPhaseSec = ctx === 'swim'
    ? th.kick004.swim.minPhaseSec
    : th.kick004.window.minPhaseSec;

  // 基线 = 「腿伸直」帧的踝法向位移中位数。直接用全窗口中位数会被连续打腿带偏
  // （两个脉冲就可能占窗口一半以上）；腿伸直帧才是滑行态的参考位。
  const straight = validIdx.filter(function (i) {
    return Number.isFinite(series.kneeAngleS[i]) && series.kneeAngleS[i] >= P.straightKneeMinDeg;
  });
  const sorted = validIdx.map(function (i) { return vals[i]; }).sort(function (x, y) { return x - y; });
  let baseline;
  if (straight.length >= 5) {
    const sv = straight.map(function (i) { return vals[i]; }).sort(function (x, y) { return x - y; });
    baseline = sv[sv.length >> 1];
  } else {
    baseline = sorted[Math.floor(sorted.length * 0.2)];
  }
  const absDev = new Float64Array(series.n).fill(NaN);
  for (const i of validIdx) absDev[i] = Math.abs(vals[i] - baseline);

  // 显著性峰：偏离基线 ≥ 半个振幅阈值的局部极大，一次打腿只有一个
  const peakFloor = Math.max(P.minAnkleTransverseAmp * 0.5, 0.02);
  const peaks = [];
  for (let k = 1; k + 1 < validIdx.length; k++) {
    const i = validIdx[k];
    const v = absDev[i];
    if (!(v >= peakFloor)) continue;
    if (v >= absDev[validIdx[k - 1]] && v > absDev[validIdx[k + 1]]) peaks.push(i);
  }
  if (!peaks.length) {
    return { pulses: [], rejected: [{ code: 'no-oscillation-peak' }] };
  }

  // 按时间做非极大值抑制：相距小于 0.8×最短相位时长的两个峰视为同一次打腿
  const minSep = Math.max(0.08, minPhaseSec * 0.8);
  const keptPeaks = [];
  for (const p of peaks) {
    const last = keptPeaks[keptPeaks.length - 1];
    if (last != null && series.times[p] - series.times[last] < minSep) {
      if (absDev[p] > absDev[last]) keptPeaks[keptPeaks.length - 1] = p;
      continue;
    }
    keptPeaks.push(p);
  }

  for (let j = 0; j < keptPeaks.length; j++) {
    const p = keptPeaks[j];
    const prevPeak = j > 0 ? keptPeaks[j - 1] : null;
    const nextPeak = j + 1 < keptPeaks.length ? keptPeaks[j + 1] : null;

    // 从峰向两侧走，遇到第一个回落到基线的帧即停；比「从窗口边缘向内收缩」更抗
    // 基线附近的抖动（抖动不会把脉冲时长拖长）。
    const lowBound = prevPeak == null ? i0 : argMinAbsDev(absDev, prevPeak, p) + 1;
    const highBound = nextPeak == null ? i1 : argMinAbsDev(absDev, p, nextPeak) - 1;
    if (!(highBound > lowBound)) {
      rejected.push({ code: 'empty-pulse-interval', peakFrame: p });
      continue;
    }
    const floor = Math.max(0.02, absDev[p] * 0.05);
    let a = p;
    let b = p;
    while (a > lowBound && Number.isFinite(absDev[a - 1]) && absDev[a - 1] >= floor) a--;
    while (b < highBound && Number.isFinite(absDev[b + 1]) && absDev[b + 1] >= floor) b++;

    const lo = minOver(vals, a, b);
    const hi = maxOver(vals, a, b);
    const amp = lo != null && hi != null ? hi - lo : null;
    const dur = series.times[b] - series.times[a];
    const base = { startFrame: a, peakFrame: p, endFrame: b };

    if (amp == null) {
      rejected.push({ ...base, code: 'no-amplitude' });
      continue;
    }
    if (amp < P.minAnkleTransverseAmp) {
      rejected.push({ ...base, code: 'amplitude-too-small', dk_down_amp: round(amp, 3) });
      continue;
    }
    if (dur < minPhaseSec || dur > P.maxDurationSec) {
      rejected.push({ ...base, code: 'duration-out-of-range', duration: round(dur, 3) });
      continue;
    }

    const kneeSwing = rangeOver(series.kneeAngleS, a, b);
    if (kneeSwing == null) {
      rejected.push({ ...base, code: 'no-knee-angle' });
      continue;
    }
    // 规则卡 4.2（swim 成立条件）：膝角未回收至 <90°。低于该值更像蛙泳收腿，
    // 该次相位记 uncertain、不计入 dk_count；start/turn 窗口不设此条件。
    const kneeMin = minOver(series.kneeAngleS, a, b);
    if (ctx === 'swim' && kneeMin != null && kneeMin < th.kick004.swim.kneeRecoveryMaxDeg) {
      rejected.push({ ...base, code: 'knee-recovered', knee_min_deg: round(kneeMin, 1) });
      continue;
    }
    if (kneeSwing < P.minKneeAngleSwingDeg) {
      rejected.push({ ...base, code: 'knee-swing-too-small', knee_angle_swing_deg: round(kneeSwing, 1) });
      continue;
    }

    const abduction = medianOver(series.kneeAbductionS, a, b);
    if (abduction == null) {
      rejected.push({ ...base, code: 'no-knee-abduction', note: '该视角左右膝未分离，无法测量外展' });
      continue;
    }
    if (abduction > P.maxKneeAbduction) {
      rejected.push({ ...base, code: 'knee-abduction-too-large', knee_abduction: round(abduction, 3) });
      continue;
    }

    const sync = legSyncOver(series, a, b);
    if (sync == null) {
      rejected.push({ ...base, code: 'no-leg-sync' });
      continue;
    }
    if (sync < P.minLegSync) {
      rejected.push({ ...base, code: 'leg-sync-too-low', leg_sync: round(sync, 3) });
      continue;
    }

    const axialRange = rangeOver(series.ankleAxialS, a, b);
    if (axialRange == null) {
      rejected.push({ ...base, code: 'no-ankle-axial' });
      continue;
    }
    const axialShare = axialRange / (amp + axialRange + 1e-9);
    if (axialShare > P.maxAxialShare) {
      rejected.push({ ...base, code: 'axial-dominant', axial_share: round(axialShare, 3) });
      continue;
    }

    let vCount = 0;
    let sSum = 0;
    let sCount = 0;
    for (let i = a; i <= b; i++) {
      if (series.valid[i]) vCount++;
      if (Number.isFinite(series.scores[i])) { sSum += series.scores[i]; sCount++; }
    }
    const validRatio = vCount / (b - a + 1);
    if (validRatio < th.minValidFrameRatio) {
      rejected.push({ ...base, code: 'low-valid-ratio', validRatio: round(validRatio, 3) });
      continue;
    }
    const meanScore = sCount ? sSum / sCount : 0;

    const ampMargin = clamp((amp - P.minAnkleTransverseAmp) / Math.max(P.minAnkleTransverseAmp, 1e-9), 0, 1);
    const kneeMargin = clamp((kneeSwing - P.minKneeAngleSwingDeg) / Math.max(P.minKneeAngleSwingDeg, 1e-9), 0, 1);
    const syncMargin = clamp((sync - P.minLegSync) / Math.max(1 - P.minLegSync, 1e-9), 0, 1);
    const abdMargin = clamp((P.maxKneeAbduction - abduction) / Math.max(P.maxKneeAbduction, 1e-9), 0, 1);
    const axialMargin = clamp((P.maxAxialShare - axialShare) / Math.max(P.maxAxialShare, 1e-9), 0, 1);
    const margin = (ampMargin + kneeMargin + syncMargin + abdMargin + axialMargin) / 5;
    const qValid = clamp(validRatio / 0.9, 0, 1);
    const qScore = clamp(meanScore, 0, 1);
    const conf = clamp(cap.confidenceFactor * (0.35 * qValid + 0.35 * qScore + 0.30) * (0.45 + 0.55 * margin),
      th.confidence.viewFactorFloor, 0.95);

    pulses.push({
      startFrame: a,
      peakFrame: p,
      endFrame: b,
      startT: series.times[a],
      peakT: series.times[p],
      endT: series.times[b],
      startTimecode: formatTimecode(series.times[a]),
      peakTimecode: formatTimecode(series.times[p]),
      endTimecode: formatTimecode(series.times[b]),
      dk_down_amp: round(amp, 3),
      durationSec: round(dur, 3),
      knee_min_deg: round(kneeMin, 1),
      knee_angle_swing_deg: round(kneeSwing, 1),
      knee_abduction: round(abduction, 3),
      leg_sync: round(sync, 3),
      axial_share: round(axialShare, 3),
      validFrameRatio: round(validRatio, 3),
      meanPointScore: round(meanScore, 3),
      confidence: round(conf, 3)
    });
  }

  // 去重：时间重叠超过阈值的只保留置信度更高者
  pulses.sort(function (x, y) { return y.confidence - x.confidence; });
  const kept = [];
  for (const p of pulses) {
    if (kept.some(function (q) { return overlapRatio(q, p) > viewTh.pulse.overlapIoU; })) continue;
    kept.push(p);
  }
  kept.sort(function (x, y) { return x.startFrame - y.startFrame; });
  if (kept.length > maxPulses) kept.length = maxPulses;
  return { pulses: kept, rejected };
}

function windowView(series, i0, i1) {
  const counts = new Map();
  let best = null;
  let bestN = 0;
  for (let i = i0; i <= i1; i++) {
    const v = series.views[i];
    if (!v) continue;
    const n = (counts.get(v) || 0) + 1;
    counts.set(v, n);
    if (n > bestN) { bestN = n; best = v; }
  }
  return { view: best, distinct: counts.size };
}

function computeVisibility(validRatio, meanScore, th) {
  if (validRatio >= th.visibility.clearMinValidRatio && meanScore >= th.visibility.clearMinScore) return 'clear';
  if (validRatio >= th.visibility.partialMinValidRatio) return 'partial';
  return 'occluded';
}

/** 相位输出：帧字段用规则卡 dk_phases[] 的 start/end/peak 口径 */
function phaseOut(p) {
  return {
    start: p.startFrame,
    end: p.endFrame,
    peak: p.peakFrame,
    start_t: round(p.startT, 3),
    peak_t: round(p.peakT, 3),
    end_t: round(p.endT, 3),
    dk_down_amp: p.dk_down_amp,
    knee_min_deg: p.knee_min_deg,
    knee_angle_swing_deg: p.knee_angle_swing_deg,
    knee_abduction: p.knee_abduction,
    leg_sync: p.leg_sync,
    axial_share: p.axial_share,
    confidence: p.confidence
  };
}

function thresholdSnapshot(th, ctx) {
  const used = ctx === 'swim' ? th.kick004.swim : th.kick004.window;
  const keys = ctx === 'swim'
    ? ['kick004.swim.kneeRecoveryMaxDeg', 'kick004.swim.minPhaseSec', 'kick004.swim.minViolationCount']
    : ['kick004.window.minPhaseSec', 'kick004.window.minViolationCount'];
  const provenance = {};
  keys.forEach(function (k) { provenance[k] = provenanceOf(k); });
  ['pulse.minAnkleTransverseAmp', 'pulse.minKneeAngleSwingDeg', 'pulse.maxKneeAbduction',
    'pulse.minLegSync', 'pulse.maxAxialShare', 'pulse.straightKneeMinDeg', 'pulse.maxDurationSec'
  ].forEach(function (k) { provenance[k] = provenanceOf(k); });
  return {
    version: th._meta.version,
    label: th._meta.label,
    calibrated: th._meta.calibrated,
    configTable: th._meta.configTable,
    values: {
      kick004: {
        kneeRecoveryMaxDeg: ctx === 'swim' ? used.kneeRecoveryMaxDeg : null,
        minPhaseSec: used.minPhaseSec,
        minViolationCount: used.minViolationCount
      },
      pulse: {
        minAnkleTransverseAmp: th.pulse.minAnkleTransverseAmp,
        minKneeAngleSwingDeg: th.pulse.minKneeAngleSwingDeg,
        maxKneeAbduction: th.pulse.maxKneeAbduction,
        minLegSync: th.pulse.minLegSync,
        maxAxialShare: th.pulse.maxAxialShare
      }
    },
    provenance
  };
}

function analyzeWindows(series, input, th, warnings) {
  const totalFrames = series.n;
  const segments = normalizeSegments(input.phases, series.times, totalFrames, warnings);
  const contextWindows = normalizeContextWindows(input.contextWindows, series.times, totalFrames, warnings);
  const globalContext = CONTEXT_ALLOWED.indexOf(input.context) >= 0 ? input.context : 'swim';
  if (input.context != null && CONTEXT_ALLOWED.indexOf(input.context) < 0) {
    warnings.push('context «' + input.context + '» 非法，按 swim 处理');
  }
  const windows = buildWindows(segments, series.times, totalFrames, th, warnings);

  const results = [];
  const events = [];

  windows.forEach(function (win, index) {
    const ctx = contextForWindow(win, contextWindows, globalContext);
    // 规则卡 2.2：start/turn 只覆盖「入水/离壁 → 第一次蹬夹结束」；蹬夹之后的窗口
    // 回到游程内口径（1 次即成立），否则出发片段后半段会漏判。
    const ec = (ctx !== 'swim' && win.hadKickBefore) ? 'swim' : ctx;
    const wv = windowView(series, win.startFrame, win.endFrame);
    const graded = viewGrade(th, wv.view, ec);
    const cap = graded.cap;
    const grade = graded.grade; // judge / partial / aux / na
    const viewTh = thresholdsForView(th, cap.key);
    const diag = [];
    if (wv.distinct > 1) {
      warnings.push('窗口 #' + index + ' 内出现多个视角键，按出现最多的 «' + wv.view + '» 处理');
    }

    let vCount = 0;
    let sSum = 0;
    let sCount = 0;
    for (let i = win.startFrame; i <= win.endFrame; i++) {
      if (series.valid[i]) vCount++;
      if (Number.isFinite(series.scores[i])) { sSum += series.scores[i]; sCount++; }
    }
    const validRatio = vCount / (win.endFrame - win.startFrame + 1);
    const meanScore = sCount ? sSum / sCount : 0;
    const visibility = computeVisibility(validRatio, meanScore, th);

    let naReason = null;
    if (win.source === 'phase-underwater' && !win.hasKickAfter) {
      naReason = 'window_truncated';
      diag.push({ code: 'window-truncated', detail: 'underwater 窗口内未见第一次蛙泳蹬夹结束帧' });
    }
    if (validRatio < th.minValidFrameRatio) {
      naReason = naReason || 'low_conf';
      diag.push({ code: 'low-valid-ratio', detail: '有效帧占比 ' + round(validRatio, 3) + ' 低于下限 ' + th.minValidFrameRatio });
    }
    if (visibility === 'occluded') {
      naReason = naReason || 'low_conf';
      diag.push({ code: 'visibility-occluded', detail: 'visibility=occluded（规则卡 7.4 V17：不得有 errors[]）' });
    }
    if (grade === 'na') {
      naReason = naReason || 'low_conf';
      diag.push({ code: 'view-not-judgeable', detail: cap.note });
    }

    let pulses = [];
    let rejected = [];
    if (!naReason && grade !== 'na') {
      const r = detectPulses(series, win.startFrame, win.endFrame, th, viewTh, cap, ec);
      pulses = r.pulses;
      rejected = r.rejected;
    }

    // 规则定义表：swim 阈值 1 次；start/turn 结构值 2 次。
    const minViolationCount = ec === 'swim'
      ? th.kick004.swim.minViolationCount
      : th.kick004.window.minViolationCount;
    const allowed = Math.max(0, minViolationCount - 1);
    const dkCount = pulses.length;
    const triggered = grade === 'judge' && !naReason && dkCount >= minViolationCount;

    const winOut = {
      index,
      window_start: win.startFrame,
      window_end: win.endFrame,
      startT: round(win.startT, 3),
      endT: round(win.endT, 3),
      timecode: formatTimecode(win.startT) + ' - ' + formatTimecode(win.endT),
      source: win.source,
      relation: win.relation,
      context: ec,
      session_context: ctx,
      judgement_unit: ec === 'swim' ? 'cycle' : 'event',
      view: cap.key,
      viewKnown: cap.known,
      view_grade: grade,
      judgeable: grade === 'judge',
      allowed_dk: allowed,
      min_violation_count: minViolationCount,
      dk_count: dkCount,
      visibility,
      na_reason: naReason,
      validFrameRatio: round(validRatio, 3),
      meanPointScore: round(meanScore, 3),
      dk_phases: pulses.map(phaseOut),
      rejectedCount: rejected.length,
      rejectedSamples: rejected.slice(0, 3),
      emitted: triggered,
      diagnostics: diag
    };
    results.push(winOut);

    if (!triggered) return;

    const counted = pulses;
    const first = counted[0];
    const last = counted[counted.length - 1];
    const conf = Math.max.apply(null, counted.map(function (p) { return p.confidence; }));
    const maxAmp = Math.max.apply(null, counted.map(function (p) { return p.dk_down_amp; }));

    const dkPhases = counted.map(phaseOut);

    const evidence = counted.slice(0, th.maxEvidenceFrames).map(function (p) {
      return {
        frame: p.peakFrame,
        t: round(p.peakT, 3),
        timecode: p.peakTimecode,
        role: 'dk-peak',
        confidence: p.confidence
      };
    });

    const noteParts = [
      '疑似：' + (CONTEXT_LABEL[ec] || ec) + '窗口（第 ' + win.startFrame + '-' + win.endFrame + ' 帧）检出 ' +
      dkCount + ' 次完整下行相位，成立门槛 ' + minViolationCount + ' 次',
      'dk_down_amp ' + round(maxAmp, 3) + ' 躯干长',
      '膝角摆幅 ' + Math.max.apply(null, counted.map(function (p) { return p.knee_angle_swing_deg; })) + '°',
      '膝外展 ' + Math.min.apply(null, counted.map(function (p) { return p.knee_abduction; })) + ' 躯干长',
      '双腿同步性 ' + Math.max.apply(null, counted.map(function (p) { return p.leg_sync; }))
    ];
    if (ec === 'swim') {
      noteParts.push('swim 成立条件：膝角未回收至 <' + th.kick004.swim.kneeRecoveryMaxDeg + '°');
    }

    events.push({
      error_id: RULE_ID,
      rule_name: RULE_NAME_BY_CONTEXT[ec],
      rule_version: RULE_VERSION,
      rule_family: '蹬腿',
      context: ec,
      session_context: ctx,
      judgement_unit: ec === 'swim' ? 'cycle' : 'event',
      event_type: ec === 'swim' ? null : ec,
      event_id: null,
      window_start: win.startFrame,
      window_end: win.endFrame,
      frame_start: first.startFrame,
      frame_end: last.endFrame,
      peak_frame: first.peakFrame,
      startT: round(first.startT, 3),
      endT: round(last.endT, 3),
      peakT: round(first.peakT, 3),
      timecode: formatTimecode(first.startT) + ' - ' + formatTimecode(last.endT),
      dk_count: dkCount,
      dk_phases: dkPhases,
      dk_down_amp: round(maxAmp, 3),
      allowed_dk: allowed,
      min_violation_count: minViolationCount,
      metrics: ['dk_phase_count', 'dk_down_amp'],
      measured: { dk_phase_count: dkCount, dk_down_amp: round(maxAmp, 3) },
      metrics_unavailable: [{ name: 'hip_knee_phase', reason: 'D-03 登记中；2D 髋膝相位差本原型未实现' }],
      confidence: round(conf, 3),
      confidenceNote: '启发式打分，未经真实数据校准，不是概率；仅用于排序与人工复核优先级',
      lowConfidence: conf < th.confidence.min,
      severity: 'info',
      rule_status: 'draft',
      can_conclude: false,
      external: false,
      visibility,
      na_reason: null,
      feet_break_surface: null,
      dk_after_feet_out: null,
      unavailable_fields: ['feet_break_surface', 'dk_after_feet_out'],
      evidence_frames: evidence.map(function (e) { return e.frame; }),
      evidence,
      note: noteParts.join('；'),
      view: cap.key,
      window: {
        index,
        start: win.startFrame,
        end: win.endFrame,
        relation: win.relation
      },
      thresholds: thresholdSnapshot(th, ec),
      unverified: th._meta.calibrated !== true
    });
  });

  return { events, windows: results };
}

/**
 * 只取事件数组；无事件返回 []。
 * @param {object} input
 * @param {Array} input.frames 逐帧关键点
 * @param {Array} input.phases 阶段序列
 * @param {'swim'|'start'|'turn'} [input.context='swim']
 * @param {Array} [input.contextWindows] 局部 context 覆盖
 * @param {object} [input.thresholds] 阈值覆盖
 * @returns {Array} 事件数组
 */
export function detectBRKICK004(input) {
  return analyzeBRKICK004(input).events;
}

/**
 * 完整分析结果：事件 + 每个滑行窗口的诊断，便于接调试台与标注抽检。
 */
export function analyzeBRKICK004(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('analyzeBRKICK004 需要输入对象');
  }
  if (!Array.isArray(input.frames)) {
    throw new TypeError('input.frames 必须是数组');
  }

  const resolved = resolveThresholds(input.thresholds);
  const th = resolved.thresholds;
  const warnings = resolved.warnings.slice();

  // 规则卡 4.4 第 7 条：混合泳不判，记 na(im_scope)
  if (input.stroke && input.stroke !== 'breast' && input.stroke !== 'breaststroke') {
    return {
      events: [],
      windows: [],
      warnings: warnings.concat(['stroke=' + input.stroke + '：规则卡 4.4 规定混合泳/非蛙泳不判，na_reason=im_scope']),
      meta: Object.assign(buildMeta(th, input.frames.length, null), { na_reason: 'im_scope' })
    };
  }

  if (!input.frames.length) {
    return {
      events: [],
      windows: [],
      warnings: warnings.concat(['frames 为空，未做任何判定']),
      meta: buildMeta(th, 0, null)
    };
  }

  const series = buildFeatureSeries(input.frames, th);
  if (!series.stats.validCount) {
    warnings.push('全部帧都缺少可用躯干/踝关键点，未做任何判定');
    return {
      events: [],
      windows: [],
      warnings,
      meta: buildMeta(th, series.n, series)
    };
  }

  if (!Array.isArray(input.phases) || !input.phases.length) {
    warnings.push('缺少阶段序列（phases），无法做相位门控，未做判定');
    return {
      events: [],
      windows: [],
      warnings,
      meta: buildMeta(th, series.n, series)
    };
  }

  const out = analyzeWindows(series, input, th, warnings);
  const views = Array.from(new Set(series.views.filter(Boolean)));
  return {
    events: out.events,
    windows: out.windows,
    warnings,
    meta: buildMeta(th, series.n, series, views)
  };
}

function buildMeta(th, frameCount, series, views) {
  const s = series ? series.stats : null;
  return {
    rule_id: RULE_ID,
    rule_name: RULE_NAME,
    rule_family: '蹬腿',
    rule_version: RULE_VERSION,
    rule_status: 'draft',
    can_conclude: false,
    external: false,
    judgement_unit: 'cycle | event',
    context_domain: CONTEXT_ALLOWED,
    event_type_domain: EVENT_TYPES,
    threshold_version: THRESHOLD_VERSION,
    threshold_status: th._meta.status,
    threshold_label: th._meta.label,
    calibrated: th._meta.calibrated === true,
    config_table: th._meta.configTable,
    frameCount,
    validFrameCount: s ? s.validCount : 0,
    validFrameRatio: s ? round(s.validRatio, 3) : 0,
    meanPointScore: s ? round(s.meanScore, 3) : 0,
    views: views || [],
    view_keys: VIEW_KEYS,
    view_grades: th.views,
    unverified: th._meta.calibrated !== true
  };
}
