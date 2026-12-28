/**
 * BR-KICK-004 2D 检测原型：合成序列测试（V0.2，对齐规则卡 V0.1 / 规则定义表 V0.1 / 配置表 V0.376-草案）
 *
 * 运行：node test/run-tests.mjs    （或 npm test）
 * 无第三方依赖，node >= 18。
 *
 * 注意：全部用例为合成骨架，未使用任何真实比赛/训练视频，结果只证明实现自洽，
 * 不代表真实召回率、误报率或泛化能力。
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { detectBRKICK004, analyzeBRKICK004 } from '../src/br-kick-004.mjs';
import { analyzeFromDemoResult } from '../src/demo-adapter.mjs';
import { buildCases } from './synthetic.mjs';

const lines = [];
function out(s) { lines.push(s); console.log(s); }

function assertEventSchema(ev) {
  const required = [
    'error_id', 'rule_name', 'context', 'judgement_unit', 'event_type',
    'window_start', 'window_end', 'frame_start', 'frame_end', 'peak_frame',
    'startT', 'endT', 'timecode', 'dk_count', 'dk_phases', 'dk_down_amp',
    'allowed_dk', 'min_violation_count', 'metrics', 'measured',
    'severity', 'rule_status', 'can_conclude', 'confidence',
    'visibility', 'na_reason', 'note', 'evidence_frames'
  ];
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(ev, key), '事件缺少字段 ' + key);
  }
  assert.equal(ev.error_id, 'BR-KICK-004');
  assert.ok(['swim', 'start', 'turn'].includes(ev.context), 'context 非法');
  assert.ok(ev.window_end > ev.window_start, 'window_end 必须大于 window_start');
  assert.ok(ev.frame_start >= ev.window_start && ev.frame_end <= ev.window_end, '相位帧越出窗口');
  assert.ok(Number.isFinite(ev.frame_start) && Number.isFinite(ev.frame_end), '起止帧必须是数字');
  assert.ok(ev.frame_end >= ev.frame_start, '结束帧早于起始帧');
  assert.ok(/^\d{2}:\d{2}:\d{2}\.\d{3} - \d{2}:\d{2}:\d{2}\.\d{3}$/.test(ev.timecode), '时间码格式不符');
  assert.ok(Number.isFinite(ev.confidence) && ev.confidence >= 0 && ev.confidence <= 1, '置信度越界');
  assert.ok(Array.isArray(ev.evidence_frames) && ev.evidence_frames.length > 0, '缺证据帧');
  assert.equal(ev.dk_phases.length, ev.dk_count, 'dk_phases 数量应等于 dk_count');
  assert.equal(ev.measured.dk_phase_count, ev.dk_count, 'measured.dk_phase_count 与 dk_count 不一致');
  assert.ok(ev.note.startsWith('疑似：'), 'note 必须以「疑似：」开头');
  assert.equal(ev.severity, 'info');
  assert.equal(ev.rule_status, 'draft');
  assert.equal(ev.can_conclude, false);
  assert.equal(ev.unverified, true, '原型输出必须标注未验证');
  assert.ok(['clear', 'partial', 'occluded'].includes(ev.visibility), 'visibility 枚举不符');
  assert.equal(ev.na_reason, null);
}

function fmtWindows(windows) {
  if (!windows.length) return '无窗口';
  return windows.map(function (w) {
    return '[' + w.window_start + '-' + w.window_end + '] ' + w.context + '/' + w.relation +
      '/视角' + w.view + '(' + w.view_grade + ')' +
      ' 允许' + w.allowed_dk + ' 检出' + w.dk_count +
      (w.na_reason ? ' na:' + w.na_reason : '') +
      (w.diagnostics.length ? ' 诊断:' + w.diagnostics.map(function (d) { return d.code; }).join(',') : '');
  }).join('；');
}

let pass = 0;
let fail = 0;
const results = {};

out('BR-KICK-004 2D 检测原型 · 合成序列测试（V0.2 规则对齐）');
out('规则依据：规则卡 V0.1（ADJ-BR-RC-001）/ 规则定义表 V0.1 / 阶段配置表 V0.376-草案');
out('阈值状态：配置表 4 个 KICK-004 列均未标定；默认值为规则卡结构值或原型自拟');
out('数据来源：合成骨架（无真实比赛数据），视角固定为 V5 水下斜侧（唯一 ●）');
out('');

const cases = buildCases();
cases.forEach(function (c, idx) {
  const t0 = performance.now();
  let analysis;
  let err = null;
  try {
    analysis = analyzeBRKICK004(c.input);
  } catch (e) {
    err = e;
  }
  const ms = performance.now() - t0;
  const events = analysis ? analysis.events : [];

  out('[' + (idx + 1) + '/' + cases.length + '] ' + c.id + ' · ' + c.title);

  try {
    assert.equal(err, null, '检测过程抛错：' + (err && err.message));

    if (c.expect.events === 0) {
      assert.equal(events.length, 0, '期望 0 个事件，实际 ' + events.length + ' 个');
    } else {
      assert.equal(events.length, c.expect.events, '期望 ' + c.expect.events + ' 个事件，实际 ' + events.length + ' 个');
      const ev = events[0];
      assertEventSchema(ev);
      assert.equal(ev.dk_count, c.expect.dkCount, 'dk_count 不符');
      assert.equal(ev.context, c.input.context, 'context 不符');
      assert.equal(ev.event_type, c.input.context === 'swim' ? null : c.input.context, 'event_type 不符');
      assert.equal(ev.judgement_unit, c.input.context === 'swim' ? 'cycle' : 'event', '判定单元不符');
      assert.ok(ev.confidence > 0, '置信度应大于 0');
    }

    if (c.id === 'legal-once') {
      const w0 = analysis.windows[0];
      assert.ok(w0, '缺少窗口');
      assert.equal(w0.relation, 'event-window', 'underwater 段应生成事件窗');
      assert.equal(w0.view_grade, 'judge', 'V5 应为 ●');
      assert.equal(w0.allowed_dk, 1, '出发窗口应允许 1 次');
      assert.equal(w0.min_violation_count, 2, '出发窗口成立门槛应为 2 次');
      assert.equal(w0.dk_count, 1, '应检出 1 次蝶泳腿');
      assert.equal(w0.emitted, false, '允许的 1 次不得判违规');
    }

    if (c.id === 'normal-kick') {
      assert.equal(analysis.windows[0].dk_count, 0, '正常蛙泳腿不应计为蝶泳腿');
    }

    if (c.id === 'start-two-dk') {
      assert.equal(events[0].allowed_dk, 1, '出发窗口允许次数应为 1');
      assert.equal(events[0].min_violation_count, 2, '出发窗口成立门槛应为 2 次');
      assert.equal(events[0].context, 'start');
    }

    if (c.id === 'knee-folded') {
      const codes = analysis.windows[0].rejectedSamples.map(function (r) { return r.code; });
      assert.ok(codes.includes('knee-recovered'), '深屈膝相位应以 knee-recovered 拒绝，实际 ' + codes.join(','));
    }

    if (c.id === 'jitter-missing') {
      const control = analyzeBRKICK004(c.control);
      assert.equal(control.events.length, 0, '抖动/缺帧下正常蛙泳腿被误报');
      const clean = analyzeBRKICK004(cases.find(function (x) { return x.id === 'illegal-twice'; }).input);
      assert.ok(clean.events.length === 1 && clean.events[0].confidence > 0, '干净序列应检出');
      assert.ok(
        events[0].confidence <= clean.events[0].confidence + 1e-9,
        '抖动/缺帧序列置信度应不高于干净序列'
      );
      results.jitterDrop = clean.events[0].confidence - events[0].confidence;
    }

    const again = detectBRKICK004(c.input);
    assert.equal(JSON.stringify(again), JSON.stringify(events), '两次运行结果不一致');

    results[c.id] = { analysis, events, ms };
    pass++;
    out('    结果: PASS  事件 ' + events.length + ' 个' +
      (events.length ? '  dk_count=' + events[0].dk_count + '  confidence=' + events[0].confidence +
        '  visibility=' + events[0].visibility : '') +
      '  耗时 ' + ms.toFixed(1) + ' ms');
    out('    窗口: ' + fmtWindows(analysis.windows));
    if (analysis.warnings.length) out('    警告: ' + analysis.warnings.join(' / '));
  } catch (e) {
    fail++;
    out('    结果: FAIL  ' + (e && e.message ? e.message : e));
    if (analysis) out('    窗口: ' + fmtWindows(analysis.windows));
  }
  out('');
});

// 空输入与缺阶段序列
out('[extra] 空输入与缺阶段序列');
try {
  assert.deepEqual(detectBRKICK004({ frames: [], phases: [] }), []);
  const noPhases = analyzeBRKICK004({ frames: cases[0].input.frames, context: 'swim' });
  assert.equal(noPhases.events.length, 0);
  assert.ok(noPhases.warnings.some(function (w) { return w.indexOf('阶段序列') >= 0; }));
  const im = analyzeBRKICK004({ frames: cases[0].input.frames, phases: cases[0].input.phases, stroke: 'im' });
  assert.equal(im.events.length, 0);
  assert.equal(im.meta.na_reason, 'im_scope');
  out('    结果: PASS  空帧返回 []；缺阶段返回 [] 并告警；混合泳 na_reason=im_scope');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// 8 视角可判矩阵：只有 V5 ● 出事件；V1 ○ 只作辅助；V8 ✕ 直接 na
out('[extra] 视角等级（规则卡 3.3 / CSV 矩阵）');
try {
  const illegal = cases.find(function (x) { return x.id === 'illegal-twice'; });
  const aux = analyzeBRKICK004(Object.assign({}, illegal.input, {
    frames: illegal.input.frames.map(function (f) { return Object.assign({}, f, { view: 'above-oblique' }); })
  }));
  assert.equal(aux.events.length, 0, 'V1 ○ 不得出事件');
  assert.equal(aux.windows[0].view_grade, 'aux');
  assert.ok(aux.windows[0].dk_count > 0, 'V1 仍应产出辅助计数');

  const na = analyzeBRKICK004(Object.assign({}, illegal.input, {
    frames: illegal.input.frames.map(function (f) { return Object.assign({}, f, { view: 'under-bottom' }); })
  }));
  assert.equal(na.events.length, 0, 'V8 ✕ 不得出事件');
  assert.equal(na.windows[0].view_grade, 'na');
  assert.equal(na.windows[0].na_reason, 'low_conf');

  out('    结果: PASS  V1=aux 只出辅助计数；V8=na 且 na_reason=low_conf');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// DEMO 适配层往返
out('[extra] DEMO 结果适配（第 4 段拆 kick/glide）');
try {
  const order = ['nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear', 'left_shoulder', 'right_shoulder',
    'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
    'left_knee', 'right_knee', 'left_ankle', 'right_ankle'];
  const illegal = cases.find(function (x) { return x.id === 'illegal-twice'; });
  const demo = {
    times: illegal.input.frames.map(function (f) { return f.t; }),
    boxes: illegal.input.frames.map(function (f) {
      const k = new Float32Array(133 * 3);
      order.forEach(function (name, i) {
        const p = f.points[name];
        if (!p) return;
        k[i * 3] = p.x;
        k[i * 3 + 1] = p.y;
        k[i * 3 + 2] = p.score;
      });
      return [{ k, w: 0.2, h: 0.2 }];
    }),
    phases: {
      segments: [
        { phase: 1, startT: 0, endT: 0.4 },
        { phase: 4, startT: 0.4, endT: 3.4 },
        { phase: 1, startT: 3.4, endT: 3.96 }
      ]
    }
  };

  const split = analyzeFromDemoResult(demo, { view: 'under-oblique', kickReleaseT: 1.3 });
  assert.equal(split.events.length, 1, '补 kickReleaseT 后应检出 1 个事件');
  assert.equal(split.events[0].dk_count, 2, '应检出 2 次蝶泳腿');

  const unsplit = analyzeFromDemoResult(demo, { view: 'under-oblique' });
  assert.equal(unsplit.events.length, 0, '未拆蹬夹/滑行时不得出结论');
  assert.ok(unsplit.warnings.some(function (w) { return w.indexOf('滑行') >= 0; }), '应提示缺少滑行窗口');
  out('    结果: PASS  拆段后 dk_count=2；不拆段时 0 事件并告警');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// 阈值注入与来源标注
out('[extra] 阈值注入与来源标注');
try {
  const illegal = cases.find(function (x) { return x.id === 'illegal-twice'; });
  const strict = analyzeBRKICK004(Object.assign({}, illegal.input, {
    thresholds: { pulse: { minAnkleTransverseAmp: 0.9 } }
  }));
  assert.equal(strict.events.length, 0, '调高振幅门限后不应出事件');
  assert.equal(strict.meta.calibrated, false, '注入数值不等于已标定');

  const typo = analyzeBRKICK004(Object.assign({}, illegal.input, {
    thresholds: { pulse: { minAnkleTransverseApm: 0.9 } }
  }));
  assert.ok(typo.warnings.some(function (w) { return w.indexOf('未知阈值键') >= 0; }), '拼错键名应告警');

  const ev = analyzeBRKICK004(illegal.input).events[0];
  const prov = ev.thresholds.provenance;
  assert.equal(prov['kick004.swim.minPhaseSec'].configColumn, '阈值_BR-KICK-004_swim_最短相位_秒');
  assert.equal(prov['kick004.swim.kneeRecoveryMaxDeg'].configColumn, '阈值_BR-KICK-004_swim_膝角回收上限');
  assert.equal(prov['pulse.minAnkleTransverseAmp'].configColumn, null);
  assert.equal(ev.thresholds.calibrated, false);
  out('    结果: PASS  门限可注入；拼错键告警；事件带配置表列来源与未标定状态');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// 输出一条完整事件
if (results['illegal-twice']) {
  out('事件样例（illegal-twice）：');
  out(JSON.stringify(results['illegal-twice'].events[0], null, 2));
  out('');
}

const measured = Object.keys(results)
  .map(function (k) { return results[k]; })
  .filter(function (r) { return r && r.analysis; });
const totalMs = measured.reduce(function (a, r) { return a + r.ms; }, 0);
const totalFrames = measured.reduce(function (a, r) { return a + r.analysis.meta.frameCount; }, 0);

out('汇总');
out('用例数 ' + cases.length + '（另含 4 项兜底/视角/适配/阈值检查），通过 ' + pass + '，失败 ' + fail);
out('合计处理 ' + totalFrames + ' 帧，纯 JS 单线程耗时 ' + totalMs.toFixed(1) + ' ms，约 ' +
  (totalMs / Math.max(totalFrames, 1)).toFixed(3) + ' ms/帧（node ' + process.version + '，非浏览器 WASM 口径）');
if (results.jitterDrop != null) {
  out('抖动/缺帧相对干净序列的置信度下降：' + results.jitterDrop.toFixed(3));
}
out('声明：以上为合成数据结果，未用真实比赛数据验证，不得作为召回率/误报率结论；规则状态 draft，不出违规结论。');

if (fail > 0) {
  console.error('\n存在失败用例');
  process.exit(1);
}
