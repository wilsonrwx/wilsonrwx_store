/* 救生员和裁判的 AI 助手 · 技术验证 DEMO（V0.3 · 方框 + 骨骼点 + 蛙泳分段）
 * 全前端实现：浏览器内解码视频帧 → YOLOv8n-pose 的人体检测头逐帧检出所有人体框
 * （多人多框），再对每个框跑整身 133 点姿态，方框与骨骼点叠加绘制、各自可开关。
 * 水下时长沿用 V0.2 的「整框」口径：框整体低于水面才计时。
 * 蛙泳分段是基于关键点夹角的规则型分段，只描述阶段，不作对错判定、不评分。
 */
(function () {
  'use strict';

  // 浏览器资源前缀：本地从根目录加载时为 '/'；线上通过静态资源挂载加载时为
  // '/_assets/<version>/'。由脚本自身 URL 推导，避免部署时改写业务代码。
  var ASSET_BASE = (function () {
    try {
      var s = document.currentScript;
      if (s && s.src) return new URL('.', s.src).pathname;
    } catch (e) {}
    return '/';
  })();
  window.__ASSET_BASE__ = ASSET_BASE;

  // ---------------------------------------------------------------- 常量
  var COCO_SKELETON = [
    [0, 1], [0, 2], [1, 3], [2, 4],           // 头部
    [5, 6], [5, 7], [7, 9], [6, 8], [8, 10],  // 上肢
    [5, 11], [6, 12], [11, 12],               // 躯干
    [11, 13], [13, 15], [12, 14], [14, 16]    // 下肢
  ];
  var NUM_KPT = 17;         // COCO-17 人体骨架（绘制用）
  // V0.374：骨骼统一为一套「左蓝 / 右黄」分色，中轴线与跨侧连线用中性浅色。
  // 索引语义来自模型关键点自带的左右标签，翻转 TTA 已在 swapIndex() 中换回解剖左右，
  // 因此这里按索引判定，不按画面左右。
  var BONE_LEFT = '#2F6BFF';
  var BONE_RIGHT = '#FFD400';
  var BONE_MID = '#DCE3F0';
  // 与 COCO_SKELETON 逐条对应：L 左 / R 右 / M 中性（头部、肩-肩、髋-髋等跨侧连线）
  var COCO_EDGE_SIDE = ['M', 'M', 'M', 'M', 'M', 'L', 'L', 'R', 'R', 'L', 'R', 'M', 'L', 'L', 'R', 'R'];
  // V0.374：绘制专用门槛（不改推理与入库口径，判定阈值仍是 KPT_SCORE_MIN）。
  // 低于该分或落在人体框外的点不画，避免低分点、背景误检在人体外闪烁。
  // V0.397：0.5 → 0.3，与入库门槛对齐；水下低置信度的手/脚点因此可以画出来。
  var DRAW_KPT_MIN = 0.3;
  var DRAW_BOX_PAD = 0.12;  // 关键点允许超出人体框的比例（手/脚自然外伸）

  /** 关键点所属侧：0 鼻/1-4 头部点与面部点中性；5/7/9/11/13/15 与足 17-19、左手 39-59 为左；
   *  6/8/10/12/14/16 与足 20-22、右手 60-80 为右。 */
  function kptSide(idx) {
    if (idx >= 0 && idx <= 4) return 'M';
    if (idx === 5 || idx === 7 || idx === 9 || idx === 11 || idx === 13 || idx === 15) return 'L';
    if (idx === 6 || idx === 8 || idx === 10 || idx === 12 || idx === 14 || idx === 16) return 'R';
    if (idx >= 17 && idx <= 19) return 'L';
    if (idx >= 20 && idx <= 22) return 'R';
    if (idx >= 23 && idx <= 38) return 'M';
    if (idx >= 39 && idx <= 59) return 'L';
    if (idx >= 60 && idx <= 80) return 'R';
    return 'M';
  }
  function sideColor(side) {
    return side === 'L' ? BONE_LEFT : (side === 'R' ? BONE_RIGHT : BONE_MID);
  }
  var NUM_WHOLE = 133;      // RTMW-m 模型输出点数（仅推理侧使用，入库已裁剪为 KPT_TOTAL）
  var KPT_SCORE_MIN = 0.3;
  var DET_SCORE_MIN = 0.35;
  var DET_SCORE_FALLBACK = 0.22;  // 首轮没检到人时放宽再试（水下/逆光/远景）
  var DET_SIZE = 640;
  var POSE_W = 192;
  var POSE_H = 256;
  var HAND_SIZE = 256;      // 手部二次回归输入边长
  var HAND_SCORE_MIN = 0.25;
  var MAX_FRAMES = 900;     // 逐帧推理最低预算：短片按原生帧率跑满，长片再按比例降采样
  var FRAME_BUDGET_MAX = 3600; // 按视频长度动态放开的硬上限（约 120s@30fps / 60s@60fps）
  var NATIVE_FPS_CAP = 120; // 原生帧率上限，高于 120fps 仍按 120fps 抽
  var DET_INTERVAL = 6;     // 每 N 帧做一次人体检测，中间帧用插值跟踪框
  var FLIP_TTA = true;      // 水平翻转测试时增强，两份结果按置信度加权平均
  var POSE_MAX_PERSONS = 4; // 每帧最多对几个框跑姿态（框仍全部绘制）
  var POSE_MIN_MEAN = 0.22; // 整身点平均置信度下限，低于此值该人只画框不画点
  var SEEK_TIMEOUT = 15000;
  var SEEK_TOL = 0.035;     // seek 后允许的时间偏差（约 1 帧@30fps），超过则重试/判失败
  var MAX_INTERP_GAP = 12;  // 两个检测锚点最多相隔 2 个检测周期才允许插值，否则该段无框
  var POSE_ACCEPT = 0.40;   // 裁剪框路径的平均置信度门槛：错框也能勉强过 0.30，故要求更高
  var FULL_FRAME_MIN = 0.35;// 整幅画面兜底姿态的最低平均置信度（低了宁可空着）
  var DET_RECHECK_SCORE = 0.45; // 主方向最高检测分低于此值/无框时，旋转画面复核一次

  // ---- 水下时长：水面线与头部三态判定
  // 骨骼点本身不含水面信息，必须用一条标定水面线作参照，再判断头部与水线的关系。
  var WATER_BAND_FRAC = 0.03;      // 自校正搜索带：水线上下各 3% 画面高度
  var WATER_MEDIAN_WIN = 0.3;      // 水位线时间中值滤波窗口（秒）
  var WATER_UNCERT_MAX_SEC = 1.0;  // 连续不确定超过约 1s：该段按中断处理并标记不可靠
  var WATER_MIN_RUN = 5;           // 状态切换最短持续帧数（迟滞）
  var WATER_LONG_SEG_SEC = 20;     // 单次水下段超过该值做视觉标记（只标记，不下结论）
  var CALIB_KEY = 'lifeguard-water-calib-v1';
  var WATER_TRI_BAND = 0.012;      // 三态判定的边界带半宽：水线上下各 1.2% 画面高（吸收波浪）

  // ---- 自动水面识别：在逐帧 8 带边缘剖面上做「斜率 × 位置」的全局搜索
  // 水线可以斜置，所以不能只找一条水平边缘；对每个候选斜率把 8 个横向带按坡度错位后
  // 逐行累加边缘强度，取全片最稳定的一条。判据见 autoDetectWater，任一不达标即判“识别不出水面”。
  var AUTO_SLOPE_MAX = 0.30;       // 候选坡度上限：整幅画面宽度内 y 的最大变化（归一化）
  var AUTO_SLOPE_STEP = 0.02;
  var AUTO_MIN_SUPPORT = 0.55;     // 至少 55% 的帧要能独立看到这条边
  var AUTO_MIN_PEAK = 9;           // 线上平均边缘强度（0–255 梯度）下限
  var AUTO_MIN_CONTRAST = 3.5;     // 峰值相对整行均值的突出程度下限
  var AUTO_MAX_JITTER = 0.035;     // 逐帧水线位置抖动（占画面高）上限
  var AUTO_EDGE_MARGIN = 0.08;     // 水线不能贴画面上下边缘（避免黑边/字幕条误检）

  // ---- 池底机位：水位面（水平面）在画面中的成像是一个区域
  // 平面区域有两种可见形态：
  //   closed 闭合轮廓 —— 理想俯仰角下水面窗口完整落在画幅内（近似圆/椭圆）
  //   open   开放边界 —— 水面延伸到画幅之外（池底机位常见），成像为一条横贯画面的
  //                      弯曲边界，边界上方（画幅上缘以内）都是水面区域
  // 判定语义：头部落在水面区域内 = 水面之上；区域外 = 水中。
  // 闭合轮廓时与侧视相反；开放边界（水面区域向上延伸到画幅外）时与侧视同向——
  // 边界上方都是水面，头部低于边界即水中。
  var PLANE_GW = 64;               // 逐帧平面边缘网格宽（归一化 u）
  var PLANE_GH = 48;               // 逐帧平面边缘网格高（归一化 v）
  var PLANE_BAND = 0.020;          // 边界带半宽（占画面高）：水面是区域不是线，近水面时头部与
                                   // 边界的距离常小于边界本身的抖动，只有明显离开才判“水面之上”
  var AUTO_PLANE_MIN_SUPPORT = 0.55;   // 至少 55% 的帧能独立看到这段边界
  var AUTO_PLANE_MIN_PEAK = 6;         // 边界平均边缘强度下限（灰度梯度）
  var AUTO_PLANE_MIN_CONTRAST = 6;     // 区域内/外亮度差下限（灰度级）
  var AUTO_PLANE_MAX_JITTER = 0.065;   // 逐帧边界位置抖动（占画面高）上限
  var AUTO_PLANE_MIN_SECTORS = 5;      // 8 个角度/横向扇区里至少几个有边界
  var AUTO_PLANE_MARGIN = 0.03;        // 区域不能贴画幅边缘
  var PLANE_MAX_SHIFT = 0.08;          // 自动逐帧校正的最大垂直偏移（占画面高）
  var PLANE_CLOSED_MIN_AREA = 0.02;
  var PLANE_CLOSED_MAX_AREA = 0.85;

  // 模型输出仍是 COCO-WholeBody 133 点：0-16 人体，17-22 足部，
  // 23-90 面部（iBUG 68），91-111 左手，112-132 右手。
  // V0.282 起只保留 16 个面部点入库：0-16 人体、17-22 足部、23-38 面部、39-80 双手。
  var KPT_TOTAL = 81;
  var FACE_KEEP_IBUG = [36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 60, 62, 64, 66];
  var FACE_ORIG_BASE = 23;   // 133 点布局中的面部起点
  var FACE_BASE = 23;        // 精简布局中的面部起点
  var HAND_BASE = [39, 60];  // 精简布局中的左右手起点
  var HAND_TIPS = [4, 12, 20];  // 拇指尖 / 中指尖 / 小指尖
  var FOOT_PTS = [17, 18, 19, 20, 21, 22]; // 足部 6 点：左右大/小趾 + 左右足跟

  // ---- V0.355 口部提示（课评辅助，只描述现象，不参与判错，不改判定阈值）
  // 数据来自已有的 16 个面部点，不新增模型、不改 IndexedDB 布局：
  //   内唇 4 点 iBUG 60/64（左右内唇角）+ 62（上唇内）+ 66（下唇内）→ 精简布局索引 35/37/36/38
  //   双眼外眼角 iBUG 36/45 → 索引 23/32，作为脸宽（眼距）基准
  // 口径：内唇上下点相对「两内眼角连线」的法向距离 / 两内眼角距离；只在近景且 6 个点置信度都够时输出。
  // 不插值补点、不做跨帧猜测：直接使用每帧真实推理结果，丢点帧即中断区间。
  var MOUTH_CORNERS = [35, 37];      // iBUG 60/64
  var MOUTH_UPPER = 36;              // iBUG 62
  var MOUTH_LOWER = 38;              // iBUG 66
  var MOUTH_EYES = [23, 32];         // iBUG 36/45
  var MOUTH_SCORE_MIN = 0.35;        // 内唇 4 点 + 双眼外角的最低置信度
  var MOUTH_FACE_MIN_PX = 56;        // 眼距下限（视频原始像素）：低于此视为远机位，不提示
  var MOUTH_FACE_MIN_RATIO = 0.03;   // 眼距下限占画面宽比例，防止 4K 远景被当成近景
  var MOUTH_OPEN_RATIO = 0.18;       // 张口判定：内唇法向开度 / 嘴宽
  var MOUTH_MIN_SEC = 0.12;          // 单段最短时长，过滤单帧抖动（不做形态学补段）
  var MOUTH_COLOR = '#12B5A5';

  var MODEL_DET = ASSET_BASE + 'assets/models/yolov8n-pose.onnx';
  var MODEL_POSE = ASSET_BASE + 'assets/models/rtmw-m-256.onnx';
  var MODEL_HAND = ASSET_BASE + 'assets/models/rtmpose-hand5.onnx';
  var MODEL_BYTES = { det: 13484153, pose: 62376212, hand: 55080248 };

  // V0.403：全部视频上传入口统一使用这一处上限（原 200MB → 400MB）。
  // 覆盖：标准动作库 / 正确动作 / 待判视频 / 犯规动作 / 球类，以及进度比对的
  // 官方教案视频与学员记录视频。数值只在这里维护，提示文案引用同一组常量。
  var VIDEO_MAX_MB = 400;
  var VIDEO_MAX_BYTES = VIDEO_MAX_MB * 1024 * 1024;

  // ---------------------------------------------------------------- 状态
  var items = [];          // 视频对象数组（按上传时间倒序）——培训 → 待判视频
  // V0.399：裁判辅助 → 犯规动作 的独立集合。与待判视频只有识别与绘制共用，
  // 记录各自一套（含独立 id），上传与删除互不影响。
  var refItems = [];
  var activeId = null;     // 当前播放的视频
  var queue = [];          // 待识别队列（串行）
  var running = false;
  var engine = null;       // { det, pose }
  var enginePromise = null;
  var seq = 0;
  var lastDetCount = 0;    // 最近一次人体检测的候选数（NMS 后），仅用于多人提示

  // ---- V0.4 状态
  var standards = [];      // 标准动作（用户上传并标注）——培训 → 标准动作库
  // V0.398：裁判辅助 → 正确动作 的独立集合。两者只有识别与绘制共用，
  // 视频内容、列表与删除互不影响；历史记录全部留在 standards，这里从空开始。
  var refStandards = [];
  var curTab = 'judge';    // judge | std
  var activeStdId = null;  // 标准编辑器当前打开的标准
  var stdEdit = null;      // { phases: {entry:{s,e},...}, viewMode }
  var pendingKind = 'judge'; // 下一次选择文件的入库位置
  var pendingDrownCat = '';  // V0.371：选择文件时所在溺水分类（正确/错误）
  var pendingDrownMedium = ''; // 水上 / 水下；原溺水页与标准库为空
  var stdLastTime = -1;
  var stdLastCW = 0, stdLastCH = 0;
  var stdOverlayBox = { w: 0, h: 0, dpr: 1, left: 0, top: 0 };

  // 标准动作的四段：名称沿用产品口径，括号内为 V0.3 分段
  var STD_PHASES = [
    { key: 'entry', name: '入水与前伸', v3: 1, color: '#325DE6' },
    { key: 'out', name: '抱水与推水', v3: 2, color: '#2E9E6B' },
    { key: 'in', name: '收手收腿', v3: 3, color: '#C77A00' },
    { key: 'kick', name: '蹬夹与滑行', v3: 4, color: '#8A4FD8' }
  ];

  // 蝶泳四段（规则库表 4 已登记 phase 枚举；判定规则仍为 draft / shadow，未完成校准）
  var FLY_PHASES = [
    { key: 'entry', name: '入水与第一次打腿', color: '#325DE6' },
    { key: 'pull', name: '抱水与推水', color: '#2E9E6B' },
    { key: 'exit', name: '出水与第二次打腿', color: '#C77A00' },
    { key: 'recovery', name: '空中移臂', color: '#8A4FD8' }
  ];

  // 自由泳六段（规则库表 1：entry / catch / pull / push / exit / recovery 均已登记）
  var FREE_PHASES = [
    { key: 'entry', name: '入水', color: '#325DE6' },
    { key: 'catch', name: '抓水', color: '#2E9E6B' },
    { key: 'pull', name: '抱水', color: '#C77A00' },
    { key: 'push', name: '推水', color: '#8A4FD8' },
    { key: 'exit', name: '出水', color: '#B54708' },
    { key: 'recovery', name: '移臂', color: '#0E7490' }
  ];

  // 仰泳六段（规则库表 4 于 V0.304 整体登记；判定规则仍为 draft / shadow，未完成校准）
  var BACK_PHASES = [
    { key: 'entry', name: '入水', color: '#325DE6' },
    { key: 'catch', name: '抓水', color: '#2E9E6B' },
    { key: 'pull', name: '抱水', color: '#C77A00' },
    { key: 'push', name: '推水', color: '#8A4FD8' },
    { key: 'exit', name: '出水', color: '#B54708' },
    { key: 'recovery', name: '移臂', color: '#0E7490' }
  ];

  function phasesOf(stroke) {
    if (stroke === 'fly') return FLY_PHASES;
    if (stroke === 'free') return FREE_PHASES;
    if (stroke === 'back') return BACK_PHASES;
    return STD_PHASES;
  }

  // 历史轨迹分区兜底（旧记录 res.phases 仍是蛙泳四段编号）
  var GENERIC_PHASES = [
    { key: 'entry', name: '第 1 段', color: '#325DE6' },
    { key: 'out', name: '第 2 段', color: '#2E9E6B' },
    { key: 'in', name: '第 3 段', color: '#C77A00' },
    { key: 'kick', name: '第 4 段', color: '#8A4FD8' }
  ];

  // ---------------------------------------------------------------- 阶段配置表
  // 文档：桌面 CR/03_PRD/表格/<泳姿>阶段配置表.xlsx（同步进站点 assets/spec-tables）
  // 五张表各自读、各自校验：哪张失败就只回退该泳姿，并在页面常驻点名提示。
  var PHASE_TABLE_FILES = {
    breast: '蛙泳阶段配置表.xlsx',
    fly: '蝶泳阶段配置表.xlsx',
    free: '自由泳阶段配置表.xlsx',
    back: '仰泳阶段配置表.xlsx',
    drown: '溺水阶段配置表.xlsx'
  };
  var PHASE_TABLE_LABEL = {
    breast: '蛙泳阶段配置表', fly: '蝶泳阶段配置表', free: '自由泳阶段配置表',
    back: '仰泳阶段配置表', drown: '溺水阶段配置表'
  };
  // 溺水默认参数：表读取失败时兜底；20 秒同时来自规范表4 DW-SUBM-001 与 V0.282 代码
  var DROWN_DEFAULT = {
    judgeMode: 'head_below_line',
    minHoldSec: 20,
    minStateSec: 2,
    timerStart: 'first_frame_below_line',
    timerInterrupt: 'above_line_or_water_lost_or_body_lost',
    states: ['normal', 'treading', 'struggling', 'sinking', 'submerged_static', 'recovering'],
    alertBadge: true,
    alertLeadSec: 0,
    version: 'V0.302'
  };

  // ---- V0.290 阶段配置：站点副本 + 本机覆写（IndexedDB）两级来源
  // 优先级：本机覆写 > 站点副本 assets/spec-tables/。
  // 本机覆写只影响当前浏览器，换设备/换浏览器看到的是站点副本；清除覆写即还原站点副本。
  // 启动读一次；本地「更新表格」先调 dev_server 同步接口，再带时间戳重读并立即应用（不刷新）。
  var PHASE_CFG = {
    loaded: false,
    loading: false,
    readAt: 0,
    sig: '',
    sources: {},          // 每张表本次实际来源：override | site
    notice: '',           // 一次性提示（如已清除本机覆写）
    strokes: {
      breast: { ok: false, reason: '', version: '', warnings: [] },
      fly: { ok: false, reason: '', version: '', warnings: [] },
      free: { ok: false, reason: '', version: '', warnings: [] },
      back: { ok: false, reason: '', version: '', warnings: [] }
    },
    drown: { ok: false, reason: '', cfg: DROWN_DEFAULT, version: '' },
    freeBackUnmapped: false,
    failures: [],
    warnings: []
  };

  function phaseCfgBanner(text, level) {
    var el = $('phaseCfgBanner');
    if (!el) { if (text) showBanner(text); return; }
    var txt = $('phaseCfgText');
    if (txt) txt.textContent = text;
    else el.textContent = text;
    el.className = 'banner banner-config' +
      (level === 'ok' ? ' is-ok' : level === 'warn' ? ' is-warn' : ' is-off');
    el.hidden = false;
    bindPhaseCfgReload();
  }

  // ---- 本机覆写（A）：IndexedDB 持久化五张表的解析结果，优先级高于站点副本
  var PHASE_OVERRIDE_DB = 'lifeguard-phase-override-v1';
  var PHASE_OVERRIDE_STORE = 'snapshots';
  var PHASE_OVERRIDE_KEY = 'phase-tables';
  var PHASE_OVERRIDE_MAX_BYTES = 2 * 1024 * 1024;
  var PHASE_OVERRIDE = { active: false, savedAt: 0, files: null, count: 0, error: '' };
  var PHASE_NAME_TO_KEY = {};
  Object.keys(PHASE_TABLE_FILES).forEach(function (k) { PHASE_NAME_TO_KEY[PHASE_TABLE_FILES[k]] = k; });

  function phaseOverrideAvailable() { return typeof indexedDB !== 'undefined'; }

  function phaseOverrideOpen() {
    return new Promise(function (resolve, reject) {
      if (!phaseOverrideAvailable()) { reject(new Error('当前浏览器不支持 IndexedDB')); return; }
      var req;
      try { req = indexedDB.open(PHASE_OVERRIDE_DB, 1); }
      catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(PHASE_OVERRIDE_STORE)) db.createObjectStore(PHASE_OVERRIDE_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IndexedDB 打开失败')); };
    });
  }

  function phaseOverrideRead() {
    return phaseOverrideOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHASE_OVERRIDE_STORE, 'readonly');
        var req = tx.objectStore(PHASE_OVERRIDE_STORE).get(PHASE_OVERRIDE_KEY);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error || new Error('IndexedDB 读取失败')); };
      }).finally(function () { db.close(); });
    });
  }

  function phaseOverrideWrite(payload) {
    var text = JSON.stringify(payload);
    if (text.length > PHASE_OVERRIDE_MAX_BYTES) {
      return Promise.reject(new Error('覆写数据 ' + Math.round(text.length / 1024) +
        ' KB，超过 ' + Math.round(PHASE_OVERRIDE_MAX_BYTES / 1024) + ' KB 上限'));
    }
    return phaseOverrideOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHASE_OVERRIDE_STORE, 'readwrite');
        tx.objectStore(PHASE_OVERRIDE_STORE).put(payload, PHASE_OVERRIDE_KEY);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB 写入失败')); };
        tx.onabort = function () { reject(tx.error || new Error('IndexedDB 写入被中止')); };
      }).finally(function () { db.close(); });
    });
  }

  function phaseOverrideDelete() {
    return phaseOverrideOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHASE_OVERRIDE_STORE, 'readwrite');
        tx.objectStore(PHASE_OVERRIDE_STORE).delete(PHASE_OVERRIDE_KEY);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { reject(tx.error || new Error('IndexedDB 删除失败')); };
      }).finally(function () { db.close(); });
    });
  }

  // 读取持久化覆写；只接受包含合法 rows 数组的记录
  function phaseOverrideLoad() {
    if (!phaseOverrideAvailable()) {
      PHASE_OVERRIDE.error = '当前浏览器不支持 IndexedDB';
      return Promise.resolve(false);
    }
    return phaseOverrideRead().then(function (rec) {
      var files = {};
      if (rec && rec.files) {
        Object.keys(rec.files).forEach(function (n) {
          var it = rec.files[n];
          if (it && Array.isArray(it.rows) && it.rows.length) files[n] = it;
        });
      }
      var count = Object.keys(files).length;
      if (!count) {
        PHASE_OVERRIDE = { active: false, savedAt: 0, files: null, count: 0, error: '' };
        return false;
      }
      PHASE_OVERRIDE = {
        active: true, savedAt: Number(rec.savedAt) || 0, files: files, count: count, error: ''
      };
      return true;
    }).catch(function (e) {
      PHASE_OVERRIDE = { active: false, savedAt: 0, files: null, count: 0,
        error: (e && e.message) || String(e) };
      return false;
    });
  }

  function phaseOverrideRows(name) {
    if (!PHASE_OVERRIDE.active || !PHASE_OVERRIDE.files) return null;
    var it = PHASE_OVERRIDE.files[name];
    return it && Array.isArray(it.rows) ? it.rows : null;
  }

  function updatePhaseCfgOverrideButtons() {
    var clear = $('phaseCfgClear');
    if (clear) clear.hidden = !PHASE_OVERRIDE.active;
    var pick = $('phaseCfgPick');
    if (pick) pick.disabled = !!PHASE_CFG.loading;
  }

  // 「更新表格」「选用本地文件」「清除覆写」三个入口只绑定一次
  function bindPhaseCfgReload() {
    var btn = $('phaseCfgReload');
    if (btn && btn.getAttribute('data-bound') !== '1') {
      btn.setAttribute('data-bound', '1');
      btn.addEventListener('click', function () { onPhaseCfgReloadClick(); });
    }
    var pick = $('phaseCfgPick'), input = $('phaseCfgFiles');
    if (pick && input && pick.getAttribute('data-bound') !== '1') {
      pick.setAttribute('data-bound', '1');
      pick.addEventListener('click', function () { input.value = ''; input.click(); });
      input.addEventListener('change', function () {
        onPhaseCfgFilesPicked(input.files);
      });
    }
    var clear = $('phaseCfgClear');
    if (clear && clear.getAttribute('data-bound') !== '1') {
      clear.setAttribute('data-bound', '1');
      clear.addEventListener('click', function () { onPhaseCfgClearClick(); });
    }
    updatePhaseCfgOverrideButtons();
  }

  function phaseCfgIsLocal() {
    var h = (location.hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  /**
   * 「更新表格」：
   * - 本地：先调 dev_server 的 POST /sync-phase-tables（复制桌面五张表+校验+manifest），
   *   成功后再带时间戳重读；接口不存在/失败则退回纯重读，不阻塞、不报错。
   * - 非本地：不尝试同步，只按当前来源（本机覆写优先）重读。
   */
  async function onPhaseCfgReloadClick() {
    var btn = $('phaseCfgReload');
    if (PHASE_CFG.loading) return;
    if (!phaseCfgIsLocal()) {
      refreshPhaseConfig(true);
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '同步并更新中…'; }
    phaseCfgBanner(PHASE_OVERRIDE.active
      ? '阶段配置：正在同步桌面五张表；本机覆写仍在生效，同步后仍优先使用覆写…'
      : '阶段配置：正在同步桌面五张表并重新读取…', 'off');
    var synced = false;
    try {
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 2500) : null;
      var r = await fetch('/sync-phase-tables', {
        method: 'POST', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined
      });
      if (timer) clearTimeout(timer);
      if (r.ok) {
        var j = await r.json();
        synced = !!(j && j.ok);
      }
    } catch (e) {
      synced = false;
    }
    if (!synced) console.info('[阶段配置] 本地同步接口不可用，直接重读站点副本');
    if (btn) { btn.disabled = false; }
    refreshPhaseConfig(true);
  }

  // 校验本地选中的 xlsx：解析 + 结构校验（蛙泳还要跑阈值校验），通过才允许写入覆写
  function validatePhaseOverrideRows(key, rows) {
    if (key === 'drown') {
      var cfg = parseDrownTable(rows);
      return { version: cfg.version || '' };
    }
    var tb = parseStrokeTable(key, rows);
    applyStrokeTable(key, tb);
    return { version: tb.version || '' };
  }

  /** A. 选用本地文件：解析五张阶段配置表 → 校验 → 写入 IndexedDB → 立即生效 */
  async function onPhaseCfgFilesPicked(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length || PHASE_CFG.loading) return;
    var recognized = [], ignored = [];
    files.forEach(function (f) {
      if (PHASE_NAME_TO_KEY[f.name]) recognized.push(f);
      else ignored.push(f.name);
    });
    if (!recognized.length) {
      phaseCfgBanner('阶段配置：未识别到阶段配置表（需要蛙泳/蝶泳/自由泳/仰泳/溺水五张 xlsx 中的任意一张）', 'warn');
      return;
    }
    var pick = $('phaseCfgPick');
    if (pick) { pick.disabled = true; pick.textContent = '解析中…'; }
    var payloadFiles = {};
    var errors = [];
    for (var i = 0; i < recognized.length; i++) {
      var f = recognized[i];
      try {
        if (typeof window.SpecTables === 'undefined' || typeof window.SpecTables.parseBuffer !== 'function') {
          throw new Error('表格解析器未加载');
        }
        var buf = await f.arrayBuffer();
        var rows = await window.SpecTables.parseBuffer(buf);
        var key = PHASE_NAME_TO_KEY[f.name];
        var meta = validatePhaseOverrideRows(key, rows);
        payloadFiles[f.name] = { rows: rows, bytes: buf.byteLength, version: meta.version || '' };
      } catch (e) {
        errors.push(f.name + '：' + ((e && e.message) || String(e)));
      }
    }
    if (pick) { pick.disabled = false; pick.textContent = '选用本地文件'; }

    if (!Object.keys(payloadFiles).length) {
      // 校验失败：把界面恢复到当前来源，避免出现“名字变了但没保存”的错觉
      await refreshPhaseConfig(true);
      phaseCfgBanner('阶段配置：本地文件校验失败，未写入覆写，继续使用' +
        (PHASE_OVERRIDE.active ? '上次覆写' : '站点副本') + ' — ' + errors.join('；'), 'warn');
      return;
    }
    var savedAt = Date.now();
    try {
      await phaseOverrideWrite({ savedAt: savedAt, files: payloadFiles });
    } catch (e) {
      // 写入失败：明确说明并退回站点副本（同时尽力删除旧覆写，避免下次刷新又回来）
      try { await phaseOverrideDelete(); } catch (e2) { /* noop */ }
      PHASE_OVERRIDE = { active: false, savedAt: 0, files: null, count: 0, error: (e && e.message) || String(e) };
      await refreshPhaseConfig(true);
      phaseCfgBanner('阶段配置：本机覆写写入失败（' + PHASE_OVERRIDE.error +
        '），已继续使用站点副本' + (errors.length ? '；未写入：' + errors.join('；') : ''), 'warn');
      return;
    }
    PHASE_OVERRIDE = {
      active: true, savedAt: savedAt, files: payloadFiles,
      count: Object.keys(payloadFiles).length, error: ''
    };
    PHASE_CFG.notice = '本次选用 ' + PHASE_OVERRIDE.count + '/5 张本地表' +
      (errors.length ? '；未写入：' + errors.join('；') : '') +
      (ignored.length ? '；已忽略非阶段配置表：' + ignored.join('、') : '');
    // 规范表格页签同步展示本次选中的文件
    try { if (window.SpecTables && window.SpecTables.loadLocalFiles) window.SpecTables.loadLocalFiles(recognized); } catch (e3) { /* noop */ }
    await refreshPhaseConfig(true);
    PHASE_CFG.notice = '';
  }

  /** A. 清除覆写：删除 IndexedDB 记录并还原站点副本 */
  async function onPhaseCfgClearClick() {
    if (!PHASE_OVERRIDE.active || PHASE_CFG.loading) return;
    var clear = $('phaseCfgClear');
    if (clear) { clear.disabled = true; clear.textContent = '清除中…'; }
    try {
      await phaseOverrideDelete();
    } catch (e) {
      if (clear) { clear.disabled = false; clear.textContent = '清除覆写'; }
      phaseCfgBanner('阶段配置：清除本机覆写失败（' + ((e && e.message) || String(e)) +
        '），仍使用本机覆写', 'warn');
      return;
    }
    PHASE_OVERRIDE = { active: false, savedAt: 0, files: null, count: 0, error: '' };
    PHASE_CFG.notice = '已清除本机覆写，已还原站点副本';
    await refreshPhaseConfig(true);
    PHASE_CFG.notice = '';
    if (clear) { clear.disabled = false; clear.textContent = '清除覆写'; }
  }

  function phaseCfgCell(row, col) {
    if (!row || !col) return '';
    var v = row[col.i];
    return v == null ? '' : String(v).trim();
  }

  function phaseCfgHeader(rows, need) {
    var hdr = -1;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i] || [];
      var hit = 0;
      need.forEach(function (h) { if (r.indexOf(h) >= 0) hit++; });
      if (hit === need.length) { hdr = i; break; }
    }
    if (hdr < 0) throw new Error('未找到表头（需要 ' + need.join(' / ') + ' 列）');
    var col = {};
    (rows[hdr] || []).forEach(function (v, ci) {
      if (v != null && String(v).trim()) col[String(v).trim()] = ci;
    });
    function c(name) {
      if (col[name] == null) throw new Error('缺少列「' + name + '」');
      return { i: col[name] };
    }
    return { hdr: hdr, c: c };
  }

  // 只做结构校验与解析；数据从哪里来（内置副本/本地文件）由调用方决定。
  // V0.286：不合规的数据行不再静默跳过，也不整表丢弃——
  //   · 未知阶段键 / 缺阶段键 / 阈值填在不适用阶段：记 warning（点名行号与原因），其余行照常生效；
  //   · 缺必需阶段、键重复、缺显示名称、非数字阈值：整表失败回退，错误信息带行号。
  function parseStrokeTable(st, rows) {
    var H = phaseCfgHeader(rows, ['阶段序号', '阶段键（代码）', '显示名称']);
    var C = {
      seq: H.c('阶段序号'), key: H.c('阶段键（代码）'), name: H.c('显示名称')
    };
    var need = {
      breast: ['entry', 'out', 'in', 'kick'],
      fly: ['entry', 'pull', 'exit', 'recovery'],
      free: ['entry', 'catch', 'pull', 'push', 'exit', 'recovery'],
      back: ['entry', 'catch', 'pull', 'push', 'exit', 'recovery']
    }[st];
    var list = [];
    var warnings = [];
    var seen = {};
    for (var ri = H.hdr + 1; ri < rows.length; ri++) {
      var row = rows[ri] || [];
      var rowNo = ri + 1;
      var key = phaseCfgCell(row, C.key);
      var disp = phaseCfgCell(row, C.name);
      if (!key) {
        var hasData = row.some(function (v) { return v != null && String(v).trim() !== ''; });
        if (hasData) warnings.push('第 ' + rowNo + ' 行缺少阶段键，整行已忽略');
        continue;
      }
      if (/未接入|不适用/.test(key)) {
        list.push({ row: row, rowNo: rowNo, seqq: Number(phaseCfgCell(row, C.seq)) || 0, unmapped: true });
        continue;
      }
      if (!need) {
        warnings.push('第 ' + rowNo + ' 行「' + (disp || key) + '」阶段键 ' + key +
          ' 尚未接入（该泳姿仍用内置四段），整行已忽略');
        continue;
      }
      if (need.indexOf(key) < 0) {
        warnings.push('第 ' + rowNo + ' 行「' + (disp || key) + '」阶段键 ' + key +
          ' 未映射（支持 ' + need.join(' / ') + '），整行已忽略');
        continue;
      }
      if (!disp) throw new Error('第 ' + rowNo + ' 行阶段键「' + key + '」缺少显示名称');
      if (seen[key]) throw new Error('第 ' + rowNo + ' 行阶段键「' + key + '」重复（首次出现在第 ' + seen[key] + ' 行）');
      seen[key] = rowNo;
      list.push({ key: key, seq: Number(phaseCfgCell(row, C.seq)), name: disp, row: row, rowNo: rowNo });
    }
    if (need) {
      var missing = need.filter(function (k) { return !seen[k]; });
      if (missing.length) throw new Error('缺少必需阶段行：' + missing.join('、'));
      list.forEach(function (p) {
        if (p.unmapped) return;
        if (!(p.seq >= 1 && p.seq <= need.length)) {
          throw new Error('第 ' + p.rowNo + ' 行阶段序号非法（应为 1–' + need.length + '）：' + p.seq);
        }
      });
    }
    return {
      rows: rows, hdr: H.hdr, list: list, warnings: warnings,
      version: tableVersion(rows, H.hdr)
    };
  }

  // 读取表内「生效版本」列（没有该列则返回空字符串）
  function tableVersion(rows, hdr) {
    var i = (rows[hdr] || []).indexOf('生效版本');
    if (i < 0) return '';
    for (var r = hdr + 1; r < rows.length; r++) {
      var v = phaseCfgCell(rows[r], { i: i });
      if (v) return v;
    }
    return '';
  }

  // 蝶泳判错专用阈值（V0.303）：从《蝶泳阶段配置表》的专用「阈值_」列读取；
  // 列缺失、为空或非数字时回退下列初值（与改造前代码常量一致）。
  var FLY_CFG_DEF = { pullTiming: 0.25, kickOffset: 0.20, legGap: 0.50, kneeDiff: 15 };
  var FLY_CFG_TH = { pullTiming: 0.25, kickOffset: 0.20, legGap: 0.50, kneeDiff: 15 };
  var FLY_CFG_COLS = {
    pullTiming: '阈值_抬头峰值偏移_秒',
    kickOffset: '阈值_二次打腿偏移_秒',
    legGap: '阈值_内踝间距_肩宽',
    kneeDiff: '阈值_左右膝角差_度'
  };

  // ---- 自由泳 / 仰泳六段（V0.304）：阈值列沿用《阶段配置表》的 11 个「阈值_」列，
  // 但按规范表 4/表 5 的规则映射逐阶段读取（同一列在不同阶段的含义由备注逐行声明）。
  // 表缺列 / 单元格为空时回退规范初值；非数字按行号报错并整表回退。
  var SIX_COL = {
    minRun: '阈值_最短段帧数',
    glideArm: '阈值_滑行肘角下限',
    glideGap: '阈值_滑行腕距上限',
    outGap: '阈值_外划腕距下限',
    inBend: '阈值_内划屈肘下限',
    kickBend: '阈值_蹬夹屈膝下限',
    upright: '阈值_直立躯干角上限',
    release: '阈值_内划回退角差',
    kickStraight: '阈值_蹬夹伸直膝角上限',
    minSeg: '阈值_最短段时长_秒',
    minUniq: '阈值_有效周期最少阶段数'
  };
  var SIX_CFG = {
    free: { cfg: {}, minRun: 3, minSeg: 0.10, minUniq: 6, ok: false },
    back: { cfg: {}, minRun: 3, minSeg: 0.10, minUniq: 6, ok: false }
  };

  // ---- V0.363 蛙泳判错阈值第三层：《蛙泳阶段配置表》的 9 个「阈值_BR-」列。
  // 优先级：标准动作标定值 → 配置表 → 内置初值（deriveThresholds）。
  // 列缺失 / 非数字 / 整表校验失败一律整表回退内置初值，不逐字段混合。
  // 表内数值照抄 V0.28x 代码常量，未标定。
  var BREAST_CFG_COLS = {
    glide: '阈值_BR-GLIDE-001',
    outLat: '阈值_BR-OUT-001',
    outDepth: '阈值_BR-OUT-002',
    outElbow: '阈值_BR-OUT-002_肘角',
    inReach: '阈值_BR-IN-001',
    inPitch: '阈值_BR-IN-002',
    kickKnee: '阈值_BR-KICK-001',
    kickAsym: '阈值_BR-KICK-003',
    cyclePitch: '阈值_BR-CYCLE-001'
  };
  var BREAST_CFG_TH = { ok: false, cfg: {} };

  function sixPhaseSetOf(st) { return st === 'back' ? BACK_PHASES : FREE_PHASES; }

  // 读表：逐阶段把 11 个阈值列存进 SIX_CFG[st].cfg[phase]；阶段名同步到阶段集
  function applySixTable(st, tb, mapped) {
    var hdr = tb.rows[tb.hdr] || [];
    var ci = {};
    Object.keys(SIX_COL).forEach(function (k) { ci[k] = hdr.indexOf(SIX_COL[k]); });
    var cfg = {}, globals = {};
    mapped.forEach(function (p) { cfg[p.key] = cfg[p.key] || {}; });
    mapped.forEach(function (p) {
      Object.keys(SIX_COL).forEach(function (k) {
        if (ci[k] < 0) return;
        var raw = phaseCfgCell(p.row, { i: ci[k] });
        if (raw === '') return;
        var n = Number(raw);
        if (!isFinite(n)) {
          throw new Error('第 ' + p.rowNo + ' 行「' + SIX_COL[k] + '」不是数字：' + raw);
        }
        if (k === 'minRun' || k === 'minSeg' || k === 'minUniq') {
          if (globals[k] == null) globals[k] = n;
          return; // 全局项只进 SIX_CFG 顶层
        }
        cfg[p.key][k] = n;
      });
    });
    function first(k) {
      if (globals[k] != null) return globals[k];
      for (var i = 0; i < mapped.length; i++) {
        var v = cfg[mapped[i].key] && cfg[mapped[i].key][k];
        if (v != null && isFinite(v)) return v;
      }
      return NaN;
    }
    var ps = sixPhaseSetOf(st);
    ps.forEach(function (p) {
      var hit = mapped.filter(function (x) { return x.key === p.key; })[0];
      if (hit) p.name = hit.name;
    });
    SIX_CFG[st] = {
      cfg: cfg,
      minRun: isFinite(first('minRun')) ? first('minRun') : SIX_CFG[st].minRun,
      minSeg: isFinite(first('minSeg')) ? first('minSeg') : SIX_CFG[st].minSeg,
      minUniq: isFinite(first('minUniq')) ? first('minUniq') : SIX_CFG[st].minUniq,
      ok: true
    };
  }

  function applyStrokeTable(st, tb) {
    var C = {
      minRun: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_最短段帧数') },
      glideArm: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_滑行肘角下限') },
      glideGap: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_滑行腕距上限') },
      outGap: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_外划腕距下限') },
      inBend: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_内划屈肘下限') },
      kickBend: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_蹬夹屈膝下限') },
      upright: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_直立躯干角上限') },
      release: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_内划回退角差') },
      kickStraight: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_蹬夹伸直膝角上限') },
      minSeg: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_最短段时长_秒') },
      minUniq: { i: (tb.rows[tb.hdr] || []).indexOf('阈值_有效周期最少阶段数') }
    };
    var mapped = tb.list.filter(function (p) { return !p.unmapped; });
    if (st === 'free' || st === 'back') { applySixTable(st, tb, mapped); return; }
    if (st === 'breast') {
      // 阈值按指标分列、且在相关阶段行上填写；逐列扫描所有阶段行，取第一个有效值。
      // V0.286：填在不适用阶段的阈值只记提示并跳过；非数字阈值整表回退并点名行号。
      var APPLIES = {
        minRun: null, glideArm: ['entry'], glideGap: ['entry'], outGap: ['out'],
        inBend: ['in'], kickBend: ['kick'], upright: null, release: ['in'],
        kickStraight: ['kick'], minSeg: null, minUniq: null
      };
      function fail(msg) {
        if (tb.warnings.length) msg += '；另有：' + tb.warnings.join('；');
        throw new Error(msg);
      }
      function pickThreshold(key, name) {
        var only = APPLIES[key];
        for (var ti = 0; ti < mapped.length; ti++) {
          var p = mapped[ti];
          var raw = phaseCfgCell(p.row, C[key]);
          if (raw === '') continue;
          if (only && only.indexOf(p.key) < 0) {
            tb.warnings.push('第 ' + p.rowNo + ' 行「' + name + '」不适用于「' + p.name +
              '」阶段，已忽略该单元格');
            continue;
          }
          var n = Number(raw);
          if (!isFinite(n)) fail('第 ' + p.rowNo + ' 行「' + name + '」不是数字：' + raw);
          return n;
        }
        return NaN;
      }
      var T = {
        minRun: pickThreshold('minRun', '阈值_最短段帧数'),
        glideArm: pickThreshold('glideArm', '阈值_滑行肘角下限'),
        glideGap: pickThreshold('glideGap', '阈值_滑行腕距上限'),
        outGap: pickThreshold('outGap', '阈值_外划腕距下限'),
        inBend: pickThreshold('inBend', '阈值_内划屈肘下限'),
        kickBend: pickThreshold('kickBend', '阈值_蹬夹屈膝下限'),
        upright: pickThreshold('upright', '阈值_直立躯干角上限'),
        release: pickThreshold('release', '阈值_内划回退角差'),
        kickStraight: pickThreshold('kickStraight', '阈值_蹬夹伸直膝角上限'),
        minSeg: pickThreshold('minSeg', '阈值_最短段时长_秒'),
        minUniq: pickThreshold('minUniq', '阈值_有效周期最少阶段数')
      };
      Object.keys(T).forEach(function (k) {
        if (!isFinite(T[k])) fail('阈值列缺失或为空：' + ({
          minRun: '阈值_最短段帧数', glideArm: '阈值_滑行肘角下限', glideGap: '阈值_滑行腕距上限',
          outGap: '阈值_外划腕距下限', inBend: '阈值_内划屈肘下限', kickBend: '阈值_蹬夹屈膝下限',
          upright: '阈值_直立躯干角上限', release: '阈值_内划回退角差',
          kickStraight: '阈值_蹬夹伸直膝角上限', minSeg: '阈值_最短段时长_秒',
          minUniq: '阈值_有效周期最少阶段数'
        })[k]);
      });
      // V0.363：判错阈值列（阈值_BR-…）逐列取第一个有效数字；任一列缺列 / 为空 / 非数字即整表回退。
      BREAST_CFG_TH = { ok: false, cfg: {} };
      var brHdr = tb.rows[tb.hdr] || [];
      var brCfg = {};
      Object.keys(BREAST_CFG_COLS).forEach(function (k) {
        var name = BREAST_CFG_COLS[k];
        var ci = brHdr.indexOf(name);
        if (ci < 0) fail('判错阈值列缺失：' + name);
        var hitVal = NaN;
        for (var pi = 0; pi < mapped.length; pi++) {
          var raw = phaseCfgCell(mapped[pi].row, { i: ci });
          if (raw === '') continue;
          var n = Number(raw);
          if (!isFinite(n)) fail('第 ' + mapped[pi].rowNo + ' 行「' + name + '」不是数字：' + raw);
          hitVal = n;
          break;
        }
        if (!isFinite(hitVal)) fail('判错阈值列为空：' + name);
        brCfg[k] = hitVal;
      });
      BREAST_CFG_TH = { ok: true, cfg: brCfg };
      STD_PHASES.forEach(function (p) {
        var hit = mapped.filter(function (x) { return x.key === p.key; })[0];
        if (hit) p.name = hit.name;
      });
      mapped.forEach(function (p) {
        if (p.seq >= 1 && p.seq < PHASES.length) PHASES[p.seq] = p.name;
      });
      PHASE_MIN_RUN = T.minRun; PHASE_GLIDE_ARM = T.glideArm;
      PHASE_GLIDE_GAP = T.glideGap; PHASE_OUT_GAP = T.outGap;
      PHASE_IN_BEND = T.inBend; PHASE_KICK_BEND = T.kickBend;
      PHASE_UPRIGHT_DEG = T.upright; PHASE_IN_RELEASE = T.release;
      PHASE_KICK_STRAIGHT = T.kickStraight; PHASE_MIN_SEG_SEC = T.minSeg;
      PHASE_MIN_UNIQ = T.minUniq;
      // 判错结果里的阶段名：按规则 id 前缀映射到读表后的阶段名
      var BR_PREFIX = { 'BR-GLIDE': 1, 'BR-OUT': 2, 'BR-IN': 3, 'BR-KICK': 4 };
      Object.keys(ERR_DEFS).forEach(function (id) {
        var m = /^(BR-[A-Z]+)-/.exec(id);
        if (m && BR_PREFIX[m[1]]) ERR_DEFS[id].stage = PHASES[BR_PREFIX[m[1]]];
        if (/^BR-CYCLE-/.test(id)) ERR_DEFS[id].stage = '全周期';
      });
      return;
    }
    if (st === 'fly') {
      FLY_PHASES.forEach(function (p) {
        var hit = mapped.filter(function (x) { return x.key === p.key; })[0];
        if (hit) p.name = hit.name;
      });
      // 4 个判错专用阈值列：每次读表先复位为兜底，再取第一个有效数字；缺列/空/非数字即保留兜底。
      Object.keys(FLY_CFG_DEF).forEach(function (k) { FLY_CFG_TH[k] = FLY_CFG_DEF[k]; });
      var flyHdr = tb.rows[tb.hdr] || [];
      Object.keys(FLY_CFG_COLS).forEach(function (k) {
        var ci = flyHdr.indexOf(FLY_CFG_COLS[k]);
        if (ci < 0) return;
        for (var pi = 0; pi < mapped.length; pi++) {
          var raw = phaseCfgCell(mapped[pi].row, { i: ci });
          if (raw === '') continue;
          var n = Number(raw);
          if (isFinite(n)) { FLY_CFG_TH[k] = n; break; }
        }
      });
    }
  }

  // 溺水参数表：只做结构校验与解析
  function parseDrownTable(rows) {
    var H = phaseCfgHeader(rows, ['参数键', '取值']);
    var C = { k: H.c('参数键'), v: H.c('取值'), unit: { i: (rows[H.hdr] || []).indexOf('单位') } };
    var kv = {};
    for (var ri = H.hdr + 1; ri < rows.length; ri++) {
      var k = phaseCfgCell(rows[ri], C.k);
      if (!k) continue;
      kv[k] = phaseCfgCell(rows[ri], C.v);
    }
    function num(key, def) {
      if (kv[key] == null || kv[key] === '') return def;
      var n = Number(kv[key]);
      if (!isFinite(n)) throw new Error('参数「' + key + '」不是数字：' + kv[key]);
      return n;
    }
    var cfg = {
      judgeMode: kv.judge_mode || DROWN_DEFAULT.judgeMode,
      minHoldSec: num('min_hold_sec', DROWN_DEFAULT.minHoldSec),
      minStateSec: num('min_state_sec', DROWN_DEFAULT.minStateSec),
      timerStart: kv.timer_start || DROWN_DEFAULT.timerStart,
      timerInterrupt: kv.timer_interrupt || DROWN_DEFAULT.timerInterrupt,
      states: (kv.state_enum ? kv.state_enum.split(',') : DROWN_DEFAULT.states).map(function (s) { return s.trim(); }).filter(Boolean),
      alertBadge: String(kv.alert_badge || 'yes').toLowerCase() !== 'no',
      alertLeadSec: num('alert_lead_sec', DROWN_DEFAULT.alertLeadSec),
      version: tableVersion(rows, H.hdr) || kv.config_version || DROWN_DEFAULT.version
    };
    if (['head_below_line', 'bbox_fully_underwater'].indexOf(cfg.judgeMode) < 0) {
      throw new Error('判定口径枚举不合法：' + cfg.judgeMode);
    }
    if (!(cfg.minHoldSec > 0)) throw new Error('水下持续时长阈值必须大于 0');
    if (!cfg.states.length) throw new Error('状态枚举为空');
    return cfg;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // 只对网络/超时/5xx/429 退避重试；解析或结构错误直接交回调用方
  function isRetryable(e) {
    var m = (e && e.message) || '';
    if (/请求超时|读取表格文件失败/.test(m)) return true;
    var h = /HTTP (\d+)/.exec(m);
    return !!(h && (h[1] === '429' || Number(h[1]) >= 500));
  }

  async function readTableRows(name, force, allowOverride) {
    // 本机覆写优先：命中即直接返回持久化的解析结果，不再请求站点副本
    var ov = allowOverride === false ? null : phaseOverrideRows(name);
    if (ov) return ov.map(function (r) { return r.slice(); });
    if (!window.SpecTables || typeof window.SpecTables.readRows !== 'function') {
      throw new Error('表格解析器未加载');
    }
    var last = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await window.SpecTables.readRows(name, {
          cacheBust: !!force || attempt > 0,
          timeoutMs: 6000
        });
      } catch (e) {
        last = e;
        if (!isRetryable(e) || attempt === 2) break;
        await sleep(600 * (attempt + 1) * (attempt + 1));
      }
    }
    throw last;
  }

  // 读当前来源（本机覆写优先，其次站点副本）；读不到或结构校验不过就抛错，由调用方回退该表
  async function loadStrokeConfig(st, force, allowOverride) {
    var tb = parseStrokeTable(st, await readTableRows(PHASE_TABLE_FILES[st], force, allowOverride));
    applyStrokeTable(st, tb);
    return tb;
  }

  async function loadDrownConfig(force, allowOverride) {
    return parseDrownTable(await readTableRows(PHASE_TABLE_FILES.drown, force, allowOverride));
  }

  // 单张表：先按当前来源读；若用了本机覆写但解析失败，自动改用站点副本并记提示
  async function loadStrokeWithSource(st, force) {
    var name = PHASE_TABLE_FILES[st];
    var useOverride = !!phaseOverrideRows(name);
    try {
      var tb = await loadStrokeConfig(st, force, useOverride);
      return { tb: tb, source: useOverride ? 'override' : 'site' };
    } catch (e) {
      if (!useOverride) throw e;
      PHASE_CFG.warnings.push(PHASE_TABLE_LABEL[st] + ' 本机覆写读取失败（' +
        ((e && e.message) || String(e)) + '），已改用站点副本');
      var tb2 = await loadStrokeConfig(st, force, false);
      return { tb: tb2, source: 'site' };
    }
  }

  async function loadDrownWithSource(force) {
    var name = PHASE_TABLE_FILES.drown;
    var useOverride = !!phaseOverrideRows(name);
    try {
      var cfg = await loadDrownConfig(force, useOverride);
      return { cfg: cfg, source: useOverride ? 'override' : 'site' };
    } catch (e) {
      if (!useOverride) throw e;
      PHASE_CFG.warnings.push(PHASE_TABLE_LABEL.drown + ' 本机覆写读取失败（' +
        ((e && e.message) || String(e)) + '），已改用站点副本');
      var cfg2 = await loadDrownConfig(force, false);
      return { cfg: cfg2, source: 'site' };
    }
  }

  function fmtClock(ts) {
    var d = new Date(ts || Date.now());
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  // 配置签名：表是否生效 + 五张表版本 + 阶段名 + 阈值 + 溺水参数，用于判断结果是否基于旧配置
  function phaseCfgSig() {
    var parts = ['cfg-v2'];
    ['breast', 'fly', 'free', 'back'].forEach(function (st) {
      var s = PHASE_CFG.strokes[st];
      parts.push(st + ':' + (s.ok ? 'ok' : 'default') + ':' + (s.version || ''));
    });
    var c = PHASE_CFG.drown;
    parts.push('drown:' + (c.ok ? 'ok' : 'default') + ':' + (c.cfg && c.cfg.version || ''));
    parts.push('names:' + PHASES.join(',') + '|' + FLY_PHASES.map(function (p) { return p.name; }).join(','));
    parts.push('six:' + [FREE_PHASES, BACK_PHASES].map(function (arr) {
      return arr.map(function (p) { return p.name; }).join(',');
    }).join('|'));
    parts.push('sixthr:' + ['free', 'back'].map(function (st) {
      var c = SIX_CFG[st] || {};
      return [c.minRun, c.minSeg, c.minUniq, JSON.stringify(c.cfg || {})].join(',');
    }).join('|'));
    parts.push('thr:' + [PHASE_MIN_RUN, PHASE_GLIDE_ARM, PHASE_GLIDE_GAP, PHASE_OUT_GAP,
      PHASE_IN_BEND, PHASE_KICK_BEND, PHASE_UPRIGHT_DEG, PHASE_IN_RELEASE,
      PHASE_KICK_STRAIGHT, PHASE_MIN_SEG_SEC, PHASE_MIN_UNIQ].join(','));
    // V0.363：判错阈值列纳入签名，改表后旧结果会提示「基于旧配置」
    parts.push('brthr:' + (BREAST_CFG_TH.ok ? 'ok:' + Object.keys(BREAST_CFG_COLS).map(function (k) {
      return BREAST_CFG_COLS[k] + '=' + BREAST_CFG_TH.cfg[k];
    }).join(',') : 'default'));
    var d = c.cfg || DROWN_DEFAULT;
    parts.push('drowncfg:' + [d.judgeMode, d.minHoldSec, d.minStateSec, d.alertLeadSec].join(','));
    parts.push('override:' + (PHASE_OVERRIDE.active
      ? (PHASE_OVERRIDE.savedAt + ':' + Object.keys(PHASE_OVERRIDE.files || {}).join(','))
      : 'none'));
    return parts.join('|');
  }

  function phaseCfgVerText() {
    var vs = ['breast', 'fly', 'free', 'back'].map(function (st) {
      return PHASE_CFG.strokes[st].ok ? (PHASE_CFG.strokes[st].version || '未标注版本') : '内置默认';
    });
    vs.push(PHASE_CFG.drown.ok ? (PHASE_CFG.drown.version || '未标注版本') : '内置默认');
    var uniq = vs.filter(function (v, i) { return vs.indexOf(v) === i; });
    return uniq.length === 1 ? uniq[0] : vs.join(' / ');
  }

  var PHASE_SHORT = { breast: '蛙泳', fly: '蝶泳', free: '自由泳', back: '仰泳' };

  function renderPhaseCfgBanner() {
    var okParts = [];
    var okN = 0;
    ['breast', 'fly', 'free', 'back'].forEach(function (st) {
      var s = PHASE_CFG.strokes[st];
      if (s.ok) {
        okN++;
        okParts.push(PHASE_SHORT[st] + ' ' + (s.version || '未标注版本'));
      }
    });
    if (PHASE_CFG.drown.ok) {
      okN++;
      okParts.push('溺水 ' + (PHASE_CFG.drown.version || '未标注版本'));
    }
    var when = PHASE_CFG.readAt ? ' · 读取于 ' + fmtClock(PHASE_CFG.readAt) : '';
    var warn = PHASE_CFG.warnings.length ? '；提示：' + PHASE_CFG.warnings.join('；') : '';
    var ovN = 0;
    Object.keys(PHASE_CFG.sources || {}).forEach(function (k) {
      if (PHASE_CFG.sources[k] === 'override') ovN++;
    });
    var msg, level = 'ok';
    if (ovN > 0) {
      // 本机覆写优先：状态条必须能一眼看出“这份配置不是站点副本”
      msg = '阶段配置：本机覆写 ' + ovN + '/5 · 读取于 ' +
        fmtClock(PHASE_OVERRIDE.savedAt || PHASE_CFG.readAt) + ' · 来源：本地文件';
      if (okN > 0) msg += ' · 已生效 ' + okN + '/5 · ' + okParts.join(' · ');
      else msg += ' · 五张表均未生效';
      if (PHASE_CFG.failures.length) {
        msg += '；' + PHASE_CFG.failures.join('；') + '，该表已回退内置默认';
        level = 'warn';
      }
      if (ovN < 5) msg += ' · 其余 ' + (5 - ovN) + ' 张用站点副本';
      msg += warn;
      msg += ' · 本机覆写优先于站点副本，发布的新表需点「清除覆写」后生效。';
    } else if (!PHASE_CFG.failures.length) {
      msg = '阶段配置：已生效 5/5 · ' + okParts.join(' · ') + when + warn;
      // 五张表全部生效即为绿色；提示（如未知阶段行）以文字附后，不再把状态条染成琥珀
      if (PHASE_CFG.freeBackUnmapped) {
        msg += ' · 自由泳/仰泳阶段表有未识别的阶段键行，已忽略；请检查「阶段键（代码）」。';
      }
    } else if (okN > 0) {
      msg = '阶段配置：' + okN + '/5 已生效 · ' + okParts.join(' · ') +
        '；' + PHASE_CFG.failures.join('；') + '，该表已回退内置默认' + when + warn;
      level = 'warn';
    } else {
      msg = '阶段配置：五张表均未生效，使用内置默认 — ' + PHASE_CFG.failures.join('；') + when + warn;
      level = 'warn';
    }
    if (PHASE_CFG.notice) msg += ' · ' + PHASE_CFG.notice;
    phaseCfgBanner(msg, level);
  }

  /** 启动 / 手动刷新：五张表逐张读、逐张校验、逐张回退，互不影响 */
  async function loadPhaseConfig(opts) {
    var force = !!(opts && opts.force);
    if (PHASE_CFG.loading) return;
    PHASE_CFG.loading = true;
    PHASE_CFG.failures = [];
    PHASE_CFG.warnings = [];
    PHASE_CFG.sources = {};
    var jobs = ['breast', 'fly', 'free', 'back'].map(function (st) {
      return loadStrokeWithSource(st, force).then(function (res) {
        var tb = res.tb;
        PHASE_CFG.sources[st] = res.source;
        PHASE_CFG.strokes[st] = {
          ok: true, reason: '', version: tb.version || '', warnings: tb.warnings || []
        };
        (tb.warnings || []).forEach(function (w) {
          PHASE_CFG.warnings.push(PHASE_TABLE_LABEL[st] + ' ' + w);
        });
        if (st === 'free' || st === 'back') {
          PHASE_CFG.freeBackUnmapped = tb.list.some(function (p) { return p.unmapped; });
        }
      }).catch(function (e) {
        PHASE_CFG.sources[st] = 'site';
        PHASE_CFG.strokes[st] = {
          ok: false, reason: (e && e.message) || String(e), version: '', warnings: []
        };
        // 判错阈值随整表一起回退：不在表生效时保留上一次的配置值
        if (st === 'breast') BREAST_CFG_TH = { ok: false, cfg: {} };
        PHASE_CFG.failures.push(PHASE_TABLE_LABEL[st] + '（' + PHASE_CFG.strokes[st].reason + '）');
      });
    });
    jobs.push(loadDrownWithSource(force).then(function (res) {
      var cfg = res.cfg;
      PHASE_CFG.sources.drown = res.source;
      PHASE_CFG.drown = { ok: true, reason: '', cfg: cfg, version: cfg.version || '' };
    }).catch(function (e) {
      PHASE_CFG.sources.drown = 'site';
      PHASE_CFG.drown = {
        ok: false, reason: (e && e.message) || String(e), cfg: DROWN_DEFAULT, version: ''
      };
      PHASE_CFG.failures.push(PHASE_TABLE_LABEL.drown + '（' + PHASE_CFG.drown.reason + '）');
    }));
    try {
      await Promise.all(jobs);
    } finally {
      PHASE_CFG.loading = false;
      PHASE_CFG.loaded = true;
      PHASE_CFG.readAt = Date.now();
      PHASE_CFG.sig = phaseCfgSig();
    }
    renderPhaseCfgBanner();
    if (PHASE_CFG.failures.length) console.warn('[阶段配置] 回退内置默认：', PHASE_CFG.failures.join('；'));
    applyPhaseConfigToUi();
  }

  /** 手动「更新表格」：带时间戳重读，成功后把结果立即应用到当前界面（不刷新页面） */
  function refreshPhaseConfig(manual) {
    if (PHASE_CFG.loading) return Promise.resolve();
    var btn = $('phaseCfgReload');
    if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
    if (manual) phaseCfgBanner(PHASE_OVERRIDE.active
      ? '阶段配置：本机覆写生效中，正在重读本机覆写（站点副本已忽略）…'
      : '阶段配置：正在重新读取五张表…', 'off');
    return loadPhaseConfig({ force: true }).then(function () {
      if (btn) { btn.disabled = false; btn.textContent = '更新表格'; }
      updatePhaseCfgOverrideButtons();
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = '更新表格'; }
      updatePhaseCfgOverrideButtons();
      console.warn('[阶段配置更新失败]', e && e.message);
    });
  }

  /** 配置变化后重渲染依赖阶段名/阈值的界面；已有判定结果只标注旧配置，不偷偷重算 */
  function applyPhaseConfigToUi() {
    try { render(); } catch (e) { /* noop */ }
    try {
      if (curTab === 'std' && activeStdId) {
        stdPhaseRows.dataset.stdId = '';
        renderStdEditor();
      }
    } catch (e2) { /* noop */ }
    var item = activeItem();
    if (!item) return;
    try { renderPhases(item); } catch (e3) { /* noop */ }
    try { renderJudgePanel(item); } catch (e4) { /* noop */ }
    try { renderWaterPanel(item); } catch (e5) { /* noop */ }
    if (tracePanel && !tracePanel.hidden) {
      try { showTracePanel(tracePanel, item, true); } catch (e6) { /* noop */ }
    }
    var std = (curTab === 'std' && activeStdId) ? findStd(activeStdId) : null;
    if (std && stdTracePanel && !stdTracePanel.hidden) {
      try { showTracePanel(stdTracePanel, std, true); } catch (e7) { /* noop */ }
    }
    try { updatePhaseUI(); } catch (e8) { /* noop */ }
  }

  // 供「规范表格」页签的「更新表格」按钮复用同一刷新入口
  window.PhaseConfig = {
    refresh: function () { return refreshPhaseConfig(true); },
    state: PHASE_CFG,
    overrideState: function () {
      return {
        active: PHASE_OVERRIDE.active,
        savedAt: PHASE_OVERRIDE.savedAt,
        count: PHASE_OVERRIDE.count,
        files: PHASE_OVERRIDE.files ? Object.keys(PHASE_OVERRIDE.files) : [],
        error: PHASE_OVERRIDE.error
      };
    }
  };

  // ---- V0.5 泳姿：两个入口各有一组页签，共用同一状态并持久化
  var STROKES = [
    { key: 'free', name: '自由泳', judge: true, draft: true },
    { key: 'breast', name: '蛙泳', judge: true, draft: false },
    { key: 'back', name: '仰泳', judge: true, draft: true },
    { key: 'fly', name: '蝶泳', judge: true, draft: true }
  ];
  var STROKE_STORE = 'lifeguard-stroke-v1';

  // 溺水不是泳姿：单独作为“事件 / 状态”入口，不并入 STROKES 枚举。
  // 记录用 scene='drown' 区分，且不写 stroke 字段；泳姿记录照旧只写 stroke。
  var DROWN_ENTRY = { key: 'drown', name: '溺水', judge: false, drown: true };
  var ENTRIES = STROKES.concat([DROWN_ENTRY]);
  var ENTRY_STORE = 'lifeguard-entry-v1';

  // 溺水状态集：本轮最小可用集，规范落地后只改这里
  var DROWN_STATES = [
    { key: 'swim', name: '正常游进', color: '#2E9E6B' },
    { key: 'tread', name: '踩水直立', color: '#325DE6' },
    { key: 'struggle', name: '挣扎', color: '#C77A00' },
    { key: 'sink', name: '静止下沉', color: '#B54708' },
    { key: 'under', name: '水下静止', color: '#8A4FD8' }
  ];
  var DROWN_VISIBILITY = ['清晰可见', '部分遮挡', '不可见'];
  var DROWN_CONFIDENCE = ['高', '中', '低'];

  function isStrokeKey(key) {
    for (var i = 0; i < STROKES.length; i++) if (STROKES[i].key === key) return true;
    return false;
  }
  function isEntryKey(key) {
    for (var i = 0; i < ENTRIES.length; i++) if (ENTRIES[i].key === key) return true;
    return false;
  }
  function strokeMeta(key) {
    for (var i = 0; i < STROKES.length; i++) if (STROKES[i].key === key) return STROKES[i];
    return STROKES[1];
  }
  function entryMeta(key) {
    for (var i = 0; i < ENTRIES.length; i++) if (ENTRIES[i].key === key) return ENTRIES[i];
    return ENTRIES[1];
  }
  function isDrownRec(rec) {
    return !!(rec && rec.scene === 'drown');
  }
  /** V0.401：水下时长 / 水面标定 / 超时提醒 / 告警徽标只服务防溺水观察页（scene=drown）。
   *  培训、裁判辅助等泳姿页面一律不出现该模块；识别链路与判定规则不受影响。 */
  function waterModuleOn(rec) {
    return isDrownRec(rec);
  }
  function entryOf(rec) {
    return isDrownRec(rec) ? 'drown' : strokeOf(rec);
  }
  function strokeOf(rec) {
    return rec && isStrokeKey(rec.stroke) ? rec.stroke : 'breast';
  }
  function loadEntry() {
    try {
      var k = localStorage.getItem(ENTRY_STORE);
      if (isEntryKey(k)) return k;
      // 兼容 V0.23 及更早的四泳姿选择
      k = localStorage.getItem(STROKE_STORE);
      return isStrokeKey(k) ? k : 'breast';
    } catch (e) { return 'breast'; }
  }
  function saveEntry(key) {
    try { localStorage.setItem(ENTRY_STORE, key); } catch (e) { /* noop */ }
  }
  var curEntry = loadEntry();

  // ---- V0.371 防溺水分类入口：正确视频 / 待判视频 × 水上视角 / 水下视角
  // V0.373：「错误视频」对外显示名改为「待判视频」，内部 key 仍为 wrong，已上传记录的标记不变。
  // 只做列表筛选与入库标记（记录多两个字段），判定口径、水面识别、溺水时长与告警逻辑全部沿用原实现。
  // 旧记录没有这两个字段，只在「防溺水」主页按原样显示，不受影响。
  var DROWN_CATS = [
    { key: 'correct', name: '正确视频' },
    { key: 'wrong', name: '待判视频' }
  ];
  var DROWN_CAT_MEDIA = [
    { key: 'above', name: '水上视角' },
    { key: 'under', name: '水下视角' }
  ];
  var drownFocus = '';   // '' = 原溺水页；'correct' / 'correct:above' / 'wrong:under' …
  function drownFocusParts() {
    var parts = String(drownFocus || '').split(':');
    return { cat: parts[0] || '', medium: parts[1] || '' };
  }
  function drownCatName(k) {
    for (var i = 0; i < DROWN_CATS.length; i++) if (DROWN_CATS[i].key === k) return DROWN_CATS[i].name;
    return '';
  }
  function drownMediaName(k) {
    for (var i = 0; i < DROWN_CAT_MEDIA.length; i++) if (DROWN_CAT_MEDIA[i].key === k) return DROWN_CAT_MEDIA[i].name;
    return '';
  }
  /** 记录的类别标签：正确视频 · 水上视角（旧记录无标记时返回空串） */
  function drownCatLabel(cat, medium) {
    var cn = drownCatName(cat);
    if (!cn) return '';
    var mn = drownMediaName(medium);
    return mn ? cn + ' · ' + mn : cn;
  }
  function drownFocusLabel() {
    var p = drownFocusParts();
    return drownCatLabel(p.cat, p.medium);
  }
  /** 当前分类页是否收下这条记录（旧记录无标记，只在主页显示） */
  function inDrownFocus(it) {
    var p = drownFocusParts();
    if (!p.cat) return true;
    if (!isDrownRec(it) || it.drownCat !== p.cat) return false;
    if (p.medium && it.drownMedium !== p.medium) return false;
    return true;
  }

  // ---- V0.281 视角分层：标准动作库按 8 个视角入库；待判视频由系统自动判定视角
  var VIEWS = [
    { key: 'above-oblique', name: '水上斜侧', medium: 'above', orient: 'oblique' },
    { key: 'above-front', name: '水上正前', medium: 'above', orient: 'front' },
    { key: 'above-back', name: '水上正后', medium: 'above', orient: 'back' },
    { key: 'above-top', name: '水上正顶', medium: 'above', orient: 'top' },
    { key: 'under-oblique', name: '水下斜侧', medium: 'under', orient: 'oblique' },
    { key: 'under-front', name: '水下正前', medium: 'under', orient: 'front' },
    { key: 'under-back', name: '水下正后', medium: 'under', orient: 'back' },
    { key: 'under-bottom', name: '水下正底', medium: 'under', orient: 'bottom' }
  ];
  var VIEW_DEFAULT = 'under-oblique';
  var VIEW_VERSION = 2;      // 判据或阈值一改就加 1，旧 autoView 自动重算（V0.282 面部 16 点）
  var VIEW_CONF_MIN = 0.5;   // 低于此置信度视同判不出，不参与判错
  var VIEW_STORE = 'lifeguard-std-view-v1';

  function viewMeta(key) {
    for (var vi = 0; vi < VIEWS.length; vi++) if (VIEWS[vi].key === key) return VIEWS[vi];
    return null;
  }
  function viewName(key) {
    var vm = viewMeta(key);
    return vm ? vm.name : '未判定视角';
  }
  /** 旧记录口径映射：侧视→水下斜侧、池底→水下正底、缺失→水下斜侧 */
  function legacyViewKey(mode) {
    return mode === 'bottom' ? 'under-bottom' : VIEW_DEFAULT;
  }
  function viewKeyOf(rec) {
    if (rec && typeof rec.viewKey === 'string' && viewMeta(rec.viewKey)) return rec.viewKey;
    return legacyViewKey(rec && rec.viewMode);
  }
  /** 判定规则的机位类别：现有阈值只对斜侧（side）与水底（bottom）标定过，其余视角保守降级 */
  function viewClassOf(key) {
    if (key === 'under-bottom') return 'bottom';
    if (key === 'above-oblique' || key === 'under-oblique') return 'side';
    return 'other';
  }
  function viewModeOfKey(key) {
    return viewClassOf(key) === 'bottom' ? 'bottom' : 'side';
  }

  // ---- V0.363 蛙泳判错的「8 视角可判矩阵」
  // 逐条规则显式列出可判视角，判定时直接查矩阵，不再经 side / other / bottom 三分类。
  // 取值沿用 V0.362 的有效行为，不新增判据：
  //   · 原来要求 side 的 → 水上斜侧 + 水下斜侧；
  //   · 原来要求 bottom 的 → 水下正底；
  //   · 原来没有视角守卫的 → 8 个视角全部可判；
  //   · 两条 unsup（翻脚、手腿配合）按各自合理视角登记，但仍不参与判定。
  var ALL_VIEWS = VIEWS.map(function (v) { return v.key; });
  var RULE_VIEWS = {
    'BR-GLIDE-001': ALL_VIEWS,
    'BR-OUT-001': ['under-bottom'],
    'BR-OUT-002': ALL_VIEWS,
    'BR-IN-001': ALL_VIEWS,
    'BR-IN-002': ['above-oblique', 'under-oblique'],
    'BR-IN-003': ['above-oblique', 'under-oblique'],
    'BR-KICK-001': ['above-oblique', 'under-oblique'],
    'BR-KICK-002': ['under-oblique', 'under-bottom'],
    'BR-KICK-003': ALL_VIEWS,
    'BR-CYCLE-001': ['above-oblique', 'under-oblique']
  };
  function ruleViewAllows(id, viewKey) {
    var arr = RULE_VIEWS[id];
    return !!arr && arr.indexOf(viewKey) >= 0;
  }
  /** 不可判原因：写明该机位不在矩阵内，并列出本条规则的可判机位 */
  function ruleViewReason(id, viewKey) {
    var arr = RULE_VIEWS[id] || [];
    return '「' + viewName(viewKey) + '」不在本条规则的可判机位内（可判：' +
      arr.map(function (k) { return viewName(k); }).join('、') +
      '），按 8 视角可判矩阵不作结论。';
  }

  function loadStdViewMap() {
    var m = {};
    try {
      var raw = localStorage.getItem(VIEW_STORE);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && typeof o === 'object') m = o;
      }
    } catch (e) { /* 隐私模式时退回内存态 */ }
    return m;
  }
  function saveStdViewMap(m) {
    try { localStorage.setItem(VIEW_STORE, JSON.stringify(m)); } catch (e) { /* noop */ }
  }
  var stdViewByStroke = loadStdViewMap();
  var stdViewSel = stdViewByStroke[curEntry] || VIEW_DEFAULT;

  // ---- 待判视频视角页签（V0.295）
  // 页签只按“系统自动识别结果”归档，用于浏览与定位；判定永远使用视频自身的 autoView，
  // 点页签不会改变任何视频的判定视角，也不存在“手动指定判定视角”的入口。
  var JUDGE_VIEW_STORE = 'lifeguard-judge-view-v1';
  function loadJudgeViewMap() {
    var m = {};
    try {
      var raw = localStorage.getItem(JUDGE_VIEW_STORE);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && typeof o === 'object') m = o;
      }
    } catch (e) { /* 隐私模式时退回内存态 */ }
    return m;
  }
  function saveJudgeViewMap(m) {
    try { localStorage.setItem(JUDGE_VIEW_STORE, JSON.stringify(m)); } catch (e) { /* noop */ }
  }
  var judgeViewByEntry = loadJudgeViewMap();
  var curJudgeView = judgeViewByEntry[curEntry] || '';
  var judgeViewAuto = !judgeViewByEntry[curEntry];   // 用户还没点过页签时，允许跟随新识别结果自动定位

  // ---------------------------------------------------------------- DOM
  var $ = function (id) { return document.getElementById(id); };
  var toolbar = $('toolbar');
  var emptyState = $('emptyState');
  var workspace = $('workspace');
  var listWrap = $('listWrap');
  var videoList = $('videoList');
  var player = $('player');
  var stage = $('stage');
  var videoEl = $('video');
  var overlay = $('overlay');
  var ctx = overlay.getContext('2d');
  var playerName = $('playerName');
  var playerViewEl = $('playerView');
  var playerBackendEl = $('playerBackend');
  var playerHint = $('playerHint');
  var playerRuleNote = $('playerRuleNote');
  var fileInput = $('fileInput');
  var banner = $('banner');
  var waterPanel = $('waterPanel');
  var waterReadings = $('waterReadings');
  var waterTotal = $('waterTotal');
  var waterLongest = $('waterLongest');
  var waterMsg = $('waterMsg');
  var waterNote = $('waterNote');
  var waterTimeline = $('waterTimeline');
  var waterAlert = $('waterAlert');
  var alertInput = $('alertX');
  var alertOkBtn = $('alertOk');
  var alertHint = $('alertHint');
  var wtTrack = $('wtTrack');
  var wtMid = $('wtMid');
  var wtEnd = $('wtEnd');
  var calibBtn = $('calibBtn');
  var calibHint = $('calibHint');
  var calibText = $('calibText');
  var calibDots = $('calibDots');
  var calibOk = $('calibOk');
  var calibRedo = $('calibRedo');
  var calibCancel = $('calibCancel');
  var viewModeEl = $('viewMode');
  var viewNote = $('viewNote');
  var swBoxes = $('swBoxes');
  var swBones = $('swBones');
  var dispNote = $('dispNote');
  // V0.355 口部提示（仅游泳播放器；默认关闭）
  var swMouth = $('swMouth');
  var swMouthWrap = $('swMouthWrap');
  var mouthPanel = $('mouthPanel');
  var mouthTrack = $('mouthTrack');
  var mouthEnd = $('mouthEnd');
  var mouthNote = $('mouthNote');
  var phasePanel = $('phasePanel');
  var phaseTitle = $('phaseTitle');
  var phaseCur = $('phaseCur');
  var phaseBar = $('phaseBar');
  var phaseList = $('phaseList');
  var phaseNote = $('phaseNote');
  var phaseMeta = $('phaseMeta');
  var tracePanel = $('tracePanel');
  var stdTracePanel = $('stdTracePanel');

  // V0.4：两个入口 / 标准动作库 / 判错
  var specView = $('specView');
  var camView = $('camView');
  var camFrame = $('camFrame');
  var uploadBtnEmpty = $('uploadBtnEmpty');
  var uploadBtnJudge2 = $('uploadBtnJudge2');
  var judgeCount = $('judgeCount');
  var judgeBoundary = $('judgeBoundary');
  // V0.371：溺水分类页的标题与面包屑
  var judgeListTitle = $('judgeListTitle');
  var viewCrumb = $('viewCrumb');
  var stdView = $('stdView');
  var ballView = $('ballView');
  var progressView = $('progressView');   // V0.359 进度比对（占位页）
  var ballTitle = $('ballTitle');
  var ballSub = $('ballSub');
  var ballCount = $('ballCount');
  var ballNotice = $('ballNotice');
  var ballList = $('ballList');
  var stdEmpty = $('stdEmpty');
  var stdListWrap = $('stdListWrap');
  var stdList = $('stdList');
  var stdCount = $('stdCount');
  var stdEditor = $('stdEditor');
  var stdStage = $('stdStage');
  var stdVideo = $('stdVideo');
  var stdOverlay = $('stdOverlay');
  var stdCtx = stdOverlay.getContext('2d');
  var stdNameEl = $('stdName');
  var stdHint = $('stdHint');
  var stdSwMouth = $('stdSwMouth');
  var stdSwMouthWrap = $('stdSwMouthWrap');
  var stdMouthPanel = $('stdMouthPanel');
  var stdMouthTrack = $('stdMouthTrack');
  var stdMouthEnd = $('stdMouthEnd');
  var stdMouthNote = $('stdMouthNote');
  var stdPhaseCur = $('stdPhaseCur');
  var stdPhaseBar = $('stdPhaseBar');
  var stdSegList = $('stdSegList');
  var stdPhaseNote = $('stdPhaseNote');
  var stdPhaseMeta = $('stdPhaseMeta');
  var stdPhaseRows = $('stdPhaseRows');
  var stdGroupBar = $('stdGroupBar');
  var stdGroupTabs = $('stdGroupTabs');
  var stdGroupAddBtn = $('stdGroupAdd');
  var stdGroupDelBtn = $('stdGroupDel');
  var stdGroupNote = $('stdGroupNote');
  var stdDrownRows = $('stdDrownRows');
  var stdDrownAddBtn = $('stdDrownAdd');
  var stdPhaseTitle = $('stdPhaseTitle');
  var stdViewMode = $('stdViewMode');
  var stdSaveBtn = $('stdSave');
  var stdAutoFillBtn = $('stdAutoFill');
  var stdSaveHint = $('stdSaveHint');
  var stdCalibNote = $('stdCalibNote');
  var judgePanel = $('judgePanel');
  var judgeBadge = $('judgeBadge');
  var stdPick = $('stdPick');
  // V0.376：溺水判定页的参照入口与「参照：xxx」展示
  var judgeGoCorrect = $('judgeGoCorrect');
  var judgeRef = $('judgeRef');
  var judgeRunBtn = $('judgeRun');
  var judgeHint = $('judgeHint');
  var judgeNotice = $('judgeNotice');
  var judgeRuleState = $('judgeRuleState');
  var judgeCoverage = $('judgeCoverage');
  var judgeViewNote = $('judgeViewNote');
  var judgeMeta = $('judgeMeta');
  var judgeList = $('judgeList');
  var navTree = $('navTree');
  var sidenav = $('sidenav');
  var emptyTitle = $('emptyTitle');
  var emptySub = $('emptySub');
  var emptyCover = $('emptyCover');
  var stdEmptyTitle = $('stdEmptyTitle');
  var stdEmptySub = $('stdEmptySub');
  var stdBoundary = $('stdBoundary');
  var stdStrokeNote = $('stdStrokeNote');
  var stdBoundaryNote = $('stdBoundaryNote');

  // ---------------------------------------------------------------- 诊断
  // ?diag=1 时记录逐帧证据（帧号/目标时间/实际解码时间/画面指纹/检出框/平均置信度/是否无点），
  // 供离线核对“时间轴是否对齐”“开头是否重复取帧”“哪些帧被标为无点”。
  var DIAG = /[?&]diag=1/.test(location.search);
  var diagCur = null;
  window.__diag = { runs: [] };

  function frameHash(c2d, canvas) {
    var w = canvas.width, h = canvas.height;
    var px = c2d.getImageData(0, 0, w, h).data;
    var step = Math.max(1, Math.floor(w * h / 4096));
    var hv = 2166136261;
    for (var p = 0; p < w * h; p += step) {
      var i = p * 4;
      hv = ((hv ^ px[i]) * 16777619) >>> 0;
      hv = ((hv ^ px[i + 1]) * 16777619) >>> 0;
      hv = ((hv ^ px[i + 2]) * 16777619) >>> 0;
    }
    return hv.toString(16);
  }

  // ---------------------------------------------------------------- 工具
  function uid() {
    seq += 1;
    return Date.now().toString(36) + '-' + seq.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  function fmtDuration(sec) {
    if (!isFinite(sec) || sec <= 0) return '--:--';
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' + s : s);
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    var mb = bytes / 1024 / 1024;
    return mb >= 1 ? mb.toFixed(1) + 'MB' : Math.max(1, Math.round(bytes / 1024)) + 'KB';
  }

  var bannerTimer = null;
  function showBanner(text) {
    banner.textContent = text;
    banner.hidden = false;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(function () { banner.hidden = true; }, 6000);
  }

  /** 释放 ORT 张量：逐帧推理会产生大量张量，wasm 堆中的副本需显式回收 */
  function disposeTensor(t) {
    try { if (t && typeof t.dispose === 'function') t.dispose(); } catch (e) { /* noop */ }
  }

  function disposeResult(res) {
    if (!res) return;
    Object.keys(res).forEach(function (k) { disposeTensor(res[k]); });
  }

  // ---------------------------------------------------------------- 模型引擎
  function loadWithProgress(url, onProgress) {
    return fetch(url).then(function (res) {
      if (!res.ok) {
        var err = new Error('加载失败 ' + url + ' (' + res.status + ')');
        err.status = res.status;
        throw err;
      }
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || !total) return res.arrayBuffer();
      var reader = res.body.getReader();
      var chunks = [];
      var loaded = 0;
      return (function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            var buf = new Uint8Array(loaded);
            var off = 0;
            chunks.forEach(function (c) { buf.set(c, off); off += c.length; });
            return buf.buffer;
          }
          chunks.push(r.value);
          loaded += r.value.length;
          if (onProgress) onProgress(loaded / total);
          return pump();
        });
      })();
    });
  }

  // ---------------------------------------------------------------- 推理后端（V0.402）
  // 默认仍是 WASM（单后端行为确定）；带 ?backend=webgpu 时强制走 WebGPU，并在
  // “拿到适配器 / 建会话 / 首帧推理”任一步失败时明确降级 + 记录原因，
  // 不允许出现“标识写 GPU、实际在跑 CPU”。
  var BACKEND_FORCE = (function () {
    try {
      var v = (new URLSearchParams(location.search).get('backend') || '').toLowerCase();
      if (v === 'webgpu' || v === 'gpu') return 'webgpu';
      if (v === 'wasm' || v === 'cpu') return 'wasm';
    } catch (e) { /* noop */ }
    return '';
  })();
  var backendInfo = {
    requested: BACKEND_FORCE || 'default',  // default / wasm / webgpu
    actual: 'wasm',                         // 实际在算的后端
    degraded: false,
    reason: '',
    adapter: ''
  };
  function backendLabel(actual) { return actual === 'webgpu' ? 'GPU · WebGPU' : 'CPU · WASM'; }

  /** 决定本次识别用哪个后端；强制 WebGPU 时逐项检查，不可用就直接给出原因 */
  function planBackend() {
    if (backendInfo.planned) return Promise.resolve(backendInfo);
    backendInfo.planned = true;
    if (BACKEND_FORCE !== 'webgpu') return Promise.resolve(backendInfo);
    function giveUp(reason) {
      backendInfo.degraded = true;
      backendInfo.reason = reason;
      return backendInfo;
    }
    if (!navigator.gpu) return Promise.resolve(giveUp('浏览器未提供 WebGPU（navigator.gpu 缺失）'));
    if (!ort.env || !ort.env.webgpu) return Promise.resolve(giveUp('当前 ort 包不含 WebGPU 执行后端'));
    return navigator.gpu.requestAdapter().then(function (ad) {
      if (!ad) return giveUp('没有可用的 GPU 适配器（驱动或显卡不可用）');
      // 软件适配器（SwiftShader 等）跑出来的数字不代表显卡，按“不可用”处理
      if (ad.isFallbackAdapter) return giveUp('只有软件适配器（非独立显卡），不作 GPU 计时');
      var inf = ad.info || {};
      backendInfo.adapter = [inf.vendor, inf.architecture].filter(Boolean).join(' ').trim();
      backendInfo.actual = 'webgpu';
      return backendInfo;
    }).catch(function (err) {
      return giveUp('申请 GPU 适配器失败：' + (err && err.message ? err.message : err));
    });
  }

  /** 统一用 WASM（单线程，不依赖 COOP/COEP）
   *  不再优先 WebGPU：三个模型（检测/整身/手部）同时驻留 GPU，逐帧 run 时 GPU
   *  buffer 回收不及时，在部分机器上跑到几十帧后抛分配失败 / device lost，
   *  表现为整段识别中途失败。WASM 路径行为确定，与本地验证结果一致。
   *  V0.402：仅在 ?backend=webgpu 显式指定时尝试 WebGPU；失败立刻退回 WASM 并写明原因。 */
  function createSession(buf) {
    var ep = backendInfo.actual === 'webgpu' ? 'webgpu' : 'wasm';
    return ort.InferenceSession.create(buf, {
      executionProviders: [ep],
      graphOptimizationLevel: 'all'
    }).catch(function (err) {
      if (ep !== 'webgpu') throw err;
      backendInfo.actual = 'wasm';
      backendInfo.degraded = true;
      backendInfo.reason = 'WebGPU 会话创建失败：' + (err && err.message ? err.message : err);
      return ort.InferenceSession.create(buf, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });
    });
  }

  /** 模型下载带重试（大文件在 CDN 上偶发中断） */
  function loadModel(url, onProgress) {
    var tries = 0;
    function attempt() {
      tries += 1;
      return loadWithProgress(url, onProgress).catch(function (err) {
        // 4xx 是发布资源缺失或路径错误，重试不会自愈，直接给出可定位的原因
        if (err && err.status >= 400 && err.status < 500) {
          throw new Error('模型文件缺失（HTTP ' + err.status + '）：' + url +
            ' · 请检查发布资源 assets/models 是否完整');
        }
        if (tries >= 3) {
          throw new Error('模型下载失败（已重试 ' + tries + ' 次）：' + url +
            ' · ' + (err && err.message ? err.message : err));
        }
        return new Promise(function (r) { setTimeout(r, 600 * tries); }).then(attempt);
      });
    }
    return attempt();
  }

  function ensureEngine(onProgress) {
    if (engine) return Promise.resolve(engine);
    if (enginePromise) return enginePromise;

    // 静态站点按扩展名推断 MIME，.mjs 会被当成二进制而无法动态 import；
    // 因此 mjs 胶水文件以 .js 扩展名发布，这里显式分别指定胶水与 wasm 的地址。
    // V0.402：WebGPU 版 ort 包用的是 jsep 编译的 wasm 与对应胶水，两者文件名不同。
    var jsepBundle = window.__ORT_BUNDLE__ === 'webgpu';
    ort.env.wasm.wasmPaths = jsepBundle
      ? {
        mjs: new URL(ASSET_BASE + 'assets/ort/ort-wasm-jsep-loader.js', document.baseURI).href,
        wasm: new URL(ASSET_BASE + 'assets/ort/ort-wasm-simd-threaded.jsep.wasm', document.baseURI).href
      }
      : {
        mjs: new URL(ASSET_BASE + 'assets/ort/ort-wasm-simd-loader.js', document.baseURI).href,
        wasm: new URL(ASSET_BASE + 'assets/ort/ort-wasm-simd-threaded.wasm', document.baseURI).href
      };
    ort.env.wasm.numThreads = (self.crossOriginIsolated && navigator.hardwareConcurrency)
      ? Math.min(4, navigator.hardwareConcurrency) : 1;
    ort.env.wasm.simd = true;
    ort.env.logLevel = 'error';

    // V0.3：检测 + 整身 133 点姿态两个模型；手部二次回归不启用（手部点直接取整身模型输出）
    var got = { det: 0, pose: 0 };
    function tick(part) {
      return function (p) {
        got[part] = Math.max(got[part], p);   // 重试时不回退
        var v = part === 'det' ? got.det * 0.15 : 0.15 + got.pose * 0.85;
        if (onProgress) onProgress(Math.min(1, v));
      };
    }

    enginePromise = planBackend().then(function () {
      return Promise.all([
        loadModel(MODEL_DET, tick('det')),
        loadModel(MODEL_POSE, tick('pose'))
      ]);
    }).then(function (bufs) {
      return Promise.all([createSession(bufs[0]), createSession(bufs[1])]);
    }).then(function (sessions) {
      engine = { det: sessions[0], pose: sessions[1] };
      enginePromise = null;
      console.log('[引擎] ' + backendLabel(backendInfo.actual) + ' 就绪'
        + (backendInfo.degraded ? '（已降级：' + backendInfo.reason + '）' : '')
        + (backendInfo.actual === 'wasm'
          ? ' · threads=' + ort.env.wasm.numThreads + ' · simd=' + ort.env.wasm.simd
            + ' · coi=' + !!self.crossOriginIsolated
          : ' · adapter=' + (backendInfo.adapter || '?')));
      return engine;
    }).catch(function (err) {
      enginePromise = null;
      throw err;
    });
    return enginePromise;
  }

  // ---------------------------------------------------------------- 张量预处理
  var detCanvas = document.createElement('canvas');
  detCanvas.width = DET_SIZE;
  detCanvas.height = DET_SIZE;
  var detCtx = detCanvas.getContext('2d', { willReadFrequently: true });

  var POSE_MEAN = [123.675, 116.28, 103.53];
  var POSE_STD = [58.395, 57.12, 57.375];
  var DET_AREA = DET_SIZE * DET_SIZE;
  var detBuf = new Float32Array(DET_AREA * 3);
  var poseBuf = new Float32Array(POSE_W * POSE_H * 3);
  var handBuf = new Float32Array(HAND_SIZE * HAND_SIZE * 3);

  /** 等比缩放 + 灰边填充到 640×640，输出 NCHW 0–1 张量 */
  function detectInput(srcCanvas) {
    var w = srcCanvas.width;
    var h = srcCanvas.height;
    var r = Math.min(DET_SIZE / w, DET_SIZE / h);
    var nw = Math.round(w * r);
    var nh = Math.round(h * r);
    var ox = (DET_SIZE - nw) / 2;
    var oy = (DET_SIZE - nh) / 2;

    detCtx.fillStyle = 'rgb(114,114,114)';
    detCtx.fillRect(0, 0, DET_SIZE, DET_SIZE);
    detCtx.drawImage(srcCanvas, 0, 0, w, h, ox, oy, nw, nh);

    var px = detCtx.getImageData(0, 0, DET_SIZE, DET_SIZE).data;
    var data = detBuf;
    for (var i = 0, p = 0; p < DET_AREA; i += 4, p++) {
      data[p] = px[i] / 255;
      data[p + DET_AREA] = px[i + 1] / 255;
      data[p + DET_AREA * 2] = px[i + 2] / 255;
    }
    return { data: data, ox: ox, oy: oy, scale: r, w: w, h: h, dims: [1, 3, DET_SIZE, DET_SIZE] };
  }

  function makeCropCtx(w, h) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c.getContext('2d', { willReadFrequently: true });
  }

  var cropCtx = makeCropCtx(POSE_W, POSE_H);
  var handCtx = makeCropCtx(HAND_SIZE, HAND_SIZE);

  /** 按矩形裁剪到 iw×ih（越界补黑），ImageNet 归一化，NCHW；flip 时水平镜像 */
  function cropInput(c2d, iw, ih, srcCanvas, rect, flip, buf) {
    var sw = srcCanvas.width;
    var sh = srcCanvas.height;
    c2d.setTransform(1, 0, 0, 1, 0, 0);
    c2d.fillStyle = '#000';
    c2d.fillRect(0, 0, iw, ih);
    if (flip) c2d.setTransform(-1, 0, 0, 1, iw, 0);

    var x1 = Math.max(0, rect.x);
    var y1 = Math.max(0, rect.y);
    var x2 = Math.min(sw, rect.x + rect.w);
    var y2 = Math.min(sh, rect.y + rect.h);
    if (x2 > x1 && y2 > y1) {
      c2d.drawImage(
        srcCanvas, x1, y1, x2 - x1, y2 - y1,
        (x1 - rect.x) / rect.w * iw, (y1 - rect.y) / rect.h * ih,
        (x2 - x1) / rect.w * iw, (y2 - y1) / rect.h * ih
      );
    }
    c2d.setTransform(1, 0, 0, 1, 0, 0);

    var px = c2d.getImageData(0, 0, iw, ih).data;
    var area = iw * ih;
    var data = buf;
    for (var i = 0, p = 0; p < area; i += 4, p++) {
      data[p] = (px[i] - POSE_MEAN[0]) / POSE_STD[0];
      data[p + area] = (px[i + 1] - POSE_MEAN[1]) / POSE_STD[1];
      data[p + area * 2] = (px[i + 2] - POSE_MEAN[2]) / POSE_STD[2];
    }
    return data;
  }

  function poseInput(srcCanvas, rect, flip) {
    return cropInput(cropCtx, POSE_W, POSE_H, srcCanvas, rect, flip, poseBuf);
  }

  // ---------------------------------------------------------------- 推理
  /** 返回画面坐标下的全部人体框 [{x,y,w,h}]（NMS 后，按面积从大到小）；无人返回空数组。
   *  V0.2 只出框：保留所有通过阈值的框，不在函数内挑“最大框”。 */
  var detPerf = { runs: 0, ms: 0 };   // V0.402：检测单次耗时累计（含旋转复核）
  function detectPersons(prep, minScore) {
    var threshold = minScore || DET_SCORE_MIN;
    var input = new ort.Tensor('float32', prep.data, prep.dims);
    var held = null;
    var tDet = performance.now();
    return engine.det.run({ images: input }).then(function (res) {
      held = res;
      var tensor = res[engine.det.outputNames[0]];
      var o = tensor.data;
      var dims = tensor.dims;              // [1, 56, 8400]
      var channelMajor = dims[1] === 56;
      var num = channelMajor ? dims[2] : dims[1];
      var stride = channelMajor ? dims[2] : 56;
      var cand = [];
      for (var i = 0; i < num; i++) {
        var score = o[4 * stride + i];
        if (score < threshold) continue;
        var cx = o[i];
        var cy = o[stride + i];
        var bw = o[stride * 2 + i];
        var bh = o[stride * 3 + i];
        cand.push([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, score]);
      }
      // 简单 NMS（人体单类）
      cand.sort(function (a, b) { return b[4] - a[4]; });
      var kept = [];
      for (var k = 0; k < cand.length; k++) {
        var b = cand[k];
        var ok = true;
        for (var m = 0; m < kept.length; m++) {
          var a = kept[m];
          var ix = Math.max(0, Math.min(b[2], a[2]) - Math.max(b[0], a[0]));
          var iy = Math.max(0, Math.min(b[3], a[3]) - Math.max(b[1], a[1]));
          var inter = ix * iy;
          var uni = (b[2] - b[0]) * (b[3] - b[1]) + (a[2] - a[0]) * (a[3] - a[1]) - inter;
          if (uni > 0 && inter / uni > 0.45) { ok = false; break; }
        }
        if (ok) kept.push(b);
        if (kept.length >= 6) break;
      }
      var out = [];
      var minArea = 0.0015 * prep.w * prep.h;   // 过小的框多为水面反光误检
      for (var n = 0; n < kept.length; n++) {
        var box = kept[n];
        // letterbox 坐标 → 画面坐标
        var x1 = (box[0] - prep.ox) / prep.scale;
        var y1 = (box[1] - prep.oy) / prep.scale;
        var x2 = (box[2] - prep.ox) / prep.scale;
        var y2 = (box[3] - prep.oy) / prep.scale;
        var w = x2 - x1;
        var h = y2 - y1;
        if (!(w > 6) || !(h > 6) || w * h < minArea) continue;
        out.push({ x: x1, y: y1, w: w, h: h, score: box[4] });
      }
      out.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
      lastDetCount = out.length;   // 同一画面里的候选人体数（NMS 后）
      return out;
    }).then(function (out) {
      detPerf.ms += performance.now() - tDet;
      detPerf.runs += 1;
      disposeTensor(input);
      disposeResult(held);
      return out;
    }, function (err) {
      detPerf.ms += performance.now() - tDet;
      detPerf.runs += 1;
      disposeTensor(input);
      disposeResult(held);
      throw err;
    });
  }

  /** 合并两种方向的人体框：按分数排序后去重，最多保留 6 个。
   *  除了常规 IoU 抑制，还要抑制“被高分框几乎完全包含”的小框——
   *  主方向把同一个人检成窄条时，窄条落在大框内部，IoU 很低但显然是同一目标。 */
  function mergeDetBoxes(a, b) {
    var all = a.concat(b).sort(function (m, n) { return n.score - m.score; });
    var kept = [];
    for (var i = 0; i < all.length; i++) {
      var x = all[i], dup = false;
      for (var k = 0; k < kept.length; k++) {
        var y = kept[k];
        var ix = Math.max(0, Math.min(x.x + x.w, y.x + y.w) - Math.max(x.x, y.x));
        var iy = Math.max(0, Math.min(x.y + x.h, y.y + y.h) - Math.max(x.y, y.y));
        var inter = ix > 0 && iy > 0 ? ix * iy : 0;
        var areaX = x.w * x.h;
        var areaY = y.w * y.h;
        var uni = areaX + areaY - inter;
        if ((uni > 0 && inter / uni > 0.45) || (inter > 0 && inter / Math.min(areaX, areaY) > 0.8)) {
          dup = true;
          break;
        }
      }
      if (!dup) kept.push(x);
      if (kept.length >= 6) break;
    }
    return kept;
  }

  /** 由人体框推出 3:4 裁剪框（含 1.25 扩边），与原图坐标一致 */
  function cropRectFor(box, srcW, srcH) {
    var pad = 1.25;
    var cx = box.x + box.w / 2;
    var cy = box.y + box.h / 2;
    var bw = box.w * pad;
    var bh = box.h * pad;
    var ar = POSE_W / POSE_H;
    if (bw / bh > ar) bh = bw / ar;
    else bw = bh * ar;
    var rect = { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh };
    if (!isFinite(rect.x) || !isFinite(rect.y) || !(rect.w > 8) || !(rect.h > 8)) return null;
    return rect;
  }

  /** 整幅画面按保持长宽比的方式放进 3:4 模型输入（不足处补黑）。
   *  用于“没有可信人体框”时的兜底：主体占满画面时（水下跟拍/近景）直接让整身模型自己定位，
   *  比用一个错框裁剪后再识别可靠得多。 */
  function containRect(srcW, srcH) {
    var ar = POSE_W / POSE_H;
    var h = Math.max(srcH, srcW / ar);
    var w = h * ar;
    return { x: (srcW - w) / 2, y: (srcH - h) / 2, w: w, h: h };
  }

  /** SimCC 亚像素解码：argmax + 邻近 2 格概率加权质心，返回 {pos, score} */
  function argmaxSoft(arr, off, n) {
    var best = 0;
    var bv = -1;
    for (var i = 0; i < n; i++) {
      var v = arr[off + i];
      if (v > bv) { bv = v; best = i; }
    }
    var lo = Math.max(0, best - 2);
    var hi = Math.min(n - 1, best + 2);
    var sw = 0;
    var swx = 0;
    for (var k = lo; k <= hi; k++) {
      var w = arr[off + k];
      sw += w;
      swx += w * k;
    }
    return { pos: sw > 0 ? swx / sw : best, score: bv };
  }

  /** 单次整身推理（可水平镜像），返回画面归一化 133 点 */
  function poseOnce(srcCanvas, rect, flip) {
    var data = poseInput(srcCanvas, rect, flip);
    var input = new ort.Tensor('float32', data, [1, 3, POSE_H, POSE_W]);
    return engine.pose.run({ input: input }).then(function (res) {
      var tX = res[engine.pose.outputNames[0]];
      var tY = res[engine.pose.outputNames[1]];
      var nX = tX.dims[2];
      var nY = tY.dims[2];
      var W = srcCanvas.width;
      var H = srcCanvas.height;
      var pts = new Float32Array(NUM_WHOLE * 3);

      try {
        for (var j = 0; j < NUM_WHOLE; j++) {
          var rx = argmaxSoft(tX.data, j * nX, nX);
          var ry = argmaxSoft(tY.data, j * nY, nY);
          var lx = rx.pos / 2;
          if (flip) lx = POSE_W - lx;
          pts[j * 3] = (rect.x + lx / POSE_W * rect.w) / W;
          pts[j * 3 + 1] = (rect.y + (ry.pos / 2) / POSE_H * rect.h) / H;
          pts[j * 3 + 2] = Math.min(rx.score, ry.score);
        }
        return pts;
      } finally {
        disposeTensor(input);
        disposeResult(res);
      }
    });
  }

  /** 镜像后解剖左右互换：17 人体点按 COCO 对表，足部三点左右互换，双手 21 点整组互换。
   *  V0.355：面部 68 点同样有左右对称关系（iBUG 顺序），翻转 TTA 必须成对交换；
   *  此前按“顺序编号无对称索引”原样返回，导致左右眼/嘴角在加权平均后向中线塌缩，
   *  内唇 4 点无法用于口部提示。 */
  var BODY_SWAP = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15];

  /* iBUG 68 的左右镜像对：下颌、眉、鼻翼、双眼、外唇、内唇。
   * 内唇实测顺序为 60 左角 / 61–63 上唇 / 64 右角 / 65–67 下唇，因此 60↔64、61↔63、62↔62。 */
  var FACE_MIRROR_PAIRS = [
    [0, 16], [1, 15], [2, 14], [3, 13], [4, 12], [5, 11], [6, 10], [7, 9], [8, 8],
    [17, 26], [18, 25], [19, 24], [20, 23], [21, 22],
    [27, 27], [28, 28], [29, 29], [30, 30],
    [31, 35], [32, 34], [33, 33],
    [36, 45], [37, 44], [38, 43], [39, 42], [40, 47], [41, 46],
    [48, 54], [49, 53], [50, 52], [51, 51], [55, 59], [56, 58], [57, 57],
    [60, 64], [61, 63], [62, 62], [65, 67], [66, 66]
  ];
  var FACE_MIRROR = (function () {
    var map = new Uint8Array(68);
    for (var i = 0; i < 68; i++) map[i] = i;
    FACE_MIRROR_PAIRS.forEach(function (pr) { map[pr[0]] = pr[1]; map[pr[1]] = pr[0]; });
    return map;
  })();

  function swapIndex(k) {
    if (k < BODY_SWAP.length) return BODY_SWAP[k];
    if (k < 23) return 17 + ((k - 17 + 3) % 6);
    if (k < 91) return FACE_ORIG_BASE + FACE_MIRROR[k - FACE_ORIG_BASE];
    if (k < 112) return k + 21;
    return k - 21;
  }

  /** 133 点 → 81 点：保留人体 17 + 足部 6 + 面部 16（iBUG 36-47、60/62/64/66）+ 双手 42。
   *  只裁剪入库 / 绘制 / 下游计算的数据，模型输出仍为 133 点，不改模型、不重训。 */
  function trimKpts(src) {
    if (!src) return src;
    var srcN = (src.length / 3) | 0;
    if (srcN === KPT_TOTAL) return src;
    if (srcN !== NUM_WHOLE) return src;
    var out = new Float32Array(KPT_TOTAL * 3);
    var i, o, s;
    for (i = 0; i < 23; i++) {          // 人体 + 足部原样保留
      out[i * 3] = src[i * 3];
      out[i * 3 + 1] = src[i * 3 + 1];
      out[i * 3 + 2] = src[i * 3 + 2];
    }
    for (i = 0; i < FACE_KEEP_IBUG.length; i++) {
      o = (FACE_BASE + i) * 3;
      s = (FACE_ORIG_BASE + FACE_KEEP_IBUG[i]) * 3;
      out[o] = src[s];
      out[o + 1] = src[s + 1];
      out[o + 2] = src[s + 2];
    }
    for (i = 0; i < 42; i++) {          // 双手整体前移 52 点
      o = (HAND_BASE[0] + i) * 3;
      s = (91 + i) * 3;
      out[o] = src[s];
      out[o + 1] = src[s + 1];
      out[o + 2] = src[s + 2];
    }
    return out;
  }

  /** 读库时的统一入口：历史 133 点记录就地归一成 81 点（不改库、不触发重算），已是 81 点则原样返回 */
  function normalizeKpts(k) {
    if (!k) return k;
    var n = (k.length / 3) | 0;
    if (n === KPT_TOTAL) return k;
    if (n === NUM_WHOLE) return trimKpts(k);
    return k;
  }

  function normalizeBoxes(boxes) {
    if (!(boxes instanceof Array)) return boxes;
    for (var i = 0; i < boxes.length; i++) {
      var list = boxes[i];
      if (!(list instanceof Array)) continue;
      for (var j = 0; j < list.length; j++) {
        if (list[j] && list[j].k) list[j].k = normalizeKpts(list[j].k);
      }
    }
    return boxes;
  }

  function poseKeypoints(srcCanvas, rect) {
    if (!FLIP_TTA) return poseOnce(srcCanvas, rect, false);
    return poseOnce(srcCanvas, rect, false).then(function (a) {
      return poseOnce(srcCanvas, rect, true).then(function (b) {
        var out = new Float32Array(NUM_WHOLE * 3);
        for (var k = 0; k < NUM_WHOLE; k++) {
          var bk = swapIndex(k);
          var sa = a[k * 3 + 2];
          var sb = b[bk * 3 + 2];
          if (sa <= 0 && sb <= 0) continue;
          var w = sa + sb;
          if (w <= 0) w = 1;
          out[k * 3] = (a[k * 3] * sa + b[bk * 3] * sb) / w;
          out[k * 3 + 1] = (a[k * 3 + 1] * sa + b[bk * 3 + 1] * sb) / w;
          out[k * 3 + 2] = Math.max(sa, sb);
        }
        return out;
      });
    });
  }

  /** 手部几何合理性：指尖需延续前臂方向、长度接近手长、三指尖不重合
   *  用于拦掉“把手/头/另一只手当成这只手”的结果（侧视重叠时整身模型常见） */
  function handPlausible(pts, base, W, H) {
    var wOff = base * 3;
    if (pts[wOff + 2] < 0.3) return false;
    var e = base === HAND_BASE[0] ? 7 : 8;               // 同侧肘
    if (pts[e * 3 + 2] < 0.2) return true;     // 肘不可信时不做方向约束
    var fx = (pts[wOff] - pts[e * 3]) * W;
    var fy = (pts[wOff + 1] - pts[e * 3 + 1]) * H;
    var fore = Math.sqrt(fx * fx + fy * fy);
    if (!(fore > 2)) return true;
    var mx = (pts[(base + 12) * 3] - pts[wOff]) * W;
    var my = (pts[(base + 12) * 3 + 1] - pts[wOff + 1]) * H;
    var len = Math.sqrt(mx * mx + my * my);
    if (len < fore * 0.3 || len > fore * 2.2) return false;
    var cos = (fx * mx + fy * my) / (fore * Math.max(len, 1));
    if (cos < -0.35) return false;             // 指尖朝回肘部：多半不是这只手
    var tx = (pts[(base + 4) * 3] - pts[wOff]) * W;
    var ty = (pts[(base + 4) * 3 + 1] - pts[wOff + 1]) * H;
    var sx = (pts[(base + 20) * 3] - pts[wOff]) * W;
    var sy = (pts[(base + 20) * 3 + 1] - pts[wOff + 1]) * H;
    var t1 = Math.sqrt(tx * tx + ty * ty);
    var s1 = Math.sqrt(sx * sx + sy * sy);
    if (t1 > fore * 2.2 || s1 > fore * 2.2) return false;
    var spread = Math.sqrt((tx - sx) * (tx - sx) + (ty - sy) * (ty - sy));
    return spread > fore * 0.1;
  }

  /** 单手二次精修：以整身模型的腕/中指掌指关节定位 ROI，256×256 重回归 21 点
   *  - ROI 用“腕 → 中指掌指关节”的手掌尺度定向，比手部点包围盒稳定（侧视重叠时不致被另一只手拉偏）
   *  - 手部整组缺失时（侧视被躯干挡住）退化为“肘 → 腕”方向的外推 ROI
   *  - 多假设：首选 ROI 的 4 个关键点质量不足时，再用更宽松的 ROI 重跑一次，取质量更高者
   *  返回 { pts, side, stage, tips } 或 null */
  function refineHand(srcCanvas, pts, base) {
    var W = srcCanvas.width;
    var H = srcCanvas.height;
    var wOff = base * 3;
    var bodyWrist = base === HAND_BASE[0] ? 9 : 10;
    var bodyElbow = base === HAND_BASE[0] ? 7 : 8;
    var wx, wy;
    if (pts[wOff + 2] >= 0.15) {
      wx = pts[wOff] * W;
      wy = pts[wOff + 1] * H;
    } else if (pts[bodyWrist * 3 + 2] >= 0.2) {
      // 整身手部整组缺失时，用人体腕关节当锚点（水下侧视被身体挡住很常见）
      wx = pts[bodyWrist * 3] * W;
      wy = pts[bodyWrist * 3 + 1] * H;
    } else {
      return null;
    }

    var mOff = (base + 9) * 3;               // 中指掌指关节（手掌末端）
    var dirX = 0, dirY = 0, palm = 0, hasDir = false;
    if (pts[mOff + 2] >= 0.2) {
      var ax = pts[mOff] * W - wx;
      var ay = pts[mOff + 1] * H - wy;
      palm = Math.sqrt(ax * ax + ay * ay);
      if (palm > 1.5) { dirX = ax / palm; dirY = ay / palm; hasDir = true; }
    }
    var fore = 0;
    if (pts[bodyElbow * 3 + 2] >= 0.2) {
      var ex = wx - pts[bodyElbow * 3] * W;
      var ey = wy - pts[bodyElbow * 3 + 1] * H;
      fore = Math.sqrt(ex * ex + ey * ey);
      // 手部点不足时用前臂方向估手的方向（手长约为前臂的 0.75 倍）
      if (!hasDir && fore > 2) { dirX = ex / fore; dirY = ey / fore; hasDir = true; }
    }

    // 手部包围盒：剔除离腕过远的离群点（整身模型在四肢重叠时常混入另一只手/前臂的点）
    var refLen = palm > 1.5 ? palm : (fore > 2 ? fore * 0.9 : 0);
    var lim = refLen > 0 ? refLen * 3.6 : Infinity;
    var x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity, n = 0;
    for (var k = 0; k < 21; k++) {
      var o = (base + k) * 3;
      if (pts[o + 2] < 0.2) continue;
      var px = pts[o] * W, py = pts[o + 1] * H;
      if (Math.sqrt((px - wx) * (px - wx) + (py - wy) * (py - wy)) > lim) continue;
      if (px < x1) x1 = px;
      if (px > x2) x2 = px;
      if (py < y1) y1 = py;
      if (py > y2) y2 = py;
      n++;
    }
    var ext = n >= 4 ? Math.max(x2 - x1, y2 - y1) : 0;

    // 手长约等于 2.6 倍腕→掌指关节距离；手部点不足时按前臂长度估（手长 ≈ 0.75 前臂）
    var side;
    if (palm > 1.5) side = Math.max(palm * 2.7, ext * 1.15, 44);
    else if (fore > 2) side = Math.max(fore * 1.05, 44);
    else if (ext > 0) side = Math.max(ext * 1.5, 44);
    else return null;
    if (!(side > 16) || !isFinite(side)) return null;
    // ROI 上限：手掌尺度估错时会得到几百像素的 ROI，把半幅画面塞进 256 输入，
    // 手部只占几十像素、回归必然发散。用同侧前臂长度给一个物理上限。
    if (fore > 2) side = Math.min(side, Math.max(fore * 3.0, 70));
    side = Math.min(side, Math.max(W, H) * 1.5);

    function rectAt(s, along) {
      var cx, cy;
      if (hasDir) { cx = wx + dirX * s * along; cy = wy + dirY * s * along; }
      else { cx = (x1 + x2) / 2; cy = (y1 + y2) / 2; }
      return { x: cx - s / 2, y: cy - s / 2, w: s, h: s };
    }

    function runROI(rect) {
      if (!(rect.w > 16) || !isFinite(rect.x) || !isFinite(rect.y)) return Promise.resolve(null);
      var data = cropInput(handCtx, HAND_SIZE, HAND_SIZE, srcCanvas, rect, false, handBuf);
      var input = new ort.Tensor('float32', data, [1, 3, HAND_SIZE, HAND_SIZE]);
      return engine.hand.run({ input: input }).then(function (res) {
        var tX = res[engine.hand.outputNames[0]];
        var tY = res[engine.hand.outputNames[1]];
        var nX = tX.dims[2];
        var nY = tY.dims[2];
        var out = new Float32Array(21 * 3);
        try {
          for (var j = 0; j < 21; j++) {
            var rx = argmaxSoft(tX.data, j * nX, nX);
            var ry = argmaxSoft(tY.data, j * nY, nY);
            out[j * 3] = (rect.x + rx.pos / 2 / HAND_SIZE * rect.w) / W;
            out[j * 3 + 1] = (rect.y + ry.pos / 2 / HAND_SIZE * rect.h) / H;
            out[j * 3 + 2] = Math.min(rx.score, ry.score);
          }
        } finally {
          disposeTensor(input);
          disposeResult(res);
        }
        var tips = (out[2] + out[14] + out[38] + out[62]) / 4;   // 腕 / 拇指尖 / 中指尖 / 小指尖
        // 解码出的腕若离先验腕过远，说明 ROI 里多半是另一只手或背景：按距离扣分后再比较
        var dw = Math.sqrt((out[0] * W - wx) * (out[0] * W - wx) + (out[1] * H - wy) * (out[1] * H - wy));
        var q = tips - Math.min(1, dw / (rect.w * 0.35)) * 0.3;
        return { pts: out, q: q, tips: tips, rect: rect };
      }).catch(function () {
        disposeTensor(input);
        return null;
      });
    }

    return runROI(rectAt(side, hasDir ? 0.42 : 0)).then(function (r1) {
      if (r1) r1.stage = 1;
      if (r1 && r1.q >= 0.55) return r1;
      // 手部入水 / 手指并拢 / 两只手重叠时首选 ROI 容易欠框，放宽 35% 再跑一次
      return runROI(rectAt(side * 1.35, hasDir ? 0.5 : 0)).then(function (r2) {
        if (r2) r2.stage = 2;
        if (!r2) return r1;
        return (!r1 || r2.q > r1.q) ? r2 : r1;
      });
    }).then(function (r) {
      if (!r || r.tips < 0.25) return null;   // 整体太虚：这只手不画，宁缺勿错
      // 解码腕离先验腕超过 ROI 半边：说明框内不是目标手（多半另一只手/头部），弃用
      var dw = Math.sqrt((r.pts[0] * W - wx) * (r.pts[0] * W - wx) +
        (r.pts[1] * H - wy) * (r.pts[1] * H - wy));
      if (dw > r.rect.w * 0.5) return null;
      return { pts: r.pts, side: r.rect.w, stage: r.stage, tips: r.tips };
    });
  }

  /** 双手依次精修，命中则覆盖整身模型的手部 21 点；返回 { hit, detail } 供诊断 */
  function refineHands(srcCanvas, pts) {
    var detail = { L: null, R: null };
    var chain = Promise.resolve(false);
    HAND_BASE.forEach(function (base, hi) {
      var sideKey = hi === 0 ? 'L' : 'R';
      chain = chain.then(function (hit) {
        // refineHand 在手部点太少/ROI 过小时同步返回 null，必须先包成 Promise，
        // 否则 .then 抛 TypeError 会把整帧姿态判为失败（历史问题：该帧被旧实现沿用前一帧）
        return Promise.resolve(refineHand(srcCanvas, pts, base)).then(function (r) {
          var W = srcCanvas.width;
          var H = srcCanvas.height;
          // 精修失败时清空这只手的 21 点：宁可无手，也不画整身模型里错位的手部点
          var zero = function () {
            for (var z = 0; z < 21; z++) {
              pts[(base + z) * 3] = 0;
              pts[(base + z) * 3 + 1] = 0;
              pts[(base + z) * 3 + 2] = 0;
            }
          };
          if (!r) {
            zero();
            detail[sideKey] = { stage: 0 };
            return hit;
          }
          var ref = r.pts;
          var ok = 0;
          for (var k = 0; k < 21; k++) {
            if (ref[k * 3 + 2] < HAND_SCORE_MIN) continue;
            pts[(base + k) * 3] = ref[k * 3];
            pts[(base + k) * 3 + 1] = ref[k * 3 + 1];
            pts[(base + k) * 3 + 2] = ref[k * 3 + 2];
            ok++;
          }
          if (!handPlausible(pts, base, W, H)) {
            zero();
            detail[sideKey] = { stage: -1, side: Math.round(r.side), tips: Math.round(r.tips * 100) / 100 };
            return hit;
          }
          detail[sideKey] = {
            stage: r.stage,
            side: Math.round(r.side),
            tips: Math.round(r.tips * 100) / 100,
            ok: ok,
            wrist: Math.round(pts[base * 3 + 2] * 100) / 100,
            tipConf: [4, 12, 20].map(function (t) {
              return Math.round(pts[(base + t) * 3 + 2] * 100) / 100;
            })
          };
          return ok >= 12 ? true : hit;
        });
      });
    });
    return chain.then(function (hit) { return { hit: hit, detail: detail }; });
  }

  /** 17 个人体点的平均置信度：低于阈值说明这一帧整体姿态不可信（宁可空着，不画错骨头） */
  function bodyMean(pts) {
    var sum = 0;
    for (var k = 0; k < NUM_KPT; k++) sum += Math.max(0, pts[k * 3 + 2]);
    return sum / NUM_KPT;
  }

  // ---------------------------------------------------------------- 平滑（零相位）
  /* 离线数据可用居中滤波：前后帧等权参与，不产生时间滞后 */
  function smoothKeypoints(frames, count) {
    if (count < 3) return;
    var src = frames.slice();
    for (var i = 1; i < count - 1; i++) {
      for (var k = 0; k < KPT_TOTAL; k++) {
        var o = (i * KPT_TOTAL + k) * 3;
        var p = ((i - 1) * KPT_TOTAL + k) * 3;
        var n = ((i + 1) * KPT_TOTAL + k) * 3;
        if (src[o + 2] <= 0 || src[p + 2] <= 0 || src[n + 2] <= 0) continue;
        frames[o] = src[o] * 0.5 + src[p] * 0.25 + src[n] * 0.25;
        frames[o + 1] = src[o + 1] * 0.5 + src[p + 1] * 0.25 + src[n + 1] * 0.25;
      }
    }
  }

  // ---------------------------------------------------------------- 抽帧识别
  function waitEvent(el, name, timeout) {
    return new Promise(function (resolve, reject) {
      var done = false;
      function fire(fn, arg) {
        if (done) return;
        done = true;
        el.removeEventListener(name, onOk);
        el.removeEventListener('error', onErr);
        clearTimeout(timer);
        fn(arg);
      }
      function onOk(e) { fire(resolve, e); }
      function onErr() { fire(reject, new Error('媒体解码失败')); }
      var timer = timeout ? setTimeout(function () {
        fire(reject, new Error('等待 ' + name + ' 超时'));
      }, timeout) : null;
      el.addEventListener(name, onOk);
      el.addEventListener('error', onErr);
    });
  }

  /** seek 到 t 并校验实际落点。
   *  旧实现只要收到 seeked 就认为成功，无法发现“解码器返回的仍是上一帧/第 0 帧”的情况；
   *  现在要求 |currentTime - t| ≤ SEEK_TOL，偏差过大重试一次，仍偏差则判该帧失败（标无点）。
   *  settle=true 时再等一次 rVFC 呈现回调，确保 drawImage 拿到的是新解码帧
   *  （真机上观察到开头连续 3 次 seek 画到同一张画面的问题）。 */
  function seek(video, t, settle, tol) {
    var maxDrift = (typeof tol === 'number' && tol > 0) ? tol : SEEK_TOL;
    return new Promise(function (resolve, reject) {
      var done = false;
      var retried = false;
      var timer = null;
      function finish(fn, arg) {
        if (done) return;
        done = true;
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
        clearTimeout(timer);
        fn(arg);
      }
      function presented() {
        if (!settle || !video.requestVideoFrameCallback) {
          finish(resolve, video.currentTime);
          return;
        }
        var fired = false;
        video.requestVideoFrameCallback(function (now, meta) {
          if (fired) return;
          fired = true;
          // mediaTime 是实际呈现帧的时间戳，用它把骨架和画面帧真正对齐
          finish(resolve, meta && isFinite(meta.mediaTime) ? meta.mediaTime : video.currentTime);
        });
        setTimeout(function () {
          if (!fired) { fired = true; finish(resolve, video.currentTime); }
        }, 120);
      }
      function onSeeked() {
        var drift = Math.abs(video.currentTime - t);
        if (drift > maxDrift && !retried) {
          retried = true;
          try { video.currentTime = t; } catch (e) { finish(reject, e); }
          return;
        }
        if (drift > maxDrift) {
          finish(reject, new Error('跳帧未对齐（目标 ' + t.toFixed(3) +
            's，实际 ' + video.currentTime.toFixed(3) + 's）'));
          return;
        }
        presented();
      }
      function onError() { finish(reject, new Error('视频解码失败')); }
      timer = setTimeout(function () { finish(reject, new Error('跳帧超时')); }, SEEK_TIMEOUT);
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onError);
      try {
        video.currentTime = t;
      } catch (e) {
        finish(reject, e);
      }
    });
  }

  function makeFrameCanvas(srcW, srcH) {
    var longSide = Math.max(srcW, srcH);
    var scale = Math.min(1, 640 / longSide);
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round(srcW * scale));
    canvas.height = Math.max(2, Math.round(srcH * scale));
    return canvas;
  }

  /** 探测视频实际帧率（短时播放采样 rVFC 的 mediaTime 间隔），失败回落 30fps */
  function probeFps(video) {
    if (!video.requestVideoFrameCallback) return Promise.resolve(30);
    return new Promise(function (resolve) {
      var times = [];
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        try { video.pause(); } catch (e) { /* noop */ }
        var ds = [];
        for (var i = 1; i < times.length; i++) {
          var d = times[i] - times[i - 1];
          if (d > 0.001 && d < 0.5) ds.push(d);
        }
        ds.sort(function (a, b) { return a - b; });
        var med = ds.length ? ds[Math.floor(ds.length / 2)] : 1 / 30;
        var fps = Math.round(1 / med);
        resolve(Math.max(5, Math.min(60, fps || 30)));
      }
      function onFrame(now, meta) {
        times.push(meta.mediaTime);
        if (times.length >= 12) { finish(); return; }
        if (!done) video.requestVideoFrameCallback(onFrame);
      }
      video.requestVideoFrameCallback(onFrame);
      var p = video.play();
      if (p && p.catch) p.catch(finish);
      setTimeout(finish, 1600);
    });
  }

  /** 检测框序列 → 每帧人体框。
   *  只做“前后都有锚点且间隔 ≤ MAX_INTERP_GAP”的线性插值：
   *  首个锚点之前、末个锚点之后、以及检测空洞过大的区间一律返回 null（该帧无框），
   *  绝不用未来帧/久远帧的框去填充。历史问题是“把第一个（很可能是错的）框外推到开头”，
   *  导致整段画面都在错误的区域上做姿态推理，产出的骨架位置全错。 */
  function trackBoxes(dets, count) {
    var boxes = new Array(count);
    if (!dets.length) return boxes;

    var keep = dets.slice().sort(function (a, b) { return a.i - b.i; });
    // 局部连续性剔除：只与相邻锚点比较尺度（3.2 倍以内视为同一目标），
    // 避免全局中位数把“开头较远、后段较近”的合法小框误删，也避免留下岸上/邻道的错误大框。
    var sizes = keep.map(function (d) { return Math.sqrt(Math.max(1, d.box.w * d.box.h)); });
    keep = keep.filter(function (d, k) {
      var s = sizes[k];
      var ok = false;
      [k - 1, k + 1].forEach(function (m) {
        if (m < 0 || m >= sizes.length) return;
        if (s > sizes[m] * 0.31 && s < sizes[m] * 3.2) ok = true;
      });
      return keep.length === 1 ? true : ok;
    });
    if (!keep.length) return boxes;

    for (var i = 0; i < count; i++) {
      var di = -1;
      for (var k = 0; k < keep.length; k++) {
        if (keep[k].i <= i) di = k; else break;
      }
      if (di < 0) continue;                             // 首个锚点之前：无框
      var a = keep[di];
      if (a.i === i) {
        boxes[i] = a.box;
        continue;
      }
      var b = keep[di + 1];
      if (!b) continue;                                 // 末个锚点之后：无框
      if (b.i - a.i > MAX_INTERP_GAP) continue;         // 检测空洞过大：无框
      var t = (i - a.i) / (b.i - a.i);
      boxes[i] = {
        x: a.box.x + (b.box.x - a.box.x) * t,
        y: a.box.y + (b.box.y - a.box.y) * t,
        w: a.box.w + (b.box.w - a.box.w) * t,
        h: a.box.h + (b.box.h - a.box.h) * t
      };
    }

    // 居中滑动平均（零相位，跳过无框帧；不跨越无框区间）
    var radius = Math.max(2, Math.round(DET_INTERVAL * 1.5));
    var sm = new Array(count);
    for (var f = 0; f < count; f++) {
      if (!boxes[f]) { sm[f] = null; continue; }
      var sx = 0, sy = 0, sw = 0, sh = 0, c = 0;
      for (var g = Math.max(0, f - radius); g <= Math.min(count - 1, f + radius); g++) {
        if (!boxes[g]) continue;
        sx += boxes[g].x; sy += boxes[g].y; sw += boxes[g].w; sh += boxes[g].h; c++;
      }
      sm[f] = c ? { x: sx / c, y: sy / c, w: sw / c, h: sh / c } : boxes[f];
    }
    return sm;
  }

  // ---------------------------------------------------------------- 水面边缘剖面
  /* 骨骼点不含水面信息，标定后还需要逐帧微调水位。分析阶段把每一帧沿高度方向的
   * 水平边缘强度（分成 8 个横向带）量化存下来：水线是一条直线，斜置时各带的 y 不同，
   * 所以按带存而不是整行求一个平均，否则斜线会被抹平。标定后直接在这份剖面上搜索，
   * 不必为了校正水位再解码一遍视频。 */
  function makeEdgeStore(count, rows) {
    return {
      bands: 8,
      rows: rows,
      data: new Uint8Array(count * rows * 8)
    };
  }

  /** 计算一帧的边缘剖面并写入 store[idx]。灰度取 0.299R+0.587G+0.114B，
   *  行方向用 y-1 与 y+1 的差（对水平边缘最敏感）。 */
  function writeEdgeFrame(store, idx, c2d, canvas) {
    var w = canvas.width;
    var h = canvas.height;
    if (!w || !h || store.rows !== h) return;
    var bands = store.bands;
    var px = c2d.getImageData(0, 0, w, h).data;
    var base = idx * h * bands;
    var stepX = Math.max(1, Math.round(w / (bands * 36)));
    for (var y = 1; y < h - 1; y++) {
      var o0 = (y - 1) * w * 4;
      var o1 = (y + 1) * w * 4;
      var rowOff = base + y * bands;
      for (var b = 0; b < bands; b++) {
        var x0 = Math.floor(b * w / bands);
        var x1 = Math.floor((b + 1) * w / bands);
        var sum = 0;
        var n = 0;
        for (var x = x0; x < x1; x += stepX) {
          var p0 = o0 + x * 4;
          var p1 = o1 + x * 4;
          var g0 = px[p0] * 0.114 + px[p0 + 1] * 0.587 + px[p0 + 2] * 0.299;
          var g1 = px[p1] * 0.114 + px[p1 + 1] * 0.587 + px[p1 + 2] * 0.299;
          sum += g1 > g0 ? g1 - g0 : g0 - g1;
          n++;
        }
        var v = n ? sum / n : 0;
        store.data[rowOff + b] = v > 255 ? 255 : v | 0;
      }
    }
  }

  // ---------------------------------------------------------------- 水面区域网格（池底机位）
  /* 池底机位的水面成像是一个区域而不是一条线，边缘可能出现在任意方向（闭合轮廓的
   * 侧边接近竖直，开放边界接近水平），因此不能复用只沿 y 求差的 8 带剖面。
   * 分析阶段逐帧把画面降到 64×48 的归一化网格，存两类量：
   *   gx / gy  相邻网格的灰度差（单位：灰度级/格），用于找边界
   *   lum      网格平均灰度，用于算区域内外亮度差（没有这个量就无法给出可解释的对比度判据）
   * 这里同样只存网格、不存原图：后续标定/切换模式都不需要重新解码视频。 */
  function makePlaneStore(count) {
    return {
      gw: PLANE_GW,
      gh: PLANE_GH,
      count: count,
      data: new Uint8Array(count * PLANE_GW * PLANE_GH * 3)
    };
  }

  var planeMid = document.createElement('canvas');
  planeMid.width = 192;
  planeMid.height = 144;
  var planeMidCtx = planeMid.getContext('2d', { willReadFrequently: true });
  var planeCv = document.createElement('canvas');
  planeCv.width = PLANE_GW;
  planeCv.height = PLANE_GH;
  var planeCtx = planeCv.getContext('2d', { willReadFrequently: true });

  /** 把一帧降采样到 64×48 网格并写入平面剖面 store[idx]：
   *  先缩到 192×144 再缩到 64×48（一步 17 倍下采样会丢像素、把边界打碎），
   *  灰度按 0.299/0.587/0.114 计算。 */
  function writePlaneFrame(store, idx, srcCanvas) {
    var gw = store.gw;
    var gh = store.gh;
    try {
      planeMidCtx.drawImage(srcCanvas, 0, 0, planeMid.width, planeMid.height);
      planeCtx.drawImage(planeMid, 0, 0, gw, gh);
    } catch (e) {
      return;
    }
    var px = planeCtx.getImageData(0, 0, gw, gh).data;
    var base = idx * gw * gh * 3;
    var lum = new Float32Array(gw * gh);
    for (var p = 0; p < gw * gh; p++) {
      var i = p * 4;
      lum[p] = px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114;
    }
    for (var y = 0; y < gh; y++) {
      for (var x = 0; x < gw; x++) {
        var c = y * gw + x;
        var xl = lum[y * gw + Math.max(0, x - 1)];
        var xr = lum[y * gw + Math.min(gw - 1, x + 1)];
        var yt = lum[Math.max(0, y - 1) * gw + x];
        var yb = lum[Math.min(gh - 1, y + 1) * gw + x];
        var gx = Math.abs(xr - xl) / 2;
        var gy = Math.abs(yb - yt) / 2;
        var o = base + c * 3;
        store.data[o] = gx > 255 ? 255 : gx | 0;
        store.data[o + 1] = gy > 255 ? 255 : gy | 0;
        store.data[o + 2] = lum[c] > 255 ? 255 : lum[c] | 0;
      }
    }
  }

  function analyzeVideo(item, onProgress) {
    var video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = item.url;

    var dur = 0;
    var t0 = 0;
    var srcW = 0;   // 必须在 releaseVideo() 之前取值：移除 src 后 videoWidth 会归零
    var srcH = 0;

    function releaseVideo() {
      try { video.pause(); } catch (e) { /* noop */ }
      try { video.removeAttribute('src'); video.load(); } catch (e) { /* noop */ }
    }

    return waitEvent(video, 'loadedmetadata', 20000).then(function () {
      if (!video.videoWidth || !video.videoHeight) throw new Error('无法读取视频尺寸');
      dur = video.duration;
      srcW = video.videoWidth;
      srcH = video.videoHeight;
      if (!isFinite(dur) || dur <= 0) throw new Error('无法读取视频时长');
      return probeFps(video);
    }).then(function (nativeFps) {
      t0 = performance.now();
      detPerf.runs = 0;    // V0.402：每次识别单独计时，不跨视频累加
      detPerf.ms = 0;
      try { video.currentTime = 0; } catch (e) { /* noop */ }

      // 自适应逐帧采样：短片按原生帧率跑满（10s@30fps=300 帧、10s@60fps=600 帧），
      // 长度增加时按档位降采样；帧预算随视频长度动态放开，硬上限 FRAME_BUDGET_MAX。
      var nativeCap = Math.min(nativeFps, NATIVE_FPS_CAP);
      var targetFps = dur <= 30 ? nativeCap
        : dur <= 90 ? Math.min(nativeCap, 60)
        : dur <= 240 ? Math.min(nativeCap, 30)
        : Math.min(nativeCap, 16);
      var budget = Math.max(MAX_FRAMES, Math.min(FRAME_BUDGET_MAX, Math.ceil(dur * nativeCap)));
      var count = Math.max(1, Math.min(budget, Math.floor(dur * targetFps)));
      var step = dur / count;
      var times = new Float32Array(count);
      for (var i = 0; i < count; i++) {
        times[i] = Math.min(dur - 0.005, (i + 0.5) * step);
      }
      var fps = count / dur;
      // 对齐容差收紧到约半帧，保证记录下来的时间戳就是画面帧的时间戳
      var seekTol = Math.max(0.004, Math.min(SEEK_TOL, 0.55 / Math.max(1, nativeFps)));

      var canvas = makeFrameCanvas(video.videoWidth, video.videoHeight);
      var c2d = canvas.getContext('2d', { willReadFrequently: true });

      // 横卧泳者（池边侧视）在直立人先验下常被检成窄条或检不到；把画面逆时针旋转 90°
      // 再检一次，命中率和框尺寸都明显更好。检测框映射回原方向坐标后与主方向结果合并。
      var rotCanvas = null, rotC2d = null;
      function detectRotated(srcCanvas) {
        if (!rotCanvas) {
          rotCanvas = document.createElement('canvas');
          rotCanvas.width = srcCanvas.height;
          rotCanvas.height = srcCanvas.width;
          rotC2d = rotCanvas.getContext('2d', { willReadFrequently: true });
        }
        rotC2d.setTransform(1, 0, 0, 1, 0, 0);
        rotC2d.clearRect(0, 0, rotCanvas.width, rotCanvas.height);
        rotC2d.translate(0, rotCanvas.height);
        rotC2d.rotate(-Math.PI / 2);
        rotC2d.drawImage(srcCanvas, 0, 0);
        rotC2d.setTransform(1, 0, 0, 1, 0, 0);
        return detectPersons(detectInput(rotCanvas)).then(function (l) {
          if (l.length) return l;
          return detectPersons(detectInput(rotCanvas), DET_SCORE_FALLBACK);
        }).then(function (list) {
          return list.map(function (b) {
            return { x: srcCanvas.width - (b.y + b.h), y: b.x, w: b.h, h: b.w, score: b.score };
          });
        });
      }

      // ---- 逐帧人体检测（V0.2）：每帧都检测，保留全部人体框
      // 只做检测、不做姿态：逐帧检测比“每隔几帧检测再插值”更能覆盖多人/遮挡变化，
      // 且总耗时远低于原来的整身 133 点 + 双手回归。
      var boxFrames = new Array(count);
      var edgeStore = makeEdgeStore(count, canvas.height);
      var planeStore = makePlaneStore(count);
      var probeFails = 0;
      var maxPersons = 0;
      var multiFrames = 0;     // 检出 ≥2 人的帧数（用于“多人”提示）
      var hits = 0;            // 至少检出 1 人的帧数
      var lastDetErr = '';
      // V0.3 姿态统计
      var poseMs = 0;          // 姿态推理累计耗时
      var poseFrames = 0;      // 至少一人拿到关键点的帧数
      var poseSkips = 0;       // 姿态推理失败/不可信的次数
      var kptPersons = 0;      // 成功拿到关键点的人次
      if (DIAG) {
        diagCur = {
          name: item.name, dur: dur, nativeFps: nativeFps, count: count,
          srcW: video.videoWidth, srcH: video.videoHeight,
          times: Array.prototype.slice.call(times),
          frames: []
        };
        window.__diag.runs.push(diagCur);
      }

      var chain = Promise.resolve();
      for (var i = 0; i < count; i++) {
        (function (idx) {
          chain = chain.then(function () {
            return seek(video, times[idx], idx < 5, seekTol).then(function (actualT) {
              // 记录实际呈现帧的时间戳；播放端用它与 video.currentTime 对齐
              var gotT = (typeof actualT === 'number' && isFinite(actualT)) ? actualT : video.currentTime;
              if (idx > 0 && gotT <= times[idx - 1]) gotT = times[idx - 1] + 0.0005;
              times[idx] = Math.max(0, Math.min(dur - 0.001, gotT));
              c2d.drawImage(video, 0, 0, canvas.width, canvas.height);
              // 水面线/水面区域的自校正数据：与检测用同一帧，保证时间一致
              writeEdgeFrame(edgeStore, idx, c2d, canvas);
              writePlaneFrame(planeStore, idx, canvas);
              if (idx === 0) {
                // 缩略图属于“锦上添花”：生成失败（画布过大/内存紧张）只跳过，
                // 不能影响识别本身，也不向用户报错
                try {
                  var thumbCanvas = document.createElement('canvas');
                  thumbCanvas.width = 320;
                  thumbCanvas.height = 180;
                  thumbCanvas.getContext('2d', { willReadFrequently: true })
                    .drawImage(canvas, 0, 0, 320, 180);
                  item.thumb = thumbCanvas.toDataURL('image/jpeg', 0.72);
                } catch (e) {
                  item.thumb = '';
                  console.warn('[缩略图失败·已跳过]', item.name, e && e.message);
                }
                item.duration = dur;
              }
              return detectPersons(detectInput(canvas)).then(function (list) {
                // 常规阈值没检到人：放宽阈值再试一次（水下/逆光/远景）
                if (list.length) return list;
                return detectPersons(detectInput(canvas), DET_SCORE_FALLBACK);
              }).then(function (list) {
                // 主方向没检出或最高分偏低：旋转画面复核，取更可信的框
                var best = 0;
                for (var bi = 0; bi < list.length; bi++) {
                  if (list[bi].score > best) best = list[bi].score;
                }
                if (list.length && best >= DET_RECHECK_SCORE) return list;
                return detectRotated(canvas).then(function (rot) {
                  if (!rot.length) return list;
                  return mergeDetBoxes(list, rot);
                });
              }).then(function (list) {
                if (list.length) {
                  hits += 1;
                  if (list.length > maxPersons) maxPersons = list.length;
                  if (list.length >= 2) multiFrames += 1;
                }
                // V0.3：对每个框跑整身 133 点姿态（最多 4 人；顺序执行，避免并发占满 wasm 堆）
                var maxPose = Math.min(list.length, POSE_MAX_PERSONS);
                var klist = new Array(list.length);
                var pchain = Promise.resolve();
                var kptInFrame = 0;
                for (var pi = 0; pi < maxPose; pi++) {
                  (function (pIdx) {
                    pchain = pchain.then(function () {
                      var rect = cropRectFor(list[pIdx], canvas.width, canvas.height);
                      if (!rect) return;
                      var t1 = performance.now();
                      return poseKeypoints(canvas, rect).then(function (full) {
                        poseMs += performance.now() - t1;
                        if (!full) { poseSkips += 1; return; }
                        // V0.282：模型仍输出 133 点，入库前裁剪为 81 点（面部只留 16 点）
                        var pts = trimKpts(full);
                        var mean = bodyMean(pts);
                        if (mean < POSE_MIN_MEAN) { poseSkips += 1; return; }
                        // 关键点已是整幅画面归一化坐标，与框同坐标系，绘制时无需再换算
                        for (var q = 0; q < KPT_TOTAL; q++) {
                          if (pts[q * 3 + 2] < KPT_SCORE_MIN) { pts[q * 3] = 0; pts[q * 3 + 1] = 0; }
                        }
                        klist[pIdx] = { k: pts, mean: mean };
                        kptInFrame += 1;
                      }).catch(function (err) {
                        poseMs += performance.now() - t1;
                        poseSkips += 1;
                        lastDetErr = lastDetErr || ('姿态：' + (err && err.message ? err.message : err));
                      });
                    });
                  })(pi);
                }
                return pchain.then(function () {
                  if (kptInFrame) { poseFrames += 1; kptPersons += kptInFrame; }
                  // 归一化坐标：与播放区画布尺寸解耦，换分辨率也能正确落位
                  boxFrames[idx] = list.map(function (b, bi) {
                    var o = {
                      x: b.x / canvas.width,
                      y: b.y / canvas.height,
                      w: b.w / canvas.width,
                      h: b.h / canvas.height,
                      s: Math.round(b.score * 1000) / 1000
                    };
                    if (klist[bi]) { o.k = klist[bi].k; o.km = Math.round(klist[bi].mean * 1000) / 1000; }
                    return o;
                  });
                  if (DIAG) {
                    diagCur.frames.push({
                      i: idx, t: times[idx],
                      boxes: boxFrames[idx].map(function (b) {
                        return { x: b.x, y: b.y, w: b.w, h: b.h, s: b.s, km: b.km || 0 };
                      })
                    });
                  }
                });
              });
            }).catch(function (err) {
              // 单帧失败：该帧记为无框，绝不沿用前一帧
              probeFails += 1;
              boxFrames[idx] = [];
              lastDetErr = err && err.message ? err.message : String(err);
              console.warn('[跳过帧·检测]', item.name, '帧 ' + idx + '/' + count,
                't=' + times[idx].toFixed(2) + 's', lastDetErr);
            }).then(function () {
              onProgress(0.05 + 0.93 * (idx + 1) / count);
            });
          });
        })(i);
      }

      return chain.then(function () {
        releaseVideo();
        if (probeFails >= count) {
          throw new Error('逐帧检测全部失败：' + (lastDetErr || 'unknown'));
        }
        if (hits / count < 0.05) throw new Error('无人体');
        var totalMs = performance.now() - t0;
        var maxGap = 0;
        for (var gi = 1; gi < count; gi++) maxGap = Math.max(maxGap, times[gi] - times[gi - 1]);
        var out = {
          version: 3,
          fps: fps,
          count: count,
          times: times,
          boxes: boxFrames,
          edge: edgeStore,
          plane: planeStore,
          srcW: srcW,
          srcH: srcH,
          duration: dur,
          nativeFps: nativeFps,
          align: {
            budget: budget,
            targetFps: targetFps,
            maxGapMs: Math.round(maxGap * 1000),
            maxGapFrames: Math.round(maxGap * nativeFps * 100) / 100
          },
          thumb: item.thumb,
          stats: {
            totalMs: Math.round(totalMs),
            msPerFrame: Math.round(totalMs / count),
            detCalls: count,
            nativeFps: nativeFps,
            skippedDet: probeFails,
            lastDetErr: lastDetErr,
            maxPersons: maxPersons,
            multiFrames: multiFrames,
            hitFrames: hits,
            anchors: count,
            srcW: srcW,
            srcH: srcH,
            poseMs: Math.round(poseMs),
            poseFrames: poseFrames,
            poseSkips: poseSkips,
            kptPersons: kptPersons,
            // V0.402：后端与单次耗时，供播放器标识与 A/B 对照使用
            backend: {
              requested: backendInfo.requested,
              actual: backendInfo.actual,
              degraded: backendInfo.degraded,
              reason: backendInfo.reason,
              adapter: backendInfo.adapter
            },
            detMs: Math.round(detPerf.ms),
            detRuns: detPerf.runs,
            poseRuns: kptPersons
          }
        };
        // 蛙泳分段：基于关键点的规则型分段（无骨骼数据时返回 null）
        // 球类项目只做骨骼识别，不套用泳姿分段，避免把蛙泳阶段写到球类结果里
        out.phases = item.sport ? null : buildPhases(out);
        return out;
      });
    }).catch(function (err) {
      releaseVideo();
      throw err;
    });
  }

  // ---------------------------------------------------------------- 识别队列
  function enqueue(item) {
    queue.push(item);
    pump();
  }

  /** 识别完成后把待判页签定位到该视频的归档视角，避免它从当前视角列表里“消失” */
  function focusJudgeItemView(item) {
    if (!item || item.kind === 'std' || item.sport) return '';
    var entry = entryOf(item);
    if (entry !== curEntry && !isEntryKey(entry)) return '';
    var vb = judgeViewOfItem(item);
    if (vb.pending) return '';
    var target = vb.key || 'unknown';
    if (entry === curEntry && target === curJudgeView) return '';
    judgeViewByEntry[entry] = target;
    saveJudgeViewMap(judgeViewByEntry);
    if (entry !== curEntry) return target;
    curJudgeView = target;
    judgeViewAuto = false;
    if (curTab === 'judge') {
      if (activeId && activeId !== item.id) closePlayer();
      showBanner('「' + item.name + '」已识别为' +
        (target === 'unknown' ? '「无法判断视角」' : '「' + viewName(target) + '」') +
        '，已切到该视角列表。');
    }
    return target;
  }

  function pump() {
    if (running) return;
    var item = queue.shift();
    if (!item) return;
    running = true;
    item.status = 'processing';
    item.progress = 0;
    try { render(); } catch (e) { console.warn('[列表刷新失败·已忽略]', e && e.message); }

    var onModelProgress = function (p) {
      item.progress = p * 0.05;                    // 模型下载占整体进度前 5%
      renderStatus(item);
    };

    var work;
    try {
      work = ensureEngine(onModelProgress);
    } catch (e) {
      work = Promise.reject(e);            // 引擎初始化同步抛错也要进入失败分支，不能卡住队列
    }

    work
      .then(function () { return analyzeVideo(item, function (p) { item.progress = p; renderStatus(item); }); })
      .then(function (result) {
        item.status = 'ready';
        item.result = result;
        item.failReason = '';
        if (result.stats) console.log('[识别统计]', item.name, JSON.stringify(result.stats));
        // 先把页签定位到该视频的归档视角，避免识别完成瞬间从当前视角列表里“消失”
        try { focusJudgeItemView(item); } catch (e) { console.warn('[视角定位失败·已忽略]', e && e.message); }
        // V0.26：识别完成后预热轨迹并落库，之后打开直接读缓存
        return persist(item, { critical: true }).then(function (st) {
          if (st && st.ok === false) {
            item.saveFailed = true;
            item.saveError = st.error || 'storage';
            showBanner('识别完成，但本地保存失败（' + item.saveError +
              '）：刷新后该条目会消失，请清理浏览器存储空间后重新上传。');
          } else {
            item.saveFailed = false;
            item.saveError = '';
          }
          // 轨迹缓存失败不影响判定与播放，单独吞掉；球类项目不产出泳姿轨迹，直接跳过
          if (item.sport) return null;
          return ensureTrace(item, true).catch(function (e) {
            console.warn('[轨迹缓存失败·已忽略]', item.name, e && e.message);
            return null;
          });
        });
      })
      .catch(function (err) {
        console.warn('[识别失败]', item.name, err);
        item.status = 'failed';
        item.failReason = err && err.message ? err.message : 'unknown';
        if (!engine) showBanner('模型加载失败，请检查网络与 assets/models 是否完整');
        return persist(item, { critical: true }).then(function (st) {
          if (st && st.ok === false) {
            item.saveFailed = true;
            item.saveError = st.error || 'storage';
          }
        });
      })
      .then(function () {
        item.progress = 1;
        running = false;
        // 队列必须继续走：任何渲染异常都不能把 running 卡在 true
        try { render(); } catch (e) { console.warn('[列表刷新失败·已忽略]', e && e.message); }
        pump();
      });
  }

  // ---------------------------------------------------------------- 本地持久化
  var DB_NAME = 'lifeguard-demo';
  var DB_VERSION = 6;
  var DB_STORE = 'videos';
  var DB_STORE_STD = 'standards';
  var DB_STORE_STD_REF = 'refstandards';   // V0.398：裁判辅助 → 正确动作 独立集合
  var DB_STORE_REF = 'refvideos';          // V0.399：裁判辅助 → 犯规动作 独立集合
  var DB_STORE_TRACE = 'traces';
  var DB_STORE_BALL = 'ballvideos';
  var dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      if (!('indexedDB' in window)) { resolve(null); return; }
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(DB_STORE_STD)) db.createObjectStore(DB_STORE_STD, { keyPath: 'id' });
        // V0.26：轨迹单独存储，避免每次进入页面重复计算；不改动既有两个 store
        if (!db.objectStoreNames.contains(DB_STORE_TRACE)) db.createObjectStore(DB_STORE_TRACE, { keyPath: 'id' });
        // V0.352：球类项目单独一个 store，游泳的 videos / standards 结构与数据都不动
        if (!db.objectStoreNames.contains(DB_STORE_BALL)) db.createObjectStore(DB_STORE_BALL, { keyPath: 'id' });
        // V0.398：裁判辅助 → 正确动作 单独一个 store。升级时只新建空集合，
        // 不迁移、不复制 standards 的既有记录（那些留在 培训 → 标准动作库）。
        if (!db.objectStoreNames.contains(DB_STORE_STD_REF)) db.createObjectStore(DB_STORE_STD_REF, { keyPath: 'id' });
        // V0.399：裁判辅助 → 犯规动作 单独一个 store。升级只新建空集合，
        // 数据由下面的一次性迁移把 videos 复制一份过来（新 id、不共用记录）。
        if (!db.objectStoreNames.contains(DB_STORE_REF)) db.createObjectStore(DB_STORE_REF, { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
    });
    return dbPromise;
  }

  /** 大模型建议是本次浏览器会话的派生结果，不写进 IndexedDB，避免缓存过期和体积膨胀。 */
  function judgeForStore(j) {
    if (!j) return null;
    var o = {};
    Object.keys(j).forEach(function (k) { if (k !== 'coachAI') o[k] = j[k]; });
    return o;
  }

  function persist(item, opts) {
    var critical = !!(opts && opts.critical);
    function fail(name, msg) {
      var err = name || 'storage';
      var detail = msg ? (': ' + msg) : '';
      console.warn(critical ? '[持久化失败]' : '[持久化失败·静默降级]',
        item && item.name, err + detail);
      return { ok: false, error: err + detail };
    }
    return openDB().then(function (db) {
      if (!db) return fail('IndexedDB 不可用', '当前浏览器不支持或已禁用');
      if (!item.file) return { ok: true };
      var storeName = item.sport ? DB_STORE_BALL
        : (item.kind === 'std'
          ? (item.lib === 'ref' ? DB_STORE_STD_REF : DB_STORE_STD)
          : (item.lib === 'ref' ? DB_STORE_REF : DB_STORE));
      return new Promise(function (resolve) {
        var tx;
        try {
          tx = db.transaction(storeName, 'readwrite');
        } catch (e) {
          resolve(fail(e && e.name, e && e.message));
          return;
        }
        var row = {
          id: item.id,
          kind: item.kind || 'judge',
          name: item.name,
          size: item.size,
          duration: item.duration,
          createdAt: item.createdAt,
          status: item.status,
          // 球类项目不写游泳泳姿字段，避免把当前泳姿带进独立 store
          stroke: item.sport ? '' : (item.scene === 'drown' ? '' : (item.stroke || curEntry)),
          scene: item.scene || '',
          // V0.371：溺水分类标记（正确/错误 × 水上/水下），旧记录不写即空串
          drownCat: item.drownCat || '',
          drownMedium: item.drownMedium || '',
          // V0.376：溺水比对参照（正确视频记录 id / 文件名），旧记录为空
          drownRefId: item.drownRefId || '',
          drownRefName: item.drownRefName || '',
          legacyStroke: item.sport ? false : !!item.legacyStroke,
          thumb: item.thumb || '',
          failReason: item.failReason || '',
          fps: item.result ? item.result.fps : 0,
          count: item.result ? item.result.count : 0,
          version: item.result ? (item.result.version || 3) : 1,
          kptCount: KPT_TOTAL,
          kptLayout: KPT_TOTAL,
          times: item.result ? item.result.times : null,
          boxes: item.result && item.result.boxes ? item.result.boxes : null,
          phases: item.result && item.result.phases ? item.result.phases : null,
          showBoxes: item.showBoxes !== false,
          showBones: item.showBones !== false,
          edge: item.result ? item.result.edge : null,
          plane: item.result ? item.result.plane : null,
          srcW: item.result ? item.result.srcW : 0,
          srcH: item.result ? item.result.srcH : 0,
          stats: item.result ? item.result.stats : null,
          calib: item.calib || null,
          calibPlane: item.calibPlane || null,
          viewMode: item.viewMode || 'side',
          viewKey: item.viewKey || '',
          sport: item.sport || '',
          autoView: item.autoView || null,
          alertX: item.alertX || null,
          // 标准动作
          phasesAnnot: item.phasesAnnot || null,
          phaseGroups: item.phaseGroups || null,
          drownAnnot: item.drownAnnot || null,
          annotated: !!item.annotated,
          savedAt: item.savedAt || 0,
          stdCalib: item.stdCalib || null,
          // 待判视频
          judge: judgeForStore(item.judge),
          blob: item.file
        };
        try {
          tx.objectStore(storeName).put(row);
        } catch (e) {
          resolve(fail(e && e.name, e && e.message));
          return;
        }
        tx.oncomplete = function () { resolve({ ok: true }); };
        tx.onerror = function () {
          resolve(fail(tx.error && tx.error.name, tx.error && tx.error.message));
        };
        tx.onabort = function () {
          resolve(fail(tx.error && tx.error.name, tx.error && tx.error.message));
        };
      });
    }).catch(function (e) {
      return fail(e && e.name, e && e.message);
    });
  }

  function removePersisted(id, kind, lib) {
    return openDB().then(function (db) {
      if (!db) return;
      try {
        var storeName = kind === 'std'
          ? (lib === 'ref' ? DB_STORE_STD_REF : DB_STORE_STD)
          : (kind === 'ball' ? DB_STORE_BALL : (lib === 'ref' ? DB_STORE_REF : DB_STORE));
        db.transaction(storeName, 'readwrite').objectStore(storeName).delete(id);
      } catch (e) { /* noop */ }
    });
  }

  /** V0.399：待判视频两个集合各自恢复——train 读 videos，ref 读 refvideos。
   *  行结构与解析完全一致，共用同一个还原函数，不复制第二套实现。 */
  function restore() {
    return restoreJudgeStore(DB_STORE, 'train')
      .then(function () { return restoreJudgeStore(DB_STORE_REF, 'ref'); });
  }

  function restoreJudgeStore(storeName, lib) {
    var target = judgeArrFor(lib);
    return openDB().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          req.onsuccess = function () {
            var rows = req.result || [];
            rows.sort(function (a, b) { return b.createdAt - a.createdAt; });
            rows.forEach(function (row) {
              // 单条记录坏掉只跳过这一条，不能连带打断整个列表的恢复
              try {
                if (!row || !row.blob) return;
                // 向后兼容：V0.2 记录只有方框（没有关键点）；更早记录存的是 133 点（没有方框）。
                // 这两类记录仍可播放，缺哪部分就在面板里说明原因，重新上传即可补齐。
                var v3 = row.version === 3 && row.boxes instanceof Array;
                var v2 = row.version === 2 && row.boxes instanceof Array;
                var legacy = !v3 && !v2 && !!(row.frames && row.kptCount === NUM_WHOLE);
                // 记录里的 blob 可能已被浏览器清理（配额驱逐、清理缓存、隐私模式写入中断）只剩元数据：
                // 此时若仍按 ready 恢复，打开后 createObjectURL 的 blob 无法解码，表现为整块黑屏且没有任何提示。
                var blobOk = row.blob instanceof Blob && row.blob.size > 0;
                var ready = blobOk && row.status === 'ready' && (v3 || v2 || legacy);
                target.push({
                  id: row.id,
                  kind: 'judge',
                  lib: lib,
                  name: row.name,
                  size: row.size,
                  duration: row.duration,
                  createdAt: row.createdAt,
                  status: ready ? 'ready' : 'failed',
                  failReason: ready ? '' : (blobOk ? (row.failReason || '旧数据') : '本地缓存已失效，请重新上传'),
                  scene: row.scene || '',
                  drownCat: row.drownCat || '',
                  drownMedium: row.drownMedium || '',
                  drownRefId: row.drownRefId || '',
                  drownRefName: row.drownRefName || '',
                  stroke: row.scene === 'drown' ? '' : (row.stroke || 'breast'),
                  legacyStroke: row.scene !== 'drown' && !row.stroke,
                  thumb: row.thumb || '',
                  url: URL.createObjectURL(row.blob),
                  file: row.blob,
                  progress: ready ? 1 : 0,
                  legacy: legacy,
                  showBoxes: row.showBoxes !== false,
                  showBones: row.showBones !== false,
                  calib: row.calib || null,
                  calibPlane: row.calibPlane || null,
                  viewMode: row.viewMode === 'bottom' ? 'bottom' : 'side',
                  viewKey: row.viewKey && viewMeta(row.viewKey) ? row.viewKey : legacyViewKey(row.viewMode),
                  autoView: row.autoView && row.autoView.version === VIEW_VERSION ? row.autoView : null,
                  alertX: row.alertX || null,
                  result: ready
                    ? {
                      version: v3 ? 3 : (v2 ? 2 : 1),
                      fps: row.fps,
                      count: row.count,
                      boxes: (v3 || v2) ? normalizeBoxes(row.boxes) : null,
                      phases: v3 ? (row.phases || null) : null,
                      times: row.times ? new Float32Array(row.times) : null,
                      edge: (row.edge && row.edge.data && row.edge.rows) ? row.edge : null,
                      plane: (row.plane && row.plane.data && row.plane.gw) ? row.plane : null,
                      srcW: row.srcW || 0,
                      srcH: row.srcH || 0,
                      stats: row.stats || null
                    }
                    : null
                });
              } catch (e) {
                console.warn('[恢复记录失败·已跳过]', row && row.id, e && e.message);
              }
            });
            resolve();
          };
          req.onerror = function () { resolve(); };
        } catch (e) {
          resolve();
        }
      });
    });
  }

  // ---- V0.399：一次性迁移——把现有待判视频复制一份到「犯规动作」侧
  // 口径：
  //   · 复制时不共用记录：新 id = 'ref-' + 原 id，两侧删除互不影响；
  //   · 只复制泳姿类待判视频：溺水不是泳姿，不在「犯规动作」的 4 泳姿 × 8 视角里，
  //     复制过去也只会变成看不见的冗余数据，故跳过（原记录一条不动）；
  //   · 轨迹（traces）不复制：缺失时会按新 id 自动重算并回写，避免存储翻倍；
  //   · 只做一次：本机标记 + 「目标集合非空则跳过」双保险，避免每次升级重复复制。
  var REF_SPLIT_FLAG = 'lifeguard-refvideos-split-v1';
  var refMigrateResult = null;   // 本次启动的迁移结果，仅供 ?diag=1 核对，不参与业务
  function refSplitDone() {
    try { return localStorage.getItem(REF_SPLIT_FLAG) === '1'; } catch (e) { return false; }
  }
  function markRefSplit() {
    try { localStorage.setItem(REF_SPLIT_FLAG, '1'); } catch (e) { /* 隐私模式：靠非空判断兜底 */ }
  }

  function migrateRefVideos() {
    if (refSplitDone()) return Promise.resolve({ copied: 0, skipped: 'flagged' });
    return openDB().then(function (db) {
      if (!db) return { copied: 0, skipped: 'no-db' };
      return new Promise(function (resolve) {
        var cnt;
        try {
          cnt = db.transaction(DB_STORE_REF, 'readonly').objectStore(DB_STORE_REF).count();
        } catch (e) { resolve({ copied: 0, skipped: 'no-store' }); return; }
        cnt.onsuccess = function () {
          if (cnt.result > 0) { markRefSplit(); resolve({ copied: 0, skipped: 'already-has-data' }); return; }
          var src;
          try {
            src = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).getAll();
          } catch (e) { resolve({ copied: 0, skipped: 'no-store' }); return; }
          src.onsuccess = function () {
            var rows = src.result || [];
            var out, n = 0, skippedDrown = 0;
            try {
              out = db.transaction(DB_STORE_REF, 'readwrite').objectStore(DB_STORE_REF);
            } catch (e) { resolve({ copied: 0, skipped: 'no-store' }); return; }
            rows.forEach(function (row) {
              if (!row || !row.id) return;
              if (row.scene === 'drown') { skippedDrown++; return; }
              var copy = {};
              Object.keys(row).forEach(function (k) { copy[k] = row[k]; });
              copy.id = 'ref-' + row.id;
              copy.lib = 'ref';
              try { out.put(copy); n++; } catch (e) { /* 单条失败不影响其它 */ }
            });
            out.transaction.oncomplete = function () {
              markRefSplit();
              resolve({ copied: n, skippedDrown: skippedDrown });
            };
            out.transaction.onerror = function () { resolve({ copied: 0 }); };
            out.transaction.onabort = function () { resolve({ copied: 0 }); };
          };
          src.onerror = function () { resolve({ copied: 0 }); };
        };
        cnt.onerror = function () { resolve({ copied: 0 }); };
      });
    }).catch(function () { return { copied: 0, skipped: 'error' }; });
  }

  /** 标准动作库恢复：与视频同一套结果结构，额外带四段标注与标定统计。
   *  V0.398：两个集合各自恢复——train 读 standards，ref 读 refstandards。
   *  行结构与解析完全一致，用同一个还原函数，避免出现第二套实现。 */
  function restoreStandards() {
    return restoreStdStore(DB_STORE_STD, 'train')
      .then(function () { return restoreStdStore(DB_STORE_STD_REF, 'ref'); });
  }

  function restoreStdStore(storeName, lib) {
    var target = stdArrFor(lib);
    return openDB().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          req.onsuccess = function () {
            var rows = req.result || [];
            rows.sort(function (a, b) { return b.createdAt - a.createdAt; });
            rows.forEach(function (row) {
              try {
                if (!row || !row.blob) return;
                var v3 = row.version === 3 && row.boxes instanceof Array;
                var ready = row.status === 'ready' && v3;
                target.push({
                  id: row.id,
                  kind: 'std',
                  lib: lib,
                  name: row.name,
                  size: row.size,
                  duration: row.duration,
                  createdAt: row.createdAt,
                  status: ready ? 'ready' : 'failed',
                  failReason: ready ? '' : (row.failReason || '旧数据'),
                  scene: row.scene || '',
                  stroke: row.scene === 'drown' ? '' : (row.stroke || 'breast'),
                  legacyStroke: row.scene !== 'drown' && !row.stroke,
                  thumb: row.thumb || '',
                  url: URL.createObjectURL(row.blob),
                  file: row.blob,
                  progress: ready ? 1 : 0,
                  viewMode: row.viewMode === 'bottom' ? 'bottom' : 'side',
                  viewKey: row.viewKey && viewMeta(row.viewKey) ? row.viewKey : legacyViewKey(row.viewMode),
                  phasesAnnot: row.phasesAnnot || null,
                  phaseGroups: row.phaseGroups || null,
                  drownAnnot: row.drownAnnot || null,
                  annotated: !!row.annotated,
                  savedAt: row.savedAt || 0,
                  stdCalib: row.stdCalib || null,
                  result: ready ? {
                    version: 3,
                    fps: row.fps,
                    count: row.count,
                    boxes: normalizeBoxes(row.boxes),
                    phases: row.phases || null,
                    times: row.times ? new Float32Array(row.times) : null,
                    edge: null,
                    plane: null,
                    srcW: row.srcW || 0,
                    srcH: row.srcH || 0,
                    stats: row.stats || null
                  } : null
                });
              } catch (e) {
                console.warn('[恢复标准动作失败·已跳过]', row && row.id, e && e.message);
              }
            });
            resolve();
          };
          req.onerror = function () { resolve(); };
        } catch (e) {
          resolve();
        }
      });
    });
  }

  /** 第 4 个 tab（摄像头）：iframe 懒加载 + 离开页签时通知内层停流。
   *  懒加载保证打开主站时既不请求摄像头权限，也不下载 13MB 模型；
   *  停流避免切走后后台仍占用摄像头、并按 2~3 FPS 空转推理。 */
  function syncCameraView() {
    if (!camView) return;
    var on = curTab === 'camera';
    camView.hidden = !on;
    if (!camFrame) return;
    if (on && !camFrame.getAttribute('src')) {
      camFrame.src = camFrame.getAttribute('data-src') || 'camera.html?embed=1';
    }
    if (camFrame.contentWindow) {
      try {
        camFrame.contentWindow.postMessage({ type: 'camera-visibility', visible: on }, '*');
      } catch (e) { /* 跨文档异常不影响主站 */ }
    }
  }

  // ---------------------------------------------------------------- 渲染
  // V0.359：导航根层第二个顶级节点「进度比对」的选中态持久化。
  // 只记这一个 tab：它是纯占位页，没有依赖运行时数据的状态；其余页签沿用原行为，
  // 刷新仍回待判视频，不把摄像头 / 规范表格 / 球类选中态一起带回来。
  var TAB_STORE = 'lifeguard-tab-progress-v1';
  function saveTab(tab) {
    try {
      if (tab === 'progress') localStorage.setItem(TAB_STORE, 'progress');
      else localStorage.removeItem(TAB_STORE);
    } catch (e) { /* noop */ }
  }
  function restoreProgressTab() {
    try {
      if (localStorage.getItem(TAB_STORE) === 'progress') return 'progress';
    } catch (e) { /* 隐私模式：不做恢复 */ }
    return '';
  }

  var TAB_KEYS = ['judge', 'std', 'spec', 'camera', 'ball', 'progress'];
  function setTab(tab) {
    curTab = TAB_KEYS.indexOf(tab) >= 0 ? tab : 'judge';
    saveTab(curTab);
    if (curTab !== 'judge') closePlayer();
    // 进入球类页签时关掉游泳播放器；离开球类时关掉球类播放器，避免两套数据共用一个 activeId
    if (curTab === 'ball' && activeId && !findBallItem(activeId)) closePlayer();
    if (curTab !== 'ball' && activeId && findBallItem(activeId)) closePlayer();
    if (curTab !== 'std') closeStdEditor();
    render();
    if (window.SpecTables) window.SpecTables.setActive(curTab === 'spec');
  }

  // ---------------------------------------------------------------- 球类项目（V0.352）
  // 羽毛球 / 篮球 / 足球与游泳同级并列：每个项目下挂「标准动作库 / 待判视频」两个目录，
  // 每个目录下 4 个视角（侧面 / 正面 / 背面 / 顶视）。上传后只跑现有姿态识别链路并入库，
  // 不含任何判错规则（结果区固定提示“暂无判错规则”），数据按 sport 独立存 ballvideos，
  // 不进入游泳的 videos / standards 两个 store，也不参与游泳的统计与规则。
  var BALL_SPORTS = [
    { key: 'badminton', name: '羽毛球' },
    { key: 'basketball', name: '篮球' },
    { key: 'football', name: '足球' }
  ];
  var BALL_DIRS = [
    { key: 'std', name: '标准动作库' },
    { key: 'judge', name: '待判视频' }
  ];
  var BALL_VIEWS = [
    { key: 'b-side', name: '侧面' },
    { key: 'b-front', name: '正面' },
    { key: 'b-back', name: '背面' },
    { key: 'b-top', name: '顶视' }
  ];
  var BALL_NO_RULE = '该运动暂无判错规则，仅完成骨骼识别';
  var BALL_SEL_STORE = 'lifeguard-ball-sel-v1';
  var ballItems = [];

  function ballSportMeta(key) {
    for (var i = 0; i < BALL_SPORTS.length; i++) if (BALL_SPORTS[i].key === key) return BALL_SPORTS[i];
    return null;
  }
  function ballDirName(key) {
    for (var i = 0; i < BALL_DIRS.length; i++) if (BALL_DIRS[i].key === key) return BALL_DIRS[i].name;
    return '';
  }
  function ballViewMeta(key) {
    for (var i = 0; i < BALL_VIEWS.length; i++) if (BALL_VIEWS[i].key === key) return BALL_VIEWS[i];
    return null;
  }
  function loadBallSel() {
    var def = { sport: 'badminton', dir: 'judge', view: 'b-side' };
    try {
      var raw = localStorage.getItem(BALL_SEL_STORE);
      if (!raw) return def;
      var o = JSON.parse(raw);
      if (!o) return def;
      if (ballSportMeta(o.sport)) def.sport = o.sport;
      if (o.dir === 'std' || o.dir === 'judge') def.dir = o.dir;
      if (ballViewMeta(o.view)) def.view = o.view;
    } catch (e) { /* 隐私模式退回默认 */ }
    return def;
  }
  var ballSel = loadBallSel();
  function saveBallSel() {
    try { localStorage.setItem(BALL_SEL_STORE, JSON.stringify(ballSel)); } catch (e) { /* noop */ }
  }
  /** 某项目 / 目录 / 视角下的视频（视角独立存储，互不串数据） */
  function ballItemsOf(sport, dir, view) {
    return ballItems.filter(function (it) {
      return it.sport === sport && it.kind === dir && it.viewKey === view;
    });
  }
  function ballCounts(sport, dir) {
    var map = {};
    BALL_VIEWS.forEach(function (vm) { map[vm.key] = ballItemsOf(sport, dir, vm.key).length; });
    return map;
  }

  function addBallFile(file) {
    if (file.size > VIDEO_MAX_BYTES) {
      showBanner('视频超过 ' + VIDEO_MAX_MB + 'MB（当前 ' + Math.round(file.size / 1048576) + 'MB），请压缩后再上传。');
      return;
    }
    var isVideo = file.type.indexOf('video') === 0 || /\.(mp4|mov|m4v|webm|ogv)$/i.test(file.name);
    var item = {
      id: uid(),
      sport: ballSel.sport,
      kind: ballSel.dir,
      viewKey: ballSel.view,
      name: file.name,
      size: file.size,
      file: file,
      url: URL.createObjectURL(file),
      createdAt: Date.now(),
      status: 'queued',
      progress: 0,
      stroke: '',
      scene: '',
      legacyStroke: false,
      viewMode: 'ball',
      thumb: '',
      duration: 0,
      result: null,
      failReason: '',
      autoView: null,
      annotated: false,
      savedAt: 0,
      judge: null
    };
    ballItems.unshift(item);
    render();
    if (!isVideo) {
      item.status = 'failed';
      item.failReason = '非视频文件';
      render();
      return;
    }
    enqueue(item);
  }

  function deleteBallItem(id) {
    var idx = -1;
    for (var i = 0; i < ballItems.length; i++) if (ballItems[i].id === id) idx = i;
    if (idx < 0) return;
    var it = ballItems[idx];
    ballItems.splice(idx, 1);
    try { URL.revokeObjectURL(it.url); } catch (e) { /* noop */ }
    removePersisted(id, 'ball');
    if (activeId === id) closePlayer();
    render();
  }

  /** 球类视频从独立 store 恢复；blob 失效或记录损坏只跳过该条 */
  function restoreBall() {
    return openDB().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        var req;
        try {
          req = db.transaction(DB_STORE_BALL, 'readonly').objectStore(DB_STORE_BALL).getAll();
        } catch (e) { resolve(); return; }
        req.onsuccess = function () {
          var rows = req.result || [];
          rows.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
          rows.forEach(function (row) {
            try {
              if (!row || !row.sport || !ballSportMeta(row.sport)) return;
              if (!ballViewMeta(row.viewKey)) return;
              // 与游泳恢复同一口径：只有 blob 可用且结果完整才按 ready 恢复，
              // 否则标为 failed 并说明原因（避免刷新后出现“有条目但没骨骼”）
              var v3 = row.version === 3 && row.boxes instanceof Array;
              var blobOk = row.blob instanceof Blob && row.blob.size > 0;
              var ready = blobOk && row.status === 'ready' && v3;
              ballItems.push({
                id: row.id,
                sport: row.sport,
                kind: row.kind === 'std' ? 'std' : 'judge',
                viewKey: row.viewKey,
                name: row.name || '',
                size: row.size || 0,
                duration: row.duration || 0,
                createdAt: row.createdAt || 0,
                status: ready ? 'ready' : 'failed',
                progress: ready ? 1 : 0,
                stroke: '', scene: '', viewMode: 'ball',
                thumb: row.thumb || '',
                judge: null,
                showBoxes: row.showBoxes !== false,
                showBones: row.showBones !== false,
                failReason: ready ? '' : (blobOk ? (row.failReason || '旧数据') : '本地缓存已失效，请重新上传'),
                file: row.blob || null,
                url: blobOk ? URL.createObjectURL(row.blob) : '',
                result: ready ? {
                  version: 3,
                  fps: row.fps,
                  count: row.count,
                  boxes: normalizeBoxes(row.boxes),
                  phases: null,
                  times: row.times ? new Float32Array(row.times) : null,
                  edge: (row.edge && row.edge.data && row.edge.rows) ? row.edge : null,
                  plane: (row.plane && row.plane.data && row.plane.gw) ? row.plane : null,
                  srcW: row.srcW || 0,
                  srcH: row.srcH || 0,
                  stats: row.stats || null
                } : null
              });
            } catch (e) { /* 单条坏掉只跳过 */ }
          });
          resolve();
        };
        req.onerror = function () { resolve(); };
      });
    }).catch(function () { /* 数据库不可用时不阻塞页面 */ });
  }

  /** 球类视频列表：条数 + 总时长 + 总大小，单条显示时长/大小/识别状态 */
  function renderBallView() {
    var sp = ballSportMeta(ballSel.sport) || BALL_SPORTS[0];
    var vm = ballViewMeta(ballSel.view) || BALL_VIEWS[0];
    var list = ballItemsOf(sp.key, ballSel.dir, vm.key);
    var totalDur = 0, totalSize = 0;
    list.forEach(function (it) { totalDur += it.duration || 0; totalSize += it.size || 0; });
    ballTitle.textContent = sp.name + ' · ' + ballDirName(ballSel.dir) + ' · ' + vm.name;
    ballSub.textContent = '上传后按现有姿态识别链路（YOLOv8n-pose → RTMW → 手部回归）逐帧处理并入库，点击卡片可播放并叠加骨骼点；数据与游泳分开存放。';
    ballCount.textContent = '共 ' + list.length + ' 条' +
      (list.length ? ' · 总时长 ' + fmtDuration(totalDur) + ' · 总大小 ' + fmtSize(totalSize) : '');
    ballNotice.textContent = BALL_NO_RULE;
    var html = '';
    list.forEach(function (item) {
      // 与游泳待判列表同一套卡片结构与状态文案；单张失败只影响它自己
      try {
        var clickable = item.status === 'ready' && !!item.result;
        var cls = 'card' + (clickable ? ' is-clickable' : '') + (item.id === activeId ? ' active' : '');
        var thumbHtml;
        if (item.status === 'processing' || item.status === 'queued') {
          thumbHtml = '<div class="thumb">' +
            '<div class="thumb-spinner"></div>' +
            '<div class="thumb-progress"><i style="width:' + Math.round((item.progress || 0) * 100) + '%"></i></div>' +
            '</div>';
        } else if (item.status === 'failed') {
          thumbHtml = '<div class="thumb"><div class="thumb-fail">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">' +
            '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 16l4.5-4.5 3.5 3.5 3-3L21 17"/>' +
            '<circle cx="8" cy="9" r="1.4"/></svg></div></div>';
        } else {
          thumbHtml = '<div class="thumb">' + (item.thumb ? '<img src="' + item.thumb + '" alt="">' : '') + '</div>';
        }
        var statusText = (item.status === 'processing' || item.status === 'queued')
          ? '识别中 ' + Math.round((item.progress || 0) * 100) + '%'
          : item.status === 'failed' ? '视觉识别失败' : '识别完成（仅骨骼点）';
        html += '<li class="' + cls + '" data-id="' + item.id + '">' +
          thumbHtml +
          '<button class="card-del" data-del-ball="' + item.id + '" title="删除" aria-label="删除">✕</button>' +
          '<div class="card-body">' +
          '<div class="card-name" title="' + escapeHtml(item.name) + '">' + escapeHtml(item.name) + '</div>' +
          '<div class="card-meta"><span class="status' + (item.status === 'failed' ? ' fail' : '') + '">' +
          statusText + '</span><span class="dot"></span><span>' + fmtDuration(item.duration || 0) + '</span>' +
          (item.size ? '<span class="dot"></span><span>' + fmtSize(item.size) + '</span>' : '') +
          '<span class="dot"></span><span>' + escapeHtml(vm.name) + ' · ' + escapeHtml(ballDirName(item.kind)) + '</span>' +
          (item.result && item.result.count ? '<span class="dot"></span><span>' + item.result.count + ' 帧</span>' : '') +
          '</div>' +
          (item.status === 'failed' && item.failReason
            ? '<div class="card-reason" title="' + escapeHtml(item.failReason) + '">原因：' +
              escapeHtml(String(item.failReason).slice(0, 60)) + '</div>' : '') +
          (item.saveFailed
            ? '<div class="card-reason" title="' + escapeHtml(item.saveError || '') +
              '">本地保存失败：刷新后该条目会消失，请清理浏览器存储后重新上传</div>' : '') +
          '</div></li>';
      } catch (e) {
        console.warn('[球类卡片渲染失败·已降级]', item && item.id, e && e.message);
      }
    });
    ballList.innerHTML = html;
  }


  // ---------------------------------------------------------------- 左侧思维导图导航（V0.352）
  // 结构：救生员与裁判 AI 助手（根）→ 游泳 → 摄像头 / 标准动作库[4 泳姿 × 8 视角] / 待判视频[同构] /
  // 规范表格 / 防溺水[水上·水下 × 4 视角]；羽毛球、篮球、足球与游泳同级并列，
  // 各自下挂「标准动作库 / 待判视频」两个目录 × 4 视角（侧面/正面/背面/顶视）。
  // 只改导航形态：节点动作仍走 setTab / switchStroke / 视角选择，判定与数据链路不变。
  var NAV_STROKE_ORDER = ['free', 'breast', 'back', 'fly'];
  var NAV_MEDIA = [
    { key: 'above', name: '水上', fallbackView: 'above-oblique' },
    { key: 'under', name: '水下', fallbackView: 'under-oblique' }
  ];
  var NAV_OPEN_STORE = 'lifeguard-nav-open-v1';

  function loadNavOpen() {
    try {
      var raw = localStorage.getItem(NAV_OPEN_STORE);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && typeof o === 'object') return o;
      }
    } catch (e) { /* 隐私模式退回内存态 */ }
    return {};
  }
  function saveNavOpen() {
    try { localStorage.setItem(NAV_OPEN_STORE, JSON.stringify(navOpen)); } catch (e) { /* noop */ }
  }
  var navOpen = loadNavOpen();

  /** 展开状态：手动开合过按记录；没记录时按“当前选中路径”默认展开 */
  function navIsOpen(id) {
    if (Object.prototype.hasOwnProperty.call(navOpen, id)) return !!navOpen[id];
    if (id === 'root') return true;
    if (id === 'ballroot') return true;   // 与主根一致，默认展开到球类三项
    if (id === 'train') return curTab === 'std' || curTab === 'judge' || curTab === 'progress';
    if (id === 'misc') return true;
    if (id === 'ref') return (curTab === 'std' || curTab === 'judge') && navSrc === 'ref';
    if (id === 'ref:ok') return curTab === 'std' && navSrc === 'ref';
    if (id === 'ref:foul') return curTab === 'judge' && navSrc === 'ref';
    var mOk = /^ref:ok:([a-z]+)$/.exec(id);
    if (mOk) return curTab === 'std' && navSrc === 'ref' && mOk[1] === curEntry;
    var mFoul = /^ref:foul:([a-z]+)$/.exec(id);
    if (mFoul) return curTab === 'judge' && navSrc === 'ref' && mFoul[1] === curEntry;
    if (id === 'std' || id === 'judge') return id === curTab;
    if (id === 'drown') return curEntry === 'drown';
    var dc = /^drown:(correct|wrong)$/.exec(id);
    if (dc) return drownFocusParts().cat === dc[1];
    var m = /^(std|judge):([a-z]+)$/.exec(id);
    if (m) return m[1] === curTab && m[2] === curEntry;
    m = /^ball:([a-z]+)(?::(std|judge))?$/.exec(id);
    if (m) {
      if (curTab !== 'ball' || ballSel.sport !== m[1]) return false;
      return m[2] ? ballSel.dir === m[2] : true;
    }
    return false;
  }
  function navSetOpen(id, open) {
    navOpen[id] = !!open;
    saveNavOpen();
  }

  // ---------------------------------------------------------------- 待判视频视角页签（V0.295）
  /** 一条待判视频的视角归档：pending=识别未完成（各页签都显示，避免“消失”） */
  function judgeViewOfItem(item) {
    if (!item || item.status !== 'ready' || !item.result) return { pending: true, key: '', conf: null };
    var av = ensureAutoView(item);
    if (!av || !av.key || av.unknown) {
      return { pending: false, key: '', conf: av && isFinite(av.conf) ? av.conf : null, pred: av && av.key ? av.key : '' };
    }
    return { pending: false, key: av.key, conf: av.conf };
  }

  /** 当前视角页签是否显示该视频：识别中的在各页签都显示；无法判断的只在「无法判断视角」页签 */
  function inJudgeView(item) {
    var b = judgeViewOfItem(item);
    if (b.pending) return true;
    if (curJudgeView === 'unknown') return !b.key;
    return b.key === curJudgeView;
  }

  /** 首次进入某泳姿时，定位到最新一条已识别视频所属视角；没有则水下斜侧 */
  function defaultJudgeView(entry) {
    var best = '', bestT = -1;
    var arr = curJudgeArr();
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (entryOf(it) !== entry) continue;
      var b = judgeViewOfItem(it);
      if (!b.key) continue;
      if ((it.createdAt || 0) > bestT) { best = b.key; bestT = it.createdAt || 0; }
    }
    return best || VIEW_DEFAULT;
  }

  function ensureJudgeView() {
    if (curJudgeView === 'unknown' || viewMeta(curJudgeView)) return;
    curJudgeView = defaultJudgeView(curEntry);
  }

  /** 某个入口（泳姿 / 溺水）在各视角下的条目数：只用于导航节点角标，不参与判定。
   *  V0.398 / V0.399：标准动作与待判视频都按入口取集合
   *  （培训 → standards / items，裁判辅助 → refStandards / refItems）。 */
  function navCounts(kind, entryKey, src) {
    var counts = {}, unknownN = 0;
    if (kind === 'std') {
      stdArrFor(src === 'ref' ? 'ref' : 'train').forEach(function (s) {
        if (entryOf(s) !== entryKey) return;
        var k = viewKeyOf(s);
        counts[k] = (counts[k] || 0) + 1;
      });
      return { counts: counts, unknown: 0 };
    }
    var arr = judgeArrFor(src === 'ref' ? 'ref' : 'train');
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (entryOf(it) !== entryKey) continue;
      var b = judgeViewOfItem(it);
      if (b.pending) continue;
      if (b.key) counts[b.key] = (counts[b.key] || 0) + 1;
      else unknownN++;
    }
    return { counts: counts, unknown: unknownN };
  }

  /** V0.371：某个溺水分类（正确/错误，可选水上/水下）下的记录数，只用于导航角标 */
  function drownFocusCount(cat, medium) {
    if (!cat) return 0;
    var n = 0;
    items.forEach(function (it) {
      if (entryOf(it) !== 'drown') return;
      if (it.drownCat !== cat) return;
      if (medium && it.drownMedium !== medium) return;
      n++;
    });
    return n;
  }

  /** 一个节点行：展开箭头 + 名称（+ 条目数 / 建设中标记） */
  function navRow(o) {
    var cls = 'mm-row';
    if (o.on) cls += ' is-on';
    if (o.path) cls += ' is-path';
    if (o.disabled) cls += ' is-disabled';
    if (o.sibling) cls += ' is-sibling';
    var caret = o.branch
      ? '<button type="button" class="mm-caret' + (o.open ? ' is-open' : '') + '"' +
        ' data-mm-toggle="' + o.id + '" aria-expanded="' + (o.open ? 'true' : 'false') + '"' +
        ' aria-label="' + (o.open ? '收起' : '展开') + '「' + escapeHtml(o.name) + '」">' +
        '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.3 2.2L8.1 6l-3.8 3.8"/>' +
        '</svg></button>'
      : '<span class="mm-caret mm-caret-leaf" aria-hidden="true"></span>';
    var attrs = '';
    if (o.toggle) attrs += ' data-mm-toggle="' + o.id + '"';
    if (o.openId) attrs += ' data-mm-open="' + o.openId + '"';
    if (o.tab) attrs += ' data-mm-tab="' + o.tab + '"';
    if (o.stroke) attrs += ' data-mm-stroke="' + o.stroke + '"';
    if (o.view) attrs += ' data-mm-view="' + o.view + '"';
    if (o.sport) attrs += ' data-mm-sport="' + o.sport + '"';
    if (o.ballDir) attrs += ' data-mm-bdir="' + o.ballDir + '"';
    if (o.ballView) attrs += ' data-mm-bview="' + o.ballView + '"';
    if (o.entry) attrs += ' data-mm-entry="' + o.entry + '"';
    if (o.drownFocus) attrs += ' data-mm-drown="' + o.drownFocus + '"';
    if (o.media) attrs += ' data-mm-media="' + o.media + '"';
    if (o.src) attrs += ' data-nav-src="' + o.src + '"';
    var label = '<button type="button" class="mm-label"' + attrs +
      (o.on ? ' aria-current="true"' : '') +
      (o.disabled ? ' disabled aria-disabled="true"' : '') + '>' +
      '<span class="mm-name">' + escapeHtml(o.name) + '</span>' +
      (o.count ? '<i class="mm-count">' + o.count + '</i>' : '') +
      (o.badge ? '<span class="mm-badge">' + escapeHtml(o.badge) + '</span>' : '') +
      '</button>';
    return '<div class="' + cls + '">' + caret + label + '</div>';
  }

  /** 节点 + 子节点容器：子层用左竖线缩进，行内用横线接到竖线上 */
  function navNode(rowHtml, kidsHtml) {
    return '<div class="mm-node">' + rowHtml +
      (kidsHtml ? '<div class="mm-kids">' + kidsHtml + '</div>' : '') + '</div>';
  }

  /** 视角节点行（标准动作库 / 待判视频共用）；mediaFilter 用于防溺水的水上 / 水下分组 */
  function navViewRows(kind, entryKey, activeKey, mediaFilter, src) {
    var c = navCounts(kind, entryKey, src);
    var html = '';
    VIEWS.forEach(function (v) {
      if (mediaFilter && v.medium !== mediaFilter) return;
      html += navNode(navRow({
        name: v.name, tab: kind, view: v.key, src: src,
        on: activeKey === v.key, count: c.counts[v.key] || 0
      }));
    });
    if (kind === 'judge' && c.unknown) {
      html += navNode(navRow({
        name: '无法判断视角', tab: 'judge', view: 'unknown',
        on: activeKey === 'unknown', count: c.unknown
      }));
    }
    return html;
  }

  /** V0.372：裁判辅助 → 犯规动作下的 8 视角行（顺序与项目现有 8 视角一致）。
   *  只借用现有待判视频的数据与上传入口，不新建库；计数按传入泳姿取。 */
  function refViewRows(kind, entryKey, activeKey) {
    var c = navCounts(kind, entryKey, 'ref');
    var html = '';
    VIEWS.forEach(function (v) {
      html += navNode(navRow({
        name: v.name, tab: kind, view: v.key, src: 'ref',
        on: activeKey === v.key, count: c.counts[v.key] || 0
      }));
    });
    return html;
  }

  // V0.367：标准动作库 / 待判视频有两个入口——「培训」与「裁判辅助」。
  // V0.398：入口标记不再只是导航当前态——「标准动作库」与「正确动作」的视频内容
  // 按入口分开存（standards / refStandards 两个集合），上传与删除只作用于本处；
  // 识别（analyzeVideo）与绘制（drawPersonBones）仍是同一条链路，不复制实现。
  var navSrc = 'train';

  /** 标准动作集合：lib = 'train'（培训 → 标准动作库）| 'ref'（裁判辅助 → 正确动作） */
  function stdArrFor(lib) { return lib === 'ref' ? refStandards : standards; }
  /** 当前所在入口的标准动作集合 */
  function curStdLib() { return navSrc === 'ref' ? 'ref' : 'train'; }
  function curStdArr() { return stdArrFor(curStdLib()); }

  // V0.400：判错时选标准的参照按入口取——「犯规动作」只读裁判侧「正确动作」（refStandards），
  // 「待判视频」（含防溺水）仍读培训侧「标准动作库」（standards）；两侧不回退、不合并。
  // 只影响参照来源，不动规则、阈值、识别与绘制链路。
  function judgeStdPool() { return navSrc === 'ref' ? refStandards : standards; }
  function judgeStdPoolName() { return navSrc === 'ref' ? '裁判辅助 → 正确动作' : '标准动作库'; }
  function pickFromPool(pool, id) {
    for (var i = 0; i < pool.length; i++) if (pool[i].id === id) return pool[i];
    return null;
  }

  // V0.399：待判视频同理——「待判视频」与「犯规动作」按入口分开存
  // （items / refItems 两个集合 + videos / refvideos 两个 store），
  // 识别（analyzeVideo）与绘制（drawPersonBones）仍是同一条链路。
  /** 待判视频集合：lib = 'train'（培训 → 待判视频）| 'ref'（裁判辅助 → 犯规动作） */
  function judgeArrFor(lib) { return lib === 'ref' ? refItems : items; }
  function curJudgeLib() { return navSrc === 'ref' ? 'ref' : 'train'; }
  function curJudgeArr() { return judgeArrFor(curJudgeLib()); }
  /** 按 id 取待判视频：两侧都查，保证播放器 / 判定 / 删除不依赖当前入口 */
  function findJudgeItem(id) {
    for (var i = 0; i < items.length; i++) if (items[i].id === id) return items[i];
    for (var j = 0; j < refItems.length; j++) if (refItems[j].id === id) return refItems[j];
    return null;
  }

  /** 左侧思维导图树：中心主题 → 游泳 → 各入口；是否渲染子层由展开状态决定 */
  function renderNav() {
    if (!navTree) return;
    var scrollTop = sidenav ? sidenav.scrollTop : 0;
    var onStd = curTab === 'std';
    var onJudge = curTab === 'judge';
    var viewsLive = onStd || onJudge;
    var activeView = onStd ? stdViewSel : curJudgeView;
    var html = '';

    // V0.368：顶层第一个节点自身就是「防溺水」入口，原来的「防溺水」叶子删除，避免重复。
    // 主根下只留：裁判辅助、培训、摄像头。
    // 裁判辅助（V0.368）：下挂「正确动作」「犯规动作」两个分支。
    // 正确动作 = 4 泳姿 × 8 视角，读写现有标准动作库；犯规动作 = 4 泳姿 × 8 视角（V0.372），读写现有待判视频。
    // 上传入口、识别、播放与计数全部共用现有那一份，不新建库、不复制数据。
    var refOpen = navIsOpen('ref');
    var refKids = '';
    if (refOpen) {
      var okOn = onStd && navSrc === 'ref';
      var okOpen = navIsOpen('ref:ok');
      var okKids = '';
      if (okOpen) {
        NAV_STROKE_ORDER.forEach(function (key) {
          var sid = 'ref:ok:' + key;
          var sOpen = navIsOpen(sid);
          var sActive = okOn && key === curEntry;
          okKids += navNode(
            navRow({
              id: sid, name: entryMeta(key).name, tab: 'std', stroke: key, src: 'ref',
              branch: true, open: sOpen, on: sActive && !sOpen, path: sActive
            }),
            sOpen ? navViewRows('std', key, sActive ? stdViewSel : '', null, 'ref') : ''
          );
        });
      }
      refKids += navNode(
        navRow({
          id: 'ref:ok', name: '正确动作', tab: 'std', src: 'ref', openId: 'ref:ok', branch: true, open: okOpen,
          on: okOn && !okOpen, path: okOn
        }),
        okKids
      );
      var foulOn = onJudge && navSrc === 'ref';
      var foulOpen = navIsOpen('ref:foul');
      // V0.372：犯规动作按 4 泳姿 × 8 视角挂载，与正确动作同构；
      // 数据与上传仍走现有待判视频的对应泳姿 × 视角，不新建库、不复制数据。
      var foulKids = '';
      if (foulOpen) {
        NAV_STROKE_ORDER.forEach(function (key) {
          var fid = 'ref:foul:' + key;
          var fOpen = navIsOpen(fid);
          var fActive = foulOn && key === curEntry;
          foulKids += navNode(
            navRow({
              id: fid, name: entryMeta(key).name, tab: 'judge', stroke: key, src: 'ref',
              branch: true, open: fOpen, on: fActive && !fOpen, path: fActive
            }),
            fOpen ? refViewRows('judge', key, fActive ? curJudgeView : '') : ''
          );
        });
      }
      refKids += navNode(
        navRow({
          id: 'ref:foul', name: '犯规动作', tab: 'judge', src: 'ref', openId: 'ref:foul', branch: true, open: foulOpen,
          on: foulOn && !foulOpen, path: foulOn
        }),
        foulKids
      );
    }
    // 培训：标准动作库与待判视频整体移入；子层（四泳姿 × 8 视角、各视角上传）与
    // 数据存储、识别、骨骼叠加播放全部沿用原实现，只改挂载位置。
    var trainOpen = navIsOpen('train');
    var trainKids = '';
    if (trainOpen) {
      // 标准动作库：4 泳姿 × 8 视角
      var stdOpen = navIsOpen('std');
      var stdKids = '';
      if (stdOpen) {
        NAV_STROKE_ORDER.forEach(function (key) {
          var id = 'std:' + key;
          var open = navIsOpen(id);
          var active = onStd && navSrc === 'train' && key === curEntry;
          stdKids += navNode(
            navRow({
              id: id, name: entryMeta(key).name, tab: 'std', stroke: key, branch: true, open: open,
              on: active && !open, path: active
            }),
            open ? navViewRows('std', key, active ? stdViewSel : '') : ''
          );
        });
      }
      trainKids += navNode(
        navRow({
          id: 'std', name: '标准动作库', tab: 'std', openId: 'std', branch: true, open: stdOpen,
          on: onStd && navSrc === 'train' && !stdOpen, path: onStd && navSrc === 'train'
        }),
        stdKids
      );

      // 待判视频：同构；视角按系统自动识别结果归档
      var judgeOpen = navIsOpen('judge');
      var judgeViaTrain = onJudge && navSrc === 'train';
      var judgeKids = '';
      if (judgeOpen) {
        ensureJudgeView();
        NAV_STROKE_ORDER.forEach(function (key) {
          var id = 'judge:' + key;
          var open = navIsOpen(id);
          var active = judgeViaTrain && key === curEntry;
          judgeKids += navNode(
            navRow({
              id: id, name: entryMeta(key).name, tab: 'judge', stroke: key, branch: true, open: open,
              on: active && !open, path: active
            }),
            open ? navViewRows('judge', key, active ? curJudgeView : '') : ''
          );
        });
      }
      trainKids += navNode(
        navRow({
          id: 'judge', name: '待判视频', tab: 'judge', openId: 'judge', branch: true, open: judgeOpen,
          on: judgeViaTrain && !judgeOpen, path: judgeViaTrain
        }),
        judgeKids
      );

      // 进度比对（V0.368）：从顶层移入培训，作为第三个子项
      trainKids += navNode(navRow({ name: '进度比对', tab: 'progress', on: curTab === 'progress' }));
    }
    // V0.369：六个 1 级菜单平铺——防溺水、裁判辅助、培训、摄像头、其他、球类运动。
    // 防溺水 / 摄像头是叶子入口，整条可点直接进页面；裁判辅助 / 培训 / 其他 / 球类运动是
    // 可展开分支，右侧箭头只负责开合，子层缩进、视角行与当前态全部沿用原实现。
    function mmRootLeaf(name, tab, entry, on) {
      return '<button type="button" class="mm-root' + (on ? ' is-on' : '') + '"' +
        ' data-mm-tab="' + tab + '"' + (entry ? ' data-mm-entry="' + entry + '"' : '') +
        (on ? ' aria-current="true"' : '') + '>' +
        '<span class="mm-root-mark" aria-hidden="true"></span>' +
        '<span class="mm-name">' + name + '</span>' +
        (on ? '<span class="mm-root-cur">当前</span>' : '') +
        '</button>';
    }
    function mmRootBranch(id, name, open, on, kids) {
      return '<button type="button" class="mm-root mm-root-alt mm-root-branch' + (open ? ' is-open' : '') +
        (on ? ' is-on' : '') + '"' +
        ' data-mm-toggle="' + id + '" aria-expanded="' + (open ? 'true' : 'false') + '"' +
        (on ? ' aria-current="true"' : '') + '>' +
        '<span class="mm-root-mark" aria-hidden="true"></span>' +
        '<span class="mm-name">' + name + '</span>' +
        (on ? '<span class="mm-root-cur">当前</span>' : '') +
        '<svg class="mm-root-caret" viewBox="0 0 12 12" aria-hidden="true">' +
        '<path d="M4.3 2.2L8.1 6l-3.8 3.8"/></svg></button>' +
        (open && kids ? '<div class="mm-kids mm-kids-root">' + kids + '</div>' : '');
    }

    // 溺水页只有「防溺水」一个入口（培训 / 裁判辅助只列四个泳姿），
    // 因此 curEntry 为 drown 时只亮防溺水，避免同屏出现两个当前态。
    var drownOn = curEntry === 'drown' && (onJudge || onStd);
    var refOn = !drownOn && (onStd || onJudge) && navSrc === 'ref';
    var trainOn = !drownOn && (onStd || onJudge) && navSrc === 'train';

    // V0.371：防溺水是「主体 + 右侧箭头」的拆分节点：
    // 点主体仍进原溺水页，右侧箭头只负责展开 / 收起分类子树。
    // 分类子树：正确视频 / 待判视频（V0.373 改名，内部 key 仍为 wrong）→ 水上视角 / 水下视角，四个入口共用原溺水页的上传、
    // 水平面判断、溺水时长设定与告警，只按记录上的分类标记筛选列表。
    function mmRootSplit(id, name, open, on, kids, tab, entry) {
      return '<div class="mm-root mm-root-split' + (open ? ' is-open' : '') + (on ? ' is-on' : '') + '">' +
        '<button type="button" class="mm-root-hit"' + (on ? ' aria-current="true"' : '') +
        ' data-mm-tab="' + tab + '" data-mm-entry="' + entry + '">' +
        '<span class="mm-root-mark" aria-hidden="true"></span>' +
        '<span class="mm-name">' + name + '</span>' +
        (on ? '<span class="mm-root-cur">当前</span>' : '') +
        '</button>' +
        '<button type="button" class="mm-root-caret-btn" data-mm-toggle="' + id + '"' +
        ' aria-expanded="' + (open ? 'true' : 'false') + '"' +
        ' aria-label="' + (open ? '收起' : '展开') + '「' + name + '」">' +
        '<svg class="mm-root-caret" viewBox="0 0 12 12" aria-hidden="true">' +
        '<path d="M4.3 2.2L8.1 6l-3.8 3.8"/></svg></button></div>' +
        (open && kids ? '<div class="mm-kids mm-kids-root">' + kids + '</div>' : '');
    }

    var drownOpen = navIsOpen('drown');
    var drownKids = '';
    if (drownOpen) {
      var dFp = drownFocusParts();
      DROWN_CATS.forEach(function (cat) {
        var cid = 'drown:' + cat.key;
        var cOpen = navIsOpen(cid);
        var cOn = dFp.cat === cat.key;
        var viewKids = '';
        if (cOpen) {
          DROWN_CAT_MEDIA.forEach(function (md) {
            viewKids += navNode(navRow({
              name: md.name, tab: 'judge', entry: 'drown', drownFocus: cat.key + ':' + md.key,
              on: cOn && dFp.medium === md.key,
              count: drownFocusCount(cat.key, md.key)
            }));
          });
        }
        drownKids += navNode(
          navRow({
            id: cid, name: cat.name, tab: 'judge', entry: 'drown', drownFocus: cat.key,
            openId: cid, branch: true, open: cOpen,
            on: cOn && (!cOpen || !dFp.medium), path: cOn,
            count: drownFocusCount(cat.key, '')
          }),
          viewKids
        );
      });
    }

    html += mmRootSplit('drown', '防溺水', drownOpen, drownOn && !drownFocus, drownKids, 'judge', 'drown');
    html += mmRootBranch('ref', '裁判辅助', refOpen, refOn, refKids);
    html += mmRootBranch('train', '培训', trainOpen, trainOn, trainKids);
    html += mmRootLeaf('摄像头', 'camera', '', curTab === 'camera');

    // 顶层「其他」（V0.368）：规范表格从主根移入这里
    var miscOpen = navIsOpen('misc');
    html += '<button type="button" class="mm-root mm-root-alt' + (miscOpen ? ' is-open' : '') + '"' +
      ' data-mm-toggle="misc" aria-expanded="' + (miscOpen ? 'true' : 'false') + '">' +
      '<span class="mm-root-mark" aria-hidden="true"></span>' +
      '<span class="mm-name">其他</span>' +
      '<svg class="mm-root-caret" viewBox="0 0 12 12" aria-hidden="true">' +
      '<path d="M4.3 2.2L8.1 6l-3.8 3.8"/></svg></button>';
    if (miscOpen) {
      html += '<div class="mm-kids mm-kids-root">' +
        navNode(navRow({ name: '规范表格', tab: 'spec', on: curTab === 'spec' })) + '</div>';
    }

    // V0.364：球类运动是独立顶层节点。
    // 篮球 / 羽毛球 / 足球整体在其下；子层（标准动作库 / 待判视频 / 4 视角与各视角上传）
    // 以及球类视频的存储、识别、骨骼叠加播放全部沿用原实现，只改导航层级。
    // V0.368：顶层顺序为 防溺水 → 其他 → 球类运动，球类这一段先攒进 ballRootHtml 最后追加。
    var ballRootHtml = '';
    var ballRootOpen = navIsOpen('ballroot');
    var ballRootOn = curTab === 'ball';
    ballRootHtml += '<button type="button" class="mm-root mm-root-alt' + (ballRootOpen ? ' is-open' : '') +
      (ballRootOn ? ' is-on' : '') + '"' +
      ' data-mm-toggle="ballroot" aria-expanded="' + (ballRootOpen ? 'true' : 'false') + '">' +
      '<span class="mm-root-mark" aria-hidden="true"></span>' +
      '<span class="mm-name">球类运动</span>' +
      (ballRootOn ? '<span class="mm-root-cur">当前</span>' : '') +
      '<svg class="mm-root-caret" viewBox="0 0 12 12" aria-hidden="true">' +
      '<path d="M4.3 2.2L8.1 6l-3.8 3.8"/></svg></button>';
    if (ballRootOpen) {
      var ballKids = '';
      BALL_SPORTS.forEach(function (sp) {
        var spId = 'ball:' + sp.key;
        var spOpen = navIsOpen(spId);
        var spOn = curTab === 'ball' && ballSel.sport === sp.key;
        var dirKids = '';
        if (spOpen) {
          BALL_DIRS.forEach(function (d) {
            var dId = spId + ':' + d.key;
            var dOpen = navIsOpen(dId);
            var dOn = spOn && ballSel.dir === d.key;
            var viewKids = '';
            if (dOpen) {
              var cnt = ballCounts(sp.key, d.key);
              BALL_VIEWS.forEach(function (vm) {
                viewKids += navNode(navRow({
                  name: vm.name, ballView: vm.key, sibling: true,
                  on: dOn && ballSel.view === vm.key,
                  count: cnt[vm.key] ? String(cnt[vm.key]) : ''
                }));
              });
            }
            dirKids += navNode(
              navRow({
                id: dId, name: d.name, branch: true, open: dOpen, sibling: true,
                sport: sp.key, ballDir: d.key, on: dOn && !dOpen, path: dOn
              }),
              dOpen ? viewKids : ''
            );
          });
        }
        ballKids += navNode(
          navRow({
            id: spId, name: sp.name, branch: true, open: spOpen, sibling: true,
            sport: sp.key, on: spOn && !spOpen, path: spOn
          }),
          spOpen ? dirKids : ''
        );
      });
      ballRootHtml += '<div class="mm-kids mm-kids-root">' + ballKids + '</div>';
    }

    // 顶层「球类运动」放在最后（内部结构不动，V0.368）
    html += ballRootHtml;

    if (curTab === 'judge') {
      html += '<p class="nav-hint">' + (drownFocus
        ? '溺水分类只按上传时登记的类别归档；播放、水面判断与告警沿用溺水页'
        : '按系统自动识别视角归档；判定始终用视频自身识别结果，切节点不改变判定视角') + '</p>';
    }
    // 内容不变就不重建，避免展开/滚动的抖动
    if (navTree.innerHTML !== html) navTree.innerHTML = html;
    if (sidenav) sidenav.scrollTop = scrollTop;
  }

  function navToggleNode(id) {
    if (!id) return;
    navSetOpen(id, !navIsOpen(id));
    renderNav();
  }

  /** 选中视角：标准动作库改 stdViewSel，待判视频改 curJudgeView，沿用原有持久化口径 */
  function navApplyView(k) {
    if (curTab !== 'std' && curTab !== 'judge') setTab('judge');
    if (curTab === 'std') {
      if (!viewMeta(k)) return;
      stdViewSel = k;
      stdViewByStroke[curEntry] = k;
      saveStdViewMap(stdViewByStroke);
      // 标注中切视角：关闭编辑器并回到目标视角列表（与待判侧切页签回列表同一口径）
      if (activeStdId) closeStdEditor();
      renderStdList();
      return;
    }
    if (k !== 'unknown' && !viewMeta(k)) return;
    curJudgeView = k;
    judgeViewAuto = false;
    judgeViewByEntry[curEntry] = k;
    saveJudgeViewMap(judgeViewByEntry);
    // 口径：播放中切到其他视角 → 关闭播放、回到该视角列表
    if (activeId) closePlayer();
    render();
  }

  /** 水上 / 水下：切到溺水入口并定位到该介质下的斜侧视角（8 视角分层原样保留） */
  function navApplyMedia(media, entryKey) {
    var md = null;
    for (var i = 0; i < NAV_MEDIA.length; i++) if (NAV_MEDIA[i].key === media) md = NAV_MEDIA[i];
    if (!md) return;
    if (entryKey && entryKey !== curEntry) switchStroke(entryKey);
    navSetOpen('drown', true);
    navSetOpen('drown:' + media, true);
    navApplyView(md.fallbackView);
  }

  function switchStroke(key) {
    if (!isEntryKey(key) || key === curEntry) return;
    curEntry = key;
    saveEntry(key);
    // 每个泳姿各自记忆上次视角，首次进入默认水下斜侧
    stdViewSel = stdViewByStroke[key] || VIEW_DEFAULT;
    // 待判页签同样按泳姿记忆；没记过就让系统按已有视频的自动识别结果定位
    curJudgeView = judgeViewByEntry[key] || '';
    judgeViewAuto = !judgeViewByEntry[key];
    ensureJudgeView();
    // 切换后若当前打开的视频/标准不属于新选中项，退回列表，避免上下文错位
    if (curTab === 'judge' && activeId) {
      var cur = null;
      var cur = findJudgeItem(activeId);
      if (cur && entryOf(cur) !== key) closePlayer();
    }
    if (curTab === 'std' && activeStdId) {
      var std = findStd(activeStdId);
      if (std && entryOf(std) !== key) closeStdEditor();
    }
    render();
  }

  function onNavClick(ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var row = t.closest('.mm-row');
    if (row && row.classList.contains('is-disabled')) return;
    // 展开箭头（以及“中心主题 / 游泳”整行）只开合，不切换内容
    var toggle = t.closest('[data-mm-toggle]');
    if (toggle) { navToggleNode(toggle.getAttribute('data-mm-toggle')); return; }
    // V0.359：顶层节点（防溺水 / 摄像头）是按钮而非 .mm-label 行，单独接一层
    var rootTabNode = t.closest('.mm-root-hit[data-mm-tab], .mm-root[data-mm-tab]');
    if (rootTabNode) {
      var rootTab = rootTabNode.getAttribute('data-mm-tab');
      var rootEntry = rootTabNode.getAttribute('data-mm-entry') || '';
      navSrc = 'none';
      // 点主体 = 回到未分类的原溺水页（分类子树只影响筛选，不影响数据）
      drownFocus = '';
      if (rootTab && rootTab !== curTab) setTab(rootTab);
      if (rootEntry === 'drown' && curEntry !== 'drown') switchStroke('drown');
      renderNav();
      render();
      return;
    }
    var label = t.closest('.mm-label');
    if (!label) return;
    var tab = label.getAttribute('data-mm-tab') || '';
    var stroke = label.getAttribute('data-mm-stroke') || '';
    var view = label.getAttribute('data-mm-view') || '';
    var entry = label.getAttribute('data-mm-entry') || '';
    var media = label.getAttribute('data-mm-media') || '';
    var drownFocusAttr = label.getAttribute('data-mm-drown') || '';
    var openId = label.getAttribute('data-mm-open') || '';
    var sport = label.getAttribute('data-mm-sport') || '';
    var bdir = label.getAttribute('data-mm-bdir') || '';
    var bview = label.getAttribute('data-mm-bview') || '';

    // 球类节点：项目 / 目录 / 视角三级都只切球类视图，不碰游泳的状态
    if (sport || bdir || bview) {
      // 切视角 / 目录时退出播放器，直接回到该视角列表
      if (activeId && findBallItem(activeId)) closePlayer();
      if (sport) ballSel.sport = sport;
      if (bdir) ballSel.dir = bdir;
      if (bview) ballSel.view = bview;
      saveBallSel();
      navSetOpen('ball:' + ballSel.sport, true);
      if (bdir) navSetOpen('ball:' + ballSel.sport + ':' + bdir, true);
      if (curTab !== 'ball') setTab('ball'); else render();
      return;
    }

    // V0.371：溺水分类入口（正确/错误视频 × 水上/水下视角）：只切筛选，页面与能力全部复用
    if (drownFocusAttr) {
      drownFocus = drownFocusAttr;
      navSrc = 'none';
      navSetOpen('drown', true);
      if (openId) navSetOpen(openId, true);
      if (tab && tab !== curTab) setTab(tab);
      if (curEntry !== 'drown') switchStroke('drown');
      if (activeId) closePlayer();
      renderNav();
      render();
      return;
    }

    // V0.367：记录页面入口（培训 / 裁判辅助），只影响导航当前态，不改变任何数据
    // V0.398 / V0.399：标准动作与待判视频都按入口分集合，切换入口时退出上一处打开的
    // 标注编辑器 / 播放器，避免界面停在对侧集合的条目上
    var navSrcAttr = label.getAttribute('data-nav-src') || '';
    var prevSrc = navSrc;
    if (navSrcAttr) navSrc = navSrcAttr;
    else if (tab === 'std' || tab === 'judge') navSrc = 'train';
    if (navSrc !== prevSrc) {
      if (curTab === 'std' && activeStdId) closeStdEditor();
      if (curTab === 'judge' && activeId) {
        var opened = findJudgeItem(activeId);
        if (opened && (opened.lib || 'train') !== curJudgeLib()) closePlayer();
      }
    }

    if (tab && tab !== curTab) setTab(tab);
    if (entry === 'drown' && curEntry !== 'drown') switchStroke('drown');
    if (stroke && stroke !== curEntry) switchStroke(stroke);
    if (openId) navSetOpen(openId, true);
    if (view) { navApplyView(view); return; }
    if (media) { navApplyMedia(media, entry || curEntry); return; }
    renderNav();
  }

  if (navTree) navTree.addEventListener('click', onNavClick);

  // ---------------------------------------------------------------- 进度比对（V0.378 定稿口径・只读）
  /* 红 = 官方教案（固定）；绿 = 学员进度，每条按「此前已通过的记录数」映射到官方课或考核门。
   * 映射链示例：绿2→红2（未通过）→ 绿3 仍→红2（通过）→ 绿4→红3
   * → 绿5 为阶段一考核（挂在黄色考核门，不占红圈，通过）→ 绿6→第二阶段第一课红4。
   * 整页只读：无角色切换、无标记通过、无添加进度；点气泡进入独立详情页。
   * 数据全部为示例数据，只存在内存，不写 IndexedDB，也不读写游泳 / 球类 / 判错数据。 */
  // V0.387：官方教案改为读取 assets/plans/official_breast.json（12 节 5 阶段，教材表 5-2-1）；
  // 这里的阶段仅供 A/B 机构教案（8 节 3 阶段）与 JSON 加载失败时兜底使用。
  var PG_STAGES_AB = [
    { name: '阶段一 · 熟悉水性', firstNo: 1, lastNo: 3, range: '第 1–3 节', gate: '考核门：水中呼气 10 次 + 浮板打腿 10 米' },
    { name: '阶段二 · 蛙泳配合', firstNo: 4, lastNo: 6, range: '第 4–6 节', gate: '考核门：蛙泳 25 米连续换气 3 次' },
    { name: '阶段三 · 耐力与自救', firstNo: 7, lastNo: 8, range: '第 7–8 节', gate: '考核门：蛙泳 50 米 + 仰漂 30 秒' }
  ];
  var PG_STAGES = PG_STAGES_AB;
  /** 阶段随当前教案切换：官方（JSON 5 阶段）/ A、B（3 阶段） */
  function pgUseStages() {
    var s = (PG_SETS[pgPlanSet] || {}).stages;
    PG_STAGES = (s && s.length) ? s : PG_STAGES_AB;
  }
  // 三套教案；官方教案的节次与阶段在 JSON 加载后覆盖（12 节 5 阶段），A/B 仍为 8 节 3 阶段
  // 下拉切换只换左栏教案内容，映射与学员记录不变
  var PG_SETS = {
    official: {
      name: '官方教案进度',
      lessons: [
        { no: 1, title: '熟悉水性 · 呼吸关', summary: '水中呼气 10 次，抱膝浮体，先把脸放进水里。', stage: 1, duration: '60 分钟',
          goals: '消除怕水，建立口鼻呼气节奏。', drills: ['池边水中呼气 10 次 ×3 组', '抱膝浮体 3 组', '扶边漂浮 10 秒'] },
        { no: 2, title: '浮板打腿 · 直腿', summary: '扶板直腿打腿 10 米×4，脚背压水。', stage: 1, duration: '60 分钟',
          goals: '直腿打腿，脚背压水产生推进。', drills: ['陆上直腿模仿', '扶板打腿 10 米 ×4', '仰面打腿 10 米'] },
        { no: 3, title: '蛙泳腿 · 收翻蹬夹', summary: '陆上模仿 + 水中 10 米×3，按收翻蹬夹顺序。', stage: 1, duration: '60 分钟',
          goals: '掌握收翻蹬夹顺序与节奏。', drills: ['陆上收翻蹬夹模仿 20 次', '扶板蛙泳腿 10 米 ×3', '蛙泳腿 + 换气 10 米'] },
        { no: 4, title: '划手与换气', summary: '划手抱水，抬头换气 1 次，手呼吸配合。', stage: 2, duration: '60 分钟',
          goals: '划手与呼吸同步，不再憋气。', drills: ['陆上划手模仿', '水中划手走 10 米 ×3', '划手 + 换气 15 米'] },
        { no: 5, title: '手腿配合 · 一次换气', summary: '两次腿一次手一次换气，按 2:1:1 节奏。', stage: 2, duration: '60 分钟',
          goals: '建立 2:1:1 配合节奏。', drills: ['分解配合 15 米 ×3', '完整配合 15 米 ×2', '连续换气 3 次'] },
        { no: 6, title: '完整配合 25 米', summary: '连续蛙泳 25 米，换气 3 次以上。', stage: 2, duration: '60 分钟',
          goals: '完整配合连续游 25 米。', drills: ['25 米完整配合 ×3', '出发与到边练习', '节奏控制'] },
        { no: 7, title: '耐力游 · 节奏控制', summary: '50 米分组游，控制节奏与转身。', stage: 3, duration: '60 分钟',
          goals: '稳定节奏，延长连续游距离。', drills: ['50 米 ×2 分组游', '转身练习 10 次', '呼吸节奏 3:1'] },
        { no: 8, title: '仰漂与自救', summary: '仰漂 30 秒、水中转身与呼救。', stage: 3, duration: '60 分钟',
          goals: '具备基础自救与呼救能力。', drills: ['仰漂 30 秒 ×3', '水中转身 10 次', '呼救与岸上脱离演练'] }
      ]
    },
    a: {
      name: '机构教案 A（示例）',
      lessons: [
        { no: 1, title: '水感建立 · 呼气', summary: '池边呼气 15 次，水中行走 10 米，脸入水 5 秒。', stage: 1, duration: '50 分钟',
          goals: '适应水环境，掌握连续呼气。', drills: ['池边呼气 15 次', '水中行走 10 米 ×2', '脸入水数 5 秒 ×5'] },
        { no: 2, title: '漂浮与站立', summary: '抱膝漂浮、俯漂与安全站立各 3 组。', stage: 1, duration: '50 分钟',
          goals: '能在漂浮状态下安全站起。', drills: ['抱膝漂浮 3 组', '俯漂 10 秒 ×3', '站立还原 5 次'] },
        { no: 3, title: '初级打腿', summary: '扶板打腿 8 米×4，强调脚背压水。', stage: 1, duration: '50 分钟',
          goals: '建立打腿节奏与推进感。', drills: ['池边打腿 20 秒 ×3', '扶板打腿 8 米 ×4', '仰面打腿 8 米'] },
        { no: 4, title: '蛙泳腿入门', summary: '陆上模仿 + 扶板蛙泳腿 8 米×3。', stage: 2, duration: '50 分钟',
          goals: '做出完整收翻蹬夹动作。', drills: ['陆上模仿 15 次', '扶板蛙泳腿 8 米 ×3', '蛙泳腿 + 呼气 8 米'] },
        { no: 5, title: '划手与呼吸', summary: '划手走 8 米×3，配合抬头换气。', stage: 2, duration: '50 分钟',
          goals: '划手与换气初步同步。', drills: ['陆上划手 15 次', '划手走 8 米 ×3', '划手 + 换气 8 米'] },
        { no: 6, title: '配合游 15 米', summary: '手腿配合连续游 15 米，换气 2 次。', stage: 2, duration: '50 分钟',
          goals: '完成 15 米配合游。', drills: ['分解配合 10 米 ×2', '15 米配合游 ×3', '连续换气 2 次'] },
        { no: 7, title: '耐力 30 米', summary: '30 米分组游 ×3，控制节奏。', stage: 3, duration: '50 分钟',
          goals: '连续游 30 米不中断。', drills: ['30 米 ×3', '转身练习 8 次', '呼吸节奏 2:1'] },
        { no: 8, title: '自救与仰漂', summary: '仰漂 20 秒、呼救与岸上脱离。', stage: 3, duration: '50 分钟',
          goals: '具备初步自救意识与动作。', drills: ['仰漂 20 秒 ×3', '呼救演练 5 次', '扶边脱离 5 次'] }
      ]
    },
    b: {
      name: '机构教案 B（示例）',
      lessons: [
        { no: 1, title: '水感与呼气', summary: '游戏化水感练习 + 呼气 20 次。', stage: 1, duration: '45 分钟',
          goals: '在游戏中建立水感与呼气习惯。', drills: ['水中捡物 10 次', '呼气 20 次', '脸入水 5 秒 ×5'] },
        { no: 2, title: '扶板打腿', summary: '扶板打腿 6 米×5，小幅度快频率。', stage: 1, duration: '45 分钟',
          goals: '形成连续打腿节奏。', drills: ['扶板打腿 6 米 ×5', '池边打腿 20 秒 ×3', '仰面打腿 6 米'] },
        { no: 3, title: '蛙泳腿节奏', summary: '收翻蹬夹 6 米×4，强调滑行。', stage: 1, duration: '45 分钟',
          goals: '蹬夹后有滑行，节奏清晰。', drills: ['陆上模仿 15 次', '蛙泳腿 6 米 ×4', '滑行练习 6 米'] },
        { no: 4, title: '换气时机', summary: '划手抬头换气，强调晚抬头。', stage: 2, duration: '45 分钟',
          goals: '换气不抬头过高、不憋气。', drills: ['划手换气 8 米 ×3', '换气节奏 10 次', '划手走 8 米'] },
        { no: 5, title: '手腿配合', summary: '2:1:1 配合 10 米×3。', stage: 2, duration: '45 分钟',
          goals: '掌握 2:1:1 配合顺序。', drills: ['分解配合 10 米 ×3', '完整配合 10 米 ×2', '连续换气 2 次'] },
        { no: 6, title: '完整配合 20 米', summary: '连续蛙泳 20 米，换气 3 次。', stage: 2, duration: '45 分钟',
          goals: '完整配合游 20 米。', drills: ['20 米 ×2', '到边练习 5 次', '节奏控制'] },
        { no: 7, title: '耐力 40 米', summary: '40 米分组游 ×2，控制呼吸。', stage: 3, duration: '45 分钟',
          goals: '连续游 40 米，节奏稳定。', drills: ['40 米 ×2', '转身 8 次', '呼吸节奏 2:1'] },
        { no: 8, title: '安全自救', summary: '仰漂、抽筋应对与呼救。', stage: 3, duration: '45 分钟',
          goals: '掌握基础自救与呼救流程。', drills: ['仰漂 20 秒 ×3', '抽筋应对演练', '呼救与岸上脱离'] }
      ]
    }
  };
  var pgPlanSet = 'official';
  function pgLessons() { return (PG_SETS[pgPlanSet] || PG_SETS.official).lessons; }

  /* V0.387：官方教案来自站点 JSON（assets/plans/official_breast.json，12 节 5 阶段）。
   * 仅做字段归一化（节次 / 标题 / 本节动作 / 教材标准 / 阶段门），不改写原文内容；
   * 读取失败时保留内置 8 节数据兜底，页面不空白。 */
  var pgOfficialReady = false;
  var pgOfficialLoading = false;
  var pgOfficialFailed = false;

  /** 阶段门原文较长，取分号前的主句，用于考核门条（详情页仍展示全文） */
  function pgGateFirst(text) {
    return String(text || '').split('；')[0];
  }

  /** 已结业示例：按教案节次 + 阶段门生成完整记录（全部通过，末条为最后一段的考核） */
  function pgBuildGraduated(stages, lessons) {
    var gateByLast = {};
    stages.forEach(function (st) { gateByLast[st.lastNo] = st; });
    var recs = [];
    var seq = 1;
    var day = new Date(2026, 8, 5);   // 2026-09-05 起，每周一节
    function fmt(dt) {
      var m = dt.getMonth() + 1, d = dt.getDate();
      return dt.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d);
    }
    function nextWeek() { day = new Date(day.getTime() + 7 * 86400000); }
    lessons.forEach(function (L) {
      recs.push({
        id: 'c' + seq, seq: seq, kind: 'lesson', date: fmt(day), passed: true,
        content: '第 ' + seq + ' 次课 · ' + L.title + '。本节内容：' + L.summary + '。'
      });
      seq++; nextWeek();
      var st = gateByLast[L.no];
      if (st) {
        recs.push({
          id: 'c' + seq, seq: seq, kind: 'exam', examStage: st.seq, date: fmt(day), passed: true,
          content: '阶段' + st.seq + ' 考核：' + pgGateFirst(st.gate) + '。'
        });
        seq++; nextWeek();
      }
    });
    return recs;
  }

  /** V0.390：A 列分类缺失时记录节次并停止套用（不猜分类） */
  var pgOfficialMissing = 0;

  /** 把 JSON 归一化成页面结构：stages（按 A 列分类归组的 4 段）+ lessons（no/title/summary/stage/duration/goals/drills） */
  function pgApplyOfficial(d) {
    var cats = d.categories || [];
    var catOrder = {};
    var itemCat = {};
    cats.forEach(function (c, i) {
      catOrder[c.name] = i;
      (c.items || []).forEach(function (it) { itemCat[it.item] = c.name; });
    });
    var lessonsRaw = d.lessons || [];
    // 某节没有 A 列分类 → 停止并报告，不猜
    for (var li = 0; li < lessonsRaw.length; li++) {
      if (!(lessonsRaw[li].groups || []).length) {
        pgOfficialMissing = lessonsRaw[li].no;
        pgOfficialFailed = true;
        return;
      }
    }
    if (!cats.length || !lessonsRaw.length) {
      pgOfficialMissing = lessonsRaw.length ? 0 : 1;
      pgOfficialFailed = true;
      return;
    }

    // 节次边界取自 JSON 的阶段分段（由 A 列分类归组），把纯「考核」段并入前一段
    var rawStages = (d.stages || []).slice();
    function lessonsOf(st) {
      return lessonsRaw.filter(function (L) { return L.no >= st.first_no && L.no <= st.last_no; });
    }
    function isExamStage(st) {
      var ls = lessonsOf(st);
      return ls.length > 0 && ls.every(function (L) {
        var ni = L.new_items || [];
        return ni.length > 0 && ni.every(function (x) { return x === '考核'; });
      });
    }
    while (rawStages.length > 1 && isExamStage(rawStages[rawStages.length - 1])) {
      var tail = rawStages.pop();
      var keep = rawStages[rawStages.length - 1];
      rawStages[rawStages.length - 1] = {
        seq: keep.seq,
        name: keep.name,
        first_no: keep.first_no,
        last_no: tail.last_no,
        gate: tail.gate   // 考核门并入：阶段门用考核标准
      };
    }

    var usedCat = 0;
    var stages = [];
    for (var si = 0; si < rawStages.length; si++) {
      var st = rawStages[si];
      var ls2 = lessonsOf(st);
      var newCats = [];
      ls2.forEach(function (L) {
        (L.new_items || []).forEach(function (x) {
          var c = itemCat[x];
          if (c && newCats.indexOf(c) < 0) newCats.push(c);
        });
      });
      newCats.sort(function (a, b) { return catOrder[a] - catOrder[b]; });
      var cat = null;
      for (var ci = 0; ci < newCats.length; ci++) {
        if (catOrder[newCats[ci]] >= usedCat) { cat = newCats[ci]; break; }
      }
      if (!cat) {   // 该段找不到可归属的 A 列分类 → 停止并报告
        pgOfficialMissing = st.first_no;
        pgOfficialFailed = true;
        return;
      }
      usedCat = catOrder[cat] + 1;
      var segs = String(st.name || '').split('·').map(function (x) { return x.trim(); }).filter(Boolean);
      var desc = segs.length > 1 ? segs[segs.length - 1] : (segs[0] || cat);
      var idx = si + 1;
      stages.push({
        seq: idx,
        cat: cat,
        name: '阶段' + idx + '：' + cat + ' · ' + desc,
        gateName: '阶段' + idx + ' · 考核门',
        firstNo: st.first_no,
        lastNo: st.last_no,
        range: '第 ' + st.first_no + '–' + st.last_no + ' 节',
        gate: (st.gate && st.gate.content) || ''
      });
    }

    function stageIdxOf(no) {
      for (var k = 0; k < stages.length; k++) {
        if (no >= stages[k].firstNo && no <= stages[k].lastNo) return stages[k].seq;
      }
      return 0;
    }

    var lessons = lessonsRaw.map(function (L) {
      var du = L.duration || {};
      var dur = (du.minutes_min && du.minutes_max)
        ? (du.minutes_min + '–' + du.minutes_max + ' 分钟')
        : (du.text || '');
      return {
        no: L.no,
        title: L.title,
        summary: (L.items || []).join(' · '),
        stage: stageIdxOf(L.no),
        duration: dur,
        goals: (L.standard && L.standard.text) || '',
        drills: ((L.star_items && L.star_items.length) ? L.star_items : (L.items || [])).slice()
      };
    });
    if (!stages.length || !lessons.length) {
      pgOfficialMissing = pgOfficialMissing || 1;
      pgOfficialFailed = true;
      return;
    }
    PG_SETS.official = {
      name: '官方教案 · 蛙泳 ' + lessons.length + ' 节',
      lessons: lessons,
      stages: stages
    };
    pgRecordsGraduated = pgBuildGraduated(stages, lessons);
    pgRecords = pgStatus === 'graduated' ? pgRecordsGraduated : pgRecordsActive;
    pgOfficialReady = true;
  }
  // 示例记录（整页只读）：两套示例状态，切换只换展示数据，不改判定与详情逻辑
  // 在读（12 节口径）：绿1→红1；绿2→红2 未通过；绿3 仍→红2 且通过；绿4 为阶段一考核（通过）；
  // 绿5→红3；绿6→红4 未通过（当前）
  var pgRecordsActive = [
    { id: 'g1', seq: 1, kind: 'lesson', date: '2026-12-06', passed: true,
      content: '第 1 次课：呼吸、站立与漂浮，能把脸放进水里，抱膝浮体 3 组，不再抓池边。' },
    { id: 'g2', seq: 2, kind: 'lesson', date: '2026-12-13', passed: false,
      content: '第 2 次课：滑行与池边蛙泳腿，膝盖还是会弯、滑行不足，未达到本节要求。' },
    { id: 'g3', seq: 3, kind: 'lesson', date: '2026-12-20', passed: true,
      content: '第 3 次课：复训滑行与池边蛙泳腿，收翻蹬夹顺序清晰，教练判定通过。' },
    { id: 'g4', seq: 4, kind: 'exam', examStage: 1, date: '2026-12-27', passed: true,
      content: '阶段一考核：陆上模仿动作与池边蛙泳腿正确，漂浮与连续呼吸达标，准许进入下一阶段。' },
    { id: 'g5', seq: 5, kind: 'lesson', date: '2027-01-03', passed: true,
      content: '第 5 次课：扶板蹬腿 25 米×2，脚背压水，推进稳定。' },
    { id: 'g6', seq: 6, kind: 'lesson', date: '2027-01-10', passed: false,
      content: '第 6 次课：腿加呼吸 25 米×2，换气仍偏晚，未达到本节要求。' }
  ];
  // 已结业：按当前官方教案的节次与阶段门生成（12 节 + 4 门 = 16 条，全部通过，末条为末段考核）
  var pgRecordsGraduated = pgBuildGraduated(PG_STAGES_AB, PG_SETS.official.lessons);
  var pgStatus = 'active';   // active 在读 / graduated 已结业（只读示例切换）
  var pgRecords = pgRecordsActive;
  var PG_TROPHY = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
    '<path fill="#FFD54A" d="M7 4h10v2h3v3a6 6 0 0 1-5.2 5.9A5 5 0 0 1 13 17.9V20h3v2H8v-2h3v-2.1a5 5 0 0 1-1.8-2A6 6 0 0 1 4 9V6h3V4zm0 4H6v1a4 4 0 0 0 3 3.9V8H7zm10 0v4.9A4 4 0 0 0 20 9V8h-3z"/></svg>';
  var pgInited = false;
  var pgDetailOpen = false;
  var pgScrollY = 0;

  /** 官方教案顺序（含阶段考核门）：课程与考核都占一个进度位，考核位不画红圈 */
  function pgPlan() {
    var plan = [];
    PG_STAGES.forEach(function (st) {
      for (var no = st.firstNo; no <= st.lastNo; no++) plan.push({ kind: 'lesson', no: no });
      plan.push({ kind: 'exam', stage: st });
    });
    return plan;
  }
  /** 按「此前已通过的记录数」逐条映射；返回 [{rec, item, passedBefore}] */
  function pgMapped() {
    var plan = pgPlan();
    var passed = 0;
    return pgRecords.map(function (r) {
      var item = plan[Math.min(passed, plan.length - 1)];
      var out = { rec: r, item: item, passedBefore: passed };
      if (r.passed) passed++;
      return out;
    });
  }
  function pgLessonOf(no) { return pgLessons()[no - 1] || null; }
  function pgStageOf(no) {
    for (var i = 0; i < PG_STAGES.length; i++) {
      if (no >= PG_STAGES[i].firstNo && no <= PG_STAGES[i].lastNo) return PG_STAGES[i];
    }
    return null;
  }
  function pgGatePassed(st) {
    return pgMapped().some(function (m) {
      return m.item.kind === 'exam' && m.item.stage === st && m.rec.passed;
    });
  }
  function pgChip(passed) {
    return passed ? '<span class="pg-chip">已通过</span>' : '<span class="pg-chip wait">未通过</span>';
  }

  /** 绿圈：V0.386 起按「已通过 / 当前 / 已结业」加深描边；已结业最后一条把编号换成奖杯 */
  function pgGreenDot(m) {
    var isLast = pgStatus === 'graduated' && m.rec.seq === pgRecords.length;
    var isNow = pgStatus === 'active' && m.rec.seq === pgRecords.length;
    return '<span class="pg-dot green' +
      (m.rec.passed ? ' is-done' : '') +
      (isNow ? ' is-now' : '') +
      (isLast ? ' is-trophy' : '') + '"' +
      (isLast ? ' title="已结业" aria-label="已结业"' : '') + '>' +
      (isLast ? PG_TROPHY : m.rec.seq) + '</span>';
  }

  /* ---------- V0.391：进度比对气泡内视频（独立 IndexedDB，不复用待判 / 溺水视频库） ---------- */
  var PG_MEDIA_DB = 'lifeguard-progress-media';
  // V0.403：单条视频上限改用全站统一常量 VIDEO_MAX_MB（400MB），本处不再单独维护数值。
  var pgMediaDbHandle = null;
  var pgMedia = null;          // key -> 记录（含 blob / thumb）
  var pgMediaLoaded = false;
  var pgMediaLoading = false;
  var pgMediaCtx = null;       // 上传抽屉上下文
  var pgPlayUrl = '';

  function pgMediaKey(kind, planId, no, recId) {
    return kind === 'official' ? 'official:' + planId + ':' + no : 'student:' + recId;
  }
  function pgMediaGet(kind, planId, no, recId) {
    return (pgMedia || {})[pgMediaKey(kind, planId, no, recId)] || null;
  }
  function pgMediaDbOpen() {
    return new Promise(function (resolve, reject) {
      if (pgMediaDbHandle) return resolve(pgMediaDbHandle);
      var req = indexedDB.open(PG_MEDIA_DB, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('clips')) db.createObjectStore('clips', { keyPath: 'key' });
      };
      req.onsuccess = function () { pgMediaDbHandle = req.result; resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function pgMediaLoad(cb) {
    if (pgMediaLoaded || pgMediaLoading) return;
    pgMediaLoading = true;
    pgMediaDbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('clips', 'readonly');
        var rq = tx.objectStore('clips').getAll();
        rq.onsuccess = function () { resolve(rq.result || []); };
        rq.onerror = function () { reject(rq.error); };
      });
    }).then(function (list) {
      pgMedia = {};
      list.forEach(function (x) { pgMedia[x.key] = x; });
    }).catch(function () { pgMedia = {}; }).then(function () {
      pgMediaLoading = false;
      pgMediaLoaded = true;
      if (cb) cb();
    });
  }
  /** 取视频首帧生成 16:9 缩略图（dataURL）；失败返回空串，仍可播放 */
  function pgVideoThumb(file) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      var done = false;
      function finish(out) {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        resolve(out);
      }
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadeddata = function () {
        try { video.currentTime = Math.min(0.1, (video.duration || 0) / 2 || 0); } catch (e) { finish(''); }
      };
      video.onseeked = function () {
        var w = 320, h = 180;
        var c = document.createElement('canvas');
        c.width = w; c.height = h;
        var ctx = c.getContext('2d');
        var vw = video.videoWidth || w;
        var vh = video.videoHeight || h;
        var sc = Math.max(w / vw, h / vh);
        try {
          ctx.drawImage(video, (w - vw * sc) / 2, (h - vh * sc) / 2, vw * sc, vh * sc);
          finish(c.toDataURL('image/jpeg', 0.82));
        } catch (e) { finish(''); }
      };
      video.onerror = function () { finish(''); };
      setTimeout(function () { finish(''); }, 4000);
      video.src = url;
    });
  }
  function pgEnsureMediaUi() {
    if (document.getElementById('pgMediaModal')) return;
    var up = document.createElement('div');
    up.id = 'pgMediaModal';
    up.className = 'pg-modal';
    up.hidden = true;
    up.innerHTML =
      '<div class="pg-modal-mask" data-pg-media-close></div>' +
      '<div class="pg-modal-card" role="dialog" aria-modal="true" aria-labelledby="pgMediaTitle">' +
      '<h2 class="pg-modal-title" id="pgMediaTitle">上传视频</h2>' +
      '<p class="pg-modal-sub" id="pgMediaSub"></p>' +
      '<div class="pg-field" id="pgMediaTagField"><span>来源</span><div class="pg-tag-row">' +
      ['裁判', '家长', '本人'].map(function (x) {
        return '<button class="pg-tag-btn" type="button" data-pg-tag="' + x + '">' + x + '</button>';
      }).join('') +
      '</div></div>' +
      '<label class="pg-field"><span>视频文件</span>' +
      '<input class="pg-input pg-media-file" id="pgMediaFile" type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" /></label>' +
      '<p class="pg-add-tip" id="pgMediaTip">支持 mp4 / webm / mov，单文件不超过 ' + VIDEO_MAX_MB + 'MB；缩略图自动取视频首帧。</p>' +
      '<div class="pg-modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-pg-media-close>取消</button>' +
      '<button class="btn btn-primary" id="pgMediaSave" type="button">保存视频</button>' +
      '</div></div>';
    document.body.appendChild(up);

    var play = document.createElement('div');
    play.id = 'pgPlayModal';
    play.className = 'pg-play-modal';
    play.hidden = true;
    play.innerHTML = '<div class="pg-modal-mask" data-pg-play-close></div>' +
      '<div class="pg-play-card">' +
      '<div class="pg-play-bar"><span class="pg-play-title" id="pgPlayTitle"></span>' +
      '<button class="pg-play-close" type="button" data-pg-play-close>关闭</button></div>' +
      '<video id="pgPlayVideo" controls playsinline></video></div>';
    document.body.appendChild(play);

    up.addEventListener('click', function (e) {
      var t = e.target;
      if (t.closest('[data-pg-media-close]')) { pgCloseMedia(); return; }
      var tb = t.closest('[data-pg-tag]');
      if (tb) { pgSetTag(tb.getAttribute('data-pg-tag')); return; }
      if (t.id === 'pgMediaSave') pgSaveMedia();
    });
    play.addEventListener('click', function (e) {
      if (e.target.closest('[data-pg-play-close]')) pgClosePlay();
    });
  }
  function pgSetTag(tag) {
    if (!pgMediaCtx) return;
    pgMediaCtx.tag = tag;
    var btns = document.querySelectorAll('#pgMediaModal [data-pg-tag]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('is-on', btns[i].getAttribute('data-pg-tag') === tag);
    }
  }
  function pgOpenMedia(btn) {
    pgEnsureMediaUi();
    var kind = btn.getAttribute('data-pg-up');
    var planId = kind === 'official' ? btn.getAttribute('data-pg-plan') : null;
    var no = kind === 'official' ? Number(btn.getAttribute('data-pg-no')) : null;
    var recId = kind === 'student' ? btn.getAttribute('data-pg-rec') : null;
    var cur = pgMediaGet(kind, planId, no, recId);
    pgMediaCtx = { kind: kind, planId: planId, no: no, recId: recId, tag: (cur && cur.tag) || '裁判' };
    var rec = recId ? pgRecords.filter(function (r) { return r.id === recId; })[0] : null;
    document.getElementById('pgMediaTitle').textContent = cur ? '替换视频' : '上传视频';
    document.getElementById('pgMediaSub').textContent = kind === 'official'
      ? (PG_SETS[planId] || {}).name + ' · 第 ' + no + ' 节（官方视频）'
      : '我的进度 · 第 ' + (rec ? rec.seq : '') + ' 节（学员视频，请选择来源）';
    document.getElementById('pgMediaTagField').hidden = kind !== 'student';
    document.getElementById('pgMediaFile').value = '';
    var tip = document.getElementById('pgMediaTip');
    tip.classList.remove('is-error');
    tip.textContent = '支持 mp4 / webm / mov，单文件不超过 ' + VIDEO_MAX_MB + 'MB；缩略图自动取视频首帧。';
    pgSetTag(pgMediaCtx.tag);
    document.getElementById('pgMediaModal').hidden = false;
  }
  function pgCloseMedia() {
    var m = document.getElementById('pgMediaModal');
    if (m) m.hidden = true;
    pgMediaCtx = null;
  }
  function pgMediaError(msg) {
    var tip = document.getElementById('pgMediaTip');
    if (!tip) return;
    tip.textContent = msg;
    tip.classList.add('is-error');
  }
  function pgSaveMedia() {
    if (!pgMediaCtx) return;
    var fileEl = document.getElementById('pgMediaFile');
    var tip = document.getElementById('pgMediaTip');
    var file = fileEl.files && fileEl.files[0];
    if (!file) { pgMediaError('请选择视频文件后再保存。'); return; }
    var okType = /^video\//.test(file.type || '') || /\.(mp4|webm|mov|m4v)$/i.test(file.name || '');
    if (!okType) { pgMediaError('只支持 mp4 / webm / mov 视频文件。'); return; }
    if (file.size > VIDEO_MAX_BYTES) {
      pgMediaError('文件超过 ' + VIDEO_MAX_MB + 'MB（当前 ' + Math.round(file.size / 1048576) + 'MB），请压缩后再上传。');
      return;
    }
    tip.classList.remove('is-error');
    tip.textContent = '正在生成缩略图并保存…';
    var ctx = pgMediaCtx;
    pgVideoThumb(file).then(function (thumb) {
      var rec = {
        key: pgMediaKey(ctx.kind, ctx.planId, ctx.no, ctx.recId),
        kind: ctx.kind,
        planId: ctx.planId,
        lessonNo: ctx.no,
        recId: ctx.recId,
        tag: ctx.kind === 'student' ? ctx.tag : '',
        name: file.name,
        type: file.type || 'video/mp4',
        size: file.size,
        updatedAt: Date.now(),
        thumb: thumb,
        blob: file
      };
      return pgMediaDbOpen().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction('clips', 'readwrite');
          var rq = tx.objectStore('clips').put(rec);   // 同 key 覆盖旧记录
          rq.onsuccess = function () { resolve(); };
          rq.onerror = function () { reject(rq.error); };
        });
      }).then(function () {
        if (!pgMedia) pgMedia = {};
        pgMedia[rec.key] = rec;
        pgCloseMedia();
        renderProgress();
      });
    }).catch(function (err) {
      // V0.403：配额不足与「文件本身读不出来」分开提示，避免把 400MB 写失败说成格式错误
      var name = err && (err.name || (err.target && err.target.error && err.target.error.name));
      if (name === 'QuotaExceededError' || (err && err.code === 22)) {
        pgMediaError('浏览器本地存储空间不足，这条 ' + fmtSize(file.size) +
          ' 的视频没存下。请先删除进度比对里已有的视频，或在浏览器设置中清理本站数据后重试。');
        return;
      }
      pgMediaError('视频读取失败，请换一个文件重试。');
    });
  }
  function pgPlayMedia(key) {
    var m = (pgMedia || {})[key];
    if (!m) return;
    pgEnsureMediaUi();
    var modal = document.getElementById('pgPlayModal');
    var video = document.getElementById('pgPlayVideo');
    if (pgPlayUrl) { URL.revokeObjectURL(pgPlayUrl); pgPlayUrl = ''; }
    video.pause();
    video.removeAttribute('src');
    video.load();
    pgPlayUrl = URL.createObjectURL(m.blob);
    video.src = pgPlayUrl;
    var rec = m.recId ? pgRecords.filter(function (r) { return r.id === m.recId; })[0] : null;
    document.getElementById('pgPlayTitle').textContent =
      (m.kind === 'official' ? '官方视频 · 第 ' + m.lessonNo + ' 节' : '学员视频 · 第 ' + (rec ? rec.seq : '') + ' 节') +
      (m.tag ? ' · ' + m.tag : '') + ' · ' + (m.name || '');
    modal.hidden = false;
    var p = video.play();
    if (p && p.catch) p.catch(function () {});
  }
  function pgClosePlay() {
    var modal = document.getElementById('pgPlayModal');
    var video = document.getElementById('pgPlayVideo');
    if (modal) modal.hidden = true;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    if (pgPlayUrl) { URL.revokeObjectURL(pgPlayUrl); pgPlayUrl = ''; }
  }
  /** 气泡内视频块：无视频显示占位 + 上传入口；有视频显示缩略图 + 标签 + 替换 */
  function pgMediaBlock(kind, planId, no, recId) {
    var key = pgMediaKey(kind, planId, no, recId);
    var m = (pgMedia || {})[key];
    var tag = kind === 'official' ? '官方视频' : (m && m.tag ? m.tag : '');
    var attrs = kind === 'official'
      ? 'data-pg-up="official" data-pg-plan="' + planId + '" data-pg-no="' + no + '"'
      : 'data-pg-up="student" data-pg-rec="' + recId + '"';
    var inner;
    if (m) {
      inner = (m.thumb ? '<img class="pg-thumb-img" src="' + m.thumb + '" alt="" />' : '') +
        (tag ? '<span class="pg-media-tag">' + tag + '</span>' : '') +
        '<span class="pg-thumb-hint">进入详情 ›</span>' +
        '<button class="pg-media-edit" type="button" ' + attrs + '>替换</button>';
    } else {
      inner = '<span class="pg-thumb-empty">' +
        (tag ? '<span class="pg-media-tag">' + tag + '</span>' : '') +
        '<button class="pg-media-add" type="button" ' + attrs + '>＋ 上传视频</button></span>';
    }
    return '<div class="pg-b-media' + (m ? ' has-video' : '') + '">' +
      '<div class="pg-thumb">' + inner + '</div></div>';
  }

  /** 如果在读 / 已结业分段切换（V0.389：底部与顶部同一控件结构，均带 data-pg-status，双向联动） */
  function pgStatusToggle(extraClass) {
    var onActive = pgStatus === 'active';
    var onGrad = pgStatus === 'graduated';
    return '<div class="pg-status' + (extraClass ? ' ' + extraClass : '') + '" role="group" aria-label="示例状态（只读展示，不修改数据）">' +
      '<button class="pg-status-btn' + (onActive ? ' is-on' : '') + '" type="button" data-pg-status="active" aria-pressed="' + onActive + '">在读</button>' +
      '<button class="pg-status-btn' + (onGrad ? ' is-on' : '') + '" type="button" data-pg-status="graduated" aria-pressed="' + onGrad + '">已结业</button>' +
      '</div>';
  }

  /** 绿轨尽头的「添加进度」按钮：只在读状态出现，与气泡列对齐 */
  function pgAddRow() {
    return '<div class="pg-step pg-add-row">' +
      '<div class="pg-half left"></div><div class="pg-half right"><div class="pg-unit">' +
      '<span class="pg-dot-spacer" aria-hidden="true"></span>' +
      '<button class="pg-add-btn" type="button" data-pg-add>' +
      '<span class="pg-add-plus" aria-hidden="true">+</span>添加进度</button>' +
      '</div></div></div>';
  }

  function renderProgress() {
    var board = document.getElementById('pgBoard');
    if (!board) return;
    // V0.387：官方教案首次渲染前先读 JSON（12 节 5 阶段）；失败则用内置 8 节兜底，不阻断页面
    if (!pgOfficialReady && !pgOfficialLoading && !pgOfficialFailed) {
      board.innerHTML = '<p class="pg-loading">官方教案加载中…</p>';
      pgOfficialLoading = true;
      fetch('assets/plans/official_breast.json?v=0.401')
        .then(function (r) { return r.json(); })
        .then(pgApplyOfficial)
        .catch(function () { pgOfficialFailed = true; })
        .then(function () { pgOfficialLoading = false; renderProgress(); });
      return;
    }
    // V0.390：A 列分类缺失 → 停止套用并报告，不猜
    if (pgOfficialMissing) {
      board.innerHTML = '<p class="pg-loading">官方教案分类缺失：第 ' + pgOfficialMissing +
        ' 节找不到 A 列分类，已停止套用阶段结构（未猜测分类）。</p>';
      return;
    }
    pgUseStages();
    var mapped = pgMapped();
    var showAdd = pgStatus === 'active';
    var lastSeq = pgRecords.length;
    var addDone = false;
    // V0.386：已到达/当前的红轨教学位（已通过 + 当前所在节），描边加深
    var pgReach = {};
    var pgLastItem = mapped.length ? mapped[mapped.length - 1].item : null;
    mapped.forEach(function (m) {
      if (m.rec.passed && m.item.kind === 'lesson') pgReach[m.item.no] = true;
    });
    if (pgLastItem && pgLastItem.kind === 'lesson') pgReach[pgLastItem.no] = true;
    var set = PG_SETS[pgPlanSet] || PG_SETS.official;
    var html = '<div class="pg-canvas">' +
      '<div class="pg-col-heads">' +
      '<div class="pg-half left"><div class="pg-col-head">' +
      '<button class="pg-col-title pick" id="pgPlanBtn" type="button" aria-haspopup="listbox" aria-expanded="false">' +
      '<span id="pgPlanName">' + set.name + '</span><i class="pg-caret"></i></button>' +
      '<div class="pg-menu" id="pgPlanMenu" role="listbox" hidden>' +
      ['official', 'a', 'b'].map(function (k) {
        var it = PG_SETS[k];
        return '<button type="button" role="option" data-pg-set="' + k + '" aria-selected="' + (k === pgPlanSet) + '"' +
          (k === pgPlanSet ? ' class="is-on"' : '') + '>' + it.name + '</button>';
      }).join('') +
      '</div></div></div>' +
      '<div class="pg-half right"><div class="pg-col-head"><span class="pg-col-title fixed">我的进度（每上一节记一次）</span></div></div>' +
      '</div>';
    PG_STAGES.forEach(function (st) {
      html += '<div class="pg-stage"><div class="pg-stage-title"><i></i><b>' + st.name + '</b><em>' + st.range + '</em></div></div>';
      for (var no = st.firstNo; no <= st.lastNo; no++) {
        var L = pgLessonOf(no);
        var rel = mapped.filter(function (m) { return m.item.kind === 'lesson' && m.item.no === no; });
        html += '<div class="pg-step">' +
          '<div class="pg-half left"><div class="pg-unit">' +
          '<div class="pg-bubble official" role="button" tabindex="0" data-pg-open="lesson" data-pg-id="' + no + '">' +
          '<div class="pg-b-main">' +
          '<span class="pg-b-top"><b>第 ' + no + ' 节</b><i>' + L.title + '</i></span>' +
          '<span class="pg-b-text">' + L.summary + '</span>' +
          '<span class="pg-b-more">查看教案 →</span></div>' +
          pgMediaBlock('official', pgPlanSet, no) +
          '</div>' +
          '<span class="pg-dot red' + (pgReach[no] ? ' is-reach' : '') + '">' + no + '</span>' +
          '</div></div>' +
          '<div class="pg-half right">' +
          (rel.length ? '<div class="pg-stack">' + rel.map(function (m) {
            return '<div class="pg-unit">' + pgGreenDot(m) +
              '<div class="pg-bubble mine" role="button" tabindex="0" data-pg-open="record" data-pg-id="' + m.rec.id + '">' +
              '<div class="pg-b-main">' +
              '<span class="pg-mine-date">' + m.rec.date + '</span>' +
              '<span class="pg-b-top"><b>第 ' + m.rec.seq + ' 节</b><i>' + (m.rec.kind === 'exam' ? '阶段考核记录' : '本次课记录') + '</i></span>' +
              '<span class="pg-b-text">' + m.rec.content + '</span>' +
              pgChip(m.rec.passed) +
              '<span class="pg-b-more">对应官方第 ' + no + ' 节 · 查看详情 →</span></div>' +
              pgMediaBlock('student', null, null, m.rec.id) +
              '</div></div>';
          }).join('') + '</div>' : '') +
          '</div></div>';
        if (showAdd && !addDone && rel.some(function (m) { return m.rec.seq === lastSeq; })) {
          html += pgAddRow();
          addDone = true;
        }
      }
      var isFinal = st === PG_STAGES[PG_STAGES.length - 1];
      // 官方教案红轨终点：最后一节之后放格子旗 + 总节数；同一行右侧复制一份状态切换（V0.389）
      if (isFinal) {
        html += '<div class="pg-step pg-end"><div class="pg-half left"><div class="pg-unit">' +
          '<span class="pg-end-label">共 ' + st.lastNo + ' 节</span>' +
          '<span class="pg-flag" title="官方教案结束"><i></i></span>' +
          '</div></div><div class="pg-half right"><div class="pg-unit pg-end-status">' +
          '<span class="pg-dot-spacer" aria-hidden="true"></span>' +
          pgStatusToggle('pg-status-bottom') +
          '</div></div></div>';
      }
      var passed = pgGatePassed(st);
      var exams = mapped.filter(function (m) { return m.item.kind === 'exam' && m.item.stage === st; });
      // V0.383：考核记录移到考核门线之上——门线画在考核之后，作为通过后进入下一阶段的分界
      exams.forEach(function (m) {
        html += '<div class="pg-step"><div class="pg-half left"></div><div class="pg-half right">' +
          '<div class="pg-unit">' + pgGreenDot(m) +
          '<div class="pg-bubble exam" role="button" tabindex="0" data-pg-open="record" data-pg-id="' + m.rec.id + '">' +
          '<div class="pg-b-main">' +
          '<span class="pg-mine-date">' + m.rec.date + '</span>' +
          '<span class="pg-b-top"><b>第 ' + m.rec.seq + ' 节</b><i>' + (m.rec.kind === 'exam' ? '阶段考核记录' : '本次课记录') + '</i></span>' +
          '<span class="pg-b-text">' + m.rec.content + '</span>' +
          pgChip(m.rec.passed) +
          '<span class="pg-b-more">' + (m.rec.kind === 'exam'
            ? '考核门 · 不占红圈 · 查看详情 →'
            : '对应官方第 ' + st.lastNo + ' 节 · 查看详情 →') + '</span></div>' +
          pgMediaBlock('student', null, null, m.rec.id) +
          '</div></div>' +
          '</div></div>';
        if (showAdd && !addDone && m.rec.seq === lastSeq) {
          html += pgAddRow();
          addDone = true;
        }
      });
      html += '<div class="pg-gate' + (passed ? ' is-passed' : '') + (isFinal ? ' is-final' : '') + '">' +
        '<div class="pg-gate-bar"><div class="pg-gate-label">' +
        '<span class="pg-gate-name">' + (st.gateName || (st.name.indexOf('考核') >= 0 ? st.name : st.name + ' · 阶段考核')) + '</span>' +
        '<span class="pg-gate-text" title="' + st.gate + '">' + st.gate + '</span>' +
        '<em class="pg-gate-state">' + (isFinal ? '课程结束' : (passed ? '已通过 · 可进入下一阶段' : '待考核 · 通过后进入下一阶段')) + '</em>' +
        '</div></div>';
      html += '</div>';
    });
    html += '</div>';
    board.innerHTML = html;
    pgSyncRailTop();
  }

  /** 轨道起止：从第一个圆点开始；红轨止于终点旗，绿轨止于最后一条记录（自然结束） */
  function pgSyncRailTop() {
    var cvs = document.querySelector('#pgBoard .pg-canvas');
    var d0 = cvs && cvs.querySelector('.pg-dot.red');
    if (!cvs || !d0) return;
    var cr = cvs.getBoundingClientRect();
    var dr = d0.getBoundingClientRect();
    cvs.style.setProperty('--pg-rail-top', Math.round(dr.top + dr.height / 2 - cr.top) + 'px');
    // V0.388：双轨横向位置按首对圆点实测（轨道宽 8px，故居中需减 4px）
    cvs.style.setProperty('--pg-red-rail-left', Math.round(dr.left + dr.width / 2 - cr.left - 4) + 'px');
    var dg = cvs.querySelector('.pg-dot.green');
    if (dg) {
      var dgr = dg.getBoundingClientRect();
      cvs.style.setProperty('--pg-green-rail-left', Math.round(dgr.left + dgr.width / 2 - cr.left - 4) + 'px');
    }
    var flag = cvs.querySelector('.pg-flag');
    if (flag) {
      var fr = flag.getBoundingClientRect();
      cvs.style.setProperty('--pg-red-rail-bottom', Math.round(cr.bottom - (fr.top + fr.height / 2)) + 'px');
    }
    var finalBar = cvs.querySelector('.pg-gate.is-final .pg-gate-bar');
    if (pgStatus === 'graduated' && finalBar) {
      // 已结业：绿轨一直延伸到「课程结束」实线
      var fb = finalBar.getBoundingClientRect();
      cvs.style.setProperty('--pg-green-rail-bottom', Math.round(cr.bottom - (fb.top + fb.height / 2)) + 'px');
      return;
    }
    var greens = cvs.querySelectorAll('.pg-dot.green');
    if (greens.length) {
      var gl = greens[greens.length - 1].getBoundingClientRect();
      cvs.style.setProperty('--pg-green-rail-bottom', Math.round(cr.bottom - (gl.top + gl.height / 2)) + 'px');
    }
  }

  /* ---------- V0.395：详情页删除视频（本机 IndexedDB，二次确认） ---------- */
  var pgDelKey = '';

  function pgEnsureDelUi() {
    if (document.getElementById('pgDelModal')) return;
    var m = document.createElement('div');
    m.id = 'pgDelModal';
    m.className = 'pg-modal';
    m.hidden = true;
    m.innerHTML =
      '<div class="pg-modal-mask" data-pg-del-close></div>' +
      '<div class="pg-modal-card" role="dialog" aria-modal="true" aria-labelledby="pgDelTitle">' +
      '<h2 class="pg-modal-title" id="pgDelTitle">删除这段视频？</h2>' +
      '<p class="pg-modal-sub" id="pgDelSub"></p>' +
      '<p class="pg-add-tip">只删除本机浏览器（IndexedDB）里的这段视频，不可恢复；视频区会回到「暂无视频」，气泡缩略图回到可上传状态，进度记录本身不变。</p>' +
      '<div class="pg-modal-actions">' +
      '<button class="btn btn-ghost" type="button" data-pg-del-close>取消</button>' +
      '<button class="btn btn-primary pg-del-confirm" type="button" id="pgDelConfirm">删除视频</button>' +
      '</div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) {
      var t = e.target;
      if (t.closest('[data-pg-del-close]')) { pgCloseDel(); return; }
      if (t.id === 'pgDelConfirm') pgDoDelete();
    });
  }

  function pgCloseDel() {
    var m = document.getElementById('pgDelModal');
    if (m) m.hidden = true;
    pgDelKey = '';
  }

  function pgAskDelete(key) {
    pgEnsureDelUi();
    pgDelKey = key;
    var m = (pgMedia || {})[key];
    var sub = key;
    if (m) {
      if (m.kind === 'official') {
        sub = '官方视频 · 第 ' + m.lessonNo + ' 节 · ' + (m.name || '');
      } else {
        var rec = (pgRecords || []).filter(function (r) { return r.id === m.recId; })[0];
        sub = '学员视频 · 第 ' + (rec ? rec.seq : '') + ' 节' + (m.tag ? ' · ' + m.tag : '') + ' · ' + (m.name || '');
      }
    }
    document.getElementById('pgDelSub').textContent = sub;
    document.getElementById('pgDelModal').hidden = false;
  }

  function pgDoDelete() {
    var key = pgDelKey;
    if (!key) return;
    pgMediaDbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('clips', 'readwrite');
        var rq = tx.objectStore('clips').delete(key);
        rq.onsuccess = function () { resolve(); };
        rq.onerror = function () { reject(rq.error); };
      });
    }).then(function () {
      if (pgMedia) delete pgMedia[key];
      pgDpStop();   // 释放 video / blob URL / 逐帧结果
      var host = document.querySelector('#pgDetailPage .pg-detail-media');
      if (host) {
        host.className = 'pg-detail-media is-empty';
        host.removeAttribute('data-pg-dp-play');
        host.innerHTML = '<span>暂无视频</span>';
      }
      var delBtn = document.querySelector('#pgDetailPage [data-pg-media-del]');
      if (delBtn) delBtn.remove();
      renderProgress();   // 气泡同步回到占位 + 上传按钮
      pgCloseDel();
    }).catch(function () { pgCloseDel(); });
  }

  /** V0.393：详情页整宽视频区（只读，仅展示与播放，无上传入口） */
  function pgDetailMedia(kind, planId, no, recId) {
    var key = pgMediaKey(kind, planId, no, recId);
    var m = (pgMedia || {})[key];
    if (!m) return '<div class="pg-detail-media is-empty"><span>暂无视频</span></div>';
    var tag = kind === 'official' ? '官方视频' : (m.tag || '');
    return '<div class="pg-detail-media" data-pg-dp-play="' + key + '">' +
      (m.thumb ? '<img src="' + m.thumb + '" alt="" />' : '') +
      '<span class="pg-thumb-play" aria-hidden="true">▶</span>' +
      (tag ? '<span class="pg-media-tag">' + tag + '</span>' : '') +
      '</div>';
  }

  /* ---------- V0.394：详情页原地播放 + 骨骼叠加（复用检测 / 姿态 / 绘制链路） ---------- */
  var pgDp = null;   // 当前详情页播放器状态

  /** 关闭播放器：释放 video、blob URL 与逐帧结果（模型为全局缓存，供其他页复用） */
  function pgDpStop() {
    if (!pgDp) return;
    var st = pgDp;
    pgDp = null;
    st.dead = true;
    if (st.raf) cancelAnimationFrame(st.raf);
    if (st.video) {
      try { st.video.pause(); } catch (e) {}
      st.video.removeAttribute('src');
      try { st.video.load(); } catch (e) {}
    }
    if (st.url) { URL.revokeObjectURL(st.url); st.url = ''; }
    if (st.host) { st.host.innerHTML = ''; st.host.classList.remove('is-player'); }
    st.frames = [];
  }

  function pgDpFmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    var m = Math.floor(t / 60);
    var s = Math.floor(t % 60);
    return m + ':' + (s < 10 ? '0' + s : s);
  }

  function pgDpOpen(key, host) {
    var m = (pgMedia || {})[key];
    if (!m || !host) return;
    pgDpStop();
    var st = { key: key, dead: false, busy: false, status: 'running', url: '', result: null };
    pgDp = st;
    st.host = host;
    host.classList.add('is-player');
    host.removeAttribute('data-pg-dp-play');
    host.innerHTML =
      '<div class="pg-dp-stage">' +
      '<video class="pg-dp-video" playsinline muted></video>' +
      '<canvas class="pg-dp-canvas"></canvas>' +
      '<div class="pg-dp-status" data-pg-dp-status>识别中 0%</div>' +
      (m.kind === 'official'
        ? '<span class="pg-media-tag is-right">官方视频</span>'
        : (m.tag ? '<span class="pg-media-tag is-right">' + m.tag + '</span>' : '')) +
      '</div>' +
      '<div class="pg-dp-bar">' +
      '<button class="pg-dp-btn" type="button" data-pg-dp-toggle>暂停</button>' +
      '<span class="pg-dp-time" data-pg-dp-time>0:00 / 0:00</span>' +
      '<input class="pg-dp-range" type="range" min="0" max="1000" step="1" value="0" data-pg-dp-seek />' +
      '</div>';
    var video = host.querySelector('video');
    var canvas = host.querySelector('canvas');
    var statusEl = host.querySelector('[data-pg-dp-status]');
    st.video = video; st.canvas = canvas; st.statusEl = statusEl;
    st.stage = host.querySelector('.pg-dp-stage');
    st.timeEl = host.querySelector('[data-pg-dp-time]');
    st.rangeEl = host.querySelector('[data-pg-dp-seek]');
    st.toggleEl = host.querySelector('[data-pg-dp-toggle]');

    function setStatus(text, cls) {
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.className = 'pg-dp-status' + (cls ? ' ' + cls : '');
    }

    function syncToggle() {
      if (!st.toggleEl) return;
      st.toggleEl.textContent = video.paused ? '播放' : '暂停';
    }

    /** 识别：直接调用待判视频页的同一个入口 analyzeVideo，逐帧结果与绘制口径完全一致 */
    function analyse() {
      if (st.dead) return;
      st.busy = true;
      st.status = 'running';
      st.result = null;
      setStatus('识别中 · 加载模型 0%');
      var work;
      try {
        work = ensureEngine(function (p) {
          if (st.dead) return;
          setStatus('识别中 · 加载模型 ' + Math.round(p * 100) + '%');
        });
      } catch (e) {
        work = Promise.reject(e);
      }
      work.then(function () {
        if (st.dead) return null;
        return analyzeVideo({ url: st.url, name: m.name || '', thumb: '' }, function (p) {
          if (st.dead) return;
          setStatus('识别中 ' + Math.round(p * 100) + '%');
        });
      }).then(function (res) {
        if (!res) return;
        if (st.dead) return;
        st.busy = false;
        st.status = 'done';
        st.result = res;
        setStatus('识别完成 · ' + res.count + ' 帧');
        var p = video.play();
        if (p && p.catch) p.catch(function () {});
        syncToggle();
      }).catch(function (err) {
        if (st.dead) return;
        st.busy = false;
        st.status = 'failed';
        st.lastErr = err && err.message ? err.message : String(err);
        setStatus('识别失败 · 点此重试', 'is-failed');
        if (statusEl) statusEl.title = st.lastErr;
        console.warn('[详情播放器] 识别失败', st.lastErr);
      });
    }

    function draw() {
      if (st.dead || !st.canvas || !st.stage) return;
      var cw = st.stage.clientWidth;
      var ch = st.stage.clientHeight;
      if (!cw || !ch) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      var cvs = st.canvas;
      if (cvs.width !== Math.round(cw * dpr) || cvs.height !== Math.round(ch * dpr)) {
        cvs.width = Math.round(cw * dpr);
        cvs.height = Math.round(ch * dpr);
      }
      var c = cvs.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, cw, ch);
      if (!st.result) return;
      var vw = video.videoWidth || cw;
      var vh = video.videoHeight || ch;
      var sc2 = Math.min(cw / vw, ch / vh);
      var dw = vw * sc2, dh = vh * sc2;
      var dx = (cw - dw) / 2, dy = (ch - dh) / 2;
      var list = boxesAt(st.result, video.currentTime);
      if (!list || !list.length) return;
      c.save();
      c.translate(dx, dy);
      var prevCtx = ctx;
      ctx = c;
      try {
        // 与待判播放器 drawOverlay 同一套绘制：白衬边蓝框 + 主目标一套骨骼
        var lw = Math.max(2, Math.min(dw, dh) * 0.0048);
        var primaryIdx = primaryPersonIndex(list);
        for (var i = 0; i < list.length; i++) {
          var b = list[i];
          var bx = b.x * dw;
          var by = b.y * dh;
          var bw = b.w * dw;
          var bh = b.h * dh;
          if (bw < 2 || bh < 2) continue;
          c.lineWidth = lw * 2.4;
          c.strokeStyle = 'rgba(255,255,255,.82)';
          c.strokeRect(bx, by, bw, bh);
          c.lineWidth = lw;
          c.strokeStyle = '#325DE6';
          c.strokeRect(bx, by, bw, bh);
          if (b.k && i === primaryIdx) {
            drawPersonBones(b.k, dw, dh, Math.max(2.5, Math.min(dw, dh) * 0.006), b);
          }
        }
      } finally {
        ctx = prevCtx;
      }
      c.restore();
    }

    function loop() {
      if (st.dead) return;
      draw();
      if (st.timeEl) st.timeEl.textContent = pgDpFmt(video.currentTime) + ' / ' + pgDpFmt(video.duration || 0);
      if (st.rangeEl && isFinite(video.duration) && video.duration > 0) {
        st.rangeEl.value = String(Math.round(video.currentTime / video.duration * 1000));
      }
      st.raf = requestAnimationFrame(loop);
    }

    function togglePlay() {
      if (video.paused) {
        var p = video.play();
        if (p && p.catch) p.catch(function () {});
      } else {
        video.pause();
      }
      syncToggle();
    }

    video.addEventListener('click', togglePlay);
    if (st.toggleEl) st.toggleEl.addEventListener('click', togglePlay);
    video.addEventListener('play', syncToggle);
    video.addEventListener('pause', syncToggle);
    if (st.rangeEl) {
      st.rangeEl.addEventListener('input', function () {
        if (!isFinite(video.duration) || !video.duration) return;
        video.currentTime = Number(st.rangeEl.value) / 1000 * video.duration;
      });
    }
    if (statusEl) {
      statusEl.addEventListener('click', function () {
        if (st.status === 'failed' && !st.busy) analyse();
      });
    }

    st.url = URL.createObjectURL(m.blob);
    video.src = st.url;
    video.loop = true;
    video.load();
    st.raf = requestAnimationFrame(loop);
    analyse();
  }

  function pgDetailHtml(kind, id) {
    pgUseStages();
    if (kind === 'lesson') {
      var L = pgLessonOf(Number(id));
      if (!L) return '';
      var st = pgStageOf(L.no);
      var rel = pgMapped().filter(function (m) {
        return m.item.kind === 'lesson' && m.item.no === L.no;
      });
      return '<div class="pg-detail-card">' +
        '<div class="pg-detail-top"><button class="pg-back" type="button" data-pg-back>← 返回进度比对</button>' +
        '<span class="pg-sample">示例数据，未接真实数据</span></div>' +
        '<h2 class="pg-detail-title">官方教案 · 第 ' + L.no + ' 节</h2>' +
        '<p class="pg-detail-sub">' + (st ? st.name : '') + ' · 建议课时 ' + L.duration + ' · 配置后固定不变</p>' +
        '<div class="pg-detail-sec"><h3>本节目标</h3><p class="pg-detail-text">' + L.goals + '</p></div>' +
        '<div class="pg-detail-sec"><h3>训练内容</h3><ul>' +
        L.drills.map(function (x) { return '<li class="pg-li">' + x + '</li>'; }).join('') + '</ul></div>' +
        '<div class="pg-detail-sec"><div class="pg-detail-sec-head"><h3>阶段考核门</h3>' +
        (pgMediaGet('official', pgPlanSet, L.no)
          ? '<button class="pg-del-btn" type="button" data-pg-media-del="' +
            pgMediaKey('official', pgPlanSet, L.no) + '">删除视频</button>'
          : '') +
        '</div><p class="pg-detail-text">' + (st ? st.gate : '') + '</p>' +
        pgDetailMedia('official', pgPlanSet, L.no) +
        '<p class="pg-note">本页只读：官方教案不随学员进度变化。</p></div>' +
        '<div class="pg-detail-sec"><h3>我的记录（对应本节）</h3>' +
        (rel.length ? rel.map(function (m) {
          return '<p class="pg-kv"><b>第 ' + m.rec.seq + ' 节</b><span>' + m.rec.date + '</span>' + pgChip(m.rec.passed) + '</p>';
        }).join('') : '<p class="pg-note">暂无对应记录。</p>') +
        '</div></div>';
    }
    var r = pgRecords.filter(function (x) { return x.id === id; })[0];
    if (!r) return '';
    var m = pgMapped().filter(function (x) { return x.rec.id === id; })[0];
    var isExam = r.kind === 'exam';
    var targetName = isExam
      ? (m.item.stage ? m.item.stage.name + ' · 阶段考核门' : '阶段考核门')
      : ('第 ' + m.item.no + ' 节 · ' + (pgLessonOf(m.item.no) || {}).title);
    var mapNote = isExam
      ? '映射按「此前已通过的记录数」计算：此前已通过 ' + m.passedBefore + ' 节，官方教案此时到达阶段考核。'
        + '考核记录占一个绿圈、挂在黄色考核门上，不对应红圈。'
      : '映射按「此前已通过的记录数」计算：此前已通过 ' + m.passedBefore + ' 节，因此对应官方第 ' + m.item.no + ' 节。'
        + '未达到要求时，后续记录会继续对应同一节，红圈不推进。';
    return '<div class="pg-detail-card">' +
      '<div class="pg-detail-top"><button class="pg-back" type="button" data-pg-back>← 返回进度比对</button>' +
      '<span class="pg-sample">示例数据，未接真实数据</span></div>' +
      '<h2 class="pg-detail-title">我的进度 · 第 ' + r.seq + ' 节' + (isExam ? '（阶段考核）' : '') + '</h2>' +
      '<p class="pg-detail-sub">上课日期 ' + r.date + ' · ' + (r.passed ? '已通过' : '未通过') + ' · 只读</p>' +
      '<div class="pg-detail-sec"><h3>本次课实际内容</h3><p class="pg-detail-text">' + r.content + '</p></div>' +
      '<div class="pg-detail-sec"><div class="pg-detail-sec-head"><h3>' + (isExam ? '对应考核门' : '对应官方课') + '</h3>' +
      (pgMediaGet('student', null, null, r.id)
        ? '<button class="pg-del-btn" type="button" data-pg-media-del="' +
          pgMediaKey('student', null, null, r.id) + '">删除视频</button>'
        : '') +
      '</div><p class="pg-detail-text">' + targetName + '</p>' +
      pgDetailMedia('student', null, null, r.id) +
      '<p class="pg-note">' + mapNote + '</p></div>' +
      '<div class="pg-detail-sec"><h3>通过状态</h3><p>' + pgChip(r.passed) + '</p>' +
      '<p class="pg-note">' + (r.passed
        ? '本节记录已通过，后续新增记录才会推进到下一个官方课 / 考核门。'
        : '本节记录未通过，后续记录会继续对应同一个官方课 / 考核门。') + '</p></div></div>';
  }

  function pgToday() {
    var d = new Date();
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);
  }

  /** 下一条记录会对应的官方课 / 考核门（按此前已通过节数定位） */
  function pgNextTarget() {
    pgUseStages();
    var plan = pgPlan();
    var passed = 0;
    pgRecords.forEach(function (r) { if (r.passed) passed++; });
    var item = plan[Math.min(passed, plan.length - 1)];
    return item.kind === 'lesson'
      ? '官方第 ' + item.no + ' 节'
      : item.stage.name + ' · 阶段考核门';
  }

  function pgOpenAdd() {
    if (pgStatus !== 'active') return;
    var modal = document.getElementById('pgAddModal');
    if (!modal) return;
    document.getElementById('pgAddDate').value = pgToday();
    document.getElementById('pgAddText').value = '';
    var tip = document.getElementById('pgAddTip');
    tip.classList.remove('is-error');
    tip.textContent = '将记为第 ' + (pgRecords.length + 1) + ' 节，对应' + pgNextTarget() + '；保存后默认未通过。';
    modal.hidden = false;
    setTimeout(function () {
      var t = document.getElementById('pgAddText');
      if (t) t.focus();
    }, 30);
  }
  function pgCloseAdd() {
    var modal = document.getElementById('pgAddModal');
    if (modal) modal.hidden = true;
  }
  function pgSaveAdd() {
    if (pgStatus !== 'active') return;
    var textEl = document.getElementById('pgAddText');
    var tip = document.getElementById('pgAddTip');
    var content = (textEl.value || '').trim();
    if (!content) {
      tip.textContent = '请填写本次课内容后再保存。';
      tip.classList.add('is-error');
      textEl.focus();
      return;
    }
    var seq = pgRecords.length + 1;
    var date = document.getElementById('pgAddDate').value || pgToday();
    pgRecords.push({
      id: 'u' + Date.now() + '_' + seq,
      seq: seq,
      kind: 'lesson',
      date: date,
      passed: false,
      content: content
    });
    pgCloseAdd();
    renderProgress();
  }

  function pgShowDetail(kind, id) {
    var page = document.getElementById('pgDetailPage');
    var main = document.getElementById('pgMain');
    if (!page || !main) return;
    var html = pgDetailHtml(kind, id);
    if (!html) return;
    pgDpStop();   // V0.394：切换详情前先停掉上一个播放器
    page.innerHTML = html;
    pgScrollY = window.scrollY || 0;
    main.hidden = true;
    page.hidden = false;
    pgDetailOpen = true;
    window.scrollTo(0, 0);
  }
  function pgBackToBoard() {
    var page = document.getElementById('pgDetailPage');
    var main = document.getElementById('pgMain');
    if (!page || !main) return;
    pgDpStop();   // V0.394：离开详情页释放 video / blob URL / 逐帧结果
    page.hidden = true;
    main.hidden = false;
    pgDetailOpen = false;
    window.scrollTo(0, pgScrollY || 0);
  }

  /** 同步「在读 / 已结业」按钮的选中态（只读展示切换） */
  function pgSyncStatusBtns() {
    var btns = document.querySelectorAll('[data-pg-status]');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-pg-status') === pgStatus;
      btns[i].classList.toggle('is-on', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function initProgress() {
    if (pgInited) return;
    pgInited = true;
    var view = document.getElementById('progressView');
    if (!view) return;
    var saveBtn = document.getElementById('pgAddSave');
    if (saveBtn) saveBtn.addEventListener('click', pgSaveAdd);
    view.addEventListener('click', function (e) {
      var t = e.target;
      var dpBtn = t.closest ? t.closest('[data-pg-dp-play]') : null;
      if (dpBtn) {
        e.stopPropagation();
        pgDpOpen(dpBtn.getAttribute('data-pg-dp-play'), dpBtn);
        return;
      }
      var delBtn = t.closest ? t.closest('[data-pg-media-del]') : null;
      if (delBtn) {
        e.stopPropagation();
        pgAskDelete(delBtn.getAttribute('data-pg-media-del'));
        return;
      }
      var upBtn = t.closest ? t.closest('[data-pg-up]') : null;
      if (upBtn) { e.stopPropagation(); pgOpenMedia(upBtn); return; }
      var addBtn = t.closest ? t.closest('[data-pg-add]') : null;
      if (addBtn) { pgOpenAdd(); return; }
      var closer = t.closest ? t.closest('[data-pg-close]') : null;
      if (closer) { pgCloseAdd(); return; }
      var stBtn = t.closest ? t.closest('[data-pg-status]') : null;
      if (stBtn) {
        var sk = stBtn.getAttribute('data-pg-status');
        if (sk && sk !== pgStatus) {
          pgStatus = sk;
          pgRecords = sk === 'graduated' ? pgRecordsGraduated : pgRecordsActive;
          renderProgress();
          pgSyncStatusBtns();
        }
        return;
      }
      var pick = t.closest ? t.closest('#pgPlanBtn') : null;
      if (pick) {
        var menu = document.getElementById('pgPlanMenu');
        var willOpen = menu.hidden;
        menu.hidden = !willOpen;
        pick.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        e.stopPropagation();
        return;
      }
      var opt = t.closest ? t.closest('[data-pg-set]') : null;
      if (opt) {
        var key = opt.getAttribute('data-pg-set');
        if (key && PG_SETS[key] && key !== pgPlanSet) {
          pgPlanSet = key;
          renderProgress();
        } else {
          var m = document.getElementById('pgPlanMenu');
          if (m) m.hidden = true;
        }
        return;
      }
      var back = t.closest ? t.closest('[data-pg-back]') : null;
      if (back) { pgBackToBoard(); return; }
      var open = t.closest ? t.closest('[data-pg-open]') : null;
      if (open) {
        pgShowDetail(open.getAttribute('data-pg-open'), open.getAttribute('data-pg-id'));
      }
    });
    // 点下拉以外区域收起菜单
    document.addEventListener('click', function (e) {
      var menu = document.getElementById('pgPlanMenu');
      if (!menu || menu.hidden) return;
      if (e.target.closest && e.target.closest('.pg-col-head')) return;
      menu.hidden = true;
      var btn = document.getElementById('pgPlanBtn');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var delModal = document.getElementById('pgDelModal');
      if (delModal && !delModal.hidden) { pgCloseDel(); return; }
      var playModal = document.getElementById('pgPlayModal');
      if (playModal && !playModal.hidden) { pgClosePlay(); return; }
      var mediaModal = document.getElementById('pgMediaModal');
      if (mediaModal && !mediaModal.hidden) { pgCloseMedia(); return; }
      var modal = document.getElementById('pgAddModal');
      if (modal && !modal.hidden) { pgCloseAdd(); return; }
      var menu = document.getElementById('pgPlanMenu');
      if (menu && !menu.hidden) {
        menu.hidden = true;
        var btn = document.getElementById('pgPlanBtn');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        return;
      }
      if (pgDetailOpen) pgBackToBoard();
    });
    window.addEventListener('resize', function () {
      if (!document.getElementById('progressView').hidden) pgSyncRailTop();
    });
    // V0.391：气泡内视频从独立 IndexedDB 读取，读完补渲染一次
    pgEnsureMediaUi();
    pgMediaLoad(function () {
      var pv = document.getElementById('progressView');
      if (pv && !pv.hidden) renderProgress();
    });
  }

  function render() {
    toolbar.hidden = false;
    var isStd = curTab === 'std';
    var isSpec = curTab === 'spec';
    if (viewCrumb) viewCrumb.hidden = true;
    renderNav();
    syncCameraView();
    // V0.359：进度比对是独立占位页，只切显隐，不读也不改游泳 / 球类的数据与判定状态
    if (curTab === 'progress') {
      specView.hidden = true;
      stdView.hidden = true;
      emptyState.hidden = true;
      workspace.hidden = true;
      if (ballView) ballView.hidden = true;
      if (progressView) progressView.hidden = false;
      // V0.377：重做后的进度比对（红绿双轴 + 详情抽屉 + 角色切换），只读内存示例数据
      initProgress();
      renderProgress();
      return;
    }
    if (progressView) progressView.hidden = true;
    // 球类项目：独立视图，不加载/不影响游泳的列表、判定面板；播放时复用同一个播放器区
    if (curTab === 'ball') {
      specView.hidden = true;
      stdView.hidden = true;
      emptyState.hidden = true;
      var bItem = activeId ? findBallItem(activeId) : null;
      var bPlaying = !!(bItem && bItem.status === 'ready' && bItem.result);
      if (bPlaying) {
        if (ballView) ballView.hidden = true;
        workspace.hidden = false;
        listWrap.hidden = true;
        player.hidden = false;
      } else {
        if (ballView) {
          ballView.hidden = false;
          renderBallView();
        }
        workspace.hidden = true;
      }
      return;
    }
    if (ballView) ballView.hidden = true;
    if (isSpec) {
      specView.hidden = false;
      stdView.hidden = true;
      emptyState.hidden = true;
      workspace.hidden = true;
      return;
    }
    if (curTab === 'camera') {
      // 摄像头 tab 只显示 iframe，待判 / 标准库的内容保持隐藏但状态不丢
      specView.hidden = true;
      stdView.hidden = true;
      emptyState.hidden = true;
      workspace.hidden = true;
      return;
    }
    specView.hidden = true;
    // 上传入口统一在各自视角页签下，顶部不再有全局上传按钮
    stdView.hidden = !isStd;

    var sm = entryMeta(curEntry);
    var isDrown = sm.key === 'drown';
    // V0.371：溺水分类页（正确/错误视频 × 水上/水下视角）只按记录上的分类标记筛选，
    // 不再叠视角页签；点「防溺水」主体回到的原溺水页逻辑保持原样。
    var dFp = (isDrown && !isStd) ? drownFocusParts() : { cat: '', medium: '' };
    // V0.399：只列当前入口自己的待判视频集合（培训 → 待判视频 / 裁判辅助 → 犯规动作）
    var entryItems = curJudgeArr().filter(function (it) { return entryOf(it) === curEntry; });
    var scopeItems = dFp.cat ? entryItems.filter(inDrownFocus) : entryItems;
    ensureJudgeView();
    var filtered = dFp.cat ? scopeItems : scopeItems.filter(function (it) { return inJudgeView(it); });
    var has = filtered.length > 0;
    var hasEntry = scopeItems.length > 0;
    emptyState.hidden = isStd || has;
    workspace.hidden = isStd || !has;

    var viewLabel = curJudgeView === 'unknown' ? '无法判断视角' : viewName(curJudgeView);
    var focusLabel = dFp.cat ? drownFocusLabel() : '';
    if (focusLabel && viewCrumb) {
      viewCrumb.innerHTML = '<span>防溺水</span><span class="vc-sep">/</span>' +
        '<span>' + escapeHtml(drownCatName(dFp.cat)) + '</span>' +
        (dFp.medium
          ? '<span class="vc-sep">/</span><b>' + escapeHtml(drownMediaName(dFp.medium)) + '</b>'
          : '');
      viewCrumb.hidden = false;
    }
    emptyTitle.textContent = !hasEntry
      ? (isDrown
        ? (focusLabel ? '请上传「' + focusLabel + '」溺水视频' : '请上传溺水事件视频')
        : '请上传' + sm.name + '待判视频')
      : (isDrown
        ? (focusLabel ? '「' + focusLabel + '」暂无溺水视频' : '该视角暂无溺水视频')
        : '「' + viewLabel + '」视角暂无' + sm.name + '待判视频');
    emptySub.textContent = !hasEntry
      ? (isDrown
        ? (focusLabel
          ? '上传后按「' + focusLabel + '」标记入库，只在本分类显示；旧溺水记录仍留在「防溺水」主页，不受影响。'
          : '上传后可查看视频并按状态区间入库；溺水判定规则尚未接入，本轮只展示观察值，不输出判错结论。')
        : (sm.judge
          ? '上传后选择一条已标注的' + sm.name + '标准进行比对，输出错误段与红框。'
          : sm.name + '暂未接入判定规则；可先上传视频按泳姿归档，规则接入后再判定。'))
      : (focusLabel
        ? '该分类列表只按上传时登记的类别归档；播放、水面判断、溺水时长与告警沿用溺水页。'
        : '该视频会被系统自动归入识别出的视角页签；切页签不改变判定视角。');
    emptyCover.textContent = isDrown
      ? '能力边界：溺水判定规则未接入，待《溺水动作标注规范》与规则库登记后启用。已具备的前置能力：整框水下判定、水面识别、水下时长、超时提醒；这些只是可解释观察值，不是判错结论。'
      : (sm.key === 'fly' ? FLY_COVERAGE
        : (sm.key === 'breast' ? COVERAGE_TEXT
          : (sm.key === 'free'
            ? '能力边界：自由泳 15 类（draft / shadow），六段入口→抓水→抱水→推水→出水→移臂已接入；阈值取“标准标定 > 阶段配置表 > 规范初值”，6 类部分覆盖以派生量近似，结论仅供人工复核。'
            : (sm.key === 'back'
              ? '能力边界：仰泳 15 类（draft / shadow），六段已接入；BK-PUSH-002（掌心内翻）待扩展，5 类部分覆盖以派生量近似，结论仅供人工复核。'
              : '能力边界：' + sm.name + '尚无判定规则，上传后不会输出判错结论。'))));
    // 上传按钮与标准动作库同位置同结构：空状态在说明下方，有列表时在列表头右侧
    var viewPhrase = curJudgeView === 'unknown' ? '' : '「' + viewLabel + '」';
    uploadBtnEmpty.textContent = '上传' + (focusLabel
      ? '「' + focusLabel + '」溺水视频'
      : (viewPhrase + (isDrown ? '溺水待判视频' : '待判视频')));
    if (uploadBtnJudge2) {
      uploadBtnJudge2.textContent = focusLabel
        ? '上传「' + focusLabel + '」视频'
        : (viewPhrase ? '上传到' + viewPhrase : '上传待判视频');
      uploadBtnJudge2.title = focusLabel
        ? '按当前分类入库（正确/错误 · 水上/水下）'
        : '上传后按系统自动识别视角归档';
    }
    if (judgeCount) {
      judgeCount.textContent = has
        ? '共 ' + filtered.length + ' 条 · ' + (focusLabel || (sm.name + ' · ' + viewLabel))
        : '';
    }
    if (judgeBoundary) {
      judgeBoundary.textContent = has
        ? (focusLabel
          ? '按上传时登记的类别归档；水平面判断、溺水时长与告警沿用溺水页'
          : '按自动识别视角归档；判定始终用视频自身识别结果')
        : '';
    }
    if (judgeListTitle) judgeListTitle.textContent = focusLabel || '待判视频';

    if (isStd) {
      if (activeStdId) renderStdEditor();
      else renderStdList();
      return;
    }
    stdEditor.hidden = true;

    if (!has) {
      closePlayer();
      videoList.innerHTML = '';
      return;
    }

    // 列表（保持 DOM，减少抖动：简单重建）
    var html = '';
    filtered.forEach(function (item) {
      // 单张卡片构建失败只影响它自己：列表其余部分照常渲染
      try {
        var clickable = item.status === 'ready';
        var cls = 'card' + (clickable ? ' is-clickable' : '') + (item.id === activeId ? ' active' : '');
        var thumbHtml;
        if (item.status === 'processing' || item.status === 'queued') {
          thumbHtml = '<div class="thumb">' +
            '<div class="thumb-spinner"></div>' +
            '<div class="thumb-progress"><i style="width:' + Math.round((item.progress || 0) * 100) + '%"></i></div>' +
            '</div>';
        } else if (item.status === 'failed') {
          thumbHtml = '<div class="thumb"><div class="thumb-fail">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">' +
            '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 16l4.5-4.5 3.5 3.5 3-3L21 17"/>' +
            '<circle cx="8" cy="9" r="1.4"/></svg></div></div>';
        } else {
          thumbHtml = '<div class="thumb">' + (item.thumb ? '<img src="' + item.thumb + '" alt="">' : '') + '</div>';
        }

        var statusText;
        if (item.status === 'processing' || item.status === 'queued') {
          statusText = '识别中 ' + Math.round((item.progress || 0) * 100) + '%';
        } else if (item.status === 'failed') {
          statusText = '视觉识别失败';
        } else {
          statusText = '可播放';
        }
        var vb = judgeViewOfItem(item);
        var viewText = vb.pending ? '视角待识别'
          : (vb.key ? viewName(vb.key) : '无法判断视角') +
            (vb.conf != null ? ' ' + Math.round(vb.conf * 100) + '%' : '');

        html += '<li class="' + cls + '" data-id="' + item.id + '">' +
          thumbHtml +
          '<button class="card-del" data-del="' + item.id + '" title="删除" aria-label="删除">✕</button>' +
          '<div class="card-body">' +
          '<div class="card-name" title="' + escapeHtml(item.name) + '">' + escapeHtml(item.name) + '</div>' +
          '<div class="card-meta"><span class="status' + (item.status === 'failed' ? ' fail' : '') + '">' +
          statusText + '</span><span class="dot"></span><span>' + fmtDuration(item.duration || 0) + '</span>' +
          (item.size ? '<span class="dot"></span><span>' + fmtSize(item.size) + '</span>' : '') +
          '<span class="dot"></span><span>' + escapeHtml(viewText) + '</span>' +
          (item.drownCat
            ? '<span class="dot"></span><span>' + escapeHtml(drownCatLabel(item.drownCat, item.drownMedium)) + '</span>'
            : '') +
          (item.legacyStroke ? '<span class="dot"></span><span>旧记录按蛙泳归档</span>' : '') +
          '</div>' +
          (item.status === 'failed' && item.failReason
            ? '<div class="card-reason" title="' + escapeHtml(item.failReason) + '">原因：' +
              escapeHtml(item.failReason.slice(0, 60)) + '</div>'
            : '') +
          (item.saveFailed
            ? '<div class="card-reason" title="' + escapeHtml(item.saveError || '') +
              '">本地保存失败：刷新后该条目会消失，请清理浏览器存储后重新上传</div>'
            : '') +
          '</div></li>';
      } catch (e) {
        console.warn('[卡片渲染失败·已降级]', item && item.id, e && e.message);
        html += '<li class="card" data-id="' + (item && item.id) + '"><div class="thumb"></div>' +
          '<button class="card-del" data-del="' + (item && item.id) + '" title="删除" aria-label="删除">✕</button>' +
          '<div class="card-body"><div class="card-name">' + escapeHtml((item && item.name) || '') + '</div>' +
          '<div class="card-meta"><span class="status">可播放</span></div></div></li>';
      }
    });
    videoList.innerHTML = html;
  }

  function renderStatus(item) {
    var card = document.querySelector('[data-id="' + item.id + '"]');
    if (!card) return;
    var st = card.querySelector('.status');
    if (st && item.status === 'processing') {
      st.textContent = '识别中 ' + Math.round((item.progress || 0) * 100) + '%';
    }
    var bar = card.querySelector('.thumb-progress > i');
    if (bar) bar.style.width = Math.round((item.progress || 0) * 100) + '%';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---------------------------------------------------------------- 标准动作库
  function stdStatusText(std) {
    if (std.status === 'processing' || std.status === 'queued') {
      return '识别中 ' + Math.round((std.progress || 0) * 100) + '%';
    }
    if (std.status === 'failed') return '视觉识别失败';
    if (isDrownRec(std)) return std.annotated ? '已标注 · 状态区间' : '待标注状态区间';
    var gN = phaseGroupsOf(std).length;
    if (!std.annotated) return '待标注';
    return gN > 1 ? '已标注 · ' + gN + ' 组循环' : '已标注 · 四段';
  }

  function renderStdList() {
    stdEditor.hidden = true;
    var sm = entryMeta(curEntry);
    var isDrown = sm.key === 'drown';
    renderNav();
    // V0.398：只列当前入口自己的集合（培训 → 标准动作库 / 裁判辅助 → 正确动作）
    var list = curStdArr().filter(function (s) {
      if (entryOf(s) !== curEntry) return false;
      return viewKeyOf(s) === stdViewSel;
    });
    stdEmpty.hidden = list.length > 0;
    stdListWrap.hidden = list.length === 0;
    stdCount.textContent = list.length ? '共 ' + list.length + ' 条 · ' + sm.name +
      ' · ' + viewName(stdViewSel) : '';
    stdBoundary.textContent = isDrown
      ? '溺水判定规则未接入，仅支持上传 / 状态区间标注 / 查看'
      : (sm.judge
        ? (sm.draft ? sm.name + '判定为草稿 / 影子规则（阶段枚举已登记，规则未完成批量验收）' : '已接入 8 类蛙泳判定')
        : '判定规则未接入，仅支持上传 / 标注 / 查看');
    if (isDrown) {
      stdEmptyTitle.textContent = '还没有「' + viewName(stdViewSel) + '」视角的溺水标准动作';
      stdEmptySub.textContent = '溺水同样按 8 视角分层入库：在该视角页签下上传一段溺水视频，标注状态区间与事件区间（起止时间、状态名、可见性、置信度）后入库。判定规则尚未接入，标注仅用于入库与查看。';
    } else {
      stdEmptyTitle.textContent = '还没有「' + viewName(stdViewSel) + '」视角的' + sm.name + '标准动作';
      stdEmptySub.textContent = '每个视角各自入库：在该视角页签下上传一段标准' + sm.name +
        '视频，标注' + phasesOf(sm.key).length + ' 个阶段后入库；判定时只比对同视角标准。系统不预置、不使用示例数据。';
    }
    uploadBtnStd.textContent = '上传「' + viewName(stdViewSel) + '」' + (isDrown ? '溺水标准' : '标准') + '视频';
    var upStd2 = $('uploadBtnStd2');
    if (upStd2) {
      upStd2.hidden = false;
      upStd2.textContent = '上传到「' + viewName(stdViewSel) + '」';
    }
    if (!list.length) { stdList.innerHTML = ''; return; }

    var html = '';
    list.forEach(function (std) {
      try {
        var processing = std.status === 'processing' || std.status === 'queued';
        var failed = std.status === 'failed';
        var thumbHtml;
        if (processing) {
          thumbHtml = '<div class="thumb"><div class="thumb-spinner"></div>' +
            '<div class="thumb-progress"><i style="width:' + Math.round((std.progress || 0) * 100) + '%"></i></div></div>';
        } else if (failed) {
          thumbHtml = '<div class="thumb"><div class="thumb-fail">✕</div></div>';
        } else {
          thumbHtml = '<div class="thumb">' + (std.thumb ? '<img src="' + std.thumb + '" alt="">' : '') + '</div>';
        }
        html += '<li class="card' + (std.status === 'ready' ? ' is-clickable' : '') + '" data-id="' + std.id + '">' +
          thumbHtml +
          '<button class="card-del" data-delstd="' + std.id + '" title="删除" aria-label="删除">✕</button>' +
          '<div class="card-body">' +
          '<div class="card-name" title="' + escapeHtml(std.name) + '">' + escapeHtml(std.name) + '</div>' +
          '<div class="card-meta"><span class="status' + (failed ? ' fail' : '') + '">' + stdStatusText(std) + '</span>' +
          '<span class="dot"></span><span>' + fmtDuration(std.duration || 0) + '</span>' +
          '<span class="dot"></span><span>' + viewName(viewKeyOf(std)) + '</span>' +
          '<span class="dot"></span><span>' + sm.name + '</span>' +
          (!sm.judge ? '<span class="std-unsup">判定规则未接入</span>' : '') +
          (std.legacyStroke ? '<span class="dot"></span><span>旧记录按蛙泳归档</span>' : '') +
          '</div>' +
          (failed && std.failReason ? '<div class="card-reason">原因：' + escapeHtml(std.failReason.slice(0, 60)) + '</div>' : '') +
          (std.saveFailed ? '<div class="card-reason">本地保存失败：刷新后该条目会消失，请清理浏览器存储后重新上传</div>' : '') +
          '</div></li>';
      } catch (e) {
        console.warn('[标准卡片渲染失败·已降级]', std && std.id, e && e.message);
      }
    });
    stdList.innerHTML = html;
  }

  function findStd(id) {
    for (var i = 0; i < standards.length; i++) if (standards[i].id === id) return standards[i];
    for (var j = 0; j < refStandards.length; j++) if (refStandards[j].id === id) return refStandards[j];
    return null;
  }

  function copyPhaseTimes(src, stroke) {
    var out = {};
    phasesOf(stroke).forEach(function (p) {
      var v = src && src[p.key];
      out[p.key] = { s: v && isFinite(v.s) ? Number(v.s) : null, e: v && isFinite(v.e) ? Number(v.e) : null };
    });
    return out;
  }

  /** 阶段组：V0.281 起支持同一视频多组循环；历史记录无 phaseGroups 时视为 [phasesAnnot] */
  function phaseGroupsOf(rec) {
    if (!rec) return [];
    if (Array.isArray(rec.phaseGroups)) {
      return rec.phaseGroups.filter(function (g) { return g && typeof g === 'object'; });
    }
    return rec.phasesAnnot ? [rec.phasesAnnot] : [];
  }

  /** 一组四段是否都填完且顺序合法（只用于判断能否标定） */
  function phasesComplete(p, stroke) {
    if (!p) return false;
    var ps = phasesOf(stroke);
    for (var i = 0; i < ps.length; i++) {
      var v = p[ps[i].key];
      if (!v || v.s == null || v.e == null || !isFinite(v.s) || !isFinite(v.e) || v.e <= v.s) return false;
    }
    return true;
  }

  /** 用 V0.3 自动分段预填四段（仅蛙泳）；蝶泳没有自动分段，留空手填 */
  function prefillStdPhases(result, stroke) {
    var out = copyPhaseTimes(null, stroke);
    if (stroke === 'fly' || stroke === 'free' || stroke === 'back') return out;
    var segs = result && result.phases && result.phases.segments ? result.phases.segments : [];
    var run = null;
    for (var i = 0; i + 3 < segs.length; i++) {
      if (segs[i].phase === 1 && segs[i + 1].phase === 2 && segs[i + 2].phase === 3 && segs[i + 3].phase === 4) {
        run = [segs[i], segs[i + 1], segs[i + 2], segs[i + 3]];
        break;
      }
    }
    if (run) {
      for (var k = 0; k < 4; k++) out[STD_PHASES[k].key] = { s: run[k].startT, e: run[k].endT };
      return out;
    }
    for (var p = 0; p < STD_PHASES.length; p++) {
      for (var j = 0; j < segs.length; j++) {
        if (segs[j].phase === STD_PHASES[p].v3) {
          out[STD_PHASES[p].key] = { s: segs[j].startT, e: segs[j].endT };
          break;
        }
      }
    }
    return out;
  }

  // 溺水状态区间：与泳姿四段完全分开，字段留出扩展位
  function drownStateMeta(key) {
    for (var i = 0; i < DROWN_STATES.length; i++) if (DROWN_STATES[i].key === key) return DROWN_STATES[i];
    return DROWN_STATES[0];
  }
  function copyDrownEvents(src) {
    if (!Array.isArray(src)) return [];
    return src.map(function (v) {
      return {
        s: v && isFinite(v.s) ? Number(v.s) : null,
        e: v && isFinite(v.e) ? Number(v.e) : null,
        state: v && v.state ? v.state : 'swim',
        visibility: v && v.visibility ? v.visibility : DROWN_VISIBILITY[0],
        confidence: v && v.confidence ? v.confidence : DROWN_CONFIDENCE[0]
      };
    });
  }

  function openStdEditor(id) {
    var std = findStd(id);
    if (!std || std.status !== 'ready') return;
    closePlayer();
    activeStdId = id;
    var stKey = strokeOf(std);
    if (isDrownRec(std)) {
      stdEdit = {
        drown: true,
        events: copyDrownEvents(std.drownAnnot),
        viewMode: std.viewMode === 'bottom' ? 'bottom' : 'side'
      };
    } else {
      var srcGroups = phaseGroupsOf(std);
      var groups = [];
      srcGroups.forEach(function (g) { groups.push(copyPhaseTimes(g, stKey)); });
      if (!groups.length) groups.push(prefillStdPhases(std.result, stKey));
      stdEdit = {
        groups: groups,
        curGroup: 0,
        phases: groups[0],
        viewKey: viewKeyOf(std),
        viewMode: viewModeOfKey(viewKeyOf(std))
      };
    }
    stdListWrap.hidden = true;
    stdEmpty.hidden = true;
    stdEditor.hidden = false;
    stdLastTime = -1;
    if (stdVideo.dataset.id !== id) {
      stdVideo.dataset.id = id;
      stdVideo.src = std.url;
      stdVideo.load();
    }
    stdVideo.currentTime = 0;
    renderStdEditor();
    showTracePanel(stdTracePanel, std);
    // V0.355 口部提示：每次进入标准动作播放器默认关闭
    if (stdSwMouth) {
      std.mouthOn = false;
      stdSwMouth.checked = false;
      renderStdMouthPanel(std);
    }
    stdVideo.play().catch(function () { /* noop */ });
  }

  function closeStdEditor() {
    activeStdId = null;
    stdEdit = null;
    stdEditor.hidden = true;
    try { stdVideo.pause(); } catch (e) { /* noop */ }
    try { stdVideo.removeAttribute('src'); stdVideo.load(); } catch (e) { /* noop */ }
    stdVideo.dataset.id = '';
    stdPhaseRows.dataset.stdId = '';
    stdLastTime = -1;
    if (stdMouthPanel) {
      stdMouthPanel.hidden = true;
      stdMouthTrack.innerHTML = '';
      stdMouthNote.textContent = '';
    }
    if (stdTracePanel) {
      stdTracePanel.hidden = true;
      stdTracePanel.innerHTML = '';
      stdTracePanel.dataset.traceId = '';
    }
  }

  function renderStdEditor() {
    var std = findStd(activeStdId);
    if (!std) { closeStdEditor(); renderStdList(); return; }
    if (isDrownRec(std)) { renderStdDrownEditor(std); return; }
    stdDrownRows.hidden = true;
    stdDrownAddBtn.hidden = true;
    stdPhaseRows.hidden = false;
    stdGroupBar.hidden = false;
    stdPhaseTitle.textContent = '阶段标注（共 ' + phasesOf(strokeOf(std)).length + ' 段）';
    stdAutoFillBtn.hidden = false;
    var stKey = strokeOf(std);
    if (!stdEdit || !stdEdit.groups || !stdEdit.groups.length) {
      var gs = [];
      phaseGroupsOf(std).forEach(function (g) { gs.push(copyPhaseTimes(g, stKey)); });
      if (!gs.length) gs.push(prefillStdPhases(std.result, stKey));
      stdEdit = { groups: gs, curGroup: 0, phases: gs[0], viewKey: viewKeyOf(std), viewMode: viewModeOfKey(viewKeyOf(std)) };
    }
    if (stdEdit.curGroup >= stdEdit.groups.length) stdEdit.curGroup = stdEdit.groups.length - 1;
    if (stdEdit.curGroup < 0) stdEdit.curGroup = 0;
    stdEdit.phases = stdEdit.groups[stdEdit.curGroup];
    stdNameEl.textContent = std.name;
    var viewRow = $('stdViewRow');
    if (viewRow) viewRow.hidden = false;
    stdViewMode.value = viewKeyOf(std);
    var nPhase = phasesOf(stKey).length;
    stdHint.textContent = '逐帧 ' + (std.result ? std.result.count : 0) + ' 帧 · ' +
      (std.result && Number.isInteger(std.result.fps) ? std.result.fps : (std.result ? std.result.fps.toFixed(1) : '--')) +
      ' fps · 拖动进度条到阶段边界，点「取起点 / 取终点」写入时间；' + nPhase + ' 个阶段都填好才能保存。' +
      (stKey === 'fly' ? '蝶泳：pull 与 exit 允许重叠，保存时登记 overlap_frames。' : '');
    stdStrokeNote.textContent = stKey === 'fly'
      ? '泳姿固定为蝶泳（阶段枚举已登记；规则草稿 / 影子，未完成校准）'
      : ((stKey === 'free' || stKey === 'back')
        ? '泳姿固定为' + strokeMeta(stKey).name + '（六段已配置；判定为 draft / 影子规则）'
        : ('泳姿固定为' + strokeMeta(stKey).name + (strokeMeta(stKey).judge ? '' : '（判定规则未接入）')));
    stdBoundaryNote.hidden = !(stKey === 'fly' || stKey === 'free' || stKey === 'back');
    if (stKey === 'fly') {
      stdBoundaryNote.textContent = '能力边界：蝶泳四段 phase 枚举已在规则库表 4 登记（entry / pull / exit / recovery）；判定规则仍为 draft / shadow、尚未完成校准，本页标注与判定结果只用于训练数据与人工复核，不作为竞赛裁决依据。';
    } else if (stKey === 'free') {
      stdBoundaryNote.textContent = '能力边界：自由泳六段 phase 已在规则库表 1/表 4 登记（entry / catch / pull / push / exit / recovery）；15 类规则为 draft / shadow，阈值取标准标定与《自由泳阶段配置表》初值，未经批量样本验收，不作为竞赛裁决依据。';
    } else if (stKey === 'back') {
      stdBoundaryNote.textContent = '能力边界：仰泳六段 phase 已于 V0.304 在规则库表 4 整体登记（entry / catch / pull / push / exit / recovery）；15 类中 BK-PUSH-002 待扩展，其余为 draft / shadow，不作为竞赛裁决依据。';
    }
    renderStdGroupTabs();
    if (stdPhaseRows.dataset.stdId !== std.id) {
      renderStdRows();
      stdPhaseRows.dataset.stdId = std.id;
    }
    renderStdPhaseBar(std);
    renderStdSegList(std);
    renderStdCalibNote(std);
  }

  function renderStdDrownEditor(std) {
    stdGroupBar.hidden = true;
    stdDrownRows.hidden = false;
    stdPhaseRows.hidden = true;
    stdDrownAddBtn.hidden = false;
    stdAutoFillBtn.hidden = true;
    stdPhaseTitle.textContent = '状态区间与事件区间标注';
    if (!stdEdit || !stdEdit.drown) {
      stdEdit = { drown: true, events: copyDrownEvents(std.drownAnnot), viewMode: std.viewMode || 'side' };
    }
    if (!stdEdit.events.length) {
      stdEdit.events.push({ s: null, e: null, state: 'swim', visibility: DROWN_VISIBILITY[0], confidence: DROWN_CONFIDENCE[0] });
    }
    stdNameEl.textContent = std.name;
    // V0.295：溺水也纳入同一套 8 视角分层，编辑器显示并可改所属视角
    var dRow = $('stdViewRow');
    if (dRow) dRow.hidden = false;
    stdViewMode.value = viewKeyOf(std);
    stdHint.textContent = '逐帧 ' + (std.result ? std.result.count : 0) + ' 帧 · 拖动进度条到状态边界，点「取起点 / 取终点」写入时间；填写状态、可见性与置信度后保存。';
    stdStrokeNote.textContent = '事件类型固定为溺水（判定规则未接入）· 视角：' + viewName(viewKeyOf(std));
    stdBoundaryNote.hidden = false;
    stdBoundaryNote.textContent = '能力边界：溺水不是泳姿，这里标注的是状态区间与事件区间，不套用四段动作；但入库与列表按同一套 8 视角分层，与待判视频侧结构一致。判定规则尚未接入，标注仅用于入库与查看。状态集为最小可用集，规范落地后按配置调整。';
    renderStdDrownRows();
    renderStdDrownBar(std);
    renderStdDrownSegList(std);
    stdCalibNote.textContent = '溺水判定规则未接入：保存只记录状态区间、可见性与置信度，不生成判定阈值、不参与泳姿标定。';
  }

  function renderStdDrownRows() {
    stdDrownRows.innerHTML = '';
    (stdEdit.events || []).forEach(function (ev, i) {
      var st = drownStateMeta(ev.state);
      var row = document.createElement('div');
      row.className = 'std-phase-row drown-row';
      row.setAttribute('data-i', String(i));
      row.innerHTML = '<span class="std-phase-dot" style="background:' + st.color + '"></span>' +
        '<select class="std-input drown-mini" data-f="state">' + DROWN_STATES.map(function (s) {
          return '<option value="' + s.key + '"' + (s.key === ev.state ? ' selected' : '') + '>' + s.name + '</option>';
        }).join('') + '</select>' +
        '<input class="std-time-input" type="number" step="0.01" min="0" data-f="s" placeholder="起点秒" value="' + (ev.s == null ? '' : ev.s.toFixed(2)) + '">' +
        '<button class="std-take" type="button" data-take="s">取起点</button>' +
        '<span class="std-to">→</span>' +
        '<input class="std-time-input" type="number" step="0.01" min="0" data-f="e" placeholder="终点秒" value="' + (ev.e == null ? '' : ev.e.toFixed(2)) + '">' +
        '<button class="std-take" type="button" data-take="e">取终点</button>' +
        '<select class="std-input drown-mini" data-f="visibility">' + DROWN_VISIBILITY.map(function (v) {
          return '<option' + (v === ev.visibility ? ' selected' : '') + '>' + v + '</option>';
        }).join('') + '</select>' +
        '<select class="std-input drown-mini" data-f="confidence">' + DROWN_CONFIDENCE.map(function (c) {
          return '<option' + (c === ev.confidence ? ' selected' : '') + '>' + c + '</option>';
        }).join('') + '</select>' +
        '<button class="std-take" type="button" data-drow-del="1">删除</button>';
      stdDrownRows.appendChild(row);
    });
  }

  function renderStdDrownBar(std) {
    stdPhaseBar.innerHTML = '';
    stdPhaseBar.classList.remove('phase-bar-abs');
    var dur = std.duration || (std.result && std.result.duration) || 0;
    var evs = (stdEdit.events || []).filter(function (v) {
      return isFinite(v.s) && isFinite(v.e) && v.e > v.s;
    });
    if (dur) {
      evs.forEach(function (v) {
        var st = drownStateMeta(v.state);
        var d = document.createElement('div');
        d.className = 'phase-seg';
        d.setAttribute('data-t', String(v.s));
        d.style.width = Math.max(1.5, ((v.e - v.s) / dur) * 100) + '%';
        d.style.background = st.color;
        d.title = st.name + ' ' + v.s.toFixed(2) + '–' + v.e.toFixed(2) + 's';
        if ((v.e - v.s) / dur > 0.12) d.textContent = st.name;
        stdPhaseBar.appendChild(d);
      });
    }
    stdPhaseCur.textContent = evs.length ? evs.length + ' 段' : '未标注';
    stdPhaseCur.style.color = evs.length ? '#2E9E6B' : '#C77A00';
    stdPhaseMeta.textContent = '事件类型：溺水（判定规则未接入）';
  }

  function renderStdDrownSegList(std) {
    stdSegList.innerHTML = '';
    var evs = stdEdit.events || [];
    if (!evs.length) {
      stdPhaseNote.textContent = '还没有状态区间：点「+ 添加状态区间」，再取起点 / 终点。';
      return;
    }
    stdPhaseNote.textContent = '状态区间可重叠；每条需填写状态名、可见性与置信度。判定规则未接入，这些标注只用于入库与查看。';
    evs.forEach(function (v) {
      var st = drownStateMeta(v.state);
      var row = document.createElement('div');
      row.className = 'phase-row';
      if (isFinite(v.s)) row.setAttribute('data-std-t', String(v.s));
      row.innerHTML = '<span class="phase-dot" style="background:' + st.color + '"></span>' +
        '<span class="phase-name">' + st.name + '</span>' +
        '<span class="phase-time">' + (isFinite(v.s) ? v.s.toFixed(2) : '--') + '–' +
        (isFinite(v.e) ? v.e.toFixed(2) : '--') + 's</span>' +
        '<span class="phase-evi">' + v.visibility + ' / 置信度 ' + v.confidence + '</span>';
      stdSegList.appendChild(row);
    });
  }

  function saveDrownStd(std) {
    var evs = stdEdit.events || [];
    if (!evs.length) { stdSaveHint.textContent = '请至少添加一条状态区间。'; return; }
    var dur = std.duration || (std.result && std.result.duration) || 0;
    var out = [];
    for (var i = 0; i < evs.length; i++) {
      var v = evs[i];
      if (v.s == null || v.e == null || !isFinite(v.s) || !isFinite(v.e)) {
        stdSaveHint.textContent = '第 ' + (i + 1) + ' 条状态区间还没填完起止时间。';
        return;
      }
      if (v.e <= v.s) {
        stdSaveHint.textContent = '第 ' + (i + 1) + ' 条状态区间的终点必须大于起点。';
        return;
      }
      if (v.s < 0 || (dur && v.e > dur + 0.05)) {
        stdSaveHint.textContent = '第 ' + (i + 1) + ' 条状态区间超出视频时长（' + dur.toFixed(2) + 's）。';
        return;
      }
      out.push({
        s: Number(v.s), e: Number(v.e), state: v.state,
        visibility: v.visibility, confidence: v.confidence
      });
    }
    out.sort(function (a, b) { return a.s - b.s; });
    if (stdViewMode && viewMeta(stdViewMode.value)) {
      std.viewKey = stdViewMode.value;
      std.viewMode = viewModeOfKey(std.viewKey);
      if (stdEdit) { stdEdit.viewKey = std.viewKey; stdEdit.viewMode = std.viewMode; }
    }
    std.drownAnnot = out;
    std.annotated = true;
    std.savedAt = Date.now();
    std.stdCalib = null;
    persist();
    renderStdEditor();
    stdSaveHint.textContent = '已保存 ' + out.length + ' 条状态区间（判定规则未接入，仅入库）。';
  }

  function renderStdGroupTabs() {
    var std = findStd(activeStdId);
    if (!std || isDrownRec(std) || !stdEdit || !stdEdit.groups) { stdGroupBar.hidden = true; return; }
    var stKey = strokeOf(std);
    var ps = phasesOf(stKey);
    stdGroupBar.hidden = false;
    stdGroupTabs.innerHTML = '';
    stdEdit.groups.forEach(function (g, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'std-group-tab' + (i === stdEdit.curGroup ? ' is-on' : '');
      b.setAttribute('data-g', String(i));
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', i === stdEdit.curGroup ? 'true' : 'false');
      var first = g[ps[0].key], last = g[ps[ps.length - 1].key];
      var range = '';
      if (first && first.s != null && isFinite(first.s) && last && last.e != null && isFinite(last.e)) {
        range = ' · ' + first.s.toFixed(2) + '–' + last.e.toFixed(2) + 's';
      }
      b.textContent = '第 ' + (i + 1) + ' 组' + range;
      stdGroupTabs.appendChild(b);
    });
    stdGroupDelBtn.disabled = stdEdit.groups.length <= 1;
    stdGroupNote.textContent = stdEdit.groups.length > 1
      ? '共 ' + stdEdit.groups.length + ' 组循环：取起点 / 终点与「按自动分段重填」只作用当前组；标定只使用第 1 组，其余组仅用于标注与轨迹分区。'
      : '标定只使用第 1 组。视频里有多个循环动作时，点「+ 添加阶段（循环）」为后续循环补标注。';
  }

  function setStdGroup(i) {
    if (!stdEdit || !stdEdit.groups) return;
    var n = stdEdit.groups.length;
    stdEdit.curGroup = Math.max(0, Math.min(n - 1, Number(i) || 0));
    stdEdit.phases = stdEdit.groups[stdEdit.curGroup];
  }

  /** 把输入框里手打的数字同步进当前组（切组 / 保存 / 删除前调用） */
  function syncStdInputs() {
    if (!stdEdit || !stdEdit.phases) return;
    var inputs = stdPhaseRows.querySelectorAll('.std-time-input');
    for (var i = 0; i < inputs.length; i++) {
      var key = inputs[i].getAttribute('data-key');
      if (!key) continue;
      var end = inputs[i].getAttribute('data-end') === '1' ? 'e' : 's';
      if (!stdEdit.phases[key]) stdEdit.phases[key] = { s: null, e: null };
      var val = inputs[i].value.trim();
      stdEdit.phases[key][end] = val === '' ? null : Number(val);
    }
  }

  function renderStdRows() {
    var std = findStd(activeStdId);
    var ps = phasesOf(std ? strokeOf(std) : curEntry);
    stdPhaseRows.innerHTML = '';
    ps.forEach(function (p) {
      var v = stdEdit.phases[p.key] || { s: null, e: null };
      var row = document.createElement('div');
      row.className = 'std-phase-row';
      row.innerHTML = '<span class="std-phase-dot" style="background:' + p.color + '"></span>' +
        '<span class="std-phase-name">' + p.name + '</span>' +
        '<input class="std-time-input" type="number" step="0.01" min="0" data-key="' + p.key + '" data-end="0" placeholder="起点秒" value="' + (v.s == null ? '' : v.s.toFixed(2)) + '">' +
        '<button class="std-take" type="button" data-key="' + p.key + '" data-end="0">取起点</button>' +
        '<span class="std-to">→</span>' +
        '<input class="std-time-input" type="number" step="0.01" min="0" data-key="' + p.key + '" data-end="1" placeholder="终点秒" value="' + (v.e == null ? '' : v.e.toFixed(2)) + '">' +
        '<button class="std-take" type="button" data-key="' + p.key + '" data-end="1">取终点</button>';
      stdPhaseRows.appendChild(row);
    });
  }

  function renderStdPhaseBar(std) {
    stdPhaseBar.innerHTML = '';
    stdPhaseBar.classList.add('phase-bar-abs');
    var stKey = strokeOf(std);
    var ps = phasesOf(stKey);
    var dur = std.duration || (std.result && std.result.duration) || 0;
    if (!dur || !stdEdit || !stdEdit.groups) return;
    // 所有组按绝对时间同时显示；当前组高亮，其余组淡显
    stdEdit.groups.forEach(function (g, gi) {
      var isCur = gi === stdEdit.curGroup;
      ps.forEach(function (p) {
        var v = g[p.key];
        if (!v || v.s == null || v.e == null || !isFinite(v.s) || !isFinite(v.e) || v.e <= v.s) return;
        var d = document.createElement('div');
        d.className = 'phase-seg' + (isCur ? ' is-cur' : ' is-dim');
        var left = clampNum((v.s / dur) * 100, 0, 100);
        d.style.left = left + '%';
        d.style.width = clampNum(((v.e - v.s) / dur) * 100, 0.4, 100 - left) + '%';
        d.style.background = p.color;
        d.title = '第 ' + (gi + 1) + ' 组 · ' + p.name + ' ' + v.s.toFixed(2) + '–' + v.e.toFixed(2) + 's';
        if (isCur && (v.e - v.s) / dur > 0.10) d.textContent = p.name;
        d.setAttribute('data-t', String(v.s));
        stdPhaseBar.appendChild(d);
      });
    });
    var cur = stdEdit.phases || stdEdit.groups[stdEdit.curGroup] || {};
    var filled = ps.filter(function (p) {
      var v = cur[p.key];
      return v && v.s != null && v.e != null && isFinite(v.s) && isFinite(v.e) && v.e > v.s;
    }).length;
    var tag = stdEdit.groups.length > 1 ? '第 ' + (stdEdit.curGroup + 1) + ' 组 · ' : '';
    stdPhaseCur.textContent = filled ? tag + filled + '/' + ps.length + ' 段' : tag + '未标注';
    stdPhaseCur.style.color = filled === ps.length ? '#2E9E6B' : '#C77A00';
    var groupTag = stdEdit.groups.length > 1 ? ' · 共 ' + stdEdit.groups.length + ' 组循环' : '';
    var ov = 0;
    if (stKey === 'fly') {
      var pv = cur.pull, xv = cur.exit;
      if (pv && xv && isFinite(pv.e) && isFinite(xv.s)) ov = Math.max(0, pv.e - xv.s);
      stdPhaseMeta.textContent = '泳姿：蝶泳（规则草稿 / 影子，未完成校准）' + (ov > 0.001 ? ' · pull/exit 重叠 ' + ov.toFixed(2) + 's' : '') + groupTag;
    } else {
      var stName = strokeMeta(stKey).name;
      stdPhaseMeta.textContent = (stKey === 'free' || stKey === 'back')
        ? '泳姿：' + stName + '（六段：' + phasesOf(stKey).map(function (x) { return x.name; }).join('→') + '；draft / 影子规则）' + groupTag
        : '泳姿：' + stName + '（固定）' + groupTag;
    }
  }

  function renderStdSegList(std) {
    stdSegList.innerHTML = '';
    var stKey = strokeOf(std);
    if (stKey === 'free' || stKey === 'back') {
      stdPhaseNote.textContent = strokeMeta(stKey).name + '规范为六段（'
        + phasesOf(stKey).map(function (p) { return p.name; }).join(' / ')
        + '）。V0.304 起可在下方逐段填写起止时间，保存后按第 1 组六段统计标定；判定为 draft / shadow，不作为竞赛裁决依据。';
      return;
    }
    if (stKey === 'fly') {
      stdPhaseNote.textContent = '蝶泳暂无自动分段（V0.3 分段只覆盖蛙泳）。请拖动进度条，手动填写四段（'
        + phasesOf(stKey).map(function (p) { return p.name; }).join(' / ')
        + '）起止时间；pull 与 exit 允许重叠 2–3 帧，四段之间不允许留空隙。';
      return;
    }
    var segs = std.result && std.result.phases && std.result.phases.segments ? std.result.phases.segments : [];
    if (!segs.length) {
      stdPhaseNote.textContent = '本视频未识别出自动分段。请拖动进度条，手动填写' + phasesOf(stKey).length + '个阶段的起止时间。';
      return;
    }
    stdPhaseNote.textContent = (stdEdit && stdEdit.groups && stdEdit.groups.length > 1)
      ? '下方是全片的 V0.3 自动分段，可对照它为每组循环取起止时间；标定只使用第 1 组。'
      : '下方是 V0.3 自动分段，仅作预填参考；请核对画面后修改并保存，保存的四个阶段将用于标定阈值。';
    segs.forEach(function (sg) {
      var row = document.createElement('div');
      row.className = 'phase-row';
      row.setAttribute('data-std-t', String(sg.startT));
      row.innerHTML = '<span class="phase-dot" style="background:' + PHASE_COLOR[sg.phase] + '"></span>' +
        '<span class="phase-name">' + PHASES[sg.phase] + '</span>' +
        '<span class="phase-time">' + sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's</span>' +
        '<span class="phase-evi">' + sg.evidence + '</span>';
      stdSegList.appendChild(row);
    });
  }

  function renderStdCalibNote(std) {
    var c = std.stdCalib;
    var stKey = strokeOf(std);
    if (stKey === 'free' || stKey === 'back') {
      var sn = strokeMeta(stKey).name;
      if (!std.annotated || !c) {
        stdCalibNote.textContent = '保存后，将按第 1 组六段（' + phasesOf(stKey).map(function (x) { return x.name; }).join('→') +
          '）统计该标准视频自身的关键点指标（入水横向/肘角/角度、抓水肘角下降与外划宽度、抱水最小肘角与腕深、推水末手位与占比、出水肘角/侧转、移臂肘角与横向偏移、左右对称、划频），用于标定待判阈值；统计不足的项回退《阶段配置表》阈值或规范初值。';
        return;
      }
      var sp = [];
      if (c.stats.entryLat != null) sp.push('入水横向 P95 ' + c.stats.entryLat.toFixed(2) + ' 肩宽');
      if (c.stats.entryElbow != null) sp.push('入水最小肘角 ' + Math.round(c.stats.entryElbow) + '°');
      if (c.stats.entryArmAng != null) sp.push('入水角 P95 ' + Math.round(c.stats.entryArmAng) + '°');
      if (c.stats.entryPitch != null) sp.push('入水躯干角 P95 ' + Math.round(c.stats.entryPitch) + '°');
      if (c.stats.catchDrop != null) sp.push('抓水 0.15s 肘角下降 P90 ' + Math.round(c.stats.catchDrop) + '°');
      if (c.stats.catchLat != null) sp.push('抓水末横向 P95 ' + c.stats.catchLat.toFixed(2) + ' 肩宽');
      if (c.stats.catchElbowEnd != null) sp.push('抓水末肘角 ' + Math.round(c.stats.catchElbowEnd) + '°');
      if (c.stats.catchDepth != null) sp.push('抓水末腕深 P95 ' + c.stats.catchDepth.toFixed(2) + ' 肩宽');
      if (c.stats.pullElbow != null) sp.push('抱水最小肘角 P10 ' + Math.round(c.stats.pullElbow) + '°');
      if (c.stats.pullDepth != null) sp.push('抱水中位腕深 ' + c.stats.pullDepth.toFixed(2) + ' 肩宽');
      if (c.stats.exitElbowMax != null) sp.push('出水最大肘角 P95 ' + Math.round(c.stats.exitElbowMax) + '°');
      if (c.stats.exitPitch != null) sp.push('出水躯干俯仰 P95 ' + Math.round(c.stats.exitPitch) + '°');
      if (c.stats.exitShoulder != null) sp.push('出水肩高差 P95 ' + c.stats.exitShoulder.toFixed(2) + ' 肩宽');
      if (c.stats.recoveryElbow != null) sp.push('移臂最小肘角 P10 ' + Math.round(c.stats.recoveryElbow) + '°');
      if (c.stats.recoveryLat != null) sp.push('移臂横向 P95 ' + c.stats.recoveryLat.toFixed(2) + ' 肩宽');
      if (c.stats.cycleAsym != null) sp.push('左右前伸差 P95 ' + c.stats.cycleAsym.toFixed(2) + ' 肩宽');
      if (c.stats.pushRatio != null) sp.push('推水占比 ' + Math.round(c.stats.pushRatio * 100) + '%');
      if (c.stats.cycleFreq != null) sp.push('划频 ' + c.stats.cycleFreq.toFixed(1) + ' 次/分');
      stdCalibNote.textContent = '标准自身统计（用于标定阈值，取第 1 组）：' + (sp.length ? sp.join('；') : '关键点样本不足，阈值全部回退配置表 / 规范初值') +
        '。样本：' + (c.frames || 0) + ' 帧。' + sn + '六段为 draft / shadow 口径，未经批量样本验收。';
      return;
    }
    if (stKey === 'fly') {
      if (!std.annotated || !c) {
        stdCalibNote.textContent = '保存后，将按第 1 组四段统计该标准视频自身的关键点指标（入水腕深/腕宽、抱水最小肘角、推水末腕位、打腿最小膝角、移臂高度、左右对称差、周期俯仰峰谷差），用于标定待判阈值；统计不足的项会退回规范初值并注明“初值，未标定”。';
        return;
      }
      var fp = [];
      if (c.stats.flyEntryDepth != null) fp.push('入水腕低于肩 P95 ' + c.stats.flyEntryDepth.toFixed(2) + ' 肩宽');
      if (c.stats.flyEntryLat != null) fp.push('入水最宽 P95 ' + c.stats.flyEntryLat.toFixed(2) + ' 肩宽');
      if (c.stats.flyPullElbowMin != null) fp.push('抱水最小肘角 ' + Math.round(c.stats.flyPullElbowMin) + '°');
      if (c.stats.flyPullPitch != null) fp.push('抱水俯仰 P95 ' + Math.round(c.stats.flyPullPitch) + '°');
      if (c.stats.flyExitKneeMin != null) fp.push('出水最小膝角 ' + Math.round(c.stats.flyExitKneeMin) + '°');
      if (c.stats.flyRecoverAbove != null) fp.push('移臂腕高于肩 P95 ' + c.stats.flyRecoverAbove.toFixed(2) + ' 肩宽');
      if (c.stats.flyAsym != null) fp.push('左右膝角差 P95 ' + Math.round(c.stats.flyAsym) + '°');
      if (c.stats.cyclePitchRange != null) fp.push('周期俯仰峰谷差 ' + Math.round(c.stats.cyclePitchRange) + '°');
      stdCalibNote.textContent = '标准自身统计（用于标定阈值，取第 1 组）：' + (fp.length ? fp.join('；') : '关键点样本不足，全部按规范初值') +
        '。样本：' + (c.frames || 0) + ' 帧。蝶泳为 draft / shadow 口径，阈值未经规则库标定。';
      return;
    }
    if (!std.annotated || !c) {
      stdCalibNote.textContent = '保存后，将按第 1 组四个阶段统计该标准视频自身的关键点指标（如外划最宽、蹬夹最小膝角、内划末前伸、躯干俯仰），用于标定待判阈值；统计不足的项会退回规范初值并注明“初值，未标定”。';
      return;
    }
    var parts = [];
    if (c.stats.outWristLat != null) parts.push('外划最宽 P95 ' + c.stats.outWristLat.toFixed(2) + ' 肩宽');
    if (c.stats.outWristDepth != null) parts.push('外划腕低于肩 P95 ' + c.stats.outWristDepth.toFixed(2) + ' 肩宽');
    if (c.stats.outElbowMin != null) parts.push('外划最小肘角 ' + Math.round(c.stats.outElbowMin) + '°');
    if (c.stats.inReach != null) parts.push('收手末前伸 ' + c.stats.inReach.toFixed(2) + ' 肩宽');
    if (c.stats.inPitchPeak != null) parts.push('收手躯干俯仰 P95 ' + Math.round(c.stats.inPitchPeak) + '°');
    if (c.stats.kickKneeMin != null) parts.push('蹬夹最小膝角 ' + Math.round(c.stats.kickKneeMin) + '°');
    if (c.stats.kickAsym != null) parts.push('蹬夹左右膝角差 P95 ' + Math.round(c.stats.kickAsym) + '°');
    if (c.stats.cyclePitchRange != null) parts.push('周期俯仰峰谷差 ' + Math.round(c.stats.cyclePitchRange) + '°');
    if (c.stats.glideRatio != null) parts.push('滑行占比 ' + Math.round(c.stats.glideRatio) + '%');
    stdCalibNote.textContent = '标准自身统计（用于标定阈值，取第 1 组）：' + (parts.length ? parts.join('；') : '关键点样本不足，全部按规范初值') +
      '。样本：' + (c.frames || 0) + ' 帧。';
  }

  /** 校验一组四段；通过返回空串 */
  function validatePhaseGroup(phases, ps, stKey, prefix) {
    for (var p = 0; p < ps.length; p++) {
      var k = ps[p].key;
      var v = phases[k];
      if (!v || v.s == null || v.e == null || !isFinite(v.s) || !isFinite(v.e)) {
        return prefix + '请填完 ' + ps.length + ' 个阶段的起点与终点。';
      }
      if (v.e <= v.s) {
        return prefix + ps[p].name + ' 的终点必须大于起点。';
      }
      if (p > 0) {
        var prev = phases[ps[p - 1].key];
        if (v.s < prev.s) {
          return prefix + ps.length + ' 段请按「' + ps.map(function (x) { return x.name; }).join(' → ') + '」的顺序填写。';
        }
      }
    }
    if (stKey === 'fly') {
      var order = phases.entry.s <= phases.pull.s && phases.pull.s <= phases.exit.s && phases.exit.s <= phases.recovery.s;
      if (!order) {
        return prefix + '蝶泳四段请按「' + FLY_PHASES.map(function (x) { return x.name; }).join(' → ') + '」的顺序填写。';
      }
      var gaps = [
        { a: 'entry', b: 'pull', name: 'entry→pull' },
        { a: 'pull', b: 'exit', name: 'pull→exit' },
        { a: 'exit', b: 'recovery', name: 'exit→recovery' }
      ];
      for (var gi = 0; gi < gaps.length; gi++) {
        var gap = phases[gaps[gi].b].s - phases[gaps[gi].a].e;
        if (gap > 0.02) {
          return prefix + '四段不允许留空隙：' + gaps[gi].name + ' 之间空了 ' + gap.toFixed(2) + 's，请对齐边界。';
        }
        if (gap < -0.35) {
          return prefix + '四段重叠过多：' + gaps[gi].name + ' 重叠 ' + (-gap).toFixed(2) + 's，规范只允许 pull 与 exit 重叠 2–3 帧。';
        }
      }
    }
    return '';
  }

  function saveStd() {
    var std = findStd(activeStdId);
    if (!std) return;
    if (isDrownRec(std)) { saveDrownStd(std); return; }
    var stKey = strokeOf(std);
    var ps = phasesOf(stKey);
    if (!stdEdit || !stdEdit.groups || !stdEdit.groups.length) return;
    syncStdInputs();
    var groups = [];
    for (var g = 0; g < stdEdit.groups.length; g++) {
      var phases = copyPhaseTimes(stdEdit.groups[g], stKey);
      var prefix = stdEdit.groups.length > 1 ? '第 ' + (g + 1) + ' 组：' : '';
      var err = validatePhaseGroup(phases, ps, stKey, prefix);
      if (err) { stdSaveHint.textContent = err; return; }
      if (stKey === 'fly') {
        phases.overlapFrames = Math.round(Math.max(0, phases.pull.e - phases.exit.s) * (std.result && std.result.fps ? std.result.fps : 30));
      }
      groups.push(phases);
    }
    // 兼容口径：phaseGroups 存全部组，phasesAnnot 继续镜像第 1 组；标定只读第 1 组
    std.phaseGroups = groups;
    std.phasesAnnot = groups[0];
    std.viewKey = viewMeta(stdViewMode.value) ? stdViewMode.value : viewKeyOf(std);
    std.viewMode = viewModeOfKey(std.viewKey);
    std.annotated = true;
    std.savedAt = Date.now();
    std.stdCalib = computeStdCalib(std);
    stdEdit.groups = groups.map(function (p) { return copyPhaseTimes(p, stKey); });
    if (stdEdit.curGroup >= stdEdit.groups.length) stdEdit.curGroup = 0;
    stdEdit.phases = stdEdit.groups[stdEdit.curGroup];
    stdEdit.viewMode = std.viewMode;
    persist(std);
    renderStdGroupTabs();
    renderStdRows();
    stdSaveHint.textContent = '已保存：' + groups.length + ' 组循环标注与阈值标定统计已入库（标定只按第 1 组）。' +
      (stKey === 'fly' ? '（pull/exit 重叠 ' + (groups[0].overlapFrames || 0) + ' 帧；draft / 影子规则，阶段枚举已登记、规则未完成校准）' : '');
    renderStdCalibNote(std);
    renderStdPhaseBar(std);
    renderStdSegList(std);
    if (activeStdId === std.id) showTracePanel(stdTracePanel, std, true);
  }

  // ---------------------------------------------------------------- 判定：指标 / 标定 / 判错
  // V0.362：显示名统一成教材用语（内部 ID、阈值、判定逻辑都不动）。
  // BR-KICK-002 主名改为「翻脚」，原来的错误条件降为副说明 sub，只在渲染时按 ID 查表，
  // 不写进判定结果，避免改动已落库的数据结构。
  var ERR_DEFS = {
    'BR-GLIDE-001': { name: '滑行不足', stage: '蹬夹与滑行', joints: [5, 6, 9, 10, 11, 12] },
    'BR-OUT-001': { name: '划手过大', stage: '抱水与推水', joints: [7, 8, 9, 10] },
    'BR-OUT-002': { name: '划水过深', stage: '抱水与推水', joints: [7, 8, 9, 10] },
    'BR-IN-001': { name: '收手不伸', stage: '收手收腿', joints: [5, 6, 7, 8, 9, 10] },
    'BR-IN-002': { name: '换气抬头过高', stage: '收手收腿', joints: [0, 1, 2, 3, 4, 5, 6] },
    'BR-IN-003': { name: '手腿配合', stage: '收手收腿', joints: [5, 6, 11, 12] },
    'BR-KICK-001': { name: '收腿过大', stage: '蹬夹与滑行', joints: [11, 12, 13, 14, 15, 16] },
    'BR-KICK-002': { name: '翻脚', sub: '外翻不足或踝未勾起', stage: '蹬夹与滑行', joints: [13, 14, 15, 16] },
    'BR-KICK-003': { name: '蹬腿不对称', stage: '蹬夹与滑行', joints: [13, 14, 15, 16] },
    'BR-CYCLE-001': { name: '身体起伏过大', stage: '蹬夹与滑行', joints: [5, 6, 11, 12] }
  };
  var ERR_ORDER = ['BR-GLIDE-001', 'BR-OUT-001', 'BR-OUT-002', 'BR-IN-001', 'BR-IN-002',
    'BR-IN-003', 'BR-KICK-001', 'BR-KICK-002', 'BR-KICK-003', 'BR-CYCLE-001'];

  /** 规则副说明（目前只有 BR-KICK-002「翻脚」有）；按代号现查，不依赖判定结果里的字段 */
  function errSubOf(id) {
    var d = ERR_DEFS[id];
    return d && d.sub ? d.sub : '';
  }

  /** 规则显示名：始终取当前定义，历史判定里存的旧名不再直接显示（避免新旧名称混用） */
  function errNameOf(id, fallback) {
    var d = ERR_DEFS[id];
    return d && d.name ? d.name : (fallback || id || '');
  }

  function clampNum(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function pctOf(arr, p) {
    if (!arr || !arr.length) return null;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    var k = (a.length - 1) * p;
    var lo = Math.floor(k), hi = Math.ceil(k);
    return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (k - lo);
  }

  function medianVal(arr) { return pctOf(arr, 0.5); }

  function angAt(a, b, c) {
    var v1x = a.x - b.x, v1y = a.y - b.y;
    var v2x = c.x - b.x, v2y = c.y - b.y;
    var n1 = Math.hypot(v1x, v1y), n2 = Math.hypot(v2x, v2y);
    if (!n1 || !n2) return null;
    var cos = (v1x * v2x + v1y * v2y) / (n1 * n2);
    cos = clampNum(cos, -1, 1);
    return Math.acos(cos) * 180 / Math.PI;
  }

  /** 逐帧身体指标：坐标口径与 V0.3 一致（x 乘宽高比，y 归一化） */
  function computeMetrics(res) {
    if (!res || !res.boxes || !res.times) return [];
    var AS = res.srcW && res.srcH ? res.srcW / res.srcH : 1;
    var out = new Array(res.boxes.length);
    var MIN_S = 0.15;
    for (var i = 0; i < res.boxes.length; i++) {
      var list = res.boxes[i];
      if (!list || !list.length) { out[i] = null; continue; }
      var best = null, bestArea = 0;
      for (var bi = 0; bi < list.length; bi++) {
        var b = list[bi];
        if (!b || !b.k || b.k.length < FACE_BASE * 3) continue;
        var area = (b.w || 0) * (b.h || 0);
        if (area >= bestArea) { bestArea = area; best = b; }
      }
      if (!best) { out[i] = null; continue; }
      var k = best.k;
      function P(idx) {
        var s = k[idx * 3 + 2];
        if (!(s > MIN_S)) return null;
        return { x: k[idx * 3] * AS, y: k[idx * 3 + 1], s: s };
      }
      var shL = P(5), shR = P(6), elL = P(7), elR = P(8), wrL = P(9), wrR = P(10);
      var hiL = P(11), hiR = P(12), knL = P(13), knR = P(14), anL = P(15), anR = P(16);
      if (!shL || !shR || !hiL || !hiR) { out[i] = null; continue; }
      var shMid = { x: (shL.x + shR.x) / 2, y: (shL.y + shR.y) / 2 };
      var hiMid = { x: (hiL.x + hiR.x) / 2, y: (hiL.y + hiR.y) / 2 };
      var shW = Math.hypot(shL.x - shR.x, shL.y - shR.y);
      var torso = Math.hypot(shMid.x - hiMid.x, shMid.y - hiMid.y);
      if (!(shW > 1e-4) || !(torso > 1e-4)) { out[i] = null; continue; }
      var fx = shMid.x - hiMid.x, fy = shMid.y - hiMid.y;   // 身体前向（髋→肩）
      var fn = Math.hypot(fx, fy);
      fx /= fn; fy /= fn;
      var m = {
        shW: shW,
        torso: torso,
        torsoFrac: torso,
        pitch: Math.abs(Math.atan2(fy, fx)) * 180 / Math.PI,   // 0=水平，90=竖直
        elbowL: elL && wrL ? angAt(shL, elL, wrL) : null,
        elbowR: elR && wrR ? angAt(shR, elR, wrR) : null,
        kneeL: knL && anL ? angAt(hiL, knL, anL) : null,
        kneeR: knR && anR ? angAt(hiR, knR, anR) : null,
        thighL: knL ? angAt(knL, hiL, shL) : null,
        thighR: knR ? angAt(knR, hiR, shR) : null
      };
      function wristSide(sh, wr) {
        if (!wr) return null;
        var dx = (wr.x - sh.x) / shW, dy = (wr.y - sh.y) / shW;
        var dxm = (wr.x - shMid.x) / shW, dym = (wr.y - shMid.y) / shW;
        return {
          fwd: dx * fx + dy * fy,
          lat: Math.abs(-dx * fy + dy * fx),
          // 相对身体中线的带符号横向位置（肩宽单位）：用于“越过身体中线”
          side: -dxm * fy + dym * fx,
          depth: dy
        };
      }
      var wL = wristSide(shL, wrL), wR = wristSide(shR, wrR);
      m.fwdL = wL ? wL.fwd : null; m.fwdR = wR ? wR.fwd : null;
      m.latL = wL ? wL.lat : null; m.latR = wR ? wR.lat : null;
      m.sideL = wL ? wL.side : null; m.sideR = wR ? wR.side : null;
      m.depthL = wL ? wL.depth : null; m.depthR = wR ? wR.depth : null;
      // 腕相对髋线的前向位置（肩宽单位，正=手在髋前方）：用于推水是否推到底
      m.hipFwdL = wrL ? (((wrL.x - hiMid.x) * fx + (wrL.y - hiMid.y) * fy) / shW) : null;
      m.hipFwdR = wrR ? (((wrR.x - hiMid.x) * fx + (wrR.y - hiMid.y) * fy) / shW) : null;
      // 前臂与身体前向的夹角：0°=指向正前方，90°=垂直向下（入水角过陡）
      function armAng(el, wr) {
        if (!el || !wr) return null;
        var ax = (wr.x - el.x) / shW, ay = (wr.y - el.y) / shW;
        var n = Math.hypot(ax, ay);
        if (!n) return null;
        return Math.acos(clampNum((ax * fx + ay * fy) / n, -1, 1)) * 180 / Math.PI;
      }
      m.armAngL = armAng(elL, wrL); m.armAngR = armAng(elR, wrR);
      // 左右肩高度差 / 肩宽：躯干侧倾
      m.shTilt = Math.abs(shL.y - shR.y) / shW;
      // 蝶泳口径：腕点相对髋线的高度（正=在髋线之上）与踝相对髋的垂直位置（正=在髋线之下）
      m.hipWL = wrL ? (hiMid.y - wrL.y) / torso : null;
      m.hipWR = wrR ? (hiMid.y - wrR.y) / torso : null;
      m.ankBelowL = anL ? (anL.y - hiMid.y) / torso : null;
      m.ankBelowR = anR ? (anR.y - hiMid.y) / torso : null;
      out[i] = m;
    }
    return out;
  }

  function framesBetween(times, s, e) {
    var idx = [];
    for (var i = 0; i < times.length; i++) {
      if (times[i] >= s - 0.001 && times[i] <= e + 0.001) idx.push(i);
    }
    return idx;
  }

  function computeStdCalib(std) {
    var res = std.result;
    var phases = std.phasesAnnot;
    if (strokeOf(std) === 'fly') return computeFlyStdCalib(std);
    if (strokeOf(std) === 'free' || strokeOf(std) === 'back') return computeSixStdCalib(std);
    var calib = { ok: false, frames: 0, viewMode: std.viewMode || 'side', stats: {} };
    if (!res || !res.times || !phases) return calib;
    var M = computeMetrics(res);
    var idxEntry = framesBetween(res.times, phases.entry.s, phases.entry.e);
    var idxOut = framesBetween(res.times, phases.out.s, phases.out.e);
    var idxIn = framesBetween(res.times, phases.in.s, phases.in.e);
    var idxKick = framesBetween(res.times, phases.kick.s, phases.kick.e);
    var all = idxEntry.concat(idxOut, idxIn, idxKick);

    function collect(idx, fn) {
      var arr = [];
      idx.forEach(function (i) { var v = fn(M[i], i); if (v != null && isFinite(v)) arr.push(v); });
      return arr;
    }
    var entryDur = phases.entry.e - phases.entry.s;
    var cycleDur = phases.kick.e - phases.entry.s;
    if (entryDur > 0 && cycleDur > 0) calib.stats.glideRatio = clampNum(entryDur / cycleDur * 100, 0, 100);

    var lat = collect(idxOut, function (m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; });
    var dep = collect(idxOut, function (m) { return m ? Math.max(m.depthL == null ? -1 : m.depthL, m.depthR == null ? -1 : m.depthR) : null; });
    var elb = [];
    idxOut.forEach(function (i) {
      var m = M[i];
      if (!m) return;
      if (m.elbowL != null) elb.push(m.elbowL);
      if (m.elbowR != null) elb.push(m.elbowR);
    });
    if (lat.length >= 3) calib.stats.outWristLat = pctOf(lat, 0.95);
    if (dep.length >= 3) calib.stats.outWristDepth = pctOf(dep, 0.95);
    if (elb.length >= 3) calib.stats.outElbowMin = pctOf(elb, 0.10);

    // 收手末 15% 的前伸与俯仰
    if (idxIn.length >= 3) {
      var inStart = res.times[idxIn[0]], inEnd = res.times[idxIn[idxIn.length - 1]];
      var tail = idxIn.filter(function (i) { return res.times[i] >= inEnd - (inEnd - inStart) * 0.15; });
      var reaches = collect(tail, function (m) {
        if (!m) return null;
        var a = m.fwdL, b = m.fwdR;
        if (a == null && b == null) return null;
        if (a == null) return b;
        if (b == null) return a;
        return (a + b) / 2;
      });
      if (reaches.length) calib.stats.inReach = medianVal(reaches);
      var pitches = collect(idxIn, function (m) { return m ? m.pitch : null; });
      if (pitches.length >= 3) calib.stats.inPitchPeak = pctOf(pitches, 0.95);
    }

    var knees = collect(idxKick, function (m) {
      if (!m) return null;
      var a = m.kneeL, b = m.kneeR;
      if (a == null && b == null) return null;
      if (a == null) return b;
      if (b == null) return a;
      return Math.min(a, b);
    });
    if (knees.length >= 3) calib.stats.kickKneeMin = pctOf(knees, 0.10);
    var asym = collect(idxKick, function (m) { return m && m.kneeL != null && m.kneeR != null ? Math.abs(m.kneeL - m.kneeR) : null; });
    if (asym.length >= 3) calib.stats.kickAsym = pctOf(asym, 0.95);

    var allPitch = collect(all, function (m) { return m ? m.pitch : null; });
    if (allPitch.length >= 5) calib.stats.cyclePitchRange = Math.max.apply(null, allPitch) - Math.min.apply(null, allPitch);
    calib.frames = allPitch.length;
    calib.ok = calib.frames >= 3;
    return calib;
  }

  /** 蝶泳标准自身统计：供 draft / shadow 阈值标定，缺失项回退规范初值 */
  function computeFlyStdCalib(std) {
    var res = std.result;
    var phases = std.phasesAnnot;
    var calib = { ok: false, frames: 0, viewMode: std.viewMode || 'side', stroke: 'fly', stats: {} };
    if (!res || !res.times || !phases || !phases.entry || !phases.pull || !phases.exit || !phases.recovery) return calib;
    var M = computeMetrics(res);
    var times = res.times;
    var iE = framesBetween(times, phases.entry.s, phases.entry.e);
    var iP = framesBetween(times, phases.pull.s, phases.pull.e);
    var iX = framesBetween(times, phases.exit.s, phases.exit.e);
    var iR = framesBetween(times, phases.recovery.s, phases.recovery.e);

    function collect(idx, fn) {
      var arr = [];
      idx.forEach(function (i) { var v = fn(M[i], i); if (v != null && isFinite(v)) arr.push(v); });
      return arr;
    }
    var dep = collect(iE, function (m) { return m ? Math.max(m.depthL == null ? -9 : m.depthL, m.depthR == null ? -9 : m.depthR) : null; });
    var lat = collect(iE, function (m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; });
    var elb = [];
    iP.forEach(function (i) {
      var m = M[i]; if (!m) return;
      if (m.elbowL != null) elb.push(m.elbowL);
      if (m.elbowR != null) elb.push(m.elbowR);
    });
    var pit = collect(iP, function (m) { return m ? m.pitch : null; });
    // 推水末 15% 的“腕点高于髋线”中位数：供 BF-PULL-002 标定 pullEndHip
    var hipEnd = (function () {
      if (iP.length < 3) return [];
      var pS = times[iP[0]], pE = times[iP[iP.length - 1]];
      if (!(pE > pS)) return [];
      var tail = iP.filter(function (i) { return times[i] >= pE - (pE - pS) * 0.15; });
      return collect(tail, function (m) {
        if (!m) return null;
        var a = m.hipWL, b = m.hipWR;
        if (a == null && b == null) return null;
        if (a == null) return b;
        if (b == null) return a;
        return Math.max(a, b);
      });
    })();
    var knee = collect(iX, function (m) {
      if (!m) return null;
      if (m.kneeL != null && m.kneeR != null) return Math.min(m.kneeL, m.kneeR);
      return m.kneeL != null ? m.kneeL : m.kneeR;
    });
    var above = collect(iR, function (m) {
      if (!m) return null;
      var a = m.depthL == null ? null : -m.depthL;
      var b = m.depthR == null ? null : -m.depthR;
      if (a == null && b == null) return null;
      if (a == null) return b;
      if (b == null) return a;
      return Math.max(a, b);
    });
    var asym = collect(iX, function (m) { return m && m.kneeL != null && m.kneeR != null ? Math.abs(m.kneeL - m.kneeR) : null; });
    var recElb = [];
    iR.forEach(function (i) {
      var m = M[i]; if (!m) return;
      if (m.elbowL != null && m.elbowR != null) recElb.push(Math.abs(m.elbowL - m.elbowR));
    });
    var allIdx = iE.concat(iP, iX, iR);
    var allPitch = collect(allIdx, function (m) { return m ? m.pitch : null; });

    if (dep.length >= 3) calib.stats.flyEntryDepth = pctOf(dep, 0.95);
    if (lat.length >= 3) calib.stats.flyEntryLat = pctOf(lat, 0.95);
    if (elb.length >= 3) calib.stats.flyPullElbowMin = pctOf(elb, 0.10);
    if (pit.length >= 3) calib.stats.flyPullPitch = pctOf(pit, 0.95);
    if (hipEnd.length) calib.stats.flyPullEndHip = medianVal(hipEnd);
    if (knee.length >= 3) calib.stats.flyExitKneeMin = pctOf(knee, 0.10);
    if (above.length >= 3) calib.stats.flyRecoverAbove = pctOf(above, 0.95);
    if (asym.length >= 3) calib.stats.flyAsym = pctOf(asym, 0.95);
    if (recElb.length >= 3) calib.stats.flyRecoverElbowDiff = pctOf(recElb, 0.95);
    if (allPitch.length >= 5) calib.stats.cyclePitchRange = Math.max.apply(null, allPitch) - Math.min.apply(null, allPitch);
    calib.frames = allPitch.length;
    calib.ok = calib.frames >= 3;
    return calib;
  }

  /** 自由泳 / 仰泳标准自身统计：六段 entry/catch/pull/push/exit/recovery，供阈值标定 */
  function computeSixStdCalib(std) {
    var res = std.result;
    var phases = std.phasesAnnot;
    var st = strokeOf(std);
    var calib = { ok: false, frames: 0, viewMode: std.viewMode || 'side', stroke: st, stats: {} };
    if (!res || !res.times || !phases) return calib;
    var ps = phasesOf(st);
    for (var pv = 0; pv < ps.length; pv++) {
      var p0 = phases[ps[pv].key];
      if (!p0 || !isFinite(p0.s) || !isFinite(p0.e) || p0.e <= p0.s) return calib;
    }
    var M = computeMetrics(res);
    var times = res.times;
    function idxOf(key) { return framesBetween(times, phases[key].s, phases[key].e); }
    function collect(idx, fn) {
      var arr = [];
      idx.forEach(function (i) { var v = fn(M[i], i); if (v != null && isFinite(v)) arr.push(v); });
      return arr;
    }
    function tail(idx, frac) {
      if (idx.length < 2) return idx.slice();
      var s = times[idx[0]], e = times[idx[idx.length - 1]];
      return idx.filter(function (i) { return times[i] >= e - (e - s) * frac; });
    }
    function maxDepth(m) {
      if (!m) return null;
      var a = m.depthL == null ? -9 : m.depthL, b = m.depthR == null ? -9 : m.depthR;
      return Math.max(a, b);
    }
    function minElbow(m) {
      if (!m) return null;
      if (m.elbowL != null && m.elbowR != null) return Math.min(m.elbowL, m.elbowR);
      return m.elbowL != null ? m.elbowL : m.elbowR;
    }
    function maxLat(m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; }
    function maxArmAng(m) {
      if (!m) return null;
      var a = m.armAngL, b = m.armAngR;
      if (a == null && b == null) return null;
      return a == null ? b : (b == null ? a : Math.max(a, b));
    }
    var iE = idxOf('entry'), iC = idxOf('catch'), iP = idxOf('pull'),
      iU = idxOf('push'), iX = idxOf('exit'), iR = idxOf('recovery');

    var entryLat = collect(iE, maxLat);
    if (entryLat.length >= 3) calib.stats.entryLat = pctOf(entryLat, 0.95);
    var entryElb = collect(iE, minElbow);
    if (entryElb.length >= 3) calib.stats.entryElbow = pctOf(entryElb, 0.05);
    var entryAng = collect(iE, maxArmAng);
    if (entryAng.length >= 3) calib.stats.entryArmAng = pctOf(entryAng, 0.95);
    var entryPit = collect(iE, function (m) { return m ? m.pitch : null; });
    if (entryPit.length >= 3) calib.stats.entryPitch = pctOf(entryPit, 0.95);

    // 抓水 0.15s 内肘角下降量（取最大下降）
    if (iC.length >= 3) {
      var drops = [];
      for (var ci = 0; ci < iC.length; ci++) {
        var ti = times[iC[ci]], cur = minElbow(M[iC[ci]]);
        if (cur == null) continue;
        var prev = null;
        for (var cj = ci; cj >= 0; cj--) {
          if (times[iC[cj]] < ti - 0.15) break;
          var vv = minElbow(M[iC[cj]]);
          if (vv != null && (prev == null || vv > prev)) prev = vv;
        }
        if (prev != null) drops.push(prev - cur);
      }
      if (drops.length >= 3) calib.stats.catchDrop = pctOf(drops, 0.90);
      var ct = tail(iC, 0.15);
      var cLat = collect(ct, maxLat);
      if (cLat.length >= 3) calib.stats.catchLat = pctOf(cLat, 0.95);
      var cElb = collect(ct, minElbow);
      if (cElb.length >= 3) calib.stats.catchElbowEnd = medianVal(cElb);
      var cDep = collect(ct, maxDepth);
      if (cDep.length >= 3) calib.stats.catchDepth = pctOf(cDep, 0.95);
    }

    var pElb = collect(iP, minElbow);
    if (pElb.length >= 3) calib.stats.pullElbow = pctOf(pElb, 0.10);
    var pDep = collect(iP, maxDepth);
    if (pDep.length >= 3) calib.stats.pullDepth = medianVal(pDep);

    var xElb = collect(iX, minElbow);
    if (xElb.length >= 3) { calib.stats.exitElbowMin = pctOf(xElb, 0.05); calib.stats.exitElbowMax = pctOf(xElb, 0.95); }
    var xPit = collect(iX, function (m) { return m ? m.pitch : null; });
    if (xPit.length >= 3) calib.stats.exitPitch = pctOf(xPit, 0.95);
    var xTilt = collect(iX, function (m) { return m ? m.shTilt : null; });
    if (xTilt.length >= 3) calib.stats.exitShoulder = pctOf(xTilt, 0.95);

    var rElb = collect(iR, minElbow);
    if (rElb.length >= 3) calib.stats.recoveryElbow = pctOf(rElb, 0.10);
    var rLat = collect(iR, maxLat);
    if (rLat.length >= 3) calib.stats.recoveryLat = pctOf(rLat, 0.95);

    var allIdx = iE.concat(iC, iP, iU, iX, iR);
    var asym = collect(allIdx, function (m) {
      if (!m || m.fwdL == null || m.fwdR == null) return null;
      return Math.abs(m.fwdL - m.fwdR);
    });
    if (asym.length >= 5) calib.stats.cycleAsym = pctOf(asym, 0.95);
    var allPitch = collect(allIdx, function (m) { return m ? m.pitch : null; });
    if (allPitch.length >= 5) calib.stats.cyclePitchRange = Math.max.apply(null, allPitch) - Math.min.apply(null, allPitch);

    var cyc = phases.recovery.e - phases.entry.s;
    if (cyc > 0.2) {
      calib.stats.cycleFreq = 60 / cyc;
      calib.stats.pushRatio = (phases.push.e - phases.push.s) / cyc;
    }
    calib.frames = allPitch.length;
    calib.ok = calib.frames >= 3;
    return calib;
  }

  /** 蛙泳阈值三层：标准动作标定值 → 《蛙泳阶段配置表》→ 内置初值；返回值带来源标记 */
  function deriveThresholds(std) {
    var st = std && std.stdCalib && std.stdCalib.stats ? std.stdCalib.stats : {};
    // 配置表整表生效才用它；表未加载 / 校验失败时整表回退内置初值，不逐字段混合
    var cfg = (PHASE_CFG.strokes.breast.ok && BREAST_CFG_TH.ok) ? BREAST_CFG_TH.cfg : null;
    function mk(calVal, key, fallback, lo, hi, text) {
      if (calVal != null && isFinite(calVal)) {
        var cv = clampNum(calVal, lo, hi);
        return { v: cv, cal: true, cfg: false, src: 'std', text: text(cv) };
      }
      var c = cfg ? cfg[key] : null;
      if (c != null && isFinite(c)) {
        var cc = clampNum(c, lo, hi);
        return { v: cc, cal: false, cfg: true, src: 'cfg', text: text(cc) };
      }
      return { v: fallback, cal: false, cfg: false, src: 'init', text: text(fallback) + '（初值，未标定）' };
    }
    return {
      glide: mk(st.glideRatio != null ? st.glideRatio * 0.60 : null, 'glide', 12, 5, 20, function (v) { return '滑行占比 < ' + v.toFixed(0) + '%'; }),
      outLat: mk(st.outWristLat != null ? st.outWristLat + 0.08 : null, 'outLat', 0.75, 0.50, 0.90, function (v) { return '腕横向位移 > ' + v.toFixed(2) + ' 肩宽'; }),
      outDepth: mk(st.outWristDepth != null ? st.outWristDepth + 0.08 : null, 'outDepth', 0.55, 0.25, 0.60, function (v) { return '腕低于肩 > ' + v.toFixed(2) + ' 肩宽'; }),
      outElbow: mk(st.outElbowMin != null ? st.outElbowMin - 8 : null, 'outElbow', 85, 70, 95, function (v) { return '外划肘角 < ' + v.toFixed(0) + '°'; }),
      inReach: mk(st.inReach != null ? st.inReach - 0.12 : null, 'inReach', 0.35, 0.02, 0.40, function (v) { return '收手末前伸 < ' + v.toFixed(2) + ' 肩宽'; }),
      inPitch: mk(st.inPitchPeak != null ? st.inPitchPeak + 5 : null, 'inPitch', 35, 25, 40, function (v) { return '躯干俯仰峰值 > ' + v.toFixed(0) + '°'; }),
      kickKnee: mk(st.kickKneeMin != null ? st.kickKneeMin - 8 : null, 'kickKnee', 40, 20, 45, function (v) { return '最小膝角 < ' + v.toFixed(0) + '°'; }),
      kickAsym: mk(st.kickAsym != null ? st.kickAsym + 5 : null, 'kickAsym', 12, 8, 14, function (v) { return '左右膝角差 > ' + v.toFixed(0) + '°'; }),
      cyclePitch: mk(st.cyclePitchRange != null ? st.cyclePitchRange + 6 : null, 'cyclePitch', 25, 12, 28, function (v) { return '周期俯仰峰谷差 > ' + v.toFixed(0) + '°'; })
    };
  }

  /** 蝶泳阈值：优先用标准自身统计标定，缺失回退《规范 v1.0》初值（draft / shadow） */
  function deriveFlyThresholds(std) {
    var st = std && std.stdCalib && std.stdCalib.stats ? std.stdCalib.stats : {};
    function mk(calVal, fallback, lo, hi, text) {
      if (calVal != null && isFinite(calVal)) {
        var cv = clampNum(calVal, lo, hi);
        return { v: cv, cal: true, text: text(cv) };
      }
      return { v: fallback, cal: false, text: text(fallback) + '（初值，未标定）' };
    }
    return {
      entryDepth: mk(st.flyEntryDepth != null ? st.flyEntryDepth + 0.10 : null, 0.45, 0.25, 0.80, function (v) { return '入水腕低于肩 > ' + v.toFixed(2) + ' 肩宽'; }),
      entryShallow: mk(st.flyEntryDepth != null ? Math.max(0.01, st.flyEntryDepth - 0.10) : null, 0.03, 0.01, 0.10, function (v) { return '入水腕低于肩 < ' + v.toFixed(2) + ' 肩宽'; }),
      entryLat: mk(st.flyEntryLat != null ? st.flyEntryLat + 0.10 : null, 0.95, 0.60, 1.20, function (v) { return '腕横向位移 > ' + v.toFixed(2) + ' 肩宽'; }),
      pullElbow: mk(st.flyPullElbowMin != null ? st.flyPullElbowMin + 10 : null, 140, 110, 160, function (v) { return '抱水最小肘角 > ' + v.toFixed(0) + '°'; }),
      pullPitch: mk(st.flyPullPitch != null ? st.flyPullPitch + 5 : null, 40, 30, 50, function (v) { return '躯干俯仰峰值 > ' + v.toFixed(0) + '°'; }),
      pullEndHip: mk(st.flyPullEndHip != null ? st.flyPullEndHip + 0.10 : null, 0.25, 0.10, 0.40, function (v) { return '腕点高于髋线 > ' + v.toFixed(2) + ' 躯干长'; }),
      pullTiming: FLY_CFG_TH.pullTiming,
      exitKnee: mk(st.flyExitKneeMin != null ? st.flyExitKneeMin - 8 : null, 110, 90, 130, function (v) { return '下打最小膝角 < ' + v.toFixed(0) + '°'; }),
      kickOffset: FLY_CFG_TH.kickOffset,
      legGap: FLY_CFG_TH.legGap,
      kneeDiff: FLY_CFG_TH.kneeDiff,
      recoverAbove: mk(st.flyRecoverAbove != null ? st.flyRecoverAbove + 0.10 : null, 0.60, 0.35, 0.85, function (v) { return '移臂腕高于肩 > ' + v.toFixed(2) + ' 肩宽'; }),
      asymElbow: mk(st.flyRecoverElbowDiff != null ? st.flyRecoverElbowDiff + 5 : null, 15, 10, 20, function (v) { return '左右肘角差 > ' + v.toFixed(0) + '°'; }),
      cyclePitch: mk(st.cyclePitchRange != null ? st.cyclePitchRange + 6 : null, 35, 22, 45, function (v) { return '周期俯仰峰谷差 > ' + v.toFixed(0) + '°'; })
    };
  }

  /** 自由泳 / 仰泳阈值：优先取标准自身统计标定；无统计时回退《阶段配置表》阈值；表内无对应列回退规范初值 */
  function deriveSixThresholds(std) {
    var st = strokeOf(std) === 'back' ? 'back' : 'free';
    var ms = std && std.stdCalib && std.stdCalib.stats ? std.stdCalib.stats : {};
    var cfg = (SIX_CFG[st] && SIX_CFG[st].cfg) || {};
    function cell(phase, key) {
      if (!phase || !key) return null;
      var row = cfg[phase];
      var v = row && row[key];
      return v != null && isFinite(v) ? v : null;
    }
    function mkCfg(phase, key, def, lo, hi, text) {
      var c = cell(phase, key);
      var v = c == null ? def : clampNum(c, lo, hi);
      return {
        v: v, cfg: c != null, cal: false,
        text: text(v) + (c == null ? '（初值，未标定）' : '')
      };
    }
    function mkCal(val, lo, hi, text) {
      if (val == null || !isFinite(val)) return null;
      var v = clampNum(val, lo, hi);
      return { v: v, cfg: false, cal: true, text: text(v) };
    }
    function f2(v) { return v.toFixed(2); }
    var pushRatio = mkCal(ms.pushRatio != null ? ms.pushRatio * 0.75 : null, 0.08, 0.30,
      function (v) { return '推水占比 < ' + (v * 100).toFixed(0) + '%'; }) ||
      mkCfg('push', null, 0.15, 0.08, 0.30, function (v) { return '推水占比 < ' + (v * 100).toFixed(0) + '%'; });
    var cycleFreq = mkCal(ms.cycleFreq, 1, 200, function (v) { return '划频偏离标准 > 25%（标准 ' + v.toFixed(1) + ' 次/分）'; });

    if (st === 'free') {
      return {
        entryLat: mkCfg('entry', 'outGap', 0.45, 0.10, 0.90, function (v) { return '入水点横向 > ' + f2(v) + ' 肩宽'; }),
        entryMid: mkCfg('entry', null, 0.25, 0.05, 0.60, function (v) { return '入水越过中线 > ' + f2(v) + ' 肩宽'; }),
        entrySteep: mkCfg('entry', 'upright', 60, 20, 100, function (v) { return '入水角 > ' + v.toFixed(0) + '°'; }),
        catchDrop: mkCfg('catch', 'release', 8, 1, 40, function (v) { return '抓水 0.15s 肘角下降 < ' + v.toFixed(0) + '°'; }),
        catchLat: mkCfg('catch', 'outGap', 0.50, 0.10, 0.90, function (v) { return '抓水末横向偏移 > ' + f2(v) + ' 肩宽'; }),
        pullElbow: mkCfg('pull', 'inBend', 140, 90, 175, function (v) { return '抱水最小肘角 > ' + v.toFixed(0) + '°'; }),
        pullShallow: mkCfg('pull', 'glideGap', 0.20, 0.02, 0.40, function (v) { return '抱水腕点低于肩 < ' + f2(v) + ' 肩宽'; }),
        pushEnd: mkCfg('push', 'outGap', 0.10, 0.01, 0.50, function (v) { return '推水末手未过髋 > ' + f2(v) + ' 肩宽'; }),
        pushRatio: pushRatio,
        exitElbowHi: mkCfg('exit', 'glideArm', 150, 90, 180, function (v) { return '出水肘角 > ' + v.toFixed(0) + '°'; }),
        exitElbowLo: mkCfg('exit', 'inBend', 80, 30, 150, function (v) { return '出水肘角 < ' + v.toFixed(0) + '°'; }),
        exitPitch: mkCfg('exit', 'upright', 55, 20, 90, function (v) { return '出水体侧转 > ' + v.toFixed(0) + '°'; }),
        exitShoulder: mkCfg('exit', 'glideGap', 0.40, 0.05, 0.90, function (v) { return '出水肩高差 > ' + f2(v) + ' 肩宽'; }),
        recoveryElbow: mkCfg('recovery', 'inBend', 100, 40, 150, function (v) { return '移臂肘角 < ' + v.toFixed(0) + '°'; }),
        recoveryLat: mkCfg('recovery', 'outGap', 0.60, 0.10, 1.20, function (v) { return '移臂最高点横向偏移 > ' + f2(v) + ' 肩宽'; }),
        cycleAsym: mkCfg(null, null, 0.20, 0.05, 0.60, function (v) { return '左右划水差 > ' + f2(v) + ' 肩宽'; }),
        cycleFreq: cycleFreq
      };
    }

    return {
      entryLat: mkCfg('entry', 'outGap', 0.25, 0.05, 0.60, function (v) { return '入水点横向 > ' + f2(v) + ' 肩宽'; }),
      entryElbow: mkCfg('entry', 'glideArm', 150, 90, 180, function (v) { return '入水肘角 < ' + v.toFixed(0) + '°'; }),
      entryPitch: mkCfg('entry', 'upright', 15, 5, 45, function (v) { return '躯干与水面夹角 > ' + v.toFixed(0) + '°'; }),
      catchDrop: mkCfg('catch', 'release', 5, 1, 30, function (v) { return '抓水 0.15s 肘角下降 < ' + v.toFixed(0) + '°'; }),
      catchElbowEnd: mkCfg('catch', 'glideArm', 160, 90, 180, function (v) { return '抓水末肘角 > ' + v.toFixed(0) + '°'; }),
      catchDepth: mkCfg('catch', 'glideGap', 0.25, 0.02, 0.60, function (v) { return '抓水腕点下压 > ' + f2(v) + ' 肩宽'; }),
      pullLat: mkCfg('pull', 'outGap', 0.65, 0.10, 1.20, function (v) { return '抱水横向偏移 > ' + f2(v) + ' 肩宽'; }),
      pullShallow: mkCfg('pull', 'glideGap', 0.15, 0.02, 0.40, function (v) { return '抱水腕点低于肩 < ' + f2(v) + ' 肩宽'; }),
      pushEnd: mkCfg('push', 'outGap', 0.10, 0.01, 0.50, function (v) { return '推水末手未至体侧 > ' + f2(v) + ' 肩宽'; }),
      exitElbowHi: mkCfg('exit', 'glideArm', 160, 90, 180, function (v) { return '出水肘角 > ' + v.toFixed(0) + '°'; }),
      exitElbowLo: mkCfg('exit', 'inBend', 100, 30, 150, function (v) { return '出水肘角 < ' + v.toFixed(0) + '°'; }),
      exitShoulder: mkCfg('exit', 'glideGap', 0.35, 0.05, 0.90, function (v) { return '出水左右肩高差 > ' + f2(v) + ' 肩宽'; }),
      recoveryElbow: mkCfg('recovery', 'inBend', 120, 40, 160, function (v) { return '移臂肘角 < ' + v.toFixed(0) + '°'; }),
      recoveryLat: mkCfg('recovery', 'outGap', 0.55, 0.10, 1.20, function (v) { return '移臂最高点横向偏移 > ' + f2(v) + ' 肩宽'; }),
      recoveryMid: mkCfg('recovery', null, 0.10, 0.03, 0.40, function (v) { return '移臂越过中线 > ' + f2(v) + ' 肩宽'; }),
      cycleAsym: mkCfg(null, null, 0.20, 0.05, 0.60, function (v) { return '左右划水差 > ' + f2(v) + ' 肩宽'; }),
      cycleFreq: cycleFreq
    };
  }

  function buildCycles(segs) {
    var cycles = [];
    var cur = null;
    for (var i = 0; i < segs.length; i++) {
      var sg = segs[i];
      if (sg.phase === 1) {
        if (cur && cur.segs.length) cycles.push(cur);
        cur = { segs: [sg], startT: sg.startT, endT: sg.endT };
      } else {
        if (!cur) cur = { segs: [], startT: sg.startT, endT: sg.endT };
        cur.segs.push(sg);
        cur.endT = sg.endT;
      }
    }
    if (cur && cur.segs.length) cycles.push(cur);
    return cycles.map(function (c) {
      var phases = {};
      c.segs.forEach(function (s) { phases[s.phase] = 1; });
      c.dur = c.endT - c.startT;
      c.valid = Object.keys(phases).length >= 3 && c.dur >= 0.5;
      c.phases = phases;
      return c;
    });
  }

  function runFlags(times, flags, minDur) {
    var runs = [];
    var i = 0;
    while (i < flags.length) {
      if (!flags[i]) { i++; continue; }
      var j = i;
      while (j + 1 < flags.length && flags[j + 1]) j++;
      var dur = times[j] - times[i] + (j > i ? (times[i + 1] - times[i]) : 0.1);
      if (dur >= minDur - 0.001) runs.push({ i0: i, i1: j, dur: dur });
      i = j + 1;
    }
    return runs;
  }

  // ---------------------------------------------------------------- 自动判视角（实验性）
  /* 判据（2D 关键点 + 已有水面边缘）：
   *  1) 介质：检测到水面线 → 水上机位；检测不到 → 水下（弱置信，保守）
   *  2) 朝向：肩宽 / 躯干比 r 的中位数
   *       r < 0.45  → 斜侧（身体侧向，肩部沿视线压缩）
   *       r > 0.95  → 正前 / 正后（躯干沿视线压缩）；16 个面部点中可见 ≥ 2 判正前，否则正后
   *       其余      → 正顶 / 正底（俯视/仰视，沿身体轴），按介质落到水上正顶 / 水下正底
   * 置信度 = 0.5 × 朝向主票占比 + 0.3 × 介质置信 + 0.2 × 有效帧覆盖率。
   * 低于 VIEW_CONF_MIN 视同判不出：不参与判错。
   * V0.282：面部只保留 16 点（双眼 12 + 内唇 4），可见数门槛按比例从 8/68 折算为 2/16；
   * 眉、鼻、下颌、外唇等点位不再参与，正前/正后判别可靠性下降（页面与版本说明已注明）。 */
  function facePtCount(k) {
    var n = 0;
    for (var i = FACE_BASE; i < FACE_BASE + FACE_KEEP_IBUG.length; i++) if (k[i * 3 + 2] > 0.3) n++;
    return n;
  }

  // ---------------------------------------------------------------- 口部提示（V0.355）
  /* 只读取已入库的面部点，不新增模型、不改 IndexedDB 布局、不参与判错。
   * 单帧口径：内唇上下中点距离 / 双眼外眼角距离；任一内唇点或眼角点置信度不足、
   * 或脸太小（远机位）时该帧直接无效——不猜、不插值补点。 */

  /** 单帧单人的口部样本；面部点不达标返回 null，远机位返回 near=false 的样本 */
  function mouthSample(k, srcW, srcH) {
    if (!k || !srcW || !srcH) return null;
    if (k.length < (FACE_BASE + FACE_KEEP_IBUG.length) * 3) return null;
    var ids = [MOUTH_EYES[0], MOUTH_EYES[1], MOUTH_CORNERS[0], MOUTH_CORNERS[1], MOUTH_UPPER, MOUTH_LOWER];
    var sMin = 1;
    for (var i = 0; i < ids.length; i++) {
      var s = k[ids[i] * 3 + 2];
      if (!(s >= MOUTH_SCORE_MIN)) return null;
      if (s < sMin) sMin = s;
    }
    var p = function (idx) { return [k[idx * 3] * srcW, k[idx * 3 + 1] * srcH]; };
    var e0 = p(MOUTH_EYES[0]), e1 = p(MOUTH_EYES[1]);
    var eye = Math.sqrt((e1[0] - e0[0]) * (e1[0] - e0[0]) + (e1[1] - e0[1]) * (e1[1] - e0[1]));
    if (!(eye > 0)) return null;
    var c0 = p(MOUTH_CORNERS[0]), c1 = p(MOUTH_CORNERS[1]);
    var up = p(MOUTH_UPPER), dn = p(MOUTH_LOWER);
    var wx = c1[0] - c0[0], wy = c1[1] - c0[1];
    var mouthW = Math.sqrt(wx * wx + wy * wy);
    if (!(mouthW > 0)) return null;
    // 以两内眼角连线为轴，取上/下唇点在该轴法向上的投影差：随头部转动一起旋转，不依赖画面方向
    var nx = -wy / mouthW, ny = wx / mouthW;
    var openPx = Math.abs((up[0] - dn[0]) * nx + (up[1] - dn[1]) * ny);
    var nearPx = Math.max(MOUTH_FACE_MIN_PX, srcW * MOUTH_FACE_MIN_RATIO);
    var near = eye >= nearPx;
    return {
      mx: ((c0[0] + c1[0] + up[0] + dn[0]) / 4) / srcW,
      my: ((c0[1] + c1[1] + up[1] + dn[1]) / 4) / srcH,
      facePx: eye,
      nearPx: nearPx,
      near: near,
      ratio: openPx / mouthW,
      score: sMin,
      open: near && openPx / mouthW >= MOUTH_OPEN_RATIO
    };
  }

  /** 全片张口区间：逐帧真实推理结果，丢点帧即中断；不做插值、不做跨帧补救。
   *  结果按 item 缓存（仅内存），不改入库结构。 */
  function mouthTrackOf(item) {
    var res = item && item.result;
    if (!res || !res.boxes || !res.count) return null;
    var key = (res.srcW || 0) + 'x' + (res.srcH || 0) + ':' + res.count;
    if (item._mouth && item._mouth.key === key) return item._mouth;
    var count = res.count;
    var times = res.times && res.times.length === count ? res.times : null;
    var fps = res.fps || 30;
    var tr = {
      key: key, count: count,
      open: new Uint8Array(count),
      mx: new Float32Array(count),
      my: new Float32Array(count),
      face: new Float32Array(count),
      intervals: [],
      valid: 0, near: 0, openFrames: 0,
      nearPx: Math.max(MOUTH_FACE_MIN_PX, (res.srcW || 0) * MOUTH_FACE_MIN_RATIO)
    };
    var lastOpen = -2, cur = null;
    for (var i = 0; i < count; i++) {
      var list = frameBoxes(res, i);
      var best = null;
      for (var bi = 0; bi < list.length; bi++) {
        var sp = mouthSample(list[bi].k, res.srcW, res.srcH);
        if (sp && (!best || sp.facePx > best.facePx)) best = sp;
      }
      if (!best) { lastOpen = -2; cur = null; continue; }
      tr.valid++;
      if (best.near) tr.near++;
      tr.mx[i] = best.mx; tr.my[i] = best.my; tr.face[i] = best.facePx;
      if (!best.open) { lastOpen = -2; cur = null; continue; }
      tr.open[i] = 1;
      tr.openFrames++;
      var tt = times ? times[i] : i / fps;
      if (cur && i === lastOpen + 1) {
        cur.e = tt;
        cur.i1 = i;
      } else {
        cur = { s: tt, e: tt, i0: i, i1: i };
        tr.intervals.push(cur);
      }
      lastOpen = i;
    }
    tr.intervals = tr.intervals.filter(function (iv) {
      return (iv.e - iv.s) >= MOUTH_MIN_SEC - 1e-6;
    });
    item._mouth = tr;
    return tr;
  }

  /** 当前时刻是否落在已确认的张口区间内；只用最近的真实推理帧，不插值 */
  function mouthAtTime(item, t) {
    var tr = mouthTrackOf(item);
    if (!tr) return null;
    var idx = frameIndexAt(item.result, t);
    if (!tr.open[idx]) return null;
    for (var i = 0; i < tr.intervals.length; i++) {
      var iv = tr.intervals[i];
      if (idx >= iv.i0 && idx <= iv.i1) {
        return { mx: tr.mx[idx], my: tr.my[idx], facePx: tr.face[idx] };
      }
    }
    return null;
  }

  function mouthRangeText(iv) {
    return iv.s.toFixed(2) + '–' + iv.e.toFixed(2) + ' 秒张口';
  }

  function mouthBandsHtml(tr, dur) {
    if (!tr || !tr.intervals.length || !(dur > 0)) return '';
    var html = '';
    for (var i = 0; i < tr.intervals.length; i++) {
      var iv = tr.intervals[i];
      var l = Math.max(0, Math.min(100, iv.s / dur * 100));
      var wd = Math.max(0.5, Math.min(100 - l, (iv.e - iv.s) / dur * 100));
      html += '<i class="mouth-seg" data-mt="' + iv.s.toFixed(3) + '" style="left:' +
        l.toFixed(3) + '%;width:' + wd.toFixed(3) + '%" title="' + mouthRangeText(iv) + '"></i>';
    }
    return html;
  }

  function mouthNoteText(tr, srcW) {
    var gate = '仅在近景（眼距 ≥ ' + Math.round(Math.max(MOUTH_FACE_MIN_PX, (srcW || 0) * MOUTH_FACE_MIN_RATIO)) +
      ' px）且 6 个面部点置信度 ≥ ' + MOUTH_SCORE_MIN.toFixed(2) + ' 时判定；远机位/遮挡不显示，不做插值补点。';
    if (!tr || !tr.valid) return '本视频没有可用的面部点（遮挡或面部不可见），口部提示不可用。' + gate;
    if (!tr.near) return '面部太小（远机位）：眼距低于近景门槛，口部提示不显示。' + gate;
    if (!tr.intervals.length) return '近景面部已检出，但没有达到张口阈值的连续片段。' + gate;
    return '共 ' + tr.intervals.length + ' 段张口；点击色块跳到该段起点。' + gate;
  }

  function mouthDurationOf(item) {
    if (item && item.duration > 0) return item.duration;
    var res = item && item.result;
    if (res && res.times && res.count) return res.times[res.count - 1];
    return 0;
  }

  function renderMouthPanel(item) {
    if (!mouthPanel) return;
    if (!item || item.sport || !item.mouthOn) { mouthPanel.hidden = true; return; }
    var tr = mouthTrackOf(item);
    var dur = mouthDurationOf(item);
    mouthPanel.hidden = false;
    mouthTrack.innerHTML = mouthBandsHtml(tr, dur);
    mouthEnd.textContent = dur > 0 ? dur.toFixed(1) + 's' : '';
    mouthNote.textContent = mouthNoteText(tr, item.result ? item.result.srcW : 0);
  }

  function renderStdMouthPanel(std) {
    if (!stdMouthPanel) return;
    if (!std || !std.mouthOn) { stdMouthPanel.hidden = true; return; }
    var tr = mouthTrackOf(std);
    var dur = mouthDurationOf(std);
    stdMouthPanel.hidden = false;
    stdMouthTrack.innerHTML = mouthBandsHtml(tr, dur);
    stdMouthEnd.textContent = dur > 0 ? dur.toFixed(1) + 's' : '';
    stdMouthNote.textContent = mouthNoteText(tr, std.result ? std.result.srcW : 0);
  }

  /** 画在嘴部附近的轻量标记：不改变画面其他元素，不参与任何判定 */
  function drawMouthMarker(c, w, h, s, srcW) {
    if (!s) return;
    var scale = srcW ? w / srcW : 1;
    var rx = Math.max(8, s.facePx * scale * 0.19);
    var x = s.mx * w, y = s.my * h;
    c.save();
    c.lineJoin = 'round';
    c.strokeStyle = 'rgba(255,255,255,.92)';
    c.lineWidth = Math.max(4, Math.min(w, h) * 0.008);
    c.beginPath();
    c.ellipse(x, y, rx * 1.35, rx * 0.72, 0, 0, Math.PI * 2);
    c.stroke();
    c.strokeStyle = MOUTH_COLOR;
    c.lineWidth = Math.max(2, Math.min(w, h) * 0.0045);
    c.beginPath();
    c.ellipse(x, y, rx * 1.35, rx * 0.72, 0, 0, Math.PI * 2);
    c.stroke();
    var fs = Math.max(11, Math.round(Math.min(w, h) * 0.024));
    c.font = '600 ' + fs + 'px system-ui, -apple-system, sans-serif';
    var text = '张口';
    var tw = c.measureText(text).width;
    var bw = tw + fs * 1.1, bh = fs * 1.7;
    var bx = Math.min(w - bw - 4, Math.max(4, x - bw / 2));
    var by = Math.max(4, y - rx * 0.8 - bh - 6);
    c.fillStyle = 'rgba(18,181,165,.94)';
    c.beginPath();
    if (c.roundRect) c.roundRect(bx, by, bw, bh, bh * 0.35);
    else c.rect(bx, by, bw, bh);
    c.fill();
    c.fillStyle = '#fff';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
    c.restore();
  }

  /** 课评面板的「换气/口部提示」：只列现象与时间，不写原因、不影响分数 */
  function renderMouthHint(item) {
    if (!item || item.sport) return '';
    var tr = mouthTrackOf(item);
    var body = '';
    if (tr && tr.intervals.length) {
      body = '<div class="mouth-hint-row">';
      for (var i = 0; i < tr.intervals.length; i++) {
        var iv = tr.intervals[i];
        body += '<span class="mouth-chip" data-mt="' + iv.s.toFixed(3) + '" title="点击跳到该段起点">' +
          '<b>' + iv.s.toFixed(2) + '–' + iv.e.toFixed(2) + '</b> 秒张口</span>';
      }
      body += '</div>';
    } else {
      body = '<p class="mouth-hint-empty">' + escapeHtml(mouthNoteText(tr, item.result ? item.result.srcW : 0)) + '</p>';
    }
    return '<div class="mouth-hint">' +
      '<div class="mouth-hint-head"><span class="mouth-hint-title">换气/口部提示</span>' +
      '<span class="mouth-hint-tag">仅描述现象 · 不参与评分与判错</span></div>' +
      body +
      '<p class="mouth-hint-note">只列出面部可见时的张口区间；不推断原因，不影响分数与判错结论。</p>' +
      '</div>';
  }


  function classifyView(res) {
    var out = {
      key: '', conf: 0, unknown: true, version: VIEW_VERSION,
      orient: '', medium: '', frames: 0, valid: 0,
      scores: { rMed: null, faceMed: null, waterOk: false, support: 0, validRatio: 0 }
    };
    if (!res || !res.boxes || !res.boxes.length) return out;
    var AS = res.srcW && res.srcH ? res.srcW / res.srcH : 1;
    var rs = [], faces = [], votes = { oblique: 0, frontal: 0, axis: 0 };
    for (var i = 0; i < res.boxes.length; i++) {
      var list = res.boxes[i];
      if (!list || !list.length) continue;
      var best = null, bestArea = 0;
      for (var bi = 0; bi < list.length; bi++) {
        var b = list[bi];
        if (!b || !b.k || b.k.length < FACE_BASE * 3) continue;
        var area = (b.w || 0) * (b.h || 0);
        if (area >= bestArea) { bestArea = area; best = b; }
      }
      if (!best) continue;
      var k = best.k;
      function P(idx) {
        var s = k[idx * 3 + 2];
        return s > 0.25 ? { x: k[idx * 3] * AS, y: k[idx * 3 + 1] } : null;
      }
      var shL = P(5), shR = P(6), hiL = P(11), hiR = P(12);
      if (!shL || !shR || !hiL || !hiR) continue;
      var shW = Math.hypot(shL.x - shR.x, shL.y - shR.y);
      var torso = Math.hypot((shL.x + shR.x - hiL.x - hiR.x) / 2, (shL.y + shR.y - hiL.y - hiR.y) / 2);
      if (!(torso > 1e-4)) continue;
      var r = shW / torso;
      if (!isFinite(r) || r <= 0) continue;
      rs.push(r);
      faces.push(facePtCount(k));
      out.valid++;
      if (r < 0.45) votes.oblique++;
      else if (r > 0.95) votes.frontal++;
      else votes.axis++;
    }
    out.frames = res.count || res.boxes.length;
    var total = out.frames || 1;
    out.scores.validRatio = out.valid / total;
    if (!rs.length) return out;

    var rMed = medianVal(rs);
    var faceMed = medianVal(faces);
    out.scores.rMed = Math.round(rMed * 1000) / 1000;
    out.scores.faceMed = faceMed;

    var water = autoDetectWater(res);
    out.scores.waterOk = !!(water && water.ok);
    out.scores.support = water && water.metrics && isFinite(water.metrics.support)
      ? Math.round(water.metrics.support * 100) / 100 : 0;
    var medium = out.scores.waterOk ? 'above' : 'under';
    var medConf = out.scores.waterOk ? clampNum(0.45 + out.scores.support * 0.5, 0, 1) : 0.42;

    var orient;
    if (rMed < 0.45) orient = 'oblique';
    else if (rMed > 0.95) orient = faceMed >= 2 ? 'front' : 'back';
    else orient = (medium === 'above') ? 'top' : 'bottom';
    var vote = orient === 'oblique' ? votes.oblique
      : (orient === 'front' || orient === 'back' ? votes.frontal : votes.axis);
    var share = out.valid ? vote / out.valid : 0;
    var key; // 正顶只对应水上、正底只对应水下
    if (orient === 'top') key = 'above-top';
    else if (orient === 'bottom') key = 'under-bottom';
    else key = medium + '-' + orient;
    if (!viewMeta(key)) return out;

    var conf = 0.5 * share + 0.3 * medConf + 0.2 * Math.min(1, out.scores.validRatio / 0.6);
    out.key = key;
    out.medium = medium;
    out.orient = orient;
    out.conf = Math.round(clampNum(conf, 0, 0.98) * 100) / 100;
    out.unknown = out.conf < VIEW_CONF_MIN;
    return out;
  }

  /** 懒计算并按 VIEW_VERSION 失效；只有识别结果可用时才落库 */
  function ensureAutoView(item) {
    if (!item || !item.result) return null;
    var av = item.autoView;
    if (av && av.version === VIEW_VERSION) return av;
    av = classifyView(item.result);
    item.autoView = av;
    if (item.file) persist(item);
    return av;
  }

  function judgeVideo(item, std) {
    var res = item.result;
    var th = deriveThresholds(std);
    var av = item.autoView || classifyView(res);
    // 待判视频以自动判定结果为准；旧记录/判不出时退回旧口径映射
    var itemViewKey = av && av.key && !av.unknown ? av.key : viewKeyOf(item);
    var stdViewKey = viewKeyOf(std);
    var view = viewClassOf(itemViewKey);
    var stdView = viewClassOf(stdViewKey);
    var out = {
      stdId: std.id, stdName: std.name, stdSavedAt: std.savedAt || 0,
      ranAt: Date.now(), viewMode: item.viewMode, stdView: std.viewMode,
      viewKey: itemViewKey, stdViewKey: stdViewKey, autoConf: av ? av.conf : null,
      entries: [], hits: [], notes: [],
      coverage: { supported: [], unsupported: ['BR-IN-003', 'BR-KICK-002'] }
    };
    var M = computeMetrics(res);
    var times = res.times || [];
    var segs = res.phases && res.phases.segments ? res.phases.segments : [];
    var cycles = buildCycles(segs).filter(function (c) { return c.valid; });

    // 全局可判性
    var torso = 0, validFrames = 0;
    var torsoVals = [];
    for (var fi = 0; fi < M.length; fi++) {
      if (M[fi] && M[fi].torsoFrac > 0) { torsoVals.push(M[fi].torsoFrac); validFrames++; }
    }
    var medTorso = medianVal(torsoVals);
    var globalReason = null;
    if (!times.length || !validFrames) {
      globalReason = '未检出人体：整段视频没有可用的人体关键点。';
    } else if (validFrames < Math.max(3, times.length * 0.2)) {
      globalReason = '未检出人体：仅 ' + validFrames + '/' + times.length + ' 帧有可用关键点，覆盖率不足 20%。';
    } else if (medTorso != null && medTorso < 0.03) {
      globalReason = '人体在画面中过小：躯干中位高度占画面 ' + (medTorso * 100).toFixed(1) + '%，低于 3% 下限。';
    } else if (!av || !av.key || av.unknown) {
      globalReason = '无法判断视角：自动判视角置信度' +
        (av && isFinite(av.conf) ? ' ' + Math.round(av.conf * 100) + '%' : '不足') +
        '，该视频不参与判错。';
    } else if (stdViewKey !== itemViewKey) {
      globalReason = '视角不一致：标准为「' + viewName(stdViewKey) + '」，待判为「' +
        viewName(itemViewKey) + '」，阈值不可比。';
    }
    torso = medTorso;

    function setEntry(id, status, reason, hitSegs, thresholdObj) {
      var d = ERR_DEFS[id];
      var e = { id: id, name: d.name, stage: d.stage, status: status, reason: reason || '', segments: hitSegs || [] };
      if (thresholdObj) { e.threshold = thresholdObj.text; e.calibrated = !!thresholdObj.cal; e.cfg = !!thresholdObj.cfg; }
      out.entries.push(e);
      if (status !== 'unsup') out.coverage.supported.push(id);
      if (status === 'hit') {
        (hitSegs || []).forEach(function (s) {
          out.hits.push({
            errorId: id, name: d.name, startT: s.startT, endT: s.endT,
            peakT: s.peakT, peakIdx: s.peakIdx, joints: d.joints,
            metrics: s.metrics || [], text: s.text || ''
          });
        });
      }
    }

    if (globalReason) {
      ERR_ORDER.forEach(function (id) {
        if (id === 'BR-IN-003' || id === 'BR-KICK-002') return;
        var d = ERR_DEFS[id];
        setEntry(id, 'na', globalReason, null, null);
      });
      setEntry('BR-IN-003', 'unsup', '暂不支持：V0.3 四段为顺序分段，没有“手脚重叠”区间可量；需重叠分段能力后再开放。', null, null);
      setEntry('BR-KICK-002', 'unsup', '暂不支持：指标字典缺少踝关节角/外翻角，现有 17 点只能间接推断，可信度低，不做结论。', null, null);
      out.summary = summarize(out);
      return out;
    }

    function segsOf(p) { return segs.filter(function (s) { return s.phase === p; }); }
    function frameAt(t) { return frameIndexAt(res, t); }
    function idxOfSeg(sg) { return framesBetween(times, sg.startT, sg.endT); }
    function avail(idx, getter) {
      var n = 0;
      idx.forEach(function (i) { if (getter(M[i]) != null) n++; });
      return idx.length ? n / idx.length : 0;
    }

    // BR-GLIDE-001 滑行不足
    (function () {
      var v = th.glide;
      if (!ruleViewAllows('BR-GLIDE-001', itemViewKey)) { setEntry('BR-GLIDE-001', 'na', ruleViewReason('BR-GLIDE-001', itemViewKey), null, v); return; }
      if (!cycles.length) { setEntry('BR-GLIDE-001', 'na', '未切出完整动作周期（至少 3 个阶段），无法计算滑行占比。', null, v); return; }
      var hits = [];
      cycles.forEach(function (cy) {
        var glideDur = 0;
        cy.segs.forEach(function (sg) { if (sg.phase === 1) glideDur += sg.endT - sg.startT; });
        var ratio = cy.dur > 0 ? glideDur / cy.dur * 100 : 0;
        if (ratio < v.v) {
          var gs = cy.segs.filter(function (sg) { return sg.phase === 1; })[0];
          var st = gs ? gs.startT : cy.startT;
          var en = gs ? gs.endT : Math.min(cy.endT, cy.startT + 0.6);
          var peakT = (st + en) / 2;
          hits.push({
            startT: st, endT: en, peakT: peakT, peakIdx: frameAt(peakT),
            metrics: [
              { label: '滑行占比', value: ratio.toFixed(1) + '%', threshold: v.v.toFixed(1) + '%' },
              { label: '偏差', value: (v.v - ratio).toFixed(1) + ' 个百分点' },
              { label: '周期时长', value: cy.dur.toFixed(2) + 's' }
            ],
            text: '滑行 ' + ratio.toFixed(1) + '%（阈值 ' + v.v.toFixed(0) + '%，差 ' + (v.v - ratio).toFixed(1) + ' 个百分点）'
          });
        }
      });
      setEntry('BR-GLIDE-001', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-OUT-001 划手过大
    (function () {
      var v = th.outLat;
      if (!ruleViewAllows('BR-OUT-001', itemViewKey)) { setEntry('BR-OUT-001', 'na', ruleViewReason('BR-OUT-001', itemViewKey) + '横向外展在该机位沿视线方向被压缩，规范只作辅助判据。', null, v); return; }
      var list = segsOf(2);
      if (!list.length) { setEntry('BR-OUT-001', 'na', '未切出外划（抱水与推水）阶段。', null, v); return; }
      var allIdx = [];
      list.forEach(function (sg) { allIdx = allIdx.concat(idxOfSeg(sg)); });
      if (avail(allIdx, function (m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; }) < 0.5) {
        setEntry('BR-OUT-001', 'na', '外划阶段手腕 / 肩关键点不可得（遮挡或置信度低），指标不可计算。', null, v);
        return;
      }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        if (!idx.length) return;
        var flags = idx.map(function (i) { var m = M[i]; return !!m && Math.max(m.latL || 0, m.latR || 0) > v.v; });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.2).forEach(function (r) {
          var peak = idx[r.i0], peakVal = 0;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]];
            var val = m ? Math.max(m.latL || 0, m.latR || 0) : 0;
            if (val > peakVal) { peakVal = val; peak = idx[q]; }
          }
          var st = times[idx[r.i0]], en = times[idx[r.i1]];
          hits.push({
            startT: st, endT: en, peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '腕横向位移', value: peakVal.toFixed(2) + ' 肩宽', threshold: v.v.toFixed(2) + ' 肩宽' },
              { label: '偏差', value: '+' + (peakVal - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肘、双腕' }
            ],
            text: '外划最宽 ' + peakVal.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，超出 ' + (peakVal - v.v).toFixed(2) + '）'
          });
        });
      });
      setEntry('BR-OUT-001', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-OUT-002 划水过深
    (function () {
      var v = th.outDepth;
      if (!ruleViewAllows('BR-OUT-002', itemViewKey)) { setEntry('BR-OUT-002', 'na', ruleViewReason('BR-OUT-002', itemViewKey), null, v); return; }
      var list = segsOf(2).concat(segsOf(3));
      if (!list.length) { setEntry('BR-OUT-002', 'na', '未切出外划 / 内划阶段。', null, v); return; }
      var allIdx = [];
      list.forEach(function (sg) { allIdx = allIdx.concat(idxOfSeg(sg)); });
      if (avail(allIdx, function (m) { return m ? Math.max(m.depthL == null ? -9 : m.depthL, m.depthR == null ? -9 : m.depthR) : null; }) < 0.5) {
        setEntry('BR-OUT-002', 'na', '外划 / 内划阶段手腕或肩关键点不可得，深度指标不可计算。', null, v);
        return;
      }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        if (!idx.length) return;
        var flags = idx.map(function (i) {
          var m = M[i];
          return !!m && Math.max(m.depthL == null ? -9 : m.depthL, m.depthR == null ? -9 : m.depthR) > v.v;
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.3).forEach(function (r) {
          var peak = idx[r.i0], peakVal = -9;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]];
            if (!m) continue;
            var val = Math.max(m.depthL == null ? -9 : m.depthL, m.depthR == null ? -9 : m.depthR);
            if (val > peakVal) { peakVal = val; peak = idx[q]; }
          }
          var mm = M[peak];
          var elbow = mm ? (mm.elbowL != null && mm.elbowR != null ? Math.min(mm.elbowL, mm.elbowR) : (mm.elbowL || mm.elbowR)) : null;
          var st = times[idx[r.i0]], en = times[idx[r.i1]];
          hits.push({
            startT: st, endT: en, peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '腕低于肩', value: peakVal.toFixed(2) + ' 肩宽', threshold: v.v.toFixed(2) + ' 肩宽' },
              { label: '偏差', value: '+' + (peakVal - v.v).toFixed(2) + ' 肩宽' },
              { label: '外划肘角', value: elbow != null ? Math.round(elbow) + '°' : '不可得' + '（阈值 ' + th.outElbow.text + '）' },
              { label: '涉及关节', value: '双肘、双腕' }
            ],
            text: '腕低于肩 ' + peakVal.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，超出 ' + (peakVal - v.v).toFixed(2) + '）'
          });
        });
      });
      setEntry('BR-OUT-002', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-IN-001 收手不伸
    (function () {
      var v = th.inReach;
      if (!ruleViewAllows('BR-IN-001', itemViewKey)) { setEntry('BR-IN-001', 'na', ruleViewReason('BR-IN-001', itemViewKey), null, v); return; }
      var list = segsOf(3);
      if (!list.length) { setEntry('BR-IN-001', 'na', '未切出收手收腿（内划）阶段。', null, v); return; }
      var hits = [];
      var okSeg = 0;
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        if (idx.length < 3) return;
        var inStart = times[idx[0]], inEnd = times[idx[idx.length - 1]];
        var tail = idx.filter(function (i) { return times[i] >= inEnd - (inEnd - inStart) * 0.15; });
        var vals = [];
        tail.forEach(function (i) {
          var m = M[i];
          if (!m) return;
          var a = m.fwdL, b = m.fwdR;
          var vv = a == null && b == null ? null : (a == null ? b : (b == null ? a : (a + b) / 2));
          if (vv != null) vals.push({ i: i, v: vv });
        });
        if (!vals.length) return;
        okSeg++;
        vals.sort(function (a, b) { return a.v - b.v; });
        var low = vals[0];
        if (low.v < v.v) {
          var st = Math.max(sg.startT, sg.endT - 0.3);
          hits.push({
            startT: st, endT: sg.endT, peakT: times[low.i], peakIdx: low.i,
            metrics: [
              { label: '收手末前伸', value: low.v.toFixed(2) + ' 肩宽', threshold: v.v.toFixed(2) + ' 肩宽' },
              { label: '偏差', value: '-' + (v.v - low.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双肘、双腕' }
            ],
            text: '收手末前伸 ' + low.v.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，差 ' + (v.v - low.v).toFixed(2) + '）'
          });
        }
      });
      if (!okSeg) { setEntry('BR-IN-001', 'na', '收手阶段手腕 / 肩关键点不可得，无法计算前伸位移。', null, v); return; }
      setEntry('BR-IN-001', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-IN-002 换气抬头过高
    (function () {
      var v = th.inPitch;
      if (!ruleViewAllows('BR-IN-002', itemViewKey)) { setEntry('BR-IN-002', 'na', ruleViewReason('BR-IN-002', itemViewKey) + '躯干俯仰角在该机位沿视线方向退化。', null, v); return; }
      var list = segsOf(3);
      if (!list.length) { setEntry('BR-IN-002', 'na', '未切出收手收腿（内划）阶段。', null, v); return; }
      var allIdx = [];
      list.forEach(function (sg) { allIdx = allIdx.concat(idxOfSeg(sg)); });
      if (avail(allIdx, function (m) { return m ? m.pitch : null; }) < 0.5) {
        setEntry('BR-IN-002', 'na', '收手阶段肩 / 髋关键点不可得，躯干俯仰角不可计算。', null, v); return;
      }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        var flags = idx.map(function (i) { var m = M[i]; return !!m && m.pitch > v.v; });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.2).forEach(function (r) {
          var peak = idx[r.i0], peakVal = 0;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]];
            if (m && m.pitch > peakVal) { peakVal = m.pitch; peak = idx[q]; }
          }
          hits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '躯干俯仰峰值', value: Math.round(peakVal) + '°', threshold: v.v.toFixed(0) + '°' },
              { label: '偏差', value: '+' + Math.round(peakVal - v.v) + '°' },
              { label: '涉及关节', value: '头、颈、双肩' }
            ],
            text: '躯干俯仰峰值 ' + Math.round(peakVal) + '°（阈值 ' + v.v.toFixed(0) + '°，超出 ' + Math.round(peakVal - v.v) + '°）'
          });
        });
      });
      setEntry('BR-IN-002', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-IN-003 暂不支持
    setEntry('BR-IN-003', 'unsup', '暂不支持：V0.3 四段为顺序分段，没有“手脚重叠”区间可量；需重叠分段能力后再开放。', null, null);

    // BR-KICK-001 收腿过大
    (function () {
      var v = th.kickKnee;
      if (!ruleViewAllows('BR-KICK-001', itemViewKey)) { setEntry('BR-KICK-001', 'na', ruleViewReason('BR-KICK-001', itemViewKey) + '双腿在该机位沿视线重叠，无法判断收膝角度。', null, v); return; }
      var list = segsOf(4);
      if (!list.length) { setEntry('BR-KICK-001', 'na', '未切出蹬夹与滑行（蹬夹腿）阶段。', null, v); return; }
      var allIdx = [];
      list.forEach(function (sg) { allIdx = allIdx.concat(idxOfSeg(sg)); });
      if (avail(allIdx, function (m) { return m ? m.kneeL : null; }) < 0.4 && avail(allIdx, function (m) { return m ? m.kneeR : null; }) < 0.4) {
        setEntry('BR-KICK-001', 'na', '蹬夹阶段膝关节关键点不可得，无法判断收膝角度。', null, v); return;
      }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        var flags = idx.map(function (i) {
          var m = M[i];
          if (!m) return false;
          var knee = m.kneeL != null && m.kneeR != null ? Math.min(m.kneeL, m.kneeR) : (m.kneeL != null ? m.kneeL : m.kneeR);
          var thigh = m.thighL != null && m.thighR != null ? Math.min(m.thighL, m.thighR) : (m.thighL != null ? m.thighL : m.thighR);
          return knee != null && knee < v.v && thigh != null && thigh < 90;
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.2).forEach(function (r) {
          var peak = idx[r.i0], peakVal = 999, thighVal = null;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]];
            if (!m) continue;
            var knee = m.kneeL != null && m.kneeR != null ? Math.min(m.kneeL, m.kneeR) : (m.kneeL != null ? m.kneeL : m.kneeR);
            var thigh = m.thighL != null && m.thighR != null ? Math.min(m.thighL, m.thighR) : (m.thighL != null ? m.thighL : m.thighR);
            if (knee != null && knee < peakVal) { peakVal = knee; peak = idx[q]; thighVal = thigh; }
          }
          hits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '最小膝角', value: Math.round(peakVal) + '°', threshold: v.v.toFixed(0) + '°' },
              { label: '偏差', value: '-' + Math.round(v.v - peakVal) + '°' },
              { label: '大腿与躯干', value: thighVal != null ? Math.round(thighVal) + '°' : '不可得' },
              { label: '涉及关节', value: '双髋、双膝、双踝' }
            ],
            text: '蹬夹最小膝角 ' + Math.round(peakVal) + '°（阈值 ' + v.v.toFixed(0) + '°，低于 ' + Math.round(v.v - peakVal) + '°）'
          });
        });
      });
      setEntry('BR-KICK-001', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-KICK-002 暂不支持
    setEntry('BR-KICK-002', 'unsup', '暂不支持：指标字典缺少踝关节角/外翻角，现有 17 点只能间接推断，可信度低，不做结论。', null, null);

    // BR-KICK-003 蹬腿不对称
    (function () {
      var v = th.kickAsym;
      if (!ruleViewAllows('BR-KICK-003', itemViewKey)) { setEntry('BR-KICK-003', 'na', ruleViewReason('BR-KICK-003', itemViewKey), null, v); return; }
      var list = segsOf(4);
      if (!list.length) { setEntry('BR-KICK-003', 'na', '未切出蹬夹与滑行（蹬夹腿）阶段。', null, v); return; }
      var allIdx = [];
      list.forEach(function (sg) { allIdx = allIdx.concat(idxOfSeg(sg)); });
      if (avail(allIdx, function (m) { return m && m.kneeL != null && m.kneeR != null ? 1 : null; }) < 0.5) {
        setEntry('BR-KICK-003', 'na', '蹬夹阶段左右膝关节关键点不同时可得，无法比较左右膝角差。', null, v); return;
      }
      if (view === 'bottom') out.notes.push('蹬腿不对称：池底机位按左右膝角差判定，只能看到角度差，无法区分左右腿的时间差。');
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOfSeg(sg);
        var flags = idx.map(function (i) {
          var m = M[i];
          return !!m && m.kneeL != null && m.kneeR != null && Math.abs(m.kneeL - m.kneeR) > v.v;
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.2).forEach(function (r) {
          var peak = idx[r.i0], peakVal = 0;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]];
            if (!m || m.kneeL == null || m.kneeR == null) continue;
            var d = Math.abs(m.kneeL - m.kneeR);
            if (d > peakVal) { peakVal = d; peak = idx[q]; }
          }
          var mm = M[peak];
          hits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '左右膝角差', value: Math.round(peakVal) + '°', threshold: v.v.toFixed(0) + '°' },
              { label: '偏差', value: '+' + Math.round(peakVal - v.v) + '°' },
              { label: '左 / 右膝角', value: mm && mm.kneeL != null && mm.kneeR != null ? Math.round(mm.kneeL) + '° / ' + Math.round(mm.kneeR) + '°' : '不可得' },
              { label: '涉及关节', value: '双膝、双踝' }
            ],
            text: '左右膝角差 ' + Math.round(peakVal) + '°（阈值 ' + v.v.toFixed(0) + '°，超出 ' + Math.round(peakVal - v.v) + '°）'
          });
        });
      });
      setEntry('BR-KICK-003', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    // BR-CYCLE-001 身体起伏过大
    (function () {
      var v = th.cyclePitch;
      if (!ruleViewAllows('BR-CYCLE-001', itemViewKey)) { setEntry('BR-CYCLE-001', 'na', ruleViewReason('BR-CYCLE-001', itemViewKey) + '躯干俯仰的周期起伏在该机位不可量。', null, v); return; }
      if (!cycles.length) { setEntry('BR-CYCLE-001', 'na', '未切出完整动作周期（至少 3 个阶段）。', null, v); return; }
      var hits = [];
      cycles.forEach(function (cy) {
        var idx = framesBetween(times, cy.startT, cy.endT);
        var vals = [];
        idx.forEach(function (i) { if (M[i] && M[i].pitch != null) vals.push({ i: i, v: M[i].pitch }); });
        if (vals.length < 5) return;
        var mx = vals[0], mn = vals[0];
        vals.forEach(function (x) { if (x.v > mx.v) mx = x; if (x.v < mn.v) mn = x; });
        var range = mx.v - mn.v;
        if (range > v.v) {
          hits.push({
            startT: cy.startT, endT: cy.endT, peakT: times[mx.i], peakIdx: mx.i,
            metrics: [
              { label: '俯仰峰谷差', value: Math.round(range) + '°', threshold: v.v.toFixed(0) + '°' },
              { label: '偏差', value: '+' + Math.round(range - v.v) + '°' },
              { label: '涉及关节', value: '双肩、双髋' }
            ],
            text: '周期内躯干俯仰峰谷差 ' + Math.round(range) + '°（阈值 ' + v.v.toFixed(0) + '°，超出 ' + Math.round(range - v.v) + '°）'
          });
        }
      });
      setEntry('BR-CYCLE-001', hits.length ? 'hit' : 'none', '', hits, v);
    })();

    out.entries.sort(function (a, b) { return ERR_ORDER.indexOf(a.id) - ERR_ORDER.indexOf(b.id); });
    out.summary = summarize(out);
    if (torso != null) out.torsoSpan = torso;
    return out;
  }

  /** 同一阶段内命中段去重计数：一段可能被切成多段命中，分母按“次数”算。 */
  function distinctSegCount(segs) {
    var seen = {}, n = 0;
    (segs || []).forEach(function (s) {
      var k = s.startT + '|' + s.endT;
      if (seen[k]) return;
      seen[k] = 1; n++;
    });
    return n;
  }

  function summarize(out) {
    var hitTypes = 0, naTypes = 0, unsup = 0;
    out.entries.forEach(function (e) {
      if (e.status === 'hit') hitTypes++;
      else if (e.status === 'na') naTypes++;
      else if (e.status === 'unsup') unsup++;
    });
    return { hitTypes: hitTypes, naTypes: naTypes, unsup: unsup, hitSegments: out.hits.length };
  }

  // ---------------------------------------------------------------- 蝶泳判定（draft / shadow）
  // 依据《蝶泳动作错误标注规范 v1.0》：13 类 BF-*，四段 entry/pull/exit/recovery，
  // pull 与 exit 允许重叠。规则库表 4 已登记蝶泳 phase 枚举，但规则尚未完成校准，因此这里只产出 draft / shadow 结果。
  var FLY_DEFS = {
    'BF-ENTRY-001': { name: '入水深度与顺序不当', stage: 'entry', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BF-ENTRY-002': { name: '抱水过宽', stage: 'entry', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BF-PULL-001': { name: '直臂划水', stage: 'pull', joints: [7, 8, 9, 10], cov: 'full' },
    'BF-PULL-002': { name: '推水不完整或提前出水', stage: 'pull', joints: [5, 6, 9, 10, 11, 12], cov: 'full' },
    'BF-PULL-003': { name: '换气抬头过高', stage: 'pull', joints: [0, 1, 2, 3, 4, 5, 6], cov: 'full' },
    'BF-PULL-004': { name: '抬头时机错位', stage: 'pull', joints: [0, 1, 2, 3, 4, 5, 6], cov: 'partial' },
    'BF-EXIT-001': { name: '打腿膝过度弯曲', stage: 'exit', joints: [11, 12, 13, 14, 15, 16], cov: 'full' },
    'BF-EXIT-002': { name: '两次打腿与划手节奏错位', stage: 'exit', joints: [11, 12, 13, 14, 15, 16], cov: 'partial' },
    'BF-EXIT-003': { name: '踝未伸展或勾脚打腿', stage: 'exit', joints: [13, 14, 15, 16], cov: 'unsup' },
    'BF-EXIT-004': { name: '蝶泳腿分开打腿', stage: 'exit', joints: [13, 14, 15, 16], cov: 'partial' },
    'BF-RECOVERY-001': { name: '空中移臂过高、未贴近水面', stage: 'recovery', joints: [5, 6, 7, 8, 9, 10], cov: 'partial' },
    'BF-RECOVERY-002': { name: '双臂不同时对称', stage: 'recovery', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BF-CYCLE-001': { name: '躯干起伏过大', stage: '全周期', joints: [5, 6, 11, 12], cov: 'full' }
  };
  var FLY_ORDER = ['BF-ENTRY-001', 'BF-ENTRY-002', 'BF-PULL-001', 'BF-PULL-002', 'BF-PULL-003', 'BF-PULL-004',
    'BF-EXIT-001', 'BF-EXIT-002', 'BF-EXIT-003', 'BF-EXIT-004', 'BF-RECOVERY-001', 'BF-RECOVERY-002', 'BF-CYCLE-001'];

  var FLY_PARTIAL_NOTE = {
    'BF-PULL-004': '部分覆盖：主指标为“抬头启动相对 pull 段位置”的派生量，规则库表 1 未收录该派生口径，本次只作 draft / shadow 线索。',
    'BF-EXIT-002': '部分覆盖：主指标为“第二次下打峰值相对 pull 终点的偏移”的派生量，规则库未收录；两次打腿间隔未单独量测。',
    'BF-EXIT-004': '部分覆盖：只填左右对称差（内踝间距 / 左右膝角差）；两腿相位差为派生量，未经规则库登记，本次不单独判定。',
    'BF-RECOVERY-001': '部分覆盖：空中移臂段不在水下视野内，只能按出入水点高度差推定，置信度不高于 0.7。'
  };

  function flyRatios(std) {
    var p = std && std.phasesAnnot;
    var def = { r: [0.20, 0.35, 0.15, 0.30], ov: 0, src: '规范参考占比' };
    if (!p || !p.entry || !p.pull || !p.exit || !p.recovery) return def;
    var arr = [p.entry, p.pull, p.exit, p.recovery];
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i];
      if (!v || !isFinite(v.s) || !isFinite(v.e) || v.e <= v.s) return def;
    }
    var d = p.recovery.e - p.entry.s;
    if (!(d > 0.2)) return def;
    return {
      r: [(p.entry.e - p.entry.s) / d, (p.pull.e - p.pull.s) / d, (p.exit.e - p.exit.s) / d, (p.recovery.e - p.recovery.s) / d],
      ov: clampNum(Math.max(0, p.pull.e - p.exit.s) / d, 0, 0.12),
      src: '标准四段占比'
    };
  }

  /** 蝶泳周期：多信号（腕前伸 + 肘角 + 躯干俯仰）切周期，逐周期做带宽约束 DTW，把标准四段边界映射到待判帧（影子分段） */
  function flyZScore(arr) {
    var vals = [], s = 0, n = 0;
    for (var i = 0; i < arr.length; i++) if (arr[i] != null && isFinite(arr[i])) { vals.push(arr[i]); s += arr[i]; n++; }
    if (!n) return arr.map(function () { return null; });
    var mean = s / n, ss = 0;
    for (var j = 0; j < vals.length; j++) ss += (vals[j] - mean) * (vals[j] - mean);
    var sd = Math.sqrt(ss / n) || 1;
    return arr.map(function (v) { return v == null || !isFinite(v) ? null : (v - mean) / sd; });
  }

  function flySmooth3(arr) {
    return arr.map(function (v, k) {
      if (v == null) return null;
      var s = 0, n = 0;
      for (var q = Math.max(0, k - 1); q <= Math.min(arr.length - 1, k + 1); q++) {
        if (arr[q] != null) { s += arr[q]; n++; }
      }
      return n ? s / n : null;
    });
  }

  function flyAutoPeriod(sig, times) {
    var n = sig.length;
    if (n < 14) return 0;
    var fps = (times[1] - times[0]) || 0.033;
    var lo = Math.max(5, Math.round(0.55 / fps)), hi = Math.min(n - 5, Math.round(3.0 / fps));
    var best = 0, bc = -1;
    for (var L = lo; L <= hi; L++) {
      var s = 0, c = 0;
      for (var i = 0; i + L < n; i++) {
        if (sig[i] != null && sig[i + L] != null) { s += sig[i] * sig[i + L]; c++; }
      }
      if (c < Math.max(8, n * 0.12)) continue;
      var v = s / c;
      if (v > bc) { bc = v; best = L; }
    }
    if (!best) return 0;
    // 取基频：优先最小滞后中接近最大相关（避免把 2 倍周期当周期）
    for (var L2 = lo; L2 <= best; L2++) {
      var s2 = 0, c2 = 0;
      for (var k = 0; k + L2 < n; k++) {
        if (sig[k] != null && sig[k + L2] != null) { s2 += sig[k] * sig[k + L2]; c2++; }
      }
      if (c2 < Math.max(8, n * 0.12)) continue;
      var v2 = s2 / c2;
      if (v2 >= bc * 0.85) return L2 * fps;
    }
    return best * fps;
  }

  function flyDetectPeaks(M, times, fps) {
    var n = times.length, reach = new Array(n), elbow = new Array(n), pitch = new Array(n);
    for (var i = 0; i < n; i++) {
      var m = M[i];
      if (!m) continue;
      var a = m.fwdL, b = m.fwdR;
      reach[i] = a == null && b == null ? null : (a == null ? b : (b == null ? a : (a + b) / 2));
      if (m.elbowL != null && m.elbowR != null) elbow[i] = (m.elbowL + m.elbowR) / 2;
      else elbow[i] = m.elbowL != null ? m.elbowL : m.elbowR;
      pitch[i] = m.pitch;
    }
    function cov(arr) { var c = 0; for (var q = 0; q < arr.length; q++) if (arr[q] != null) c++; return arr.length ? c / arr.length : 0; }
    var zr = flyZScore(reach), ze = flyZScore(elbow), zp = flyZScore(pitch);
    // 主信号优先腕前伸；腕点缺失（水下遮挡）时退回肘角；两者都不可用则判为无法切周期，不对俯仰/打腿（半周期）硬切
    var primary = null, primaryName = '';
    if (cov(reach) >= 0.4) { primary = zr; primaryName = '腕前伸'; }
    else if (cov(elbow) >= 0.4) { primary = ze; primaryName = '肘角'; }
    if (!primary) return { peaks: [], period: 0, stable: false, primary: '', hint: 0, pitchOk: false };
    var hint = flyAutoPeriod(primary, times);
    if (hint < 0.55 || hint > 3.0) hint = 0;
    // 躯干俯仰作校验信号：俯仰可能按打腿频率出现（半周期/倍周期），换算到最接近主周期的候选再比对
    var pitchOk = false;
    if (hint) {
      var hp = flyAutoPeriod(zp, times);
      if (hp > 0) {
        var cands = [hp, hp * 2, hp / 2];
        pitchOk = cands.some(function (v) { return Math.abs(v - hint) <= hint * 0.25; });
      }
    }
    var sm = flySmooth3(primary);
    var win = Math.max(2, Math.round(fps * 0.18));
    var minGap = Math.max(0.55, (hint || 0.75) * 0.55);
    var peaks = [];
    for (var t = 0; t < n; t++) {
      var v = sm[t];
      if (v == null) continue;
      var isMax = true;
      for (var j = Math.max(0, t - win); j <= Math.min(n - 1, t + win); j++) {
        if (j === t || sm[j] == null) continue;
        if (sm[j] > v + 1e-9 || (Math.abs(sm[j] - v) <= 1e-9 && j < t)) { isMax = false; break; }
      }
      if (!isMax) continue;
      if (peaks.length && times[t] - times[peaks[peaks.length - 1]] < minGap) {
        if (v > sm[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = t;
      } else peaks.push(t);
    }
    var diffs = [];
    for (var p = 1; p < peaks.length; p++) diffs.push(times[peaks[p]] - times[peaks[p - 1]]);
    diffs.sort(function (x, y) { return x - y; });
    var period = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 0;
    var stable = peaks.length >= 2 && period >= 0.55 && period <= 3.0;
    return { peaks: peaks, period: period, stable: stable, primary: primaryName, hint: hint, pitchOk: pitchOk };
  }

  /** 尺度无关的逐帧特征：关节角 + 腕/踝相对躯干的归一化位置；缺失维用 mask 标记，不做插值 */
  function flyFeatAt(res, idx) {
    var fr = res.boxes && res.boxes[idx];
    var p = fr && fr[0];
    var k = p && p.k;
    if (!k) return null;
    function pt(q) {
      if (!k || !isFinite(k[q * 3]) || !isFinite(k[q * 3 + 1]) || !isFinite(k[q * 3 + 2]) || k[q * 3 + 2] < 0.3) return null;
      return [k[q * 3], k[q * 3 + 1]];
    }
    function mid(a, b) { return a && b ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : null; }
    function angle(a, b, c) {
      if (!a || !b || !c) return null;
      var v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      var n1 = Math.hypot(v1[0], v1[1]), n2 = Math.hypot(v2[0], v2[1]);
      if (!n1 || !n2) return null;
      return Math.acos(clampNum((v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2), -1, 1)) * 180 / Math.PI;
    }
    var shL = pt(5), shR = pt(6), hipL = pt(11), hipR = pt(12);
    var elL = pt(7), elR = pt(8), wrL = pt(9), wrR = pt(10);
    var knL = pt(13), knR = pt(14), anL = pt(15), anR = pt(16);
    var sh = mid(shL, shR), hip = mid(hipL, hipR);
    if (!sh || !hip) return null;
    var torso = Math.hypot(sh[0] - hip[0], sh[1] - hip[1]);
    if (!(torso > 1e-4)) return null;
    var v = [], mask = [];
    function push(val, ok) { v.push(ok ? val : 0); mask.push(!!ok); }
    var eL = angle(shL, elL, wrL), eR = angle(shR, elR, wrR);
    push(eL == null ? 0 : eL / 180, eL != null);
    push(eR == null ? 0 : eR / 180, eR != null);
    var kL = angle(hipL, knL, anL), kR = angle(hipR, knR, anR);
    push(kL == null ? 0 : kL / 180, kL != null);
    push(kR == null ? 0 : kR / 180, kR != null);
    var pitch = Math.atan2(sh[1] - hip[1], sh[0] - hip[0]) * 180 / Math.PI;
    push(pitch / 90, true);
    [[wrL], [wrR]].forEach(function (w) {
      var q = w[0];
      push(q ? (q[0] - sh[0]) / torso : 0, !!q);
      push(q ? (q[1] - sh[1]) / torso : 0, !!q);
    });
    [[anL], [anR]].forEach(function (a) {
      var q = a[0];
      push(q ? (q[0] - hip[0]) / torso : 0, !!q);
      push(q ? (q[1] - hip[1]) / torso : 0, !!q);
    });
    return { v: v, mask: mask };
  }

  function flyFeatDist(a, b) {
    if (!a || !b) return Infinity;
    var s = 0, w = 0;
    for (var i = 0; i < a.v.length; i++) {
      if (!a.mask[i] || !b.mask[i]) continue;
      var d = a.v[i] - b.v[i];
      s += d * d; w++;
    }
    return w < 6 ? Infinity : Math.sqrt(s / w);
  }

  /** 带宽约束 DTW：两个序列都锚定在本周期首尾，禁止跨阶段乱配 */
  function flyDtw(a, b) {
    var n = a.length, m = b.length;
    if (!n || !m) return null;
    var band = Math.max(4, Math.round(0.12 * Math.max(n, m)));
    var INF = 1e9;
    var D = new Float64Array(n * m); D.fill(INF);
    var prev = new Int8Array(n * m); // 1=上 2=左 3=斜
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < m; j++) {
        if (Math.abs(i - j * n / m) > band) continue;
        var d = flyFeatDist(a[i], b[j]);
        if (!isFinite(d)) continue;
        if (i === 0 && j === 0) { D[0] = d; continue; }
        var best = INF, dir = 0;
        if (i > 0 && D[(i - 1) * m + j] < best) { best = D[(i - 1) * m + j]; dir = 1; }
        if (j > 0 && D[i * m + j - 1] < best) { best = D[i * m + j - 1]; dir = 2; }
        if (i > 0 && j > 0 && D[(i - 1) * m + j - 1] < best) { best = D[(i - 1) * m + j - 1]; dir = 3; }
        if (best >= INF) continue;
        D[i * m + j] = d + best;
        prev[i * m + j] = dir;
      }
    }
    var last = (n - 1) * m + (m - 1);
    if (!isFinite(D[last]) || D[last] >= INF) return null;
    var path = [], i2 = n - 1, j2 = m - 1;
    while (i2 >= 0 && j2 >= 0) {
      path.push([i2, j2]);
      if (i2 === 0 && j2 === 0) break;
      var dr = prev[i2 * m + j2];
      if (dr === 1) i2--;
      else if (dr === 2) j2--;
      else { i2--; j2--; }
    }
    path.reverse();
    return { path: path, cost: D[last] / (n + m), band: band };
  }

  function flyNearestIdx(times, t) {
    var best = -1, bd = Infinity;
    for (var i = 0; i < times.length; i++) {
      var d = Math.abs(times[i] - t);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  /** 段内 DTW：把标准 [stdT0,stdT1] 的四段边界经路径映射到待判 [t0,t1]，允许只取标准的前缀/后缀（首尾不完整周期） */
  function flyDtwRange(res, std, times, t0, t1, stdT0, stdT1) {
    var st = std && std.result;
    if (!st || !st.times || !st.boxes || !std.phasesAnnot || !std.phasesAnnot.entry || !std.phasesAnnot.recovery) return null;
    var sIdx = [], sFeat = [], pIdx = [], pFeat = [];
    for (var i = 0; i < st.times.length; i++) {
      if (st.times[i] < stdT0 - 1e-6 || st.times[i] > stdT1 + 1e-6) continue;
      var f = flyFeatAt(st, i);
      if (f) { sIdx.push(i); sFeat.push(f); }
    }
    for (var j = 0; j < times.length; j++) {
      if (times[j] < t0 - 1e-6 || times[j] > t1 + 1e-6) continue;
      var g = flyFeatAt(res, j);
      if (g) { pIdx.push(j); pFeat.push(g); }
    }
    if (sFeat.length < 6 || pFeat.length < 6) return null;
    var dtw = flyDtw(sFeat, pFeat);
    if (!dtw) return null;
    function mapT(ts) {
      if (ts <= stdT0 + 1e-6) return t0;
      if (ts >= stdT1 - 1e-6) return t1;
      var best = 0, bd = Infinity;
      for (var q = 0; q < sIdx.length; q++) {
        var dd = Math.abs(st.times[sIdx[q]] - ts);
        if (dd < bd) { bd = dd; best = q; }
      }
      for (var r = 0; r < dtw.path.length; r++) {
        if (dtw.path[r][0] === best) return times[pIdx[dtw.path[r][1]]];
      }
      return null;
    }
    var sa = std.phasesAnnot;
    var defs = [
      ['entry', sa.entry.s, sa.entry.e], ['pull', sa.pull.s, sa.pull.e],
      ['exit', sa.exit.s, sa.exit.e], ['recovery', sa.recovery.s, sa.recovery.e]
    ];
    var segs = [];
    for (var d = 0; d < defs.length; d++) {
      var ps = Math.max(defs[d][1], stdT0), pe = Math.min(defs[d][2], stdT1);
      if (!(pe > ps)) continue;
      var pa = mapT(ps), pb = mapT(pe);
      if (pa == null || pb == null) continue;
      pa = clampNum(pa, t0, t1); pb = clampNum(pb, t0, t1);
      if (pb - pa < 1e-3) continue;
      segs.push({ phase: defs[d][0], startT: pa, endT: pb, evidence: 'DTW 对齐' });
    }
    if (!segs.length) return null;
    segs.sort(function (x, y) { return x.startT - y.startT; });
    return { segments: segs, cost: dtw.cost, band: dtw.band, path: dtw.path, sFrames: sFeat.length, pFrames: pFeat.length };
  }

  /** 六段段内 DTW：把标准 [stdT0,stdT1] 的六段边界经路径映射到待判 [t0,t1] */
  function sixDtwRange(res, std, times, t0, t1, stdT0, stdT1, keys) {
    var st = std && std.result;
    if (!st || !st.times || !st.boxes || !std.phasesAnnot) return null;
    for (var k0 = 0; k0 < keys.length; k0++) if (!std.phasesAnnot[keys[k0]]) return null;
    var sIdx = [], sFeat = [], pIdx = [], pFeat = [];
    for (var i = 0; i < st.times.length; i++) {
      if (st.times[i] < stdT0 - 1e-6 || st.times[i] > stdT1 + 1e-6) continue;
      var f = flyFeatAt(st, i);
      if (f) { sIdx.push(i); sFeat.push(f); }
    }
    for (var j = 0; j < times.length; j++) {
      if (times[j] < t0 - 1e-6 || times[j] > t1 + 1e-6) continue;
      var g = flyFeatAt(res, j);
      if (g) { pIdx.push(j); pFeat.push(g); }
    }
    if (sFeat.length < 6 || pFeat.length < 6) return null;
    var dtw = flyDtw(sFeat, pFeat);
    if (!dtw) return null;
    function mapT(ts) {
      if (ts <= stdT0 + 1e-6) return t0;
      if (ts >= stdT1 - 1e-6) return t1;
      var best = 0, bd = Infinity;
      for (var q = 0; q < sIdx.length; q++) {
        var dd = Math.abs(st.times[sIdx[q]] - ts);
        if (dd < bd) { bd = dd; best = q; }
      }
      for (var r = 0; r < dtw.path.length; r++) {
        if (dtw.path[r][0] === best) return times[pIdx[dtw.path[r][1]]];
      }
      return null;
    }
    var sa = std.phasesAnnot;
    var defs = keys.map(function (k) { return [k, sa[k].s, sa[k].e]; });
    var segs = [];
    for (var d = 0; d < defs.length; d++) {
      var ps0 = Math.max(defs[d][1], stdT0), pe0 = Math.min(defs[d][2], stdT1);
      if (!(pe0 > ps0)) continue;
      var pa = mapT(ps0), pb = mapT(pe0);
      if (pa == null || pb == null) continue;
      pa = clampNum(pa, t0, t1); pb = clampNum(pb, t0, t1);
      if (pb - pa < 1e-3) continue;
      segs.push({ phase: defs[d][0], startT: pa, endT: pb, evidence: 'DTW 对齐' });
    }
    if (!segs.length) return null;
    segs.sort(function (x, y) { return x.startT - y.startT; });
    return { segments: segs, cost: dtw.cost, band: dtw.band, path: dtw.path, sFrames: sFeat.length, pFrames: pFeat.length };
  }

  /** 六段参考占比：优先取标准六段时长占比，缺失回退规范表 3 参考占比 */
  function sixRatios(std, keys, stroke) {
    var ref = stroke === 'back'
      ? [0.11, 0.11, 0.26, 0.26, 0.09, 0.25]
      : [0.11, 0.11, 0.26, 0.26, 0.09, 0.25];
    var refSum = ref.reduce(function (a, b) { return a + b; }, 0);
    var out = { r: ref.map(function (x) { return x / refSum; }), src: '规范参考占比' };
    var p = std && std.phasesAnnot;
    if (!p) return out;
    var arr = [];
    for (var i = 0; i < keys.length; i++) {
      var v = p[keys[i]];
      if (!v || !isFinite(v.s) || !isFinite(v.e) || v.e <= v.s) return out;
      arr.push(v.e - v.s);
    }
    var d = p[keys[keys.length - 1]].e - p[keys[0]].s;
    if (!(d > 0.2)) return out;
    var sum = arr.reduce(function (a, b) { return a + b; }, 0);
    if (!(sum > 0)) return out;
    return { r: arr.map(function (x) { return x / sum; }), src: '标准六段占比' };
  }

  function buildSixPhases(res, M, std, stroke) {
    var times = res.times || [];
    var fps = res.fps || 30;
    var keys = phasesOf(stroke).map(function (p) { return p.key; });
    if (!times.length) return { segments: [], cycles: [], overlapFrames: 0, src: '', reason: '未切出稳定周期：没有帧时间。' };
    var det = flyDetectPeaks(M, times, fps);
    var rat = sixRatios(std, keys, stroke);
    if (!det.stable) {
      return {
        segments: [], cycles: [], overlapFrames: 0, src: '未切出稳定周期',
        reason: '未切出稳定周期：腕前伸/肘角信号未形成 ≥2 个可靠峰（有效峰 ' + det.peaks.length +
          (det.period ? '，中位周期 ' + det.period.toFixed(2) + 's' : '') + '），本段暂不判定。'
      };
    }
    var peaks = det.peaks, period = det.period;
    var sa = std && std.phasesAnnot;
    var dStd = sa && sa[keys[0]] && sa[keys[keys.length - 1]] ? sa[keys[keys.length - 1]].e - sa[keys[0]].s : 0;
    var segs = [], cycles = [], nDtw = 0, alignCycles = [];

    function addRange(t0, t1, stdT0, stdT1, partial) {
      var pick = dStd > 0.4 ? sixDtwRange(res, std, times, t0, t1, stdT0, stdT1, keys) : null;
      if (!pick) return false;
      nDtw++;
      pick.segments.forEach(function (sg) { segs.push(sg); });
      cycles.push({ startT: t0, endT: t1, overlapFrames: 0, method: 'dtw', partial: partial || '' });
      alignCycles.push({
        startT: t0, endT: t1, method: 'dtw', partial: partial || '',
        cost: +pick.cost.toFixed(4), band: pick.band,
        stdFrames: pick.sFrames, pendingFrames: pick.pFrames, path: pick.path
      });
      return true;
    }

    function addRatio(t0, t1) {
      var d = t1 - t0, acc = t0;
      rat.r.forEach(function (r, i) {
        var e1 = i === rat.r.length - 1 ? t1 : acc + r * d;
        segs.push({ phase: keys[i], startT: acc, endT: e1, evidence: '影子分段：' + rat.src });
        acc = e1;
      });
      cycles.push({ startT: t0, endT: t1, overlapFrames: 0, method: 'ratio', partial: '' });
      alignCycles.push({ startT: t0, endT: t1, method: 'ratio', partial: '', cost: null });
    }

    var firstT = times[peaks[0]];
    var headFrac = firstT / period;
    if (firstT >= 0.35 && headFrac >= 0.3 && headFrac <= 0.9 && dStd > 0.4) {
      addRange(times[0], firstT, sa[keys[0]].s + dStd * (1 - headFrac), sa[keys[keys.length - 1]].e, 'head');
    }
    for (var p = 0; p < peaks.length - 1; p++) {
      var t0 = times[peaks[p]], t1 = times[peaks[p + 1]], d = t1 - t0;
      if (!(d > 0.2)) continue;
      if (!addRange(t0, t1, sa && sa[keys[0]] ? sa[keys[0]].s : 0,
        sa && sa[keys[keys.length - 1]] ? sa[keys[keys.length - 1]].e : d, '')) addRatio(t0, t1);
    }
    var lastT = times[peaks[peaks.length - 1]];
    var tailT = times[times.length - 1] - lastT;
    var tailFrac = tailT / period;
    if (tailT >= 0.3) {
      if (tailFrac >= 0.95) {
        if (!addRange(lastT, times[times.length - 1], sa && sa[keys[0]] ? sa[keys[0]].s : 0,
          sa && sa[keys[keys.length - 1]] ? sa[keys[keys.length - 1]].e : (times[times.length - 1] - lastT), '')) {
          addRatio(lastT, times[times.length - 1]);
        }
      } else if (tailFrac >= 0.35 && dStd > 0.4) {
        addRange(lastT, times[times.length - 1], sa[keys[0]].s, sa[keys[0]].s + dStd * tailFrac, 'tail');
      }
    }
    if (!cycles.length) {
      return {
        segments: [], cycles: [], overlapFrames: 0, src: '未切出稳定周期',
        reason: '未切出稳定周期：周期边界不足或时长异常，本段暂不判定。'
      };
    }
    segs.sort(function (x, y) { return x.startT - y.startT; });
    return {
      segments: segs, cycles: cycles, overlapFrames: 0,
      src: nDtw === cycles.length ? 'dtw' : (nDtw > 0 ? 'dtw+占比' : rat.src),
      align: { method: 'dtw', band: alignCycles[0] && alignCycles[0].band || 0, cycles: alignCycles },
      period: period, primary: det.primary, pitchOk: det.pitchOk
    };
  }

  function buildFlyPhases(res, M, std) {
    var times = res.times || [];
    var fps = res.fps || 30;
    if (!times.length) return { segments: [], cycles: [], overlapFrames: 0, src: '', reason: '未切出稳定周期：没有帧时间。' };
    var det = flyDetectPeaks(M, times, fps);
    var rat = flyRatios(std);
    if (!det.stable) {
      return {
        segments: [], cycles: [], overlapFrames: 0, src: '未切出稳定周期',
        reason: '未切出稳定周期：腕前伸/肘角信号未形成 ≥2 个可靠峰（有效峰 ' + det.peaks.length +
          (det.period ? '，中位周期 ' + det.period.toFixed(2) + 's' : '') + '），本段暂不判定。'
      };
    }
    var peaks = det.peaks, period = det.period;
    var sa = std && std.phasesAnnot;
    var dStd = sa && sa.entry && sa.recovery ? sa.recovery.e - sa.entry.s : 0;
    var segs = [], cycles = [], ovTotal = 0, nDtw = 0;
    var alignCycles = [];

    function addRange(t0, t1, stdT0, stdT1, partial) {
      var pick = dStd > 0.4 ? flyDtwRange(res, std, times, t0, t1, stdT0, stdT1) : null;
      if (!pick) return false;
      nDtw++;
      pick.segments.forEach(function (sg) { segs.push(sg); });
      var pull = null, exit = null;
      pick.segments.forEach(function (sg) {
        if (sg.phase === 'pull') pull = sg;
        if (sg.phase === 'exit') exit = sg;
      });
      var ovf = pull && exit ? Math.max(0, Math.round((pull.endT - exit.startT) * fps)) : 0;
      ovTotal += ovf;
      cycles.push({ startT: t0, endT: t1, overlapFrames: ovf, method: 'dtw', partial: partial || '' });
      alignCycles.push({
        startT: t0, endT: t1, method: 'dtw', partial: partial || '',
        cost: +pick.cost.toFixed(4), band: pick.band,
        stdFrames: pick.sFrames, pendingFrames: pick.pFrames, path: pick.path
      });
      return true;
    }

    function addRatio(t0, t1) {
      var d = t1 - t0;
      var e1 = t0 + rat.r[0] * d, p1 = e1 + rat.r[1] * d;
      var x0 = p1 - rat.ov * d, x1 = Math.min(t1, x0 + rat.r[2] * d);
      segs.push({ phase: 'entry', startT: t0, endT: e1, evidence: '影子分段：' + rat.src });
      segs.push({ phase: 'pull', startT: e1, endT: p1, evidence: '影子分段：' + rat.src });
      segs.push({ phase: 'exit', startT: x0, endT: x1, evidence: '影子分段：' + rat.src });
      segs.push({ phase: 'recovery', startT: x1, endT: t1, evidence: '影子分段：' + rat.src });
      var ovf = Math.round(rat.ov * d * fps);
      ovTotal += ovf;
      cycles.push({ startT: t0, endT: t1, overlapFrames: ovf, method: 'ratio', partial: '' });
      alignCycles.push({ startT: t0, endT: t1, method: 'ratio', partial: '', cost: null });
    }

    // 首段不完整周期：0 → 第一个峰，按“标准周期后缀”做 DTW，不按整段拉伸
    var firstT = times[peaks[0]];
    var headFrac = firstT / period;
    if (firstT >= 0.35 && headFrac >= 0.3 && headFrac <= 0.9 && dStd > 0.4) {
      addRange(times[0], firstT, sa.entry.s + dStd * (1 - headFrac), sa.recovery.e, 'head');
    }
    // 完整周期
    for (var p = 0; p < peaks.length - 1; p++) {
      var t0 = times[peaks[p]], t1 = times[peaks[p + 1]], d = t1 - t0;
      if (!(d > 0.2)) continue;
      if (!addRange(t0, t1, sa.entry.s, sa.recovery.e, '')) addRatio(t0, t1);
    }
    // 尾段不完整周期：最后一个峰 → 视频结束，按“标准周期前缀”做 DTW
    var lastT = times[peaks[peaks.length - 1]];
    var tailT = times[times.length - 1] - lastT;
    var tailFrac = tailT / period;
    if (tailT >= 0.3) {
      if (tailFrac >= 0.95) {
        if (!addRange(lastT, times[times.length - 1], sa.entry.s, sa.recovery.e, '')) addRatio(lastT, times[times.length - 1]);
      } else if (tailFrac >= 0.35 && dStd > 0.4) {
        addRange(lastT, times[times.length - 1], sa.entry.s, sa.entry.s + dStd * tailFrac, 'tail');
      }
    }
    if (!cycles.length) {
      return {
        segments: [], cycles: [], overlapFrames: 0, src: '未切出稳定周期',
        reason: '未切出稳定周期：周期边界不足或时长异常，本段暂不判定。'
      };
    }
    return {
      segments: segs, cycles: cycles, overlapFrames: ovTotal,
      src: nDtw === cycles.length ? 'dtw' : (nDtw > 0 ? 'dtw+占比' : rat.src),
      align: { method: 'dtw', band: alignCycles[0] && alignCycles[0].band || 0, cycles: alignCycles },
      period: period, primary: det.primary, pitchOk: det.pitchOk
    };
  }

  // ---------------------------------------------------------------- 自由泳 / 仰泳判定（六段 · draft）
  // 依据《自由泳/仰泳动作错误标注规范 v1.0》表 4（各 15 类）、表 5（错误↔指标）、表 3（六段判据）。
  // 阶段切分沿用蝶泳的逐周期 DTW（标准六段 → 待判帧）；规则阈值为“标准标定 > 配置表 > 规范初值”。
  var FR_DEFS = {
    'FR-ENTRY-001': { name: '入水点过近或过远', stage: '入水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'FR-ENTRY-002': { name: '入水时手臂越过身体中线', stage: '入水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'FR-ENTRY-003': { name: '入水角度过陡、手掌拍水', stage: '入水', joints: [5, 6, 7, 8, 9, 10], cov: 'partial' },
    'FR-CATCH-001': { name: '抓水塌腕、掌心未对水', stage: '抓水', joints: [7, 8, 9, 10], cov: 'partial' },
    'FR-CATCH-002': { name: '抓水外划过宽', stage: '抓水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'FR-PULL-001': { name: '直臂划水、无高肘抱水', stage: '抱水', joints: [7, 8, 9, 10], cov: 'full' },
    'FR-PULL-002': { name: '划水过浅、未抱到水', stage: '抱水', joints: [5, 6, 9, 10], cov: 'partial' },
    'FR-PUSH-001': { name: '推水不完整、提前出水', stage: '推水', joints: [5, 6, 9, 10, 11, 12], cov: 'full' },
    'FR-PUSH-002': { name: '推水末段未加速、手掌外翻', stage: '推水', joints: [7, 8, 9, 10], cov: 'partial' },
    'FR-EXIT-001': { name: '出水时肘先出、抬肘过高', stage: '出水', joints: [7, 8, 9, 10], cov: 'full' },
    'FR-EXIT-002': { name: '出水时躯干过度侧转', stage: '出水', joints: [5, 6, 11, 12], cov: 'partial' },
    'FR-RECOVERY-001': { name: '移臂拖肘、肘低于手', stage: '移臂', joints: [7, 8, 9, 10], cov: 'full' },
    'FR-RECOVERY-002': { name: '移臂过宽、甩臂入水', stage: '移臂', joints: [5, 6, 7, 8, 9, 10], cov: 'partial' },
    'FR-CYCLE-001': { name: '左右划水不对称', stage: '全周期', joints: [5, 6, 9, 10], cov: 'full' },
    'FR-CYCLE-002': { name: '划频与本档参考明显不符', stage: '全周期', joints: [5, 6, 9, 10], cov: 'full' }
  };
  var FR_ORDER = ['FR-ENTRY-001', 'FR-ENTRY-002', 'FR-ENTRY-003', 'FR-CATCH-001', 'FR-CATCH-002',
    'FR-PULL-001', 'FR-PULL-002', 'FR-PUSH-001', 'FR-PUSH-002', 'FR-EXIT-001', 'FR-EXIT-002',
    'FR-RECOVERY-001', 'FR-RECOVERY-002', 'FR-CYCLE-001', 'FR-CYCLE-002'];
  var FR_PARTIAL_NOTE = {
    'FR-ENTRY-003': '部分覆盖：入水角由前臂与身体前向夹角近似，规则库未登记该派生量。',
    'FR-CATCH-001': '部分覆盖：塌腕以抓水段 0.15s 内肘角下降量近似，掌心朝向不可见。',
    'FR-PULL-002': '部分覆盖：划水过浅以腕点相对肩的深度近似，掌心对水面积不可量。',
    'FR-PUSH-002': '部分覆盖：以推水段时长占比近似“末段未加速”，末段腕速未单独登记。',
    'FR-EXIT-002': '部分覆盖：体侧转以躯干俯仰与左右肩高差近似，三维转体角不可量。',
    'FR-RECOVERY-002': '部分覆盖：移臂过宽以最高点腕横向位移近似，入水砸水未单独量测。'
  };

  var BK_DEFS = {
    'BK-ENTRY-001': { name: '入水点过宽、超出肩线', stage: '入水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BK-ENTRY-002': { name: '入水时肘先入、手臂弯曲', stage: '入水', joints: [7, 8, 9, 10], cov: 'full' },
    'BK-ENTRY-003': { name: '入水时头后仰、下颌上抬', stage: '入水', joints: [0, 1, 2, 5, 6], cov: 'partial' },
    'BK-CATCH-001': { name: '抓水塌腕、未外旋对水', stage: '抓水', joints: [7, 8, 9, 10], cov: 'partial' },
    'BK-CATCH-002': { name: '抓水直臂下压、过早发力', stage: '抓水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BK-PULL-001': { name: '划水路线过宽', stage: '抱水', joints: [5, 6, 7, 8, 9, 10], cov: 'full' },
    'BK-PULL-002': { name: '划水过浅、手未过胸线', stage: '抱水', joints: [5, 6, 9, 10], cov: 'full' },
    'BK-PUSH-001': { name: '推水不完整、手未至体侧', stage: '推水', joints: [5, 6, 9, 10, 11, 12], cov: 'full' },
    'BK-PUSH-002': { name: '推水末段手掌内翻、失去对水', stage: '推水', joints: [7, 8, 9, 10], cov: 'unsup' },
    'BK-EXIT-001': { name: '出水时肘先出、抬肘过高', stage: '出水', joints: [7, 8, 9, 10], cov: 'full' },
    'BK-EXIT-002': { name: '出水时同侧肩上耸、躯干侧倾', stage: '出水', joints: [5, 6, 11, 12], cov: 'partial' },
    'BK-RECOVERY-001': { name: '移臂屈肘、肘朝下拖肘', stage: '移臂', joints: [7, 8, 9, 10], cov: 'full' },
    'BK-RECOVERY-002': { name: '移臂过宽或越过身体中线', stage: '移臂', joints: [5, 6, 7, 8, 9, 10], cov: 'partial' },
    'BK-CYCLE-001': { name: '左右划水不对称', stage: '全周期', joints: [5, 6, 9, 10], cov: 'full' },
    'BK-CYCLE-002': { name: '打腿节奏紊乱、划频异常', stage: '全周期', joints: [13, 14, 15, 16], cov: 'partial' }
  };
  var BK_ORDER = ['BK-ENTRY-001', 'BK-ENTRY-002', 'BK-ENTRY-003', 'BK-CATCH-001', 'BK-CATCH-002',
    'BK-PULL-001', 'BK-PULL-002', 'BK-PUSH-001', 'BK-PUSH-002', 'BK-EXIT-001', 'BK-EXIT-002',
    'BK-RECOVERY-001', 'BK-RECOVERY-002', 'BK-CYCLE-001', 'BK-CYCLE-002'];
  var BK_PARTIAL_NOTE = {
    'BK-ENTRY-003': '部分覆盖：头后仰以躯干与水面夹角近似，颈部单独角度不可量。',
    'BK-CATCH-001': '部分覆盖：塌腕以抓水段 0.15s 内肘角下降量近似，掌心朝向不可见。',
    'BK-EXIT-002': '部分覆盖：肩上耸以左右肩高差近似，肩胛上提不可量。',
    'BK-RECOVERY-002': '部分覆盖：过中线以腕相对身体中线的带符号横向位置近似。',
    'BK-CYCLE-002': '部分覆盖：打腿节奏未单独切分，仅以整周期划频相对标准 ±25% 近似；踝关节角未登记。'
  };

  function sixDefsOf(stroke) { return stroke === 'back' ? BK_DEFS : FR_DEFS; }
  function sixOrderOf(stroke) { return stroke === 'back' ? BK_ORDER : FR_ORDER; }
  function sixPartialOf(stroke) { return stroke === 'back' ? BK_PARTIAL_NOTE : FR_PARTIAL_NOTE; }

  function judgeSixVideo(item, std, stroke) {
    var res = item.result;
    var times = res.times || [];
    var M = computeMetrics(res);
    var th = deriveSixThresholds(std);
    var DEFS = sixDefsOf(stroke);
    var ORDER = sixOrderOf(stroke);
    var PARTIAL = sixPartialOf(stroke);
    var ps = phasesOf(stroke);
    var av = item.autoView || classifyView(res);
    var itemViewKey = av && av.key && !av.unknown ? av.key : viewKeyOf(item);
    var stdViewKey = viewKeyOf(std);
    var view = viewClassOf(itemViewKey);
    var viewLabel = view === 'side' ? '斜侧机位' : (view === 'bottom' ? '水底机位' : '「' + viewName(itemViewKey) + '」视角');
    var out = {
      stroke: stroke, draft: true,
      stdId: std.id, stdName: std.name, stdSavedAt: std.savedAt || 0,
      ranAt: Date.now(), viewMode: item.viewMode, stdView: std.viewMode,
      viewKey: itemViewKey, stdViewKey: stdViewKey, autoConf: av ? av.conf : null,
      entries: [], hits: [], notes: [
        strokeMeta(stroke).name + '判定为 draft / shadow 规则：六段 phase 已按规范表 1/表 3 配置，阈值取“标准标定 > 阶段配置表 > 规范初值”，未经批量样本验收，不作为竞赛裁决依据。'
      ],
      sixPhases: [], overlapFrames: 0,
      coverage: { supported: [], unsupported: stroke === 'back' ? ['BK-PUSH-002'] : [] }
    };
    var validFrames = 0, torsoVals = [];
    for (var fi = 0; fi < M.length; fi++) {
      if (M[fi] && M[fi].torsoFrac > 0) { torsoVals.push(M[fi].torsoFrac); validFrames++; }
    }
    var medTorso = medianVal(torsoVals);
    var globalReason = null;
    if (!times.length || !validFrames) globalReason = '未检出人体：整段视频没有可用的人体关键点。';
    else if (validFrames < Math.max(3, times.length * 0.2)) globalReason = '未检出人体：仅 ' + validFrames + '/' + times.length + ' 帧有可用关键点，覆盖率不足 20%。';
    else if (medTorso != null && medTorso < 0.03) globalReason = '人体在画面中过小：躯干中位高度占画面 ' + (medTorso * 100).toFixed(1) + '%，低于 3% 下限。';
    else if (!av || !av.key || av.unknown) globalReason = '无法判断视角：自动判视角置信度不足，该视频不参与判错。';
    else if (stdViewKey !== itemViewKey) globalReason = '视角不一致：标准为「' + viewName(stdViewKey) + '」，待判为「' + viewName(itemViewKey) + '」，阈值不可比。';

    var built = buildSixPhases(res, M, std, stroke);
    if (!globalReason && !built.cycles.length) globalReason = built.reason || '未切出稳定周期，暂不判定。';

    function setEntry(id, status, reason, hitSegs, thresholdObj, covNote) {
      var d = DEFS[id];
      var e = {
        id: id, name: d.name, stage: d.stage, status: status, reason: reason || '',
        segments: hitSegs || [], coverage: d.cov, covNote: covNote || (d.cov === 'partial' ? PARTIAL[id] || '' : '')
      };
      if (thresholdObj) { e.threshold = thresholdObj.text; e.calibrated = !!thresholdObj.cal; e.cfg = !!thresholdObj.cfg; }
      out.entries.push(e);
      if (status !== 'unsup') out.coverage.supported.push(id);
      if (status === 'hit') {
        (hitSegs || []).forEach(function (sg) {
          var pc = sg.peakT != null ? sg.peakT : (sg.startT + sg.endT) / 2;
          var hs = Math.max(sg.startT, pc - 0.2);
          var he = Math.min(sg.endT, pc + 0.2);
          if (!(he > hs)) { hs = sg.startT; he = sg.endT; }
          out.hits.push({
            errorId: id, name: d.name, startT: hs, endT: he,
            phaseStartT: sg.startT, phaseEndT: sg.endT,
            peakT: sg.peakT, peakIdx: sg.peakIdx, joints: d.joints,
            metrics: sg.metrics || [], text: sg.text || ''
          });
        });
      }
    }

    if (globalReason) {
      out.phaseSrc = built.src || '未切出稳定周期';
      out.phaseReason = globalReason;
      out.align = built.align || null;
      ORDER.forEach(function (id) {
        if (DEFS[id].cov === 'unsup') {
          setEntry(id, 'unsup', '暂不支持：指标字典没有掌心朝向 / 内旋角，需按规则库增指标并升级主版本。');
        } else {
          setEntry(id, 'na', globalReason);
        }
      });
      out.summary = summarize(out);
      return out;
    }

    out.sixPhases = built.segments;
    out.phaseSrc = built.src;
    out.phaseReason = '';
    out.align = built.align || null;
    out.period = built.period || null;
    var segs = built.segments;
    var cycles = built.cycles;

    function segsOf(ph) { return segs.filter(function (s) { return s.phase === ph; }); }
    function idxOf(sg) { return framesBetween(times, sg.startT, sg.endT); }
    function avail(idx, getter) {
      var n = 0;
      idx.forEach(function (i) { if (getter(M[i]) != null) n++; });
      return idx.length ? n / idx.length : 0;
    }
    function maxDepth(m) {
      if (!m) return null;
      var a = m.depthL == null ? -9 : m.depthL, b = m.depthR == null ? -9 : m.depthR;
      return Math.max(a, b);
    }
    function minElbow(m) {
      if (!m) return null;
      if (m.elbowL != null && m.elbowR != null) return Math.min(m.elbowL, m.elbowR);
      return m.elbowL != null ? m.elbowL : m.elbowR;
    }
    function maxLat(m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; }
    function maxArmAng(m) {
      if (!m) return null;
      var a = m.armAngL, b = m.armAngR;
      if (a == null && b == null) return null;
      return a == null ? b : (b == null ? a : Math.max(a, b));
    }
    function maxHipFwd(m) {
      if (!m) return null;
      var a = m.hipFwdL, b = m.hipFwdR;
      if (a == null && b == null) return null;
      return a == null ? b : (b == null ? a : Math.max(a, b));
    }
    function crossAmt(m) {
      if (!m) return null;
      var a = m.sideL == null ? null : m.sideL;       // 左腕越到右侧为正
      var b = m.sideR == null ? null : -m.sideR;      // 右腕越到左侧为正
      if (a == null && b == null) return null;
      return Math.max(a == null ? -9 : a, b == null ? -9 : b);
    }
    function getterOf(kind) {
      if (kind === 'maxLat') return maxLat;
      if (kind === 'minElbow') return minElbow;
      if (kind === 'maxElbow') return function (m) {
        if (!m) return null;
        if (m.elbowL != null && m.elbowR != null) return Math.max(m.elbowL, m.elbowR);
        return m.elbowL != null ? m.elbowL : m.elbowR;
      };
      if (kind === 'pitch') return function (m) { return m ? m.pitch : null; };
      if (kind === 'shTilt') return function (m) { return m ? m.shTilt : null; };
      if (kind === 'maxDepth') return maxDepth;
      if (kind === 'maxArmAng') return maxArmAng;
      if (kind === 'maxHipFwd') return maxHipFwd;
      if (kind === 'cross') return crossAmt;
      return function () { return null; };
    }
    function scan(segList, getter, thrVal, dir, minDur, label, unit, digits, thrText, jointsText) {
      var hits = [];
      (segList || []).forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var flags = idx.map(function (i) {
          var v = getter(M[i]);
          if (v == null) return false;
          return dir === 'min' ? v < thrVal : v > thrVal;
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, minDur).forEach(function (r) {
          var peak = idx[r.i0], peakVal = getter(M[peak]);
          for (var q = r.i0; q <= r.i1; q++) {
            var v = getter(M[idx[q]]);
            if (v == null) continue;
            if (dir === 'min' ? v < peakVal : v > peakVal) { peakVal = v; peak = idx[q]; }
          }
          if (peakVal == null) return;
          var dev = dir === 'min' ? thrVal - peakVal : peakVal - thrVal;
          hits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: label, value: peakVal.toFixed(digits) + unit, threshold: thrText },
              { label: '偏差', value: (dir === 'min' ? '-' : '+') + dev.toFixed(digits) + unit },
              { label: '涉及关节', value: jointsText || '' }
            ],
            text: label + ' ' + peakVal.toFixed(digits) + unit + '（阈值 ' + thrText + '，' + (dir === 'min' ? '低于' : '超出') + ' ' + dev.toFixed(digits) + unit + '）'
          });
        });
      });
      return hits;
    }
    function done(id, hits, thrObj, covNote) {
      setEntry(id, hits.length ? 'hit' : 'none', '', hits, thrObj, covNote);
    }

    // 阶段内指标：取阶段窗口（可指定尾部比例）
    function windowVals(phase, frac, fn) {
      var list = segsOf(phase), vals = [];
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (frac) {
          var s0 = sg.startT, e0 = sg.endT;
          idx = idx.filter(function (i) { return times[i] >= e0 - (e0 - s0) * frac; });
        }
        idx.forEach(function (i) { var v = fn(M[i], i); if (v != null && isFinite(v)) vals.push(v); });
      });
      return vals;
    }
    function noPhase(id, phaseName, thrObj) {
      setEntry(id, 'na', '未切出' + phaseName + '阶段。', null, thrObj);
    }

    if (stroke === 'free') {
      // FR-ENTRY-001 入水点过近或过远（横向）
      (function () {
        var v = th.entryLat;
        if (!segsOf('entry').length) { noPhase('FR-ENTRY-001', '入水', v); return; }
        done('FR-ENTRY-001', scan(segsOf('entry'), getterOf('maxLat'), v.v, 'max', 0.1, '入水点横向', ' 肩宽', 2, v.text, '双肩、双腕'), v);
      })();
      // FR-ENTRY-002 越过身体中线
      (function () {
        var v = th.entryMid;
        if (!segsOf('entry').length) { noPhase('FR-ENTRY-002', '入水', v); return; }
        done('FR-ENTRY-002', scan(segsOf('entry'), getterOf('cross'), v.v, 'max', 0.1, '越过中线量', ' 肩宽', 2, v.text, '双肩、双腕'), v);
      })();
      // FR-ENTRY-003 入水角过陡
      (function () {
        var v = th.entrySteep;
        if (!segsOf('entry').length) { noPhase('FR-ENTRY-003', '入水', v); return; }
        done('FR-ENTRY-003', scan(segsOf('entry'), getterOf('maxArmAng'), v.v, 'max', 0.1, '入水角', '°', 0, v.text, '双肩、双肘、双腕'), v);
      })();
      // FR-CATCH-001 抓水塌腕（0.15s 肘角下降不足）
      (function () {
        var v = th.catchDrop;
        var list = segsOf('catch');
        if (!list.length) { noPhase('FR-CATCH-001', '抓水', v); return; }
        var hits = [];
        list.forEach(function (sg) {
          var idx = idxOf(sg);
          if (idx.length < 3) return;
          var best = null, bestPeak = null;
          idx.forEach(function (i, n) {
            var cur = minElbow(M[i]); if (cur == null) return;
            var prev = null;
            for (var q = n; q >= 0; q--) {
              if (times[idx[q]] < times[i] - 0.15) break;
              var vv = minElbow(M[idx[q]]);
              if (vv != null && (prev == null || vv > prev)) prev = vv;
            }
            if (prev != null) { var d = prev - cur; if (best == null || d > best) { best = d; bestPeak = i; } }
          });
          if (best == null) return;
          if (best < v.v) {
            hits.push({
              startT: sg.startT, endT: sg.endT, peakT: times[bestPeak], peakIdx: bestPeak,
              metrics: [
                { label: '0.15s 肘角下降', value: best.toFixed(0) + '°', threshold: v.text },
                { label: '偏差', value: '-' + (v.v - best).toFixed(0) + '°' },
                { label: '涉及关节', value: '双肘、双腕' }
              ],
              text: '抓水 0.15s 内肘角仅下降 ' + best.toFixed(0) + '°（阈值 ' + v.v.toFixed(0) + '°，判塌腕）'
            });
          }
        });
        done('FR-CATCH-001', hits, v);
      })();
      // FR-CATCH-002 抓水外划过宽
      (function () {
        var v = th.catchLat;
        if (!segsOf('catch').length) { noPhase('FR-CATCH-002', '抓水', v); return; }
        var vals = windowVals('catch', 0.15, maxLat);
        if (vals.length < 3) { setEntry('FR-CATCH-002', 'na', '抓水末手腕 / 肩关键点不足 3 帧，指标不可计算。', null, v); return; }
        var p95 = pctOf(vals, 0.95);
        var hits = [];
        if (p95 > v.v) {
          var peakI = null, peakV = -9;
          segsOf('catch').forEach(function (sg) {
            idxOf(sg).forEach(function (i) {
              if (times[i] < sg.endT - (sg.endT - sg.startT) * 0.15) return;
              var val = maxLat(M[i]);
              if (val != null && val > peakV) { peakV = val; peakI = i; }
            });
          });
          var sg0 = segsOf('catch')[segsOf('catch').length - 1];
          hits.push({
            startT: sg0.endT - (sg0.endT - sg0.startT) * 0.15, endT: sg0.endT,
            peakT: peakI != null ? times[peakI] : sg0.endT, peakIdx: peakI,
            metrics: [
              { label: '抓水末横向偏移', value: p95.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '+' + (p95 - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '抓水末横向偏移 ' + p95.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '）'
          });
        }
        done('FR-CATCH-002', hits, v);
      })();
      // FR-PULL-001 直臂划水
      (function () {
        var v = th.pullElbow;
        if (!segsOf('pull').length) { noPhase('FR-PULL-001', '抱水', v); return; }
        done('FR-PULL-001', scan(segsOf('pull'), getterOf('minElbow'), v.v, 'max', 0.2, '最小肘角', '°', 0, v.text, '双肘、双腕'), v);
      })();
      // FR-PULL-002 划水过浅
      (function () {
        var v = th.pullShallow;
        if (!segsOf('pull').length) { noPhase('FR-PULL-002', '抱水', v); return; }
        var vals = windowVals('pull', 0, maxDepth);
        if (vals.length < 3) { setEntry('FR-PULL-002', 'na', '抱水阶段手腕 / 肩关键点不足 3 帧，深度指标不可计算。', null, v); return; }
        var med = medianVal(vals);
        var hits = [];
        if (med < v.v) {
          var peakI = null, peakV = 9;
          segsOf('pull').forEach(function (sg) {
            idxOf(sg).forEach(function (i) {
              var val = maxDepth(M[i]);
              if (val != null && val < peakV) { peakV = val; peakI = i; }
            });
          });
          var sg0 = segsOf('pull')[0];
          hits.push({
            startT: sg0.startT, endT: sg0.endT, peakT: peakI != null ? times[peakI] : sg0.startT, peakIdx: peakI,
            metrics: [
              { label: '抱水中位腕深', value: med.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '-' + (v.v - med).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '抱水中位腕点低于肩 ' + med.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，判划水过浅）'
          });
        }
        done('FR-PULL-002', hits, v);
      })();
      // FR-PUSH-001 推水不完整
      (function () {
        var v = th.pushEnd;
        if (!segsOf('push').length) { noPhase('FR-PUSH-001', '推水', v); return; }
        var vals = windowVals('push', 0.2, maxHipFwd);
        if (vals.length < 3) { setEntry('FR-PUSH-001', 'na', '推水末段手腕 / 髋关键点不足 3 帧，指标不可计算。', null, v); return; }
        var med = medianVal(vals);
        var hits = [];
        if (med > v.v) {
          var peakI = null, peakV = -9;
          segsOf('push').forEach(function (sg) {
            idxOf(sg).forEach(function (i) {
              if (times[i] < sg.endT - (sg.endT - sg.startT) * 0.2) return;
              var val = maxHipFwd(M[i]);
              if (val != null && val > peakV) { peakV = val; peakI = i; }
            });
          });
          var sg0 = segsOf('push')[segsOf('push').length - 1];
          hits.push({
            startT: sg0.endT - (sg0.endT - sg0.startT) * 0.2, endT: sg0.endT,
            peakT: peakI != null ? times[peakI] : sg0.endT, peakIdx: peakI,
            metrics: [
              { label: '推水末手未过髋', value: med.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '+' + (med - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕、双髋' }
            ],
            text: '推水末手仍在髋前 ' + med.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，判推水不完整）'
          });
        }
        done('FR-PUSH-001', hits, v);
      })();
      // FR-PUSH-002 推水末段未加速（阶段占比）
      (function () {
        var v = th.pushRatio;
        var fullCycles = cycles.filter(function (cy) { return !cy.partial; });
        if (!fullCycles.length) { setEntry('FR-PUSH-002', 'na', '未切出完整动作周期，推水占比不可计算。', null, v); return; }
        var hits = [];
        fullCycles.forEach(function (cy) {
          var dur = 0;
          segs.forEach(function (sg) { if (sg.phase === 'push' && sg.startT >= cy.startT - 1e-6 && sg.endT <= cy.endT + 1e-6) dur += sg.endT - sg.startT; });
          var ratio = cy.endT > cy.startT ? dur / (cy.endT - cy.startT) : 0;
          if (ratio < v.v) {
            hits.push({
              startT: cy.startT, endT: cy.endT, peakT: cy.startT, peakIdx: frameIndexAt(res, cy.startT),
              metrics: [
                { label: '推水占比', value: (ratio * 100).toFixed(1) + '%', threshold: v.text },
                { label: '偏差', value: '-' + ((v.v - ratio) * 100).toFixed(1) + ' 个百分点' },
                { label: '涉及关节', value: '双肩、双腕' }
              ],
              text: '推水占比 ' + (ratio * 100).toFixed(1) + '%（阈值 ' + (v.v * 100).toFixed(0) + '%，判推水末段未加速）'
            });
          }
        });
        done('FR-PUSH-002', hits, v);
      })();
      // FR-EXIT-001 出水肘角上下界
      (function () {
        var hi = th.exitElbowHi, lo = th.exitElbowLo;
        var list = segsOf('exit');
        if (!list.length) { noPhase('FR-EXIT-001', '出水', hi); return; }
        var hits = scan(list, getterOf('minElbow'), lo.v, 'min', 0.1, '出水肘角', '°', 0, lo.text, '双肘、双腕')
          .concat(scan(list, getterOf('maxElbow'), hi.v, 'max', 0.1, '出水肘角', '°', 0, hi.text, '双肘、双腕'));
        done('FR-EXIT-001', hits, hi);
      })();
      // FR-EXIT-002 出水躯干过度侧转
      (function () {
        var v = th.exitPitch;
        if (!segsOf('exit').length) { noPhase('FR-EXIT-002', '出水', v); return; }
        var hits = scan(segsOf('exit'), getterOf('pitch'), v.v, 'max', 0.1, '出水躯干俯仰', '°', 0, v.text, '双肩、双髋');
        var vs = th.exitShoulder;
        var vals = windowVals('exit', 0, function (m) { return m ? m.shTilt : null; });
        if (vals.length >= 3) {
          var p95 = pctOf(vals, 0.95);
          if (p95 > vs.v) {
            var sg0 = segsOf('exit')[0];
            hits.push({
              startT: sg0.startT, endT: sg0.endT, peakT: sg0.startT, peakIdx: idxOf(sg0)[0],
              metrics: [
                { label: '出水肩高差', value: p95.toFixed(2) + ' 肩宽', threshold: vs.text },
                { label: '偏差', value: '+' + (p95 - vs.v).toFixed(2) + ' 肩宽' },
                { label: '涉及关节', value: '双肩、双髋' }
              ],
              text: '出水左右肩高差 ' + p95.toFixed(2) + ' 肩宽（阈值 ' + vs.v.toFixed(2) + '）'
            });
          }
        }
        done('FR-EXIT-002', hits, v);
      })();
      // FR-RECOVERY-001 移臂拖肘
      (function () {
        var v = th.recoveryElbow;
        if (!segsOf('recovery').length) { noPhase('FR-RECOVERY-001', '移臂', v); return; }
        done('FR-RECOVERY-001', scan(segsOf('recovery'), getterOf('minElbow'), v.v, 'min', 0.1, '移臂肘角', '°', 0, v.text, '双肘、双腕'), v);
      })();
      // FR-RECOVERY-002 移臂过宽
      (function () {
        var v = th.recoveryLat;
        if (!segsOf('recovery').length) { noPhase('FR-RECOVERY-002', '移臂', v); return; }
        done('FR-RECOVERY-002', scan(segsOf('recovery'), getterOf('maxLat'), v.v, 'max', 0.1, '移臂最高点横向偏移', ' 肩宽', 2, v.text, '双肩、双腕'), v);
      })();
      // FR-CYCLE-001 左右划水不对称
      (function () {
        var v = th.cycleAsym;
        var vals = windowVals('entry', 0, function (m) {
          if (!m || m.fwdL == null || m.fwdR == null) return null;
          return Math.abs(m.fwdL - m.fwdR);
        });
        vals = vals.concat(windowVals('catch', 0, function (m) {
          if (!m || m.fwdL == null || m.fwdR == null) return null;
          return Math.abs(m.fwdL - m.fwdR);
        }));
        if (vals.length < 5) { setEntry('FR-CYCLE-001', 'na', '可用的双臂前伸样本不足 5 帧，左右对称不可计算。', null, v); return; }
        var p95 = pctOf(vals, 0.95);
        var hits = [];
        if (p95 > v.v) {
          var sg0 = segs[0];
          hits.push({
            startT: sg0.startT, endT: segs[segs.length - 1].endT,
            peakT: sg0.startT, peakIdx: frameIndexAt(res, sg0.startT),
            metrics: [
              { label: '左右前伸差 P95', value: p95.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '+' + (p95 - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '左右划水前伸差 ' + p95.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '）'
          });
        }
        done('FR-CYCLE-001', hits, v);
      })();
      // FR-CYCLE-002 划频与本档参考不符
      (function () {
        var v = th.cycleFreq;
        if (!v) { setEntry('FR-CYCLE-002', 'na', '标准未提供可用的周期标定，划频参考不可得；请补充含完整周期的标准视频。', null, null); return; }
        var freq = built.period > 0 ? 60 / built.period : 0;
        var hits = [];
        if (freq > 0 && Math.abs(freq - v.v) / v.v > 0.25) {
          var sg0 = segs[0];
          hits.push({
            startT: sg0.startT, endT: segs[segs.length - 1].endT,
            peakT: sg0.startT, peakIdx: frameIndexAt(res, sg0.startT),
            metrics: [
              { label: '划频', value: freq.toFixed(1) + ' 次/分', threshold: v.text },
              { label: '偏离', value: ((Math.abs(freq - v.v) / v.v) * 100).toFixed(0) + '%' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '划频 ' + freq.toFixed(1) + ' 次/分，偏离标准 ' + v.v.toFixed(1) + ' 次/分超过 25%'
          });
        }
        done('FR-CYCLE-002', hits, v);
      })();
    } else {
      // BK-ENTRY-001 入水点过宽
      (function () {
        var v = th.entryLat;
        if (!segsOf('entry').length) { noPhase('BK-ENTRY-001', '入水', v); return; }
        done('BK-ENTRY-001', scan(segsOf('entry'), getterOf('maxLat'), v.v, 'max', 0.1, '入水点横向', ' 肩宽', 2, v.text, '双肩、双腕'), v);
      })();
      // BK-ENTRY-002 入水肘先入 / 手臂弯曲
      (function () {
        var v = th.entryElbow;
        if (!segsOf('entry').length) { noPhase('BK-ENTRY-002', '入水', v); return; }
        done('BK-ENTRY-002', scan(segsOf('entry'), getterOf('minElbow'), v.v, 'min', 0.1, '入水肘角', '°', 0, v.text, '双肘、双腕'), v);
      })();
      // BK-ENTRY-003 头后仰 / 下颌上抬
      (function () {
        var v = th.entryPitch;
        if (!segsOf('entry').length) { noPhase('BK-ENTRY-003', '入水', v); return; }
        done('BK-ENTRY-003', scan(segsOf('entry'), getterOf('pitch'), v.v, 'max', 0.1, '躯干与水面夹角', '°', 0, v.text, '头、颈、双肩'), v);
      })();
      // BK-CATCH-001 抓水塌腕
      (function () {
        var v = th.catchDrop;
        var list = segsOf('catch');
        if (!list.length) { noPhase('BK-CATCH-001', '抓水', v); return; }
        var hits = [];
        list.forEach(function (sg) {
          var idx = idxOf(sg);
          if (idx.length < 3) return;
          var best = null, bestPeak = null;
          idx.forEach(function (i, n) {
            var cur = minElbow(M[i]); if (cur == null) return;
            var prev = null;
            for (var q = n; q >= 0; q--) {
              if (times[idx[q]] < times[i] - 0.15) break;
              var vv = minElbow(M[idx[q]]);
              if (vv != null && (prev == null || vv > prev)) prev = vv;
            }
            if (prev != null) { var d = prev - cur; if (best == null || d > best) { best = d; bestPeak = i; } }
          });
          if (best == null) return;
          if (best < v.v) {
            hits.push({
              startT: sg.startT, endT: sg.endT, peakT: times[bestPeak], peakIdx: bestPeak,
              metrics: [
                { label: '0.15s 肘角下降', value: best.toFixed(0) + '°', threshold: v.text },
                { label: '偏差', value: '-' + (v.v - best).toFixed(0) + '°' },
                { label: '涉及关节', value: '双肘、双腕' }
              ],
              text: '抓水 0.15s 内肘角仅下降 ' + best.toFixed(0) + '°（阈值 ' + v.v.toFixed(0) + '°，判塌腕）'
            });
          }
        });
        done('BK-CATCH-001', hits, v);
      })();
      // BK-CATCH-002 抓水直臂下压
      (function () {
        var ve = th.catchElbowEnd, vh = th.catchDepth;
        if (!segsOf('catch').length) { noPhase('BK-CATCH-002', '抓水', ve); return; }
        var elb = windowVals('catch', 0.15, minElbow);
        var dep = windowVals('catch', 0.15, maxDepth);
        if (elb.length < 3 || dep.length < 3) {
          setEntry('BK-CATCH-002', 'na', '抓水末肘角 / 腕深样本不足 3 帧，指标不可计算。', null, ve); return;
        }
        var eMed = medianVal(elb), dP95 = pctOf(dep, 0.95);
        var hits = [];
        if (eMed > ve.v || dP95 > vh.v) {
          var sg0 = segsOf('catch')[segsOf('catch').length - 1];
          var idx0 = idxOf(sg0);
          hits.push({
            startT: sg0.startT, endT: sg0.endT,
            peakT: idx0.length ? times[idx0[idx0.length - 1]] : sg0.endT, peakIdx: idx0.length ? idx0[idx0.length - 1] : null,
            metrics: [
              { label: '抓水末肘角', value: eMed.toFixed(0) + '°', threshold: ve.text },
              { label: '抓水末腕点下压', value: dP95.toFixed(2) + ' 肩宽', threshold: vh.text },
              { label: '涉及关节', value: '双肩、双肘、双腕' }
            ],
            text: '抓水末肘角 ' + eMed.toFixed(0) + '°、腕点下压 ' + dP95.toFixed(2) + ' 肩宽（判直臂下压）'
          });
        }
        done('BK-CATCH-002', hits, ve);
      })();
      // BK-PULL-001 划水路线过宽
      (function () {
        var v = th.pullLat;
        if (!segsOf('pull').length) { noPhase('BK-PULL-001', '抱水', v); return; }
        done('BK-PULL-001', scan(segsOf('pull'), getterOf('maxLat'), v.v, 'max', 0.15, '抱水横向偏移', ' 肩宽', 2, v.text, '双肩、双腕'), v);
      })();
      // BK-PULL-002 划水过浅
      (function () {
        var v = th.pullShallow;
        if (!segsOf('pull').length) { noPhase('BK-PULL-002', '抱水', v); return; }
        var vals = windowVals('pull', 0, maxDepth);
        if (vals.length < 3) { setEntry('BK-PULL-002', 'na', '抱水阶段手腕 / 肩关键点不足 3 帧，深度指标不可计算。', null, v); return; }
        var med = medianVal(vals);
        var hits = [];
        if (med < v.v) {
          var peakI = null, peakV = 9;
          segsOf('pull').forEach(function (sg) {
            idxOf(sg).forEach(function (i) {
              var val = maxDepth(M[i]);
              if (val != null && val < peakV) { peakV = val; peakI = i; }
            });
          });
          var sg0 = segsOf('pull')[0];
          hits.push({
            startT: sg0.startT, endT: sg0.endT, peakT: peakI != null ? times[peakI] : sg0.startT, peakIdx: peakI,
            metrics: [
              { label: '抱水中位腕深', value: med.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '-' + (v.v - med).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '抱水中位腕点低于肩 ' + med.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，判划水过浅）'
          });
        }
        done('BK-PULL-002', hits, v);
      })();
      // BK-PUSH-001 推水不完整
      (function () {
        var v = th.pushEnd;
        if (!segsOf('push').length) { noPhase('BK-PUSH-001', '推水', v); return; }
        var vals = windowVals('push', 0.2, maxHipFwd);
        if (vals.length < 3) { setEntry('BK-PUSH-001', 'na', '推水末段手腕 / 髋关键点不足 3 帧，指标不可计算。', null, v); return; }
        var med = medianVal(vals);
        var hits = [];
        if (med > v.v) {
          var peakI = null, peakV = -9;
          segsOf('push').forEach(function (sg) {
            idxOf(sg).forEach(function (i) {
              if (times[i] < sg.endT - (sg.endT - sg.startT) * 0.2) return;
              var val = maxHipFwd(M[i]);
              if (val != null && val > peakV) { peakV = val; peakI = i; }
            });
          });
          var sg0 = segsOf('push')[segsOf('push').length - 1];
          hits.push({
            startT: sg0.endT - (sg0.endT - sg0.startT) * 0.2, endT: sg0.endT,
            peakT: peakI != null ? times[peakI] : sg0.endT, peakIdx: peakI,
            metrics: [
              { label: '推水末手未至体侧', value: med.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '+' + (med - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕、双髋' }
            ],
            text: '推水末手仍在髋前 ' + med.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '，判推水不完整）'
          });
        }
        done('BK-PUSH-001', hits, v);
      })();
      // BK-PUSH-002 待扩展：掌心内旋不可量
      setEntry('BK-PUSH-002', 'unsup', '暂不支持：指标字典没有掌心朝向 / 前臂内旋角，需按规则库增指标并升级主版本。');
      // BK-EXIT-001 出水肘角上下界
      (function () {
        var hi = th.exitElbowHi, lo = th.exitElbowLo;
        var list = segsOf('exit');
        if (!list.length) { noPhase('BK-EXIT-001', '出水', hi); return; }
        var hits = scan(list, getterOf('minElbow'), lo.v, 'min', 0.1, '出水肘角', '°', 0, lo.text, '双肘、双腕')
          .concat(scan(list, getterOf('maxElbow'), hi.v, 'max', 0.1, '出水肘角', '°', 0, hi.text, '双肘、双腕'));
        done('BK-EXIT-001', hits, hi);
      })();
      // BK-EXIT-002 出水肩上耸 / 躯干侧倾
      (function () {
        var v = th.exitShoulder;
        if (!segsOf('exit').length) { noPhase('BK-EXIT-002', '出水', v); return; }
        done('BK-EXIT-002', scan(segsOf('exit'), getterOf('shTilt'), v.v, 'max', 0.1, '出水左右肩高差', ' 肩宽', 2, v.text, '双肩、双髋'), v);
      })();
      // BK-RECOVERY-001 移臂屈肘拖肘
      (function () {
        var v = th.recoveryElbow;
        if (!segsOf('recovery').length) { noPhase('BK-RECOVERY-001', '移臂', v); return; }
        done('BK-RECOVERY-001', scan(segsOf('recovery'), getterOf('minElbow'), v.v, 'min', 0.1, '移臂肘角', '°', 0, v.text, '双肘、双腕'), v);
      })();
      // BK-RECOVERY-002 移臂过宽或越过中线
      (function () {
        var v = th.recoveryLat;
        if (!segsOf('recovery').length) { noPhase('BK-RECOVERY-002', '移臂', v); return; }
        var hits = scan(segsOf('recovery'), getterOf('maxLat'), v.v, 'max', 0.1, '移臂最高点横向偏移', ' 肩宽', 2, v.text, '双肩、双腕');
        var vm = th.recoveryMid;
        hits = hits.concat(scan(segsOf('recovery'), getterOf('cross'), vm.v, 'max', 0.1, '移臂越过中线量', ' 肩宽', 2, vm.text, '双肩、双腕'));
        done('BK-RECOVERY-002', hits, v);
      })();
      // BK-CYCLE-001 左右划水不对称
      (function () {
        var v = th.cycleAsym;
        var vals = windowVals('entry', 0, function (m) {
          if (!m || m.fwdL == null || m.fwdR == null) return null;
          return Math.abs(m.fwdL - m.fwdR);
        }).concat(windowVals('catch', 0, function (m) {
          if (!m || m.fwdL == null || m.fwdR == null) return null;
          return Math.abs(m.fwdL - m.fwdR);
        }));
        if (vals.length < 5) { setEntry('BK-CYCLE-001', 'na', '可用的双臂前伸样本不足 5 帧，左右对称不可计算。', null, v); return; }
        var p95 = pctOf(vals, 0.95);
        var hits = [];
        if (p95 > v.v) {
          var sg0 = segs[0];
          hits.push({
            startT: sg0.startT, endT: segs[segs.length - 1].endT,
            peakT: sg0.startT, peakIdx: frameIndexAt(res, sg0.startT),
            metrics: [
              { label: '左右前伸差 P95', value: p95.toFixed(2) + ' 肩宽', threshold: v.text },
              { label: '偏差', value: '+' + (p95 - v.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双腕' }
            ],
            text: '左右划水前伸差 ' + p95.toFixed(2) + ' 肩宽（阈值 ' + v.v.toFixed(2) + '）'
          });
        }
        done('BK-CYCLE-001', hits, v);
      })();
      // BK-CYCLE-002 打腿节奏紊乱 / 划频异常
      (function () {
        var v = th.cycleFreq;
        if (!v) { setEntry('BK-CYCLE-002', 'na', '标准未提供可用的周期标定，划频参考不可得；请补充含完整周期的标准视频。', null, null); return; }
        var freq = built.period > 0 ? 60 / built.period : 0;
        var hits = [];
        if (freq > 0 && Math.abs(freq - v.v) / v.v > 0.25) {
          var sg0 = segs[0];
          hits.push({
            startT: sg0.startT, endT: segs[segs.length - 1].endT,
            peakT: sg0.startT, peakIdx: frameIndexAt(res, sg0.startT),
            metrics: [
              { label: '划频', value: freq.toFixed(1) + ' 次/分', threshold: v.text },
              { label: '偏离', value: ((Math.abs(freq - v.v) / v.v) * 100).toFixed(0) + '%' },
              { label: '涉及关节', value: '双髋、双膝、双踝' }
            ],
            text: '划频 ' + freq.toFixed(1) + ' 次/分，偏离标准 ' + v.v.toFixed(1) + ' 次/分超过 25%'
          });
        }
        done('BK-CYCLE-002', hits, v);
      })();
    }

    // 阶段分母：本趟每个阶段切出的周期数，供课评写“8 次入水中 5 次……”；只计数，不参与判罚。
    var phaseTotals = {
      entry: segsOf('entry').length, catch: segsOf('catch').length, pull: segsOf('pull').length,
      push: segsOf('push').length, exit: segsOf('exit').length, recovery: segsOf('recovery').length,
      cycle: cycles.length
    };
    out.phaseTotals = phaseTotals;
    var STAGE_PHASE = { '入水': 'entry', '抓水': 'catch', '抱水': 'pull', '推水': 'push', '出水': 'exit', '移臂': 'recovery', '全周期': 'cycle' };
    out.entries.forEach(function (e) {
      var pk = STAGE_PHASE[e.stage];
      if (!pk) return;
      e.phaseKey = pk;
      e.phaseTotal = phaseTotals[pk] || 0;
      e.hitCycles = distinctSegCount(e.segments);
    });

    out.summary = summarize(out);
    return out;
  }

  function judgeFlyVideo(item, std) {
    var res = item.result;
    var times = res.times || [];
    var M = computeMetrics(res);
    var th = deriveFlyThresholds(std);
    var av = item.autoView || classifyView(res);
    var itemViewKey = av && av.key && !av.unknown ? av.key : viewKeyOf(item);
    var stdViewKey = viewKeyOf(std);
    var view = viewClassOf(itemViewKey);
    var stdView = viewClassOf(stdViewKey);
    var viewLabel = view === 'side' ? '斜侧机位' : (view === 'bottom' ? '水底机位' : '「' + viewName(itemViewKey) + '」视角');
    var out = {
      stroke: 'fly', draft: true,
      stdId: std.id, stdName: std.name, stdSavedAt: std.savedAt || 0,
      ranAt: Date.now(), viewMode: item.viewMode, stdView: std.viewMode,
      viewKey: itemViewKey, stdViewKey: stdViewKey, autoConf: av ? av.conf : null,
      entries: [], hits: [], notes: [
        '蝶泳判定为 draft / shadow 规则：四段 phase 枚举已在规则库表 4 登记（entry / pull / exit / recovery），但规则尚未完成校准，不作为竞赛裁决依据，只用于训练数据与人工复核。'
      ],
      flyPhases: [], overlapFrames: 0,
      coverage: { supported: [], unsupported: ['BF-EXIT-003'] }
    };
    var validFrames = 0, torsoVals = [];
    for (var fi = 0; fi < M.length; fi++) {
      if (M[fi] && M[fi].torsoFrac > 0) { torsoVals.push(M[fi].torsoFrac); validFrames++; }
    }
    var medTorso = medianVal(torsoVals);
    var globalReason = null;
    if (!times.length || !validFrames) globalReason = '未检出人体：整段视频没有可用的人体关键点。';
    else if (validFrames < Math.max(3, times.length * 0.2)) globalReason = '未检出人体：仅 ' + validFrames + '/' + times.length + ' 帧有可用关键点，覆盖率不足 20%。';
    else if (medTorso != null && medTorso < 0.03) globalReason = '人体在画面中过小：躯干中位高度占画面 ' + (medTorso * 100).toFixed(1) + '%，低于 3% 下限。';
    else if (!av || !av.key || av.unknown) globalReason = '无法判断视角：自动判视角置信度不足，该视频不参与判错。';
    else if (stdViewKey !== itemViewKey) globalReason = '视角不一致：标准为「' + viewName(stdViewKey) + '」，待判为「' + viewName(itemViewKey) + '」，阈值不可比。';

    var built = buildFlyPhases(res, M, std);
    if (!globalReason && !built.cycles.length) globalReason = built.reason || '未切出稳定周期，暂不判定。';

    function setEntry(id, status, reason, hitSegs, thresholdObj, covNote) {
      var d = FLY_DEFS[id];
      var e = {
        id: id, name: d.name, stage: d.stage, status: status, reason: reason || '',
        segments: hitSegs || [], coverage: d.cov, covNote: covNote || ''
      };
      if (thresholdObj) { e.threshold = thresholdObj.text; e.calibrated = !!thresholdObj.cal; e.cfg = !!thresholdObj.cfg; }
      out.entries.push(e);
      if (status !== 'unsup') out.coverage.supported.push(id);
      if (status === 'hit') {
        (hitSegs || []).forEach(function (sg) {
          // 红框只覆盖峰值附近 ±0.2s，不再整段阶段窗口一直亮
          var pc = sg.peakT != null ? sg.peakT : (sg.startT + sg.endT) / 2;
          var hs = Math.max(sg.startT, pc - 0.2);
          var he = Math.min(sg.endT, pc + 0.2);
          if (!(he > hs)) { hs = sg.startT; he = sg.endT; }
          out.hits.push({
            errorId: id, name: d.name, startT: hs, endT: he,
            phaseStartT: sg.startT, phaseEndT: sg.endT,
            peakT: sg.peakT, peakIdx: sg.peakIdx, joints: d.joints,
            metrics: sg.metrics || [], text: sg.text || ''
          });
        });
      }
    }

    if (globalReason) {
      out.phaseSrc = built.src || '未切出稳定周期';
      out.phaseReason = globalReason;
      out.align = built.align || null;
      FLY_ORDER.forEach(function (id) {
        if (FLY_DEFS[id].cov === 'unsup') {
          setEntry(id, 'unsup', '暂不支持：指标字典没有踝关节角 / 跖屈角，需按规则库 3.4 增指标并升级主版本；当前只能作训练标签与人工复核线索。');
        } else {
          setEntry(id, 'na', globalReason);
        }
      });
      out.summary = summarize(out);
      return out;
    }

    out.flyPhases = built.segments;
    out.overlapFrames = built.overlapFrames;
    out.phaseSrc = built.src;
    out.phaseReason = '';
    out.align = built.align || null;
    out.period = built.period || null;
    var segs = built.segments;
    var cycles = built.cycles;

    function segsOf(p) { return segs.filter(function (s) { return s.phase === p; }); }
    function idxOf(sg) { return framesBetween(times, sg.startT, sg.endT); }
    function frameAt(t) { return frameIndexAt(res, t); }
    function avail(idx, getter) {
      var n = 0;
      idx.forEach(function (i) { if (getter(M[i]) != null) n++; });
      return idx.length ? n / idx.length : 0;
    }
    function getterOf(kind) {
      if (kind === 'maxDepth') return function (m) { return m ? Math.max(m.depthL == null ? -9 : m.depthL, m.depthR == null ? -9 : m.depthR) : null; };
      if (kind === 'maxLat') return function (m) { return m ? Math.max(m.latL || 0, m.latR || 0) : null; };
      if (kind === 'minElbow') return function (m) {
        if (!m) return null;
        if (m.elbowL != null && m.elbowR != null) return Math.min(m.elbowL, m.elbowR);
        return m.elbowL != null ? m.elbowL : m.elbowR;
      };
      if (kind === 'pitch') return function (m) { return m ? m.pitch : null; };
      if (kind === 'minKnee') return function (m) {
        if (!m) return null;
        if (m.kneeL != null && m.kneeR != null) return Math.min(m.kneeL, m.kneeR);
        return m.kneeL != null ? m.kneeL : m.kneeR;
      };
      if (kind === 'maxAbove') return function (m) {
        if (!m) return null;
        var a = m.depthL == null ? null : -m.depthL;
        var b = m.depthR == null ? null : -m.depthR;
        if (a == null && b == null) return null;
        if (a == null) return b;
        if (b == null) return a;
        return Math.max(a, b);
      };
      if (kind === 'elbowDiff') return function (m) {
        return m && m.elbowL != null && m.elbowR != null ? Math.abs(m.elbowL - m.elbowR) : null;
      };
      if (kind === 'ankBelow') return function (m) {
        if (!m) return null;
        if (m.ankBelowL != null && m.ankBelowR != null) return (m.ankBelowL + m.ankBelowR) / 2;
        return m.ankBelowL != null ? m.ankBelowL : m.ankBelowR;
      };
      if (kind === 'legSplit') return function (m) {
        if (!m || m.ankBelowL == null || m.ankBelowR == null || !(m.shW > 1e-4)) return null;
        return Math.abs(m.ankBelowL - m.ankBelowR) * (m.torso / m.shW);
      };
      return function () { return null; };
    }
    /** 在若干阶段内找连续超阈段，按 dir=max/min 取极值帧 */
    function scan(segList, getter, thrVal, dir, minDur, label, unit, digits, thrText) {
      var hits = [];
      (segList || []).forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var flags = idx.map(function (i) {
          var v = getter(M[i]);
          if (v == null) return false;
          return dir === 'min' ? v < thrVal : v > thrVal;
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, minDur).forEach(function (r) {
          var peak = idx[r.i0], peakVal = getter(M[peak]);
          for (var q = r.i0; q <= r.i1; q++) {
            var v = getter(M[idx[q]]);
            if (v == null) continue;
            if (dir === 'min' ? v < peakVal : v > peakVal) { peakVal = v; peak = idx[q]; }
          }
          var dev = dir === 'min' ? thrVal - peakVal : peakVal - thrVal;
          hits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: label, value: peakVal.toFixed(digits) + unit, threshold: thrText },
              { label: '偏差', value: (dir === 'min' ? '-' : '+') + dev.toFixed(digits) + unit },
              { label: '涉及关节', value: FLY_DEFS.__jointText || '' }
            ],
            text: label + ' ' + peakVal.toFixed(digits) + unit + '（阈值 ' + thrText + '，' + (dir === 'min' ? '低于' : '超出') + ' ' + dev.toFixed(digits) + unit + '）'
          });
        });
      });
      return hits;
    }
    function done(id, hits, thrObj, covNote) {
      setEntry(id, hits.length ? 'hit' : 'none', '', hits, thrObj, covNote);
    }

    // BF-ENTRY-001 入水深度与顺序不当：入水后前 0.2s 腕点相对肩的下沉量
    (function () {
      var list = segsOf('entry');
      if (!list.length) { setEntry('BF-ENTRY-001', 'na', '未切出入水阶段（entry）。', null, th.entryDepth); return; }
      var hits = [];
      var idxAll = [];
      list.forEach(function (sg) { idxAll = idxAll.concat(idxOf(sg)); });
      if (avail(idxAll, getterOf('maxDepth')) < 0.5) {
        setEntry('BF-ENTRY-001', 'na', '入水阶段手腕 / 肩关键点不可得，入水深度不可计算。', null, th.entryDepth); return;
      }
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var head = idx.filter(function (i) { return times[i] <= sg.startT + 0.2 + 0.001; });
        if (!head.length) head = idx.slice(0, Math.min(6, idx.length));
        var vals = head.map(function (i) { return getterOf('maxDepth')(M[i]); }).filter(function (v) { return v != null; });
        if (!vals.length) return;
        var med = medianVal(vals);
        if (med > th.entryDepth.v) {
          var peak = head[0], pv = -9;
          head.forEach(function (i) { var v = getterOf('maxDepth')(M[i]); if (v != null && v > pv) { pv = v; peak = i; } });
          hits.push({
            startT: sg.startT, endT: Math.min(sg.endT, sg.startT + 0.2), peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '入水腕低于肩', value: pv.toFixed(2) + ' 肩宽', threshold: th.entryDepth.text },
              { label: '偏差', value: '+' + (pv - th.entryDepth.v).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双肘、双腕' }
            ],
            text: '入水 0.2s 内腕低于肩 ' + pv.toFixed(2) + ' 肩宽（过深，阈值 ' + th.entryDepth.v.toFixed(2) + '）'
          });
        } else if (med < th.entryShallow.v) {
          var peak2 = head[0], pv2 = 9;
          head.forEach(function (i) { var v = getterOf('maxDepth')(M[i]); if (v != null && v < pv2) { pv2 = v; peak2 = i; } });
          hits.push({
            startT: sg.startT, endT: Math.min(sg.endT, sg.startT + 0.2), peakT: times[peak2], peakIdx: peak2,
            metrics: [
              { label: '入水腕低于肩', value: pv2.toFixed(2) + ' 肩宽', threshold: th.entryShallow.text },
              { label: '偏差', value: '-' + (th.entryShallow.v - pv2).toFixed(2) + ' 肩宽' },
              { label: '涉及关节', value: '双肩、双肘、双腕' }
            ],
            text: '入水 0.2s 内腕低于肩 ' + pv2.toFixed(2) + ' 肩宽（过浅，阈值 ' + th.entryShallow.v.toFixed(2) + '）'
          });
        }
      });
      done('BF-ENTRY-001', hits, th.entryDepth);
    })();

    // BF-ENTRY-002 抱水过宽
    (function () {
      var list = segsOf('entry');
      if (!list.length) { setEntry('BF-ENTRY-002', 'na', '未切出入水阶段（entry）。', null, th.entryLat); return; }
      FLY_DEFS.__jointText = '双肩、双肘、双腕';
      done('BF-ENTRY-002', scan(list, getterOf('maxLat'), th.entryLat.v, 'max', 0.2, '腕横向位移', ' 肩宽', 2, th.entryLat.text), th.entryLat);
    })();

    // BF-PULL-001 直臂划水
    (function () {
      var list = segsOf('pull');
      if (!list.length) { setEntry('BF-PULL-001', 'na', '未切出抱水与推水阶段（pull）。', null, th.pullElbow); return; }
      FLY_DEFS.__jointText = '双肘、双腕';
      done('BF-PULL-001', scan(list, getterOf('minElbow'), th.pullElbow.v, 'max', 0.3, '最小肘角', '°', 0, th.pullElbow.text), th.pullElbow);
    })();

    // BF-PULL-002 推水不完整 / 提前出水：pull 末 15% 腕点仍在髋线之上
    (function () {
      var list = segsOf('pull');
      if (!list.length) { setEntry('BF-PULL-002', 'na', '未切出抱水与推水阶段（pull）。', null, th.pullEndHip); return; }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var tail = idx.filter(function (i) { return times[i] >= sg.endT - (sg.endT - sg.startT) * 0.15; });
        if (!tail.length) return;
        var vv = tail.map(function (i) {
          var m = M[i];
          if (!m) return null;
          var a = m.hipWL, b = m.hipWR;
          if (a == null && b == null) return null;
          return a == null ? b : (b == null ? a : Math.max(a, b));
        }).filter(function (v) { return v != null; });
        if (!vv.length) return;
        var med = medianVal(vv);
        if (med > th.pullEndHip.v) {
          var peak = tail[0], pv = -9;
          tail.forEach(function (i) {
            var m = M[i]; if (!m) return;
            var a = m.hipWL, b = m.hipWR;
            var v = a == null && b == null ? null : (a == null ? b : (b == null ? a : Math.max(a, b)));
            if (v != null && v > pv) { pv = v; peak = i; }
          });
          hits.push({
            startT: sg.endT - (sg.endT - sg.startT) * 0.15, endT: sg.endT, peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '腕点高于髋线', value: pv.toFixed(2) + ' 躯干长', threshold: th.pullEndHip.text },
              { label: '偏差', value: '+' + (pv - th.pullEndHip.v).toFixed(2) + ' 躯干长' },
              { label: '涉及关节', value: '双肩、双腕、双髋' }
            ],
            text: '推水末腕点仍高于髋线 ' + pv.toFixed(2) + ' 躯干长（阈值 ' + th.pullEndHip.v.toFixed(2) + '，判提前出水）'
          });
        }
      });
      done('BF-PULL-002', hits, th.pullEndHip);
    })();

    // BF-PULL-003 换气抬头过高
    (function () {
      var list = segsOf('pull');
      if (!list.length) { setEntry('BF-PULL-003', 'na', '未切出抱水与推水阶段（pull）。', null, th.pullPitch); return; }
      if (view !== 'side') { setEntry('BF-PULL-003', 'na', viewLabel + '无法判断躯干俯仰角（沿视线方向退化），不出结论。', null, th.pullPitch); return; }
      FLY_DEFS.__jointText = '头、颈、双肩';
      done('BF-PULL-003', scan(list, getterOf('pitch'), th.pullPitch.v, 'max', 0.2, '躯干俯仰峰值', '°', 0, th.pullPitch.text), th.pullPitch);
    })();

    // BF-PULL-004 抬头时机错位（部分覆盖：派生量）
    (function () {
      var list = segsOf('pull');
      if (!list.length) { setEntry('BF-PULL-004', 'na', '未切出抱水与推水阶段（pull）。', null, { text: '抬头偏离后 1/3 > ' + th.pullTiming.toFixed(2) + 's', cfg: true }, FLY_PARTIAL_NOTE['BF-PULL-004']); return; }
      if (view !== 'side') { setEntry('BF-PULL-004', 'na', viewLabel + '看不到头部俯仰启动点，按规范不可判。', null, { text: '抬头偏离后 1/3 > ' + th.pullTiming.toFixed(2) + 's', cfg: true }, FLY_PARTIAL_NOTE['BF-PULL-004']); return; }
      var hits = [];
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var peak = idx[0], pv = -1;
        idx.forEach(function (i) { var m = M[i]; if (m && m.pitch > pv) { pv = m.pitch; peak = i; } });
        var target = sg.startT + (sg.endT - sg.startT) * 0.7;
        var off = Math.abs(times[peak] - target);
        if (off > th.pullTiming) {
          hits.push({
            startT: sg.startT, endT: sg.endT, peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '抬头启动相对位置', value: (((times[peak] - sg.startT) / (sg.endT - sg.startT)) * 100).toFixed(0) + '%', threshold: '后 1/3（70% 附近）' },
              { label: '偏移', value: off.toFixed(2) + 's', threshold: th.pullTiming.toFixed(2) + 's' },
              { label: '涉及关节', value: '头、颈、双肩' }
            ],
            text: '抬头峰值距 pull 段 70% 位置 ' + off.toFixed(2) + 's（阈值 ' + th.pullTiming.toFixed(2) + 's）：派生量，draft / shadow'
          });
        }
      });
      setEntry('BF-PULL-004', hits.length ? 'hit' : 'none', '', hits, { text: '抬头偏离后 1/3 > ' + th.pullTiming.toFixed(2) + 's', cfg: true }, FLY_PARTIAL_NOTE['BF-PULL-004']);
    })();

    // BF-EXIT-001 打腿膝过度弯曲
    (function () {
      var list = segsOf('exit');
      if (!list.length) { setEntry('BF-EXIT-001', 'na', '未切出出水与第二次打腿阶段（exit）。', null, th.exitKnee); return; }
      if (view !== 'side') { setEntry('BF-EXIT-001', 'na', viewLabel + '双腿沿视线重叠，无法判断下打膝角。', null, th.exitKnee); return; }
      FLY_DEFS.__jointText = '双髋、双膝、双踝';
      done('BF-EXIT-001', scan(list, getterOf('minKnee'), th.exitKnee.v, 'min', 0.2, '下打最小膝角', '°', 0, th.exitKnee.text), th.exitKnee);
    })();

    // BF-EXIT-002 两次打腿与划手节奏错位（部分覆盖：派生量）
    (function () {
      var list = segsOf('exit');
      var pulls = segsOf('pull');
      if (!list.length || !pulls.length) {
        setEntry('BF-EXIT-002', 'na', '未切出 pull / exit 阶段，无法比较第二次下打与推水的相位。', null, { text: '第二次下打偏移 > ' + th.kickOffset.toFixed(2) + 's', cfg: true }, FLY_PARTIAL_NOTE['BF-EXIT-002']);
        return;
      }
      var hits = [];
      var pullEnd = pulls[pulls.length - 1].endT;
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var sig = idx.map(function (i) { return { i: i, v: getterOf('ankBelow')(M[i]) }; }).filter(function (x) { return x.v != null; });
        if (sig.length < 3) return;
        var peak = sig[0];
        sig.forEach(function (x) { if (x.v > peak.v) peak = x; });
        var off = Math.abs(times[peak.i] - pullEnd);
        var cyc = Math.max(0.3, sg.endT - sg.startT);
        if (off > th.kickOffset || off > cyc * 0.15) {
          hits.push({
            startT: sg.startT, endT: sg.endT, peakT: times[peak.i], peakIdx: peak.i,
            metrics: [
              { label: '第二次下打峰值', value: times[peak.i].toFixed(2) + 's', threshold: 'pull 末至 exit 中段' },
              { label: '相对 pull 终点偏移', value: off.toFixed(2) + 's', threshold: th.kickOffset.toFixed(2) + 's' },
              { label: '涉及关节', value: '双髋、双膝、双踝' }
            ],
            text: '第二次下打峰值距 pull 终点 ' + off.toFixed(2) + 's：派生量，draft / shadow'
          });
        }
      });
      setEntry('BF-EXIT-002', hits.length ? 'hit' : 'none', '', hits, { text: '第二次下打偏移 > ' + th.kickOffset.toFixed(2) + 's', cfg: true }, FLY_PARTIAL_NOTE['BF-EXIT-002']);
    })();

    // BF-EXIT-003 暂不支持
    setEntry('BF-EXIT-003', 'unsup', '暂不支持：指标字典没有踝关节角 / 跖屈角，只能用踝相对髋的幅度间接推断，可信度低。正式入规则前需按规则库 3.4 增加踝关节角指标并升级主版本；当前只作训练标签与人工复核线索。');

    // BF-EXIT-004 蝶泳腿分开打腿（部分覆盖：只判左右对称差）
    (function () {
      var list = segsOf('exit');
      if (!list.length) { setEntry('BF-EXIT-004', 'na', '未切出出水与第二次打腿阶段（exit）。', null, { text: '内踝间距 > ' + th.legGap.toFixed(2) + ' 肩宽或左右膝角差 > ' + th.kneeDiff.toFixed(0) + '°', cfg: true }, FLY_PARTIAL_NOTE['BF-EXIT-004']); return; }
      var segHits = [];
      list.forEach(function (sg) {
        var idx = idxOf(sg);
        if (!idx.length) return;
        var flags = idx.map(function (i) {
          var m = M[i];
          if (!m) return false;
          var split = getterOf('legSplit')(m);
          var kd = getterOf('elbowDiff')(m);
          return (split != null && split > th.legGap) || (m.kneeL != null && m.kneeR != null && Math.abs(m.kneeL - m.kneeR) > th.kneeDiff);
        });
        runFlags(idx.map(function (i) { return times[i]; }), flags, 0.2).forEach(function (r) {
          var peak = idx[r.i0], maxSplit = 0, maxKd = 0;
          for (var q = r.i0; q <= r.i1; q++) {
            var m = M[idx[q]]; if (!m) continue;
            var split = getterOf('legSplit')(m);
            if (split != null && split > maxSplit) { maxSplit = split; peak = idx[q]; }
            if (m.kneeL != null && m.kneeR != null) maxKd = Math.max(maxKd, Math.abs(m.kneeL - m.kneeR));
          }
          segHits.push({
            startT: times[idx[r.i0]], endT: times[idx[r.i1]], peakT: times[peak], peakIdx: peak,
            metrics: [
              { label: '内踝间距', value: maxSplit.toFixed(2) + ' 肩宽', threshold: th.legGap.toFixed(2) + ' 肩宽' },
              { label: '左右膝角差', value: Math.round(maxKd) + '°', threshold: th.kneeDiff.toFixed(0) + '°' },
              { label: '涉及关节', value: '双膝、双踝' }
            ],
            text: '内踝间距 ' + maxSplit.toFixed(2) + ' 肩宽、左右膝角差 ' + Math.round(maxKd) + '°：相位差为派生量，规则库未收录'
          });
        });
      });
      setEntry('BF-EXIT-004', segHits.length ? 'hit' : 'none', '', segHits,
        { text: '内踝间距 > ' + th.legGap.toFixed(2) + ' 肩宽或左右膝角差 > ' + th.kneeDiff.toFixed(0) + '°', cfg: true }, FLY_PARTIAL_NOTE['BF-EXIT-004']);
    })();

    // BF-RECOVERY-001 空中移臂过高（部分覆盖：空中段不可见）
    (function () {
      var list = segsOf('recovery');
      if (!list.length) { setEntry('BF-RECOVERY-001', 'na', '未切出空中移臂阶段（recovery）。', null, th.recoverAbove, FLY_PARTIAL_NOTE['BF-RECOVERY-001']); return; }
      FLY_DEFS.__jointText = '双肩、双肘、双腕';
      done('BF-RECOVERY-001', scan(list, getterOf('maxAbove'), th.recoverAbove.v, 'max', 0.1, '腕高于肩', ' 肩宽', 2, th.recoverAbove.text), th.recoverAbove, FLY_PARTIAL_NOTE['BF-RECOVERY-001']);
    })();

    // BF-RECOVERY-002 双臂不同时对称
    (function () {
      var list = segsOf('recovery');
      if (!list.length) { setEntry('BF-RECOVERY-002', 'na', '未切出空中移臂阶段（recovery）。', null, th.asymElbow); return; }
      FLY_DEFS.__jointText = '双肩、双肘、双腕';
      done('BF-RECOVERY-002', scan(list, getterOf('elbowDiff'), th.asymElbow.v, 'max', 0.2, '左右肘角差', '°', 0, th.asymElbow.text), th.asymElbow);
    })();

    // BF-CYCLE-001 躯干起伏过大
    (function () {
      var thr = { text: th.cyclePitch.text };
      if (view !== 'side') { setEntry('BF-CYCLE-001', 'na', viewLabel + '无法判断躯干俯仰的周期起伏，不出结论。', null, th.cyclePitch); return; }
      if (!cycles.length) { setEntry('BF-CYCLE-001', 'na', '未切出完整蝶泳周期。', null, th.cyclePitch); return; }
      var hits = [];
      cycles.forEach(function (cy) {
        var idx = framesBetween(times, cy.startT, cy.endT);
        var vals = [];
        idx.forEach(function (i) { if (M[i] && M[i].pitch != null) vals.push({ i: i, v: M[i].pitch }); });
        if (vals.length < 5) return;
        var mx = vals[0], mn = vals[0];
        vals.forEach(function (x) { if (x.v > mx.v) mx = x; if (x.v < mn.v) mn = x; });
        var range = mx.v - mn.v;
        if (range > th.cyclePitch.v) {
          hits.push({
            startT: cy.startT, endT: cy.endT, peakT: times[mx.i], peakIdx: mx.i,
            metrics: [
              { label: '俯仰峰谷差', value: Math.round(range) + '°', threshold: th.cyclePitch.text },
              { label: '偏差', value: '+' + Math.round(range - th.cyclePitch.v) + '°' },
              { label: '涉及关节', value: '双肩、双髋' }
            ],
            text: '周期内躯干俯仰峰谷差 ' + Math.round(range) + '°（阈值 ' + th.cyclePitch.v.toFixed(0) + '°）'
          });
        }
      });
      setEntry('BF-CYCLE-001', hits.length ? 'hit' : 'none', '', hits, thr);
    })();

    // 阶段分母：本趟每个阶段切出的周期数，供课评写“8 次换气中 5 次……”；只计数，不参与判罚。
    var flyTotals = {
      entry: segsOf('entry').length, pull: segsOf('pull').length,
      exit: segsOf('exit').length, recovery: segsOf('recovery').length,
      cycle: cycles.length
    };
    out.phaseTotals = flyTotals;
    var FLY_STAGE_PHASE = { entry: 'entry', pull: 'pull', exit: 'exit', recovery: 'recovery', '全周期': 'cycle' };
    out.entries.forEach(function (e) {
      var pk = FLY_STAGE_PHASE[e.stage];
      if (!pk) return;
      e.phaseKey = pk;
      e.phaseTotal = flyTotals[pk] || 0;
      e.hitCycles = distinctSegCount(e.segments);
    });

    out.entries.sort(function (a, b) { return FLY_ORDER.indexOf(a.id) - FLY_ORDER.indexOf(b.id); });
    out.summary = summarize(out);
    return out;
  }

  // ---------------------------------------------------------------- 播放区
  /** 球类条目按 id 查（游泳 items 与球类 ballItems 各自独立，只在播放器入口合并查找） */
  function findBallItem(id) {
    for (var i = 0; i < ballItems.length; i++) if (ballItems[i].id === id) return ballItems[i];
    return null;
  }
  /** 播放器统一取条目：先游泳、再球类；两边数据互不写入 */
  function findAnyItem(id) {
    return findJudgeItem(id) || findBallItem(id);
  }

  /** V0.402：播放器状态区的推理后端标识。
   *  标注的是“这段结果的识别实际跑在哪条后端上”，来源是入库时记录的 stats.backend；
   *  强制指定但降级时写出降级原因，旧记录（无后端字段）明确标“未记录”。 */
  function renderBackendBadge(item) {
    if (!playerBackendEl) return;
    var st = item && item.result && item.result.stats;
    var b = st && st.backend;
    playerBackendEl.hidden = false;
    playerBackendEl.classList.remove('is-gpu', 'is-cpu', 'is-degraded');
    if (!b) {
      playerBackendEl.classList.add('is-cpu');
      playerBackendEl.textContent = '后端未记录 · 旧记录';
      playerBackendEl.title = '该记录在 V0.401 及更早版本生成，没有记录推理后端；重新上传同一条视频即可看到后端标识与单次耗时。';
      return;
    }
    var txt = backendLabel(b.actual);
    if (b.requested === 'webgpu' && b.actual !== 'webgpu') {
      playerBackendEl.classList.add('is-degraded');
      txt += ' · WebGPU 不可用';
    } else if (b.actual === 'webgpu') {
      playerBackendEl.classList.add('is-gpu');
    } else {
      playerBackendEl.classList.add('is-cpu');
      if (b.requested === 'wasm') txt += ' · 强制';
    }
    if (b.actual === 'webgpu' && b.adapter) txt += ' · ' + b.adapter;
    playerBackendEl.textContent = txt;
    var detAvg = st.detRuns ? st.detMs / st.detRuns : 0;
    var poseAvg = st.poseRuns ? st.poseMs / st.poseRuns : 0;
    playerBackendEl.title = '识别后端：' + backendLabel(b.actual)
      + (b.requested !== 'default' ? '（URL 指定 backend=' + b.requested + '）' : '（默认）')
      + (b.degraded || (b.requested === 'webgpu' && b.actual !== 'webgpu')
        ? '\n降级原因：' + (b.reason || '未知') : '')
      + '\n检测单次：' + detAvg.toFixed(0) + ' ms（' + (st.detRuns || 0) + ' 次）'
      + '\n姿态单次：' + poseAvg.toFixed(0) + ' ms／人（' + (st.poseRuns || 0) + ' 人次）'
      + '\n端到端：' + (st.msPerFrame || 0) + ' ms／帧 · 共 ' + (item.result.count || 0) + ' 帧';
  }

  function openPlayer(id) {
    var item = findAnyItem(id);
    if (!item || item.status !== 'ready' || !item.result) return;
    var isBall = !!item.sport;
    activeId = id;
    listWrap.hidden = true;
    player.hidden = false;
    playerName.textContent = item.name;
    // 播放时常驻显示归属：游泳按自动识别视角；球类按项目 / 目录 / 视角
    if (playerViewEl) {
      if (isBall) {
        var bsp = ballSportMeta(item.sport);
        var bvm = ballViewMeta(item.viewKey);
        playerViewEl.textContent = (bsp ? bsp.name : item.sport) + ' · ' +
          ballDirName(item.kind) + ' · ' + (bvm ? bvm.name : '');
      } else {
        var pv = judgeViewOfItem(item);
        var catTag = item.drownCat ? drownCatLabel(item.drownCat, item.drownMedium) + ' · ' : '';
        playerViewEl.textContent = catTag + (pv.pending ? '视角待识别'
          : (pv.key ? '该视频属于「' + viewName(pv.key) + '」' : '该视频无法判断视角'));
      }
      playerViewEl.hidden = false;
    }
    var st = item.result.stats;
    var al = item.result.align;
    playerHint.textContent = '人体框 + 骨骼点 · 多人多框 · 逐帧 ' + item.result.count + ' 帧 · ' +
      (Number.isInteger(item.result.fps) ? item.result.fps : item.result.fps.toFixed(1)) + ' fps' +
      (al ? ' · 对齐 ' + al.maxGapMs + 'ms/' + al.maxGapFrames + ' 源帧' : '') +
      (st ? ' · 识别耗时 ' + (st.totalMs / 1000).toFixed(1) + 's' : '') +
      (item.result.boxes ? '' : ' · 旧版记录：无方框数据，重新上传可生成') +
      (item.result.version === 2 ? ' · 旧版记录：无骨骼点，重新上传可生成' : '');
    renderBackendBadge(item);
    // 球类没有判错规则：只做骨骼识别，结果区固定标注，不伪造判罚
    if (playerRuleNote) {
      playerRuleNote.hidden = !isBall;
      playerRuleNote.textContent = isBall ? BALL_NO_RULE + '；本页只展示识别结果，不作裁决。' : '';
    }
    // 进入播放器时重置上一次的失败提示；若 9 秒内仍无任何画面数据，则按缓存失效提示
    clearTimeout(openPlayerGuard);
    playerHint.classList.remove('is-warn');
    openPlayerGuard = setTimeout(function () {
      if (activeId !== id || videoEl.readyState >= 1) return;
      playerHint.textContent = '⚠ 视频 9 秒内没有加载出画面：本地缓存可能已失效，请删除该条后重新上传';
      playerHint.classList.add('is-warn');
    }, 9000);

    // 显示开关按视频恢复，默认都开
    swBoxes.checked = item.showBoxes !== false;
    swBones.checked = item.showBones !== false && hasAnyKeypoints(item);
    syncDisplaySwitch();

    // V0.355 口部提示：默认关闭；球类不提供入口（保持原样）
    if (swMouthWrap) swMouthWrap.hidden = isBall;
    if (swMouth) {
      item.mouthOn = false;
      swMouth.checked = false;
      renderMouthPanel(item);
    }

    if (videoEl.dataset.id !== id) {
      videoEl.dataset.id = id;
      videoEl.src = item.url;
      videoEl.load();
    }
    videoEl.currentTime = 0;
    render();
    layoutOverlay();
    alertBadge.on = false;
    alertBadge.segIdx = -1;
    if (isBall) {
      // 球类：只叠加方框 / 骨骼点，不进入水面、分段、判错、轨迹面板
      activeWater = null;
      waterPanel.hidden = true;
      phasePanel.hidden = true;
      judgePanel.hidden = true;
      if (tracePanel) { tracePanel.hidden = true; tracePanel.innerHTML = ''; }
    } else {
      // 已有判定但缓存里没有加密帧（如刷新后重开）：后台补跑命中段加密
      if (item.judge && item.judge.hits && item.judge.hits.length && !item.result.dense) {
        refineHitFrames(item);
      }
      // 超时阈值按视频保存：切视频时恢复该视频已确认的 X（没设过就清空输入）
      alertXSec = item.alertX != null ? Number(item.alertX) : null;
      alertInput.value = alertXSec != null ? String(alertXSec) : '';
      openWater(item);
      renderPhases(item);
      renderJudgePanel(item);
      showTracePanel(tracePanel, item);
    }
    videoEl.play().catch(function () { /* 自动播放被拦截时忽略 */ });
  }

  function closePlayer() {
    activeId = null;
    player.hidden = true;
    listWrap.hidden = false;
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    videoEl.dataset.id = '';
    playerName.textContent = '';
    if (playerViewEl) { playerViewEl.textContent = ''; playerViewEl.hidden = true; }
    if (playerRuleNote) { playerRuleNote.textContent = ''; playerRuleNote.hidden = true; }
    playerHint.textContent = '';
    endCalib(false);
    activeWater = null;
    waterPanel.hidden = true;
    phasePanel.hidden = true;
    phaseBar.innerHTML = '';
    phaseList.innerHTML = '';
    lastPhaseIdx = -1;
    judgePanel.hidden = true;
    judgeList.innerHTML = '';
    judgeMeta.textContent = '';
    if (tracePanel) {
      tracePanel.hidden = true;
      tracePanel.innerHTML = '';
      tracePanel.dataset.traceId = '';
    }
    if (mouthPanel) {
      mouthPanel.hidden = true;
      mouthTrack.innerHTML = '';
      mouthNote.textContent = '';
    }
  }

  function activeResult() {
    var item = findAnyItem(activeId);
    return item && item.status === 'ready' ? item.result : null;
  }

  function activeItem() {
    return findAnyItem(activeId) || null;
  }

  // ---------------------------------------------------------------- 判错面板
  var COVERAGE_TEXT = '本次覆盖 8/10 类错误：滑行不足（BR-GLIDE-001）、划手过大（BR-OUT-001）、划水过深（BR-OUT-002）、收手不伸（BR-IN-001）、换气抬头过高（BR-IN-002）、收腿过大（BR-KICK-001）、蹬腿不对称（BR-KICK-003）、身体起伏过大（BR-CYCLE-001）。暂不支持：手腿配合（BR-IN-003，需重叠分段能力）、翻脚（外翻不足或踝未勾起；BR-KICK-002，指标字典缺踝关节角 / 外翻角）。';
  var FLY_COVERAGE = '蝶泳覆盖 13 类（draft / shadow；四段 phase 枚举已登记，规则未完成校准，不作为竞赛裁决依据）：可判 8 类（BF-ENTRY-001、BF-ENTRY-002、BF-PULL-001、BF-PULL-002、BF-PULL-003、BF-EXIT-001、BF-RECOVERY-002、BF-CYCLE-001）；部分覆盖 4 类（BF-PULL-004、BF-EXIT-002、BF-EXIT-004、BF-RECOVERY-001，依据派生指标）；暂不支持 1 类（BF-EXIT-003，缺踝关节角 / 跖屈角指标）。阈值优先由标准视频统计量标定，缺失回退“初值，未标定”。';
  var DROWN_COVERAGE = '溺水判定：按《溺水阶段配置表》驱动的最简口径——满足判定口径且连续水下达到阈值即判溺水；规范 10 类事件仍未接入，结论不等同于规范判定。整框水下观察值（累计 / 最长连续）与判定结论分区展示。';

  function fmtT(t) { return Number(t || 0).toFixed(2) + 's'; }

  /** 同泳姿标准盘点：区分“没有标准 / 都在别的视角 / 未完成标注 / 识别未完成”，用于把灰按钮原因写清楚。
   *  V0.400：按当前入口取集合——犯规动作只盘点裁判侧「正确动作」，不读培训侧。 */
  function judgeStdCensus(stKey, autoKey) {
    var c = { total: 0, otherView: 0, unannotated: 0, unready: 0, otherViews: {} };
    judgeStdPool().forEach(function (s) {
      if (isDrownRec(s) || strokeOf(s) !== stKey) return;
      c.total++;
      if (!s.annotated) { c.unannotated++; return; }
      if (s.status !== 'ready') { c.unready++; return; }
      if (viewKeyOf(s) !== autoKey) {
        c.otherView++;
        var vn = viewName(viewKeyOf(s));
        c.otherViews[vn] = (c.otherViews[vn] || 0) + 1;
      }
    });
    return c;
  }

  function setJudgeNotice(title, detail, action) {
    if (!judgeNotice) return;
    if (!title) {
      judgeNotice.hidden = true;
      judgeNotice.innerHTML = '';
      return;
    }
    var html = '<b class="judge-notice-title">' + escapeHtml(title) + '</b>' +
      '<span class="judge-notice-text">' + escapeHtml(detail) + '</span>';
    if (action && action.kind === 'std') {
      html += '<button class="btn judge-notice-go" type="button" data-std-go data-stroke="' +
        escapeHtml(action.stroke) + '" data-view="' + escapeHtml(action.view) + '">' +
        escapeHtml(action.label) + '</button>';
    } else if (action && action.kind === 'view') {
      html += '<button class="btn judge-notice-go" type="button" data-go-view="' +
        escapeHtml(action.view) + '">' + escapeHtml(action.label) + '</button>';
    }
    judgeNotice.className = 'judge-notice is-warn';
    judgeNotice.innerHTML = html;
    judgeNotice.hidden = false;
  }

  /** 从判定提示直接跳到标准库同泳姿同视角的上传入口。
   *  V0.400：犯规动作侧落到「裁判辅助 → 正确动作」，待判 / 防溺水侧仍落到「标准动作库」。 */
  function gotoStdUpload(strokeKey, viewKey) {
    if (isEntryKey(strokeKey)) { curEntry = strokeKey; saveEntry(strokeKey); }
    if (viewMeta(viewKey)) {
      stdViewSel = viewKey;
      stdViewByStroke[curEntry] = viewKey;
      saveStdViewMap(stdViewByStroke);
    }
    if (navSrc === 'ref') {
      navSetOpen('ref', true);
      navSetOpen('ref:ok', true);
      navSetOpen('ref:ok:' + curEntry, true);
    } else {
      navSetOpen('std', true);
      navSetOpen('std:' + curEntry, true);
    }
    setTab('std');
    render();
  }

  if (judgeNotice) {
    judgeNotice.addEventListener('click', function (e) {
      var goStd = e.target && e.target.closest ? e.target.closest('[data-std-go]') : null;
      if (goStd) {
        gotoStdUpload(goStd.getAttribute('data-stroke'), goStd.getAttribute('data-view'));
        return;
      }
      var goView = e.target && e.target.closest ? e.target.closest('[data-go-view]') : null;
      if (goView) {
        var k = goView.getAttribute('data-go-view');
        if (viewMeta(k)) {
          curJudgeView = k;
          judgeViewAuto = false;
          judgeViewByEntry[curEntry] = k;
          saveJudgeViewMap(judgeViewByEntry);
          render();
        }
      }
    });
  }

  /** V0.376：溺水「比对标准」改为读「防溺水 → 正确视频」的同视角记录。
   *  水上四视角映射到「水上视角」、水下四视角映射到「水下视角」；
   *  只做参照选择与展示，不参与溺水判定、阈值与告警。 */
  function drownRefMediumOf(viewKey) {
    var vm = viewMeta(viewKey);
    return vm ? vm.medium : '';
  }

  function drownRefList(item, viewKey) {
    var medium = drownRefMediumOf(viewKey);
    return items.filter(function (it) {
      if (!it || it.id === item.id) return false;
      if (!isDrownRec(it)) return false;
      if (it.drownCat !== 'correct') return false;
      if (medium && it.drownMedium !== medium) return false;
      return true;
    }).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }

  function drownRefOptionText(it) {
    var tail = it.status === 'ready' ? '' : (it.status === 'failed' ? ' · 识别失败' : ' · 识别中');
    return it.name + '（' + fmtDuration(it.duration) + tail + '）';
  }

  function setJudgeRefLine(name) {
    if (!judgeRef) return;
    if (!name) {
      judgeRef.hidden = true;
      judgeRef.textContent = '';
      return;
    }
    judgeRef.hidden = false;
    judgeRef.textContent = '参照：' + name;
  }

  function renderJudgePanel(item) {
    // 球类没有判错规则：不渲染判错面板，结果区由球类视图/播放器固定提示
    if (!item || item.sport) { judgePanel.hidden = true; return; }
    setJudgeNotice(null);
    judgePanel.hidden = false;
    judgeRunBtn.textContent = '开始辅助核查';
    if (judgeGoCorrect) judgeGoCorrect.hidden = true;
    setJudgeRefLine('');
    if (isDrownRec(item)) {
      judgeRunBtn.textContent = '运行溺水判定';
      var dav = ensureAutoView(item);
      var drownKey = dav && dav.key && !dav.unknown ? dav.key : '';
      if (judgeViewNote) {
        judgeViewNote.textContent = !dav ? '自动判视角：识别结果不可用 · 实验性功能，准确率未量化。'
          : (drownKey ? '自动判视角：' + viewName(drownKey) + '（置信度 ' + Math.round(dav.conf * 100) + '%）· 实验性功能，准确率未量化。'
            : '自动判视角：无法判断视角（置信度 ' + Math.round(dav.conf * 100) + '%），该视频不参与判错 · 实验性功能，准确率未量化。');
      }
      // V0.376：参照来源改为「防溺水 → 正确视频」同视角记录
      // 水上四视角 → 水上视角，水下四视角 → 水下视角；只影响下拉选项与展示，不参与判定。
      var drownRefs = drownRefList(item, drownKey);
      var drownRefMedium = drownRefMediumOf(drownKey);
      judgeCoverage.textContent = DROWN_COVERAGE;
      judgeRunBtn.disabled = false;
      judgeRunBtn.removeAttribute('aria-disabled');
      var dopts = '<option value="">（可选）不选标准，仅查看观察值</option>';
      drownRefs.forEach(function (r) {
        dopts += '<option value="' + r.id + '">' + escapeHtml(drownRefOptionText(r)) + '</option>';
      });
      stdPick.innerHTML = dopts;
      stdPick.disabled = false;
      if (judgeGoCorrect) judgeGoCorrect.hidden = drownRefs.length > 0 || !drownRefMedium;
      var pickedRef = item.drownRefId
        ? drownRefs.filter(function (r) { return r.id === item.drownRefId; })[0] : null;
      stdPick.value = pickedRef ? pickedRef.id : '';
      setJudgeRefLine(pickedRef ? pickedRef.name
        : (item.judge && item.judge.scene === 'drown' ? (item.judge.refName || '') : ''));
      judgeHint.textContent = '按《溺水阶段配置表》做最简判定：满足判定口径且连续水下达到阈值即判溺水，并给出触发时刻、持续时长、阈值与配置版本；规范十类事件未接入，结论不等同于规范判定。'
        + (drownKey && !drownRefs.length ? '该视角暂无「正确视频」记录，可点右侧「去上传正确视频（同视角）」；不选标准仍可查看观察值。' : '');
      if (item.judge && item.judge.scene === 'drown') renderJudgeResult(item);
      else {
        judgeBadge.textContent = '未判定';
        judgeBadge.className = 'judge-badge';
        judgeMeta.textContent = '事件类型：溺水（不是泳姿）';
        judgeList.innerHTML = '<div class="judge-warn">尚未运行溺水判定。点上方「运行溺水判定」后按《溺水阶段配置表》输出结论与整框水下观察值。</div>';
      }
      return;
    }
    var stKey = strokeOf(item);
    var sm = strokeMeta(stKey);
    // 溺水标准不是泳姿标准，不能进入泳姿判错的可选列表
    // V0.400：参照只取当前入口自己的标准集合（犯规动作 → refStandards，待判 → standards）
    var annotated = judgeStdPool().filter(function (s) {
      return s.annotated && s.status === 'ready' && !isDrownRec(s) && strokeOf(s) === stKey;
    });
    judgeCoverage.textContent = sm.key === 'fly' ? FLY_COVERAGE : (sm.key === 'breast' ? COVERAGE_TEXT : '');
    // V0.363：蛙泳固定状态条。蛙泳代码里 draft:false，不能依赖 draft 分支，这里直接固定显示；
    // 其他泳姿原有 draft 提示（judgeHint / 标准库能力边界）保持不变。
    if (judgeRuleState) {
      judgeRuleState.hidden = sm.key !== 'breast';
      judgeRuleState.textContent = '规则状态：draft｜阈值未校准｜非竞赛裁决';
    }

    // 自动判视角：待判视频没有视角选择入口，识别完成后由关键点 + 水面边缘判定
    var avAuto = ensureAutoView(item);
    var autoKey = avAuto && avAuto.key && !avAuto.unknown ? avAuto.key : '';
    if (judgeViewNote) {
      var faceNote = ' 面部线索已精简为 16 点（双眼 + 内唇），眉/鼻/下颌不再参与，正前/正后判别可靠性下降。';
      if (!avAuto) {
        judgeViewNote.textContent = '自动判视角：识别结果不可用 · 实验性功能，准确率未量化。' + faceNote;
      } else if (autoKey) {
        judgeViewNote.textContent = '自动判视角：' + viewName(autoKey) +
          '（置信度 ' + Math.round(avAuto.conf * 100) + '%）· 实验性功能，准确率未量化。' + faceNote;
      } else {
        judgeViewNote.textContent = '自动判视角：无法判断视角（置信度 ' +
          Math.round(avAuto.conf * 100) + '%），该视频不参与判错 · 实验性功能，准确率未量化。' + faceNote;
      }
    }

    if (!sm.judge) {
      stdPick.innerHTML = '<option value="">（' + sm.name + '暂未接入判定）</option>';
      stdPick.disabled = true;
      judgeRunBtn.disabled = true;
      judgeRunBtn.setAttribute('aria-disabled', 'true');
      judgeHint.textContent = sm.name + '暂未接入判定规则，可先上传视频按泳姿归档，规则接入后再判定。';
      setJudgeNotice(sm.name + '暂未接入判定',
        sm.name + '目前没有判定规则，按钮不可用；当前可判定的是蛙泳与蝶泳。');
      judgeBadge.textContent = '未接入判定';
      judgeBadge.className = 'judge-badge';
      judgeMeta.textContent = '';
      judgeList.innerHTML = '';
      return;
    }
    judgeRunBtn.removeAttribute('aria-disabled');
    if (!autoKey) {
      stdPick.innerHTML = '<option value="">（无法判断视角）</option>';
      stdPick.disabled = true;
      judgeRunBtn.disabled = true;
      judgeHint.textContent = '无法判断视角：该视频不参与判错。可换更清晰、主体更完整的素材后重试。';
      setJudgeNotice('无法判断视角',
        '自动判视角未达阈值（置信度 ' + Math.round(avAuto.conf * 100) + '%），该视频不参与判错；可换更清晰、主体更完整的素材后重试。');
      judgeBadge.textContent = '无法判断视角';
      judgeBadge.className = 'judge-badge';
      judgeMeta.textContent = '';
      judgeList.innerHTML = '';
      return;
    }
    // 只列同一视角的标准；该视角多条时由用户在下拉里选，不自动代选
    var viewStds = annotated.filter(function (s) { return viewKeyOf(s) === autoKey; });
    if (!viewStds.length) {
      var poolName = judgeStdPoolName();
      stdPick.innerHTML = '<option value="">（' +
        (navSrc === 'ref' ? '正确动作侧暂无该视角标准' : '该视角暂无标准') + '）</option>';
      stdPick.disabled = true;
      judgeRunBtn.disabled = true;
      judgeHint.textContent = '该视角（' + viewName(autoKey) + '）暂无标准动作，请先到「' + poolName +
        '」该视角页签下上传并标注。';
      judgeBadge.textContent = '缺同视角标准';
      judgeBadge.className = 'judge-badge';
      judgeMeta.textContent = '';
      judgeList.innerHTML = '';
      var cen = judgeStdCensus(stKey, autoKey);
      var det = '该视频自动识别为「' + viewName(autoKey) + '」（置信度 ' + Math.round(avAuto.conf * 100) + '%）。';
      if (!cen.total) {
        det += '「' + poolName + '」里还没有' + sm.name + '标准，请到「' + poolName + ' → ' + sm.name + ' → ' +
          viewName(autoKey) + '」上传并完成四段标注。';
      } else {
        var bits = [];
        var ovNames = Object.keys(cen.otherViews);
        if (cen.otherView) {
          bits.push(cen.otherView + ' 条在' + ovNames.map(function (n) { return '「' + n + '」'; }).join('、') + '视角');
        }
        if (cen.unannotated) bits.push(cen.unannotated + ' 条未完成四段标注');
        if (cen.unready) bits.push(cen.unready + ' 条识别未完成');
        det += '「' + poolName + '」同泳姿标准共 ' + cen.total + ' 条：' + bits.join('，') +
          '；没有「' + viewName(autoKey) + '」视角可用的标准。请到「' + poolName + ' → ' + sm.name + ' → ' +
          viewName(autoKey) + '」上传并完成四段标注。';
      }
      setJudgeNotice('缺「' + sm.name + ' · ' + viewName(autoKey) + '」标准动作', det,
        { kind: 'std', stroke: stKey, view: autoKey, label: '去上传「' + viewName(autoKey) + '」标准' });
      return;
    }
    stdPick.disabled = false;
    judgeRunBtn.disabled = false;
    // 视频自动识别视角与当前浏览页签不一致时，明确说明判定仍按视频自身视角取标准
    if (curJudgeView && curJudgeView !== 'unknown' && curJudgeView !== autoKey) {
      setJudgeNotice('该视频属于「' + viewName(autoKey) + '」，当前浏览页签为「' + viewName(curJudgeView) + '」',
        '判定始终使用视频自身识别的「' + viewName(autoKey) + '」视角标准，切页签不改变判定视角；下方下拉已按「' +
        viewName(autoKey) + '」筛选。',
        { kind: 'view', view: autoKey, label: '切到「' + viewName(autoKey) + '」' });
    }
    // 同视角多条标准时由用户自己选，不预设第一条
    var html = viewStds.length > 1
      ? '<option value="">（请选择：该视角共 ' + viewStds.length + ' 条）</option>' : '';
    viewStds.forEach(function (s) {
      html += '<option value="' + s.id + '">' + escapeHtml(s.name) + '（' + viewName(viewKeyOf(s)) + '）</option>';
    });
    stdPick.innerHTML = html;
    // V0.400：回显只认当前入口集合里的标准，不把对侧的标准带回来
    var prev = item && item.judge ? item.judge.stdId : null;
    var prevStd = prev ? pickFromPool(viewStds, prev) : null;
    if (prevStd && strokeOf(prevStd) === stKey && viewKeyOf(prevStd) === autoKey) {
      stdPick.value = prev;
    } else if (viewStds.length === 1) {
      stdPick.value = viewStds[0].id;
    } else {
      stdPick.value = '';
    }
    judgeHint.textContent = '选择一条标准动作后点「开始辅助核查」。' +
      (sm.draft ? sm.name + '结果为 draft / shadow：阶段枚举已登记，规则未完成批量验收，不得作为竞赛裁决结论。' : '判定只覆盖上方列出的错误类型。');
    if (item && item.judge && item.judge.stroke === stKey) renderJudgeResult(item);
    else {
      judgeBadge.textContent = '未判定';
      judgeBadge.className = 'judge-badge';
      judgeMeta.textContent = '';
      judgeList.innerHTML = '';
    }
  }

  // ---------------------------------------------------------------- 离线逐帧对齐：命中段二次加密
  var refineBusy = {};
  var refineRot = { canvas: null, ctx: null };

  /** 单帧检测 + 姿态（与首轮抽帧同一套阈值/旋转复核/合并规则） */
  function detectOnCanvas(canvas) {
    function rotDetect(srcCanvas) {
      if (!refineRot.canvas) {
        refineRot.canvas = document.createElement('canvas');
        refineRot.ctx = refineRot.canvas.getContext('2d', { willReadFrequently: true });
      }
      var rc = refineRot.canvas, rctx = refineRot.ctx;
      rc.width = srcCanvas.height;
      rc.height = srcCanvas.width;
      rctx.setTransform(1, 0, 0, 1, 0, 0);
      rctx.clearRect(0, 0, rc.width, rc.height);
      rctx.translate(0, rc.height);
      rctx.rotate(-Math.PI / 2);
      rctx.drawImage(srcCanvas, 0, 0);
      rctx.setTransform(1, 0, 0, 1, 0, 0);
      return detectPersons(detectInput(rc)).then(function (l) {
        if (l.length) return l;
        return detectPersons(detectInput(rc), DET_SCORE_FALLBACK);
      }).then(function (list) {
        return list.map(function (b) {
          return { x: srcCanvas.width - (b.y + b.h), y: b.x, w: b.h, h: b.w, score: b.score };
        });
      });
    }
    return detectPersons(detectInput(canvas)).then(function (list) {
      if (list.length) return list;
      return detectPersons(detectInput(canvas), DET_SCORE_FALLBACK);
    }).then(function (list) {
      var best = 0;
      for (var bi = 0; bi < list.length; bi++) if (list[bi].score > best) best = list[bi].score;
      if (list.length && best >= DET_RECHECK_SCORE) return list;
      return rotDetect(canvas).then(function (rot) {
        return rot.length ? mergeDetBoxes(list, rot) : list;
      });
    }).then(function (list) {
      var maxPose = Math.min(list.length, POSE_MAX_PERSONS);
      var klist = new Array(list.length);
      var pchain = Promise.resolve();
      for (var pi = 0; pi < maxPose; pi++) {
        (function (pIdx) {
          pchain = pchain.then(function () {
            var rect = cropRectFor(list[pIdx], canvas.width, canvas.height);
            if (!rect) return;
            return poseKeypoints(canvas, rect).then(function (full) {
              if (!full) return;
              var pts = trimKpts(full);
              var mean = bodyMean(pts);
              if (mean < POSE_MIN_MEAN) return;
              for (var q = 0; q < KPT_TOTAL; q++) {
                if (pts[q * 3 + 2] < KPT_SCORE_MIN) { pts[q * 3] = 0; pts[q * 3 + 1] = 0; }
              }
              klist[pIdx] = { k: pts, mean: mean };
            }).catch(function () { /* 加密帧允许单帧失败 */ });
          });
        })(pi);
      }
      return pchain.then(function () {
        return list.map(function (b, bi) {
          var o = {
            x: b.x / canvas.width, y: b.y / canvas.height,
            w: b.w / canvas.width, h: b.h / canvas.height,
            s: Math.round(b.score * 1000) / 1000
          };
          if (klist[bi]) { o.k = klist[bi].k; o.km = Math.round(klist[bi].mean * 1000) / 1000; }
          return o;
        });
      });
    });
  }

  function startRefineFrames(item, res, times, nativeFps) {
    return new Promise(function (resolve) {
      var video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = item.url;
      var canvas = makeFrameCanvas(res.srcW, res.srcH);
      var c2d = canvas.getContext('2d', { willReadFrequently: true });
      var tol = Math.max(0.004, Math.min(0.02, 0.5 / Math.max(1, nativeFps)));
      waitEvent(video, 'loadedmetadata', 20000).then(function () {
        try { video.currentTime = 0; } catch (e) { /* noop */ }
        var dense = [];
        var chain = Promise.resolve();
        times.forEach(function (targetT) {
          chain = chain.then(function () {
            return seek(video, targetT, false, tol).then(function (actualT) {
              var gotT = (typeof actualT === 'number' && isFinite(actualT)) ? actualT : targetT;
              if (dense.length && gotT <= dense[dense.length - 1].t) gotT = dense[dense.length - 1].t + 0.0005;
              c2d.drawImage(video, 0, 0, canvas.width, canvas.height);
              return detectOnCanvas(canvas).then(function (boxes) {
                dense.push({ t: gotT, boxes: boxes });
              });
            }).catch(function () { /* 单帧失败不阻断整段 */ });
          });
        });
        return chain.then(function () {
          try { video.pause(); } catch (e) { /* noop */ }
          try { video.removeAttribute('src'); video.load(); } catch (e) { /* noop */ }
          dense.sort(function (a, b) { return a.t - b.t; });
          resolve(dense);
        });
      }).catch(function () {
        resolve([]);
      });
    });
  }

  /** 命中段附近 ±0.3s 加密抽帧，最多 96 帧；完成后播放端优先使用这些帧 */
  function refineHitFrames(item) {
    if (!item || !item.result || !item.judge) return Promise.resolve();
    var hits = item.judge.hits || [];
    if (!hits.length) return Promise.resolve();
    if (refineBusy[item.id]) return refineBusy[item.id];
    var res = item.result;
    var dur = res.duration || (res.count / (res.fps || 30));
    var nativeFps = res.nativeFps || Math.min(NATIVE_FPS_CAP, res.fps || 30);
    var rate = Math.min(nativeFps, 30);
    var ranges = [];
    hits.forEach(function (h) {
      var s = Math.max(0, (Number(h.startT) || 0) - 0.30);
      var e = Math.min(dur, (Number(h.endT) || 0) + 0.30);
      if (e > s) ranges.push([s, e]);
    });
    if (!ranges.length) return Promise.resolve();
    ranges.sort(function (a, b) { return a[0] - b[0]; });
    var merged = [];
    ranges.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 0.001) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    });
    var plan = [];
    merged.forEach(function (r) {
      var n = Math.max(2, Math.round((r[1] - r[0]) * rate));
      for (var i = 0; i <= n; i++) plan.push(r[0] + (r[1] - r[0]) * i / n);
    });
    plan.sort(function (a, b) { return a - b; });
    plan = plan.filter(function (t, i) { return i === 0 || t - plan[i - 1] > 0.002; });
    if (plan.length > 96) {
      var thin = [], step = plan.length / 96;
      for (var k = 0; k < 96; k++) thin.push(plan[Math.floor(k * step)]);
      plan = thin;
    }
    item.denseState = 'running';
    console.info('[命中段加密] 开始', item.name, '窗口', merged.length, '帧数', plan.length);
    var p = startRefineFrames(item, res, plan, nativeFps).then(function (dense) {
      res.dense = dense;
      res.denseRanges = merged;
      item.denseState = dense.length ? 'done' : 'fail';
      persist(item);
      if (activeItem() === item) drawOverlay();
      console.info('[命中段加密] 完成', item.name, dense.length, '帧');
    }).catch(function (e) {
      item.denseState = 'fail';
      console.warn('[命中段加密] 失败', item.name, e && e.message);
    }).then(function () {
      delete refineBusy[item.id];
    });
    refineBusy[item.id] = p;
    return p;
  }

  function runJudge() {
    var item = activeItem();
    if (!item || item.status !== 'ready' || !item.result) return;
    if (isDrownRec(item)) { runDrownJudge(item); return; }
    var sm = strokeMeta(strokeOf(item));
    if (!sm.judge) {
      judgeHint.textContent = sm.name + '暂未接入判定规则，可先上传视频按泳姿归档。';
      return;
    }
    var av = ensureAutoView(item);
    if (!av || !av.key || av.unknown) {
      judgeHint.textContent = '无法判断视角：该视频不参与判错。';
      return;
    }
    // V0.400：参照只从当前入口的标准集合里取（犯规动作 → 正确动作；待判 → 标准动作库）
    var std = pickFromPool(judgeStdPool(), stdPick.value);
    if (!std || !std.annotated) {
      judgeHint.textContent = '请先选择一条已完成四段标注的标准动作。';
      return;
    }
    if (strokeOf(std) !== strokeOf(item)) {
      judgeHint.textContent = '标准动作与待判视频泳姿不一致，阈值不可比；请选择同泳姿标准。';
      return;
    }
    if (viewKeyOf(std) !== av.key) {
      judgeHint.textContent = '视角不一致：标准为「' + viewName(viewKeyOf(std)) + '」，待判为「' +
        viewName(av.key) + '」，阈值不可比。';
      return;
    }
    if (item.result) {
      item.result.dense = null;
      item.result.denseRanges = null;
      item.denseState = '';
    }
    item.judge = sm.key === 'fly' ? judgeFlyVideo(item, std)
      : (sm.key === 'free' || sm.key === 'back') ? judgeSixVideo(item, std, sm.key)
        : judgeVideo(item, std);
    item.judge.cfgSig = PHASE_CFG.sig;
    item.judge.cfgVers = phaseCfgVerText();
    persist(item);
    renderJudgeResult(item);
    renderPhases(item);
    drawOverlay();
    // 命中段附近二次加密抽帧：异步进行，完成后播放端自动切换为加密帧
    setTimeout(function () { refineHitFrames(item); }, 300);
  }

  function runDrownJudge(item) {
    // V0.376：参照改为「正确视频」同视角记录；判定本身仍只用《溺水阶段配置表》，参照不参与计算
    var ref = items.filter(function (it) { return it.id === stdPick.value; })[0] || null;
    var res = item.result;
    var v = (res && activeWater) ? judgeDrowning(res, activeWater, drownCfg())
      : { ok: false, reason: '尚未完成水面识别或标定' };
    item.judge = {
      scene: 'drown',
      stroke: '',
      refId: ref ? ref.id : '',
      refName: ref ? ref.name : '',
      stdId: '',
      stdName: '',
      stdView: '',
      viewMode: item.viewMode || 'side',
      ranAt: Date.now(),
      // 结论快照：配置变化后不再重算，只在结果处提示「基于旧配置」
      verdict: v,
      waterSig: waterSig(activeWater),
      cfgSig: PHASE_CFG.sig,
      cfgVers: phaseCfgVerText(),
      entries: [],
      summary: { hitTypes: 0, hitSegments: 0, naTypes: 0, unsup: 0 },
      notes: ['溺水判定为《溺水阶段配置表》驱动的最简口径：满足判定口径且连续水下达到阈值即判溺水。' +
        '规范中的十类事件尚未接入，结论不等同于规范判定。']
    };
    persist(item);
    renderJudgeResult(item);
    renderPhases(item);
    drawOverlay();
  }

  // ---------------------------------------------------------------- 溺水判定（V0.283）
  /* 按《溺水阶段配置表》做最简判定：满足判定口径且连续水下达到阈值即判溺水。
   * 规范中的十类事件（挣扎、呼救、下沉等）未接入，结论不等同于规范判定。
   * 观察值（整框水下累计 / 最长连续）单独一块，不与结论混排。 */
  function drownCfg() {
    var d = PHASE_CFG.drown;
    return d && d.ok && d.cfg ? d.cfg : DROWN_DEFAULT;
  }

  function drownUnavailableReason(wm) {
    if (!wm) return '尚未完成水面识别或标定';
    if (wm.reason === 'legacy') return '该视频是上一版记录（无人体框数据），无法判定';
    if (wm.reason === 'no-edge') return '该视频是上一版记录，未采集水面校正数据，无法判定';
    if (wm.reason === 'no-plane-data') return '该视频是上一版记录，未采集水面区域数据，无法判定';
    if (wm.reason === 'no-water') {
      return wm.mode === 'bottom' ? '未识别出水面区域，无法判定' : '未识别出水面线，无法判定';
    }
    return '水面识别失败或未标定，无法判定';
  }

  /** 逐帧取「最靠水下」的人体框，返回该帧水深间隙（正 = 在水面以下）。 */
  function drownGap(res, i, wm, mode) {
    var list = frameBoxes(res, i);
    if (!list.length) return null;
    var profile = wm.profile;
    var dy = (wm.water && wm.water.dy) ? (wm.water.dy[i] || 0) : 0;
    var region = profileIsRegion(profile);
    var clampU = function (u) { return Math.max(0, Math.min(1, u)); };
    var best = null;
    for (var bi = 0; bi < list.length; bi++) {
      var b = list[bi];
      var gap;
      if (mode === 'bbox_fully_underwater' || region) {
        // 与水下时长面板同一口径：框上沿左/中/右（区域时 5 点）都必须在水面以下
        gap = boxGapAgainstProfile(profile, b, dy).g;
      } else {
        // 头部口径：优先鼻点（COCO-0），缺失时退化为框上沿中心
        var hx = b.x + b.w * 0.5;
        var hy = b.y;
        if (b.k && b.k.length >= 3 && b.k[2] >= 0.2) {
          hx = b.k[0];
          hy = b.k[1];
        }
        gap = hy - profileYAt(profile, clampU(hx), dy);
      }
      if (best == null || gap > best) best = gap;
    }
    return best;
  }

  /** 返回 { ok, drowned, triggerT, duration, threshold, version, source, reason } */
  function judgeDrowning(res, wm, cfg) {
    if (!wm || !wm.ok) return { ok: false, reason: drownUnavailableReason(wm) };
    if (wm.mode === 'bottom') {
      return { ok: false, reason: '当前为池底机位（水平面区域），溺水简化判定只支持侧视水线机位' };
    }
    if (!wm.water || !wm.water.ok || !wm.profile) {
      return { ok: false, reason: '水面识别失败或未标定，无法判定' };
    }
    if (wm.judge && isFinite(wm.judge.visRatio) && wm.judge.visRatio < 0.25) {
      return { ok: false, reason: '绝大多数帧未检出人体框（遮挡/出画/目标过小），无法判定' };
    }
    var count = res.count;
    var times = res.times;
    var dt = (wm.judge && isFinite(wm.judge.dt) && wm.judge.dt > 0) ? wm.judge.dt : 1 / (res.fps || 30);
    var band = WATER_TRI_BAND;
    var mode = cfg.judgeMode;
    var runs = [];
    var cur = null;
    var bodyN = 0;
    for (var i = 0; i < count; i++) {
      var gap = drownGap(res, i, wm, mode);
      if (gap != null) bodyN++;
      var under = gap != null && isFinite(gap) && gap > band;
      if (under) {
        var t = (times && times.length === count) ? times[i] : i * dt;
        if (!cur) cur = { start: i, startT: t, dur: 0 };
        cur.dur += dt;
      } else if (cur) {
        runs.push(cur);
        cur = null;
      }
    }
    if (cur) runs.push(cur);
    if (!bodyN) {
      return { ok: false, reason: '未检出人体框，无法判定' };
    }
    var longest = null;
    runs.forEach(function (r) { if (!longest || r.dur > longest.dur) longest = r; });
    var hold = cfg.minHoldSec;
    var drowned = !!(longest && longest.dur >= hold);
    return {
      ok: true,
      drowned: drowned,
      mode: mode,
      threshold: hold,
      version: cfg.version,
      source: PHASE_CFG.drown.ok ? 'table' : 'default',
      triggerT: drowned ? longest.startT + hold : null,
      duration: longest ? longest.dur : 0,
      runCount: runs.length
    };
  }

  // 水面标定指纹：只在标定变化（用户操作）时重算结论，配置变化不在这里重算
  function waterSig(wm) {
    if (!wm) return '';
    var p = wm.profile || {};
    var dy0 = (wm.water && wm.water.dy && wm.water.dy.length) ? wm.water.dy[0] : 0;
    // V0.404：几何表示也进指纹，否则改成曲线/区域后结论不刷新
    var geo = '';
    if (p.kind === 'poly' && p.poly) {
      geo = 'poly:' + p.poly.map(function (q) { return q.x.toFixed(3) + ',' + q.y.toFixed(3); }).join(';');
    } else if (p.kind === 'open' && p.curve) {
      geo = 'open:' + p.curve.a.toFixed(4) + ',' + p.curve.b.toFixed(4) + ',' + p.curve.c.toFixed(4);
    }
    return [wm.mode || '', wm.ok ? 1 : 0, (wm.water && wm.water.ok) ? 1 : 0, p.mode || '', p.kind || '',
      geo,
      p.p1 ? p.p1.x.toFixed(4) + ',' + p.p1.y.toFixed(4) : '',
      p.p2 ? p.p2.x.toFixed(4) + ',' + p.p2.y.toFixed(4) : '',
      Number(dy0).toFixed(4)].join('|');
  }

  // 结果与当前配置不一致时给出「基于旧配置」提示，由用户决定是否重跑
  function cfgOldBlock(j, preview) {
    if (!PHASE_CFG.loaded) return '';
    if (j.cfgSig && j.cfgSig === PHASE_CFG.sig) return '';
    var was = j.cfgVers ? ('产生时配置：' + j.cfgVers) : '产生时未记录配置版本';
    var cur = '当前为 ' + phaseCfgVerText();
    if (j.cfgVers && j.cfgVers === phaseCfgVerText()) cur += '，版本号未变但表内容已更新';
    var extra = preview ? ' 旧记录没有保存结论快照，下方数值是按当前配置的即时预览，请重跑生成正式结论。' : '';
    return '<div class="judge-warn judge-oldcfg">该结果基于旧配置（' + escapeHtml(was) + '；' +
      escapeHtml(cur) + '）。结论保持原样，未自动重算。' + extra +
      '<button class="btn judge-rerun" type="button">按当前配置重跑</button></div>';
  }

  function refreshDrownJudge(item) {
    var j = item && item.judge;
    if (!j || j.scene !== 'drown') return;
    if (!j.verdict) { renderDrownJudgeResult(item); return; } // 旧记录只做预览，不落库
    var sig = waterSig(activeWater);
    if (j.waterSig !== sig && activeWater && item.result) {
      j.verdict = judgeDrowning(item.result, activeWater, drownCfg());
      j.waterSig = sig;
      j.cfgSig = phaseCfgSig();
      j.cfgVers = phaseCfgVerText();
      persist(item);
    }
    renderDrownJudgeResult(item);
  }

  function renderDrownJudgeResult(item) {
    var j = item.judge;
    var cfg = drownCfg();
    var res = item.result;
    var preview = false;
    var v = j.verdict;
    if (!v) {
      // 旧记录没有结论快照：按当前配置即时预览，并明确提示这不是原结论
      v = (res && activeWater) ? judgeDrowning(res, activeWater, cfg) : { ok: false, reason: '尚未完成水面识别或标定' };
      preview = true;
    }
    var badgeText = v.ok ? (v.drowned ? '疑似溺水' : '未触发') : '无法判定';
    judgeBadge.textContent = (v.ok && v.drowned && cfg.alertBadge ? '！' : '') + badgeText;
    judgeBadge.className = 'judge-badge' + (v.ok ? (v.drowned ? ' hit' : ' ok') : '');
    judgeMeta.textContent = '事件类型：溺水（不是泳姿） · 参照：' +
      (j.refName || j.stdName || '未选（仅查看观察值）') +
      ' · 运行时间：' + new Date(j.ranAt).toLocaleString('zh-CN', { hour12: false });

    var modeText = v.mode === 'bbox_fully_underwater'
      ? '整框完全在水下'
      : '头部没入水面（鼻点，缺失时退化为框上沿中心）';
    var rows = '';
    if (v.ok) {
      rows += '<div class="drown-row">判定口径：<b>' + escapeHtml(modeText) + '</b></div>';
      rows += '<div class="drown-row">连续水下最长：<b>' + fmtSec(v.duration) + '</b>' +
        ' · 触发时刻：<b>' + (v.triggerT != null ? fmtSec(v.triggerT) : '未触发') + '</b></div>';
      rows += '<div class="drown-row">所用阈值：<b>' + v.threshold.toFixed(1) + 's</b>（' +
        (v.source === 'table' ? '溺水阶段配置表' : '内置默认') + '）· 配置版本：<b>' +
        escapeHtml(v.version) + '</b></div>';
      rows += '<div class="drown-row">提醒方式：' +
        (cfg.alertBadge ? '结论前显示感叹号，提前 ' + (cfg.alertLeadSec || 0).toFixed(1) + 's'
          : '不显示感叹号') + '</div>';
    } else {
      rows += '<div class="drown-row">原因：<b>' + escapeHtml(v.reason) + '</b></div>';
    }
    var concl = v.ok ? (v.drowned ? '疑似溺水' : '未触发') : '无法判定';
    var html = cfgOldBlock(j, preview) +
      '<div class="drown-verdict' + (v.ok ? (v.drowned ? ' is-hit' : '') : ' is-na') + '">' +
      '<div class="drown-verdict-title">溺水判定结论（配置表驱动 · 简化口径）</div>' +
      '<div class="drown-verdict-main">' +
      escapeHtml((v.ok && v.drowned && cfg.alertBadge ? '！' : '') + concl) + '</div>' +
      rows +
      '<div class="drown-verdict-note">这是《溺水阶段配置表》参数驱动的最简判定：满足判定口径且连续水下达到阈值即判溺水。' +
      '规范中的十类事件（如挣扎、呼救、下沉等）尚未接入，结论不等同于规范判定。</div>' +
      '</div>';

    // 观察值与结论分区：观察值只描述整框口径事实，不参与结论
    if (activeWater && activeWater.judge && isFinite(activeWater.judge.total)) {
      var obsLongest = isFinite(activeWater.judge.longest) ? activeWater.judge.longest : 0;
      html += '<div class="judge-obs"><div class="judge-obs-title">整框水下观察值（非判错结论）</div>' +
        '<div class="judge-obs-row">整框完全在水下累计：<b>' + activeWater.judge.total.toFixed(2) + 's</b>' +
        ' · 最长连续：<b>' + obsLongest.toFixed(2) + 's</b></div>' +
        '<div class="judge-obs-note">以上为按当前水面标定与整框口径得到的观察值，未经溺水规则校验，不得作为判错或报警依据。</div></div>';
    } else {
      html += '<div class="judge-obs"><div class="judge-obs-title">整框水下观察值（非判错结论）</div>' +
        '<div class="judge-obs-note">当前视频尚未完成水面识别 / 标定，暂无水下观察值；完成标定后会显示整框水下累计与最长连续时长。</div></div>';
    }
    judgeList.innerHTML = html;
  }

  function statusLabel(s) {
    return s === 'hit' ? '命中' : (s === 'none' ? '未发现' : (s === 'na' ? '不可判' : '暂不支持'));
  }

  function coachLib() {
    return (window.COACH_LIB && window.COACH_LIB.items) || {};
  }

  function coachGroupsOf(j) {
    var lib = coachLib();
    var groups = [], byId = {};
    (j.hits || []).forEach(function (h) {
      var g = byId[h.errorId];
      if (!g) { g = byId[h.errorId] = { id: h.errorId, name: h.name, segs: [] }; groups.push(g); }
      g.segs.push(h);
    });
    // 只处理建议库已收录的错误代号；未收录的泳姿/规则不生成内容（避免现编）。
    return groups.filter(function (g) { return !!lib[g.id]; });
  }

  /** 交给大模型的最小载荷：只含已有判定数据和模板，不带任何 API Key。 */
  function coachAIPayload(j) {
    var lib = coachLib();
    var entries = {};
    (j.entries || []).forEach(function (e) { entries[e.id] = e; });
    var strokeName = j.stroke === 'free' ? '自由泳'
      : j.stroke === 'back' ? '仰泳'
        : j.stroke === 'fly' ? '蝶泳'
          : j.stroke === 'breast' ? '蛙泳'
            : (j.stroke || '');
    var items = coachGroupsOf(j).map(function (g) {
      var e = entries[g.id] || {};
      var tpl = lib[g.id];
      var seen = {}, measured = [];
      g.segs.forEach(function (sg) {
        (sg.metrics || []).forEach(function (m) {
          if (m.label === '涉及关节') return;
          var k = [m.label, m.value, m.threshold || ''].join('|');
          if (seen[k]) return;
          seen[k] = 1;
          measured.push({ label: m.label, value: m.value, threshold: m.threshold || '' });
        });
      });
      return {
        errorId: g.id,
        name: errNameOf(g.id, g.name),
        stage: e.stage || '',
        hitCount: g.segs.length,
        threshold: e.threshold || '',
        thresholdSource: e.calibrated ? '标准标定' : (e.cfg ? '阶段配置表' : '规范初值'),
        standardStats: coachStatText(j, g.id) || '未提供',
        measured: measured.slice(0, 8),
        template: tpl ? { why: tpl.why, drill: tpl.drill } : null
      };
    });
    return {
      task: 'swim_error_coaching', schemaVersion: '1.0',
      stroke: j.stroke, strokeName: strokeName, standardName: j.stdName || '',
      items: items
    };
  }

  /** 有配置就异步调用；无配置/失败保持模板。状态挂在 j.coachAI 上，供渲染层读取。 */
  function ensureCoachAI(item) {
    var j = item.judge;
    if (!j || j.scene === 'drown') return;
    var api = window.COACH_AI;
    if (!api) {
      j.coachAI = { status: 'off', reason: '未加载 coach-ai.js' };
      return;
    }
    var cfg = api.getConfig();
    if (!cfg.enabled) {
      j.coachAI = { status: 'off', reason: '未启用大模型' };
      return;
    }
    if (!api.isReady()) {
      var why = cfg.mode === 'proxy'
        ? '缺少代理地址'
        : (!cfg.apiKey ? '缺少 API Key' : '大模型配置不完整');
      j.coachAI = { status: 'off', reason: why };
      return;
    }
    var key = api.configKey(cfg);
    if (j.coachAI && j.coachAI.key === key) return;

    var payload = coachAIPayload(j);
    if (!payload.items.length) {
      j.coachAI = { status: 'off', reason: '没有建议库覆盖的命中项' };
      return;
    }
    j.coachAI = {
      status: 'loading', key: key,
      provider: cfg.provider, providerLabel: cfg.providerLabel, model: cfg.model
    };
    api.generate(payload).then(function (res) {
      if (item.judge !== j || !j.coachAI || j.coachAI.key !== key) return;
      j.coachAI = {
        status: 'ok', key: key, items: res.items,
        provider: res.provider, providerLabel: res.providerLabel,
        model: res.model, latencyMs: res.latencyMs
      };
      if (item === activeItem()) {
        try { renderJudgeResult(item); } catch (e) { /* 渲染失败不影响模板兜底 */ }
      }
    }).catch(function (e) {
      if (item.judge !== j || !j.coachAI || j.coachAI.key !== key) return;
      j.coachAI = {
        status: 'error', key: key, code: e && e.code,
        error: (e && e.message) || String(e)
      };
      if (item === activeItem()) {
        try { renderJudgeResult(item); } catch (e2) { /* noop */ }
      }
    });
  }

  // ---------------------------------------------------------------- 大模型设置
  function coachAIProviderDef(id) {
    var api = window.COACH_AI;
    if (!api || !api.listProviders) return null;
    var list = api.listProviders();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function coachAIProviderLabel(id) {
    var def = coachAIProviderDef(id);
    return def ? def.label : (id || '自定义');
  }

  function coachAIStatusText(cfg) {
    if (!cfg) return '';
    var label = cfg.providerLabel || coachAIProviderLabel(cfg.provider);
    if (!cfg.enabled) return '未启用：判定结果使用模板版，不发起任何模型请求。';
    if (cfg.mode === 'proxy') {
      if (!cfg.proxyUrl) return '已启用，但缺少代理地址：不会发起请求，继续使用模板。';
      return '已就绪：' + label + ' · 自有后端代理。判定时会发起真实请求。';
    }
    if (!cfg.apiKey) return '已启用，但缺少 API Key：不会发起请求，继续使用模板。';
    if (!cfg.endpoint || !cfg.model) return '已启用，但接口地址或模型为空：不会发起请求，继续使用模板。';
    return '已就绪：' + label + ' / ' + cfg.model + '。判定时会发起真实请求。';
  }

  function setCoachAIStatus(text, level) {
    var el = $('aiStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'ai-status' + (level ? ' ' + level : '');
  }

  function refreshCoachAIEntry() {
    var btn = $('aiOpen');
    var txt = $('aiOpenText');
    if (!btn || !txt) return;
    btn.classList.remove('is-ready', 'is-warn');
    if (!window.COACH_AI) {
      txt.textContent = '大模型 · 未加载';
      btn.disabled = true;
      return;
    }
    var cfg = window.COACH_AI.getConfig();
    var name = '';
    if (cfg.provider) {
      var def = coachAIProviderDef(cfg.provider);
      name = (def ? def.label : (cfg.providerLabel || cfg.provider)) + (cfg.model ? ' / ' + cfg.model : '');
    }
    if (!cfg.enabled) {
      txt.textContent = '大模型 · ' + (name ? name + ' · 未启用' : '未启用');
    } else if (!window.COACH_AI.isReady()) {
      var suffix = cfg.mode === 'proxy'
        ? (cfg.proxyUrl ? '待配置' : '待代理地址')
        : (!cfg.apiKey ? '待 Key' : (!cfg.endpoint || !cfg.model ? '待配置' : '待配置'));
      txt.textContent = '大模型 · ' + (name || '请选择厂商') + ' · ' + suffix;
      btn.classList.add('is-warn');
    } else {
      txt.textContent = '大模型 · ' + (name || '已就绪');
      btn.classList.add('is-ready');
    }
    btn.title = txt.textContent + '（点击设置厂商、API Key 与调用模式）';
  }

  function collectCoachAIForm() {
    var provider = $('aiProvider').value || 'custom';
    return {
      enabled: !!$('aiEnabled').checked,
      provider: provider,
      endpoint: $('aiEndpoint').value.trim(),
      model: $('aiModel').value.trim(),
      apiKey: $('aiKey').value.trim(),
      mode: $('aiMode').value,
      proxyUrl: $('aiProxy').value.trim()
    };
  }

  function coachAIFormReady(f) {
    if (!f.enabled) return false;
    if (f.mode === 'proxy') return !!f.proxyUrl;
    return !!(f.endpoint && f.model && f.apiKey);
  }

  function fillCoachAIProviders(selected) {
    var sel = $('aiProvider');
    if (!sel) return;
    var api = window.COACH_AI;
    var list = api && api.listProviders ? api.listProviders() : [];
    sel.innerHTML = '<option value="">请选择厂商</option>';
    list.forEach(function (p) {
      var opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label + (p.model ? ' · ' + p.model : '');
      sel.appendChild(opt);
    });
    sel.value = selected || '';
  }

  function syncCoachAIMode() {
    var proxy = $('aiMode').value === 'proxy';
    $('aiEndpoint').disabled = proxy;
    $('aiKey').disabled = proxy;
    $('aiProxy').disabled = !proxy;
    $('aiKey').placeholder = proxy ? 'proxy 模式 Key 放在服务端' : 'sk-...';
  }

  function fillCoachAIForm() {
    var api = window.COACH_AI;
    if (!api) return;
    var cfg = api.getConfig();
    $('aiEnabled').checked = !!cfg.enabled;
    fillCoachAIProviders(cfg.provider);
    $('aiModel').value = cfg.model || '';
    $('aiEndpoint').value = cfg.endpoint || '';
    $('aiKey').value = cfg.apiKey || '';
    $('aiMode').value = cfg.mode || 'direct';
    $('aiProxy').value = cfg.proxyUrl || '';
    syncCoachAIMode();
    setCoachAIStatus(coachAIStatusText(cfg),
      cfg.enabled ? (coachAIFormReady(cfg) ? 'is-ok' : 'is-warn') : '');
  }

  function openCoachAIDialog() {
    var dlg = $('coachAiDialog');
    if (!dlg) return;
    fillCoachAIForm();
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
  }

  function closeCoachAIDialog() {
    var dlg = $('coachAiDialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  }

  function rerenderActiveJudge() {
    var item = activeItem();
    if (!item || !item.judge) return;
    try { renderJudgeResult(item); } catch (e) { /* 渲染失败不影响模板兜底 */ }
  }

  function initCoachAIUI() {
    refreshCoachAIEntry();
    var dlg = $('coachAiDialog');
    if (!dlg) return;
    if (!window.COACH_AI) {
      setCoachAIStatus('coach-ai.js 未加载，无法配置。', 'is-error');
      return;
    }

    $('aiOpen').addEventListener('click', openCoachAIDialog);
    $('aiClose').addEventListener('click', closeCoachAIDialog);
    $('aiCloseX').addEventListener('click', closeCoachAIDialog);
    dlg.addEventListener('click', function (e) { if (e.target === dlg) closeCoachAIDialog(); });
    dlg.addEventListener('close', function () {
      $('aiKey').value = '';
      $('aiKey').type = 'password';
      $('aiKeyToggle').textContent = '显示';
    });

    $('aiProvider').addEventListener('change', function () {
      var def = coachAIProviderDef(this.value);
      $('aiModel').value = def ? def.model : '';
      $('aiEndpoint').value = def ? def.endpoint : '';
      $('aiKey').value = '';
      setCoachAIStatus('已切换厂商，请重新填写 API Key 后保存。', 'is-warn');
    });

    $('aiMode').addEventListener('change', function () {
      syncCoachAIMode();
      var f = collectCoachAIForm();
      setCoachAIStatus(coachAIStatusText(mergeAIConfigForStatus(f)),
        f.enabled ? (coachAIFormReady(f) ? 'is-ok' : 'is-warn') : '');
    });

    $('aiKeyToggle').addEventListener('click', function () {
      var input = $('aiKey');
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      this.textContent = show ? '隐藏' : '显示';
    });

    $('aiSave').addEventListener('click', function () {
      var patch = collectCoachAIForm();
      var cfg = window.COACH_AI.setConfig(patch);
      fillCoachAIForm();
      refreshCoachAIEntry();
      rerenderActiveJudge();
      var ok = coachAIFormReady(cfg);
      setCoachAIStatus(coachAIStatusText(cfg), ok ? 'is-ok' : (cfg.enabled ? 'is-warn' : ''));
    });

    $('aiTest').addEventListener('click', function () {
      var btn = this;
      var patch = collectCoachAIForm();
      patch.enabled = true;
      if (!coachAIFormReady(patch)) {
        setCoachAIStatus(coachAIStatusText(mergeAIConfigForStatus(patch)), 'is-warn');
        return;
      }
      btn.disabled = true;
      setCoachAIStatus('正在发起真实请求，校验接口、模型与 Key…', 'is-warn');
      window.COACH_AI.test(patch).then(function (res) {
        setCoachAIStatus('连接成功：' + res.providerLabel + (res.model ? ' / ' + res.model : '') +
          ' · ' + res.latencyMs + 'ms · 返回：' + res.preview, 'is-ok');
      }).catch(function (e) {
        var msg = (e && e.message) || String(e);
        if (e && e.code === 'MISSING_API_KEY') msg = '未填写 API Key，未发起请求，继续使用模板。';
        setCoachAIStatus('连接失败：' + msg, 'is-error');
      }).then(function () { btn.disabled = false; });
    });

    $('aiClear').addEventListener('click', function () {
      window.COACH_AI.resetConfig();
      fillCoachAIForm();
      refreshCoachAIEntry();
      rerenderActiveJudge();
      setCoachAIStatus('已清除本机配置，判定结果继续使用模板版。', '');
    });
  }

  /** 仅用于表单预览的状态文本：把表单值套进配置结构，不写 localStorage。 */
  function mergeAIConfigForStatus(f) {
    var api = window.COACH_AI;
    var cfg = api ? api.getConfig() : {};
    var def = coachAIProviderDef(f.provider);
    cfg.enabled = f.enabled;
    cfg.mode = f.mode;
    cfg.provider = f.provider;
    cfg.providerLabel = def ? def.label : '自定义';
    cfg.endpoint = f.endpoint || (def ? def.endpoint : '');
    cfg.model = f.model || (def ? def.model : '');
    cfg.apiKey = f.apiKey;
    cfg.proxyUrl = f.proxyUrl;
    return cfg;
  }


  /** 「错在哪 / 差多少 / 练什么」模板面板（v0.1）
   *  只取本次判定已有的 hit.metrics、entry.threshold 和标准统计；文案优先用大模型结果，
   *  无配置或调用失败时用 coach-lib.js 模板兜底。 */
  function coachStatText(j, id) {
    var map = window.COACH_STAT_MAP || {};
    var rows = map[id] || [];
    var std = findStd(j.stdId);
    var stats = std && std.stdCalib && std.stdCalib.stats ? std.stdCalib.stats : null;
    if (!rows.length || !stats) return '';
    var parts = [];
    rows.forEach(function (r) {
      var v = stats[r.key];
      if (v == null || !isFinite(v)) return;
      var n = v * (r.mult || 1);
      parts.push(r.label + ' ' + n.toFixed(r.digits == null ? 2 : r.digits) + (r.unit || ''));
    });
    return parts.join(' · ');
  }

  function coachNum(s) {
    var m = String(s == null ? '' : s).match(/-?\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  /** 阈值数字要取比较符后面的那个，避免把“0.15s”里的 0.15 当成阈值。 */
  function coachThrNum(s) {
    var m = String(s == null ? '' : s).match(/(?:>|<)\s*(-?\d+(?:\.\d+)?)/);
    return m ? Math.abs(parseFloat(m[1])) : null;
  }

  /** 把练习步骤连成一句话：去掉每条末尾句号，再统一收尾。 */
  function coachJoinSents(arr) {
    var parts = (arr || []).map(function (s) { return String(s).replace(/[。；\s]+$/g, ''); })
      .filter(function (s) { return !!s; });
    return parts.length ? parts.join('；') + '。' : '';
  }

  /** 阈值解析：取出指标名、比较方向、数值与单位，供“差多少 / 下次验证”写成一句话。 */
  function coachParseThr(thr) {
    var t = String(thr || '').replace(/（初值，未标定）/g, '').trim();
    var m = t.match(/^(.+?)\s*(>|<)\s*(-?\d+(?:\.\d+)?)(.*)$/);
    if (!m) return null;
    return { label: m[1].trim(), op: m[2], num: m[3], unit: m[4] || '' };
  }

  /** 找出偏差相对阈值最大的一次命中，用于把“差多少”写成一句话。 */
  function coachWorst(segs) {
    var best = null;
    (segs || []).forEach(function (sg) {
      var dev = null, devRaw = '', metric = null;
      (sg.metrics || []).forEach(function (m) {
        if (m.label === '偏差' && dev == null) { dev = Math.abs(coachNum(m.value)); devRaw = m.value; }
        if (m.label !== '偏差' && m.threshold && !metric) metric = m;
      });
      if (dev == null || !metric) return;
      var thr = coachThrNum(metric.threshold);
      if (!thr) return;
      var ratio = dev / thr;
      if (!best || ratio > best.ratio) best = { ratio: ratio, seg: sg, metric: metric, dev: dev, devRaw: devRaw };
    });
    if (!best) return null;
    best.label = best.ratio >= 0.3 ? '明显超标' : (best.ratio >= 0.1 ? '中等偏差' : '边缘超标');
    return best;
  }

  /** 由阈值反推“下次验证”的口语目标：入水角 > 60° → 控制在 60° 以内。 */
  function coachVerifyText(thr) {
    var p = coachParseThr(thr);
    if (!p) return '';
    var label = p.label.replace(/^标准/, '');
    var target = (p.num + p.unit).trim();
    return p.op === '>'
      ? '下次把' + label + '控制在 ' + target + '以内'
      : '下次让' + label + '达到 ' + target + ' 以上';
  }

  /** 阶段计数单位：蝶泳 pull 段里的抬头类错误按“换气”计。 */
  function coachUnitOf(id, stage) {
    if (id === 'BF-PULL-003' || id === 'BF-PULL-004') return '换气';
    if (stage === '全周期' || stage === 'cycle') return '周期';
    if (stage === 'entry') return '入水';
    if (stage === 'pull') return '抱水';
    if (stage === 'exit') return '打腿';
    if (stage === 'recovery') return '移臂';
    return stage || '周期';
  }

  function renderCoachPanel(j, item) {
    if (!j) return '';
    if (!(j.hits || []).length) return '';
    var lib = coachLib();
    var groups = coachGroupsOf(j);
    if (!groups.length) return '';

    var entries = {};
    (j.entries || []).forEach(function (e) { entries[e.id] = e; });
    var ai = j.coachAI || null;
    var aiItems = ai && ai.status === 'ok' ? ai.items : null;
    var aiLabel = ai && ai.providerLabel ? ai.providerLabel + (ai.model ? ' / ' + ai.model : '') : '';
    var libVersion = ((window.COACH_LIB && window.COACH_LIB.version) || 'coach-template-0.2').replace('coach-template-', '');
    var headSub = aiItems
      ? '建议由 ' + aiLabel + ' 生成，未返回的条目使用模板；「本趟表现 / 差多少 / 下次验证」仍由判定结果直接给出'
      : (ai && ai.status === 'loading'
        ? '大模型生成中，先显示模板版；失败会自动退回模板'
        : (ai && ai.status === 'error'
          ? '大模型调用失败，已退回模板；具体原因见下方'
          : (ai && ai.status === 'off' && ai.reason && ai.reason !== '未启用大模型'
            ? '大模型未就绪（' + ai.reason + '），使用模板兜底'
            : '当前未启用大模型，使用模板版生成')));
    var tag = aiItems
      ? '<span class="coach-tag is-ai">大模型 · ' + escapeHtml(aiLabel) + '</span>'
      : (ai && ai.status === 'loading'
        ? '<span class="coach-tag is-loading">大模型生成中…</span>'
        : '<span class="coach-tag">模板版 v' + escapeHtml(libVersion) + '</span>');

    var html = '<div class="coach-panel">' +
      '<div class="coach-head"><div class="coach-head-main">' +
      '<span class="coach-title">动作问题提示（校准版）</span>' +
      '<span class="coach-sub">' + escapeHtml(headSub) + '</span></div>' +
      '<button type="button" class="btn btn-ghost coach-run" data-coach-run ' +
        'title="用当前比对标准重新分析本趟视频（与页面上方「开始辅助核查」同一动作，不新增判定逻辑）">开始动作分析</button>' +
      '<span class="coach-verdict">疑似错误 · 建议教练复核</span>' + tag + '</div>';
    if (ai && ai.status === 'error') {
      html += '<div class="coach-note is-error">大模型调用失败，已退回模板：' +
        (ai.code ? '[' + escapeHtml(ai.code) + '] ' : '') + escapeHtml(ai.error) + '</div>';
    } else if (ai && ai.status === 'off' && ai.reason && ai.reason !== '未启用大模型') {
      html += '<div class="coach-note">' + escapeHtml(ai.reason) + '，已使用模板版。</div>';
    }

    groups.forEach(function (g) {
      var e = entries[g.id] || {};
      var tpl = lib[g.id];
      var aiItem = aiItems && aiItems[g.id];
      var why = aiItem ? aiItem.why : tpl.why;
      var drill = aiItem ? aiItem.drill : tpl.drill;
      var src = e.calibrated ? '标准标定' : (e.cfg ? '配置表（未标定）' : '规范初值（未标定）');
      var srcLabel = '模型生成';
      var srcClass = 'is-ai';
      var srcTitle = aiItems ? '由 ' + aiLabel + ' 生成' : '';
      if (!aiItem) {
        srcClass = 'is-tpl';
        if (aiItems) {
          srcLabel = '模板兜底 · 模型未返回本条';
          srcTitle = '模型调用成功，但返回结果中没有 ' + g.id + '，本条使用模板';
        } else if (ai && ai.status === 'error') {
          srcLabel = '模板兜底 · 调用失败';
          srcTitle = (ai.code ? '[' + ai.code + '] ' : '') + (ai.error || '大模型调用失败');
        } else if (ai && ai.status === 'loading') {
          srcLabel = '模板兜底 · 模型生成中';
          srcTitle = '大模型请求尚未返回，本条先显示模板';
        } else if (ai && ai.status === 'off') {
          srcLabel = '模板兜底 · ' + (ai.reason || '未启用大模型');
          srcTitle = ai.reason || '未启用大模型';
        } else {
          srcLabel = '模板兜底';
        }
      }
      var total = e.phaseTotal;
      var hitN = e.hitCycles != null ? e.hitCycles : g.segs.length;
      var unit = coachUnitOf(g.id, e.stage);
      var isCycle = (e.stage === '全周期' || e.stage === 'cycle');
      var shortName = String(g.name || '').split('、')[0];
      var short = shortName.indexOf(unit) === 0 ? shortName.slice(unit.length) : shortName;
      if (short.length < 2 || /^[时的]/.test(short)) short = shortName;
      var perf;
      if (isCycle) {
        perf = '这趟整体看，' + shortName + '，不在单个动作里计数。';
      } else if (total && total > 0) {
        var rest = Math.max(0, total - hitN);
        perf = '这趟你' + unit + ' ' + total + ' 次，有 ' + hitN + ' 次' + short +
          (rest ? '，其余 ' + rest + ' 次没问题。' : '。');
      } else {
        perf = '这趟这项出现了 ' + g.segs.length + ' 段；这个阶段没切出总次数，先不按次数算。';
      }
      html += '<div class="coach-card">' +
        '<div class="coach-card-head"><span class="coach-id">' + escapeHtml(g.id) + '</span>' +
        '<span class="coach-name">' + escapeHtml(errNameOf(g.id, g.name)) +
          (errSubOf(g.id) ? '<span class="coach-sub">（' + escapeHtml(errSubOf(g.id)) + '）</span>' : '') + '</span>' +
        '<span class="coach-src ' + srcClass + '"' +
        (srcTitle ? ' title="' + escapeHtml(srcTitle) + '"' : '') + '>' + escapeHtml(srcLabel) + '</span>' +
        '<span class="coach-count">' + (isCycle ? '整体指标' : (total > 0 ? '命中 ' + hitN + '/' + total + ' 次' : '命中 ' + g.segs.length + ' 段')) + '</span></div>';

      html += '<div class="coach-row"><span class="coach-k">本趟表现</span><div class="coach-v">' +
        escapeHtml(perf) + '</div></div>';

      html += '<div class="coach-row"><span class="coach-k">错在哪</span><div class="coach-v">' +
        escapeHtml(why || '建议库尚未收录该错误代号，本版暂不生成错的描述。') + '</div></div>';

      html += '<div class="coach-row"><span class="coach-k">差多少</span><div class="coach-v">';
      var sev = coachWorst(g.segs);
      if (sev) {
        var p = coachParseThr(sev.metric.threshold || e.threshold);
        var devNum = Math.abs(coachNum(sev.devRaw));
        var devUnit = String(sev.metric.value).replace(/^\s*-?\d+(?:\.\d+)?/, '');
        var isNeg = coachNum(sev.devRaw) < 0;
        var thrText = p ? (p.num + p.unit).trim() : '';
        var tText = fmtT(sev.seg.peakT != null ? sev.seg.peakT : sev.seg.startT).replace(/s$/, ' 秒');
        html += '<div class="coach-say">最明显的一次在 ' + tText +
          '，' + escapeHtml(sev.metric.label) + '做到 ' + escapeHtml(sev.metric.value) +
          (p ? '，' + (p.op === '>' ? '高于' : '低于') + ' ' + escapeHtml(thrText) + '的标准线' : '') +
          '，' + (isNeg ? '少了 ' : '多了 ') + devNum + escapeHtml(devUnit) + '，算' + sev.label + '。</div>';
      } else {
        html += '<div class="coach-say">这次没有可比的实测值，先看下面的时间点。</div>';
      }
      html += '<div class="coach-jumps">';
      g.segs.forEach(function (sg) {
        var jt = segPeakTime(sg, item && item.result);
        html += '<button type="button" class="coach-jump" data-t="' + (jt == null ? sg.startT : jt) + '">' +
          escapeHtml(fmtT(sg.startT)) + '</button>';
      });
      html += '</div>';
      var statTxt = coachStatText(j, g.id);
      if (statTxt) html += '<div class="coach-std">对照标准：' + escapeHtml(statTxt.replace(/^标准/, '')) + '。</div>';
      html += '<div class="coach-src-line">阈值来源：' + src + '</div>';
      html += '</div></div>';

      html += '<div class="coach-row"><span class="coach-k">练什么</span><div class="coach-v">';
      if (drill) {
        var stepTxt = coachJoinSents(drill.steps);
        html += '<div class="coach-say">练「' + escapeHtml(drill.name) + '」：' + escapeHtml(stepTxt) +
          (drill.cue ? '记住一句话：' + escapeHtml(drill.cue) : '') + '</div>';
      } else {
        html += '<div class="coach-muted">建议库尚未收录该错误代号，暂不生成纠正动作。</div>';
      }
      html += '</div></div>';

      var verify = coachVerifyText(e.threshold);
      if (verify) {
        html += '<div class="coach-row"><span class="coach-k">下次验证</span><div class="coach-v coach-verify">' +
          escapeHtml(verify) + '，连续两次课做到就算过关。</div></div>';
      }
      html += '</div>';
    });

    if (aiItems) {
      html += '<div class="coach-foot">大模型 ' + escapeHtml(aiLabel) +
        (isFinite(ai.latencyMs) ? ' · ' + ai.latencyMs + 'ms' : '') +
        ' · 每条文案的来源见卡片上的“模型生成 / 模板兜底”标记；「本趟表现 / 差多少 / 下次验证」始终由判定结果直接给出，未交给模型改写。</div></div>';
    } else {
      html += '<div class="coach-foot">建议库 ' + escapeHtml((window.COACH_LIB && window.COACH_LIB.version) || '未加载') +
        ' · 本面板当前全部为模板兜底；「本趟表现 / 差多少 / 下次验证」由本次判定的实测值、阈值、标准统计与阶段周期数直接计算，不生成新数值。</div></div>';
    }
    return html;
  }

  function renderJudgeResult(item) {
    var j = item.judge;
    if (!j) return;
    if (j.scene === 'drown') { renderDrownJudgeResult(item); return; }
    ensureCoachAI(item);
    var sum = j.summary || { hitTypes: 0, hitSegments: 0, naTypes: 0, unsup: 0 };
    var unsupN = j.coverage && j.coverage.unsupported ? j.coverage.unsupported.length : (j.stroke === 'fly' ? 1 : 2);
    var totalN = j.entries ? j.entries.length : 10;
    var naLimit = totalN - unsupN;
    // V0.363 对外演示口径：命中不再写成结论式，改为「疑似问题 · 供人工复核」
    judgeBadge.textContent = sum.hitSegments
      ? '疑似问题 · 供人工复核（' + sum.hitSegments + ' 段 · ' + sum.hitTypes + ' 类）'
      : (sum.naTypes >= naLimit ? '不可判' : '未发现疑似问题');
    judgeBadge.className = 'judge-badge ' + (sum.hitSegments ? 'hit' : (sum.naTypes >= naLimit ? '' : 'ok'));

    var stdNow = findStd(j.stdId);
    var jItemView = j.viewKey || legacyViewKey(j.viewMode);
    var jStdView = j.stdViewKey || legacyViewKey(j.stdView);
    var meta = '比对标准：' + j.stdName + (stdNow ? '' : '（该标准已删除）') +
      ' · 标准视角：' + viewName(jStdView) +
      ' · 待判视角：' + viewName(jItemView) +
      (isFinite(j.autoConf) ? '（自动判定置信度 ' + Math.round(j.autoConf * 100) + '%）' : '') +
      ' · 运行时间：' + new Date(j.ranAt).toLocaleString('zh-CN', { hour12: false }) +
      ' · 红框标签为错误动作描述，错误代号见下方列表' +
      ' · 红框显示已延长至至少 ' + HIT_SHOW_MIN_SEC + ' 秒，暂停会自动对齐到该段的判定帧';
    judgeMeta.textContent = meta;

    var html = cfgOldBlock(j, false);
    if (!stdNow) html += '<div class="judge-warn">比对使用的标准动作已被删除，以下结果仅作历史记录；如需重新判定请另选标准。</div>';
    (j.notes || []).forEach(function (n) {
      html += '<div class="judge-warn">' + escapeHtml(n) + '</div>';
    });
    if (sum.hitSegments === 0 && sum.naTypes < naLimit) {
      html += '<p class="judge-empty">本次未发现超出阈值的错误段。判定范围仅限上方已接入的类型，未覆盖的类型不代表没有错误。</p>';
    }
    html += renderCoachPanel(j, item);
    // V0.355 换气/口部提示：只描述现象，排在课评之后，不影响判定分数与结论
    html += renderMouthHint(item);
    j.entries.forEach(function (e) {
      var cls = 'judge-row' + (e.status === 'hit' ? ' hit' : (e.status === 'na' ? ' na' : ''));
      html += '<div class="' + cls + '" title="错误代号：' + escapeHtml(e.id) + '"><div class="judge-row-top">' +
        '<span class="judge-id">' + e.id + '</span>' +
        '<span class="judge-name">' + escapeHtml(errNameOf(e.id, e.name)) +
          (errSubOf(e.id) ? '<span class="judge-sub">（' + escapeHtml(errSubOf(e.id)) + '）</span>' : '') + '</span>' +
        (e.coverage === 'partial' ? '<span class="judge-cov">部分覆盖</span>' : '') +
        '<span class="judge-status ' + e.status + '">' + statusLabel(e.status) + '</span>' +
        (e.threshold ? '<span class="judge-thr">阈值：<b>' + escapeHtml(e.threshold) + '</b> · ' +
          (e.calibrated ? '标准标定' : (e.cfg ? '配置表（未标定）' : '初值，未标定')) + '</span>' : '') +
        '</div>';
      if (e.status === 'na' || e.status === 'unsup') {
        html += '<div class="judge-reason">' + escapeHtml(e.reason) + '</div>';
      }
      if (e.covNote) html += '<div class="judge-covnote">' + escapeHtml(e.covNote) + '</div>';
      (e.segments || []).forEach(function (sg) {
        var kv = (sg.metrics || []).map(function (m) {
          return escapeHtml(m.label) + ' ' + escapeHtml(m.value) + (m.threshold ? '（阈值 ' + escapeHtml(m.threshold) + '）' : '');
        }).join(' · ');
        var jt = segPeakTime(sg, item.result);
        html += '<div class="judge-seg" data-t="' + (jt == null ? sg.startT : jt) + '" title="点击暂停并跳到该错误段的判定帧（红框显示已延长至至少 ' + HIT_SHOW_MIN_SEC + ' 秒）">' +
          '<span class="judge-seg-time">' + fmtT(sg.startT) + '–' + fmtT(sg.endT) + '</span> ' +
          '<span class="judge-seg-kv">' + escapeHtml(sg.text || '') + '</span>' +
          (kv ? '<div class="judge-seg-kv">' + kv + '</div>' : '') +
          '</div>';
      });
      html += '</div>';
    });
    judgeList.innerHTML = html;
    // V0.363：教练课评面板的「开始动作分析」只是同一判定入口的重复触发点，不新增任何判定逻辑
    var coachRun = judgeList.querySelector('[data-coach-run]');
    if (coachRun) {
      coachRun.addEventListener('click', function () {
        if (judgeRunBtn && !judgeRunBtn.disabled) judgeRunBtn.click();
      });
    }
  }

  // ---------------------------------------------------------------- 水下时长
  /* 骨骼点本身不含水面信息：先用标定水面线作参照，再判断头部相对水线的位置。
   * 标定按机位保存在 localStorage，同机位后续视频直接复用。 */
  var activeWater = null;   // { ok, needCalib, profile, water, judge, alertCum }
  var calib = null;         // 标定进行中：{ item, p1, p2, hover }
  var CALIB_MIN_SPAN = 0.12;

  /* ---- 超时提醒
   *  alertXSec 只在用户点「确认」后更新；未确认的输入不参与任何判定。
   *  alertCum 是逐帧「当前水下段内已累计的水下时长」，与面板水下时长同一套口径
   *  （只累计 tri===2 的帧，不确定帧不计时），因此阈值判定与读数天然一致。 */
  var alertXSec = null;     // 已生效阈值（秒），null = 未设置
  var alertBadge = { on: false, segIdx: -1, elapsed: 0, x: null, since: 0 };

  function loadCalib() {
    var store = { profiles: [] };
    try {
      var raw = localStorage.getItem(CALIB_KEY);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && o.profiles instanceof Array) store = o;
      }
    } catch (e) { /* 隐私模式/空间不足时退回内存态 */ }
    return store;
  }

  function saveCalib(store) {
    try { localStorage.setItem(CALIB_KEY, JSON.stringify(store)); } catch (e) { /* noop */ }
  }

  /** 直线在某个归一化 x 处的 y */
  function lineYAt(p1, p2, x) {
    var dx = p2.x - p1.x;
    if (Math.abs(dx) < 1e-6) return (p1.y + p2.y) / 2;
    return p1.y + (p2.y - p1.y) * ((x - p1.x) / dx);
  }

  /* V0.404：侧视机位的水面几何不再只认直线。
   * 直线（两点）/ 开放曲线（3–4 点，横跨大半画幅）/ 闭合区域（3–4 点围成多边形）
   * 三种表示共用同一套 ±3% 自校正、迟滞、分段与计时口径，差别只在「gap 怎么求」。 */
  function profileIsRegion(profile) {
    return !!(profile && profile.kind === 'poly' && profile.poly && profile.poly.length >= 3);
  }

  /** 水面几何统一取值：直线或开放曲线在归一化 x 处的水面 y。
   *  闭合区域没有「某 x 处的水面 y」，调用前必须先判 profileIsRegion。 */
  function profileYAt(profile, u, dy) {
    var off = dy || 0;
    if (profile && profile.kind === 'open' && (profile.curve || profile.polyline)) {
      return planeBoundaryAt(profile, u) + off;
    }
    if (profile && profile.p1 && profile.p2) return lineYAt(profile.p1, profile.p2, u) + off;
    return 0.5 + off;
  }

  /** 单个人体框相对水面几何的带符号间隙（正 = 水在下 / 水下方向）。
   *  直线与开放曲线：框上沿左/中/右三点取最小间隙（与改造前完全一致）。
   *  闭合区域：沿框上沿取 5 点，取与边界的最大带符号距离（区域内 = 水面之上 = 负），
   *  与池底机位 judgeFramesPlane 同一口径。 */
  function boxGapAgainstProfile(profile, b, dy) {
    var g = Infinity;
    var ly = 0;
    if (profileIsRegion(profile)) {
      for (var k = 0; k <= 4; k++) {
        var u5 = b.x + (b.w * k) / 4;
        var d5 = polySignedGap(profile.poly, u5, b.y);
        if (d5 < g) { g = d5; ly = b.y; }
      }
      return { g: g, ly: ly };
    }
    var us = [b.x, b.x + b.w * 0.5, b.x + b.w];
    for (var i = 0; i < us.length; i++) {
      var yy = profileYAt(profile, Math.max(0, Math.min(1, us[i])), dy);
      if (b.y - yy < g) { g = b.y - yy; ly = yy; }
    }
    return { g: g, ly: ly };
  }

  function medianOf(arr) {
    if (!arr.length) return 0;
    var a = arr.slice().sort(function (x, y) { return x - y; });
    return a[a.length >> 1];
  }

  /** 逐帧在标定线 ±3% 画面高度内找水平边缘最强的一条等斜率线，
   *  再做时间中值滤波：单帧抖动（波浪）不直接采用。 */
  function computeWaterLine(res, profile) {
    var edge = res.edge;
    if (!edge || !edge.rows || !edge.data) return { ok: false, reason: 'no-edge' };
    var rows = edge.rows;
    var bands = edge.bands;
    var data = edge.data;
    var count = res.count;
    var p1 = profile.p1;
    var p2 = profile.p2;

    // 斜置/弯曲时每个横向带的水面 y 不同，按带分别取行（直线走 lineYAt，曲线走 planeBoundaryAt）
    var bandY = [];
    for (var b = 0; b < bands; b++) bandY.push(profileYAt(profile, (b + 0.5) / bands, 0));

    var step = 1 / rows;
    var dyRaw = new Float32Array(count);
    var conf = new Float32Array(count);
    var weak = 0;
    for (var i = 0; i < count; i++) {
      var off = i * rows * bands;
      var best = -1;
      var bestD = 0;
      var sum = 0;
      var nAll = 0;
      for (var d = -WATER_BAND_FRAC; d <= WATER_BAND_FRAC + 1e-9; d += step) {
        var s = 0;
        var n = 0;
        for (var k = 0; k < bands; k++) {
          var yy = bandY[k] + d;
          if (yy <= 0.002 || yy >= 0.998) continue;
          var r = Math.round(yy * (rows - 1));
          s += data[off + r * bands + k];
          n++;
        }
        if (!n) continue;
        s /= n;
        sum += s;
        nAll++;
        if (s > best) { best = s; bestD = d; }
      }
      var mean = nAll ? sum / nAll : 0;
      dyRaw[i] = bestD;
      conf[i] = best - mean;     // 峰值相对带内均值的突出程度（0–255 灰度梯度）
      if (best < 6 || best - mean < 2.5) weak++;
    }

    // 时间中值滤波（窗口约 0.3s），再把结果夹在 ±3% 内
    var win = Math.max(3, Math.round(WATER_MEDIAN_WIN * (res.fps || 30)));
    if (win % 2 === 0) win++;
    var half = (win - 1) >> 1;
    var dy = new Float32Array(count);
    var offs = [];
    for (var j = 0; j < count; j++) {
      var arr = [];
      var lo = Math.max(0, j - half);
      var hi = Math.min(count - 1, j + half);
      for (var g = lo; g <= hi; g++) arr.push(dyRaw[g]);
      var med = medianOf(arr);
      if (med > WATER_BAND_FRAC) med = WATER_BAND_FRAC;
      if (med < -WATER_BAND_FRAC) med = -WATER_BAND_FRAC;
      dy[j] = med;
      offs.push(Math.abs(med) * 100);
    }
    offs.sort(function (a, b) { return a - b; });
    var stats = {
      p50: offs.length ? offs[offs.length >> 1] : 0,
      p90: offs.length ? offs[Math.floor(offs.length * 0.9)] : 0,
      max: offs.length ? offs[offs.length - 1] : 0,
      weakRatio: count ? weak / count : 1,
      window: win
    };
    return { ok: true, dy: dy, dyRaw: dyRaw, conf: conf, stats: stats };
  }

  /** 人体在画面里的最高点估计：取该帧最靠上的方框的上沿中心。
   *  这里不用关键点，只把方框上沿当作“人露在画面里的最高位置”，
   *  仅用于自动识别水面时的位置先验，不参与水下/水面判定。 */
  function subjectPoint(res, i) {
    var list = frameBoxes(res, i);
    if (!list.length) return null;
    var best = list[0];
    for (var k = 1; k < list.length; k++) if (list[k].y < best.y) best = list[k];
    return { x: best.x + best.w / 2, y: best.y };
  }

  /** 人体最高点在画面里的纵向分布（自动识别用来约束搜索范围，也是“这条线是否可能是水面”的语义判据）。 */
  function headSpan(res) {
    var count = res.count;
    if (!res.boxes) return null;
    var ys = [];
    for (var i = 0; i < count; i++) {
      var est = subjectPoint(res, i);
      if (est && est.y > 0 && est.y < 1) ys.push(est.y);
    }
    if (ys.length < Math.max(5, count * 0.2)) return null;
    ys.sort(function (a, b) { return a - b; });
    return {
      p50: ys[ys.length >> 1],
      p10: ys[Math.floor(ys.length * 0.1)],
      n: ys.length
    };
  }

  /** 自动识别水面：不依赖任何人工标定。
   *  输入是分析阶段存下的逐帧 8 带边缘剖面（与手动路径完全同一份数据），
   *  输出一条归一化直线（p1/p2），交给 computeWaterLine 做逐帧 ±3% 自校正，
   *  因此自动与手动两条路径的后续判定口径完全一致，差异只来自初始水线位置。
   *
   *  与「找整幅画面最强水平边」的做法不同，这里做三件事：
   *   1) 斜率 × 位置的全局搜索（±0.30，步长 0.02），8 个横向带按坡度错位累加，
   *      所以斜置水线不会被抹平；判据要求它在整幅宽度上都成立（带覆盖数）。
   *   2) 位置先验：水面必须高于头部常态活动范围（水面把游泳者分成水上/水下两部分）。
   *      池底泳道线、身体轮廓这类强边通常落在头部高度以下，会被这条先验排除。
   *   3) 取“边缘支持度的起始沿”而不是整幅峰值行：峰值常落在水体内部高纹理区
   *      （泳者躯干、池底），水面则是支持度从背景噪声抬升的位置。
   *  失败时返回 { ok:false, reason:'no-water', metrics }，绝不用默认位置兜底。 */
  function autoDetectWater(res) {
    var edge = res && res.edge;
    if (!edge || !edge.rows || !edge.data) return { ok: false, reason: 'no-edge' };
    var rows = edge.rows;
    var bands = edge.bands;
    var data = edge.data;
    var count = res.count;
    if (count < 5 || rows < 40) return { ok: false, reason: 'no-water', metrics: null };

    // ---- 位置先验：水线在头部中位高度之上（留 2% 画面高余量）
    var hs = headSpan(res);
    if (!hs) return { ok: false, reason: 'no-head', metrics: null };
    var yMin = Math.max(2, Math.round(rows * AUTO_EDGE_MARGIN));
    var yMax = Math.min(rows - 3, Math.round(Math.min(0.80, hs.p50 - 0.02) * (rows - 1)));
    if (yMax - yMin < rows * 0.05) {
      return {
        ok: false, reason: 'no-water',
        metrics: { reason: 'position', headP50: hs.p50, y: hs.p50, support: 0, peak: 0, contrast: 0, jitter: 1 }
      };
    }

    var bandX = [];
    for (var b = 0; b < bands; b++) bandX.push((b + 0.5) / bands - 0.5);

    var bestSlope = 0;
    var bestScore = -1;
    var bestPeak = 0;
    var bestContrast = 0;
    var bestSupport = 0;
    var S = new Float32Array(rows);
    var G = new Float32Array(rows);

    for (var slope = -AUTO_SLOPE_MAX; slope <= AUTO_SLOPE_MAX + 1e-9; slope += AUTO_SLOPE_STEP) {
      // 各横向带相对画面中心的行偏移：斜线在每个带里的 y 不同
      var offs = [];
      for (var k = 0; k < bands; k++) offs.push(Math.round(slope * bandX[k] * (rows - 1)));

      G.fill(0);
      var peakSum = 0;
      var contrastSum = 0;
      var support = 0;
      for (var i = 0; i < count; i++) {
        var base = i * rows * bands;
        var localBest = -1;
        var total = 0;
        for (var y = yMin; y <= yMax; y++) {
          var sum = 0;
          var n = 0;
          for (var kk = 0; kk < bands; kk++) {
            var yy = y + offs[kk];
            if (yy < 1 || yy > rows - 2) continue;
            sum += data[base + yy * bands + kk];
            n++;
          }
          var v = n ? sum / n : 0;
          S[y] = v;
          total += v;
          if (v > localBest) localBest = v;
        }
        var mean = total / (yMax - yMin + 1);
        if (localBest >= 8 && localBest - mean >= 3) {
          support++;
          peakSum += localBest;
          contrastSum += localBest - mean;
        }
        for (var y2 = yMin; y2 <= yMax; y2++) G[y2] += S[y2];
      }
      var sup = count ? support / count : 0;
      var meanPeak = support ? peakSum / support : 0;
      // 支持帧越多、边缘越强，这条候选线越可信；不支持任何帧的候选直接淘汰
      var score = support ? meanPeak * sup : 0;
      if (score > bestScore) {
        bestScore = score;
        bestSlope = slope;
        bestPeak = meanPeak;
        bestContrast = support ? contrastSum / support : 0;
        bestSupport = sup;
      }
    }

    if (!isFinite(bestScore) || bestScore <= 0) {
      return { ok: false, reason: 'no-water', metrics: { reason: 'support', support: 0, peak: 0, contrast: 0, jitter: 1 } };
    }

    // 用选中的斜率再做一次全片累加，得到支持度沿高度的分布
    var offsB = [];
    for (var k2 = 0; k2 < bands; k2++) offsB.push(Math.round(bestSlope * bandX[k2] * (rows - 1)));
    G.fill(0);
    for (var i2 = 0; i2 < count; i2++) {
      var base2 = i2 * rows * bands;
      for (var y3 = yMin; y3 <= yMax; y3++) {
        var sum2 = 0;
        var n2 = 0;
        for (var k3 = 0; k3 < bands; k3++) {
          var yy2 = y3 + offsB[k3];
          if (yy2 < 1 || yy2 > rows - 2) continue;
          sum2 += data[base2 + yy2 * bands + k3];
          n2++;
        }
        if (n2) G[y3] += sum2 / n2;
      }
    }
    var yPeak = yMin;
    var gPeak = -1;
    for (var y4 = yMin; y4 <= yMax; y4++) if (G[y4] > gPeak) { gPeak = G[y4]; yPeak = y4; }
    // 次强「另一条」水平边（与主峰相距 >6% 画面高）：用来判断水线是否有唯一性
    var secondBest = 0;
    var gapRows = Math.max(3, Math.round(rows * 0.06));
    for (var y6 = yMin; y6 <= yMax; y6++) {
      if (Math.abs(y6 - yPeak) <= gapRows) continue;
      if (G[y6] > secondBest) secondBest = G[y6];
    }
    // 起始沿：支持度从噪声抬升到峰值 55% 的第一行（水面边界本身，而不是水体内部纹理峰）
    var yBest = yPeak;
    for (var y7 = yMin; y7 <= yPeak; y7++) {
      if (G[y7] >= gPeak * 0.55) { yBest = y7; break; }
    }

    // 逐帧在起始沿 ±4% 内找本帧位置，衡量抖动（波浪/手持晃动）
    var win = Math.max(2, Math.round(rows * 0.04));
    var args = [];
    for (var i3 = 0; i3 < count; i3++) {
      var base3 = i3 * rows * bands;
      var lo = Math.max(yMin, yBest - win);
      var hi = Math.min(yMax, yBest + win);
      var fb = -1;
      var fy = yBest;
      for (var y5 = lo; y5 <= hi; y5++) {
        var sum3 = 0;
        var n3 = 0;
        for (var k4 = 0; k4 < bands; k4++) {
          var yy3 = y5 + offsB[k4];
          if (yy3 < 1 || yy3 > rows - 2) continue;
          sum3 += data[base3 + yy3 * bands + k4];
          n3++;
        }
        var v3 = n3 ? sum3 / n3 : 0;
        if (v3 > fb) { fb = v3; fy = y5; }
      }
      args.push(fy);
    }
    var sortedArgs = args.slice().sort(function (a, b) { return a - b; });
    var q1 = sortedArgs[Math.floor(sortedArgs.length * 0.25)];
    var q3 = sortedArgs[Math.floor(sortedArgs.length * 0.75)];
    var jitter = (q3 - q1) / rows;
    // 位置取逐帧中位数，避免个别帧把线拉偏
    var yMedRow = sortedArgs[sortedArgs.length >> 1];
    var horizonY = Math.max(yMin, Math.min(yMax, yMedRow)) / (rows - 1);

    // ---- 横向一致度：整幅宽度上至少 5 个带在候选行上都有可观响应（≥该带峰值的 45%）
    //      排除只在局部出现的物体边缘（手臂、泳道线、气泡）；水面在整幅宽度上都存在，
    //      即使每个带的最强行落在泳者身上，各带在水面行上的响应依然不弱。
    var bandHit = 0;
    for (var bk = 0; bk < bands; bk++) {
      var bPeak = 0;
      var bAt = 0;
      for (var by = yMin; by <= yMax; by++) {
        var byy = by + offsB[bk];
        if (byy < 1 || byy > rows - 2) continue;
        var bsum = 0;
        for (var bi = 0; bi < count; bi++) bsum += data[bi * rows * bands + byy * bands + bk];
        if (bsum > bPeak) bPeak = bsum;
        if (Math.abs(by - yMedRow) <= 1) bAt = bsum;
      }
      if (bPeak > 0 && bAt / bPeak >= 0.45) bandHit++;
    }

    // ---- 语义统计：头部在水线以上的帧占比（只作为判据展示，不单独决定成败）
    //      全水下机位里头部可以整段都在水面以下，这不是失败条件。
    var above = 0;
    var vis = 0;
    for (var hi2 = 0; hi2 < count; hi2++) {
      var e2 = subjectPoint(res, hi2);
      if (!e2) continue;
      vis++;
      if (e2.y <= horizonY + bestSlope * (e2.x - 0.5)) above++;
    }
    var aboveFrac = vis ? above / vis : 0;

    // 倾角按真实像素宽高换算：斜率是「整幅画面宽内的 y 变化」
    var arW = res.srcW || 0;
    var arH = res.srcH || 0;
    var angle = (arW && arH) ? Math.atan2(bestSlope * arH, arW) * 180 / Math.PI : 0;
    var metrics = {
      support: bestSupport,
      peak: bestPeak,
      contrast: bestContrast,
      jitter: jitter,
      slope: bestSlope,
      y: horizonY,
      margin: gPeak > 0 ? 1 - secondBest / gPeak : 0,
      bands: bandHit,
      above: aboveFrac,
      headP50: hs.p50,
      angle: angle
    };

    var ok = bestSupport >= AUTO_MIN_SUPPORT && bestPeak >= AUTO_MIN_PEAK &&
      bestContrast >= AUTO_MIN_CONTRAST && jitter <= AUTO_MAX_JITTER && bandHit >= 5;
    if (!ok) {
      metrics.reason = bestSupport < AUTO_MIN_SUPPORT ? 'support'
        : (bestPeak < AUTO_MIN_PEAK ? 'peak'
          : (bestContrast < AUTO_MIN_CONTRAST ? 'contrast'
            : (jitter > AUTO_MAX_JITTER ? 'jitter' : 'span')));
      return { ok: false, reason: 'no-water', metrics: metrics };
    }

    var confSupport = Math.min(1, bestSupport / 0.9);
    var confContrast = Math.min(1, bestContrast / 10);
    var confStab = Math.max(0, 1 - jitter / (AUTO_MAX_JITTER * 1.4));
    var confidence = Math.round(100 * (0.4 * confSupport + 0.3 * confContrast + 0.3 * confStab));
    metrics.confidence = Math.max(0, Math.min(99, confidence));

    var p1 = { x: 0, y: Math.max(0.01, Math.min(0.99, horizonY - bestSlope * 0.5)) };
    var p2 = { x: 1, y: Math.max(0.01, Math.min(0.99, horizonY + bestSlope * 0.5)) };
    return {
      ok: true,
      line: { p1: p1, p2: p2 },
      metrics: metrics
    };
  }

  /** 头部位置：鼻 / 双眼中心 / 双耳中心加权（V0.282：面部只保留 16 点，
   *  原「眉中点 + 眉→下巴外推头顶点」两条线索随眉/下颌点一并移除）。
   *  不依赖单一关键点；可见锚点不足两个时返回 null（宁可判“不确定”）。 */
  function headEstimate(pts) {
    var cand = [];
    function add(k, w, min) {
      var c = pts[k * 3 + 2];
      if (c < min) return;
      cand.push({ x: pts[k * 3], y: pts[k * 3 + 1], w: w * Math.min(1, Math.max(0.3, c)) });
    }
    add(0, 1.0, 0.30);   // 鼻

    var e1 = pts[5];     // 左眼置信度
    var e2 = pts[8];     // 右眼置信度
    if (e1 >= 0.25 && e2 >= 0.25) {
      cand.push({
        x: (pts[3] + pts[6]) / 2,
        y: (pts[4] + pts[7]) / 2,
        w: 1.0 * Math.min(1, Math.max(0.3, (e1 + e2) / 2))
      });
    }

    var a1 = pts[11];    // 左耳
    var a2 = pts[14];    // 右耳
    if (a1 >= 0.25 && a2 >= 0.25) {
      cand.push({
        x: (pts[9] + pts[12]) / 2,
        y: (pts[10] + pts[13]) / 2,
        w: 0.7 * Math.min(1, Math.max(0.3, (a1 + a2) / 2))
      });
    }

    var sw = 0;
    var sx = 0;
    var sy = 0;
    for (var i = 0; i < cand.length; i++) {
      sw += cand[i].w;
      sx += cand[i].x * cand[i].w;
      sy += cand[i].y * cand[i].w;
    }
    if (cand.length < 2 || sw < 1.0) return null;
    return { x: sx / sw, y: sy / sw, n: cand.length };
  }

  /** 头部三态：2 水下 / 1 水上 / 0 不确定。
   *  判定输入是「头部到水面边界的带符号距离」gap：正值 = 水中，负值 = 水面之上。
   *  侧视（水线）传 gap = 头顶 y − 水线 y；池底（水面区域）传 gap = 到区域边界的距离。
   *  两种机位只在 gap 的定义上不同，迟滞、分段、计时完全共用这一套。 */
  function judgeFromGap(res, gap, vis, extra) {
    var count = res.count;
    var times = res.times;
    var tri = new Uint8Array(count);
    var counts = [0, 0, 0];
    var visN = 0;
    var band = extra.band || WATER_TRI_BAND;

    for (var i = 0; i < count; i++) {
      if (!vis[i] || !isFinite(gap[i])) { tri[i] = 0; counts[0]++; continue; }
      visN++;
      var d = gap[i];
      if (d > band) { tri[i] = 2; counts[2]++; }
      else if (d < -band) { tri[i] = 1; counts[1]++; }
      else { tri[i] = 0; counts[0]++; }
    }

    // 帧间隔：首选用时间戳，退化为 1/fps
    var dt = 1 / (res.fps || 30);
    if (times && times.length > 2) {
      var diffs = [];
      for (var q = 1; q < Math.min(count, 30); q++) diffs.push(times[q] - times[q - 1]);
      var md = medianOf(diffs);
      if (md > 0.001 && md < 2) dt = md;
    }

    // 迟滞：连续同向 WATER_MIN_RUN 帧才切换状态；不确定帧保持上一状态
    var committed = new Uint8Array(count);
    var state = 0;
    var cand = 0;
    var candN = 0;
    for (var j = 0; j < count; j++) {
      var t = tri[j];
      if (t !== 0) {
        if (t === cand) candN++;
        else { cand = t; candN = 1; }
        if (candN >= WATER_MIN_RUN && state !== cand) {
          state = cand;
          for (var back = j - candN + 1; back <= j; back++) {
            if (back >= 0) committed[back] = state;
          }
        }
      }
      committed[j] = state;
    }

    // 分段
    var segs = [];
    var cur = null;
    function closeSeg(lastIdx, unreliable) {
      if (!cur) return;
      var startT = times && times.length === count ? times[cur.start] : cur.start * dt;
      var endT = times && times.length === count ? times[lastIdx] : lastIdx * dt;
      var dur = cur.dur;
      if (dur >= 0.15) {
        segs.push({
          start: cur.start,
          end: lastIdx,
          startT: startT,
          endT: endT,
          duration: dur,
          span: Math.max(0, endT - startT),
          unreliable: !!unreliable
        });
      }
      cur = null;
    }
    for (var f = 0; f < count; f++) {
      if (committed[f] !== 2) {
        closeSeg(cur ? cur.lastUnder : 0, false);
        continue;
      }
      if (tri[f] === 2) {
        if (!cur) cur = { start: f, lastUnder: f, dur: 0, gap: 0 };
        cur.dur += dt;
        cur.lastUnder = f;
        cur.gap = 0;
      } else if (cur) {
        // 不确定：延续当前段，但不计入时长
        cur.gap += dt;
        if (cur.gap >= WATER_UNCERT_MAX_SEC) {
          closeSeg(cur.lastUnder, true);
        }
      }
    }
    closeSeg(cur ? cur.lastUnder : 0, false);

    var total = 0;
    var longest = 0;
    for (var si = 0; si < segs.length; si++) {
      total += segs[si].duration;
      if (segs[si].duration > longest) longest = segs[si].duration;
    }

    return {
      tri: tri,
      headY: extra.headY,
      headX: extra.headX,
      lineY: extra.lineY,
      vis: vis,
      gapY: gap,
      counts: counts,
      segs: segs,
      total: total,
      longest: longest,
      dt: dt,
      band: band,
      visRatio: count ? visN / count : 0,
      plane: extra.plane || null,
      mode: extra.mode || 'side'
    };
  }

  /** 取某帧的全部人体框（归一化坐标）；无框返回空数组 */
  function frameBoxes(res, i) {
    var list = res && res.boxes ? res.boxes[i] : null;
    return list instanceof Array ? list : [];
  }

  /** 侧视：以「整框」相对水线的间隙判断（正 = 整框都在水线以下）。
   *  取框上沿左/中/右三点中最小间隙：只要框有任何一部分在水面以上，就不算水下。 */
  function judgeFrames(res, water, profile) {
    var count = res.count;
    var headY = new Float32Array(count);
    var headX = new Float32Array(count);
    var vis = new Uint8Array(count);
    var lineY = new Float32Array(count);
    var gapY = new Float32Array(count);

    for (var i = 0; i < count; i++) {
      var list = frameBoxes(res, i);
      lineY[i] = profileYAt(profile, 0.5, water.dy[i]);
      if (!list.length) { gapY[i] = NaN; continue; }
      vis[i] = 1;
      var best = null;
      for (var bi = 0; bi < list.length; bi++) {
        var b = list[bi];
        var r = boxGapAgainstProfile(profile, b, water.dy[i]);
        // 多人时取「最靠水下」的那一个：任一方框整框入水即计为水下
        if (!best || r.g > best.g) best = { g: r.g, x: b.x + b.w * 0.5, y: b.y, ly: r.ly };
      }
      gapY[i] = best.g;
      headX[i] = best.x;
      headY[i] = best.y;
      lineY[i] = best.ly;
    }

    return judgeFromGap(res, gapY, vis, {
      headY: headY, headX: headX, lineY: lineY, band: WATER_TRI_BAND, mode: 'side'
    });
  }

  // ---------------------------------------------------------------- 池底机位：水面区域自动识别
  /* 与侧视「找一条水平边」不同，这里要回答的是「画面里哪一块是水面（水平面）的成像」。
   * 只用分析阶段存下的 64×48 网格（gx/gy/lum），不重新解码视频。
   * 两种候选几何同时拟合，按置信度择优：
   *   开放边界 —— 水面延伸到画幅外时，成像是一条横贯全宽的弯曲边界（二次曲线），
   *               边界上方直到画幅上缘都是水面区域。池底机位素材里这是常见形态。
   *   闭合轮廓 —— 水面窗口完整落在画幅内时，成像是一条闭合曲线（按椭圆拟合，
   *               静水近似圆、机位倾斜近似椭圆）。要求 8 个角度扇区都有边界。
   * 判据与侧视同构：支持帧比例、边缘强度、区域内外对比度、逐帧稳定性（抖动）、
   * 横向/角向覆盖（对应侧视的 8 个横向带），外加位置先验（边界必须在头部常态高度
   * 之上、不贴画幅边缘）。任一不达标即判“识别不出水平面”，不做默认值兜底。 */
  function planeAccum(store, channel) {
    var gw = store.gw;
    var gh = store.gh;
    var count = store.count;
    var data = store.data;
    var A = new Float32Array(gw * gh);
    for (var i = 0; i < count; i++) {
      var base = i * gw * gh * 3 + channel;
      for (var c = 0; c < gw * gh; c++) A[c] += data[base + c * 3];
    }
    var n = count ? 1 / count : 0;
    for (var k = 0; k < A.length; k++) A[k] *= n;
    return A;
  }

  /** 网格双线性采样（u/v 为归一化画面坐标） */
  function planeSample(A, gw, gh, u, v) {
    var x = u * gw - 0.5;
    var y = v * gh - 0.5;
    if (x < 0 || y < 0 || x > gw - 1 || y > gh - 1) return 0;
    var x0 = Math.floor(x);
    var y0 = Math.floor(y);
    var x1 = Math.min(gw - 1, x0 + 1);
    var y1 = Math.min(gh - 1, y0 + 1);
    var fx = x - x0;
    var fy = y - y0;
    return A[y0 * gw + x0] * (1 - fx) * (1 - fy) + A[y0 * gw + x1] * fx * (1 - fy) +
      A[y1 * gw + x0] * (1 - fx) * fy + A[y1 * gw + x1] * fx * fy;
  }

  function planeCurveY(curve, u) {
    return curve.a * u * u + curve.b * u + curve.c;
  }

  /** 加权二次拟合 + 迭代剔除离群列（水面边界有波浪，单列起始沿会跳） */
  function robustQuadFit(pts, tol) {
    var keep = pts.map(function () { return true; });
    var coef = null;
    for (var it = 0; it < 4; it++) {
      var s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0;
      var n = 0;
      for (var i = 0; i < pts.length; i++) {
        if (!keep[i]) continue;
        var x = pts[i].x;
        var v = pts[i].v;
        var w = pts[i].w;
        var x2 = x * x;
        s0 += w * x2 * x2; s1 += w * x2 * x; s2 += w * x2;
        s3 += w * x * x * x; s4 += w * x;
        t0 += w * v * x2; t1 += w * v * x; t2 += w * v;
        n++;
      }
      if (n < 4) return null;
      // 3×3 克莱姆法则
      var A0 = s0, B0 = s1, C0 = s2;
      var A1 = s3, B1 = s2, C1 = s4;
      var A2 = s2, B2 = s4, C2 = n;
      var det = A0 * (B1 * C2 - C1 * B2) - B0 * (A1 * C2 - C1 * A2) + C0 * (A1 * B2 - B1 * A2);
      if (Math.abs(det) < 1e-9) return null;
      var a = (t0 * (B1 * C2 - C1 * B2) - B0 * (t1 * C2 - C1 * t2) + C0 * (t1 * B2 - B1 * t2)) / det;
      var b = (A0 * (t1 * C2 - C1 * t2) - t0 * (A1 * C2 - C1 * A2) + C0 * (A1 * t2 - t1 * A2)) / det;
      var c = (A0 * (B1 * t2 - t1 * B2) - B0 * (A1 * t2 - t1 * A2) + t0 * (A1 * B2 - B1 * A2)) / det;
      coef = { a: a, b: b, c: c };
      var nk = 0;
      for (var j = 0; j < pts.length; j++) {
        var res = Math.abs(planeCurveY(coef, pts[j].x) - pts[j].v);
        keep[j] = res <= tol;
        if (keep[j]) nk++;
      }
      if (nk < 4) return null;
    }
    var inl = [];
    for (var k2 = 0; k2 < pts.length; k2++) if (keep[k2]) inl.push(pts[k2]);
    return { coef: coef, inliers: inl };
  }

  /** 沿曲线采样某一帧的竖直梯度均值（offset 为归一化垂直偏移） */
  function planeCurveEdge(store, idx, curve, offset, band) {
    var gw = store.gw;
    var gh = store.gh;
    var data = store.data;
    var base = idx * gw * gh * 3;
    var sum = 0;
    var n = 0;
    var lo = band == null ? 0.02 : band;
    for (var c = 0; c < gw; c++) {
      var u = (c + 0.5) / gw;
      if (u < lo || u > 1 - lo) continue;
      var v = planeCurveY(curve, u) + offset;
      if (v < 0 || v > 1) continue;
      // 只取 gy 通道：水面边界接近水平，竖直梯度最灵敏
      var x = u * gw - 0.5;
      var y = v * gh - 0.5;
      if (x < 0 || y < 0 || x > gw - 1 || y > gh - 1) continue;
      var x0 = Math.floor(x), y0 = Math.floor(y);
      var x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
      var fx = x - x0, fy = y - y0;
      var p00 = data[base + (y0 * gw + x0) * 3 + 1];
      var p10 = data[base + (y0 * gw + x1) * 3 + 1];
      var p01 = data[base + (y1 * gw + x0) * 3 + 1];
      var p11 = data[base + (y1 * gw + x1) * 3 + 1];
      sum += p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy;
      n++;
    }
    return n ? sum / n : 0;
  }

  /** 沿逐列折线测「边界上方的亮度 − 下方亮度」：水面亮、水体暗，向下应明显变暗。
   *  逐帧校正用这个带符号量，避免把别处的强边（画幅上缘/倒影/池壁）当成水面。 */
  function planePolyDrop(store, idx, polyline, offset) {
    var gw = store.gw;
    var gh = store.gh;
    var len = polyline.length;
    var dv = 1.5 / (gh - 1);
    var sum = 0;
    var n = 0;
    for (var c = 0; c < gw; c++) {
      var u = (c + 0.5) / gw;
      if (u < 0.02 || u > 0.98) continue;
      var bi = u * len - 0.5;
      if (bi < 0) bi = 0;
      if (bi > len - 1) bi = len - 1;
      var b0 = Math.floor(bi);
      var b1 = Math.min(len - 1, b0 + 1);
      var v = polyline[b0] + (polyline[b1] - polyline[b0]) * (bi - b0) + offset;
      var la = planeLumAt(store, idx, u, v - dv);
      var lb = planeLumAt(store, idx, u, v + dv);
      if (!isFinite(la) || !isFinite(lb)) continue;
      sum += la - lb;
      n++;
    }
    return n ? sum / n : 0;
  }

  function planeLumAt(store, idx, u, v) {
    var gw = store.gw, gh = store.gh;
    var x = u * gw - 0.5, y = v * gh - 0.5;
    if (x < 0 || y < 0 || x > gw - 1 || y > gh - 1) return NaN;
    var x0 = Math.floor(x), y0 = Math.floor(y);
    var x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    var fx = x - x0, fy = y - y0;
    var base = idx * gw * gh * 3 + 2;
    var p00 = store.data[base + (y0 * gw + x0) * 3];
    var p10 = store.data[base + (y0 * gw + x1) * 3];
    var p01 = store.data[base + (y1 * gw + x0) * 3];
    var p11 = store.data[base + (y1 * gw + x1) * 3];
    return p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy;
  }

  function medianFilterArr(arr, win) {
    var n = arr.length;
    var out = new Float32Array(n);
    if (win % 2 === 0) win++;
    var half = (win - 1) >> 1;
    for (var i = 0; i < n; i++) {
      var lo = Math.max(0, i - half);
      var hi = Math.min(n - 1, i + half);
      var tmp = [];
      for (var j = lo; j <= hi; j++) tmp.push(arr[j]);
      out[i] = medianOf(tmp);
    }
    return out;
  }

  function iqrOf(arr) {
    if (!arr.length) return 0;
    var a = Array.prototype.slice.call(arr).sort(function (x, y) { return x - y; });
    var q1 = a[Math.floor(a.length * 0.25)];
    var q3 = a[Math.floor(a.length * 0.75)];
    return q3 - q1;
  }

  /** 开放边界的纵向位置：优先用逐列折线（水面边界有波浪，单条抛物线压不住），
   *  手动标定只有 3–4 个点时用二次曲线。 */
  function planeBoundaryAt(profile, u) {
    if (profile && profile.polyline && profile.polyline.length) {
      var pl = profile.polyline;
      var x = u * pl.length - 0.5;
      var v;
      if (x <= 0) v = pl[0];
      else if (x >= pl.length - 1) v = pl[pl.length - 1];
      else {
        var x0 = Math.floor(x);
        var f = x - x0;
        v = pl[x0] * (1 - f) + pl[x0 + 1] * f;
      }
      // 逐列折线保留起伏，但相对二次拟合的偏离限幅：字幕、灯带、池壁这类
      // 局部强对比会在个别列把边界拉出尖峰，限幅后仍是可用几何描述。
      if (profile.curve) {
        var q = planeCurveY(profile.curve, u);
        var lim = 0.045;
        if (v > q + lim) v = q + lim;
        else if (v < q - lim) v = q - lim;
      }
      return v;
    }
    return planeCurveY(profile.curve, u);
  }

  /** 开放边界候选：横贯全宽的水面下缘（水面区域在边界上方）。
   *  边界定位用「半高跨越」：逐列先找最亮处（水面亮带），再取其下方的暗底，
   *  亮度降到两者中点处即水面下缘。直接用 |dy| 峰值或最陡下降会被画幅上缘、
   *  字幕、泳者倒影、池壁和中心光柱拉到别的位置。 */
  function detectOpenSurface(res, hs) {
    var store = res.plane;
    var gw = store.gw;
    var gh = store.gh;
    var count = store.count;
    var A = planeAccum(store, 1);
    var L = planeAccum(store, 2);
    // 纵向 3 行平滑（亮度与梯度都做，抑制单格噪声）
    var Ls = new Float32Array(gw * gh);
    var As = new Float32Array(gw * gh);
    for (var y0 = 0; y0 < gh; y0++) {
      for (var x0 = 0; x0 < gw; x0++) {
        var sl = 0, sg = 0, nn = 0;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = y0 + dy;
          if (yy < 0 || yy >= gh) continue;
          sl += L[yy * gw + x0];
          sg += A[yy * gw + x0];
          nn++;
        }
        Ls[y0 * gw + x0] = nn ? sl / nn : 0;
        As[y0 * gw + x0] = nn ? sg / nn : 0;
      }
    }

    var vMin = 0.02;
    var vMax = Math.min(0.90, hs.p50 - 0.02);
    var metricsBase = {
      geometry: 'open',
      headP50: hs.p50,
      support: 0,
      peak: 0,
      contrast: 0,
      jitter: 1,
      sectors: 0,
      confidence: 0
    };
    if (vMax - vMin < 0.10) {
      metricsBase.reason = 'position';
      return { ok: false, metrics: metricsBase };
    }
    // 从第 3 行开始：第 0 行的差分为 0，第 1–2 行是画幅上缘的边界效应
    var lo = Math.max(3, Math.round(vMin * (gh - 1)));
    var hi = Math.min(gh - 2, Math.round(vMax * (gh - 1)));

    var rows = new Array(gw);
    var peaks = new Float32Array(gw);
    var valid = new Uint8Array(gw);
    for (var c = 0; c < gw; c++) {
      // 半高跨越法：先找该列最亮处（水面亮带），再找它下方的暗底，取二者中点作为水面下缘。
      // 比“最陡变暗”稳：中心光柱/倒影在亮带下方还有一段次亮区，最陡处会被拉到更低的位置。
      var py = -1;
      var pv = -1e9;
      for (var y0 = lo; y0 <= hi; y0++) {
        var lv = Ls[y0 * gw + c];
        if (lv > pv) { pv = lv; py = y0; }
      }
      var my = -1;
      var mv = 1e9;
      for (var y2 = py + 1; y2 <= hi; y2++) {
        var lv2 = Ls[y2 * gw + c];
        if (lv2 < mv) { mv = lv2; my = y2; }
      }
      peaks[c] = py >= 0 && my > py ? As[py * gw + c] : 0;
      if (py >= 0 && my > py && pv - mv >= 8) {
        var half = mv + 0.5 * (pv - mv);
        var br = -1;
        for (var y3 = py + 1; y3 <= my; y3++) {
          if (Ls[y3 * gw + c] <= half) { br = y3; break; }
        }
        if (br >= 0) {
          rows[c] = br / (gh - 1);
          valid[c] = 1;
        } else {
          rows[c] = null;
        }
      } else {
        rows[c] = null;
      }
    }
    var validN = 0;
    for (var v0 = 0; v0 < gw; v0++) if (valid[v0]) validN++;
    if (validN < gw * 0.3) {
      metricsBase.reason = 'support';
      return { ok: false, metrics: metricsBase };
    }

    // 缺测列用左右最近的有效列线性插补
    function fillGaps(src) {
      var out = src.slice();
      for (var i = 0; i < gw; i++) {
        if (out[i] != null) continue;
        var l = i - 1;
        while (l >= 0 && out[l] == null) l--;
        var r = i + 1;
        while (r < gw && out[r] == null) r++;
        if (l >= 0 && r < gw) out[i] = out[l] + (out[r] - out[l]) * (i - l) / (r - l);
        else if (l >= 0) out[i] = out[l];
        else if (r < gw) out[i] = out[r];
        else out[i] = 0.5;
      }
      return out;
    }
    function smooth(src, w) {
      var out = new Float32Array(gw);
      var half = (w - 1) >> 1;
      for (var i = 0; i < gw; i++) {
        var tmp = [];
        for (var j = Math.max(0, i - half); j <= Math.min(gw - 1, i + half); j++) tmp.push(src[j]);
        out[i] = medianOf(tmp);
      }
      return out;
    }
    var filled = fillGaps(rows);
    var bv = smooth(filled, 5);
    // 剔除离群列（被泳者/池壁拉走的列），重插补后再平滑一次
    var outlier = 0;
    for (var pass = 0; pass < 2; pass++) {
      var refined = new Array(gw);
      for (var c2 = 0; c2 < gw; c2++) {
        refined[c2] = Math.abs(filled[c2] - bv[c2]) * (gh - 1) > 4 ? null : filled[c2];
        if (refined[c2] == null && rows[c2] != null) outlier++;
      }
      filled = fillGaps(refined);
      bv = smooth(filled, 5);
    }

    // 位置先验：边界在画幅内、不贴边、且整体高于头部常态位置
    var posOk = true;
    for (var c3 = 0; c3 < gw; c3++) {
      if (bv[c3] < AUTO_PLANE_MARGIN || bv[c3] > 1 - AUTO_PLANE_MARGIN) { posOk = false; break; }
    }
    if (vMax > 0) {
      for (var c4 = 0; c4 < gw; c4++) if (bv[c4] > vMax + 0.02) { posOk = false; break; }
    }

    // 横向覆盖/一致度：逐列测量值与最终边界吻合的列
    var onCols = new Uint8Array(gw);
    var onN = 0;
    for (var c5 = 0; c5 < gw; c5++) {
      if (rows[c5] != null && Math.abs(rows[c5] - bv[c5]) * (gh - 1) <= 2.5) {
        onCols[c5] = 1;
        onN++;
      }
    }
    var sectors = 0;
    for (var s = 0; s < 8; s++) {
      var cA = Math.floor(s * gw / 8);
      var cB = Math.floor((s + 1) * gw / 8);
      var hit = 0;
      for (var ci = cA; ci < cB; ci++) if (onCols[ci]) hit++;
      if (hit >= (cB - cA) * 0.6) sectors++;
    }

    // 逐帧垂直偏移（±6% 画面高），再做时间中值滤波
    var rawOff = new Float32Array(count);
    var supported = 0;
    var peakSum = 0;
    var peakN = 0;
    for (var c6 = 0; c6 < gw; c6++) {
      if (!onCols[c6]) continue;
      var r6 = Math.round(bv[c6] * (gh - 1));
      if (r6 >= 0 && r6 < gh) { peakSum += As[r6 * gw + c6]; peakN++; }
    }
    var peak = peakN ? peakSum / peakN : 0;
    for (var i = 0; i < count; i++) {
      var bestE = -1e9;
      var bo = 0;
      for (var o = -0.03; o <= 0.0301; o += 0.005) {
        var e = planePolyDrop(store, i, bv, o);
        if (e > bestE) { bestE = e; bo = o; }
      }
      rawOff[i] = bo;
      if (bestE >= AUTO_PLANE_MIN_CONTRAST) supported++;
    }
    var win = Math.max(3, Math.round(WATER_MEDIAN_WIN * (res.fps || 30)));
    var offs = medianFilterArr(rawOff, win);
    var jitter = iqrOf(offs);
    var support = count ? supported / count : 0;

    // 区域内外亮度差（边界上下各 2–5 格）
    var upSum = 0, upN2 = 0, dnSum = 0, dnN2 = 0;
    for (var i2 = 0; i2 < count; i2 += Math.max(1, Math.round(count / 60))) {
      for (var c7 = 0; c7 < gw; c7 += 2) {
        var u2 = (c7 + 0.5) / gw;
        var bvv = planeBoundaryAt({ polyline: bv }, u2) + offs[i2];
        for (var k2 = 2; k2 <= 5; k2++) {
          var va = bvv - k2 / (gh - 1);
          var vb = bvv + k2 / (gh - 1);
          if (va > 0) { var la = planeLumAt(store, i2, u2, va); if (isFinite(la)) { upSum += la; upN2++; } }
          if (vb < 1) { var lb = planeLumAt(store, i2, u2, vb); if (isFinite(lb)) { dnSum += lb; dnN2++; } }
        }
      }
    }
    var contrast = (upN2 && dnN2) ? Math.abs(upSum / upN2 - dnSum / dnN2) : 0;

    // 语义统计：头部落在水面区域内的帧占比（只展示，不作为成败条件）
    var above = 0;
    var visN = 0;
    for (var i3 = 0; i3 < count; i3++) {
      var est = subjectPoint(res, i3);
      if (!est) continue;
      visN++;
      if (est.y <= planeBoundaryAt({ polyline: bv }, est.x) + offs[i3]) above++;
    }

    // 供展示的二次近似（实际判定用折线）
    var fit = robustQuadFit(Array.prototype.map.call(bv, function (v, k) {
      return { x: (k + 0.5) / gw, v: v, w: 1 };
    }), 0.05);

    var confSupport = Math.min(1, support / 0.9);
    var confContrast = Math.min(1, contrast / 10);
    var confStab = Math.max(0, 1 - jitter / (AUTO_PLANE_MAX_JITTER * 1.5));
    var confSector = sectors / 8;
    var confidence = Math.round(100 * (0.4 * confSupport + 0.25 * confContrast + 0.2 * confStab + 0.15 * confSector));

    var metrics = {
      geometry: 'open',
      support: support,
      peak: peak,
      contrast: contrast,
      jitter: jitter,
      sectors: sectors,
      headP50: hs.p50,
      inside: visN ? above / visN : 0,
      curve: fit ? fit.coef : { a: 0, b: 0, c: 0.5 },
      polyline: Array.prototype.slice.call(bv),
      columns: onN / gw,
      offsetRange: [Math.min.apply(null, offs), Math.max.apply(null, offs)],
      confidence: Math.max(0, Math.min(99, confidence))
    };

    var ok = posOk && support >= AUTO_PLANE_MIN_SUPPORT && peak >= AUTO_PLANE_MIN_PEAK &&
      contrast >= AUTO_PLANE_MIN_CONTRAST && jitter <= AUTO_PLANE_MAX_JITTER &&
      sectors >= AUTO_PLANE_MIN_SECTORS;
    if (!ok) {
      metrics.reason = !posOk ? 'position'
        : (support < AUTO_PLANE_MIN_SUPPORT ? 'support'
          : (peak < AUTO_PLANE_MIN_PEAK ? 'peak'
            : (contrast < AUTO_PLANE_MIN_CONTRAST ? 'contrast'
              : (jitter > AUTO_PLANE_MAX_JITTER ? 'jitter' : 'sector'))));
      metrics.confidence = Math.min(metrics.confidence, 60);
      return { ok: false, metrics: metrics };
    }
    return {
      ok: true,
      profile: { kind: 'open', polyline: bv, curve: metrics.curve, dy: offs },
      metrics: metrics
    };
  }

  /** 椭圆候选得分：沿轮廓的平均边缘强度 + 角向覆盖 */
  function planeEllipseScore(A, gw, gh, cx, cy, rx, ry, N) {
    var sum = 0;
    var vals = [];
    for (var k = 0; k < N; k++) {
      var th = Math.PI * 2 * k / N;
      var u = cx + rx * Math.cos(th);
      var v = cy + ry * Math.sin(th);
      if (u <= 0.01 || u >= 0.99 || v <= 0.01 || v >= 0.99) return null;
      var val = planeSample(A, gw, gh, u, v);
      vals.push(val);
      sum += val;
    }
    var mean = sum / N;
    if (mean <= 0) return null;
    var cov = 0;
    for (var i = 0; i < vals.length; i++) if (vals[i] >= mean * 0.5) cov++;
    return { mean: mean, cov: cov / N };
  }

  /** 闭合轮廓候选：水面窗口完整落在画幅内（近似椭圆） */
  function detectClosedWindow(res, hs) {
    var store = res.plane;
    var gw = store.gw;
    var gh = store.gh;
    var count = store.count;
    var Ax = planeAccum(store, 0);
    var Ay = planeAccum(store, 1);
    var A = new Float32Array(Ax.length);
    for (var i = 0; i < A.length; i++) A[i] = (Ax[i] + Ay[i]) / 2;

    // 先用亮度分割出「水面窗口」这个亮区，再由它的矩估计中心/半轴。
    // 原先直接在 (cx,cy,rx,ry) 四维上搜「平均边缘最强」，会偏向又小又密的高边缘区，
    // 窗口下沿与亮池底对比弱时会把椭圆缩到上半弧上。
    var L = planeAccum(store, 2);
    var Ls = new Float32Array(L.length);
    for (var r2 = 0; r2 < gh; r2++) {
      for (var c2 = 0; c2 < gw; c2++) {
        var s3 = 0;
        var n3 = 0;
        for (var dr = -1; dr <= 1; dr++) {
          var rr = r2 + dr;
          if (rr < 0 || rr >= gh) continue;
          for (var dc = -1; dc <= 1; dc++) {
            var cc = c2 + dc;
            if (cc < 0 || cc >= gw) continue;
            s3 += L[rr * gw + cc];
            n3++;
          }
        }
        Ls[r2 * gw + c2] = s3 / n3;
      }
    }
    var sortedL = Array.prototype.slice.call(Ls).sort(function (a, b) { return a - b; });
    var bgL = sortedL[Math.floor(sortedL.length * 0.25)];
    var pkL = sortedL[Math.floor(sortedL.length * 0.97)];
    if (pkL - bgL < 8) {
      return { ok: false, metrics: { geometry: 'closed', reason: 'contrast', headP50: hs.p50, support: 0, peak: 0, contrast: pkL - bgL, jitter: 1, sectors: 0, confidence: 0 } };
    }

    /** 沿轮廓在“内侧 0.82r、外侧 1.18r”各采一圈，看窗口内是否确实更亮 */
    function planeEllipseContrast(Lg, cx4, cy4, rx4, ry4, N4) {
      var sum4 = 0;
      var n4 = 0;
      for (var k5 = 0; k5 < N4; k5++) {
        var th5 = Math.PI * 2 * k5 / N4;
        var ui = cx4 + 0.82 * rx4 * Math.cos(th5);
        var vi = cy4 + 0.82 * ry4 * Math.sin(th5);
        var uo = cx4 + 1.18 * rx4 * Math.cos(th5);
        var vo = cy4 + 1.18 * ry4 * Math.sin(th5);
        if (ui <= 0.005 || ui >= 0.995 || vi <= 0.005 || vi >= 0.995) continue;
        if (uo <= 0.005 || uo >= 0.995 || vo <= 0.005 || vo >= 0.995) continue;
        sum4 += planeSample(Lg, gw, gh, ui, vi) - planeSample(Lg, gw, gh, uo, vo);
        n4++;
      }
      return n4 >= N4 * 0.5 ? sum4 / n4 : -1e9;
    }

    // 粗搜：以「圈内明显比圈外亮」为目标，而不是边缘最强——池底和窗口内部都很亮，
    // 纯边缘目标会把边界拉到池底细节上去。
    var best = null;
    var bestC = -1e9;
    for (var cy6 = 0.12; cy6 <= 0.62 + 1e-9; cy6 += 0.06) {
      for (var cx6 = 0.14; cx6 <= 0.86 + 1e-9; cx6 += 0.06) {
        for (var rx6 = 0.08; rx6 <= 0.46 + 1e-9; rx6 += 0.05) {
          for (var ry6 = 0.06; ry6 <= 0.42 + 1e-9; ry6 += 0.05) {
            var c6 = planeEllipseContrast(Ls, cx6, cy6, rx6, ry6, 32);
            if (c6 > bestC) {
              bestC = c6;
              best = { cx: cx6, cy: cy6, rx: rx6, ry: ry6, sc: 0, mean: 0, cov: 0 };
            }
          }
        }
      }
    }
    if (!best || bestC < AUTO_PLANE_MIN_CONTRAST) {
      return { ok: false, metrics: { geometry: 'closed', reason: 'contrast', headP50: hs.p50, support: 0, peak: 0, contrast: Math.max(0, bestC), jitter: 1, sectors: 0, confidence: 0 } };
    }
    for (var pass = 0; pass < 3; pass++) {
      var step2 = pass === 0 ? 0.02 : 0.01;
      var b3 = best;
      for (var dcy = -1; dcy <= 1; dcy++) {
        for (var dcx = -1; dcx <= 1; dcx++) {
          for (var drx = -1; drx <= 1; drx++) {
            for (var dry = -1; dry <= 1; dry++) {
              var cx5 = b3.cx + dcx * step2;
              var cy5 = b3.cy + dcy * step2;
              var rx5 = Math.max(0.05, b3.rx + drx * step2);
              var ry5 = Math.max(0.04, b3.ry + dry * step2);
              var c5 = planeEllipseContrast(Ls, cx5, cy5, rx5, ry5, 48);
              if (c5 > bestC) {
                bestC = c5;
                best = { cx: cx5, cy: cy5, rx: rx5, ry: ry5, sc: 0, mean: 0, cov: 0 };
              }
            }
          }
        }
      }
    }
    var best2 = best;
    var sFit = planeEllipseScore(A, gw, gh, best2.cx, best2.cy, best2.rx, best2.ry, 48);
    if (sFit) { best.mean = sFit.mean; best.cov = sFit.cov; best.sc = sFit.mean * (0.4 + 0.6 * sFit.cov); }
    var area = Math.PI * best.rx * best.ry;
    if (best.cx - best.rx < AUTO_PLANE_MARGIN || best.cx + best.rx > 1 - AUTO_PLANE_MARGIN ||
      best.cy - best.ry < AUTO_PLANE_MARGIN || best.cy + best.ry > 1 - AUTO_PLANE_MARGIN ||
      area < PLANE_CLOSED_MIN_AREA || area > PLANE_CLOSED_MAX_AREA) {
      return { ok: false, metrics: { geometry: 'closed', reason: 'position', headP50: hs.p50, support: 0, peak: best.mean, contrast: 0, jitter: 1, sectors: 0, confidence: 0 } };
    }

    // 逐帧微调：中心偏移 ±0.03、整体缩放 0.94–1.06
    var dxs = new Float32Array(count);
    var dys = new Float32Array(count);
    var scs = new Float32Array(count);
    var supported = 0;
    for (var fi = 0; fi < count; fi++) {
      var bestS = -1;
      var bdx = 0, bdy = 0, bsc = 1;
      var base = fi * gw * gh * 3;
      for (var sci = 0.94; sci <= 1.061; sci += 0.02) {
        for (var ddx = -0.03; ddx <= 0.0301; ddx += 0.015) {
          for (var ddy2 = -0.03; ddy2 <= 0.0301; ddy2 += 0.015) {
            var sum = 0;
            var okN = 0;
            for (var ak = 0; ak < 24; ak++) {
              var th2 = Math.PI * 2 * ak / 24;
              var u3 = best.cx + ddx + best.rx * sci * Math.cos(th2);
              var v3 = best.cy + ddy2 + best.ry * sci * Math.sin(th2);
              if (u3 <= 0.01 || u3 >= 0.99 || v3 <= 0.01 || v3 >= 0.99) continue;
              var x3 = u3 * gw - 0.5;
              var y3 = v3 * gh - 0.5;
              var x0 = Math.floor(x3), y0 = Math.floor(y3);
              var x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
              var fx = x3 - x0, fy = y3 - y0;
              var g00 = store.data[base + (y0 * gw + x0) * 3] + store.data[base + (y0 * gw + x0) * 3 + 1];
              var g10 = store.data[base + (y0 * gw + x1) * 3] + store.data[base + (y0 * gw + x1) * 3 + 1];
              var g01 = store.data[base + (y1 * gw + x0) * 3] + store.data[base + (y1 * gw + x0) * 3 + 1];
              var g11 = store.data[base + (y1 * gw + x1) * 3] + store.data[base + (y1 * gw + x1) * 3 + 1];
              sum += (g00 * (1 - fx) * (1 - fy) + g10 * fx * (1 - fy) + g01 * (1 - fx) * fy + g11 * fx * fy) / 2;
              okN++;
            }
            var meanS = okN ? sum / okN : 0;
            if (meanS > bestS) { bestS = meanS; bdx = ddx; bdy = ddy2; bsc = sci; }
          }
        }
      }
      dxs[fi] = bdx;
      dys[fi] = bdy;
      scs[fi] = bsc;
      if (bestS >= 3) supported++;
    }
    var win2 = Math.max(3, Math.round(WATER_MEDIAN_WIN * (res.fps || 30)));
    var sdx = medianFilterArr(dxs, win2);
    var sdy = medianFilterArr(dys, win2);
    var ssc = medianFilterArr(scs, win2);
    var dev = new Float32Array(count);
    for (var d2 = 0; d2 < count; d2++) {
      dev[d2] = Math.sqrt(sdx[d2] * sdx[d2] + sdy[d2] * sdy[d2]) + Math.abs(ssc[d2] - 1) * 0.5;
    }
    var jitter2 = iqrOf(dev);
    var support2 = count ? supported / count : 0;

    // 内外亮度差
    var inSum = 0, inN = 0, outSum = 0, outN = 0;
    for (var f2 = 0; f2 < count; f2 += Math.max(1, Math.round(count / 60))) {
      var cxr = best.cx + sdx[f2];
      var cyr = best.cy + sdy[f2];
      var rxr = best.rx * ssc[f2];
      var ryr = best.ry * ssc[f2];
      for (var ak2 = 0; ak2 < 16; ak2++) {
        var th3 = Math.PI * 2 * ak2 / 16;
        var li = planeLumAt(store, f2, cxr + rxr * 0.6 * Math.cos(th3), cyr + ryr * 0.6 * Math.sin(th3));
        var lo2 = planeLumAt(store, f2, cxr + rxr * 1.25 * Math.cos(th3), cyr + ryr * 1.25 * Math.sin(th3));
        if (isFinite(li)) { inSum += li; inN++; }
        if (isFinite(lo2)) { outSum += lo2; outN++; }
      }
    }
    var contrast2 = (inN && outN) ? Math.abs(inSum / inN - outSum / outN) : 0;

    // 角向覆盖：8 个角度扇区
    var sectors2 = 0;
    var secMean = [];
    for (var s3 = 0; s3 < 8; s3++) {
      var sm = 0;
      for (var k3 = 0; k3 < 6; k3++) {
        var th4 = Math.PI * 2 * (s3 * 6 + k3) / 48;
        sm += planeSample(A, gw, gh, best.cx + best.rx * Math.cos(th4), best.cy + best.ry * Math.sin(th4));
      }
      secMean.push(sm / 6);
    }
    var maxSec = Math.max.apply(null, secMean);
    for (var s4 = 0; s4 < 8; s4++) if (maxSec > 0 && secMean[s4] >= maxSec * 0.45) sectors2++;

    // 语义统计：头部落在闭合区域内的帧占比
    var insideN = 0;
    var visN2 = 0;
    for (var f3 = 0; f3 < count; f3++) {
      var est2 = subjectPoint(res, f3);
      if (!est2) continue;
      visN2++;
      var qx = (est2.x - (best.cx + sdx[f3])) / (best.rx * ssc[f3]);
      var qy = (est2.y - (best.cy + sdy[f3])) / (best.ry * ssc[f3]);
      if (qx * qx + qy * qy <= 1) insideN++;
    }

    var confS = Math.min(1, support2 / 0.9);
    var confC = Math.min(1, contrast2 / 10);
    var confT = Math.max(0, 1 - jitter2 / (AUTO_PLANE_MAX_JITTER * 1.5));
    var confSec = sectors2 / 8;
    var confidence2 = Math.round(100 * (0.35 * confS + 0.25 * confC + 0.25 * confT + 0.15 * confSec));

    var metrics2 = {
      geometry: 'closed',
      support: support2,
      peak: best.mean,
      contrast: contrast2,
      jitter: jitter2,
      sectors: sectors2,
      headP50: hs.p50,
      inside: visN2 ? insideN / visN2 : 0,
      center: { x: best.cx, y: best.cy },
      radii: { x: best.rx, y: best.ry },
      area: area,
      confidence: Math.max(0, Math.min(99, confidence2))
    };
    var ok2 = support2 >= AUTO_PLANE_MIN_SUPPORT && best.mean >= AUTO_PLANE_MIN_PEAK &&
      contrast2 >= AUTO_PLANE_MIN_CONTRAST && jitter2 <= AUTO_PLANE_MAX_JITTER &&
      sectors2 >= AUTO_PLANE_MIN_SECTORS;
    if (!ok2) {
      metrics2.reason = support2 < AUTO_PLANE_MIN_SUPPORT ? 'support'
        : (best.mean < AUTO_PLANE_MIN_PEAK ? 'peak'
          : (contrast2 < AUTO_PLANE_MIN_CONTRAST ? 'contrast'
            : (jitter2 > AUTO_PLANE_MAX_JITTER ? 'jitter' : 'sector')));
      metrics2.confidence = Math.min(metrics2.confidence, 60);
      return { ok: false, metrics: metrics2 };
    }
    return {
      ok: true,
      profile: { kind: 'closed', cx: best.cx, cy: best.cy, rx: best.rx, ry: best.ry, frames: { dx: sdx, dy: sdy, s: ssc } },
      metrics: metrics2
    };
  }

  /** 池底机位自动识别入口：两种几何都拟合，达标者取置信度高的一条。
   *  都不达标时返回 metrics 供面板展示判据，绝不使用默认区域兜底。 */
  function autoDetectPlane(res) {
    var store = res && res.plane;
    if (!store || !store.data) return { ok: false, reason: 'no-plane-data' };
    if (res.count < 5) return { ok: false, reason: 'no-water', metrics: null };
    var hs = headSpan(res);
    if (!hs) return { ok: false, reason: 'no-head', metrics: null };
    var open = detectOpenSurface(res, hs);
    var closed = detectClosedWindow(res, hs);
    if (DIAG) {
      window.__planeCands = {
        openOk: !!(open && open.ok), open: (open && open.metrics) || null,
        closedOk: !!(closed && closed.ok), closed: (closed && closed.metrics) || null
      };
    }
    var okCands = [open, closed].filter(function (c) { return c && c.ok; });
    if (okCands.length) {
      okCands.sort(function (a, b) { return b.metrics.confidence - a.metrics.confidence; });
      var pick = okCands[0];
      pick.metrics.alt = okCands.length > 1 ? (pick === open ? 'closed' : 'open') : null;
      pick.metrics.altConfidence = okCands.length > 1 ? okCands[1].metrics.confidence : null;
      return pick;
    }
    var failOpen = open.metrics || { confidence: 0 };
    var failClosed = closed.metrics || { confidence: 0 };
    var fail = (failOpen.confidence >= failClosed.confidence) ? failOpen : failClosed;
    fail.altGeometry = fail === failOpen ? 'closed' : 'open';
    fail.altReason = (fail === failOpen ? failClosed : failOpen).reason || null;
    return { ok: false, reason: 'no-water', metrics: fail };
  }

  /** 把 profile 展开成逐帧区域参数：开放边界只有垂直偏移；闭合轮廓有中心/尺度偏移 */
  function computePlaneFrames(res, profile) {
    var count = res.count;
    var out = { dy: new Float32Array(count) };
    if (profile.kind === 'closed' || profile.kind === 'poly') {
      out.cx = new Float32Array(count);
      out.cy = new Float32Array(count);
      out.rx = new Float32Array(count);
      out.ry = new Float32Array(count);
      for (var i = 0; i < count; i++) {
        if (profile.kind === 'closed') {
          var fr = profile.frames;
          out.cx[i] = profile.cx + (fr ? fr.dx[i] : 0);
          out.cy[i] = profile.cy + (fr ? fr.dy[i] : 0);
          var s = fr ? fr.s[i] : 1;
          out.rx[i] = profile.rx * s;
          out.ry[i] = profile.ry * s;
        }
      }
    } else if (profile.dy) {
      out.dy.set(profile.dy);
    }
    return out;
  }

  function polySignedGap(pts, x, y) {
    var inside = false;
    var minD = Infinity;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y;
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-9) + xi)) inside = !inside;
      var dx = xj - xi, dy = yj - yi;
      var len2 = dx * dx + dy * dy;
      var t = len2 ? Math.max(0, Math.min(1, ((x - xi) * dx + (y - yi) * dy) / len2)) : 0;
      var px = xi + t * dx, py = yi + t * dy;
      var d = Math.sqrt((x - px) * (x - px) + (y - py) * (y - py));
      if (d < minD) minD = d;
    }
    return inside ? -minD : minD;
  }

  /** 池底机位逐帧三态：同样以「整框」为对象。
   *  沿框上沿取 5 个采样点，取与水面区域边界的最小带符号距离：
   *  正值且超过边界带 = 整框都在水面区域之外（水下），负值 = 框有部分在水面之上。 */
  function judgeFramesPlane(res, plane, profile) {
    var count = res.count;
    var headY = new Float32Array(count);
    var headX = new Float32Array(count);
    var vis = new Uint8Array(count);
    var lineY = new Float32Array(count);
    var gapY = new Float32Array(count);

    for (var i = 0; i < count; i++) {
      var list = frameBoxes(res, i);
      if (!list.length) { gapY[i] = NaN; continue; }
      vis[i] = 1;
      var best = null;
      for (var bi = 0; bi < list.length; bi++) {
        var b = list[bi];
        var g = Infinity;
        var ly = 0;
        for (var k = 0; k <= 4; k++) {
          var u = b.x + (b.w * k) / 4;
          var d;
          if (profile.kind === 'open') {
            var bv = planeBoundaryAt(profile, u) + plane.dy[i];
            d = b.y - bv;           // 边界下方 = 水中（正）
            ly = bv;
          } else if (profile.kind === 'closed') {
            var cx = plane.cx[i], cy = plane.cy[i], rx = plane.rx[i], ry = plane.ry[i];
            var qx = (u - cx) / rx;
            var qy = (b.y - cy) / ry;
            var q = Math.sqrt(qx * qx + qy * qy);
            d = (q - 1) * (rx + ry) / 2;   // 区域内 = 水面之上（负），区域外 = 水中（正）
            ly = Math.abs(u - cx) < rx ? cy + ry * Math.sqrt(Math.max(0, 1 - (u - cx) * (u - cx) / (rx * rx))) : cy;
          } else {
            d = polySignedGap(profile.poly, u, b.y);
            ly = planeCurveY(profile.curve, u);
          }
          if (d < g) g = d;
        }
        // 多人时取「最靠水下」的那一个：任一方框整框入水即计为水下
        if (!best || g > best.g) best = { g: g, x: b.x + b.w / 2, y: b.y, ly: ly };
      }
      gapY[i] = best.g;
      headX[i] = best.x;
      headY[i] = best.y;
      lineY[i] = best.ly;
    }

    return judgeFromGap(res, gapY, vis, {
      headY: headY, headX: headX, lineY: lineY, band: PLANE_BAND, plane: plane, mode: 'bottom'
    });
  }

  /* V0.404：手动标定按点数硬分档，不再用「跨度/单调」去猜几何——
   *   2 点 → 直线（由 calibOk 的 p1/p2 分支处理，不经过本函数）
   *   3 点 → 开放曲线（三点定一条二次曲线，水面在曲线一侧）
   *   4 点 → 闭合四边形（四点直接围成水面区域，走 poly）
   * 四点如果按点击顺序自交，按极角重排成凸四边形；重排后仍自交或面积不足
   * 画面 QUAD_MIN_AREA，返回 kind:'invalid'，由调用方提示并拒绝确认。 */
  var QUAD_MIN_AREA = 0.02;      // 四边形最小面积（归一化画面占比）

  function polyArea(pts) {
    var a = 0;
    for (var i = 0; i < pts.length; i++) {
      var j = (i + 1) % pts.length;
      a += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
    }
    return Math.abs(a) / 2;
  }

  function segCross(a, b, c, d) {
    function orient(p, q, r) { return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x); }
    var o1 = orient(a, b, c), o2 = orient(a, b, d);
    var o3 = orient(c, d, a), o4 = orient(c, d, b);
    return (o1 * o2 < 0) && (o3 * o4 < 0);
  }

  function polySelfCross(pts) {
    var n = pts.length;
    for (var i = 0; i < n; i++) {
      for (var j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;   // 相邻边
        if (segCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
      }
    }
    return false;
  }

  function sortByAngle(pts) {
    var cx = 0, cy = 0;
    pts.forEach(function (p) { cx += p.x; cy += p.y; });
    cx /= pts.length;
    cy /= pts.length;
    return pts.slice().sort(function (a, b) {
      return Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx);
    });
  }

  /** 三点定二次曲线（精确解，不用加权拟合：3 点解 3 元范德蒙德） */
  function quadThrough3(pts) {
    var s = pts.slice().sort(function (a, b) { return a.x - b.x; });
    var x0 = s[0].x, x1 = s[1].x, x2 = s[2].x;
    var y0 = s[0].y, y1 = s[1].y, y2 = s[2].y;
    var d0 = x1 - x0, d1 = x2 - x0, d2 = x2 - x1;
    var det = d0 * d1 * d2;
    if (!isFinite(det) || Math.abs(det) < 1e-9) return null;   // 三点过于集中
    var a = ((y2 - y0) * d0 - (y1 - y0) * d1) / det;
    var b = ((y1 - y0) - a * (x1 * x1 - x0 * x0)) / d0;
    var c = y0 - a * x0 * x0 - b * x0;
    if (!isFinite(a) || !isFinite(b) || !isFinite(c)) return null;
    return { a: a, b: b, c: c };
  }

  function quadProfileFromPoints(pts) {
    var poly = pts.slice(0, 4);
    var reordered = false;
    if (polySelfCross(poly)) { poly = sortByAngle(poly); reordered = true; }
    if (polySelfCross(poly)) {
      return { kind: 'invalid', reason: '四点自交，围不成四边形，请按顺时针或逆时针重新点选' };
    }
    var area = polyArea(poly);
    if (area < QUAD_MIN_AREA) {
      return { kind: 'invalid', reason: '四边形面积不足画面 2%（当前 ' + (area * 100).toFixed(1) +
        '%），请沿水面区域边界重新点选' };
    }
    return { kind: 'poly', poly: poly, curve: { a: 0, b: 0, c: poly[0].y }, area: area, reordered: reordered };
  }

  function planeProfileFromPoints(pts) {
    if (pts && pts.length >= 4) return quadProfileFromPoints(pts);
    if (pts && pts.length === 3) {
      var fit = quadThrough3(pts);
      if (!fit) return { kind: 'invalid', reason: '三点过于集中，无法拟合水面曲线，请拉开横向间距重新点选' };
      return { kind: 'open', curve: fit };
    }
    return { kind: 'invalid', reason: '至少需要 3 个点' };
  }

  function fmtSec(sec) {
    return '约 ' + Math.max(0, sec).toFixed(1) + ' 秒';
  }

  /** 逐帧累计「当前水下段内已持续的水下时长」：只累计 tri===2 的帧，
   *  口径与 judgeFrames 里 seg.duration 完全一致（不确定帧不计时、不打断）。
   *  段外为 0，因此阈值判定天然按段独立、段一结束就归零。 */
  function buildAlertCum(judge, count) {
    var cum = new Float32Array(count);
    var dt = judge.dt;
    for (var s = 0; s < judge.segs.length; s++) {
      var seg = judge.segs[s];
      var run = 0;
      for (var f = seg.start; f <= seg.end && f < count; f++) {
        if (judge.tri[f] === 2) run += dt;
        cum[f] = run;
      }
    }
    return cum;
  }

  /** 自动识别为默认路径；只有这条视频自己做过手动标定时才改用手动结果。
   *  不使用“上次标定/默认位置”兜底：自动识别不达标就直接判“识别不出水面”。
   *  侧视（水线）与池底（水平面）各自独立：标定、判据、口径互不覆盖。 */
  function openWater(item) {
    // V0.401：泳姿页面（培训 / 裁判辅助）不挂水下时长模块，直接不计算、不显示
    if (!waterModuleOn(item)) {
      endCalib(false);
      waterPanel.hidden = true;
      waterMsg.innerHTML = '';
      waterNote.textContent = '';
      activeWater = null;
      alertBadge.on = false;
      alertBadge.segIdx = -1;
      return;
    }
    endCalib(false);
    waterPanel.hidden = false;
    renderViewMode(item);
    if (item.result && !item.result.boxes) {
      // 旧版记录只有骨骼点、没有方框：方框层面的水下判定不可用，水线面板按“旧记录”说明处理
      activeWater = { ok: false, reason: 'legacy', mode: currentViewMode(item) };
      renderWaterPanel(item);
      return;
    }
    if (currentViewMode(item) === 'bottom') {
      openWaterBottom(item);
      return;
    }
    var res = item.result;
    if (!res) {
      activeWater = { ok: false, reason: 'no-edge' };
      renderWaterPanel(item);
      return;
    }
    var w = res.srcW || videoEl.videoWidth;
    var h = res.srcH || videoEl.videoHeight;
    if ((!w || !h) && videoEl.readyState < 1) {
      // 旧记录没有存尺寸时，等元数据到位再判
      videoEl.addEventListener('loadedmetadata', function once() {
        videoEl.removeEventListener('loadedmetadata', once);
        openWater(item);
      });
      return;
    }
    // 手动标定优先：手动结果落在这条视频上，刷新后仍以手动为准。
    // V0.404：3 点以上按开放曲线 / 闭合区域解释；闭合区域不需要 edge 剖面。
    if (item.calib && item.calib.pts && item.calib.pts.length >= 3) {
      var mp = planeProfileFromPoints(item.calib.pts.map(function (p) { return { x: p.x, y: p.y }; }));
      if (mp.kind === 'invalid') {
        activeWater = { ok: false, reason: 'bad-calib', detail: mp.reason };
        renderWaterPanel(item);
        return;
      }
      if (!(mp.kind === 'poly') && !res.edge) {
        activeWater = { ok: false, reason: 'no-edge' };
        renderWaterPanel(item);
        return;
      }
      applyProfile(item, {
        id: 'manual-' + item.id,
        name: item.calib.name || '手动标定',
        source: 'manual',
        kind: mp.kind,
        curve: mp.curve,
        poly: mp.poly,
        w: w, h: h, ar: w / h
      }, 'manual');
      return;
    }
    if (!res.edge) {
      activeWater = { ok: false, reason: 'no-edge' };
      renderWaterPanel(item);
      return;
    }
    if (item.calib && item.calib.p1 && item.calib.p2) {
      applyProfile(item, {
        id: 'manual-' + item.id,
        name: item.calib.name || '手动标定',
        source: 'manual',
        kind: 'line',
        w: w, h: h, ar: w / h,
        p1: { x: item.calib.p1.x, y: item.calib.p1.y },
        p2: { x: item.calib.p2.x, y: item.calib.p2.y }
      }, 'manual');
      return;
    }
    // 默认：全自动识别（不依赖任何已存标定）
    var auto = autoDetectWater(res);
    item.auto = auto;
    if (auto.ok) {
      applyProfile(item, {
        id: 'auto-' + item.id,
        name: '自动识别',
        source: 'auto',
        kind: 'line',
        w: w, h: h, ar: w / h,
        p1: auto.line.p1,
        p2: auto.line.p2,
        metrics: auto.metrics
      }, 'auto');
      return;
    }
    activeWater = { ok: false, reason: 'no-water', auto: auto };
    renderWaterPanel(item);
  }

  function currentViewMode(item) {
    return item && item.viewMode === 'bottom' ? 'bottom' : 'side';
  }

  /** 界面同步：按钮态、口径说明、标定按钮文案 */
  function renderViewMode(item) {
    var mode = currentViewMode(item);
    var btns = viewModeEl ? viewModeEl.querySelectorAll('.vm-btn') : [];
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('is-on', btns[i].getAttribute('data-mode') === mode);
    }
    if (calibBtn) calibBtn.textContent = mode === 'bottom' ? '标定水面区域' : '标定水面线';
    if (!viewNote) return;
    viewNote.innerHTML = mode === 'bottom'
      ? '当前：<b>池底机位（水平面）</b>。池底摄像头斜向上拍摄，水面在画面里成像为一个区域' +
        '（开放边界或闭合轮廓，见下方说明）。判定口径：<b>人体框整框落在水面区域之外（下方）= 水中</b>，' +
        '框与区域相交或在上方 = 水面之上；边界在画面里的形态决定与侧视是否同向——闭合轮廓时反向，' +
        '开放边界（水面延伸到画幅外）时与侧视同向。'
      : '当前：<b>侧视机位（水面）</b>。判定口径：<b>人体框整框低于水面 = 水中</b>，框有任何部分高于水面 = 水面之上。' +
        '水面可用两点标成直线，也可点 3–4 个点标成<b>开放曲线</b>或<b>闭合区域</b>（斜机位、广角畸变时更贴合实际水面）。';
  }

  /** 池底机位入口：手动区域优先，其次自动识别；不达标不输出任何时长 */
  function openWaterBottom(item) {
    var res = item.result;
    if (!res) {
      activeWater = { ok: false, reason: 'no-edge', mode: 'bottom' };
      renderWaterPanel(item);
      return;
    }
    if (!res.plane) {
      activeWater = { ok: false, reason: 'no-plane-data', mode: 'bottom' };
      renderWaterPanel(item);
      return;
    }
    var w = res.srcW || videoEl.videoWidth;
    var h = res.srcH || videoEl.videoHeight;
    if ((!w || !h) && videoEl.readyState < 1) {
      videoEl.addEventListener('loadedmetadata', function once() {
        videoEl.removeEventListener('loadedmetadata', once);
        openWaterBottom(item);
      });
      return;
    }
    if (item.calibPlane && item.calibPlane.pts && item.calibPlane.pts.length >= 3) {
      var mp = planeProfileFromPoints(item.calibPlane.pts);
      if (mp.kind === 'invalid') {
        activeWater = { ok: false, reason: 'bad-calib', mode: 'bottom', detail: mp.reason };
        renderWaterPanel(item);
        return;
      }
      applyPlaneProfile(item, {
        id: 'manual-' + item.id,
        name: item.calibPlane.name || '手动标定',
        source: 'manual',
        kind: mp.kind,
        curve: mp.curve,
        poly: mp.poly,
        w: w, h: h, ar: w / h
      }, 'manual');
      return;
    }
    var auto = autoDetectPlane(res);
    item.autoPlane = auto;
    if (auto.ok) {
      var ap = auto.profile;
      applyPlaneProfile(item, {
        id: 'auto-' + item.id,
        name: '自动识别',
        source: 'auto',
        kind: ap.kind,
        curve: ap.curve,
        polyline: ap.polyline,
        dy: ap.dy,
        cx: ap.cx,
        cy: ap.cy,
        rx: ap.rx,
        ry: ap.ry,
        frames: ap.frames,
        w: w, h: h, ar: w / h,
        metrics: auto.metrics
      }, 'auto');
      return;
    }
    activeWater = { ok: false, reason: 'no-water', mode: 'bottom', autoPlane: auto };
    renderWaterPanel(item);
  }

  function applyPlaneProfile(item, profile, level) {
    var res = item.result;
    var plane = computePlaneFrames(res, profile);
    var judge = judgeFramesPlane(res, plane, profile);
    activeWater = {
      ok: true,
      mode: 'bottom',
      profile: profile,
      level: level,
      source: profile.source || level,
      auto: profile.metrics ? { ok: true, metrics: profile.metrics } : null,
      plane: plane,
      judge: judge,
      alertCum: buildAlertCum(judge, res.count),
      srcW: res.srcW || videoEl.videoWidth,
      srcH: res.srcH || videoEl.videoHeight
    };
    alertBadge.on = false;
    alertBadge.segIdx = -1;
    renderWaterPanel(item);
    lastTime = -1;
  }

  function applyProfile(item, profile, level) {
    var res = item.result;
    // V0.404：闭合区域本身就是几何，不需要沿高度搜索水位，dy 恒为 0；
    // 直线与开放曲线仍走 computeWaterLine 做逐帧 ±3% 自校正。
    var water;
    if (profileIsRegion(profile)) {
      var dyz = new Float32Array(res.count);
      water = {
        ok: true, dy: dyz, dyRaw: dyz, conf: null,
        stats: { p50: 0, p90: 0, max: 0, weakRatio: 0, window: 0 }
      };
    } else {
      water = computeWaterLine(res, profile);
    }
    var judge = water.ok ? judgeFrames(res, water, profile) : null;
    activeWater = {
      ok: !!(water.ok && judge),
      profile: profile,
      level: level,
      source: profile.source || level,
      auto: profile.metrics ? { ok: true, metrics: profile.metrics } : null,
      water: water,
      judge: judge,
      alertCum: judge ? buildAlertCum(judge, res.count) : null,
      srcW: res.srcW || videoEl.videoWidth,
      srcH: res.srcH || videoEl.videoHeight
    };
    alertBadge.on = false;   // 水线口径变了，段结构随之变化，重新触发出现动画
    alertBadge.segIdx = -1;
    renderWaterPanel(item);
    lastTime = -1;   // 让 loop 立即重绘（叠加水面线）
  }

  function renderWaterPanel(item) {
    // V0.401：非防溺水记录不渲染该面板（培训 / 裁判辅助页面不出现）
    if (!item || item.sport || !waterModuleOn(item)) { waterPanel.hidden = true; return; }
    renderWaterPanelBody(item);
    // 水面标定/机位切换后，已生成的溺水结论同步刷新
    refreshDrownJudge(item);
  }

  function renderWaterPanelBody(item) {
    var res = item.result;
    var wm = activeWater;
    waterTimeline.hidden = true;
    waterReadings.hidden = true;
    waterMsg.innerHTML = '';
    waterNote.textContent = '';

    if (!wm || !wm.ok) {
      var fmode = (wm && wm.mode) || (item.viewMode === 'bottom' ? 'bottom' : 'side');
      // 失败/未标定：不显示时长读数，避免出现 0 秒这种误导性数字
      if (wm && wm.reason === 'bad-calib') {
        waterMsg.innerHTML = '<div><b>手动标定的水面几何不合法</b></div>' +
          '<div>' + escapeHtml(wm.detail || '四点自交或面积过小') + '</div>' +
          '<div>重新点「' + (fmode === 'bottom' ? '标定水面区域' : '标定水面线') + '」并沿水面边界重新点选。</div>';
      } else if (wm && wm.reason === 'legacy') {
        waterMsg.textContent = '该视频是上一版记录（只存了骨骼点，没有人体框），没有可用的方框判定数据；' +
          '重新上传该视频即可生成方框、骨骼点与水下时长。';
      } else if (wm && wm.reason === 'no-edge') {
        waterMsg.textContent = '该视频是上一版记录，当时没有采集水面校正数据，暂不能统计水下时长；重新上传该视频即可统计（播放与方框显示不受影响）。';
      } else if (fmode === 'bottom') {
        if (wm && wm.reason === 'no-plane-data') {
          waterMsg.textContent = '该视频是上一版记录，当时没有采集水面区域数据，暂不能统计水下时长；重新上传该视频即可统计（播放与方框显示不受影响）。';
          waterNote.textContent = '池底机位需要逐帧的平面边缘数据才能判断人体框在区域内外；上一版记录只存了水线剖面。';
        } else {
          // 自动识别不达标：明确告知“识别不出水面”，不输出任何数字，也不用默认区域兜底
          waterMsg.innerHTML = '<div><b>识别不出水面</b></div>' +
            '<div>画面中没有检测到可用的水面区域边界（可能是纯水下、水面区域不完整或边界过弱/被遮挡）。' +
            '为避免给出错误读数，本视频不输出水下时长。</div>';
          var pm = wm && wm.autoPlane && wm.autoPlane.metrics;
          var geoName = function (g) { return g === 'open' ? '开放边界' : '闭合轮廓'; };
          var why2 = (wm && wm.autoPlane && wm.autoPlane.reason === 'no-head')
            ? '没有检出足够的人体框，无法确定水面区域相对位置。'
            : (pm && pm.reason === 'position'
              ? '水面区域没有落在人体最高点上方，或贴住画幅边缘，不能作为判定基准。'
              : '');
          waterNote.textContent = '可点击右上角「标定水面区域」沿水面边界点选 3–4 个点后再统计。' + why2 +
            (pm ? '自动检测判据（' + geoName(pm.geometry) + '）：支持帧 ' +
              Math.round((pm.support || 0) * 100) + '%、轮廓覆盖 ' + (pm.sectors || 0) +
              '/8、边缘强度 ' + (pm.peak || 0).toFixed(1) + '、区域内外对比 ' +
              (pm.contrast || 0).toFixed(1) + '、抖动 ' + ((pm.jitter || 0) * 100).toFixed(1) +
              '% 画面高，未达到可用阈值。' : '');
        }
      } else {
        // 自动识别不达标：明确告知“识别不出水面”，不输出任何数字，也不用默认位置兜底
        waterMsg.innerHTML = '<div><b>识别不出水面</b></div>' +
          '<div>画面中没有检测到可用的水面边界（可能是俯拍、纯水下或水线过弱/被遮挡）。' +
          '为避免给出错误读数，本视频不输出水下时长。</div>';
        var am = wm && wm.auto && wm.auto.metrics;
        var why = am && am.reason === 'position'
          ? '画面里人体最高点以上不足 5% 画面高，无法判断水线位置。'
          : (wm && wm.reason === 'no-head'
            ? '没有检出足够的人体框，无法确定水线相对位置。'
            : '');
        waterNote.textContent = '可点击右上角「标定水面线」手动指定水面位置后再统计。' +
          (why ? why : '') +
          (am && am.reason !== 'position' ? '自动检测判据：支持帧 ' + Math.round(am.support * 100) +
            '%、横向带 ' + (am.bands || 0) + '/8、边缘对比 ' + (am.contrast || 0).toFixed(1) +
            '、水线抖动 ' + ((am.jitter || 0) * 100).toFixed(1) + '% 画面高，未达到可用阈值。' : '');
      }
      syncAlertControl(false);
      return;
    }

    var judge = wm.judge;
    var isBottom = wm.mode === 'bottom';
    var stats = wm.water ? wm.water.stats : null;

    // 人体框长期缺失：不显示时长（否则 0 秒会误导）
    if (judge.visRatio < 0.25) {
      waterMsg.textContent = '无法判定水下时长：本段视频绝大多数帧没有检出人体框（遮挡/出画/目标过小）。';
      waterNote.textContent = isBottom
        ? '判定依据：人体检测框是否整框落在水面区域之外（下方）。没有检出框的帧不判为进水或出水，也不显示时长。'
        : '判定依据：人体检测框与水面线的相对位置（整框在水线以下 = 水下）。没有检出框的帧不判为入水，也不显示时长。';
      syncAlertControl(false);
      return;
    }

    syncAlertControl(true);
    waterReadings.hidden = false;
    waterTotal.textContent = fmtSec(judge.total);
    waterLongest.textContent = fmtSec(judge.longest);

    var multi = res.stats && res.stats.anchors
      ? (res.stats.multiFrames || 0) / res.stats.anchors : 0;
    $('waterSolo').textContent = multi > 0.1 ? '整框判定 · 多人时任一框整框入水即计时' : '整框判定';

    // 时间轴：标出每一段水下区间
    var dur = res.duration || (res.count / (res.fps || 30));
    if (dur > 0.1) {
      waterTimeline.hidden = false;
      var html = '';
      for (var i = 0; i < judge.segs.length; i++) {
        var s = judge.segs[i];
        var left = Math.max(0, Math.min(100, (s.startT / dur) * 100));
        var width = Math.max(0.35, Math.min(100 - left, ((s.endT - s.startT) / dur) * 100));
        var long = s.duration >= WATER_LONG_SEG_SEC;
        html += '<i class="wt-seg' + (long ? ' long' : '') + '" data-t="' + s.startT.toFixed(3) + '"' +
          ' style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%"' +
          ' title="第 ' + (i + 1) + ' 段 · ' + fmtSec(s.duration) + ' · ' +
          s.startT.toFixed(1) + 's–' + s.endT.toFixed(1) + 's' + (s.unreliable ? ' · 判定不可靠' : '') + '"></i>';
      }
      wtTrack.innerHTML = html;
      wtMid.textContent = (dur / 2).toFixed(1) + 's';
      wtEnd.textContent = dur.toFixed(1) + 's';
    }

    var warns = [];
    if (!judge.segs.length) {
      warns.push(isBottom
        ? '本段视频未检出水下区间（人体框始终未整框进入水面区域下方）。'
        : '本段视频未检出水下区间（人体框始终未整框低于水面线）。');
    }
    if (!isBottom) {
      if (stats.weakRatio > 0.9) {
        warns.push('画面上未检测到稳定的水平水面边缘：俯拍/斜拍机位没有水平水面线，本功能仅支持接近水平的侧视机位。');
      } else if (stats.weakRatio > 0.75 || stats.p50 > 2.5) {
        warns.push('水面边缘较弱或与标定位置偏差较大，读数可能不稳，建议靠近水线重新标定。');
      }
    }
    var longN = 0;
    for (var q = 0; q < judge.segs.length; q++) if (judge.segs[q].duration >= WATER_LONG_SEG_SEC) longN++;
    if (longN) warns.push('有 ' + longN + ' 段单次水下超过 ' + WATER_LONG_SEG_SEC + ' 秒，已在时间轴标记（仅测量，不作判断）。');
    var unreliableN = 0;
    for (var u = 0; u < judge.segs.length; u++) if (judge.segs[u].unreliable) unreliableN++;
    if (unreliableN) warns.push('有 ' + unreliableN + ' 段因连续不确定超过 1 秒被中断，该段判定不可靠。');
    waterMsg.innerHTML = warns.length
      ? warns.map(function (t) { return '<div>· ' + escapeHtml(t) + '</div>'; }).join('')
      : '';

    if (isBottom) {
      var pmn = wm.auto && wm.auto.metrics;
      var kindLabel = wm.profile.kind === 'open' ? '开放边界（水面区域延伸到画幅外）'
        : (wm.profile.kind === 'closed' ? '闭合轮廓（水面窗口完整落在画幅内）' : '手动闭合多边形');
      var srcB;
      if (wm.source === 'manual') {
        srcB = '手动标定（当前以此为准）';
      } else {
        srcB = '自动识别';
        if (pmn) {
          srcB += '（置信度 ' + pmn.confidence + '% · 几何 ' +
            (pmn.geometry === 'open' ? '开放边界' : '闭合轮廓') +
            ' · 支持帧 ' + Math.round(pmn.support * 100) + '% · 轮廓覆盖 ' + (pmn.sectors || 0) +
            '/8 · 对比 ' + pmn.contrast.toFixed(1) + ' · 抖动 ' + (pmn.jitter * 100).toFixed(1) + '% 画面高）';
        }
      }
      var semText = wm.profile.kind === 'open'
        ? '边界上方为水面区域、边界下方为水体；人体框整框落在边界下方 = 水下（框上沿也在水面以下），框有任何部分在边界上方 = 水面之上'
        : '人体框整框落在水面轮廓之外、且位于轮廓下方 = 水下；框与轮廓相交或落在轮廓上方 = 水面之上（与侧视相反）';
      var fitText = wm.profile.kind === 'open'
        ? '边界按图像亮度结构逐列拟合（半高跨越）并做时间中值滤波。'
        : (wm.profile.kind === 'closed'
          ? '轮廓按「窗口内比窗口外亮」的亮度对比拟合为椭圆，中心与半径逐帧估计后做时间中值滤波。'
          : '轮廓按手动点选的闭合多边形围成区域。');
      waterNote.textContent = '判定依据：人体检测框相对水面区域的位置——' + semText +
        '。' + fitText +
        '框上沿距边界不足约 2% 画面高（与边界抖动同量级）或泳者自身遮挡水面时判为不确定，不计入时长。' +
        ' 水面区域：' + kindLabel + ' · ' + srcB +
        (pmn ? ' · 人体最高点在区域内占比 ' + Math.round(pmn.inside * 100) + '%' : '') + '。';
      return;
    }

    var srcLabel;
    if (wm.source === 'manual') {
      srcLabel = '手动标定（当前以此为准）';
    } else {
      srcLabel = '自动识别';
      var mm = wm.auto && wm.auto.metrics;
      if (mm) {
        srcLabel += '（置信度 ' + mm.confidence + '% · 倾角 ' + mm.angle.toFixed(1) +
          '° · 支持帧 ' + Math.round(mm.support * 100) + '% · 横向带 ' + (mm.bands || 0) +
          '/8 · 抖动 ' + (mm.jitter * 100).toFixed(1) + '% 画面高）';
      }
    }
    var sideRegion = profileIsRegion(wm.profile);
    var sideCurve = !sideRegion && wm.profile && wm.profile.kind === 'open';
    waterNote.textContent = sideRegion
      ? '判定依据：人体检测框与水面区域的相对位置——沿框上沿取 5 点，整框落在区域外（下方）判为水下，' +
        '框与区域相交或落在区域内判为水面之上；区域由 3–4 个手动点围成，不做逐帧自校正。' +
        '不确定帧不计入时长。 水面区域：' + srcLabel + '。'
      : (sideCurve
        ? '判定依据：人体检测框与水面曲线的相对位置——整框在曲线下方（框上沿也在曲线以下）判为水下，' +
          '框有任何部分在曲线上方判为水面之上；曲线按 3–4 个手动点拟合，并按图像边缘逐帧 ±3% 自校正 + 时间中值滤波。' +
          '不确定帧不计入时长。 水面：' + srcLabel + ' · 开放曲线 · 中位偏移 ' + stats.p50.toFixed(1) +
          '% 画面高（P90 ' + stats.p90.toFixed(1) + '%）· 弱边缘帧 ' + Math.round(stats.weakRatio * 100) + '%。'
        : '判定依据：人体检测框与水面线的相对位置——整框低于水线（框上沿也在水面以下）判为水下，' +
          '框有任何部分在水面以上判为水面之上；水面线按图像边缘逐帧自校正并做时间中值滤波。' +
          '不确定帧不计入时长。误差约 ±0.3–0.5 秒。' +
          ' 水面线：' + srcLabel + ' · 中位偏移 ' + stats.p50.toFixed(1) +
          '% 画面高（P90 ' + stats.p90.toFixed(1) + '%）· 弱边缘帧 ' + Math.round(stats.weakRatio * 100) + '%。');
  }

  // ---- 超时提醒：输入框状态与生效
  function setAlertHint(text, kind) {
    alertHint.textContent = text || '';
    alertHint.className = 'alert-hint' + (kind ? ' ' + kind : '');
  }

  function alertOffReason() {
    var wm = activeWater;
    var item = findJudgeItem(activeId);
    var isBottom = (wm && wm.mode === 'bottom') || (item && item.viewMode === 'bottom');
    if (wm && wm.reason === 'no-edge') {
      return '该视频没有水面校正数据，无法统计水下时长，超时提醒不可用；重新上传该视频即可。';
    }
    if (wm && wm.reason === 'no-plane-data') {
      return '该视频没有水面区域数据（上一版记录），无法统计水下时长，超时提醒不可用；重新上传该视频即可。';
    }
    if (wm && wm.ok) return '';
    return isBottom
      ? '识别不出水面（水面区域），没有可用的水下时长数据，超时提醒不可用；可先点右上角「标定水面区域」。'
      : '识别不出水面，没有可用的水下时长数据，超时提醒不可用；可先点右上角「标定水面线」。';
  }

  /** 输入框可用性：无水面/无法判定时置灰，并写明原因 */
  function syncAlertControl(enabled) {
    alertInput.disabled = !enabled;
    alertOkBtn.disabled = !enabled;
    waterAlert.classList.toggle('is-off', !enabled);
    if (!enabled) {
      setAlertHint(alertOffReason(), 'warn');
      return;
    }
    if (alertXSec != null) {
      setAlertHint('已生效：连续水下达到 ' + alertXSec.toFixed(1) +
        ' 秒时，画面左上角显示提醒标识；修改数值后需再点一次「确认」。', 'ok');
    } else {
      setAlertHint('输入秒数后点「确认」生效；未确认前不会显示任何提醒。');
    }
  }

  /** 只在用户点「确认」时调用：空值/非法值不改动当前设置，仅给出提示 */
  function applyAlertThreshold() {
    var item = findJudgeItem(activeId);
    if (!item || !activeWater || !activeWater.ok || !activeWater.alertCum) {
      syncAlertControl(false);
      return;
    }
    var raw = (alertInput.value || '').trim();
    if (!raw) {
      setAlertHint('请先输入秒数再点「确认」；当前设置未改变。', 'warn');
      return;
    }
    var v = Number(raw);
    if (!isFinite(v) || v <= 0 || v > 600) {
      setAlertHint('请输入 0–600 之间的秒数（可带小数）；当前设置未改变。', 'warn');
      return;
    }
    v = Math.round(v * 10) / 10;
    alertInput.value = String(v);
    alertXSec = v;
    item.alertX = v;     // 按视频保存，刷新后恢复
    persist(item);
    alertBadge.on = false;
    alertBadge.segIdx = -1;
    setAlertHint('已生效：连续水下达到 ' + v.toFixed(1) + ' 秒时，画面左上角显示提醒标识。', 'ok');
    lastTime = -1;       // 暂停状态也立即按新阈值重算并重绘
  }

  // ---- 标定交互
  function stagePoint(e) {
    var r = overlay.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    var x = (e.clientX - r.left) / r.width;
    var y = (e.clientY - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x: x, y: y };
  }

  function startCalib() {
    var item = findJudgeItem(activeId);
    if (!item || !item.result) return;
    // V0.401：水面标定只对防溺水记录开放，泳姿页面不进入标定态
    if (!waterModuleOn(item)) return;
    var mode = currentViewMode(item);
    if (mode === 'bottom') {
      if (!item.result.plane) {
        showBanner('该视频为上一版记录，没有水面区域数据，需重新上传后才能统计水下时长');
        return;
      }
    } else if (!item.result.edge) {
      showBanner('该视频为上一版记录，需重新上传后才能统计水下时长');
      return;
    }
    videoEl.pause();
    calib = { item: item, mode: mode, p1: null, p2: null, hover: null, pts: [] };
    stage.classList.add('is-calibrating');
    overlay.style.pointerEvents = 'auto';
    calibHint.hidden = false;
    var nameInput = $('calibName');
    if (nameInput) {
      var w = item.result.srcW || videoEl.videoWidth;
      var h = item.result.srcH || videoEl.videoHeight;
      nameInput.value = '机位 ' + w + '×' + h;
    }
    if (calibText) {
      calibText.textContent = mode === 'bottom'
        ? '水面区域标定：点 3 点 = 三点曲线（区域在曲线上方）；点 4 点 = 四点直接围成的四边形区域。' +
          '请按顺时针或逆时针依次点选，确认前画面会显示围出的区域与面积；自交或面积不足画面 2% 时不能确认。'
        : '水面标定：点 2 点 = 水面直线（支持斜置）；点第 3 点 = 开放曲线（水面在曲线下侧）；' +
          '点第 4 点 = 闭合四边形（四点直接围成一块水面区域，框落在区域内 = 水面之上）。' +
          '确认后本视频以手动结果为准。';
    }
    if (calibOk) calibOk.textContent = mode === 'bottom' ? '确认水面区域' : '确认水面线（2 点）';
    if (calibDots) calibDots.textContent = mode === 'bottom' ? '已选 0/4 点（至少 3 点）' : '已选 0 点（2 点成线，3–4 点成曲线/区域）';
    calibOk.disabled = true;
    layoutOverlay();
    drawCalibration();
  }

  function endCalib(showPanel) {
    calib = null;
    stage.classList.remove('is-calibrating');
    overlay.style.pointerEvents = 'none';
    calibHint.hidden = true;
    if (showPanel) lastTime = -1;
  }

  function drawCalibration() {
    if (!calib) return;
    layoutOverlay();
    if (!overlayBox.w) return;
    var w = overlayBox.w;
    var h = overlayBox.h;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(8,16,32,.28)';
    ctx.fillRect(0, 0, w, h);
    if (calib.mode === 'bottom') {
      drawPlaneCalib(w, h);
      return;
    }
    // V0.404：3 点以上切到曲线/区域预览
    if (calib.pts && calib.pts.length >= 3) {
      drawSideMultiPreview(w, h, planeProfileFromPoints(calib.pts));
      return;
    }
    var p1 = calib.p1;
    var p2 = calib.p2 || calib.hover;
    if (p1 && p2 && Math.abs(p2.x - p1.x) > 1e-4) {
      var k = (p2.y - p1.y) / (p2.x - p1.x);
      var yA = (p1.y - k * p1.x) * h;
      var yB = (p1.y + k * (1 - p1.x)) * h;
      var band = WATER_TRI_BAND * h;
      ctx.fillStyle = 'rgba(120,225,255,.16)';
      ctx.beginPath();
      ctx.moveTo(0, yA - band);
      ctx.lineTo(w, yB - band);
      ctx.lineTo(w, yB + band);
      ctx.lineTo(0, yA + band);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0, yA);
      ctx.lineTo(w, yB);
      ctx.strokeStyle = 'rgba(150,235,255,.98)';
      ctx.lineWidth = 2;
      ctx.setLineDash([12, 7]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (p1) {
      ctx.beginPath();
      ctx.arc(p1.x * w, p1.y * h, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#8fe8ff';
      ctx.fill();
    }
    ctx.font = '600 ' + Math.max(12, Math.round(h * 0.035)) + 'px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.textBaseline = 'bottom';
    ctx.fillText(calib.p2 ? '确认水面线（2 点），或继续点第 3 点改用曲线 / 区域'
      : (calib.p1 ? '再点第二点成线，或连续点 3–4 点成曲线 / 区域' : '点击第一点：水面左侧'),
      Math.max(8, w * 0.02), h - Math.max(8, h * 0.03));
  }

  /** V0.404 侧视多点标定预览：开放曲线时水面在曲线下方填色；
   *  闭合区域直接围成多边形（框落在区域内 = 水面之上）。 */
  function drawSideMultiPreview(w, h, mp) {
    var pts = calib.pts || [];
    if (mp && mp.kind === 'open' && mp.curve) {
      ctx.beginPath();
      for (var c = 0; c <= 64; c++) {
        var u = c / 64;
        var v = planeCurveY(mp.curve, u);
        if (c === 0) ctx.moveTo(u * w, v * h);
        else ctx.lineTo(u * w, v * h);
      }
      ctx.strokeStyle = 'rgba(150,235,255,.98)';
      ctx.lineWidth = 2;
      ctx.setLineDash([12, 7]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fillStyle = 'rgba(120,225,255,.14)';
      ctx.fill();
    } else if (mp && mp.poly) {
      ctx.beginPath();
      for (var i = 0; i < mp.poly.length; i++) {
        if (i === 0) ctx.moveTo(mp.poly[i].x * w, mp.poly[i].y * h);
        else ctx.lineTo(mp.poly[i].x * w, mp.poly[i].y * h);
      }
      ctx.closePath();
      ctx.strokeStyle = 'rgba(150,235,255,.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = 'rgba(120,225,255,.14)';
      ctx.fill();
    }
    for (var k = 0; k < pts.length; k++) {
      ctx.beginPath();
      ctx.arc(pts[k].x * w, pts[k].y * h, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#8fe8ff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(8,16,32,.7)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = 'rgba(8,16,32,.85)';
      ctx.font = '600 11px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(k + 1), pts[k].x * w, pts[k].y * h + 0.5);
      ctx.textAlign = 'left';
    }
    var tip;
    if (mp && mp.kind === 'invalid') {
      // 不合法几何：用告警色把已点的边连出来，并给出拒绝原因
      ctx.beginPath();
      for (var i2 = 0; i2 < pts.length; i2++) {
        if (i2 === 0) ctx.moveTo(pts[i2].x * w, pts[i2].y * h);
        else ctx.lineTo(pts[i2].x * w, pts[i2].y * h);
      }
      if (pts.length >= 4) ctx.closePath();
      ctx.strokeStyle = 'rgba(255,120,120,.95)';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      tip = '无法确认：' + mp.reason;
    } else if (mp && mp.kind === 'open') {
      tip = '将按开放曲线判定（水面在曲线下方）';
    } else if (mp && mp.kind === 'poly') {
      tip = '将按四边形区域判定（框在区域内 = 水面之上）· 面积 ' +
        Math.round((mp.area || 0) * 100) + '% 画面';
      if (mp.reordered) tip += ' · 已按极角重排边序';
    } else {
      tip = '将按水面线判定（2 点直线）';
    }
    if (pts.length < 4 && !(mp && mp.kind === 'invalid')) tip += '，可继续点第 ' + (pts.length + 1) + ' 点';
    ctx.font = '600 ' + Math.max(12, Math.round(h * 0.035)) + 'px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = (mp && mp.kind === 'invalid') ? 'rgba(255,170,170,.98)' : 'rgba(255,255,255,.92)';
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'left';
    ctx.fillText(tip, Math.max(8, w * 0.02), h - Math.max(8, h * 0.03));
  }

  /** 池底机位标定预览：已点过的点 + 连线 + 推断形态说明 */
  function drawPlaneCalib(w, h) {
    var pts = calib.pts || [];
    var hover = calib.hover;
    var span = 0;
    if (pts.length) {
      var xs = pts.map(function (p) { return p.x; });
      span = Math.max.apply(null, xs) - Math.min.apply(null, xs);
    }
    if (pts.length >= 2) {
      var preview;
      if (pts.length >= 3) {
        preview = planeProfileFromPoints(pts);
      }
      if (preview && preview.kind === 'open') {
        ctx.beginPath();
        var started = false;
        for (var c = 0; c <= 64; c++) {
          var u = c / 64;
          var v = planeCurveY(preview.curve, u);
          if (v < 0 || v > 1) continue;
          if (!started) { ctx.moveTo(u * w, v * h); started = true; }
          else ctx.lineTo(u * w, v * h);
        }
        ctx.strokeStyle = 'rgba(150,235,255,.98)';
        ctx.lineWidth = 2;
        ctx.setLineDash([12, 7]);
        ctx.stroke();
        ctx.setLineDash([]);
        // 水面区域（边界上方）
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(w, 0);
        for (var c2 = 64; c2 >= 0; c2--) {
          var u2 = c2 / 64;
          ctx.lineTo(u2 * w, planeCurveY(preview.curve, u2) * h);
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(120,225,255,.14)';
        ctx.fill();
      } else {
        ctx.beginPath();
        for (var i = 0; i < pts.length; i++) {
          if (i === 0) ctx.moveTo(pts[i].x * w, pts[i].y * h);
          else ctx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        if (hover && pts.length < 4) ctx.lineTo(hover.x * w, hover.y * h);
        ctx.strokeStyle = 'rgba(150,235,255,.9)';
        ctx.lineWidth = 2;
        ctx.stroke();
        if (pts.length >= 3) {
          ctx.closePath();
          ctx.fillStyle = 'rgba(120,225,255,.14)';
          ctx.fill();
        }
      }
    }
    for (var k = 0; k < pts.length; k++) {
      ctx.beginPath();
      ctx.arc(pts[k].x * w, pts[k].y * h, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#8fe8ff';
      ctx.fill();
      ctx.strokeStyle = 'rgba(8,16,32,.7)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = 'rgba(8,16,32,.85)';
      ctx.font = '600 11px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(k + 1), pts[k].x * w, pts[k].y * h + 0.5);
      ctx.textAlign = 'left';
    }
    var tip;
    if (pts.length === 0) tip = '点击第 1 点：沿水面区域边界开始';
    else if (pts.length < 3) tip = '继续点边界（至少 3 点，最多 4 点）';
    else {
      var pv = planeProfileFromPoints(pts);
      if (pv.kind === 'invalid') tip = '无法确认：' + pv.reason;
      else if (pv.kind === 'poly') tip = '将按四边形区域判定 · 面积 ' + Math.round((pv.area || 0) * 100) + '% 画面';
      else tip = '将按三点曲线判定（区域在曲线上方）';
    }
    ctx.font = '600 ' + Math.max(12, Math.round(h * 0.035)) + 'px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = (pts.length >= 3 && planeProfileFromPoints(pts).kind === 'invalid')
      ? 'rgba(255,170,170,.98)' : 'rgba(255,255,255,.92)';
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'left';
    ctx.fillText(tip, Math.max(8, w * 0.02), h - Math.max(8, h * 0.03));
  }

  /** 标定面板文案与可用性随点数变化：
   *  2 点 = 直线，3 点 = 开放曲线，4 点 = 闭合四边形；3/4 点几何不合法时直接禁用确认并说明原因。 */
  function updateCalibUi() {
    if (!calib) return;
    var n = (calib.pts && calib.pts.length) || 0;
    var minN = calib.mode === 'bottom' ? 3 : 2;
    var mp = n >= 3 ? planeProfileFromPoints(calib.pts) : null;
    var bad = !!(mp && mp.kind === 'invalid');
    var label = calib.mode === 'bottom'
      ? (n >= 4 ? '确认水面四边形' : '确认水面区域')
      : (n >= 4 ? '确认水面四边形' : (n === 3 ? '确认水面曲线' : '确认水面线（2 点）'));
    if (calibDots) {
      if (bad) calibDots.textContent = '已选 ' + n + ' 点 · ' + mp.reason;
      else if (calib.mode === 'bottom') calibDots.textContent = '已选 ' + n + '/4 点（至少 3 点）';
      else calibDots.textContent = '已选 ' + n + ' 点：2 点成线 / 3 点成曲线 / 4 点成四边形';
    }
    if (calibOk) { calibOk.textContent = label; calibOk.disabled = (n < minN) || bad; }
  }

  overlay.addEventListener('click', function (e) {
    if (!calib) return;
    var p = stagePoint(e);
    if (!p) return;
    if (!calib.pts) calib.pts = [];
    if (calib.pts.length >= 4) return;
    if (calib.mode === 'bottom') {
      calib.pts.push(p);
      calibOk.disabled = calib.pts.length < 3;
      updateCalibUi();
      drawCalibration();
      return;
    }
    if (calib.pts.length === 0) {
      calib.p1 = p;
      calib.p2 = null;
      calib.pts = [p];
      calibOk.disabled = true;
    } else if (calib.pts.length === 1) {
      if (Math.abs(p.x - calib.pts[0].x) < CALIB_MIN_SPAN) {
        calib.p1 = p;          // 两点太近，重设起点
        calib.p2 = null;
        calib.pts = [p];
        calibOk.disabled = true;
      } else {
        calib.pts.push(p);
        calib.p1 = calib.pts[0];
        calib.p2 = p;
        calibOk.disabled = false;
      }
    } else {
      calib.pts.push(p);       // 第 3、4 点：改按曲线 / 区域解释
      calibOk.disabled = false;
    }
    updateCalibUi();
    drawCalibration();
  });

  overlay.addEventListener('mousemove', function (e) {
    if (!calib) return;
    if (calib.mode === 'bottom') {
      calib.hover = stagePoint(e);
      drawCalibration();
      return;
    }
    if (!calib.p1 || calib.p2) return;
    calib.hover = stagePoint(e);
    drawCalibration();
  });

  calibBtn.addEventListener('click', startCalib);

  // 机位模式：按视频保存，两种模式各自保留自己的标定与判定口径
  if (viewModeEl) {
    viewModeEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.vm-btn') : null;
      if (!btn) return;
      var item = findJudgeItem(activeId);
      if (!item || item.status !== 'ready') return;
      var mode = btn.getAttribute('data-mode') === 'bottom' ? 'bottom' : 'side';
      if (currentViewMode(item) === mode) return;
      item.viewMode = mode;
      persist(item);
      endCalib(false);
      renderViewMode(item);
      openWater(item);
      showBanner(mode === 'bottom'
        ? '已切换为池底机位（水平面）：人体框整框在区域下方 = 水中'
        : '已切换为侧视机位（水线）：人体框整框低于水线 = 水中');
    });
  }
  alertOkBtn.addEventListener('click', applyAlertThreshold);
  alertInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyAlertThreshold();
    }
  });
  // 显示开关：各自独立，按视频记住；两者都关时只剩原视频
  function onSwitchChange() {
    var item = activeItem();
    if (!item) return;
    item.showBoxes = !!swBoxes.checked;
    item.showBones = !!swBones.checked;
    persist(item);
    drawOverlay();
  }
  swBoxes.addEventListener('change', onSwitchChange);
  swBones.addEventListener('change', onSwitchChange);

  // V0.355 口部提示开关：默认关闭，打开后才显示嘴部标记与时间轴区间
  if (swMouth) {
    swMouth.addEventListener('change', function () {
      var item = activeItem();
      if (!item || item.sport) return;
      item.mouthOn = !!swMouth.checked;
      renderMouthPanel(item);
      drawOverlay();
    });
  }
  if (mouthTrack) {
    mouthTrack.addEventListener('click', function (e) {
      var seg = e.target.closest('[data-mt]');
      if (!seg) return;
      var t = Number(seg.getAttribute('data-mt'));
      if (!isFinite(t)) return;
      videoEl.currentTime = t;
      videoEl.play().catch(function () { /* noop */ });
    });
  }

  // 分段色条/清单：单击跳转到该段起点
  function phaseSeekClick(e) {
    var el = e.target;
    while (el && el !== phaseBar && el !== phaseList && !el.getAttribute('data-start')) el = el.parentNode;
    if (!el || !el.getAttribute) return;
    var t = Number(el.getAttribute('data-start'));
    if (!isFinite(t)) return;
    videoEl.currentTime = t;
    videoEl.play().catch(function () { /* noop */ });
  }
  phaseBar.addEventListener('click', phaseSeekClick);
  phaseList.addEventListener('click', phaseSeekClick);
  calibCancel.addEventListener('click', function () {
    endCalib(true);
    var item = findJudgeItem(activeId);
    if (item) renderWaterPanel(item);
  });
  calibRedo.addEventListener('click', function () {
    if (!calib) return;
    calib.p1 = null;
    calib.p2 = null;
    calib.hover = null;
    calib.pts = [];
    updateCalibUi();
    calibOk.disabled = true;
    drawCalibration();
  });
  calibOk.addEventListener('click', function () {
    if (!calib) return;
    var item = calib.item;
    var res = item.result;
    var w = res.srcW || videoEl.videoWidth;
    var h = res.srcH || videoEl.videoHeight;
    var nameInput = $('calibName');
    var name = (nameInput && nameInput.value ? nameInput.value : '').trim() || ('机位 ' + w + '×' + h);

    if (calib.mode === 'bottom') {
      if (!calib.pts || calib.pts.length < 3) return;
      var pts = calib.pts.slice();
      var mp = planeProfileFromPoints(pts);
      if (mp.kind === 'invalid') { showBanner(mp.reason); return; }
      item.calibPlane = { name: name, pts: pts, kind: mp.kind, createdAt: Date.now() };
      persist(item);
      endCalib(true);
      applyPlaneProfile(item, {
        id: 'manual-' + item.id,
        name: name,
        source: 'manual',
        kind: mp.kind,
        curve: mp.curve,
        poly: mp.poly,
        w: w, h: h, ar: w / h
      }, 'manual');
      showBanner('水面区域已保存（手动标定）：' + name + ' · 按' +
        (mp.kind === 'open' ? '开放边界（区域在边界上方）' : '闭合区域（四点围成的四边形）') +
        '判定（本视频以手动结果为准）');
      return;
    }

    // V0.404：3 点 → 开放曲线，4 点 → 闭合四边形；2 点仍走下面的直线分支
    if (calib.pts && calib.pts.length >= 3) {
      var spts = calib.pts.slice();
      var smp = planeProfileFromPoints(spts);
      if (smp.kind === 'invalid') { showBanner(smp.reason); return; }
      item.calib = { name: name, pts: spts, kind: smp.kind, createdAt: Date.now() };
      persist(item);
      endCalib(true);
      applyProfile(item, {
        id: 'manual-' + item.id,
        name: name,
        source: 'manual',
        kind: smp.kind,
        curve: smp.curve,
        poly: smp.poly,
        w: w, h: h, ar: w / h
      }, 'manual');
      showBanner('水面已保存（手动标定）：' + name + ' · 按' +
        (smp.kind === 'open' ? '开放曲线（水面在曲线下方）' : '闭合区域（框在区域内 = 水面之上）') +
        '判定（本视频以手动结果为准）');
      return;
    }

    if (!calib.p1 || !calib.p2) return;
    var a = { x: calib.p1.x, y: calib.p1.y };
    var b = { x: calib.p2.x, y: calib.p2.y };
    if (a.x > b.x) { var tmp = a; a = b; b = tmp; }
    var store = loadCalib();
    // 同一机位同名标定直接覆盖，避免越存越多
    store.profiles = store.profiles.filter(function (p) { return !(p.w === w && p.h === h && p.name === name); });
    var profile = {
      id: uid(),
      name: name,
      source: 'manual',
      w: w,
      h: h,
      ar: w / h,
      p1: a,
      p2: b,
      createdAt: Date.now()
    };
    store.profiles.push(profile);
    if (store.profiles.length > 20) store.profiles = store.profiles.slice(store.profiles.length - 20);
    saveCalib(store);
    // 手动结果落在这条视频上，并持久化：刷新或下次打开仍以手动为准
    item.calib = { name: name, p1: a, p2: b, createdAt: profile.createdAt };
    persist(item);
    endCalib(true);
    applyProfile(item, profile, 'manual');
    showBanner('水面线已保存（手动标定）：' + name + '（本视频以手动结果为准）');
  });

  if (DIAG) {
    window.__waterDump = function () {
      if (!activeWater) return null;
      var out = {
        ok: activeWater.ok,
        level: activeWater.level || null,
        needCalib: !!activeWater.needCalib,
        reason: activeWater.reason || null,
        mode: activeWater.mode || null,
        profile: activeWater.profile || null,
        srcW: activeWater.srcW || activeWater.w || null,
        srcH: activeWater.srcH || activeWater.h || null,
        profiles: loadCalib().profiles.length,
        source: activeWater.source || null,
        auto: activeWater.auto || null,
        autoPlane: activeWater.autoPlane || null,
        foundLevel: activeWater.found ? activeWater.found.level : null
      };
      out.alert = {
        x: alertXSec,
        on: alertBadge.on,
        segIdx: alertBadge.segIdx,
        elapsed: alertBadge.elapsed,
        disabled: !!(alertInput && alertInput.disabled),
        hint: alertHint ? alertHint.textContent : ''
      };
      var item = findJudgeItem(activeId);
      if (item && item.result && item.result.stats) {
        out.det = {
          anchors: item.result.stats.anchors || item.result.count || 0,
          multiAnchors: item.result.stats.multiFrames || 0,
          maxPersons: item.result.stats.maxPersons || 0
        };
      }
      if (activeWater.water && activeWater.water.ok) {
        out.water = {
          stats: activeWater.water.stats,
          dy: Array.prototype.slice.call(activeWater.water.dy),
          conf: Array.prototype.slice.call(activeWater.water.conf)
        };
      }
      if (activeWater.judge) {
        var j = activeWater.judge;
        out.judge = {
          mode: j.mode || 'side',
          counts: j.counts,
          segs: j.segs,
          total: j.total,
          longest: j.longest,
          dt: j.dt,
          band: j.band,
          visRatio: j.visRatio,
          tri: Array.prototype.slice.call(j.tri),
          headY: Array.prototype.slice.call(j.headY),
          headX: Array.prototype.slice.call(j.headX),
          lineY: Array.prototype.slice.call(j.lineY),
          gapY: Array.prototype.slice.call(j.gapY)
        };
      }
      if (activeWater.plane) {
        out.plane = {
          dy: Array.prototype.slice.call(activeWater.plane.dy),
          cx: activeWater.plane.cx ? Array.prototype.slice.call(activeWater.plane.cx) : null,
          cy: activeWater.plane.cy ? Array.prototype.slice.call(activeWater.plane.cy) : null,
          rx: activeWater.plane.rx ? Array.prototype.slice.call(activeWater.plane.rx) : null,
          ry: activeWater.plane.ry ? Array.prototype.slice.call(activeWater.plane.ry) : null
        };
      }
      return out;
    };

    /** 诊断：给时间点，返回该帧所在段内已累计的水下时长（与告警判定同一数据） */
    window.__alertAt = function (t) {
      var r = activeResult();
      if (!r || !activeWater || !activeWater.alertCum) return null;
      var idx = frameIndexAt(r, t);
      var times = r.times;
      return {
        idx: idx,
        frameT: times && times.length === r.count ? times[idx] : idx * (1 / (r.fps || 30)),
        cum: activeWater.alertCum[idx],
        x: alertXSec
      };
    };

    /** 诊断：逐帧输出分段用到的特征与判定结果，供离线核对阈值是否与画面对应 */
    window.__phaseDump = function () {
      var r = activeResult();
      if (!r || !r.phases) return null;
      var AS = r.phases.AS;
      var frames = [];
      for (var i = 0; i < r.count; i++) {
        var f = frameFeatures(r, i, AS);
        frames.push({
          i: i,
          t: +r.times[i].toFixed(3),
          torsoDeg: f && f.torsoDeg != null ? +f.torsoDeg.toFixed(1) : null,
          eb: f && f.elbowBend != null ? +f.elbowBend.toFixed(1) : null,
          wg: f && f.wristGap != null ? +f.wristGap.toFixed(3) : null,
          kb: f && f.kneeBend != null ? +f.kneeBend.toFixed(1) : null,
          kg: f && f.kneeGap != null ? +f.kneeGap.toFixed(3) : null,
          ph: r.phases.phases[i]
        });
      }
      return { segs: r.phases.segments.length, segments: r.phases.segments, frames: frames };
    };
  }

  var overlayBox = { w: 0, h: 0, dpr: 1, left: 0, top: 0 };

  function layoutOverlay() {
    var vw = videoEl.videoWidth;
    var vh = videoEl.videoHeight;
    var cw = videoEl.clientWidth;
    var ch = videoEl.clientHeight;
    if (!vw || !vh || !cw || !ch) return;
    var scale = Math.min(cw / vw, ch / vh);
    var dw = vw * scale;
    var dh = vh * scale;
    var left = (cw - dw) / 2 + videoEl.offsetLeft;
    var top = (ch - dh) / 2 + videoEl.offsetTop;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);

    overlayBox = { w: dw, h: dh, dpr: dpr, left: left, top: top };
    overlay.style.left = left + 'px';
    overlay.style.top = top + 'px';
    overlay.style.width = dw + 'px';
    overlay.style.height = dh + 'px';
    overlay.width = Math.max(1, Math.round(dw * dpr));
    overlay.height = Math.max(1, Math.round(dh * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** 取时间戳最接近的真实推理帧（不做跨帧插值，避免引入延迟） */
  function frameIndexAt(result, t) {
    var count = result.count;
    if (!count) return 0;
    var times = result.times;
    if (times && times.length === count) {
      var lo = 0;
      var hi = count - 1;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (times[mid] < t) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0 && Math.abs(times[lo - 1] - t) <= Math.abs(times[lo] - t)) lo--;
      return lo;
    }
    return Math.min(count - 1, Math.max(0, Math.round(t * result.fps)));
  }

  /** 叠加标定水面线（含 ±边界带），按当前时间取该帧自校正后的水位 */
  function drawWaterOverlay(w, h, result) {
    if (!activeWater || !activeWater.ok || calib) return;
    if (activeWater.mode === 'bottom') {
      drawPlaneOverlay(w, h, result);
      return;
    }
    var idx = frameIndexAt(result, videoEl.currentTime);
    var d = activeWater.water.dy[idx] || 0;
    var p1 = activeWater.profile.p1;
    var p2 = activeWater.profile.p2;
    var yL = (lineYAt(p1, p2, 0) + d) * h;
    var yR = (lineYAt(p1, p2, 1) + d) * h;
    var band = WATER_TRI_BAND * h;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(0, yL - band);
    ctx.lineTo(w, yR - band);
    ctx.lineTo(w, yR + band);
    ctx.lineTo(0, yL + band);
    ctx.closePath();
    ctx.fillStyle = 'rgba(120,225,255,.12)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(0, yL);
    ctx.lineTo(w, yR);
    ctx.strokeStyle = 'rgba(150,235,255,.92)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([10, 6]);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '600 ' + Math.max(10, Math.round(h * 0.03)) + 'px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = 'rgba(150,235,255,.95)';
    ctx.textBaseline = 'bottom';
    var labelY = Math.max(14, Math.min(yL, yR) - 4);
    ctx.fillText(activeWater.source === 'manual' ? '水面线（手动标定）' : '水面线（自动识别）',
      Math.max(6, w * 0.012), labelY);
    ctx.restore();
  }

  /** 池底机位：把水面区域（边界带 + 区域着色）画在画面上。
   *  区域是“水面之上”，所以着色只做低透明度提示，避免遮挡泳者；标签写明几何形态。 */
  function drawPlaneOverlay(w, h, result) {
    var idx = frameIndexAt(result, videoEl.currentTime);
    var plane = activeWater.plane;
    var prof = activeWater.profile;
    var band = PLANE_BAND * h;

    ctx.save();
    if (prof.kind === 'open') {
      var d = plane.dy[idx] || 0;
      var pts = [];
      for (var c = 0; c <= 64; c++) {
        var u = c / 64;
        pts.push({ x: u * w, y: (planeBoundaryAt(prof, u) + d) * h });
      }
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(w, 0);
      for (var k = pts.length - 1; k >= 0; k--) ctx.lineTo(pts[k].x, pts[k].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(120,225,255,.10)';
      ctx.fill();

      ctx.beginPath();
      for (var i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i].x, pts[i].y);
        else ctx.lineTo(pts[i].x, pts[i].y);
      }
      ctx.strokeStyle = 'rgba(150,235,255,.9)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([10, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      // 边界带沿折线走，不画成直条（水面边界是弯的）
      ctx.beginPath();
      for (var i2 = 0; i2 < pts.length; i2++) {
        if (i2 === 0) ctx.moveTo(pts[i2].x, pts[i2].y - band);
        else ctx.lineTo(pts[i2].x, pts[i2].y - band);
      }
      for (var i3 = pts.length - 1; i3 >= 0; i3--) ctx.lineTo(pts[i3].x, pts[i3].y + band);
      ctx.closePath();
      ctx.fillStyle = 'rgba(150,235,255,.10)';
      ctx.fill();

      ctx.font = '600 ' + Math.max(10, Math.round(h * 0.03)) + 'px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(150,235,255,.95)';
      ctx.textBaseline = 'bottom';
      ctx.fillText('水面区域（' + (activeWater.source === 'manual' ? '手动标定' : '自动识别') + '·开放边界）',
        Math.max(6, w * 0.012), Math.max(14, pts[0].y - 6));
    } else if (prof.kind === 'closed') {
      var cx = plane.cx[idx];
      var cy = plane.cy[idx];
      var rx = plane.rx[idx];
      var ry = plane.ry[idx];
      ctx.beginPath();
      ctx.ellipse(cx * w, cy * h, rx * w, ry * h, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(120,225,255,.10)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,235,255,.92)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([10, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.ellipse(cx * w, cy * h, rx * w + band, ry * h + band, 0, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(150,235,255,.24)';
      ctx.lineWidth = Math.max(2, band);
      ctx.stroke();

      ctx.font = '600 ' + Math.max(10, Math.round(h * 0.03)) + 'px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(150,235,255,.95)';
      ctx.textBaseline = 'bottom';
      ctx.fillText('水面区域（' + (activeWater.source === 'manual' ? '手动标定' : '自动识别') + '·闭合轮廓）',
        Math.max(6, w * 0.012), Math.max(14, (cy - ry) * h - 6));
    } else if (prof.poly && prof.poly.length >= 3) {
      ctx.beginPath();
      for (var p = 0; p < prof.poly.length; p++) {
        var px = prof.poly[p].x * w;
        var py = prof.poly[p].y * h;
        if (p === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(120,225,255,.10)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,235,255,.92)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([10, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = '600 ' + Math.max(10, Math.round(h * 0.03)) + 'px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = 'rgba(150,235,255,.95)';
      ctx.textBaseline = 'bottom';
      var topY = Math.min.apply(null, prof.poly.map(function (q) { return q.y; }));
      ctx.fillText('水面区域（手动标定·闭合轮廓）', Math.max(6, w * 0.012), Math.max(14, topY * h - 6));
    }
    ctx.restore();
  }

  /** 当前帧是否已越过阈值：返回所在水下段与段内已累计水下时长，否则 null。
   *  数据来自 alertCum（与面板读数同一口径），所以暂停、拖动都按当前帧重新判定。 */
  function alertStateAt(result, t) {
    if (alertXSec == null || !activeWater || !activeWater.ok || !activeWater.alertCum) return null;
    if (!result || !result.count) return null;
    var idx = frameIndexAt(result, t);
    var cum = activeWater.alertCum[idx] || 0;
    if (cum < alertXSec) return null;
    var segs = activeWater.judge.segs;
    for (var i = 0; i < segs.length; i++) {
      if (idx >= segs[i].start && idx <= segs[i].end) {
        return { segIdx: i, elapsed: cum, idx: idx };
      }
    }
    return null;
  }

  function roundBar(c, x, y, w2, h2, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.lineTo(x + w2 - r, y);
    c.quadraticCurveTo(x + w2, y, x + w2, y + r);
    c.lineTo(x + w2, y + h2 - r);
    c.quadraticCurveTo(x + w2, y + h2, x + w2 - r, y + h2);
    c.lineTo(x + r, y + h2);
    c.quadraticCurveTo(x, y + h2, x, y + h2 - r);
    c.lineTo(x, y + r);
    c.quadraticCurveTo(x, y, x + r, y);
    c.closePath();
  }

  /** 画面正中的大号感叹号提醒：深色底圈 + 琥珀圆盘 + 白色描边 + 深色「!」，
   *  浅色/深色画面上都能看清；带弹出与呼吸效果。只画符号，文字说明留在面板里。 */
  function drawAlertBadge(w, h) {
    var st = alertStateAt(activeResult(), videoEl.currentTime);
    if (!st) {
      alertBadge.on = false;
      alertBadge.segIdx = -1;
      alertBadge.elapsed = 0;
      return;
    }
    var now = performance.now();
    if (!alertBadge.on || alertBadge.segIdx !== st.segIdx) alertBadge.since = now;
    alertBadge.on = true;
    alertBadge.segIdx = st.segIdx;
    alertBadge.elapsed = st.elapsed;
    alertBadge.x = alertXSec;

    var t = Math.max(0, (now - alertBadge.since) / 1000);
    var p = Math.min(1, t / 0.26);
    var back = 1.70158;
    var pop = 1 + (back + 1) * Math.pow(p - 1, 3) + back * Math.pow(p - 1, 2);  // easeOutBack
    var breathe = 1 + 0.035 * Math.sin((t * Math.PI * 2) / 1.5);
    var baseR = Math.max(24, Math.min(104, Math.min(w, h) * 0.115));
    var R = baseR * Math.max(0.02, pop) * breathe;
    // V0.375：提醒标识固定在视频画面左上角。w/h 就是叠加画布尺寸＝视频实际显示区域
    // （已扣掉 contain 黑边，画布随 DPR 同步），因此用固定 CSS 内边距即可与画面边缘等距，
    // 且始终落在画面内，不会压到顶部工具栏或面包屑。弹出/呼吸只改半径，圆心不动。
    var BADGE_PAD = 16;
    var cx = BADGE_PAD + baseR;
    var cy = BADGE_PAD + baseR;

    ctx.save();
    // 外圈光晕：让标识从画面里“浮”出来
    var halo = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, R * 2.2);
    halo.addColorStop(0, 'rgba(255,176,32,.32)');
    halo.addColorStop(1, 'rgba(255,176,32,0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, R * 2.2, 0, Math.PI * 2);
    ctx.fill();

    // 深色底圈：浅色画面上也有清晰边界
    ctx.fillStyle = 'rgba(10,16,28,.50)';
    ctx.beginPath();
    ctx.arc(cx, cy, R * 1.14, 0, Math.PI * 2);
    ctx.fill();

    // 琥珀圆盘
    var disc = ctx.createLinearGradient(cx, cy - R, cx, cy + R);
    disc.addColorStop(0, '#FFD24A');
    disc.addColorStop(1, '#F59E0B');
    ctx.fillStyle = disc;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();

    // 白色描边（压在深色底圈上，深浅背景都成立）
    ctx.lineWidth = Math.max(2, R * 0.09);
    ctx.strokeStyle = 'rgba(255,255,255,.95)';
    ctx.stroke();

    // 感叹号：粗竖条 + 圆点，几何固定，不依赖字体
    var barW = R * 0.30;
    var barTop = cy - R * 0.60;
    var barH = R * 0.76;
    ctx.fillStyle = '#23180A';
    roundBar(ctx, cx - barW / 2, barTop, barW, barH, barW / 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, barTop + barH + R * 0.20, barW * 0.55, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /** 时间戳夹逼：返回 t 两侧的样本下标与权重；时间戳已按实际呈现帧记录 */
  function timePairAt(times, t) {
    var count = times ? times.length : 0;
    if (!count) return null;
    if (t <= times[0]) return { lo: 0, hi: 0, a: 0 };
    if (t >= times[count - 1]) return { lo: count - 1, hi: count - 1, a: 0 };
    var lo = 0, hi = count - 1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1; else hi = mid;
    }
    var i1 = lo, i0 = Math.max(0, lo - 1);
    var span = times[i1] - times[i0];
    var a = span > 1e-6 ? (t - times[i0]) / span : 0;
    return { lo: i0, hi: i1, a: Math.max(0, Math.min(1, a)) };
  }

  function lerpNum(a, b, k) { return a + (b - a) * k; }

  /** 稀疏段用相邻关键帧插值补：框几何连续插值，骨骼点两侧都可信才插值 */
  function interpBoxList(la, lb, k) {
    if (!la || !lb) return k < 0.5 ? (la || lb) : (lb || la);
    if (!la.length || !lb.length) return k < 0.5 ? (la || lb) : (lb || la);
    if (la.length !== lb.length) return k < 0.5 ? la : lb;
    var out = new Array(la.length);
    for (var i = 0; i < la.length; i++) {
      var a = la[i], b = lb[i];
      var o = {
        x: lerpNum(a.x, b.x, k), y: lerpNum(a.y, b.y, k),
        w: lerpNum(a.w, b.w, k), h: lerpNum(a.h, b.h, k),
        s: lerpNum(a.s || 0, b.s || 0, k)
      };
      if (a.k && b.k && a.k.length === b.k.length) {
        var kk = new Float32Array(a.k.length);
        for (var j = 0; j < a.k.length; j += 3) {
          var sa = a.k[j + 2], sb = b.k[j + 2];
          if (sa >= KPT_SCORE_MIN && sb >= KPT_SCORE_MIN) {
            kk[j] = lerpNum(a.k[j], b.k[j], k);
            kk[j + 1] = lerpNum(a.k[j + 1], b.k[j + 1], k);
            kk[j + 2] = lerpNum(sa, sb, k);
          } else if (sa >= sb) {
            kk[j] = a.k[j]; kk[j + 1] = a.k[j + 1]; kk[j + 2] = sa;
          } else {
            kk[j] = b.k[j]; kk[j + 1] = b.k[j + 1]; kk[j + 2] = sb;
          }
        }
        o.k = kk;
        o.km = lerpNum(a.km || 0, b.km || 0, k);
      } else if (a.k) {
        o.k = a.k; o.km = a.km;
      } else if (b.k) {
        o.k = b.k; o.km = b.km;
      }
      out[i] = o;
    }
    return out;
  }

  function inDenseRange(result, t) {
    var ranges = result && result.denseRanges;
    if (!ranges) return false;
    for (var i = 0; i < ranges.length; i++) {
      if (t >= ranges[i][0] - 0.02 && t <= ranges[i][1] + 0.02) return true;
    }
    return false;
  }

  function denseBoxesAt(result, t) {
    var dense = result && result.dense;
    if (!dense || !dense.length || !inDenseRange(result, t)) return null;
    var dts = new Float32Array(dense.length);
    for (var i = 0; i < dense.length; i++) dts[i] = dense[i].t;
    var p = timePairAt(dts, t);
    if (!p) return null;
    if (p.lo === p.hi || p.a <= 0.001) return dense[p.lo].boxes;
    if (p.a >= 0.999) return dense[p.hi].boxes;
    return interpBoxList(dense[p.lo].boxes, dense[p.hi].boxes, p.a);
  }

  /** 播放端按时间戳取骨架：命中段优先用加密帧，其余用相邻关键帧插值 */
  function boxesAt(result, t) {
    if (!result || !result.boxes) return null;
    var dense = denseBoxesAt(result, t);
    if (dense) return dense;
    var times = result.times;
    if (!times || times.length !== result.count) {
      return frameBoxes(result, frameIndexAt(result, t));
    }
    var p = timePairAt(times, t);
    if (!p) return null;
    if (p.lo === p.hi || p.a <= 0.001) return frameBoxes(result, p.lo);
    if (p.a >= 0.999) return frameBoxes(result, p.hi);
    return interpBoxList(frameBoxes(result, p.lo), frameBoxes(result, p.hi), p.a);
  }

  if (DIAG) {
    // 测试钩子：返回当前视频的真实时间戳/对齐摘要
    window.__alignResult = function () {
      var item = activeItem();
      if (!item || !item.result) return null;
      var r = item.result, ts = r.times;
      var gaps = [];
      for (var i = 1; i < r.count; i++) gaps.push(ts[i] - ts[i - 1]);
      gaps.sort(function (a, b) { return a - b; });
      return {
        count: r.count, fps: r.fps, nativeFps: r.nativeFps, align: r.align || null,
        first: ts[0], last: ts[r.count - 1],
        maxGapMs: gaps.length ? Math.round(gaps[gaps.length - 1] * 1000) : 0,
        p95GapMs: gaps.length ? Math.round(gaps[Math.floor(gaps.length * 0.95)] * 1000) : 0,
        totalMs: r.stats ? Math.round(r.stats.totalMs) : null,
        dense: r.dense ? r.dense.length : 0
      };
    };
    // 测试钩子：返回 t 时刻实际用于渲染的样本区间与插值权重
    window.__alignProbe = function (t) {
      var item = activeItem();
      if (!item || !item.result) return null;
      var p = timePairAt(item.result.times, t);
      var b = boxesAt(item.result, t);
      return {
        t: t,
        pair: p ? { lo: p.lo, hi: p.hi, a: p.a } : null,
        ts: p ? [item.result.times[p.lo], item.result.times[p.hi]] : null,
        boxes: b ? b.length : 0,
        dense: !!(item.result.dense && item.result.dense.length)
      };
    };
  }

  // ---------------------------------------------------------------- 蛙泳分段（规则型，仅描述阶段）
  /* 只做“现在处于哪个动作阶段”的描述，不做对错判定、不打分。
   * 依据：肩/肘/腕、髋/膝/踝的夹角与肢体间距（按躯干长度归一化），配合顺序状态机与迟滞。
   * 多目标时取画面中面积最大的框作为主目标。 */
  // V0.283：阶段名称与分段阈值以《阶段配置》表为准，下列常量/名称仅作为
  // 表格读取失败时的内置默认（回退时页面会常驻提示，不会静默换口径）。
  var PHASES = ['未分段', '滑行', '外划', '内划收手', '蹬夹腿'];
  var PHASE_COLOR = ['#94A3B8', '#325DE6', '#2E9E6B', '#C77A00', '#8A4FD8'];
  var PHASE_MIN_RUN = 3;          // 状态切换最短帧数（迟滞）
  var PHASE_GLIDE_ARM = 145;      // 滑行：肘角大于该值（接近伸直）
  var PHASE_GLIDE_GAP = 0.72;     // 滑行：双腕间距小于该值（躯干倍数）
  var PHASE_OUT_GAP = 0.78;       // 外划：双腕间距大于该值
  var PHASE_IN_BEND = 38;         // 内划：肘弯曲大于该值（度）
  var PHASE_KICK_BEND = 48;       // 蹬夹腿：膝弯曲大于该值（度）
  var PHASE_UPRIGHT_DEG = 80;     // 躯干与水平夹角超过该值：直立/踩水/下沉，不按蛙泳周期分段
  var PHASE_IN_RELEASE = 8;       // 内划后肘角回落超过该值：回到滑行
  var PHASE_KICK_STRAIGHT = 26;   // 蹬夹腿末期：膝角小于该值视为基本伸直
  var PHASE_MIN_SEG_SEC = 0.25;   // 过短碎片阈值（秒）
  var PHASE_MIN_UNIQ = 3;         // 有效周期至少出现的不同阶段数

  function kpXY(pts, idx, AS) {
    if (!pts || pts[idx * 3 + 2] < KPT_SCORE_MIN) return null;
    return [pts[idx * 3] * AS, pts[idx * 3 + 1]];
  }

  function angleAt(a, b, c) {
    if (!a || !b || !c) return null;
    var v1x = a[0] - b[0], v1y = a[1] - b[1];
    var v2x = c[0] - b[0], v2y = c[1] - b[1];
    var n1 = Math.sqrt(v1x * v1x + v1y * v1y);
    var n2 = Math.sqrt(v2x * v2x + v2y * v2y);
    if (n1 < 1e-6 || n2 < 1e-6) return null;
    var cos = (v1x * v2x + v1y * v2y) / (n1 * n2);
    cos = Math.max(-1, Math.min(1, cos));
    return Math.acos(cos) * 180 / Math.PI;
  }

  function dist2(a, b) {
    if (!a || !b) return null;
    return Math.sqrt(Math.pow(a[0] - b[0], 2) + Math.pow(a[1] - b[1], 2));
  }

  /** 取该帧主目标（面积最大且有骨骼点）的特征；缺失返回 null */
  function frameFeatures(result, i, AS) {
    var list = result.boxes && result.boxes[i];
    if (!list || !list.length) return null;
    var main = null;
    for (var q = 0; q < list.length; q++) {
      if (!list[q].k) continue;
      if (!main || list[q].w * list[q].h > main.w * main.h) main = list[q];
    }
    if (!main) return null;
    var p = main.k;
    var shL = kpXY(p, 5, AS), shR = kpXY(p, 6, AS);
    var elL = kpXY(p, 7, AS), elR = kpXY(p, 8, AS);
    var wrL = kpXY(p, 9, AS), wrR = kpXY(p, 10, AS);
    var hiL = kpXY(p, 11, AS), hiR = kpXY(p, 12, AS);
    var knL = kpXY(p, 13, AS), knR = kpXY(p, 14, AS);
    var anL = kpXY(p, 15, AS), anR = kpXY(p, 16, AS);
    var shMid = (shL && shR) ? [(shL[0] + shR[0]) / 2, (shL[1] + shR[1]) / 2] : null;
    var hiMid = (hiL && hiR) ? [(hiL[0] + hiR[0]) / 2, (hiL[1] + hiR[1]) / 2] : null;
    var torso = dist2(shMid, hiMid);
    if (!torso || torso < 0.02) return null;

    var eL = angleAt(shL, elL, wrL);
    var eR = angleAt(shR, elR, wrR);
    var kL = angleAt(hiL, knL, anL);
    var kR = angleAt(hiR, knR, anR);
    var av = function (a, b) { return (a == null ? b : (b == null ? a : (a + b) / 2)); };
    // 躯干与水平方向的夹角：蛙泳是水平姿态，直立下沉/踩水不应被当成蛙泳周期
    var torsoDeg = (shMid && hiMid)
      ? Math.atan2(Math.abs(hiMid[1] - shMid[1]), Math.abs(hiMid[0] - shMid[0]) * AS) * 180 / Math.PI
      : null;

    return {
      torso: torso,
      torsoDeg: torsoDeg,
      armExt: av(dist2(shL, wrL), dist2(shR, wrR)) != null ? av(dist2(shL, wrL), dist2(shR, wrR)) / torso : null,
      elbowBend: 180 - av(eL, eR),                    // 0 = 完全伸直
      wristGap: dist2(wrL, wrR) != null ? dist2(wrL, wrR) / torso : null,
      kneeBend: 180 - av(kL, kR),                     // 0 = 完全伸直
      kneeGap: dist2(knL, knR) != null ? dist2(knL, knR) / torso : null,
      ankleGap: dist2(anL, anR) != null ? dist2(anL, anR) / torso : null,
      wristY: av(wrL && wrL[1], wrR && wrR[1]),
      kneeBendL: kL == null ? null : 180 - kL,
      kneeBendR: kR == null ? null : 180 - kR
    };
  }

  /** 5 帧中值平滑：压制关键点抖动，保序不改时间轴 */
  function smoothSeries(vals) {
    var out = new Float32Array(vals.length);
    for (var i = 0; i < vals.length; i++) {
      var win = [];
      for (var d = -2; d <= 2; d++) {
        var v = vals[i + d];
        if (v != null && isFinite(v)) win.push(v);
      }
      win.sort(function (a, b) { return a - b; });
      out[i] = win.length ? win[(win.length - 1) >> 1] : NaN;
    }
    return out;
  }

  /** 规则型分段：按 滑行→外划→内划收手→蹬夹腿→滑行 的顺序推进 */
  function buildPhases(result) {
    if (!result || !result.boxes || !result.count) return null;
    var AS = (result.srcW && result.srcH) ? result.srcW / result.srcH : 1;
    var count = result.count;
    var feats = new Array(count);
    for (var i = 0; i < count; i++) feats[i] = frameFeatures(result, i, AS);

    var eb = new Float32Array(count), wg = new Float32Array(count), kb = new Float32Array(count);
    var td = new Float32Array(count);
    for (var j = 0; j < count; j++) {
      var f = feats[j];
      eb[j] = f && f.elbowBend != null ? f.elbowBend : NaN;
      wg[j] = f && f.wristGap != null ? f.wristGap : NaN;
      kb[j] = f && f.kneeBend != null ? f.kneeBend : NaN;
      td[j] = f && f.torsoDeg != null ? f.torsoDeg : NaN;
    }
    var EB = smoothSeries(eb), WG = smoothSeries(wg), KB = smoothSeries(kb), TD = smoothSeries(td);

    var ph = new Uint8Array(count);     // 0 未分段 / 1..4 对应 PHASES
    var cur = 0;
    var run = 0;
    var runPhase = 0;
    function nextOf(phase, i) {
      var e = EB[i], w = WG[i], k = KB[i], ang = TD[i];
      if (!isFinite(e) || !isFinite(w) || !isFinite(k)) return 0;
      // 躯干接近直立（下沉、踩水、站立）时不套用蛙泳周期
      if (!isFinite(ang) || ang > PHASE_UPRIGHT_DEG) return 0;
      if (phase === 0) {
        // 起步：手臂伸直并拢 → 滑行；膝已明显弯曲 → 直接进蹬夹腿（出发/转身后的收腿）
        if (e < 180 - PHASE_GLIDE_ARM && w < PHASE_GLIDE_GAP) return 1;
        if (k > PHASE_KICK_BEND) return 4;
        return 0;
      }
      if (phase === 1) {
        if (w >= PHASE_OUT_GAP) return 2;                        // 双手分开外划
        if (k > PHASE_KICK_BEND) return 4;                       // 未外划先收腿
        return 1;
      }
      if (phase === 2) {
        if (e >= PHASE_IN_BEND || w < PHASE_GLIDE_GAP) return 3;  // 屈肘收手
        return 2;
      }
      if (phase === 3) {
        if (k > PHASE_KICK_BEND) return 4;                        // 收腿完成 → 蹬夹
        if (e < PHASE_IN_BEND - PHASE_IN_RELEASE && w < PHASE_GLIDE_GAP) return 1;
        return 3;
      }
      // phase 4 蹬夹腿：腿基本伸直 + 双臂回到前方并拢 → 滑行
      if (k < PHASE_KICK_STRAIGHT && e < 180 - PHASE_GLIDE_ARM && w < PHASE_GLIDE_GAP) return 1;
      return 4;
    }

    for (var t = 0; t < count; t++) {
      var want = nextOf(cur, t);
      if (want === cur) { run = 0; runPhase = cur; ph[t] = cur; continue; }
      if (want === runPhase) run += 1; else { runPhase = want; run = 1; }
      if (run >= PHASE_MIN_RUN) { cur = want; run = 0; runPhase = cur; }
      ph[t] = cur;
    }

    // 合并为段
    var segs = [];
    var s0 = 0;
    for (var m = 1; m <= count; m++) {
      if (m === count || ph[m] !== ph[s0]) {
        var pidx = ph[s0];
        if (pidx !== 0) {
          var t1 = result.times[s0];
          var t2 = m < count ? result.times[m] : result.times[count - 1];
          segs.push({
            phase: pidx,
            start: s0,
            end: m - 1,
            startT: t1,
            endT: t2,
            dur: Math.max(0, t2 - t1),
            evidence: phaseEvidence(pidx, s0, m - 1, feats, EB, WG, KB)
          });
        }
        s0 = m;
      }
    }
    // 丢掉过短的碎片（< 0.25s），避免抖动产生假段
    segs = segs.filter(function (sg) { return sg.dur >= PHASE_MIN_SEG_SEC; });

    // 有效周期校验：至少出现 3 个不同阶段才算一个可用的蛙泳周期。
    // 单人只会蹬腿、或始终停在某个阶段（踩水/下沉）时不强行切成“四段”。
    var uniq = {};
    var nUniq = 0;
    for (var q = 0; q < segs.length; q++) {
      if (!uniq[segs[q].phase]) { uniq[segs[q].phase] = 1; nUniq += 1; }
    }
    if (nUniq < PHASE_MIN_UNIQ) {
      return { phases: new Uint8Array(count), segments: [], AS: AS };
    }
    return { phases: ph, segments: segs, AS: AS };
  }

  function phaseEvidence(pidx, i0, i1, feats, EB, WG, KB) {
    function fmt(v, unit) { return isFinite(v) ? (Math.round(v * 10) / 10) + unit : '—'; }
    var e0 = EB[i0], e1 = EB[i1], w0 = WG[i0], w1 = WG[i1], k0 = KB[i0], k1 = KB[i1];
    if (pidx === 1) {
      return '双臂前伸、双手并拢，双腿伸直：肘伸直度 ' + fmt(180 - e0, '°') + '，腕距 ' + fmt(w0, '×躯干') +
        '，屈膝 ' + fmt(k0, '°') + '。';
    }
    if (pidx === 2) {
      return '双手由并拢向外分开：腕距 ' + fmt(w0, '×躯干') + ' → ' + fmt(w1, '×躯干') + '，屈肘 ' +
        fmt(e0, '°') + ' → ' + fmt(e1, '°') + '，腿部基本伸直（屈膝 ' + fmt(k1, '°') + '）。';
    }
    if (pidx === 3) {
      return '屈肘把手收回胸前：屈肘 ' + fmt(e0, '°') + ' → ' + fmt(e1, '°') + '，腕距 ' +
        fmt(w0, '×躯干') + ' → ' + fmt(w1, '×躯干') + '，屈膝增至 ' + fmt(k1, '°') + '。';
    }
    return '屈膝收腿后向后蹬夹：屈膝 ' + fmt(k0, '°') + ' → ' + fmt(k1, '°') + '，膝距 ' +
      fmt(feats[i0] && feats[i0].kneeGap, '×躯干') + ' → ' + fmt(feats[i1] && feats[i1].kneeGap, '×躯干') +
      '，随后双臂前伸回到滑行。';
  }

  function phaseAt(result, t) {
    if (!result || !result.phases || !result.phases.phases) return 0;
    var i = frameIndexAt(result, t);
    return result.phases.phases[i] || 0;
  }

  var lastPhaseIdx = -1;
  /** 当前帧阶段标识：按泳姿取对应阶段集（蛙泳=规则分段，蝶泳=影子分段，自由泳/仰泳=六段影子分段）；无则返回 null */
  function phaseChipInfo(item, t) {
    if (!item || !item.result || isDrownRec(item)) return null;
    var stKey = strokeOf(item);
    if (stKey === 'breast') {
      if (!item.result.phases || !item.result.phases.phases) return null;
      var pidx = phaseAt(item.result, t);
      if (!pidx) return null;
      return { label: PHASES[pidx], color: PHASE_COLOR[pidx], phase: pidx };
    }
    if (stKey === 'fly') {
      // 蝶泳取判定产出的影子分段（entry/pull/exit/recovery），名称来自阶段配置表；未运行判定则不画
      var fph = item.judge && item.judge.stroke === 'fly' ? item.judge.flyPhases : null;
      if (!fph || !fph.length) return null;
      var cur = null;
      for (var i = 0; i < fph.length; i++) {
        if (t >= fph[i].startT && t <= fph[i].endT + 1e-6) { cur = fph[i]; break; }
      }
      if (!cur) return null;
      for (var j = 0; j < FLY_PHASES.length; j++) {
        if (FLY_PHASES[j].key === cur.phase) {
          return { label: FLY_PHASES[j].name, color: FLY_PHASES[j].color, phase: cur.phase };
        }
      }
      return null;
    }
    if (stKey === 'free' || stKey === 'back') {
      // 自由泳 / 仰泳取判定产出的六段影子分段，名称与颜色来自阶段配置表
      var sph = item.judge && item.judge.stroke === stKey ? item.judge.sixPhases : null;
      if (!sph || !sph.length) return null;
      var scur = null;
      for (var si = 0; si < sph.length; si++) {
        if (t >= sph[si].startT && t <= sph[si].endT + 1e-6) { scur = sph[si]; break; }
      }
      if (!scur) return null;
      var sps = phasesOf(stKey);
      for (var sj = 0; sj < sps.length; sj++) {
        if (sps[sj].key === scur.phase) {
          return { label: sps[sj].name, color: sps[sj].color, phase: scur.phase };
        }
      }
      return null;
    }
    return null;
  }

  /** 画面左下角的当前段标识（随帧变化；无分段/未接入时不画） */
  function drawPhaseChip(w, h) {
    var info = phaseChipInfo(activeItem(), videoEl.currentTime);
    if (!info) return;
    var label = info.label, color = info.color;
    ctx.font = '600 ' + Math.max(11, Math.round(h * 0.032)) + 'px system-ui, -apple-system, sans-serif';
    var tw = ctx.measureText(label).width;
    var pad = Math.max(6, h * 0.014);
    var bh = Math.max(20, h * 0.05);
    var x = Math.max(8, w * 0.02);
    var y = h - bh - Math.max(8, h * 0.02);
    ctx.fillStyle = 'rgba(16,24,40,.62)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, tw + pad * 2, bh, bh / 2);
    else ctx.rect(x, y, tw + pad * 2, bh);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x + pad + bh * 0.18, y + bh / 2, bh * 0.16, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + pad + bh * 0.42, y + bh / 2 + 1);
    ctx.textBaseline = 'alphabetic';
  }

  function hasAnyKeypoints(item) {
    var res = item && item.result;
    if (!res || !res.boxes) return false;
    for (var i = 0; i < res.boxes.length; i++) {
      var list = res.boxes[i];
      if (!list) continue;
      for (var q = 0; q < list.length; q++) if (list[q] && list[q].k) return true;
    }
    return false;
  }

  /** 开关可用性提示：无骨骼数据时禁用骨骼开关并说明 */
  function syncDisplaySwitch() {
    var item = activeItem();
    var hasK = item ? hasAnyKeypoints(item) : false;
    swBones.disabled = !hasK;
    if (!hasK) {
      dispNote.textContent = item && item.result && item.result.version === 2
        ? '该记录为 V0.2 版本，没有骨骼点；重新上传可生成。'
        : '该视频未取得骨骼点，只能显示方框。';
    } else {
      dispNote.textContent = '';
    }
  }

  /** 渲染蛙泳分段面板：色条 + 段清单（起止时间、依据） */
  function renderPhases(item) {
    var res = item && item.result;
    if (!item || item.sport) { phasePanel.hidden = true; phaseBar.innerHTML = ''; phaseList.innerHTML = ''; lastPhaseIdx = -1; return; }
    phasePanel.hidden = false;
    if (isDrownRec(item)) {
      phaseTitle.textContent = '溺水状态区间（人工标注）';
      phaseBar.innerHTML = '';
      phaseList.innerHTML = '';
      phaseCur.textContent = '规则未接入';
      phaseCur.style.color = '#C77A00';
      lastPhaseIdx = -1;
      phaseMeta.textContent = '事件类型：溺水（不是泳姿）';
      phaseNote.textContent = '溺水不做四段动作分段，也没有自动状态识别；状态区间在「标准动作库 → 溺水」中人工标注。判定规则未接入，这里不输出阶段或错误判断。';
      return;
    }
    var stKey = strokeOf(item);
    if (stKey !== 'breast') {
      phaseBar.innerHTML = '';
      phaseList.innerHTML = '';
      phaseCur.textContent = '未分段';
      lastPhaseIdx = -1;
      var sm = strokeMeta(stKey);
      phaseTitle.textContent = stKey === 'fly' ? '蝶泳分段（影子）' : sm.name + '分段';
      if (stKey === 'fly') {
        var fj = item.judge && item.judge.stroke === 'fly' ? item.judge : null;
        var fph = fj && fj.flyPhases ? fj.flyPhases : [];
        if (!fph.length) {
          phaseMeta.textContent = '';
          phaseNote.textContent = fj && fj.phaseReason
            ? (fj.phaseReason + ' 未生成阶段，也不画错误框；可换一段包含完整蝶泳周期的素材后重新判定。')
            : '蝶泳暂无独立自动分段（V0.3 分段只覆盖蛙泳）。请先在上方「比对标准」选择一条蝶泳标准，点「开始辅助核查」；判定完成后这里按逐周期 DTW 显示影子分段，四段名称取自《蝶泳阶段配置表》。只描述阶段，不作正式判定。';
          return;
        }
        var totalF = res.times && res.count ? res.times[res.count - 1] : (res.duration || 1);
        if (totalF <= 0) totalF = 1;
        var nameFly = { entry: FLY_PHASES[0].name, pull: FLY_PHASES[1].name, exit: FLY_PHASES[2].name, recovery: FLY_PHASES[3].name };
        var colorFly = { entry: FLY_PHASES[0].color, pull: FLY_PHASES[1].color, exit: FLY_PHASES[2].color, recovery: FLY_PHASES[3].color };
        fph.forEach(function (sg) {
          var d = document.createElement('div');
          d.className = 'phase-seg';
          d.setAttribute('data-start', String(sg.startT));
          d.style.width = Math.max(1.5, ((sg.endT - sg.startT) / totalF) * 100) + '%';
          d.style.background = colorFly[sg.phase] || '#8A8FA6';
          d.title = sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's · ' + (nameFly[sg.phase] || sg.phase);
          if ((sg.endT - sg.startT) / totalF > 0.12) d.textContent = nameFly[sg.phase] || sg.phase;
          phaseBar.appendChild(d);

          var row = document.createElement('div');
          row.className = 'phase-row';
          row.setAttribute('data-start', String(sg.startT));
          row.innerHTML = '<span class="phase-dot" style="background:' + (colorFly[sg.phase] || '#8A8FA6') + '"></span>' +
            '<span class="phase-name">' + (nameFly[sg.phase] || sg.phase) + '</span>' +
            '<span class="phase-time">' + sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's</span>' +
            '<span class="phase-evi">' + escapeHtml(sg.evidence || '') + '</span>';
          phaseList.appendChild(row);
        });
        var nDtwC = fj.align && fj.align.cycles ? fj.align.cycles.filter(function (c) { return c.method === 'dtw'; }).length : 0;
        phaseMeta.textContent = '共 ' + fph.length + ' 段 · ' +
          (fj.phaseSrc === 'dtw' ? '逐周期 DTW' : (nDtwC ? 'DTW ' + nDtwC + ' 段 + 占比兜底' : '占比映射')) +
          ' · overlap_frames 合计 ' + (fj.overlapFrames || 0);
        phaseNote.textContent = '影子分段：多信号切周期（腕前伸为主、肘角兜底、躯干俯仰校验），逐周期用带宽约束 DTW 把标准四段边界映射到待判帧，' +
          '尺度无关特征（归一化关节角 + 相对躯干位置），缺失点按置信度掩码跳过；pull 与 exit 允许重叠并登记 overlap_frames。' +
          '四段枚举已在规则库登记，但该分段仍是影子分段，只用于 draft / shadow 与训练数据，不产出竞赛裁决结论。';
        return;
      }
      if (stKey === 'free' || stKey === 'back') {
        var sj = item.judge && item.judge.stroke === stKey ? item.judge : null;
        var sph = sj && sj.sixPhases ? sj.sixPhases : [];
        var sdefs = phasesOf(stKey);
        var sixName = {}, sixColor = {};
        sdefs.forEach(function (p) { sixName[p.key] = p.name; sixColor[p.key] = p.color; });
        if (!sph.length) {
          phaseMeta.textContent = '';
          phaseNote.textContent = sj && sj.phaseReason
            ? (sj.phaseReason + ' 未生成阶段，也不画错误框；可换一段包含完整周期的素材后重新判定。')
            : sm.name + '暂无独立自动分段。请先在上方「比对标准」选择一条已标注六段的' + sm.name +
              '标准，点「开始辅助核查」；判定完成后这里按逐周期 DTW 显示六段影子分段（' +
              sdefs.map(function (x) { return x.name; }).join('→') + '）。只描述阶段，不作正式判定。';
          return;
        }
        var totalS = res.times && res.count ? res.times[res.count - 1] : (res.duration || 1);
        if (totalS <= 0) totalS = 1;
        sph.forEach(function (sg) {
          var nm = sixName[sg.phase] || sg.phase, cc = sixColor[sg.phase] || '#8A8FA6';
          var d = document.createElement('div');
          d.className = 'phase-seg';
          d.setAttribute('data-start', String(sg.startT));
          d.style.width = Math.max(1.5, ((sg.endT - sg.startT) / totalS) * 100) + '%';
          d.style.background = cc;
          d.title = sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's · ' + nm;
          if ((sg.endT - sg.startT) / totalS > 0.12) d.textContent = nm;
          phaseBar.appendChild(d);

          var row = document.createElement('div');
          row.className = 'phase-row';
          row.setAttribute('data-start', String(sg.startT));
          row.innerHTML = '<span class="phase-dot" style="background:' + cc + '"></span>' +
            '<span class="phase-name">' + nm + '</span>' +
            '<span class="phase-time">' + sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's</span>' +
            '<span class="phase-evi">' + escapeHtml(sg.evidence || '') + '</span>';
          phaseList.appendChild(row);
        });
        var nDtwS = sj && sj.align && sj.align.cycles ? sj.align.cycles.filter(function (c) { return c.method === 'dtw'; }).length : 0;
        phaseMeta.textContent = '共 ' + sph.length + ' 段 · ' +
          (sj && sj.phaseSrc === 'dtw' ? '逐周期 DTW' : (nDtwS ? 'DTW ' + nDtwS + ' 段 + 占比兜底' : '占比映射'));
        phaseNote.textContent = '六段影子分段：多信号切周期（腕前伸为主、肘角兜底），逐周期用带宽约束 DTW 把标准六段边界映射到待判帧；' +
          '阶段名称取自《' + sm.name + '阶段配置表》。该分段仅用于 draft / shadow 与训练数据，不产出竞赛裁决结论。';
        return;
      }
      phaseMeta.textContent = '';
      phaseNote.textContent = sm.name + '暂未接入判定规则，不做分段，也不输出错误判断；可先按泳姿归档视频。';
      return;
    }
    phaseTitle.textContent = '蛙泳分段';
    var ph = res && res.phases;
    phaseBar.innerHTML = '';
    phaseList.innerHTML = '';
    phaseCur.textContent = '未分段';
    phaseCur.style.color = PHASE_COLOR[0];
    lastPhaseIdx = -1;
    if (!ph || !ph.segments || !ph.segments.length) {
      phaseMeta.textContent = '';
      if (res && res.version === 2) {
        phaseNote.textContent = '该记录为 V0.2 版本，没有骨骼点，无法分段；重新上传同一视频即可生成。';
      } else if (res && res.count && !hasAnyKeypoints(item)) {
        phaseNote.textContent = '本视频未取得可用于分段的骨骼点，暂不输出分段。';
      } else {
        phaseNote.textContent = '规则型分段：依据肩肘腕/髋膝踝的夹角与肢体间距，按 滑行→外划→内划收手→蹬夹腿 的顺序推进。本视频未识别出完整动作周期，暂不输出分段。';
      }
      return;
    }
    phaseNote.textContent = '规则型分段：依据肩肘腕/髋膝踝的夹角与肢体间距，按 滑行→外划→内划收手→蹬夹腿 的顺序推进；只描述动作阶段，不作对错判定、不评分。多目标时取画面中最大的人体框。';
    phaseMeta.textContent = '共 ' + ph.segments.length + ' 段 · 单击色条或某一段可跳转';

    var totalT = res.times && res.count ? res.times[res.count - 1] : 0;
    if (totalT <= 0) totalT = res.duration || 1;
    for (var i = 0; i < ph.segments.length; i++) {
      var sg = ph.segments[i];
      var d = document.createElement('div');
      d.className = 'phase-seg';
      d.setAttribute('data-start', String(sg.startT));
      d.setAttribute('data-i', String(i));
      d.style.width = Math.max(1.5, (sg.dur / totalT) * 100) + '%';
      d.style.background = PHASE_COLOR[sg.phase];
      d.title = Math.round(sg.startT * 10) / 10 + '–' + Math.round(sg.endT * 10) / 10 + 's · ' + PHASES[sg.phase];
      if (sg.dur / totalT > 0.12) d.textContent = PHASES[sg.phase];
      phaseBar.appendChild(d);

      var row = document.createElement('div');
      row.className = 'phase-row';
      row.setAttribute('data-start', String(sg.startT));
      row.innerHTML = '<span class="phase-dot" style="background:' + PHASE_COLOR[sg.phase] + '"></span>' +
        '<span class="phase-name">' + PHASES[sg.phase] + '</span>' +
        '<span class="phase-time">' + sg.startT.toFixed(2) + '–' + sg.endT.toFixed(2) + 's</span>' +
        '<span class="phase-evi">' + sg.evidence + '</span>';
      phaseList.appendChild(row);
    }
  }

  // ---------------------------------------------------------------- V0.27 运动轨迹（手 / 脚）
  // 只读取识别结果里已持久化的关键点（V0.282 起为 81 点；历史 133 点在读库时归一），不重跑推理。
  //
  // 视角口径（V0.27 重做）：每帧用关键点建立人体坐标系——
  //   长轴 uL = 髋中点 → 肩中点（指向头侧）；
  //   横轴 uT = 左肩 → 右肩（正交化到长轴垂面，指向运动员右侧）；
  //   第三轴 = uL × uT（画面法线，即人体前后方向）。
  //   手部图按「正前方」观察：竖直 = 头朝上（uL），水平 = -uT（观察者面向运动员）；
  //   脚部图按「正后方」观察：同一坐标系与竖直方向，水平取 +uT（左右镜像）。
  // 只有二维关键点、没有深度：第三轴分量无法测量，属正交投影近似、不参与作图。
  // TRACE_VERSION 变更会让旧签名失配，旧缓存自动重算。
  var TRACE_VERSION = 3;   // 2 → 3：视角口径 + 平滑 + 离群点剔除，旧缓存必须重算
  var TRACE_MIN_POINTS = 8;      // 少于该有效点数视为无法成图
  var TRACE_POINT_MIN = 0.15;    // 关键点分数下限（与 computeMetrics 同口径）
  var TRACE_DEG_SOFT = 0.55;     // 躯干长 / 肩宽 中位数低于此值：长轴在画面中被压缩
  var TRACE_DEG_HARD = 0.35;     // 更低：正前方视角明显失真
  var TRACE_MAX_RADIUS = 6;      // 距肩中点超过 6 个肩宽的关键点视为误检，剔除（不参与作图）
  var TRACE_COLORS = { L: '#5B9BFF', R: '#FFA94D' };
  var TRACE_PHASE_COLORS = ['#60A5FA', '#34D399', '#FBBF24', '#C084FC', '#F87171', '#22D3EE'];
  var traceSeq = 0;

  function newTraceSeries(count) {
    return { x: new Float32Array(count), y: new Float32Array(count), ok: new Uint8Array(count), n: 0 };
  }
  function newTracePack(count) {
    return {
      L: { main: newTraceSeries(count), aux: newTraceSeries(count) },
      R: { main: newTraceSeries(count), aux: newTraceSeries(count) }
    };
  }
  // 逐帧关键点存在小幅抖动（同一画面重复推理也会有差异），直接连点会画成毛线团。
  // 这里只对作图坐标做 ±TRACE_SMOOTH 帧滑动平均，不改变帧序、分段与判定。
  var TRACE_SMOOTH = 3;
  function smoothTracePack(pack, count) {
    ['L', 'R'].forEach(function (side) {
      ['main', 'aux'].forEach(function (key) {
        var s = pack[side][key];
        if (!s.n) return;
        var nx = new Float32Array(count), ny = new Float32Array(count);
        for (var i = 0; i < count; i++) {
          if (!s.ok[i]) continue;
          var sx = 0, sy = 0, n = 0;
          for (var j = Math.max(0, i - TRACE_SMOOTH); j <= Math.min(count - 1, i + TRACE_SMOOTH); j++) {
            if (!s.ok[j]) continue;
            sx += s.x[j]; sy += s.y[j]; n += 1;
          }
          nx[i] = sx / n; ny[i] = sy / n;
        }
        s.x = nx; s.y = ny;
      });
    });
  }
  function emptyTraceChart(reason) {
    return { ok: false, reason: reason, n: 0, frames: 0, L: null, R: null,
      minX: 0, maxX: 0, minY: 0, maxY: 0, spanX: 0, spanY: 0, flatX: false, flatY: false };
  }

  /** 分段信息：标准用人工四段标注；待判按自动分段 / 蝶泳影子分段；溺水不分段 */
  function traceSegments(item) {
    var res = item && item.result;
    var out = { list: [], mode: 'time', note: '' };
    if (!item || !res) return out;
    if (isDrownRec(item)) {
      out.note = '溺水入口没有周期分段，轨迹按时间顺序绘制。';
      return out;
    }
    var stKey = strokeOf(item);
    var groups = phaseGroupsOf(item);
    if (groups.length) {
      var defs = phasesOf(stKey);
      groups.forEach(function (g, gi) {
        for (var i = 0; i < defs.length; i++) {
          var pr = g[defs[i].key];
          if (!pr || pr.s == null || pr.e == null || !isFinite(pr.s) || !isFinite(pr.e) || pr.e <= pr.s) continue;
          out.list.push({
            code: i + 1, group: gi + 1, name: defs[i].name, color: TRACE_PHASE_COLORS[i],
            startT: Number(pr.s), endT: Number(pr.e)
          });
        }
      });
      if (out.list.length >= 2) {
        out.mode = 'periodic';
        out.note = groups.length > 1
          ? '按标准动作的人工分段分区：共 ' + groups.length + ' 组循环，编号为每组内 1–' + defs.length + '。'
          : '按标准动作的 ' + defs.length + ' 段人工标注分区。';
        return out;
      }
    }
    if (stKey === 'fly' && item.judge && item.judge.stroke === 'fly' &&
      item.judge.flyPhases && item.judge.flyPhases.length) {
      var codeOf = { entry: 1, pull: 2, exit: 3, recovery: 4 };
      item.judge.flyPhases.forEach(function (sg) {
        var c = codeOf[sg.phase];
        if (!c) return;
        out.list.push({
          code: c, name: FLY_PHASES[c - 1].name, color: TRACE_PHASE_COLORS[c - 1],
          startT: Number(sg.startT), endT: Number(sg.endT)
        });
      });
      if (out.list.length >= 2) {
        out.mode = 'periodic';
        out.note = '按蝶泳影子分段（标准四段占比映射）分区。';
        return out;
      }
    }
    if ((stKey === 'free' || stKey === 'back') && item.judge && item.judge.stroke === stKey &&
      item.judge.sixPhases && item.judge.sixPhases.length) {
      var sdefsT = phasesOf(stKey);
      var codeS = {};
      sdefsT.forEach(function (p, i) { codeS[p.key] = i + 1; });
      item.judge.sixPhases.forEach(function (sg) {
        var c = codeS[sg.phase];
        if (!c) return;
        out.list.push({
          code: c, name: sdefsT[c - 1].name, color: TRACE_PHASE_COLORS[c - 1],
          startT: Number(sg.startT), endT: Number(sg.endT)
        });
      });
      if (out.list.length >= 2) {
        out.mode = 'periodic';
        out.note = '按' + strokeMeta(stKey).name + '六段影子分段（标准六段 DTW / 占比映射）分区。';
        return out;
      }
    }
    // 蝶泳不走这里：res.phases 是蛙泳规则分段，蝶泳只在有影子分段时用 FLY_PHASES，否则按时间顺序
    if (stKey !== 'fly' && stKey !== 'free' && stKey !== 'back' && res.phases && res.phases.segments && res.phases.segments.length) {
      res.phases.segments.forEach(function (sg) {
        var c = sg.phase;
        if (!(c >= 1 && c <= 4)) return;
        out.list.push({
          code: c,
          name: PHASES[c],
          color: TRACE_PHASE_COLORS[c - 1],
          startT: Number(sg.startT), endT: Number(sg.endT)
        });
      });
      if (out.list.length >= 2) {
        out.mode = 'periodic';
        out.note = '按自动分段标注；同一编号为同一动作段，每个周期重复出现。';
        return out;
      }
    }
    out.note = '未识别出完整动作周期，轨迹按时间顺序绘制。';
    return out;
  }

  /** 轨迹签名：算法版本 / 帧数 / 分辨率 / 分段边界，任一变化才重算 */
  function traceSig(item) {
    var res = item && item.result;
    if (!res) return '';
    var sg = traceSegments(item);
    var parts = [TRACE_VERSION, PHASE_CFG.sig || '', res.version || 0, res.count || 0,
      (res.srcW || 0) + 'x' + (res.srcH || 0), sg.list.length];
    for (var i = 0; i < sg.list.length; i++) {
      parts.push(sg.list[i].code + ':' + sg.list[i].startT.toFixed(3) + '-' + sg.list[i].endT.toFixed(3));
    }
    return parts.join('|');
  }

  /** 汇总一张图（手或脚）：有效性、覆盖帧、跨度与退化标记 */
  function finishTraceChart(pack, count, kind) {
    var ch = {
      ok: false, reason: '', n: 0, count: count, frames: 0,
      L: pack.L, R: pack.R,
      minX: 0, maxX: 0, minY: 0, maxY: 0, spanX: 0, spanY: 0, flatX: false, flatY: false
    };
    var n = 0, frames = 0;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    ['L', 'R'].forEach(function (side) {
      ['main', 'aux'].forEach(function (key) {
        var s = pack[side][key];
        if (!s) return;
        for (var i = 0; i < s.x.length; i++) {
          if (!s.ok[i]) continue;
          n += 1;
          var x = s.x[i], y = s.y[i];
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      });
    });
    for (var f = 0; f < count; f++) {
      if (pack.L.main.ok[f] || pack.L.aux.ok[f] || pack.R.main.ok[f] || pack.R.aux.ok[f]) frames += 1;
    }
    ch.n = n;
    ch.frames = frames;
    if (n < TRACE_MIN_POINTS || frames < 4) {
      ch.reason = n === 0 ? ('no-' + kind) : 'sparse';
      return ch;
    }
    ch.ok = true;
    ch.minX = minX; ch.maxX = maxX; ch.minY = minY; ch.maxY = maxY;
    ch.spanX = maxX - minX;
    ch.spanY = maxY - minY;
    ch.flatX = ch.spanX < 0.12 && ch.spanY > 0.3;
    ch.flatY = ch.spanY < 0.12 && ch.spanX > 0.3;
    return ch;
  }

  function buildTrace(item) {
    var res = item && item.result;
    var tr = {
      v: TRACE_VERSION, ok: false, reason: '', count: 0, as: 1, defView: 'body',
      viewMode: item && item.viewMode === 'bottom' ? 'bottom' : 'side',
      views: null,
      hand: emptyTraceChart('no-hand'), foot: emptyTraceChart('no-foot'),
      segs: [], mode: 'time', segNote: '', times: null,
      unitFallback: 0, bodySkip: 0, outliers: 0,
      deg: { frames: 0, lowFrames: 0, ratioMed: 0, level: 0 }
    };
    if (!item || !res) {
      tr.reason = 'no-result';
      tr.hand.reason = 'no-result';
      tr.foot.reason = 'no-result';
      return tr;
    }
    if (!res.boxes || !res.boxes.length || res.version !== 3) {
      var rs = (res.version === 3) ? 'no-boxes' : 'legacy';
      tr.reason = rs;
      tr.hand.reason = rs;
      tr.foot.reason = rs;
      return tr;
    }
    var count = res.count || res.boxes.length;
    var AS = (res.srcW && res.srcH) ? res.srcW / res.srcH : 1;
    if (!(AS > 0)) AS = 1;
    var sg = traceSegments(item);
    tr.count = count;
    tr.as = AS;
    tr.segs = sg.list;
    tr.mode = sg.mode;
    tr.segNote = sg.note;
    tr.times = res.times ? new Float32Array(res.times) : null;

    // 两套坐标同时存：body = 人体坐标系（正前 / 正后视角），image = 画面视角
    var HB = newTracePack(count), FB = newTracePack(count);
    var HI = newTracePack(count), FI = newTracePack(count);
    var ratios = [];   // 躯干长 / 肩宽，用于判断机位是否接近沿长轴观察

    function mid2(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }

    for (var i = 0; i < count; i++) {
      var list = res.boxes[i];
      if (!list || !list.length) continue;
      var main = null, mainArea = 0;
      for (var bi = 0; bi < list.length; bi++) {
        var b0 = list[bi];
        if (!b0 || !b0.k) continue;
        var area0 = (b0.w || 0) * (b0.h || 0);
        if (area0 >= mainArea) { mainArea = area0; main = b0; }
      }
      if (!main) continue;
      var k = main.k;
      var KP = function (idx) {
        if (k[idx * 3 + 2] <= TRACE_POINT_MIN) return null;
        return { x: k[idx * 3] * AS, y: k[idx * 3 + 1] };
      };
      var shL = KP(5), shR = KP(6);
      var hpL = KP(11), hpR = KP(12);
      var anL = KP(15), anR = KP(16);

      // 原点与尺度：肩中点 + 肩宽；肩宽不足时并入躯干长，肩点全缺再退回人体框
      var S = (shL && shR) ? mid2(shL, shR) : null;
      var Hm = (hpL && hpR) ? mid2(hpL, hpR) : ((anL && anR) ? mid2(anL, anR) : null);
      var sw = (shL && shR) ? Math.sqrt(Math.pow(shL.x - shR.x, 2) + Math.pow(shL.y - shR.y, 2)) : 0;
      var torso = (S && Hm) ? Math.sqrt(Math.pow(S.x - Hm.x, 2) + Math.pow(S.y - Hm.y, 2)) : 0;
      var ox, oy, unit, fb = false;
      if (S) {
        ox = S.x;
        oy = S.y;
        unit = Math.max(sw, torso * 0.45, 0.02);
      } else {
        fb = true;
        var bw = (main.w || 0) * AS;
        if (!(bw > 0.01)) continue;
        ox = ((main.x || 0) + (main.w || 0) / 2) * AS;
        oy = (main.y || 0) + (main.h || 0) / 2;
        unit = bw;
      }
      if (fb) tr.unitFallback += 1;
      if (sw > 0.02 && torso > 0.03) ratios.push(torso / sw);

      // 人体坐标系：uL 指向头侧，uT 指向运动员右侧（正交化到 uL 垂面）
      var uLx = 0, uLy = 0, uTx = 0, uTy = 0, hasBody = false;
      if (S && Hm && sw > 0.008) {
        var lx = S.x - Hm.x, ly = S.y - Hm.y;
        var ln = Math.sqrt(lx * lx + ly * ly);
        if (ln > 0.01) {
          uLx = lx / ln; uLy = ly / ln;
          var tx = shR.x - shL.x, ty = shR.y - shL.y;
          var dot = tx * uLx + ty * uLy;
          tx -= dot * uLx; ty -= dot * uLy;
          var tn = Math.sqrt(tx * tx + ty * ty);
          if (tn > 1e-4) { uTx = tx / tn; uTy = ty / tn; hasBody = true; }
        }
      }
      if (!hasBody) tr.bodySkip += 1;

      var putI = function (pack, side, key, p) {
        if (!p) return;
        var x = (p.x - ox) / unit, y = (p.y - oy) / unit;
        if (!isFinite(x) || !isFinite(y)) return;
        if (x * x + y * y > TRACE_MAX_RADIUS * TRACE_MAX_RADIUS) { tr.outliers += 1; return; }
        var s = pack[side][key];
        s.x[i] = x; s.y[i] = y; s.ok[i] = 1; s.n += 1;
      };
      // mirror: 手部 -1（正前方，观察者面向运动员），脚部 +1（正后方，左右镜像）
      var putB = function (pack, side, key, p, mirror) {
        if (!p || !hasBody) return;
        var dx = p.x - ox, dy = p.y - oy;
        var aT = (dx * uTx + dy * uTy) / unit;
        var aL = (dx * uLx + dy * uLy) / unit;
        if (!isFinite(aT) || !isFinite(aL)) return;
        if (aT * aT + aL * aL > TRACE_MAX_RADIUS * TRACE_MAX_RADIUS) { tr.outliers += 1; return; }
        var s = pack[side][key];
        s.x[i] = mirror * aT;
        s.y[i] = -aL;   // 头朝上（SVG 的 y 向下）
        s.ok[i] = 1;
        s.n += 1;
      };
      // 手：腕为主轨迹，中指尖为辅轨迹
      putB(HB, 'L', 'main', KP(9), -1); putB(HB, 'L', 'aux', KP(HAND_BASE[0] + HAND_TIPS[1]), -1);
      putB(HB, 'R', 'main', KP(10), -1); putB(HB, 'R', 'aux', KP(HAND_BASE[1] + HAND_TIPS[1]), -1);
      // 脚：踝为主轨迹，大趾尖为辅轨迹
      putB(FB, 'L', 'main', KP(15), 1); putB(FB, 'L', 'aux', KP(17), 1);
      putB(FB, 'R', 'main', KP(16), 1); putB(FB, 'R', 'aux', KP(20), 1);
      putI(HI, 'L', 'main', KP(9)); putI(HI, 'L', 'aux', KP(HAND_BASE[0] + HAND_TIPS[1]));
      putI(HI, 'R', 'main', KP(10)); putI(HI, 'R', 'aux', KP(HAND_BASE[1] + HAND_TIPS[1]));
      putI(FI, 'L', 'main', KP(15)); putI(FI, 'L', 'aux', KP(17));
      putI(FI, 'R', 'main', KP(16)); putI(FI, 'R', 'aux', KP(20));
    }

    if (ratios.length) {
      ratios.sort(function (a, b) { return a - b; });
      var med = ratios[ratios.length >> 1];
      tr.deg.frames = ratios.length;
      tr.deg.ratioMed = med;
      tr.deg.lowFrames = ratios.filter(function (r) { return r < TRACE_DEG_SOFT; }).length;
      tr.deg.level = med < TRACE_DEG_HARD ? 2 : (med < TRACE_DEG_SOFT ? 1 : 0);
    }

    smoothTracePack(HB, count);
    smoothTracePack(FB, count);
    smoothTracePack(HI, count);
    smoothTracePack(FI, count);

    tr.views = {
      body: { hand: finishTraceChart(HB, count, 'hand'), foot: finishTraceChart(FB, count, 'foot') },
      image: { hand: finishTraceChart(HI, count, 'hand'), foot: finishTraceChart(FI, count, 'foot') }
    };
    tr.hand = tr.views.body.hand;
    tr.foot = tr.views.body.foot;
    var bOk = tr.hand.ok || tr.foot.ok;
    var iOk = tr.views.image.hand.ok || tr.views.image.foot.ok;
    tr.ok = bOk || iOk;
    tr.defView = bOk ? 'body' : 'image';
    if (!tr.ok) tr.reason = tr.hand.reason === 'sparse' ? 'sparse' : tr.hand.reason;
    return tr;
  }

  // ---- 轨迹读写：新增 traces store，不改动既有行结构
  function readTraceRow(id) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var req = db.transaction(DB_STORE_TRACE, 'readonly').objectStore(DB_STORE_TRACE).get(id);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    }).catch(function () { return null; });
  }

  function writeTraceRow(row) {
    return openDB().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE_TRACE, 'readwrite');
          tx.objectStore(DB_STORE_TRACE).put(row);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
          tx.onabort = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    }).catch(function () { /* 配额不足等静默降级，内存里照常可用 */ });
  }

  function removeTracePersisted(id) {
    return openDB().then(function (db) {
      if (!db) return;
      try {
        db.transaction(DB_STORE_TRACE, 'readwrite').objectStore(DB_STORE_TRACE).delete(id);
      } catch (e) { /* noop */ }
    });
  }

  /** 取轨迹：内存 → IndexedDB → 计算并回写（force 用于标注变更后重算） */
  function ensureTrace(item, force) {
    if (!item || !item.result) return Promise.resolve(null);
    var sig = traceSig(item);
    if (!force && item._trace && item._traceSig === sig) return Promise.resolve(item._trace);
    return readTraceRow(item.id).then(function (row) {
      if (!force && row && row.sig === sig && row.trace) {
        item._trace = row.trace;
        item._traceSig = sig;
        return row.trace;
      }
      var tr = buildTrace(item);
      item._trace = tr;
      item._traceSig = sig;
      if (sig) writeTraceRow({ id: item.id, kind: item.kind || 'judge', sig: sig, at: Date.now(), trace: tr });
      return tr;
    });
  }

  function traceEmptyText(kind, chart, tr, view) {
    var label = kind === 'hand' ? '手部' : '脚部';
    var point = kind === 'hand' ? '腕 / 指尖' : '踝 / 趾尖';
    if (chart.reason === 'no-result') return '该条目没有识别结果，暂不能生成' + label + '轨迹。';
    if (chart.reason === 'legacy') return '该记录为旧版识别结果（无 133 点骨骼点），重新上传同一视频即可生成' + label + '轨迹。';
    if (chart.reason === 'no-boxes') return '识别结果里没有可用人体框，暂不能生成' + label + '轨迹。';
    if (chart.reason === 'no-' + kind) return '未检出可用的' + point + '关键点，暂不能绘制' + label + '轨迹。';
    if (chart.reason === 'sparse') {
      var extra = '';
      if (view === 'body' && tr && tr.views && tr.views.image[kind] && tr.views.image[kind].ok) {
        extra = ' 可切到「画面视角」查看同一批关键点的原始投影。';
      }
      return '有效轨迹点不足（' + chart.n + ' 个，覆盖 ' + chart.frames + ' 帧），暂不能成图。' + extra;
    }
    return '暂不能生成' + label + '轨迹。';
  }

  function traceNotes(tr, chart, kind, view) {
    var isHand = kind === 'hand';
    var notes = [];
    if (view === 'image') {
      notes.push('视角：画面视角（摄像机原位投影，未做人体坐标系重投影）。');
    } else {
      notes.push('视角：' + (isHand
        ? '正前方（观察者面向运动员，画面左为运动员右侧）'
        : '正后方（观察者位于运动员背后，左右已镜像）') + '。');
      notes.push('坐标系：每帧按关键点建系——竖直轴取髋中点→肩中点（头朝上），水平轴取左肩→右肩，第三轴由两者叉乘得到；手、脚两图共用同一套人体坐标系。');
    }
    notes.push('归一化：肩宽 = 1。正交投影近似：仅有二维关键点、没有深度，横向与竖直方向为准，第三轴（人体前后，沿画面法线）的分量被压缩、无法测量，不参与作图。');
    notes.push('坐标按 ±3 帧滑动平均，仅用于抑制逐帧关键点抖动，不改变帧序与分段。');
    notes.push('有效轨迹帧 ' + chart.frames + ' / ' + tr.count + ' 帧。');
    if (view === 'body' && tr.bodySkip > 0) {
      notes.push('其中 ' + tr.bodySkip + ' 帧缺少髋 / 肩关键点、无法建立人体坐标系，未计入本视角。');
    }
    if (tr.unitFallback > 0) {
      notes.push('其中 ' + tr.unitFallback + ' 帧肩点缺失，已改用人体框宽与框中心归一化。');
    }
    if (tr.outliers > 0) {
      notes.push('另有 ' + tr.outliers + ' 个关键点距肩中点超过 6 个肩宽（疑似误检），已剔除、不参与作图。');
    }
    if (view === 'body' && tr.deg && tr.deg.level > 0) {
      notes.push('退化提示：该机位接近沿人体长轴观察，画面中躯干被压缩（躯干长 / 肩宽 中位数 ' +
        tr.deg.ratioMed.toFixed(2) + '），竖直方向位移不可靠，请勿把本图当作真实幅度。');
    }
    if (chart.flatX) {
      notes.push('退化提示：本视角下左右方向位移很小（跨度仅 ' + chart.spanX.toFixed(2) + ' 肩宽）。');
    }
    if (chart.flatY) {
      notes.push('退化提示：本视角下竖直方向位移很小（跨度仅 ' + chart.spanY.toFixed(2) + ' 肩宽）。');
    }
    notes.push(tr.segNote);
    notes.push('轨迹仅用于可视化观察，不参与判定结论。');
    return notes.join(' ');
  }

  function traceNF(v) {
    return (Math.round(v * 1000) / 1000).toString();
  }

  function tracePathD(series) {
    if (!series) return '';
    var d = '', pen = false;
    for (var i = 0; i < series.x.length; i++) {
      if (!series.ok[i]) { pen = false; continue; }
      d += (pen ? 'L' : 'M') + traceNF(series.x[i]) + ' ' + traceNF(series.y[i]);
      pen = true;
    }
    return d;
  }

  function traceFirstOk(series) {
    for (var i = 0; i < series.x.length; i++) if (series.ok[i]) return i;
    return -1;
  }
  function traceLastOk(series) {
    for (var i = series.x.length - 1; i >= 0; i--) if (series.ok[i]) return i;
    return -1;
  }

  /** 取景框：2%–98% 分位，避免个别离群关键点（误检 / 远景小目标）把视野撑大、把主轨迹压成细线。 */
  function traceViewBox(chart) {
    var xs = [], ys = [];
    ['L', 'R'].forEach(function (side) {
      ['main', 'aux'].forEach(function (key) {
        var s = chart[side] && chart[side][key];
        if (!s) return;
        for (var i = 0; i < s.x.length; i++) {
          if (!s.ok[i]) continue;
          xs.push(s.x[i]); ys.push(s.y[i]);
        }
      });
    });
    var bx0 = chart.minX, bx1 = chart.maxX, by0 = chart.minY, by1 = chart.maxY;
    if (xs.length >= 20) {
      xs.sort(function (a, b) { return a - b; });
      ys.sort(function (a, b) { return a - b; });
      var q = function (arr, p) { return arr[Math.min(arr.length - 1, Math.max(0, Math.round((arr.length - 1) * p)))]; };
      var tx0 = q(xs, 0.02), tx1 = q(xs, 0.98), ty0 = q(ys, 0.02), ty1 = q(ys, 0.98);
      if (tx1 - tx0 > 1e-6 && ty1 - ty0 > 1e-6) {
        bx0 = tx0; bx1 = tx1; by0 = ty0; by1 = ty1;
      }
    }
    var cx = (bx0 + bx1) / 2;
    var cy = (by0 + by1) / 2;
    var half = Math.max(bx1 - bx0, by1 - by0, 0.2) * 0.5 * 1.12;
    return { cx: cx, cy: cy, half: half, vx: cx - half, vy: cy - half, vw: half * 2, vh: half * 2 };
  }

  function traceSVG(chart, tr, view) {
    if (!chart || !chart.ok) return '';
    var vb = traceViewBox(chart);
    var cx = vb.cx, cy = vb.cy, half = vb.half;
    var vx = vb.vx, vy = vb.vy, vw = vb.vw, vh = vb.vh;
    var step = 0.25;
    while ((half * 2) / step > 12) step *= 2;
    var out = [];
    out.push('<svg class="trace-svg" viewBox="' + traceNF(vx) + ' ' + traceNF(vy) + ' ' +
      traceNF(vw) + ' ' + traceNF(vh) + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="运动轨迹图">');
    out.push('<rect x="' + traceNF(vx) + '" y="' + traceNF(vy) + '" width="' + traceNF(vw) +
      '" height="' + traceNF(vh) + '" fill="#0D1428"/>');
    // 人体坐标系下的竖直方向提示：上 = 头侧，下 = 脚侧
    if (view === 'body') {
      var labFill = 'rgba(148,163,184,0.55)';
      out.push('<text x="' + traceNF(vx + vw * 0.04) + '" y="' + traceNF(vy + vh * 0.07) +
        '" text-anchor="start" font-size="' + traceNF(half * 0.085) + '" font-weight="600" fill="' +
        labFill + '">头侧</text>');
      out.push('<text x="' + traceNF(vx + vw * 0.04) + '" y="' + traceNF(vy + vh * 0.96) +
        '" text-anchor="start" font-size="' + traceNF(half * 0.085) + '" font-weight="600" fill="' +
        labFill + '">脚侧</text>');
    }
    // 网格
    var g;
    for (g = Math.ceil(vx / step) * step; g <= vx + vw + 1e-9; g += step) {
      out.push('<line x1="' + traceNF(g) + '" y1="' + traceNF(vy) + '" x2="' + traceNF(g) +
        '" y2="' + traceNF(vy + vh) + '" stroke="rgba(148,163,184,0.14)" stroke-width="' +
        traceNF(half * 0.004) + '"/>');
    }
    for (g = Math.ceil(vy / step) * step; g <= vy + vh + 1e-9; g += step) {
      out.push('<line x1="' + traceNF(vx) + '" y1="' + traceNF(g) + '" x2="' + traceNF(vx + vw) +
        '" y2="' + traceNF(g) + '" stroke="rgba(148,163,184,0.14)" stroke-width="' +
        traceNF(half * 0.004) + '"/>');
    }
    // 原点（肩中点）
    if (0 > vx && 0 < vx + vw) {
      out.push('<line x1="0" y1="' + traceNF(vy) + '" x2="0" y2="' + traceNF(vy + vh) +
        '" stroke="rgba(226,232,240,0.28)" stroke-width="' + traceNF(half * 0.006) + '"/>');
    }
    if (0 > vy && 0 < vy + vh) {
      out.push('<line x1="' + traceNF(vx) + '" y1="0" x2="' + traceNF(vx + vw) + '" y2="0" stroke="rgba(226,232,240,0.28)" stroke-width="' + traceNF(half * 0.006) + '"/>');
    }

    ['L', 'R'].forEach(function (side) {
      var pack = chart[side];
      if (!pack) return;
      var color = TRACE_COLORS[side];
      var auxD = tracePathD(pack.aux);
      var mainD = tracePathD(pack.main);
      if (auxD) {
        out.push('<path d="' + auxD + '" fill="none" stroke="' + color +
          '" stroke-opacity="0.45" stroke-width="' + traceNF(half * 0.012) +
          '" stroke-dasharray="' + traceNF(half * 0.03) + ' ' + traceNF(half * 0.025) +
          '" stroke-linecap="round" stroke-linejoin="round"/>');
      }
      if (mainD) {
        out.push('<path d="' + mainD + '" fill="none" stroke="' + color + '" stroke-width="' +
          traceNF(half * 0.022) + '" stroke-linecap="round" stroke-linejoin="round"/>');
      }
      var si = traceFirstOk(pack.main);
      if (si >= 0) {
        out.push('<circle cx="' + traceNF(pack.main.x[si]) + '" cy="' + traceNF(pack.main.y[si]) +
          '" r="' + traceNF(half * 0.022) + '" fill="#FFFFFF" stroke="' + color + '" stroke-width="' +
          traceNF(half * 0.009) + '"/>');
      }
      var ei = traceLastOk(pack.main);
      if (ei >= 0 && ei !== si) {
        out.push('<circle cx="' + traceNF(pack.main.x[ei]) + '" cy="' + traceNF(pack.main.y[ei]) +
          '" r="' + traceNF(half * 0.01) + '" fill="' + color + '" fill-opacity="0.9"/>');
      }
    });

    // 分段标注：每个编号只标本轮第一次出现的位置，避免同一周期重复堆叠
    if (tr.mode === 'periodic' && tr.segs.length && tr.times) {
      ['L', 'R'].forEach(function (side) {
        var mainS = chart[side] ? chart[side].main : null;
        if (!mainS) return;
        var seen = {};
        tr.segs.forEach(function (sg) {
          var lbl = (sg.group || 1) + ':' + sg.code;
          if (seen[lbl]) return;
          var frame = -1;
          for (var i = 0; i < tr.count; i++) {
            if (!mainS.ok[i]) continue;
            var t = tr.times[i];
            if (t >= sg.startT - 1e-6 && t <= sg.endT + 1e-6) { frame = i; break; }
          }
          if (frame < 0) return;
          seen[lbl] = 1;
          // 左手标编号，右手只画同色小点，避免两侧镜像时编号重叠
          var mr = side === 'L' ? half * 0.038 : half * 0.024;
          out.push('<circle cx="' + traceNF(mainS.x[frame]) + '" cy="' + traceNF(mainS.y[frame]) +
            '" r="' + traceNF(mr) + '" fill="' + sg.color + '" stroke="#0D1428" stroke-width="' +
            traceNF(half * 0.006) + '"/>');
          if (side === 'L') {
            out.push('<text x="' + traceNF(mainS.x[frame]) + '" y="' + traceNF(mainS.y[frame]) +
              '" text-anchor="middle" dominant-baseline="central" font-size="' +
              traceNF(half * 0.05) + '" font-weight="700" fill="#0B1220">' + sg.code + '</text>');
          }
        });
      });
    }
    out.push('</svg>');
    return out.join('');
  }

  function traceLegendHtml(kind, tr, view) {
    var isHand = kind === 'hand';
    var viewTag = view === 'image' ? '画面视角'
      : (isHand ? '正前方视角' : '后方视角，左右已镜像');
    var h = '<div class="trace-legend">' +
      '<span class="tl-item"><i class="tl-swatch" style="background:' + TRACE_COLORS.L + '"></i>' +
      (isHand ? '左手' : '左脚') + '</span>' +
      '<span class="tl-item"><i class="tl-swatch" style="background:' + TRACE_COLORS.R + '"></i>' +
      (isHand ? '右手' : '右脚') + '</span>' +
      '<span class="tl-item tl-line">实线 = ' + (isHand ? '腕' : '踝') + ' · 虚线 = ' +
      (isHand ? '中指尖' : '大趾尖') + '</span>' +
      '<span class="tl-item"><i class="tl-start"></i>起点（终点为小圆点）</span>' +
      '<span class="tl-item tl-view">' + viewTag + '</span>' +
      '</div>';
    if (tr.mode === 'periodic' && tr.segs.length) {
      var seen = {};
      h += '<div class="trace-phases">';
      tr.segs.forEach(function (sg) {
        if (seen[sg.code]) return;
        seen[sg.code] = 1;
        h += '<span class="tp-item"><i style="background:' + sg.color + '"></i>' +
          sg.code + ' ' + escapeHtml(sg.name) + '</span>';
      });
      h += '<span class="tp-item tp-time">编号标在左' + (isHand ? '手' : '脚') + '轨迹上</span>';
      h += '</div>';
    } else {
      h += '<div class="trace-phases"><span class="tp-item tp-time">无周期分段：按时间顺序绘制</span></div>';
    }
    return h;
  }

  function traceCardHtml(kind, chart, tr, view) {
    var isHand = kind === 'hand';
    var title = isHand ? '手部运动轨迹' : '脚部运动轨迹';
    var en = isHand ? 'HAND STROKE PATH' : 'FOOT STROKE PATH';
    var chip = view === 'image' ? '画面视角'
      : (isHand ? '正前方视角' : '正后方视角 · 左右已镜像');
    var body = chart.ok
      ? traceSVG(chart, tr, view)
      : '<div class="trace-empty">' + escapeHtml(traceEmptyText(kind, chart, tr, view)) + '</div>';
    var legend = chart.ok ? traceLegendHtml(kind, tr, view) : '';
    var note = chart.ok ? traceNotes(tr, chart, kind, view) : '';
    return '<figure class="trace-card">' +
      '<figcaption class="trace-card-head">' +
      '<span class="trace-card-title">' + title + '</span>' +
      '<span class="trace-card-en">' + en + '</span>' +
      '<span class="trace-card-view">' + chip + '</span></figcaption>' +
      '<div class="trace-chart">' + body + '</div>' +
      legend +
      (note ? '<p class="trace-card-note">' + escapeHtml(note) + '</p>' : '') +
      '</figure>';
  }

  /** 视角切换：只重绘，不重算轨迹（两套坐标都已缓存） */
  function bindTraceView(container) {
    if (container._traceBound) return;
    container._traceBound = true;
    container.addEventListener('click', function (ev) {
      var node = ev.target;
      var btn = null;
      while (node && node !== container) {
        if (node.getAttribute && node.getAttribute('data-trace-view')) { btn = node; break; }
        node = node.parentNode;
      }
      if (!btn) return;
      var v = btn.getAttribute('data-trace-view');
      if (v !== 'body' && v !== 'image') return;
      if (container.dataset.traceView === v) return;
      container.dataset.traceView = v;
      if (container._traceData) renderTracePanel(container, container._traceItem, container._traceData);
    });
  }

  function renderTracePanel(container, item, tr) {
    if (!container) return;
    bindTraceView(container);
    container.hidden = false;
    if (!tr) {
      container.innerHTML = '<div class="trace-empty">该条目没有识别结果，暂不能生成轨迹。</div>';
      return;
    }
    container._traceData = tr;
    container._traceItem = item;
    var views = tr.views || null;
    if (views) {
      if (!container.dataset.traceView) container.dataset.traceView = tr.defView === 'image' ? 'image' : 'body';
      var bOk = views.body.hand.ok || views.body.foot.ok;
      var iOk = views.image.hand.ok || views.image.foot.ok;
      if (container.dataset.traceView === 'body' && !bOk && iOk) container.dataset.traceView = 'image';
      if (container.dataset.traceView === 'image' && !iOk && bOk) container.dataset.traceView = 'body';
    }
    var vk = container.dataset.traceView === 'image' ? 'image' : 'body';
    var vv = views ? views[vk] : { hand: tr.hand, foot: tr.foot };
    if (!vv) vv = { hand: tr.hand, foot: tr.foot };
    var meta = (tr.mode === 'periodic' ? '周期分段' : '时间顺序') + ' · 肩宽归一化';
    var warn = '';
    if (views && vk === 'body' && tr.deg && tr.deg.level > 0) {
      warn = '<div class="trace-warn' + (tr.deg.level > 1 ? ' trace-warn-hard' : '') + '">' +
        (tr.deg.level > 1 ? '投影明显退化' : '投影偏退化') +
        '：该机位接近沿人体长轴观察，画面中躯干被压缩（躯干长 / 肩宽 中位数 ' +
        tr.deg.ratioMed.toFixed(2) + '），正前方视角的竖直方向不可靠。' +
        '图中轨迹只作观察参考，可切到「画面视角」对照。</div>';
    }
    container.innerHTML =
      '<div class="trace-head">' +
      '<h2 class="trace-title">动作轨迹</h2>' +
      '<span class="trace-tag">人体坐标系</span>' +
      '<div class="trace-viewsw">' +
      '<button type="button" class="trace-vbtn' + (vk === 'body' ? ' on' : '') +
      '" data-trace-view="body">正前 / 正后</button>' +
      '<button type="button" class="trace-vbtn' + (vk === 'image' ? ' on' : '') +
      '" data-trace-view="image">画面视角</button>' +
      '</div>' +
      '<span class="trace-grow"></span>' +
      '<span class="trace-meta">' + meta + '</span>' +
      '</div>' + warn +
      '<div class="trace-grid">' +
      traceCardHtml('hand', vv.hand, tr, vk) +
      traceCardHtml('foot', vv.foot, tr, vk) +
      '</div>';
  }

  function showTracePanel(container, item, force) {
    if (!container) return;
    if (!item || !item.result) {
      container.hidden = true;
      container.innerHTML = '';
      container.dataset.traceId = '';
      return;
    }
    var token = 't' + (++traceSeq);
    container.dataset.traceId = token;
    container.hidden = false;
    container.innerHTML = '<div class="trace-loading">正在读取轨迹…</div>';
    ensureTrace(item, force).then(function (tr) {
      if (container.dataset.traceId !== token) return;
      renderTracePanel(container, item, tr);
    }).catch(function (e) {
      if (container.dataset.traceId !== token) return;
      container.innerHTML = '<div class="trace-empty">轨迹读取失败，不影响视频播放与判定。</div>';
      console.warn('[轨迹读取失败·已隔离]', item.name, e && e.message);
    });
  }

  /** 随播放更新“当前段”文字与色条高亮 */
  function updatePhaseUI() {
    if (player.hidden) return;
    var result = activeResult();
    if (!result) return;
    var aItem = activeItem();
    if (isDrownRec(aItem)) return;
    var stKey = strokeOf(aItem);
    if (stKey !== 'breast') {
      var fph = stKey === 'fly' && aItem && aItem.judge && aItem.judge.stroke === 'fly' ? aItem.judge.flyPhases : null;
      if (!fph || !fph.length) return;
      var tNow = videoEl.currentTime;
      var names = { entry: FLY_PHASES[0].name, pull: FLY_PHASES[1].name, exit: FLY_PHASES[2].name, recovery: FLY_PHASES[3].name };
      var cur = null;
      for (var fi = 0; fi < fph.length; fi++) {
        if (tNow >= fph[fi].startT && tNow <= fph[fi].endT + 1e-6) { cur = fph[fi]; break; }
      }
      if (cur) {
        phaseCur.textContent = names[cur.phase] || cur.phase;
        phaseCur.style.color = ({ entry: FLY_PHASES[0].color, pull: FLY_PHASES[1].color, exit: FLY_PHASES[2].color, recovery: FLY_PHASES[3].color })[cur.phase] || '#8A8FA6';
      }
      return;
    }
    if (!result.phases || !result.phases.segments) return;
    var pidx = phaseAt(result, videoEl.currentTime);
    if (pidx === lastPhaseIdx) return;
    lastPhaseIdx = pidx;
    phaseCur.textContent = pidx ? PHASES[pidx] : '未分段';
    phaseCur.style.color = PHASE_COLOR[pidx];
    var segs = phaseBar.children;
    var curSeg = -1;
    if (pidx) {
      var t = videoEl.currentTime;
      var list = result.phases.segments;
      for (var i = 0; i < list.length; i++) {
        if (t >= list[i].startT && t <= list[i].endT + 1e-6) { curSeg = i; break; }
      }
    }
    for (var k = 0; k < segs.length; k++) {
      if (k === curSeg) segs[k].classList.add('active');
      else segs[k].classList.remove('active');
    }
  }



  /** 点是否落在人体框（含外扩）内：框外的点多为背景误检/外溢，不绘制 */
  function inDrawBox(x, y, box) {
    if (!box) return true;
    var padX = (box.w || 0) * DRAW_BOX_PAD;
    var padY = (box.h || 0) * DRAW_BOX_PAD;
    return x >= box.x - padX && x <= box.x + box.w + padX &&
      y >= box.y - padY && y <= box.y + box.h + padY;
  }

  /** V0.374：只给主目标画骨架。取检出分最高、且有效点足够的一人，
   *  其余人体只画框，避免同一人被重复检出 / 背景误检时出现第二套骨骼。 */
  function primaryPersonIndex(list) {
    var best = -1, bestKey = -Infinity;
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      if (!b || !b.k || !b.k.length) continue;
      var valid = 0;
      for (var q = 0; q < NUM_KPT; q++) {
        var s = b.k[q * 3 + 2], x = b.k[q * 3], y = b.k[q * 3 + 1];
        if (s >= DRAW_KPT_MIN && x >= 0 && x <= 1 && y >= 0 && y <= 1 && inDrawBox(x, y, b)) valid++;
      }
      if (valid < 6) continue;
      // 检出分优先，同分时取面积更大的框，保证主目标不来回跳
      var key = (b.s || b.score || 0) * 1000 + Math.min(999, (b.w || 0) * (b.h || 0) * 1000);
      if (key > bestKey) { bestKey = key; best = i; }
    }
    return best;
  }

  function drawPersonBones(pts, w, h, r, box) {
    var n = Math.min(KPT_TOTAL, (pts.length / 3) | 0);
    var px = new Float32Array(n * 2);
    var ok = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var sc = pts[i * 3 + 2];
      var nx = pts[i * 3];
      var ny = pts[i * 3 + 1];
      // 置信度 + 可见性（有限值、在画面内、在人体框内）三重过滤
      if (!(sc >= DRAW_KPT_MIN) || !isFinite(nx) || !isFinite(ny)) continue;
      if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
      if (!inDrawBox(nx, ny, box)) continue;
      px[i * 2] = nx * w;
      px[i * 2 + 1] = ny * h;
      ok[i] = 1;
    }
    var bodyOk = 0;
    for (var bp = 0; bp < NUM_KPT; bp++) if (ok[bp]) bodyOk++;
    if (!bodyOk) return false;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 手部：只画腕 + 拇指尖/中指尖/小指尖（4 点 3 线）；其余手部点只保留数据
    var handShown = [];
    ctx.lineWidth = Math.max(1.2, r * 0.6);
    for (var hi = 0; hi < HAND_BASE.length; hi++) {
      var base = HAND_BASE[hi];
      if (!handPlausible(pts, base, w, h)) continue;
      var tipOk = 0;
      for (var tp = 0; tp < HAND_TIPS.length; tp++) if (ok[base + HAND_TIPS[tp]]) tipOk++;
      if (!ok[base] || tipOk < 2) continue;   // 腕 + 至多 1 个指尖时不画，避免只剩散点
      ctx.strokeStyle = sideColor(hi === 0 ? 'L' : 'R');
      for (var tp2 = 0; tp2 < HAND_TIPS.length; tp2++) {
        var tiIdx = base + HAND_TIPS[tp2];
        if (!ok[tiIdx]) continue;
        ctx.beginPath();
        ctx.moveTo(px[base * 2], px[base * 2 + 1]);
        ctx.lineTo(px[tiIdx * 2], px[tiIdx * 2 + 1]);
        ctx.stroke();
      }
      handShown.push(base);
      for (var dq = 0; dq < HAND_TIPS.length; dq++) {
        if (ok[base + HAND_TIPS[dq]]) handShown.push(base + HAND_TIPS[dq]);
      }
    }

    // 人体骨架：逐条按解剖左右上色，头部 / 躯干跨侧连线保持中性色
    ctx.lineWidth = 2;
    for (var s = 0; s < COCO_SKELETON.length; s++) {
      var a = COCO_SKELETON[s][0];
      var b = COCO_SKELETON[s][1];
      if (!ok[a] || !ok[b]) continue;
      ctx.strokeStyle = sideColor(COCO_EDGE_SIDE[s]);
      ctx.beginPath();
      ctx.moveTo(px[a * 2], px[a * 2 + 1]);
      ctx.lineTo(px[b * 2], px[b * 2 + 1]);
      ctx.stroke();
    }

    // 人体关节点：与所属侧连线同色
    for (var k = 0; k < NUM_KPT; k++) {
      if (!ok[k]) continue;
      ctx.beginPath();
      ctx.arc(px[k * 2], px[k * 2 + 1], r, 0, Math.PI * 2);
      ctx.fillStyle = sideColor(kptSide(k));
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.95)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 足部连线：踝(15/16) → 足跟(19/22) → 大趾/小趾；足跟丢点时退化为踝 → 趾尖
    ctx.lineWidth = Math.max(1.2, r * 0.6);
    var line = function (a, b) {
      ctx.beginPath();
      ctx.moveTo(px[a * 2], px[a * 2 + 1]);
      ctx.lineTo(px[b * 2], px[b * 2 + 1]);
      ctx.stroke();
    };
    var footShow = {};
    for (var f = 0; f < 2; f++) {
      // 0 = 左脚（踝 15 / 足跟 19 / 趾 17-18），1 = 右脚（16 / 22 / 20-21）
      ctx.strokeStyle = sideColor(f === 0 ? 'L' : 'R');
      var ankle = f === 0 ? 15 : 16;
      var knee = f === 0 ? 13 : 14;
      var heel = f === 0 ? 19 : 22;
      var toesF = f === 0 ? [17, 18] : [20, 21];
      // 以小腿长度作合理半径：足部点若跳到水面/另一只脚上，就不连线，避免交叉乱线
      var maxLen = Infinity;
      if (ok[knee] && ok[ankle]) {
        maxLen = 1.6 * Math.sqrt(
          Math.pow(px[knee * 2] - px[ankle * 2], 2) + Math.pow(px[knee * 2 + 1] - px[ankle * 2 + 1], 2));
      }
      var near = function (a, b) {
        if (!ok[a] || !ok[b]) return false;
        return Math.sqrt(Math.pow(px[a * 2] - px[b * 2], 2) + Math.pow(px[a * 2 + 1] - px[b * 2 + 1], 2)) <= maxLen;
      };
      var heelOk = near(ankle, heel);
      footShow[heel] = !ok[ankle] || heelOk;
      if (heelOk) line(ankle, heel);
      for (var tf = 0; tf < toesF.length; tf++) {
        if (!ok[toesF[tf]]) continue;
        footShow[toesF[tf]] = !ok[ankle] || near(ankle, toesF[tf]);
        if (heelOk && near(heel, toesF[tf])) line(heel, toesF[tf]);
        else if (near(ankle, toesF[tf])) line(ankle, toesF[tf]);
      }
    }

    // 足部关节点：六点（左右大/小趾 + 左右足跟），与足部连线同色
    for (var t = 0; t < FOOT_PTS.length; t++) {
      var ti = FOOT_PTS[t];
      if (!ok[ti] || footShow[ti] === false) continue;
      ctx.beginPath();
      ctx.arc(px[ti * 2], px[ti * 2 + 1], r * 0.85, 0, Math.PI * 2);
      ctx.fillStyle = sideColor(kptSide(ti));
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.95)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // 手部关节点：腕 + 三个指尖（放大突出），按左右手同色
    for (var hs = 0; hs < handShown.length; hs++) {
      var hk = handShown[hs];
      ctx.beginPath();
      ctx.arc(px[hk * 2], px[hk * 2 + 1], r * 1.15, 0, Math.PI * 2);
      ctx.fillStyle = sideColor(hk >= 60 ? 'R' : 'L');
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.95)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    return true;
  }

  /** V0.3 画面叠加：人体框 + 骨骼点同时输出，两个开关各自独立 */
  // ---------------------------------------------------------------- 错误红框 / 标准查看
  // 命中红框的显示层口径：判定区间往往只有几帧（一次滑行、一个触水瞬间），回放时一闪而过。
  // 这里只把“显示窗口”补到最短时长；判定数据、列表时间、统计和“差多少”仍用真实区间。
  var HIT_SHOW_MIN_SEC = 1.0;
  var pauseSnapLock = false;   // 程序性跳帧期间抑制“暂停吸附”

  /** 命中段的显示区间：以真实区间中点为心向两侧补足，并裁到视频范围内 */
  function hitShowRange(hit, res) {
    var st = Number(hit && hit.startT);
    var en = Number(hit && hit.endT);
    if (!isFinite(st)) st = 0;
    if (!isFinite(en) || en < st) en = st;
    if (en - st >= HIT_SHOW_MIN_SEC) return { startT: st, endT: en };
    var mid = (st + en) / 2;
    var half = HIT_SHOW_MIN_SEC / 2;
    var s = mid - half;
    var e = mid + half;
    var maxT = (res && isFinite(res.duration) && res.duration > 0) ? res.duration :
      ((videoEl && isFinite(videoEl.duration) && videoEl.duration > 0) ? videoEl.duration : Infinity);
    if (s < 0) { e = Math.min(maxT, e - s); s = 0; }
    if (e > maxT) { s = Math.max(0, s - (e - maxT)); e = maxT; }
    return { startT: s, endT: e };
  }

  /** 命中段的判定帧时间：优先取推理帧时间戳，保证 seek 落在真实帧上 */
  function segPeakTime(sg, res) {
    var idx = sg && sg.peakIdx != null ? Number(sg.peakIdx) : -1;
    if (res && idx >= 0 && res.times && idx < res.times.length) {
      var ft = Number(res.times[idx]);
      if (isFinite(ft)) return ft;
    }
    if (sg && isFinite(Number(sg.peakT))) return Number(sg.peakT);
    if (sg && isFinite(Number(sg.startT))) return Number(sg.startT);
    return null;
  }

  /** 暂停并精确落到命中帧：先暂停再 seek，避免边播边跳导致红框一闪而过 */
  function seekToHitFrame(t) {
    if (!isFinite(t)) return;
    pauseSnapLock = true;
    try { videoEl.pause(); } catch (e) { /* noop */ }
    var maxT = (videoEl.duration || t) - 0.001;
    lastTime = -1;
    videoEl.currentTime = Math.max(0, Math.min(t, maxT));
    // seeked 会重绘并解除锁定；个别浏览器不触发 seeked（或目标与当前帧相同）时定时兜底
    setTimeout(function () { pauseSnapLock = false; }, 600);
    if (videoEl.requestVideoFrameCallback) {
      videoEl.requestVideoFrameCallback(function () { pauseSnapLock = false; drawOverlay(); });
    }
  }

  /** 手动暂停时：停在红框显示窗口内就自动对齐到该段的判定帧，
   *  避免“暂停了但停在红框已经消失的帧上”；窗口外暂停不打断用户。 */
  function snapPausedToHit() {
    var item = activeItem();
    if (!item || !item.judge || !(item.judge.hits || []).length) return;
    var res = item.result;
    var t = videoEl.currentTime;
    var hit = null, bestD = Infinity;
    item.judge.hits.forEach(function (h) {
      // 只有“一闪而过”的短段才需要吸附；长段停在段内任何一帧都看得见
      if (Number(h.endT) - Number(h.startT) >= HIT_SHOW_MIN_SEC) return;
      var r = hitShowRange(h, res);
      if (t < r.startT || t > r.endT) return;
      var ft = segPeakTime(h, res);
      if (ft == null) return;
      var d = Math.abs(ft - t);
      if (d < bestD) { bestD = d; hit = h; }
    });
    if (!hit) return;
    var target = segPeakTime(hit, res);
    if (target == null || Math.abs(target - t) < 0.001) return;
    pauseSnapLock = true;
    lastTime = -1;
    var maxT = (videoEl.duration || target) - 0.001;
    videoEl.currentTime = Math.max(0, Math.min(target, maxT));
    setTimeout(function () { pauseSnapLock = false; }, 600);
  }

  function errorBoxFromList(list, joints, srcW, srcH) {
    if (!list || !list.length || !srcW || !srcH) return null;
    var main = null, area = 0;
    for (var q = 0; q < list.length; q++) {
      if (!list[q].k) continue;
      if ((list[q].w || 0) * (list[q].h || 0) >= area) { area = list[q].w * list[q].h; main = list[q]; }
    }
    if (!main) return null;
    var k = main.k;
    var xs = [], ys = [];
    for (var j = 0; j < joints.length; j++) {
      var idx = joints[j];
      var s = k[idx * 3 + 2];
      if (!(s > 0.15)) continue;
      xs.push(k[idx * 3]);
      ys.push(k[idx * 3 + 1]);
    }
    if (xs.length < 2) return null;
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var padX = Math.max(0.012, (x1 - x0) * 0.12);
    var padY = Math.max(0.012, (y1 - y0) * 0.12);
    return { x: x0 - padX, y: y0 - padY, w: (x1 - x0) + padX * 2, h: (y1 - y0) + padY * 2 };
  }

  function errorBoxAt(item, i, joints) {
    var res = item && item.result;
    if (!res || !res.boxes || !res.srcW || !res.srcH) return null;
    return errorBoxFromList(res.boxes[i], joints, res.srcW, res.srcH);
  }

  /** 错误动作中文名：优先用当前规则定义（旧判定里存的名称不再直接显示），回退判定时写入的名称，最后才用代号 */
  function errorNameOf(hit) {
    if (!hit) return '';
    var d = ERR_DEFS[hit.errorId] || FLY_DEFS[hit.errorId];
    if (d && d.name) return d.name;
    if (hit.name) return hit.name;
    return hit.errorId || '';
  }

  /** 画布标签换行：最多两行，超长截断加省略号，避免遮挡画面主体 */
  function wrapErrorLabel(text, maxW) {
    var lines = [], cur = '';
    var chars = String(text || '').split('');
    for (var i = 0; i < chars.length; i++) {
      var test = cur + chars[i];
      if (cur && ctx.measureText(test).width > maxW) { lines.push(cur); cur = chars[i]; }
      else cur = test;
    }
    if (cur) lines.push(cur);
    if (lines.length > 2) {
      lines = lines.slice(0, 2);
      var second = lines[1];
      while (second.length > 1 && ctx.measureText(second + '…').width > maxW) {
        second = second.slice(0, -1);
      }
      lines[1] = second + '…';
    }
    return lines.length ? lines : [''];
  }

  /** 当前时段命中的错误：在触发关节/身体区域画红框，多错叠加；标签只显示错误动作描述，代号见判定列表 */
  function drawErrorBoxes(w, h) {
    var item = activeItem();
    if (!item || !item.judge || !item.judge.hits || !item.judge.hits.length) return;
    var result = item.result;
    var t = videoEl.currentTime;
    var poseList = boxesAt(result, t);
    var active = [];
    item.judge.hits.forEach(function (hit) {
      // 用延长后的显示窗口判断，保证短促的命中段也能被看清；判定数据不受影响
      var win = hitShowRange(hit, result);
      if (t >= win.startT - 0.001 && t <= win.endT + 0.001) active.push(hit);
    });
    if (!active.length) return;
    var fs = Math.max(10, Math.round(h * 0.028));
    var aboveShift = 0, belowShift = 0;
    active.forEach(function (hit) {
      var bb = errorBoxFromList(poseList, hit.joints || [], result.srcW, result.srcH);
      if (!bb) return;
      var x = bb.x * w, y = bb.y * h, bw = bb.w * w, bh = bb.h * h;
      if (bw < 2 || bh < 2) return;
      var lw = Math.max(2, Math.min(w, h) * 0.0055);
      ctx.lineWidth = lw * 2.2;
      ctx.strokeStyle = 'rgba(255,255,255,.9)';
      ctx.strokeRect(x, y, bw, bh);
      ctx.lineWidth = lw;
      ctx.strokeStyle = '#E53935';
      ctx.strokeRect(x, y, bw, bh);

      // 标签：显示错误动作描述，最多两行；同帧多错分别向上/向下错开
      ctx.font = '700 ' + fs + 'px system-ui, -apple-system, sans-serif';
      var maxW = Math.max(fs * 6, Math.min(w * 0.46, w - 8));
      var lines = wrapErrorLabel(errorNameOf(hit), maxW);
      var lineH = fs * 1.35;
      var padX = fs * 0.55, padY = fs * 0.32;
      var tw = 0;
      lines.forEach(function (ln) { tw = Math.max(tw, ctx.measureText(ln).width); });
      tw = Math.min(w - 4, tw + padX * 2);
      var th = lineH * lines.length + padY * 2;
      var lx = Math.max(2, Math.min(w - tw - 2, x));
      var ly;
      var above = y - th - 4 - aboveShift;
      if (above >= 2) {
        ly = above;
        aboveShift += th + 4;
      } else {
        var below = y + bh + 4 + belowShift;
        ly = Math.max(2, Math.min(h - th - 2, below));
        if (below <= h - th - 2) belowShift += th + 4;
      }
      ctx.fillStyle = 'rgba(229,57,53,.94)';
      ctx.fillRect(lx, ly, tw, th);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      lines.forEach(function (ln, li) {
        ctx.fillText(ln, lx + padX, ly + padY + lineH * (li + 0.5));
      });
    });
  }

  var STD_EDGES = [[5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [5, 11], [6, 12], [11, 12],
    [11, 13], [13, 15], [12, 14], [14, 16], [0, 1], [0, 2], [1, 3], [2, 4], [0, 5], [0, 6]];
  // V0.354：与 STD_EDGES 对应；V0.374 起统一为左蓝 / 右黄 / 中性浅色
  var STD_EDGE_SIDE = ['L', 'L', 'R', 'R', 'M', 'L', 'R', 'M', 'L', 'L', 'R', 'R', 'M', 'M', 'M', 'M', 'M', 'M'];

  function layoutStdOverlay() {
    var vw = stdVideo.videoWidth, vh = stdVideo.videoHeight;
    var cw = stdVideo.clientWidth, ch = stdVideo.clientHeight;
    if (!vw || !vh || !cw || !ch) return;
    var scale = Math.min(cw / vw, ch / vh);
    var dw = vw * scale, dh = vh * scale;
    var left = (cw - dw) / 2 + stdVideo.offsetLeft;
    var top = (ch - dh) / 2 + stdVideo.offsetTop;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    stdOverlayBox = { w: dw, h: dh, dpr: dpr, left: left, top: top };
    stdOverlay.style.left = left + 'px';
    stdOverlay.style.top = top + 'px';
    stdOverlay.style.width = dw + 'px';
    stdOverlay.style.height = dh + 'px';
    stdOverlay.width = Math.max(1, Math.round(dw * dpr));
    stdOverlay.height = Math.max(1, Math.round(dh * dpr));
    stdCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function drawStdFrame() {
    var std = findStd(activeStdId);
    var w = stdOverlayBox.w, h = stdOverlayBox.h;
    if (!std || !std.result || !w) return;
    stdCtx.clearRect(0, 0, w, h);
    if (stdVideo.readyState < 2) return;
    var res = std.result;
    var list = boxesAt(res, stdVideo.currentTime);
    if (!list || !list.length) return;
    var lw = Math.max(2, Math.min(w, h) * 0.0048);
    var primaryIdx = primaryPersonIndex(list);   // V0.374：标准查看同样只画一套骨骼
    list.forEach(function (b, bi) {
      stdCtx.lineWidth = lw * 2.2;
      stdCtx.strokeStyle = 'rgba(255,255,255,.8)';
      stdCtx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h);
      stdCtx.lineWidth = lw;
      stdCtx.strokeStyle = '#325DE6';
      stdCtx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h);
      if (!b.k || bi !== primaryIdx) return;
      var px = [];
      for (var i = 0; i < 17; i++) {
        var s = b.k[i * 3 + 2], nx = b.k[i * 3], ny = b.k[i * 3 + 1];
        var p = null;
        if (s >= DRAW_KPT_MIN && nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1 && inDrawBox(nx, ny, b)) p = [nx, ny];
        px.push(p);
      }
      stdCtx.lineWidth = Math.max(1.6, Math.min(w, h) * 0.0035);
      STD_EDGES.forEach(function (e, ei) {
        var a = px[e[0]], c = px[e[1]];
        if (!a || !c) return;
        stdCtx.strokeStyle = sideColor(STD_EDGE_SIDE[ei]);
        stdCtx.beginPath();
        stdCtx.moveTo(a[0] * w, a[1] * h);
        stdCtx.lineTo(c[0] * w, c[1] * h);
        stdCtx.stroke();
      });
      for (var q = 0; q < 17; q++) {
        var pt = px[q];
        if (!pt) continue;
        stdCtx.beginPath();
        stdCtx.arc(pt[0] * w, pt[1] * h, Math.max(2.2, Math.min(w, h) * 0.0055), 0, Math.PI * 2);
        stdCtx.fillStyle = sideColor(kptSide(q));
        stdCtx.fill();
        stdCtx.strokeStyle = 'rgba(255,255,255,.95)';
        stdCtx.lineWidth = 1;
        stdCtx.stroke();
      }
    });

    // V0.355 口部提示：标准动作播放器同样默认关闭，只在近景可信帧显示
    if (std.mouthOn) {
      var ms = mouthAtTime(std, stdVideo.currentTime);
      if (ms) drawMouthMarker(stdCtx, w, h, ms, res.srcW || 0);
    }
  }

  function drawOverlay() {
    var result = activeResult();
    if (!result || !overlayBox.w) return;
    var w = overlayBox.w;
    var h = overlayBox.h;
    ctx.clearRect(0, 0, w, h);
    if (videoEl.readyState < 2) return;

    var item = activeItem();
    var isBall = !!(item && item.sport);
    var showBoxes = !item || item.showBoxes !== false;
    var showBones = !item || item.showBones !== false;

    // 两个开关都关时只留原视频：水线/水面区域属于叠加绘制，一并隐藏
    // 球类没有水面判定，不绘制水线
    if (!isBall && (showBoxes || showBones)) drawWaterOverlay(w, h, result);

    if (!result.boxes) {
      // 旧版记录没有方框数据：不绘制任何叠加内容，也不借用旧骨骼
      drawAlertBadge(w, h);
      return;
    }

    var list = boxesAt(result, videoEl.currentTime);
    if (!list || !list.length) {
      if (showBoxes || showBones) {
        ctx.font = '600 ' + Math.max(11, Math.round(h * 0.035)) + 'px system-ui, -apple-system, sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,.88)';
        ctx.textBaseline = 'top';
        // V0.375：提醒标识占用左上角，提示文案改到右上角，避免两者重叠
        ctx.textAlign = 'right';
        ctx.fillText('该帧未检出人体', w - Math.max(8, w * 0.02), Math.max(8, h * 0.02));
        ctx.textAlign = 'left';
      }
      drawAlertBadge(w, h);
      return;
    }

    var lw = Math.max(2, Math.min(w, h) * 0.0048);
    ctx.lineJoin = 'miter';
    // V0.374：只画主目标一套骨骼；其余人体框照常绘制，避免出现第二套骨骼
    var primaryIdx = showBones ? primaryPersonIndex(list) : -1;
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      var x = b.x * w;
      var y = b.y * h;
      var bw = b.w * w;
      var bh = b.h * h;
      if (bw < 2 || bh < 2) continue;
      if (showBoxes) {
        // 白色衬边 + 蓝框：深水/浅水背景都能看清
        ctx.lineWidth = lw * 2.4;
        ctx.strokeStyle = 'rgba(255,255,255,.82)';
        ctx.strokeRect(x, y, bw, bh);
        ctx.lineWidth = lw;
        ctx.strokeStyle = '#325DE6';
        ctx.strokeRect(x, y, bw, bh);
      }
      if (showBones && b.k && i === primaryIdx) {
        var r = Math.max(2.5, Math.min(w, h) * 0.006);
        drawPersonBones(b.k, w, h, r, b);
      }
    }

    // 判定命中的错误红框：落在触发关节/身体区域，可多错叠加
    if (!isBall && (showBoxes || showBones)) drawErrorBoxes(w, h);

    // V0.355 口部提示：默认关闭；只用最近的真实推理帧，远机位/低分不显示
    if (!isBall && item && item.mouthOn) {
      var ms = mouthAtTime(item, videoEl.currentTime);
      if (ms) drawMouthMarker(ctx, w, h, ms, result.srcW || 0);
    }

    // 当前动作段标识（按泳姿取阶段集；画在左下角，便于对照画面；两个开关都关时随叠加一起隐藏）
    // 球类不做泳姿分段，跳过段标识与面板刷新
    if (!isBall) {
      if (showBoxes || showBones) drawPhaseChip(w, h);
      updatePhaseUI();
    }

    // 提醒标识最后画：压在方框之上，始终位于画面正中（球类无超时提醒）
    if (!isBall) drawAlertBadge(w, h);
  }

  var rafId = null;
  var lastTime = -1;
  // V0.374：记录叠加画布对应的视频显示尺寸与 DPR，变化时重排，避免坐标错位
  var lastVideoCW = 0, lastVideoCH = 0, lastVideoDPR = 0;
  /** 出现动画期间暂停也要继续重绘，否则停在首帧会看不到弹出过程 */
  function alertAnimating() {
    return alertBadge.on && performance.now() - alertBadge.since < 1000;
  }
  function loop() {
    rafId = requestAnimationFrame(loop);
    if (curTab === 'std' && !stdEditor.hidden) {
      if (stdVideo.readyState >= 2) {
        if (stdVideo.clientWidth !== stdLastCW || stdVideo.clientHeight !== stdLastCH) {
          stdLastCW = stdVideo.clientWidth; stdLastCH = stdVideo.clientHeight;
          layoutStdOverlay();
          stdLastTime = -1;
        }
        if (stdVideo.currentTime !== stdLastTime) {
          stdLastTime = stdVideo.currentTime;
          drawStdFrame();
        }
      }
      return;
    }
    if (player.hidden) return;
    // 视频显示区域（含 contain 黑边）或 DPR 变化时同步画布，保证归一化坐标落在画面内
    var cwNow = videoEl.clientWidth, chNow = videoEl.clientHeight;
    var dprNow = Math.min(window.devicePixelRatio || 1, 2);
    if (cwNow && chNow && (cwNow !== lastVideoCW || chNow !== lastVideoCH || dprNow !== lastVideoDPR)) {
      lastVideoCW = cwNow;
      lastVideoCH = chNow;
      lastVideoDPR = dprNow;
      layoutOverlay();
      lastTime = -1;
    }
    if (videoEl.readyState < 2) return;
    if (videoEl.currentTime !== lastTime || alertAnimating()) {
      lastTime = videoEl.currentTime;
      drawOverlay();
    }
  }
  loop();

  // ---------------------------------------------------------------- 事件
  function pickFiles(kind) {
    pendingKind = kind === 'std' ? 'std' : (kind === 'ball' ? 'ball' : 'judge');
    // 分类标记只在「待判视频 + 溺水分类页」下采集，其余入口一律为空（不写字段语义）
    var fp = (kind === 'judge' && curEntry === 'drown') ? drownFocusParts() : { cat: '', medium: '' };
    pendingDrownCat = fp.cat;
    pendingDrownMedium = fp.cat ? fp.medium : '';
    fileInput.value = '';
    fileInput.click();
  }

  uploadBtnEmpty.addEventListener('click', function () { pickFiles('judge'); });
  if (uploadBtnJudge2) uploadBtnJudge2.addEventListener('click', function () { pickFiles('judge'); });
  if ($('ballUpload')) $('ballUpload').addEventListener('click', function () { pickFiles('ball'); });
  if (ballList) {
    ballList.addEventListener('click', function (e) {
      var del = e.target.closest('[data-del-ball]');
      if (del) {
        e.stopPropagation();
        deleteBallItem(del.getAttribute('data-del-ball'));
        return;
      }
      // 与游泳列表一致：点卡片进入播放器，叠加方框与骨骼点
      var card = e.target.closest('.card');
      if (!card) return;
      var it = findBallItem(card.getAttribute('data-id'));
      if (it && it.status === 'ready') openPlayer(it.id);
      else if (it && it.status === 'failed' && it.failReason) {
        showBanner('该视频视觉识别失败：' + it.failReason + '，请换一段重传');
      }
    });
  }
  $('uploadBtnStd').addEventListener('click', function () { pickFiles('std'); });
  $('uploadBtnStd2').addEventListener('click', function () { pickFiles('std'); });
  $('backBtn').addEventListener('click', function () {
    closePlayer();
    render();
  });

  fileInput.addEventListener('change', function () {
    var files = Array.prototype.slice.call(fileInput.files || []);
    var kind = pendingKind;
    files.forEach(function (f) {
      if (kind === 'ball') addBallFile(f); else addFile(f, kind);
    });
  });

  judgeRunBtn.addEventListener('click', runJudge);

  // V0.376：溺水参照选择：记录参照 id / 文件名并显示「参照：xxx」，不触发判定、不改阈值
  stdPick.addEventListener('change', function () {
    var it = activeItem();
    if (!it || !isDrownRec(it)) return;
    var ref = items.filter(function (r) { return r.id === stdPick.value; })[0] || null;
    it.drownRefId = ref ? ref.id : '';
    it.drownRefName = ref ? ref.name : '';
    persist(it);
    setJudgeRefLine(ref ? ref.name : '');
  });

  // V0.376：下拉为空时，直接跳到「防溺水 → 正确视频 → 对应水上/水下视角」并打开上传
  if (judgeGoCorrect) {
    judgeGoCorrect.addEventListener('click', function () {
      var it = activeItem();
      if (!it || !isDrownRec(it)) return;
      var av2 = ensureAutoView(it);
      var vk = av2 && av2.key && !av2.unknown ? av2.key : (viewMeta(curJudgeView) ? curJudgeView : '');
      var medium = drownRefMediumOf(vk);
      if (!medium) return;
      drownFocus = 'correct:' + medium;
      navSrc = 'none';
      navSetOpen('drown', true);
      navSetOpen('drown:correct', true);
      if (curTab !== 'judge') setTab('judge');
      if (curEntry !== 'drown') switchStroke('drown');
      if (activeId) closePlayer();
      renderNav();
      render();
      pickFiles('judge');
    });
  }
  judgeList.addEventListener('click', function (e) {
    if (e.target.closest('.judge-rerun')) {
      runJudge();
      return;
    }
    var jump = e.target.closest('.coach-jump');
    if (jump) {
      var jt = Number(jump.getAttribute('data-t'));
      if (isFinite(jt)) seekToHitFrame(jt);
      return;
    }
    // V0.355 课评里的张口区间：点击跳到该段起点（不暂停、不改判定）
    var mouthChip = e.target.closest('.mouth-chip');
    if (mouthChip) {
      var mt = Number(mouthChip.getAttribute('data-mt'));
      if (isFinite(mt)) {
        videoEl.currentTime = mt;
        videoEl.play().catch(function () { /* noop */ });
      }
      return;
    }
    var seg = e.target.closest('.judge-seg');
    if (!seg) return;
    var t = Number(seg.getAttribute('data-t'));
    if (!isFinite(t)) return;
    // 点击命中段：暂停并精确对齐到判定帧，而不是边播边跳
    seekToHitFrame(t);
  });

  videoList.addEventListener('click', function (e) {
    var del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      deleteItem(del.getAttribute('data-del'));
      return;
    }
    var card = e.target.closest('.card');
    if (!card) return;
    var item = findJudgeItem(card.getAttribute('data-id'));
    if (item && item.status === 'ready') openPlayer(item.id);
  });

  stdList.addEventListener('click', function (e) {
    var del = e.target.closest('[data-delstd]');
    if (del) {
      e.stopPropagation();
      deleteStd(del.getAttribute('data-delstd'));
      return;
    }
    var card = e.target.closest('.card');
    if (!card) return;
    var std = findStd(card.getAttribute('data-id'));
    if (std && std.status === 'ready') openStdEditor(std.id);
    else if (std && std.status === 'failed') showBanner('该标准视频视觉识别失败：' + (std.failReason || '未知原因') + '，请换一段重传');
  });

  $('stdBack').addEventListener('click', function () {
    closeStdEditor();
    renderStdList();
  });

  stdPhaseRows.addEventListener('click', function (e) {
    var btn = e.target.closest('.std-take');
    if (!btn) return;
    var t = stdVideo.currentTime || 0;
    var key = btn.getAttribute('data-key');
    var end = btn.getAttribute('data-end') === '1';
    var input = stdPhaseRows.querySelector('.std-time-input[data-key="' + key + '"][data-end="' + (end ? 1 : 0) + '"]');
    if (input) input.value = t.toFixed(2);
    if (stdEdit && stdEdit.phases[key]) stdEdit.phases[key][end ? 'e' : 's'] = Number(t.toFixed(2));
    renderStdPhaseBar(findStd(activeStdId));
    stdSaveHint.textContent = '';
  });

  stdDrownRows.addEventListener('click', function (e) {
    var row = e.target.closest('.drown-row');
    if (!row) return;
    var idx = Number(row.getAttribute('data-i'));
    var ev = stdEdit && stdEdit.events ? stdEdit.events[idx] : null;
    if (!ev) return;
    var take = e.target.closest('[data-take]');
    if (take) {
      var t = Number((stdVideo.currentTime || 0).toFixed(2));
      var end = take.getAttribute('data-take') === 'e';
      ev[end ? 'e' : 's'] = t;
      var input = row.querySelector('.std-time-input[data-f="' + (end ? 'e' : 's') + '"]');
      if (input) input.value = t.toFixed(2);
      renderStdDrownBar(findStd(activeStdId));
      stdSaveHint.textContent = '';
      return;
    }
    if (e.target.closest('[data-drow-del]')) {
      stdEdit.events.splice(idx, 1);
      renderStdDrownRows();
      renderStdDrownBar(findStd(activeStdId));
      renderStdDrownSegList(findStd(activeStdId));
      stdSaveHint.textContent = '';
    }
  });

  stdDrownRows.addEventListener('input', function (e) {
    var row = e.target.closest('.drown-row');
    if (!row || !stdEdit || !stdEdit.events) return;
    var ev = stdEdit.events[Number(row.getAttribute('data-i'))];
    if (!ev) return;
    var f = e.target.getAttribute('data-f');
    if (f === 's' || f === 'e') {
      var v = e.target.value.trim();
      ev[f] = v === '' ? null : Number(v);
      renderStdDrownBar(findStd(activeStdId));
    } else if (f === 'state') {
      ev.state = e.target.value;
      renderStdDrownBar(findStd(activeStdId));
      renderStdDrownSegList(findStd(activeStdId));
    } else if (f === 'visibility' || f === 'confidence') {
      ev[f] = e.target.value;
      renderStdDrownSegList(findStd(activeStdId));
    }
  });

  stdDrownAddBtn.addEventListener('click', function () {
    if (!stdEdit || !stdEdit.events) return;
    stdEdit.events.push({ s: null, e: null, state: 'swim', visibility: DROWN_VISIBILITY[0], confidence: DROWN_CONFIDENCE[0] });
    renderStdDrownRows();
    renderStdDrownBar(findStd(activeStdId));
    renderStdDrownSegList(findStd(activeStdId));
  });

  stdSaveBtn.addEventListener('click', saveStd);

  stdPhaseRows.addEventListener('input', function (e) {
    var el = e.target.closest('.std-time-input');
    if (!el || !stdEdit || !stdEdit.phases) return;
    var key = el.getAttribute('data-key');
    if (!key) return;
    if (!stdEdit.phases[key]) stdEdit.phases[key] = { s: null, e: null };
    var v = el.value.trim();
    stdEdit.phases[key][el.getAttribute('data-end') === '1' ? 'e' : 's'] = v === '' ? null : Number(v);
    renderStdPhaseBar(findStd(activeStdId));
  });

  stdAutoFillBtn.addEventListener('click', function () {
    var std = findStd(activeStdId);
    if (!std || !std.result || isDrownRec(std) || !stdEdit || !stdEdit.groups) return;
    var st = strokeOf(std);
    if (st === 'fly') {
      stdSaveHint.textContent = '蝶泳暂无自动分段（V0.3 分段只覆盖蛙泳），请拖动进度条手动填写四段起止时间。';
      return;
    }
    stdEdit.phases = prefillStdPhases(std.result, st);
    stdEdit.groups[stdEdit.curGroup] = stdEdit.phases;
    renderStdRows();
    renderStdPhaseBar(std);
    stdSaveHint.textContent = stdEdit.groups.length > 1
      ? '已按 V0.3 自动分段重填第 ' + (stdEdit.curGroup + 1) + ' 组，请核对画面后保存。'
      : '已按 V0.3 自动分段重填，请核对画面后保存。';
  });

  stdGroupTabs.addEventListener('click', function (e) {
    var b = e.target.closest('[data-g]');
    if (!b || !stdEdit || !stdEdit.groups) return;
    syncStdInputs();
    setStdGroup(Number(b.getAttribute('data-g')));
    renderStdGroupTabs();
    renderStdRows();
    renderStdPhaseBar(findStd(activeStdId));
    renderStdSegList(findStd(activeStdId));
    stdSaveHint.textContent = '';
  });

  stdGroupAddBtn.addEventListener('click', function () {
    var std = findStd(activeStdId);
    if (!std || isDrownRec(std) || !stdEdit || !stdEdit.groups) return;
    syncStdInputs();
    stdEdit.groups.push(copyPhaseTimes(null, strokeOf(std)));
    setStdGroup(stdEdit.groups.length - 1);
    renderStdGroupTabs();
    renderStdRows();
    renderStdPhaseBar(std);
    renderStdSegList(std);
    stdSaveHint.textContent = '已新增第 ' + (stdEdit.curGroup + 1) + ' 组：拖到该循环的动作边界取起点 / 终点，或点「按自动分段重填」。';
  });

  stdGroupDelBtn.addEventListener('click', function () {
    var std = findStd(activeStdId);
    if (!std || isDrownRec(std) || !stdEdit || !stdEdit.groups) return;
    if (stdEdit.groups.length <= 1) {
      stdSaveHint.textContent = '至少保留 1 组阶段。';
      return;
    }
    syncStdInputs();
    var idx = stdEdit.curGroup;
    var stKey = strokeOf(std);
    stdEdit.groups.splice(idx, 1);
    setStdGroup(Math.min(idx, stdEdit.groups.length - 1));
    // 删除会改变第 1 组：立即写回并按新的第 1 组重算标定
    var groups = stdEdit.groups.map(function (p) { return copyPhaseTimes(p, stKey); });
    std.phaseGroups = groups;
    std.phasesAnnot = groups[0];
    if (phasesComplete(groups[0], stKey)) {
      std.stdCalib = computeStdCalib(std);
    } else {
      std.stdCalib = null;
    }
    std.savedAt = Date.now();
    persist(std);
    renderStdGroupTabs();
    renderStdRows();
    renderStdPhaseBar(std);
    renderStdSegList(std);
    renderStdCalibNote(std);
    if (activeStdId === std.id) showTracePanel(stdTracePanel, std, true);
    if (idx === 0) {
      stdSaveHint.textContent = std.stdCalib && std.stdCalib.ok
        ? '已删除第 1 组：原第 2 组成为第 1 组，标定已按新第 1 组重算并入库。'
        : '已删除第 1 组：原第 2 组成为第 1 组；它尚未填完四段，标定暂不可用，保存后重算。';
    } else {
      stdSaveHint.textContent = '已删除第 ' + (idx + 1) + ' 组；标定仍按第 1 组，未变更。';
    }
  });

  stdViewMode.addEventListener('change', function () {
    if (!stdEdit) return;
    var key = viewMeta(stdViewMode.value) ? stdViewMode.value : VIEW_DEFAULT;
    stdEdit.viewKey = key;
    stdEdit.viewMode = viewModeOfKey(key);
  });

  stdPhaseBar.addEventListener('click', function (e) {
    var seg = e.target.closest('[data-t]');
    if (!seg) return;
    stdVideo.currentTime = Number(seg.getAttribute('data-t')) + 0.01;
  });
  stdSegList.addEventListener('click', function (e) {
    var row = e.target.closest('[data-std-t]');
    if (!row) return;
    stdVideo.currentTime = Number(row.getAttribute('data-std-t')) + 0.01;
  });

  // V0.355 标准动作播放器的口部提示开关（默认关闭）
  if (stdSwMouth) {
    stdSwMouth.addEventListener('change', function () {
      var std = findStd(activeStdId);
      if (!std) return;
      std.mouthOn = !!stdSwMouth.checked;
      renderStdMouthPanel(std);
      drawStdFrame();
    });
  }
  if (stdMouthTrack) {
    stdMouthTrack.addEventListener('click', function (e) {
      var seg = e.target.closest('[data-mt]');
      if (!seg) return;
      var t = Number(seg.getAttribute('data-mt'));
      if (!isFinite(t)) return;
      stdVideo.currentTime = t;
      stdVideo.play().catch(function () { /* noop */ });
    });
  }

  stdVideo.addEventListener('loadedmetadata', function () {
    layoutStdOverlay();
    drawStdFrame();
  });
  stdVideo.addEventListener('seeked', function () { layoutStdOverlay(); drawStdFrame(); });
  stdVideo.addEventListener('timeupdate', function () {
    var std = findStd(activeStdId);
    if (!std) return;
    var t = stdVideo.currentTime;
    if (isDrownRec(std)) {
      var evs = (stdEdit && stdEdit.events) || [];
      var curEv = null;
      for (var ei = 0; ei < evs.length; ei++) {
        var ev = evs[ei];
        if (ev.s != null && ev.e != null && t >= ev.s && t <= ev.e) { curEv = ev; break; }
      }
      stdPhaseCur.textContent = curEv ? '当前：' + drownStateMeta(curEv.state).name
        : (evs.length ? evs.length + ' 段' : '未标注');
      return;
    }
    var name = '未标注';
    var psNow = phasesOf(strokeOf(std));
    var groupsNow = (stdEdit && stdEdit.groups) || (stdEdit && stdEdit.phases ? [stdEdit.phases] : []);
    for (var g = 0; g < groupsNow.length && name === '未标注'; g++) {
      for (var i = 0; i < psNow.length; i++) {
        var v = groupsNow[g][psNow[i].key];
        if (v && v.s != null && v.e != null && t >= v.s && t <= v.e) {
          name = (groupsNow.length > 1 ? '第 ' + (g + 1) + ' 组 · ' : '') + psNow[i].name;
          break;
        }
      }
    }
    stdPhaseCur.textContent = name === '未标注' ? name : '当前：' + name;
  });

  function addFile(file, kind) {
    if (file.size > VIDEO_MAX_BYTES) {
      showBanner('视频超过 ' + VIDEO_MAX_MB + 'MB（当前 ' + Math.round(file.size / 1048576) + 'MB），请压缩后再上传。');
      return;
    }
    var isStd = kind === 'std';
    var isVideo = file.type.indexOf('video') === 0 || /\.(mp4|mov|m4v|webm|ogv)$/i.test(file.name);
    var item = {
      id: uid(),
      kind: isStd ? 'std' : 'judge',
      name: file.name,
      size: file.size,
      file: file,
      url: URL.createObjectURL(file),
      createdAt: Date.now(),
      status: 'queued',
      progress: 0,
      stroke: curEntry === 'drown' ? '' : curEntry,
      scene: curEntry === 'drown' ? 'drown' : '',
      // V0.371：分类入库标记，只给「正确/错误视频 × 水上/水下视角」下的待判视频打标
      drownCat: (!isStd && curEntry === 'drown') ? pendingDrownCat : '',
      drownMedium: (!isStd && curEntry === 'drown') ? pendingDrownMedium : '',
      // V0.398 / V0.399：按当前入口入库（标准动作 / 待判视频各自有 train、ref 两个集合）
      lib: isStd ? curStdLib() : curJudgeLib(),
      legacyStroke: false,
      thumb: '',
      duration: 0,
      result: null,
      failReason: '',
      // 标准动作按当前视角页签入库（V0.295 起溺水同样按 8 视角入库）；待判视频不选视角，留空由系统自动判定
      viewMode: isStd ? viewModeOfKey(stdViewSel) : 'side',
      viewKey: isStd ? stdViewSel : '',
      autoView: null,
      phasesAnnot: null,
      phaseGroups: null,
      drownAnnot: null,
      annotated: false,
      savedAt: 0,
      stdCalib: null,
      judge: null
    };
    if (isStd) stdArrFor(item.lib).unshift(item); else judgeArrFor(item.lib).unshift(item);
    render();
    if (!isVideo) {
      item.status = 'failed';
      item.failReason = '非视频文件';
      render();
      return;
    }
    enqueue(item);
  }

  function deleteItem(id) {
    // V0.399：只在条目所属的那个集合里删（培训 → 待判视频 / 裁判辅助 → 犯规动作）
    var item = findJudgeItem(id);
    if (!item) return;
    var arr = judgeArrFor(item.lib);
    var idx = arr.indexOf(item);
    if (idx < 0) return;
    arr.splice(idx, 1);
    try { URL.revokeObjectURL(item.url); } catch (e) { /* noop */ }
    removePersisted(id, 'judge', item.lib);
    removeTracePersisted(id);
    if (activeId === id) closePlayer();
    render();
  }

  function deleteStd(id) {
    // V0.398：只在条目所属的那个集合里删，另一个入口的同名/同视角视频不受影响
    var arr = stdArrFor((findStd(id) || {}).lib);
    var idx = arr.findIndex(function (v) { return v.id === id; });
    if (idx < 0) return;
    var std = arr[idx];
    arr.splice(idx, 1);
    try { URL.revokeObjectURL(std.url); } catch (e) { /* noop */ }
    removePersisted(id, 'std', std.lib);
    removeTracePersisted(id);
    if (activeStdId === id) closeStdEditor();
    render();
  }

  // 播放器加载兜底：缓存失效、格式不支持、解码失败都只会表现为黑屏，必须显性告知原因
  var openPlayerGuard = 0;
  videoEl.addEventListener('error', function () {
    if (!activeId) return;
    clearTimeout(openPlayerGuard);
    var code = videoEl.error ? videoEl.error.code : 0;
    var msg = code === 4
      ? '视频无法加载：本地缓存已失效，或该视频格式不受当前浏览器支持。请删除该条后重新上传（建议 H.264 / MP4）'
      : code === 3 ? '视频解码失败，请改用桌面版 Chrome / Edge，或重新上传'
        : '视频加载失败，请删除该条后重新上传';
    playerHint.textContent = '⚠ ' + msg;
    playerHint.classList.add('is-warn');
  });

  videoEl.addEventListener('loadedmetadata', function () {
    clearTimeout(openPlayerGuard);
    layoutOverlay();
    drawOverlay();
  });
  videoEl.addEventListener('resize', function () {
    layoutOverlay();
    drawOverlay();
  });
  videoEl.addEventListener('seeked', function () {
    pauseSnapLock = false;
    drawOverlay();
  });
  videoEl.addEventListener('play', drawOverlay);
  videoEl.addEventListener('pause', function () {
    // 手动暂停落在红框显示窗口内时，自动对齐到该段的判定帧；
    // 程序性跳帧（定位按钮）由 pauseSnapLock 抑制，避免相互抢时间点。
    if (!pauseSnapLock) snapPausedToHit();
    drawOverlay();
  });

  wtTrack.addEventListener('click', function (e) {
    var el = e.target;
    while (el && el !== wtTrack && !el.getAttribute('data-t')) el = el.parentNode;
    if (!el || el === wtTrack) return;
    var t = Number(el.getAttribute('data-t'));
    if (!isFinite(t)) return;
    videoEl.currentTime = t;
    videoEl.play().catch(function () { /* noop */ });
  });


  window.addEventListener('resize', function () {
    if (!player.hidden) {
      layoutOverlay();
      drawOverlay();
    }
    if (!stdEditor.hidden) {
      layoutStdOverlay();
      drawStdFrame();
    }
  });
  document.addEventListener('fullscreenchange', function () {
    setTimeout(function () {
      if (!player.hidden) {
        layoutOverlay();
        drawOverlay();
      }
    }, 60);
  });

  // ---------------------------------------------------------------- 启动
  // 诊断钩子仅 ?diag=1 暴露，用于自动化验证判定链路，不在正常页面暴露
  if (new URLSearchParams(location.search).get('diag') === '1') {
    window.__v04 = {
      items: items,
      refItems: refItems,
      refMigrateResult: function () { return refMigrateResult; },
      standards: standards,
      refStandards: refStandards,
      judgeVideo: judgeVideo,
      judgeFlyVideo: judgeFlyVideo,
      judgeSixVideo: judgeSixVideo,
      coachAI: window.COACH_AI,
      buildSixPhases: buildSixPhases,
      buildFlyPhases: buildFlyPhases,
      deriveThresholds: deriveThresholds,
      deriveFlyThresholds: deriveFlyThresholds,
      deriveSixThresholds: deriveSixThresholds,
      computeSixStdCalib: computeSixStdCalib,
      phasesOf: phasesOf,
      SIX_CFG: SIX_CFG,
      computeMetrics: computeMetrics,
      phaseChipInfo: phaseChipInfo,
      traceSegments: traceSegments,
      drawErrorBoxes: drawErrorBoxes,
      errorNameOf: errorNameOf,
      openPlayer: openPlayer,
      backendInfo: backendInfo,
      planBackend: planBackend,
      renderJudgePanel: renderJudgePanel,
      renderJudgeResult: renderJudgeResult,
      setActive: function (id) { activeId = id; },
      setStroke: function (k) { switchStroke(k); },
      getStroke: function () { return curEntry; },
      setEntry: function (k) { switchStroke(k); },
      getEntry: function () { return curEntry; },
      entries: ENTRIES,
      runDrownJudge: runDrownJudge,
      render: render,
      classifyView: classifyView,
      viewKeyOf: viewKeyOf,
      viewClassOf: viewClassOf,
      views: VIEWS,
      ruleViews: RULE_VIEWS,
      ruleViewAllows: ruleViewAllows,
      breastThresholdCfg: function () {
        return { ok: !!BREAST_CFG_TH.ok, cfg: BREAST_CFG_TH.cfg, tableOk: !!PHASE_CFG.strokes.breast.ok, sig: PHASE_CFG.sig };
      },
      judgeViewOfItem: judgeViewOfItem,
      judgeDiag: function (item) {
        var it = item || activeItem();
        if (!it) return null;
        var av = ensureAutoView(it);
        var stKey = strokeOf(it);
        var autoKey = av && av.key && !av.unknown ? av.key : '';
        return {
          id: it.id, status: it.status, stroke: stKey, autoView: av, autoKey: autoKey,
          tabView: curJudgeView, census: judgeStdCensus(stKey, autoKey),
          disabled: !!(judgeRunBtn && judgeRunBtn.disabled),
          badge: judgeBadge ? judgeBadge.textContent : '',
          phaseSrc: it.judge ? it.judge.phaseSrc || '' : '',
          phaseReason: it.judge ? it.judge.phaseReason || '' : '',
          hitCount: it.judge && it.judge.hits ? it.judge.hits.length : 0,
          hitMaxDur: it.judge && it.judge.hits && it.judge.hits.length
            ? Math.max.apply(null, it.judge.hits.map(function (h) { return h.endT - h.startT; })) : 0,
          hint: judgeHint ? judgeHint.textContent : '',
          notice: judgeNotice && !judgeNotice.hidden ? judgeNotice.textContent.trim() : ''
        };
      },
      getJudgeView: function () { return curJudgeView; },
      setJudgeView: function (k) {
        if (k === 'unknown' || viewMeta(k)) {
          curJudgeView = k;
          judgeViewAuto = false;
          judgeViewByEntry[curEntry] = k;
          saveJudgeViewMap(judgeViewByEntry);
        }
        render();
      },
      setStdView: function (k) {
        stdViewSel = viewMeta(k) ? k : VIEW_DEFAULT;
        stdViewByStroke[curEntry] = stdViewSel;
        saveStdViewMap(stdViewByStroke);
        renderStdList();
      },
      getStdView: function () { return stdViewSel; },
      kptTotal: KPT_TOTAL,
      faceKeep: FACE_KEEP_IBUG.slice(),
      trimKpts: trimKpts,
      normalizeKpts: normalizeKpts,
      facePtCount: facePtCount,
      mouthSample: mouthSample,
      mouthTrackOf: mouthTrackOf,
      mouthAtTime: mouthAtTime,
      renderMouthPanel: renderMouthPanel,
      renderMouthHint: renderMouthHint,
      engineRef: function () { return engine; },
      ensureEngine: function () { return ensureEngine(); }
    };
  }

  // 大模型设置：入口常驻工具条；未配置时不影响任何判定逻辑
  initCoachAIUI();

  // 阶段配置表先读：名称/阈值在任何列表或标注渲染之前生效；失败只在提示条点名，不影响启动
  bindPhaseCfgReload();
  // 启动时先恢复本机覆写（IndexedDB），再按“覆写优先”读取五张表
  phaseOverrideLoad().catch(function (e) {
    console.warn('[本机覆写读取失败·继续站点副本]', e && e.message);
  }).then(function () {
    return loadPhaseConfig({});
  }).catch(function (e) {
    console.warn('[阶段配置加载失败·已忽略]', e && e.message);
  });

  // V0.359：上次停留在「进度比对」时，刷新后仍停在该页（其余页签行为不变）
  curTab = restoreProgressTab() || curTab;

  // 只做“恢复 + 渲染”，绝不在启动时自动重跑识别：
  // 旧记录的重新识别会长时间占住串行队列，导致新上传的视频一直停在 0%
  // V0.399：先做一次性迁移（把待判视频复制一份到犯规动作侧），再恢复两个集合
  migrateRefVideos()
    .then(function (m) {
      refMigrateResult = m;
      if (m && m.copied) console.info('[犯规动作侧迁移] 已复制 ' + m.copied + ' 条待判视频');
      return restore();
    })
    .then(function () { return restoreStandards(); })
    .then(function () { return restoreBall(); })
    .then(function () {
      try { render(); } catch (e) { console.warn('[列表渲染失败·已忽略]', e && e.message); }
    })
    .catch(function (e) {
      console.warn('[恢复失败·已忽略]', e && e.message);
      try { render(); } catch (e2) { /* noop */ }
    });
})();
