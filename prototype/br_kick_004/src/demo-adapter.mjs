/**
 * DEMO（sports_demo/app.js）结果 → BR-KICK-004 输入的适配层。
 *
 * 本文件只做数据形状转换，不做判定；DEMO 现有结果结构可在 app.js 的
 * `result = { times, boxes, phases:{segments}, ... }` 处对照。
 *
 * 必须由上游补的口径（本原型不猜）：
 *   1) 视角键 view：传 `item.autoView.key`。规则卡 3.3 / CSV 矩阵里只有
 *      `under-oblique` 是 ●，会出事件；`above-oblique` 游程内仅 ○ 辅助（只出计数）；
 *      `above-back` / `under-back` 是 ◐，也只出辅助计数；其余 ✕ 直接 na。
 *   2) 蹬夹结束时刻 kickReleaseT / underwater 段：DEMO 第 4 段是「蹬夹与滑行」，
 *      必须拆成 kick + glide，或补 kickReleaseT / underwater 段，否则没有正确窗口
 *      （会告警并不出结论，不会拿整段蹬夹当滑行段）。
 *   3) context：出发/转身区间必须显式给；蹬夹结束后的窗口会自动降级为游程内口径。
 *
 * 规则状态：BR-KICK-004 在规则定义表里是 draft（提示级、仅疑似提示、能否对外=否），
 * 现网白名单 RULE_VIEWS 里没有本规则。接入时只把事件当疑似提示，不得直接判罚。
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
 * 字段名按规则卡 7.2 errors[] 口径（error_id / frame_start / frame_end / peak_frame / note），
 * 同时保留 DEMO 现用的 errorId / startT / endT 别名，避免改前端。
 */
export function toDemoHits(events) {
  return events.map(function (ev) {
    const phases = ev.dk_phases || [];
    const first = phases[0] || null;
    return {
      errorId: ev.error_id,
      error_id: ev.error_id,
      name: ev.rule_name,
      startT: ev.startT,
      endT: ev.endT,
      peakT: first ? first.peak_t : ev.startT,
      peakIdx: ev.peak_frame,
      frame_start: ev.frame_start,
      frame_end: ev.frame_end,
      peak_frame: ev.peak_frame,
      joints: [11, 12, 13, 14, 15, 16],
      metrics: [
        { key: 'dk_phase_count', value: ev.measured.dk_phase_count, unit: 'count' },
        { key: 'dk_down_amp', value: ev.measured.dk_down_amp, unit: 'torso' },
        { key: 'knee_angle_swing_deg', value: first ? first.knee_angle_swing_deg : null, unit: 'deg' },
        { key: 'knee_abduction', value: first ? first.knee_abduction : null, unit: 'torso' },
        { key: 'leg_sync', value: first ? first.leg_sync : null, unit: 'ratio' }
      ],
      text: ev.note,
      context: ev.context,
      event_type: ev.event_type,
      dk_count: ev.dk_count,
      visibility: ev.visibility,
      na_reason: ev.na_reason,
      severity: ev.severity,
      confidence: ev.confidence,
      lowConfidence: ev.lowConfidence,
      unverified: ev.unverified
    };
  });
}
