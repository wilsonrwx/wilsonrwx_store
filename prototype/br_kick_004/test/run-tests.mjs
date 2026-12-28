/**
 * BR-KICK-004 2D 检测原型：合成序列测试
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
    'ruleId', 'context', 'startFrame', 'endFrame', 'startT', 'endT', 'timecode',
    'dk_count', 'allowed_dk', 'confidence', 'evidenceFrames', 'reason', 'pulses'
  ];
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(ev, key), '事件缺少字段 ' + key);
  }
  assert.equal(ev.ruleId, 'BR-KICK-004');
  assert.ok(['swim', 'start', 'turn'].includes(ev.context), 'context 非法');
  assert.ok(Number.isFinite(ev.startFrame) && Number.isFinite(ev.endFrame), '起止帧必须是数字');
  assert.ok(ev.endFrame >= ev.startFrame, '结束帧早于起始帧');
  assert.ok(/^\d{2}:\d{2}:\d{2}\.\d{3} - \d{2}:\d{2}:\d{2}\.\d{3}$/.test(ev.timecode), '时间码格式不符');
  assert.ok(Number.isFinite(ev.confidence) && ev.confidence >= 0 && ev.confidence <= 1, '置信度越界');
  assert.ok(Array.isArray(ev.evidenceFrames) && ev.evidenceFrames.length > 0, '缺证据帧');
  assert.ok(ev.reason.length > 0, '缺命中原因');
  assert.equal(ev.unverified, true, '原型输出必须标注未验证');
}

function fmtWindows(windows) {
  if (!windows.length) return '无滑行窗口';
  return windows.map(function (w) {
    return '[' + w.startFrame + '-' + w.endFrame + '] ' + w.context + '/' + w.relation +
      ' 允许' + w.allowedDk + ' 检出' + w.dkCount +
      (w.diagnostics.length ? ' 诊断:' + w.diagnostics.map(function (d) { return d.code; }).join(',') : '');
  }).join('；');
}

let pass = 0;
let fail = 0;
const summary = [];

out('BR-KICK-004 2D 检测原型 · 合成序列测试');
out('阈值状态：建议初值、未经真实数据验证（全部为参数默认值）');
out('数据来源：合成骨架（无真实比赛数据）');
out('');

const cases = buildCases();
const results = {};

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
      assert.ok(ev.confidence > 0, '置信度应大于 0');
    }

    if (c.id === 'legal-once') {
      const w0 = analysis.windows[0];
      assert.ok(w0, '缺少滑行窗口');
      assert.equal(w0.relation, 'before-first-kick', '出发窗口应识别为蹬腿前');
      assert.equal(w0.allowedDk, 1, '出发窗口应允许 1 次');
      assert.equal(w0.dkCount, 1, '应检出 1 次蝶泳腿');
      assert.equal(w0.emitted, false, '允许的 1 次不得判违规');
    }

    if (c.id === 'normal-kick') {
      assert.equal(analysis.windows[0].dkCount, 0, '正常蛙泳腿不应计为蝶泳腿');
    }

    if (c.id === 'start-two-dk') {
      assert.equal(events[0].allowed_dk, 1, '出发窗口允许次数应为 1');
      assert.equal(events[0].context, 'start');
      assert.equal(analysis.windows[0].relation, 'before-first-kick');
    }

    if (c.id === 'jitter-missing') {
      // 对照组：同样的抖动与缺帧下，正常蛙泳腿不得误报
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

    // 复跑一致性
    const again = detectBRKICK004(c.input);
    assert.equal(JSON.stringify(again), JSON.stringify(events), '两次运行结果不一致');

    results[c.id] = { analysis, events, ms };
    summary.push({ id: c.id, expect: c.expect.events, actual: events.length, ms, ok: true });
    pass++;
    out('    结果: PASS  事件 ' + events.length + ' 个' +
      (events.length ? '  dk_count=' + events[0].dk_count + '  confidence=' + events[0].confidence : '') +
      '  耗时 ' + ms.toFixed(1) + ' ms');
    out('    窗口: ' + fmtWindows(analysis.windows));
    if (analysis.warnings.length) out('    警告: ' + analysis.warnings.join(' / '));
  } catch (e) {
    fail++;
    summary.push({ id: c.id, expect: c.expect.events, actual: events.length, ms, ok: false });
    out('    结果: FAIL  ' + (e && e.message ? e.message : e));
    if (analysis) out('    窗口: ' + fmtWindows(analysis.windows));
  }
  out('');
});

// 空输入与非法输入的兜底
out('[extra] 空输入与缺阶段序列');
try {
  assert.deepEqual(detectBRKICK004({ frames: [], phases: [] }), []);
  const noPhases = analyzeBRKICK004({ frames: cases[0].input.frames, context: 'swim' });
  assert.equal(noPhases.events.length, 0);
  assert.ok(noPhases.warnings.some(function (w) { return w.indexOf('阶段序列') >= 0; }));
  out('    结果: PASS  空帧返回 []，缺阶段序列返回 [] 并给出告警');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// DEMO 适配层往返：把合成帧包成 DEMO 的 result 形状（133 点 Float32Array + 数字阶段），
// 验证「第 4 段蹬夹与滑行」必须补 kickReleaseT 才能门控。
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

  const split = analyzeFromDemoResult(demo, { view: 'above-oblique', kickReleaseT: 1.3 });
  assert.equal(split.events.length, 1, '补 kickReleaseT 后应检出 1 个事件');
  assert.equal(split.events[0].dk_count, 2, '应检出 2 次蝶泳腿');

  const unsplit = analyzeFromDemoResult(demo, { view: 'above-oblique' });
  assert.equal(unsplit.events.length, 0, '未拆蹬夹/滑行时不得出结论');
  assert.ok(unsplit.warnings.some(function (w) { return w.indexOf('滑行') >= 0; }), '应提示缺少滑行窗口');
  out('    结果: PASS  拆段后 dk_count=2；不拆段时 0 事件并告警');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// 阈值注入：调高振幅门限应抑制事件；拼错键名应给出告警而不是静默生效
out('[extra] 阈值注入');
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
  out('    结果: PASS  门限可注入、非标定注入不改变 unverified、未知键告警');
  pass++;
} catch (e) {
  fail++;
  out('    结果: FAIL  ' + (e && e.message ? e.message : e));
}
out('');

// 输出一条完整事件，便于核对字段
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
out('用例数 ' + cases.length + '（另含 3 项兜底/适配/阈值注入检查），通过 ' + pass + '，失败 ' + fail);
out('合计处理 ' + totalFrames + ' 帧，纯 JS 单线程耗时 ' + totalMs.toFixed(1) + ' ms，约 ' +
  (totalMs / Math.max(totalFrames, 1)).toFixed(3) + ' ms/帧（node ' + process.version + '，非浏览器 WASM 口径）');
if (results.jitterDrop != null) {
  out('抖动/缺帧相对干净序列的置信度下降：' + results.jitterDrop.toFixed(3));
}
out('声明：以上为合成数据结果，未用真实比赛数据验证，不得作为召回率/误报率结论。');

if (fail > 0) {
  console.error('\n存在失败用例');
  process.exit(1);
}
