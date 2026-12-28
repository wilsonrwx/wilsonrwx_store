/**
 * 关键点归一化：把多种输入写法收敛成 COCO-17 语义的命名点。
 *
 * 支持三种写法：
 *   1) 数字三元组数组 [x,y,s, x,y,s, ...]（长度 >= 51，前 17 组按 COCO-17 顺序）
 *   2) 对象数组 [{x,y,score}, ...]（按 COCO-17 顺序）或 [{name,x,y,score}, ...]（按名字）
 *   3) 命名对象 { left_hip:{x,y,score}, hipL:{x,y}, '左膝':[x,y,0.9], ... }
 *
 * 坐标单位不限（归一化 0~1 或像素均可），下游特征全部除以躯干长度，与绝对单位无关。
 * 置信度字段兼容 score / s / confidence / conf；缺省视为 1（视为调用方已自行过滤）。
 */

export const VIEW_KEYS = Object.freeze([
  'above-oblique',
  'above-front',
  'above-back',
  'above-top',
  'under-oblique',
  'under-front',
  'under-back',
  'under-bottom'
]);

export const COCO17 = Object.freeze([
  'nose',
  'left_eye',
  'right_eye',
  'left_ear',
  'right_ear',
  'left_shoulder',
  'right_shoulder',
  'left_elbow',
  'right_elbow',
  'left_wrist',
  'right_wrist',
  'left_hip',
  'right_hip',
  'left_knee',
  'right_knee',
  'left_ankle',
  'right_ankle'
]);

/** 去掉分隔符后比较，'left_hip' / 'Left Hip' / 'leftHip' 等价 */
function normName(name) {
  return String(name).toLowerCase().replace(/[\s_\-./()[\]]/g, '');
}

const CANON_BY_NORM = (() => {
  const map = Object.create(null);
  COCO17.forEach(function (n) { map[normName(n)] = n; });
  return map;
})();

/** 常见别名（含 133 点模型里常用的简写与中文点名） */
const ALIASES = {
  // 肩
  lefthip: 'left_hip', hipleft: 'left_hip', hipl: 'left_hip', lhip: 'left_hip', 左髋: 'left_hip',
  righthip: 'right_hip', hipright: 'right_hip', hipr: 'right_hip', rhip: 'right_hip', 右髋: 'right_hip',
  leftknee: 'left_knee', kneeleft: 'left_knee', kneel: 'left_knee', lknee: 'left_knee', 左膝: 'left_knee',
  rightknee: 'right_knee', kneeright: 'right_knee', kneer: 'right_knee', rknee: 'right_knee', 右膝: 'right_knee',
  leftankle: 'left_ankle', ankleleft: 'left_ankle', anklel: 'left_ankle', lankle: 'left_ankle', 左踝: 'left_ankle',
  rightankle: 'right_ankle', ankleright: 'right_ankle', ankler: 'right_ankle', rankle: 'right_ankle', 右踝: 'right_ankle',
  leftshoulder: 'left_shoulder', shoulderleft: 'left_shoulder', shoulderl: 'left_shoulder', lshoulder: 'left_shoulder', 左肩: 'left_shoulder',
  rightshoulder: 'right_shoulder', shoulderright: 'right_shoulder', shoulderr: 'right_shoulder', rshoulder: 'right_shoulder', 右肩: 'right_shoulder'
};

function canonicalName(raw) {
  const k = normName(raw);
  if (CANON_BY_NORM[k]) return CANON_BY_NORM[k];
  if (ALIASES[k]) return ALIASES[k];
  return null;
}

function parseScore(v) {
  if (Number.isFinite(v.score)) return v.score;
  if (Number.isFinite(v.s)) return v.s;
  if (Number.isFinite(v.confidence)) return v.confidence;
  if (Number.isFinite(v.conf)) return v.conf;
  return 1;
}

function toPoint(v) {
  if (v == null) return null;
  if (Array.isArray(v)) {
    if (!Number.isFinite(v[0]) || !Number.isFinite(v[1])) return null;
    return { x: v[0], y: v[1], score: Number.isFinite(v[2]) ? v[2] : 1 };
  }
  if (typeof v === 'object') {
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null;
    return { x: v.x, y: v.y, score: parseScore(v) };
  }
  return null;
}

/**
 * @param {any} src 单帧关键点（三种写法之一）
 * @returns {Object<string,{x:number,y:number,score:number}>|null}
 */
export function normalizePoints(src) {
  if (!src) return null;
  const out = Object.create(null);
  const arrayLike = Array.isArray(src) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(src));

  if (arrayLike) {
    if (!src.length) return out;
    if (typeof src[0] === 'number') {
      // 扁平三元组（DEMO 的 133 点 Float32Array 也走这条）
      const count = Math.floor(src.length / 3);
      for (let i = 0; i < count && i < COCO17.length; i++) {
        const p = toPoint([src[i * 3], src[i * 3 + 1], src[i * 3 + 2]]);
        if (p) out[COCO17[i]] = p;
      }
      return out;
    }
    if (typeof src[0] === 'object') {
      const named = src[0] != null && typeof src[0] === 'object' && 'name' in src[0];
      src.forEach(function (v, i) {
        if (!v || typeof v !== 'object') return;
        const key = named ? canonicalName(v.name) : (i < COCO17.length ? COCO17[i] : null);
        if (!key) return;
        const p = toPoint(v);
        if (p) out[key] = p;
      });
      return out;
    }
    return out;
  }

  if (typeof src === 'object') {
    for (const k of Object.keys(src)) {
      const key = canonicalName(k);
      if (!key) continue;
      const p = toPoint(src[k]);
      if (p) out[key] = p;
    }
  }
  return out;
}

/** 取单点；点不存在或坐标非法返回 null（不做置信度过滤，由调用方判断） */
export function pick(points, name) {
  if (!points) return null;
  return points[name] || null;
}
