/**
 * 合成序列生成器（仅供单元测试，不参与线上判定）
 *
 * 生成的是「斜侧视角下已投影到 2D 的骨架」，不是 3D 人体模型：
 *   - 体轴水平，肩中点在髋中点前方一个躯干长；
 *   - 左右髋、膝、踝沿体轴法向（图像 y）留出横向间隔，模拟斜侧视角下 40%~60% 的横向投影；
 *   - 蝶泳腿只改两个法向通道：双腿共同的法向鞭打（踝相对髋的垂直位移）、膝角屈伸；
 *   - 蛙泳腿额外把左右膝向两侧打开（膝外展），并在收腿段大幅屈膝。
 *
 * 随机抖动与缺帧用确定性 PRNG（mulberry32），种子随用例固定，保证可复现。
 * 合成数据不能代表真实泳池画面：没有折射、气泡、水面遮挡、镜头畸变和真实人体比例。
 */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  // Box-Muller
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const DEG = Math.PI / 180;

// 画布几何（归一化 0~1 坐标，y 向下）
const TORSO = 0.16;
const HIP = { x: 0.46, y: 0.47 };
const SHOULDER = { x: HIP.x + TORSO, y: HIP.y };
const HIP_HALF_WIDTH = 0.018;
const THIGH = 0.058;
const SHIN = 0.058;
const BASE_PHI = 5;   // 大腿相对 -x 的下压角（度）
const BASE_PSI = 6;   // 小腿相对 -x 的下压角（度）
const BASE_ABD = 0.3; // 静息膝外展（倍髋宽）

function motionAt(t, pulses) {
  let phi = BASE_PHI;
  let psi = BASE_PSI;
  let abd = BASE_ABD;
  for (let i = 0; i < pulses.length; i++) {
    const p = pulses[i];
    if (t <= p.t0 || t >= p.t1) continue;
    const u = (t - p.t0) / (p.t1 - p.t0);
    const w = Math.sin(Math.PI * u) ** 2;
    if (p.type === 'dk') {
      phi += 34 * w;
      psi += 64 * w;
    } else if (p.type === 'bk_fold') {
      // 深屈膝的假蝶泳腿：膝角会降到 <90°，用于验证 swim 的「膝角未回收」条件
      phi += 35 * w;
      psi += 135 * w;
      abd += 0.3 * w;
    } else {
      phi += 22 * w;
      psi += 104 * w;
      abd += 1.5 * w;
    }
  }
  return { phi, psi, abd };
}

function limb(hip, phi, psi, abd, sideSign) {
  const extra = sideSign * 0.5 * abd * HIP_HALF_WIDTH * 2;
  const knee = {
    x: hip.x - THIGH * Math.cos(phi * DEG),
    y: hip.y + THIGH * Math.sin(phi * DEG) + extra
  };
  const ankle = {
    x: knee.x - SHIN * Math.cos(psi * DEG),
    y: knee.y + SHIN * Math.sin(psi * DEG) + extra
  };
  return { knee, ankle };
}

function skeleton(m) {
  const hipL = { x: HIP.x, y: HIP.y + HIP_HALF_WIDTH };
  const hipR = { x: HIP.x, y: HIP.y - HIP_HALF_WIDTH };
  const legL = limb(hipL, m.phi, m.psi, m.abd, +1);
  const legR = limb(hipR, m.phi, m.psi, m.abd, -1);

  const shL = { x: SHOULDER.x, y: SHOULDER.y + 0.02 };
  const shR = { x: SHOULDER.x, y: SHOULDER.y - 0.02 };
  const elL = { x: SHOULDER.x + 0.045, y: SHOULDER.y + 0.028 };
  const elR = { x: SHOULDER.x + 0.045, y: SHOULDER.y - 0.028 };
  const wrL = { x: SHOULDER.x + 0.09, y: SHOULDER.y + 0.034 };
  const wrR = { x: SHOULDER.x + 0.09, y: SHOULDER.y - 0.034 };
  const nose = { x: SHOULDER.x + 0.015, y: SHOULDER.y - 0.03 };

  return {
    nose,
    left_eye: { x: nose.x + 0.008, y: nose.y - 0.006 },
    right_eye: { x: nose.x + 0.008, y: nose.y + 0.006 },
    left_ear: { x: nose.x - 0.006, y: nose.y - 0.006 },
    right_ear: { x: nose.x - 0.006, y: nose.y + 0.006 },
    left_shoulder: shL,
    right_shoulder: shR,
    left_elbow: elL,
    right_elbow: elR,
    left_wrist: wrL,
    right_wrist: wrR,
    left_hip: hipL,
    right_hip: hipR,
    left_knee: legL.knee,
    right_knee: legR.knee,
    left_ankle: legL.ankle,
    right_ankle: legR.ankle
  };
}

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * @param {object} cfg
 * @param {number} cfg.duration 秒
 * @param {number} [cfg.fps=30]
 * @param {Array} cfg.pulses [{type:'dk'|'br', t0, t1}]
 * @param {number} [cfg.jitter=0] 关键点高斯噪声标准差（归一化图像单位）
 * @param {number} [cfg.dropout=0] 每帧整体丢腿点概率
 * @param {number} [cfg.seed=1]
 * @param {string} [cfg.view='above-oblique']
 */
export function makeFrames(cfg) {
  const fps = cfg.fps || 30;
  const n = Math.round(cfg.duration * fps);
  const rand = mulberry32(cfg.seed || 1);
  const frames = [];

  // 固定两段 3 帧的连续缺失，模拟短时遮挡
  const burstStart = Math.max(2, Math.round(n * 0.42));
  const burstStart2 = Math.max(2, Math.round(n * 0.78));
  const burst = new Set();
  for (let k = 0; k < 3; k++) {
    burst.add(burstStart + k);
    burst.add(burstStart2 + k);
  }

  for (let i = 0; i < n; i++) {
    const t = i / fps;
    const m = motionAt(t, cfg.pulses);
    const sk = skeleton(m);
    const dropLeg = rand() < (cfg.dropout || 0) || burst.has(i);

    const points = {};
    for (const name of Object.keys(sk)) {
      const jitter = cfg.jitter ? gaussian(rand) * cfg.jitter : 0;
      const isLeg = /knee|ankle|hip/.test(name);
      let score = 0.9 + rand() * 0.08;
      if (dropLeg && isLeg) {
        score = 0.05;
        points[name] = {
          x: round6(sk[name].x + 0.05 * gaussian(rand)),
          y: round6(sk[name].y + 0.05 * gaussian(rand)),
          score: round6(score)
        };
        continue;
      }
      points[name] = {
        x: round6(sk[name].x + jitter),
        y: round6(sk[name].y + jitter),
        score: round6(Math.min(0.99, score))
      };
    }
    frames.push({ t: round6(t), view: cfg.view || 'above-oblique', points });
  }
  return frames;
}

const DEV = 'under-oblique'; // 规则卡 3.3：BR-KICK-004 只有 V5 水下斜侧可判（●）

function seg(phase, a, b) {
  return { phase, startT: a, endT: b };
}

function caseBase(overrides) {
  return Object.assign({
    fps: 30,
    duration: 4,
    jitter: 0,
    dropout: 0,
    seed: 7,
    view: DEV
  }, overrides);
}

/** 用例一：出发段允许一次蝶泳腿（不得判违规） */
export function caseLegalOnce() {
  const pulses = [{ type: 'dk', t0: 0.65, t1: 1.25 }];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 11 })),
    // 规则卡 2.2：start 事件窗口 = 入水帧 → 第一次蛙泳蹬夹结束；此处用 underwater 段显式给出
    phases: [seg('underwater', 0, 1.65), seg('kick', 1.65, 2.55), seg('glide', 2.55, 3.96)],
    context: 'start',
    view: DEV
  };
  return {
    id: 'legal-once',
    title: '出发段：蛙泳腿前允许一次蝶泳腿',
    input,
    expect: { events: 0, dkCountAtMost: 1, note: '出发窗口 1 次dk，蹬腿后 0 次' }
  };
}

/** 用例二：蹬夹后滑行段两次蝶泳腿（违规） */
export function caseIllegalTwice() {
  const pulses = [
    { type: 'dk', t0: 1.55, t1: 2.05 },
    { type: 'dk', t0: 2.25, t1: 2.75 }
  ];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 22 })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  return {
    id: 'illegal-twice',
    title: '途中游：蹬夹后滑行两次蝶泳腿',
    input,
    expect: { events: 1, dkCount: 2, note: '滑行段 2 次dk，允许 0 次' }
  };
}

/** 用例三：正常蛙泳腿（蹬夹后无附加打腿） */
export function caseNormalKick() {
  const pulses = [{ type: 'br', t0: 0.45, t1: 1.3 }];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 33 })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  return {
    id: 'normal-kick',
    title: '途中游：正常蛙泳腿 + 滑行',
    input,
    expect: { events: 0, dkCount: 0, note: '滑行段膝关节静止，膝外展大但无打腿' }
  };
}

/** 用例四：关键点抖动 + 缺帧（违规序列应仍可检出；正常序列不得误报） */
export function caseJitterMissing() {
  const pulses = [
    { type: 'dk', t0: 1.55, t1: 2.05 },
    { type: 'dk', t0: 2.25, t1: 2.75 }
  ];
  const noisy = {
    frames: makeFrames(caseBase({ pulses, seed: 44, jitter: 0.0035, dropout: 0.18 })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  const noisyNormal = {
    frames: makeFrames(caseBase({
      pulses: [{ type: 'br', t0: 0.45, t1: 1.3 }],
      seed: 55,
      jitter: 0.0035,
      dropout: 0.18
    })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  return {
    id: 'jitter-missing',
    title: '关键点抖动 σ=0.0035 + 18% 缺帧',
    input: noisy,
    control: noisyNormal,
    expect: { events: 1, dkCount: 2, note: '抖动/缺帧下仍应检出，置信度应低于干净序列' }
  };
}

/** 附加用例：出发窗口内两次蝶泳腿（超出允许的 1 次） */
export function caseStartTwoDk() {
  const pulses = [
    { type: 'dk', t0: 0.6, t1: 1.0 },
    { type: 'dk', t0: 1.1, t1: 1.5 }
  ];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 77 })),
    phases: [seg('underwater', 0, 1.75), seg('kick', 1.75, 2.6), seg('glide', 2.6, 3.96)],
    context: 'start',
    view: DEV
  };
  return {
    id: 'start-two-dk',
    title: '出发窗口：蛙泳腿前两次蝶泳腿',
    input,
    expect: { events: 1, dkCount: 2, note: '出发窗口只允许 1 次' }
  };
}

/** 附加用例：途中游只打一次蝶泳腿也属违规（用于说明允许次数口径） */
export function caseSwimSingleDk() {
  const pulses = [{ type: 'dk', t0: 1.6, t1: 2.1 }];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 66 })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  return {
    id: 'swim-single-dk',
    title: '途中游：蹬夹后仅一次蝶泳腿',
    input,
    expect: { events: 1, dkCount: 1, note: '途中游允许 0 次' }
  };
}

/** 附加用例：游程内一次「深屈膝」的假相位（膝角 <90°，按规则卡 4.2 不计次） */
export function caseKneeFolded() {
  const pulses = [
    { type: 'br', t0: 0.45, t1: 1.3 },
    { type: 'bk_fold', t0: 1.6, t1: 2.4 }
  ];
  const input = {
    frames: makeFrames(caseBase({ pulses, seed: 88 })),
    phases: [seg('entry', 0, 0.4), seg('kick', 0.4, 1.3), seg('glide', 1.3, 3.4), seg('entry', 3.4, 3.96)],
    context: 'swim',
    view: DEV
  };
  return {
    id: 'knee-folded',
    title: '游程内：深屈膝（膝角<90°）的假相位',
    input,
    expect: { events: 0, rejectCode: 'knee-recovered', note: '规则卡 4.2：膝角回收至 <90° 不计次' }
  };
}

export function buildCases() {
  return [
    caseLegalOnce(),
    caseIllegalTwice(),
    caseNormalKick(),
    caseJitterMissing(),
    caseSwimSingleDk(),
    caseStartTwoDk(),
    caseKneeFolded()
  ];
}
