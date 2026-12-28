/**
 * BR-KICK-004 阈值表（V0.2，对齐规则定义表 V0.1 / 阶段配置表 V0.376-草案）
 *
 * 对齐原则（只对齐命名与语义，不改判罚口径）：
 *   1) 规则卡/配置表已定义的参数，沿用配置表列名语义，集中在 kick004.swim / kick004.window；
 *   2) 配置表没有对应列、由本原型自拟的检测参数，统一放在 pulse.*，并标注「原型自拟，配置表无对应列」；
 *   3) 配置表 4 个 BR-KICK-004 新增阈值列当前值均为「未标定」，所以本表默认值全部 calibrated=false；
 *   4) 配置表缺失/未标定时的回退口径按「阈值字段说明」页：不出判定、记 na(uncalibrated)。
 *      原型为了可跑通仍给出数值，但每个事件都带 threshold_provenance 与 unverified，不得当作判罚阈值。
 */

export const THRESHOLD_VERSION = 'V0.2';

export const THRESHOLD_META = Object.freeze({
  version: THRESHOLD_VERSION,
  status: 'suggested-initial-unverified',
  label: '建议初值、未经真实数据验证',
  calibrated: false,
  dataBasis: 'none',
  configTable: '蛙泳阶段配置表_V0.376_20261228_草案.xlsx',
  ruleTable: '蛙泳规则定义表_V0.1_20261228_草案.xlsx',
  note:
    '配置表 4 个 BR-KICK-004 新增阈值列均为「未标定」；本表数值要么来自规则卡条款的结构门槛，' +
    '要么是本原型自拟的检测参数（配置表无对应列）。不得写入规则口径、验收指标或对外材料。'
});

/**
 * 参数 → 配置表列 / 来源 的对照。configColumn 为 null 表示配置表没有这一列。
 * 事件与 meta 里会带上对应条目，便于规则侧核对。
 */
export const THRESHOLD_PROVENANCE = Object.freeze({
  'kick004.swim.kneeRecoveryMaxDeg': {
    configColumn: '阈值_BR-KICK-004_swim_膝角回收上限',
    unit: '°',
    source: '规则卡 4.2「膝角未回收至 <90°」',
    status: 'uncalibrated',
    direction: '越大越严'
  },
  'kick004.swim.minPhaseSec': {
    configColumn: '阈值_BR-KICK-004_swim_最短相位_秒',
    unit: 's',
    source: '规则卡 4.5「单次相位 ≥0.20 s（30 fps 6 帧）」',
    status: 'uncalibrated',
    direction: '越大越严'
  },
  'kick004.window.minViolationCount': {
    configColumn: '阈值_BR-KICK-004_window_最少下打次数',
    unit: '次',
    source: 'SW 7.1 / 规则卡 4.2 结构值：窗口内 ≥2 次',
    status: 'uncalibrated',
    direction: '越小越严'
  },
  'kick004.window.minPhaseSec': {
    configColumn: '阈值_BR-KICK-004_window_最短相位_秒',
    unit: 's',
    source: '规则卡 2.3 / 4.5（计数口径与最短相位）',
    status: 'uncalibrated',
    direction: '越大越严'
  },
  'kick004.swim.minViolationCount': {
    configColumn: null,
    unit: '次',
    source: '规则卡 4.2「蹬夹后 ≥1 次完整下行相位」；结构值，非标定阈值',
    status: 'structural',
    direction: '—'
  },
  'pulse.maxDurationSec': {
    configColumn: null,
    unit: 's',
    source: '原型自拟，配置表无对应列',
    status: 'prototype',
    direction: '—'
  },
  'pulse.minAnkleTransverseAmp': {
    configColumn: null,
    unit: '躯干长',
    source: '原型自拟，配置表无对应列；规则卡只认可 dk_count 与膝角回收',
    status: 'prototype',
    direction: '越大越严'
  },
  'pulse.minKneeAngleSwingDeg': {
    configColumn: null,
    unit: '°',
    source: '原型自拟，配置表无对应列',
    status: 'prototype',
    direction: '越大越严'
  },
  'pulse.maxKneeAbduction': {
    configColumn: null,
    unit: '躯干长',
    source: '原型自拟，配置表无对应列',
    status: 'prototype',
    direction: '越小越严'
  },
  'pulse.minLegSync': {
    configColumn: null,
    unit: 'ratio',
    source: '原型自拟，配置表无对应列',
    status: 'prototype',
    direction: '越大越严'
  },
  'pulse.maxAxialShare': {
    configColumn: null,
    unit: 'ratio',
    source: '原型自拟，配置表无对应列',
    status: 'prototype',
    direction: '越小越严'
  },
  'pulse.straightKneeMinDeg': {
    configColumn: null,
    unit: '°',
    source: '原型自拟（基线估计用），配置表无对应列',
    status: 'prototype',
    direction: '越大越严'
  },
  'visibility.clearMinValidRatio': {
    configColumn: null,
    unit: 'ratio',
    source: '原型自拟：映射规则卡 7.3 visibility 枚举，非规则阈值',
    status: 'prototype',
    direction: '越大越严'
  }
});

export const DEFAULT_THRESHOLDS = {
  _meta: THRESHOLD_META,

  // ---- 输入与数据质量（原型自拟）
  fpsFallback: 30,
  minPointScore: 0.3,
  minValidFrameRatio: 0.6,
  maxGapFrames: 6,
  minWindowSec: 0.3,
  windowMarginSec: 0.08,
  smoothMedianFrames: 5,
  maxEvidenceFrames: 4,

  // ---- 规则卡 / 配置表已定义（config 表列名见 THRESHOLD_PROVENANCE）
  kick004: {
    swim: {
      kneeRecoveryMaxDeg: 90,   // 阈值_BR-KICK-004_swim_膝角回收上限（规则卡 4.2，表内未标定）
      minPhaseSec: 0.20,        // 阈值_BR-KICK-004_swim_最短相位_秒（规则卡 4.5，表内未标定）
      minViolationCount: 1      // 结构值：蹬夹后 ≥1 次即成立
    },
    window: {
      minPhaseSec: 0.20,        // 阈值_BR-KICK-004_window_最短相位_秒（表内未标定）
      minViolationCount: 2      // 阈值_BR-KICK-004_window_最少下打次数（结构值 2，表内未标定）
    }
  },

  // ---- 原型自拟检测参数（配置表无对应列）
  pulse: {
    maxDurationSec: 0.8,
    minAnkleTransverseAmp: 0.35,
    minKneeAngleSwingDeg: 18,
    maxKneeAbduction: 0.45,
    minLegSync: 0.65,
    maxAxialShare: 0.6,
    straightKneeMinDeg: 165,
    maxPulsesPerWindow: 6,
    overlapIoU: 0.5
  },

  // ---- visibility 枚举映射（规则卡 7.3：clear / partial / occluded）
  visibility: {
    clearMinValidRatio: 0.9,
    clearMinScore: 0.8,
    partialMinValidRatio: 0.6
  },

  confidence: {
    min: 0.5,
    viewFactorFloor: 0.2
  },

  /**
   * 8 视角可判矩阵（rules_views_矩阵变更_V0.376 CSV / 规则卡 3.3）
   * 等级：judge=● 可判；partial=◐ 部分可判；aux=○ 仅辅助；na=✕ 不可判。
   * 只有 judge 出事件；partial/aux 只出辅助证据；na 直接跳过并记 na。
   */
  views: {
    'above-oblique': {
      grades: { swim: 'aux', start: 'na', turn: 'na' },
      confidenceFactor: 0.4,
      lateralVisibility: 0.8,
      transverseVisibility: 0.9,
      note: 'V1 水上斜侧：游程内 ○ 仅辅助（折射使踝髋垂直位移失真）；出发/转身 ✕'
    },
    'above-front': {
      grades: { swim: 'na', start: 'na', turn: 'na' },
      confidenceFactor: 0.2,
      lateralVisibility: 0.95,
      transverseVisibility: 0.3,
      note: 'V2 水上正前：✕ 沿视线压缩前后位移'
    },
    'above-back': {
      grades: { swim: 'partial', start: 'partial', turn: 'partial' },
      confidenceFactor: 0.55,
      lateralVisibility: 0.95,
      transverseVisibility: 0.4,
      note: 'V3 水上正后：◐ 可数次数，读不出髋主导/膝主导'
    },
    'above-top': {
      grades: { swim: 'na', start: 'na', turn: 'na' },
      confidenceFactor: 0.2,
      lateralVisibility: 0.9,
      transverseVisibility: 0.1,
      note: 'V4 水上正顶：✕ 上下相位投影成一个平面'
    },
    'under-oblique': {
      grades: { swim: 'judge', start: 'judge', turn: 'judge' },
      confidenceFactor: 1.0,
      lateralVisibility: 0.7,
      transverseVisibility: 1.0,
      note: 'V5 水下斜侧：● 唯一可作判罚依据的视角'
    },
    'under-front': {
      grades: { swim: 'na', start: 'na', turn: 'na' },
      confidenceFactor: 0.2,
      lateralVisibility: 0.85,
      transverseVisibility: 0.3,
      note: 'V6 水下正前：✕ 沿视线压缩'
    },
    'under-back': {
      grades: { swim: 'partial', start: 'partial', turn: 'partial' },
      confidenceFactor: 0.55,
      lateralVisibility: 0.85,
      transverseVisibility: 0.4,
      note: 'V7 水下正后：◐ 仅辅助计数'
    },
    'under-bottom': {
      grades: { swim: 'na', start: 'na', turn: 'na' },
      confidenceFactor: 0.2,
      lateralVisibility: 0.85,
      transverseVisibility: 0.1,
      note: 'V8 水下正底：✕ 上下相位投影成一个平面'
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

/** 视角能力描述；未知视角一律按不可判处理（不猜） */
export function viewCapability(thresholds, view) {
  const cfg = thresholds.views && thresholds.views[view];
  if (cfg) return { key: view, known: true, ...cfg };
  return {
    key: view || 'unknown',
    known: false,
    grades: { swim: 'na', start: 'na', turn: 'na' },
    confidenceFactor: 0.2,
    lateralVisibility: 0.5,
    transverseVisibility: 0.5,
    note: '未登记的视角键：规则卡 3.3 无该视角，按不可判处理'
  };
}

/** 该 context 下的等级：judge / partial / aux / na */
export function viewGrade(thresholds, view, context) {
  const cap = viewCapability(thresholds, view);
  const g = cap.grades && cap.grades[context];
  return { cap, grade: g || 'na' };
}

/** 判断某个参数路径的来源说明 */
export function provenanceOf(path) {
  return THRESHOLD_PROVENANCE[path] || {
    configColumn: null,
    source: '未登记来源',
    status: 'unknown',
    direction: '—'
  };
}
