/**
 * BR-KICK-004 阈值表（V0.1）
 *
 * 重要：本表所有数值均为「建议初值、未经真实数据验证」。
 * 它们来自本原型对动作形态的经验拆分，不是规则口径，也不得对外引用。
 * 调用方必须通过 input.thresholds 注入经标定的数值后才能用于真实判定。
 *
 * 参数化范围包含规则语义（每个 context 允许的蝶泳腿次数），便于规则侧调整口径，
 * 而不需要改代码。
 */

export const THRESHOLD_VERSION = 'V0.1';

export const THRESHOLD_META = Object.freeze({
  version: THRESHOLD_VERSION,
  status: 'suggested-initial-unverified',
  label: '建议初值、未经真实数据验证',
  calibrated: false,
  dataBasis: 'none',
  note:
    '本表为本原型自拟的经验初值，未用真实比赛/训练数据标定；' +
    '不得写入规则口径、验收指标或对外材料。所有数值需按视角、机型、人群重新标定。'
});

export const DEFAULT_THRESHOLDS = {
  _meta: THRESHOLD_META,

  // ---- 输入与数据质量
  fpsFallback: 30,            // 帧无时间戳时的兜底帧率
  minPointScore: 0.3,         // 单点置信度下限（低于此值视为缺失）
  minValidFrameRatio: 0.6,    // 窗口内有效帧占比下限，不足则不出结论
  maxGapFrames: 6,            // 允许线性插值的最大连续缺帧数（超过则该段不参与）
  minWindowSec: 0.3,          // 滑行窗口最短时长
  windowMarginSec: 0.08,      // 窗口起点相对蹬夹结束的后移量，避开蹬夹尾段
  smoothMedianFrames: 5,      // 中值平滑窗口（帧，奇数）
  maxEvidenceFrames: 4,       // 事件最多携带的证据峰帧数

  // ---- 规则语义：各 context 下允许的蝶泳腿次数
  // 只对「尚未发生本次蛙泳蹬腿」的出发/转身窗口生效；蹬腿之后的滑行段一律为 0。
  allowedDk: { swim: 0, start: 1, turn: 1 },

  // ---- 蝶泳腿脉冲判定
  pulse: {
    minDurationSec: 0.18,        // 一次打腿最短时长
    maxDurationSec: 0.8,         // 一次打腿最长时长
    minAnkleTransverseAmp: 0.35, // 踝相对髋的体轴法向位移峰峰值（躯干长为 1）
    minKneeAngleSwingDeg: 18,    // 脉冲内膝角摆幅下限
    maxKneeAbduction: 0.45,      // 膝外展上限（膝间距在体轴法向的投影 / 躯干长）
    minLegSync: 0.65,            // 双腿同步性下限（0~1）
    maxAxialShare: 0.6,          // 踝位移中轴向分量占比上限（蝶泳腿以法向鞭打为主）
    straightKneeMinDeg: 165,     // 估计基线时视为「腿伸直」的膝角下限
    maxPulsesPerWindow: 6,       // 单窗口最多计数的脉冲数（防抖上限）
    overlapIoU: 0.5              // 脉冲去重的时间重叠比例阈值
  },

  // ---- 置信度
  confidence: {
    min: 0.5,               // 低于此值仍出事件，但标记 lowConfidence（留人工复核）
    viewFactorFloor: 0.3    // 视角因子下限
  },

  // ---- 视角能力表：2D 下哪些视角能看见「垂直鞭腿」和「膝外展」
  views: {
    'above-oblique': {
      supported: true,
      confidenceFactor: 0.9,
      lateralVisibility: 0.8,
      transverseVisibility: 1,
      note: '水上斜侧：法向鞭腿与膝外展均可部分观测'
    },
    'above-front': {
      supported: true,
      confidenceFactor: 0.75,
      lateralVisibility: 0.95,
      transverseVisibility: 0.55,
      note: '水上正前：垂直振幅沿视线压缩，振幅需单独标定'
    },
    'above-back': {
      supported: true,
      confidenceFactor: 0.75,
      lateralVisibility: 0.95,
      transverseVisibility: 0.55,
      note: '水上正后：同正前'
    },
    'above-top': {
      supported: false,
      confidenceFactor: 0.3,
      lateralVisibility: 0.9,
      transverseVisibility: 0.1,
      note: '水上正顶：打腿方向接近光轴，2D 无法观测垂直鞭腿，不出结论'
    },
    'under-oblique': {
      supported: true,
      confidenceFactor: 0.8,
      lateralVisibility: 0.65,
      transverseVisibility: 0.95,
      note: '水下斜侧：折射与气泡会放大关键点抖动'
    },
    'under-front': {
      supported: true,
      confidenceFactor: 0.65,
      lateralVisibility: 0.85,
      transverseVisibility: 0.5,
      note: '水下正前：折射压缩垂直振幅'
    },
    'under-back': {
      supported: true,
      confidenceFactor: 0.65,
      lateralVisibility: 0.85,
      transverseVisibility: 0.5,
      note: '水下正后：同正前'
    },
    'under-bottom': {
      supported: false,
      confidenceFactor: 0.3,
      lateralVisibility: 0.85,
      transverseVisibility: 0.1,
      note: '水下正底：打腿方向接近光轴，不出结论'
    }
  },

  /** 按视角覆盖任意数值，如 { 'under-oblique': { pulse: { minAnkleTransverseAmp: 0.3 } } } */
  viewOverrides: {}
};

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (isPlainObject(v)) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = deepClone(v[k]);
    return o;
  }
  return v;
}

function deepFreeze(v) {
  if (v && typeof v === 'object') {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze(v[k]);
  }
  return v;
}

/** 自由格式的子树：不做键名校验 */
const FREE_FORM = new Set(['viewOverrides']);

function mergeInto(dst, src, path, warnings) {
  for (const key of Object.keys(src)) {
    const full = path + '.' + key;
    if (key === '_meta') continue;
    if (!(key in dst)) {
      if (!FREE_FORM.has(path.split('.').pop())) {
        warnings.push('未知阈值键 ' + full + '，已忽略');
      }
      continue;
    }
    const dv = dst[key];
    const sv = src[key];
    if (isPlainObject(dv) && isPlainObject(sv)) {
      mergeInto(dv, sv, full, warnings);
      continue;
    }
    if (typeof dv === 'number') {
      if (typeof sv === 'number' && Number.isFinite(sv)) dst[key] = sv;
      else warnings.push('阈值 ' + full + ' 需要有限数字，已忽略');
      continue;
    }
    if (typeof dv === 'boolean') {
      if (typeof sv === 'boolean') dst[key] = sv;
      else warnings.push('阈值 ' + full + ' 需要布尔值，已忽略');
      continue;
    }
    if (Array.isArray(dv)) {
      if (Array.isArray(sv)) dst[key] = sv.slice();
      else warnings.push('阈值 ' + full + ' 需要数组，已忽略');
      continue;
    }
    dst[key] = sv;
  }
}

/**
 * 把调用方覆盖值深合并到默认阈值上，并保留「未验证」元信息。
 * @param {object|undefined} overrides
 * @returns {{thresholds:object, warnings:string[]}}
 */
export function resolveThresholds(overrides) {
  const warnings = [];
  if (overrides == null) {
    return { thresholds: DEFAULT_THRESHOLDS, warnings };
  }
  if (!isPlainObject(overrides)) {
    warnings.push('thresholds 不是对象，已忽略覆盖值');
    return { thresholds: DEFAULT_THRESHOLDS, warnings };
  }
  const merged = deepClone(DEFAULT_THRESHOLDS);
  mergeInto(merged, overrides, 'thresholds', warnings);

  const meta = Object.assign({}, THRESHOLD_META, isPlainObject(overrides._meta) ? overrides._meta : {});
  // 调用方没有显式声明已标定时，永远保留「未验证」标记
  if (overrides._meta == null || overrides._meta.calibrated !== true) {
    meta.calibrated = false;
    meta.status = 'suggested-initial-unverified';
    meta.label = '建议初值、未经真实数据验证';
  } else {
    meta.source = 'caller-provided-calibrated';
  }
  merged._meta = meta;
  return { thresholds: deepFreeze(merged), warnings };
}

/** 取某视角的有效阈值：默认表 + viewOverrides[view] 覆盖 */
export function thresholdsForView(thresholds, view) {
  const ov = thresholds.viewOverrides && thresholds.viewOverrides[view];
  if (!isPlainObject(ov)) return thresholds;
  const merged = deepClone(thresholds);
  const warnings = [];
  mergeInto(merged, ov, 'thresholds', warnings);
  return deepFreeze(merged);
}

/** 视角能力描述；未知视角给出中性兜底 */
export function viewCapability(thresholds, view) {
  const cfg = thresholds.views && thresholds.views[view];
  if (cfg) return { key: view, known: true, ...cfg };
  return {
    key: view || 'unknown',
    known: false,
    supported: true,
    confidenceFactor: 0.6,
    lateralVisibility: 0.5,
    transverseVisibility: 0.5,
    note: '未登记的视角键，按中性置信度处理'
  };
}
