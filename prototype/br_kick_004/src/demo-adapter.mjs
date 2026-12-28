/**
 * DEMO（sports_demo/app.js）结果 → BR-KICK-004 输入的适配层。
 *
 * 本文件只做数据形状转换，不做判定；DEMO 现有结果结构可在 app.js 的
 * `result = { times, boxes, phases:{segments}, ... }` 处对照。
 *
 * 两个必须由上游补的口径（本原型不猜）：
 *   1) 视角键 view：DEMO 的自动判视角结果在 item.autoView（不是 result 的固定字段），
 *      调用方需显式传入 8 视角键之一；传 null 时按「未登记视角」降置信度处理。
 *   2) 蹬夹结束时刻 kickReleaseT：DEMO 的第 4 段是「蹬夹与滑行」，把蹬腿与滑行合在
 *      一起，无法直接当滑行窗口。要么在阶段标注里补 蹬夹结束/滑行起点，要么把该段
 *      拆成 kick + glide 两段；未提供时适配层只映射 kick，本规则会因为没有滑行窗口
 *      而不出结论（并给出告警），不会拿整段蹬夹与滑行当滑行段。
 */

import { detectBRKICK004, analyzeBRKICK004 } from './br-kick-004.mjs';

function pickLargestBox(list) {
  let best = null;
  let bestArea = -1;
  if (!Array.isArray(list)) return null;
  for (const b of list) {
    if (!b || !b.k) continue;
    const area = (b.w || 0) * (b.h || 0);
    if (area > bestArea) { bestArea = area; best = b; }
  }
  return best;
}

/**
 * @param {object} result DEMO 的 item.result
 * @param {object} [options]
 * @param {string} [options.view] 8 视角键之一
 * @param {'swim'|'start'|'turn'} [options.context='swim']
 * @param {Array} [options.contextWindows] 局部 context 覆盖
 * @param {number|Array} [options.kickReleaseT] 蹬夹结束时刻（秒）；数组时按段顺序对应
 * @param {object} [options.thresholds]
 * @returns {{frames:Array, phases:Array, context:string, contextWindows:Array, thresholds:object}}
 */
export function fromDemoResult(result, options = {}) {
  if (!result || !Array.isArray(result.times) || !Array.isArray(result.boxes)) {
    throw new TypeError('fromDemoResult 需要 DEMO 的 result.times 与 result.boxes');
  }
  const view = options.view || null;
  // DEMO 的 k 是 0~1 归一化坐标（x、y 各自除以宽高），直接算角度会被长宽比拉伸；
  // 与 app.js computeMetrics 一致，把 x 乘回 srcW/srcH 后再送入。
  const AS = result.srcW && result.srcH ? result.srcW / result.srcH : 1;
  const needScale = Number.isFinite(AS) && AS > 0 && Math.abs(AS - 1) > 1e-9;

  function toPoints(k) {
    if (!k) return null;
    if (!needScale) return k;
    const n = Math.min(k.length, 17 * 3);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 3) {
      out[i] = k[i] * AS;
      out[i + 1] = k[i + 1];
      out[i + 2] = k[i + 2];
    }
    return out;
  }

  const frames = result.times.map(function (t, i) {
    const box = pickLargestBox(result.boxes[i]);
    return { t, view, points: box ? toPoints(box.k) : null };
  });

  const segs = result.phases && Array.isArray(result.phases.segments) ? result.phases.segments : [];
  const releases = Array.isArray(options.kickReleaseT)
    ? options.kickReleaseT
    : [options.kickReleaseT];
  const phases = [];
  let kickSeen = 0;

  segs.forEach(function (s) {
    const isKick = s.phase === 4 || s.phase === '4' || s.phase === 'kick';
    if (isKick) {
      const release = releases[kickSeen];
      kickSeen += 1;
      if (Number.isFinite(release) && release > s.startT && release < s.endT) {
        phases.push({ phase: 'kick', startT: s.startT, endT: release });
        phases.push({ phase: 'glide', startT: release, endT: s.endT });
        return;
      }
    }
    phases.push({ phase: s.phase, startT: s.startT, endT: s.endT });
  });

  return {
    frames,
    phases,
    context: options.context || 'swim',
    contextWindows: options.contextWindows,
    thresholds: options.thresholds
  };
}

/** 一步到位：直接拿 DEMO 结果跑事件 */
export function detectFromDemoResult(result, options) {
  return detectBRKICK004(fromDemoResult(result, options));
}

/** 一步到位：拿 DEMO 结果跑完整分析 */
export function analyzeFromDemoResult(result, options) {
  return analyzeBRKICK004(fromDemoResult(result, options));
}

/**
 * 事件 → DEMO 现有 hits 形状，便于直接塞进 judgeVideo 的 out.hits。
 * 只做字段搬运，metrics 里的数值仍是启发式特征，不是判罚测量值。
 */
export function toDemoHits(events) {
  return events.map(function (ev) {
    const peak = ev.pulses && ev.pulses.length ? ev.pulses[0] : null;
    return {
      errorId: ev.ruleId,
      name: ev.ruleName,
      startT: ev.startT,
      endT: ev.endT,
      peakT: peak ? peak.peakT : ev.startT,
      peakIdx: ev.evidenceFrames[0],
      joints: [11, 12, 13, 14, 15, 16],
      metrics: [
        { key: 'ankleTransverseAmp', value: ev.features.ankleTransverseAmp, unit: 'torso' },
        { key: 'kneeAngleSwingDeg', value: ev.features.kneeAngleSwingDeg, unit: 'deg' },
        { key: 'kneeAbduction', value: ev.features.kneeAbduction, unit: 'torso' },
        { key: 'legSync', value: ev.features.legSync, unit: 'ratio' },
        { key: 'dk_count', value: ev.dk_count, unit: 'count' }
      ],
      text: ev.reason,
      context: ev.context,
      dk_count: ev.dk_count,
      confidence: ev.confidence,
      lowConfidence: ev.lowConfidence,
      unverified: ev.unverified
    };
  });
}
