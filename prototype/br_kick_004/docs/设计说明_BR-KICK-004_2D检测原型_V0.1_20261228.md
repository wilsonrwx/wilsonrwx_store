# BR-KICK-004 蛙泳腿后附加蝶泳腿 · 2D 检测原型设计说明（V0.1）

> **已废止（2026-12-28）**：规则卡 V0.1 / 规则定义表 / 配置表 V0.376 已同步，本版中「参考文档缺失、口径为假设、视角自拟、字段命名」等部分已被 [V0.2 设计说明](设计说明_BR-KICK-004_2D检测原型_V0.2_20261228.md) 取代。保留本文件仅作差异对照，**不要按本版口径实现或引用**。

- 规则 ID：`BR-KICK-004`
- 版本：V0.1 / 2026-12-28
- 状态：草案（可运行原型，未接前端，**未用真实比赛数据验证**）
- 适用：8 视角下的 2D 关键点序列；纯 JS，无第三方依赖
- 交付人：AI 算法工程师
- 目录：`prototype/br_kick_004/`

---

## 0. 一句话结论

在 2D 关键点上，用「相位门控 + 踝相对髋的体轴法向位移振荡 + 膝角/膝外展/双腿同步性」可以把「蹬夹后滑行段里的蝶泳腿」当作**动作模式**检出并计数；出发/转身窗口按 context 允许 1 次。原型在 6 组合成序列 + 3 项适配检查上跑通，但这只证明实现自洽，**不代表真实召回率或误报率**，所有阈值都是建议初值。

---

## 1. 依据与假设（重要）

### 1.1 参考文档可用性

任务指定的两份依据在本仓库中**不存在**：

- `docs/蛙泳三条犯规规则卡与标注规范_V0.1_20261228_草案.md`
- `docs/rules/蛙泳规则定义表_V0.1_20261228_草案.xlsx`

本任务开始时仓库只有 `README.md`（`git ls-tree -r origin/main` 仅 1 个文件），`docs/` 与 `docs/rules/` 均未创建，工作区与 `/workspace/.uploads`、`/data/user/resources` 也没有这两份文件。因此本原型**没有直接引用规则卡原文与规则定义表字段**。

### 1.2 本原型采用的规则口径（待规则与数据工程师确认）

依据任务描述与公开竞赛规则中蛙泳的通行口径，按以下理解实现：

1. 一个完整蛙泳动作周期只允许一次蛙泳蹬腿；蹬夹结束后的滑行段不得再出现蝶泳腿（打腿方向为躯干法向的同步鞭打）。
2. 出发后与每次转身后、**第一次蛙泳蹬腿之前**，允许一次蝶泳腿；该次不得判违规。
3. 该次允许只对「尚未发生本次蛙泳蹬腿」的窗口生效；蹬腿之后的滑行段一律按 0 次允许处理。
4. 本规则判定对象是动作模式与次数，不是关节角测量值；输出事件与证据帧，不输出评分，不替代裁判。

> 待确认项：条款号与措辞、允许次数的表述（「一次蝶泳腿」还是「一次打腿」）、是否对终点触壁前另有例外、与 BR-KICK-001/002/003 的互斥关系。这些属于规则口径，本 Agent 不改，只按参数实现。

### 1.3 没有做的事

- 没有使用任何真实比赛/训练视频；没有真实 PCK、召回、误报数据。
- 没有改规则阈值表、没有改判罚口径、没有改 DEMO 的规则矩阵。
- 没有接前端、没有新增模型、没有改 IndexedDB 布局。

---

## 2. 规则语义与判定逻辑

对每个「滑行窗口」统计可接受的蝶泳腿脉冲数 `dk_count`：

| 窗口相对蛙泳蹬腿的位置 | context = swim | context = start | context = turn |
|---|---|---|---|
| 蹬腿之后（`after-kick`） | 允许 0 | 允许 0 | 允许 0 |
| 第一次蹬腿之前（`before-first-kick`） | 允许 0 | 允许 1 | 允许 1 |

`dk_count > allowed` 时输出事件（一个窗口一个事件，携带该窗口内全部脉冲）；否则返回空数组。

允许次数来自 `thresholds.allowedDk`，是**参数**，不在代码里写死；改口径只改参数。

---

## 3. 交付物

```
prototype/br_kick_004/
├─ package.json                      # type: module，npm test
├─ src/
│  ├─ br-kick-004.mjs                # 主检测器：相位门控、脉冲判定、事件输出
│  ├─ features.mjs                   # 逐帧特征序列（体轴、膝角、踝位移、膝外展、同步性）
│  ├─ keypoints.mjs                  # 关键点归一（COCO-17 命名/数组/133 点 Float32Array）
│  ├─ thresholds.mjs                 # 阈值表 + 深合并 + 视角能力表
│  └─ demo-adapter.mjs               # DEMO result → 本模块输入；事件 → DEMO hits
├─ test/
│  ├─ synthetic.mjs                  # 合成骨架生成器（确定性种子）
│  └─ run-tests.mjs                  # 测试入口，无第三方依赖
└─ docs/
   └─ 设计说明_BR-KICK-004_2D检测原型_V0.1_20261228.md
```

运行：

```bash
cd prototype/br_kick_004
npm test          # 等价于 node test/run-tests.mjs
```

---

## 4. 输入接口（v1）

```js
detectBRKICK004({
  frames: [
    {
      t: 1.233,                       // 秒；缺省用帧序号 / fpsFallback
      view: 'above-oblique',          // 8 视角键之一
      points: {                       // 三种写法任选
        left_shoulder: { x, y, score },
        right_shoulder:{ x, y, score },
        left_hip:      { x, y, score },
        right_hip:     { x, y, score },
        left_knee:     { x, y, score },
        right_knee:    { x, y, score },
        left_ankle:    { x, y, score },
        right_ankle:   { x, y, score }
      }
    }
  ],
  phases: [                           // 阶段序列；至少要有 glide 或 kick
    { phase: 'entry', startT: 0, endT: 0.45 },
    { phase: 'kick',  startT: 1.65, endT: 2.55 },
    { phase: 'glide', startT: 2.55, endT: 3.95 }
  ],
  context: 'swim',                    // swim | start | turn
  contextWindows: [                   // 可选：局部覆盖全局 context
    { context: 'start', startFrame: 0, endFrame: 48 }
  ],
  thresholds: {                       // 可选：深合并覆盖任意阈值
    pulse: { minAnkleTransverseAmp: 0.32 }
  }
})
```

### 4.1 关键点写法

1. 扁平三元组数组：`[x,y,score, x,y,score, ...]`，前 17 组按 COCO-17 顺序；`Float32Array` 同样支持（DEMO 的 133 点直接前 17 组可用）。
2. 对象数组：`[{x,y,score}, ...]` 或 `[{name,x,y,score}, ...]`。
3. 命名对象：`left_hip` / `hipL` / `左髋` 等别名均可。

坐标单位不限（归一化 0~1 或像素均可），所有特征都除以当帧躯干长，与绝对尺度无关。**但 x/y 必须同尺度**：DEMO 存的是 0~1 归一化坐标，x 需按 `srcW/srcH` 做长宽比校正后再送入（适配层已处理），否则角度与法向位移会被拉伸。

### 4.2 阶段序列

- `phase` 接受 `entry / out / in / kick / glide`、数字 `1~4`、以及中文 `入水与前伸 / 抱水与推水 / 收手收腿 / 蹬夹与滑行 / 滑行 / 蹬夹`。
- 起止支持 `startFrame/endFrame`、`startT/endT`、`s/e`、`from/to`。
- **滑行窗口**优先取显式 `glide` 段；没有 `glide` 时，用 `kick` 段结束 + `windowMarginSec` 到下一阶段起点作为滑行窗口，并在无可窗口时给出告警。
- 只有 `kick` 而没有 `glide`（例如 DEMO 的第 4 段「蹬夹与滑行」整体）时，不会把整段蹬夹当滑行段，直接不出结论。

### 4.3 context

- `swim`：途中游（默认）。
- `start`：出发。
- `turn`：转身。
- 非法值按 `swim` 处理并告警。
- `contextWindows` 用重叠帧数最多的那个覆盖全局 context。

---

## 5. 输出接口（v1）

无事件返回 `[]`。有事件时每个滑行窗口一条：

```json
{
  "ruleId": "BR-KICK-004",
  "ruleName": "蛙泳腿后附加蝶泳腿",
  "ruleVersion": "V0.1",
  "context": "swim",
  "startFrame": 48,
  "endFrame": 81,
  "startT": 1.6,
  "endT": 2.7,
  "timecode": "00:00:01.600 - 00:00:02.700",
  "dk_count": 2,
  "allowed_dk": 0,
  "confidence": 0.624,
  "confidenceNote": "启发式打分，未经真实数据校准，不是概率；仅用于排序与人工复核优先级",
  "lowConfidence": false,
  "evidenceFrames": [55, 76],
  "evidence": [
    { "frame": 55, "t": 1.833, "timecode": "00:00:01.833", "role": "dk-peak", "confidence": 0.591 },
    { "frame": 76, "t": 2.533, "timecode": "00:00:02.533", "role": "dk-peak", "confidence": 0.624 }
  ],
  "reason": "途中游滑行段（第 48-81 帧）检出 2 次蝶泳腿，本 context 允许 0 次；踝相对髋垂直位移峰峰值 0.427 躯干长；膝角摆幅 25.9°；膝外展 0.292 躯干长；双腿同步性 1",
  "view": "above-oblique",
  "features": {
    "ankleTransverseAmp": 0.427,
    "kneeAngleSwingDeg": 25.9,
    "kneeAbduction": 0.292,
    "legSync": 1,
    "axialShare": 0.401,
    "validFrameRatio": 1,
    "meanPointScore": 0.94
  },
  "window": { "index": 0, "startFrame": 39, "endFrame": 102, "relation": "after-kick" },
  "pulses": [ { "startFrame": 48, "peakFrame": 55, "endFrame": 60, "...": "..." } ],
  "thresholds": { "version": "V0.1", "status": "suggested-initial-unverified", "pulse": { "...": "..." } },
  "thresholdMeta": { "label": "建议初值、未经真实数据验证", "calibrated": false, "dataBasis": "none" },
  "unverified": true
}
```

字段说明：

| 字段 | 含义 |
|---|---|
| `startFrame/endFrame`、`startT/endT`、`timecode` | 违规段起止（首个脉冲起点到末个脉冲终点） |
| `dk_count` | 该窗口可接受的蝶泳腿次数 |
| `allowed_dk` | 本 context / 本窗口允许次数 |
| `confidence` | 启发式 0~1，不是概率；低置信仍出事件并置 `lowConfidence` |
| `evidenceFrames` | 每个脉冲的峰值帧（最多 `maxEvidenceFrames` 个） |
| `reason` | 中文命中原因，含特征数值 |
| `window` | 事件所在滑行窗口与相位关系 |

另有 `analyzeBRKICK004(input)` 返回 `{ events, windows, warnings, meta }`，`windows` 里每个窗口都有 `dkCount / allowedDk / rejectedCount / rejectedSamples / diagnostics`，用于调参与人工抽检；`meta` 含 `thresholdStatus / calibrated / validFrameRatio / views`。

---

## 6. 算法流程

```
frames ──► 关键点归一（COCO-17）──► 逐帧体轴与特征
                                      │
                                      ├─ 无效帧：躯干/双踝缺失 → NaN
                                      ▼
                          短缺口线性插值（≤ maxGapFrames）
                                      ▼
                          中值滤波（smoothMedianFrames）
                                      ▼
phases ──► 滑行窗口（glide 或 kick 尾部 + margin）
                                      ▼
                    窗口质量闸门（有效帧占比、视角能力）
                                      ▼
                基线 = 腿伸直帧（膝角 ≥ 165°）的踝法向位移中位数
                                      ▼
            偏离基线的显著峰（≥ 0.5×振幅阈值）──► 时间非极大值抑制
                                      ▼
        每个峰：向两侧走到「回落基线」定脉冲区间 ──► 振幅/时长
                                      ▼
        五道特征闸门：膝角摆幅 / 膝外展 / 双腿同步性 / 轴向占比 / 有效帧
                                      ▼
                     dk_count，与 allowed 比较 ──► 事件数组
```

关键实现点：

1. **相位门控先于特征**：没有可用滑行窗口就不做判定，避免把蹬夹本身的屈膝当成蝶泳腿。
2. **基线不能用整窗中位数**：连续两次打腿可能占窗口一半以上，会把基线抬到脉冲中间；改用「腿伸直帧」的踝法向位移中位数，帧数不足时回退到 20 分位。
3. **按峰计数而不是按拐点配对**：一个显著偏离基线的峰就是一次打腿，向两侧走到回落到基线确定区间；这样相邻两次打腿不会因为共用半周期被合并或重复计数。
4. **保守优先**：有效帧不足、视角不支持、缺膝外展测量时不出结论，并写进 `windows[].diagnostics`，而不是猜一个结果。

---

## 7. 特征定义

记当帧肩中点 `S`、髋中点 `H`、躯干长 `L = |S − H|`，体轴 `u = (S − H)/L`，图像平面法向 `n = rot90(u)` 且取 `n.y ≥ 0`（图像向下为正）。某点 `P` 的两个分量：

```
法向（垂直）分量  A(P) = ((P − H) · n) / L
轴向分量          X(P) = ((P − H) · u) / L
```

| 特征 | 定义 | 用途 | 2D 可见性 |
|---|---|---|---|
| 髋膝踝相对角 `kneeAngle` | `∠(H, K, A)`，左右取均值 | 打腿的屈膝—伸膝摆幅 | 各视角均可，侧视最稳 |
| 踝相对髋垂直位移 `ankleTransverse` | `A(踝)`，左右均值 | 蝶泳腿的核心信号（法向鞭打） | 斜侧/正前可用；正顶/正底沿光轴不可用 |
| 双腿同步性 `legSync` | 去均值后 `1 − Σ|dL−dR| / Σ(|dL|+|dR|)` | 排除交替打腿/单腿动作 | 需要左右腿都能分开 |
| 膝外展 `kneeAbduction` | `|(K_L − K_R) · n| / L` | 区分蛙泳蹬夹（膝外开）与蝶泳腿（膝并拢） | 纯侧视左右膝重叠时不可测 |
| 轴向占比 `axialShare` | `(max X − min X) / (振幅 + max X − min X)` | 排除以「收腿/后蹬」为主的蛙泳动作 | 各视角可用 |

补充说明：

- 单位统一为「躯干长」，与像素尺度、人的远近无关。
- 膝外展用躯干长归一，不用髋宽：髋宽在侧视会退化到接近 0，比躯干长更不稳。
- `legSync` 里的去均值是逐窗口做的，所以恒定的左右横向偏移（外展的静态部分）不会压低同步性；外展随时间变化时才会压低，这与「外展大 = 蛙泳腿」的判据方向一致，不冲突。
- `ankleTransverse` 的符号依赖机位朝向；本规则只用振幅与差值，对整体符号不敏感；若后续要做「向下打腿方向」的语义，需要标定机位翻转。

---

## 8. 阈值表（全部为建议初值，未经真实数据验证）

所有值在 `src/thresholds.mjs` 的 `DEFAULT_THRESHOLDS`，通过 `input.thresholds` 深合并覆盖；未知键会告警并忽略，不会被静默接受；注入数值不会把 `_meta.calibrated` 自动变成 true。

| 键 | 默认值 | 含义 |
|---|---|---|
| `fpsFallback` | 30 | 帧无时间戳时的兜底帧率 |
| `minPointScore` | 0.3 | 单点置信度下限 |
| `minValidFrameRatio` | 0.6 | 窗口有效帧占比下限 |
| `maxGapFrames` | 6 | 允许线性插值的最大连续缺帧 |
| `minWindowSec` | 0.3 | 滑行窗口最短时长 |
| `windowMarginSec` | 0.08 | 由 kick 推导滑行窗口时的起点余量（显式 glide 段不使用） |
| `smoothMedianFrames` | 5 | 中值平滑窗口 |
| `maxEvidenceFrames` | 4 | 事件最多证据峰 |
| `allowedDk.swim` | 0 | 途中游允许次数 |
| `allowedDk.start` | 1 | 出发允许次数 |
| `allowedDk.turn` | 1 | 转身允许次数 |
| `pulse.minDurationSec` | 0.18 | 单次打腿最短时长 |
| `pulse.maxDurationSec` | 0.8 | 单次打腿最长时长 |
| `pulse.minAnkleTransverseAmp` | 0.35 | 踝法向位移峰峰值下限（躯干长） |
| `pulse.minKneeAngleSwingDeg` | 18 | 脉冲内膝角摆幅下限 |
| `pulse.maxKneeAbduction` | 0.45 | 膝外展上限（躯干长） |
| `pulse.minLegSync` | 0.65 | 双腿同步性下限 |
| `pulse.maxAxialShare` | 0.6 | 踝位移中轴向占比上限 |
| `pulse.straightKneeMinDeg` | 165 | 估计基线时的「腿伸直」膝角 |
| `pulse.maxPulsesPerWindow` | 6 | 单窗口计数上限（防抖） |
| `pulse.overlapIoU` | 0.5 | 脉冲去重的时间重叠阈值 |
| `confidence.min` | 0.5 | 低于此值标记 lowConfidence |
| `viewOverrides` | `{}` | 按视角覆盖任意阈值 |

视角能力表（`thresholds.views`）：

| 视角 | supported | 置信因子 | 说明 |
|---|---|---|---|
| above-oblique | ✅ | 0.90 | 法向鞭打与膝外展都可部分观测，首选 |
| above-front / above-back | ✅ | 0.75 | 垂直振幅沿视线压缩，振幅需按视角单独标定 |
| above-top | ❌ | 0.30 | 打腿接近光轴，2D 不可观测，不出结论 |
| under-oblique | ✅ | 0.80 | 折射与气泡放大抖动，需按水下单独标定 |
| under-front / under-back | ✅ | 0.65 | 折射压缩垂直振幅 |
| under-bottom | ❌ | 0.30 | 打腿接近光轴，不出结论 |

「按视角覆盖」示例：

```js
thresholds: {
  viewOverrides: {
    'under-oblique': { pulse: { minAnkleTransverseAmp: 0.30 } }
  }
}
```

---

## 9. 测试与结果

### 9.1 数据与条件

- 全部为**合成骨架**：斜侧视角、体轴水平、髋/膝/踝带横向投影；蝶泳腿只改「法向鞭打 + 膝角屈伸」，蛙泳腿额外改「膝外展 + 大幅屈膝」。
- 抖动：高斯 σ = 0.0035（约 2.2% 躯干长）；缺帧：每帧 18% 概率整体丢腿点 + 两段 3 帧连续缺失。
- 随机种子固定（11/22/33/44/55/66/77），结果可复现；同一输入连跑两次结果逐字节一致（测试内断言）。
- 环境：node v22.23.4，单线程，纯 JS，CPU；不是浏览器 WASM 口径。

### 9.2 结果

| # | 用例 | 期望 | 实际 | 窗口（context/关系/允许/检出） | 结果 |
|---|---|---|---|---|---|
| 1 | 出发段允许 1 次 | 0 事件 | 0 | [13-49] start/before-first-kick 允许1 检出1；[76-119] after-kick 允许0 检出0 | PASS |
| 2 | 蹬夹后两次 | 1 事件，dk=2 | 1，dk=2，conf 0.624 | [39-102] swim/after-kick 允许0 检出2 | PASS |
| 3 | 正常蛙泳腿 | 0 事件 | 0 | [39-102] swim/after-kick 允许0 检出0 | PASS |
| 4 | 抖动 + 18% 缺帧 | 1 事件，dk=2 | 1，dk=2，conf 0.587 | 同上 | PASS |
| 5 | 途中游仅 1 次 | 1 事件，dk=1 | 1，dk=1，conf 0.602 | 同上 | PASS |
| 6 | 出发窗口两次 | 1 事件，dk=2 | 1，dk=2，conf 0.629 | [13-52] start/before-first-kick 允许1 检出2 | PASS |

附加检查：

- 空帧返回 `[]`；缺阶段序列返回 `[]` 并告警；
- 抖动对照：同抖动下正常蛙泳腿 0 事件（无误报）；违规序列置信度从 0.624 降到 0.587（−0.037）；
- DEMO 适配往返：把合成帧包成 DEMO 的 `result`（133 点 `Float32Array` + 数字阶段）后，补 `kickReleaseT` 可检出 dk=2；不补则 0 事件并告警；
- 阈值注入：把 `minAnkleTransverseAmp` 调到 0.9 后事件被抑制；拼错键名给出「未知阈值键」告警；注入数值不会把 `calibrated` 变成 true。

汇总：6 个用例 + 3 项检查，9 通过 0 失败；720 帧合计约 15~16 ms，约 0.02 ms/帧（node，单线程，一次运行）。

### 9.3 这批结果能说明什么、不能说明什么

能说明：相位门控、计数、允许次数、缺帧插值、事件字段与阈值注入按设计工作；算法对合成噪声不敏感。

不能说明：真实泳池画面下的召回率、误报率、跨人/跨视角泛化、水下折射影响、时延上限。**不得把这些数字写进对外材料。**

---

## 10. 失败模式与已知限制

### 10.1 水下折射

- 光路在水面/镜头罩处折弯，踝与膝的法向位置出现**系统性**偏移，振幅可能被放大或压缩；气泡、水面波纹带来高频抖动。
- 中值滤波只能压高频，压不了系统性偏移；`under-*` 视角需要单独标定（`viewOverrides`），或先做折射校正再进本模块（属边缘/视觉前置链路）。
- 本版没有实现折射校正，`under-*` 的阈值与水上共用同一套初值，属于未验证区。

### 10.2 遮挡与出画

- 水下斜侧常见半身出画、双腿互遮、气泡/水花遮挡；蹬腿时脚部最容易丢点。
- 处理：单点置信度 < 0.3 视为缺失；连续缺帧 ≤ 6 帧线性插值；超过则窗口有效帧占比下降，低于 60% 不出结论。
- 后果不对称：遮挡会低估振幅 → 漏检（FN）多于误报（FP）。对裁判辅助来说这个方向更安全，但需要人工抽检补漏。

### 10.3 低置信

- 事件置信度是启发式打分（视视角因子、有效帧占比、关键点均值、各特征余量加权），**不是概率**。
- 低于 0.5 仍出事件，但 `lowConfidence: true`，建议进人工复核队列，而不是直接判罚。
- 所有事件都带 `unverified: true` 与阈值元信息，避免下游误用。

### 10.4 视角差异

- `above-top` / `under-bottom`：打腿方向接近光轴，2D 上看不到垂直鞭腿，标为 `supported: false`，不出结论。
- 正前/正后：垂直振幅沿视线压缩，同一动作的 `ankleTransverse` 明显变小，必须按视角重标振幅阈值；膝外展在这些视角反而更清楚。
- 斜侧：两类特征都可部分观测，是首选；但横向投影被压缩，膝外展的绝对值偏小。
- 纯侧视：左右腿在图像上重叠，膝外展不可测，本版会以 `no-knee-abduction` 拒绝，等价于该视角不可用。
- 混合视角：一个窗口内出现多个视角键时，按出现最多的处理并告警；跨视角拼接不在本版范围。

### 10.5 2D 结构限制：蛙泳腿 vs 蝶泳腿

- 侧视下「膝外展」与「踝垂直位移」都投影到同一根法向轴，只能靠「左右膝差值（共模 vs 差模）」分离；这是本方案能工作的前提，也是它的脆弱点。
- 如果运动员做的是**窄收腿的蛙泳腿**（收腿时膝不外开），膝外展会接近蝶泳腿，此时只剩轴向占比与相位门控在兜底，误报风险上升。
- 反过来，如果蝶泳腿幅度很小（疲劳、节能游），会低于振幅阈值而漏检。

### 10.6 相位切分错误

- 规则完全依赖阶段序列：`glide` 起点早了会把蹬夹尾段算进滑行；晚了会漏掉紧贴蹬夹的打腿。
- DEMO 的第 4 段「蹬夹与滑行」把蹬腿与滑行合并，**必须**补 `kickReleaseT`（蹬夹结束时刻）或拆段，否则本规则没有可用窗口（适配层会明确告警，不会拿整段当滑行）。
- 出发/转身窗口标错会直接造成误报或漏报：把允许的一次圈进 `swim`，或把违规的一次圈进 `start/turn`。

### 10.7 基线估计

- 基线用「膝角 ≥ 165°」的帧估计；若整个窗口都在快速打腿、没有伸直帧，回退到 20 分位，振幅会被低估。
- 如果运动员在滑行段一直保持微屈膝，基线会偏高，振幅偏小 → 漏检。

### 10.8 阈值与口径未标定

- 所有数值都是建议初值；`_meta.calibrated = false`，`dataBasis = none`。
- 规则卡与规则定义表缺失，条款措辞、允许次数、适用阶段、与其它 KICK 规则的关系均未与规则侧对齐。

### 10.9 不适用的场景

- 不用于救生（防溺水）链路；不用于家长端评分；不替代裁判与救生员。
- 不处理多人同框时的身份切换（沿用 DEMO 的「取最大框」策略，切换会污染特征）。
- 不处理水下与水上的跨水线拼接（AS/US 双机位融合需要 3D/时序对齐，属后续工作）。

---

## 11. 与 DEMO 的集成接口

### 11.1 现状

DEMO（`sports_demo/app.js`，V0.375 口径）是单文件 IIFE，规则在 `judgeVideo(item, std)` 里算，结果结构：

- `result.times: number[]`（秒）
- `result.boxes[i]: [{ k: Float32Array(133×3), w, h, ... }]`（`k` 为 0~1 归一化，x 需按 `srcW/srcH` 做长宽比校正）
- `result.phases.segments: [{ phase: 1|2|3|4, startT, endT }]`，第 4 段是「蹬夹与滑行」
- 视角在 `item.autoView.key`（8 视角键），不在 `result` 固定字段
- 命中项形状：`{ errorId, name, startT, endT, peakT, peakIdx, joints, metrics, text }`

### 11.2 接入方式

```js
import { analyzeFromDemoResult, toDemoHits } from './prototype/br_kick_004/src/demo-adapter.mjs';

const analysis = analyzeFromDemoResult(item.result, {
  view: item.autoView && item.autoView.key,   // 8 视角键
  context: phaseContextOf(item),              // 'swim' | 'start' | 'turn'
  kickReleaseT: kickReleaseTimeOf(item),      // 蹬夹结束时刻（秒），必须由阶段标注/分段补
  thresholds: calibratedThresholds            // 标定后的阈值；没有就传 undefined
});

const hits = toDemoHits(analysis.events);
```

### 11.3 接入前必须补的三件事

1. **蹬夹结束时刻**：把第 4 段拆成 `kick` 与 `glide`，或在结果里新增 `kickReleaseT`。这是本规则能否工作的前置条件，不是可选优化。
2. **视角键**：把 `item.autoView.key` 显式传给适配层；`above-top` / `under-bottom` 会被判为不可用而不出结论。
3. **context**：出发/转身区间要显式给出（比赛元数据或人工标注），不能默认整段 `swim`；否则允许的那一次会被误判。

### 11.4 还需要规则侧配合的改动（本 Agent 不做）

- `ERR_DEFS` / `ERR_ORDER` / 规则 × 视角矩阵里没有 `BR-KICK-004`，需要规则与数据工程师登记。
- 阈值第三层是《蛙泳阶段配置表》的 `阈值_BR-` 列，本规则的特征阈值不在现有 9 列里，需要新增列或独立配置块。
- 与 `BR-KICK-001`（收腿过大）、`BR-KICK-003`（蹬腿不对称）的互斥/合并展示需要规则侧定义。

### 11.5 性能与资源

- 纯 CPU 单线程、无模型、无 GPU；720 帧合成序列 15~16 ms（node 22），约 0.02 ms/帧。
- 真实视频下关键点已由上游产出，本模块只做数值计算，内存为 O(帧数)，无额外显存占用。
- 浏览器端可直接以 ESM 引入；DEMO 是 IIFE + 传统 `<script>`，接入时用 `<script type="module">` 或构建时打包，不改变现有推理链路。
- 真实时延上限需在目标机型（Orin NX / 值守台 PC / 浏览器）上实测，本版**未验证**。

---

## 12. 需要的数据标注（提给数据工程师）

本 Agent 只提字段需求，样本量、配比、质检规则、版本号由数据工程师按其规范表定。建议的标注单元与字段：

### 12.1 片段级

| 字段 | 取值 | 用途 |
|---|---|---|
| `clip_id` / `athlete_id_hash` | 字符串 | 溯源；不存可识别身份 |
| `stroke` | breast | 泳姿过滤 |
| `view_key` | 8 视角键 | 分视角标定与评估 |
| `medium` | above / under | 水上/水下分组 |
| `scene` | race / training | 域差异 |
| `context_windows` | `[{context: start/turn/swim, startT, endT}]` | 允许次数门控 |
| `fps` / `srcW` / `srcH` | 数字 | 时间码与长宽比校正 |
| `quality_flags` | 遮挡/折射/出画/低光 | 分层评估 |

### 12.2 阶段级

| 字段 | 说明 |
|---|---|
| `phase_segments` | `entry/out/in/kick/glide` 的起止时间码 |
| `kick_release_t` | **蹬夹结束时刻**，与 `glide` 起点分开标；这是本规则的关键字段 |
| `phase_confidence` | 标注员对边界的把握（高/中/低） |

### 12.3 事件级（本规则的核心标签）

| 字段 | 说明 |
|---|---|
| `dk_events` | 每次蝶泳腿：起止时间码、峰值时间码、方向（法向正/负）、幅度主观分级 |
| `dk_in_allowed_window` | 是否位于「出发/转身后、第一次蛙泳蹬腿前」的允许窗口 |
| `label` | `violation` / `legal` / `uncertain` |
| `label_reason` | 违规依据（次数、位置） |
| `reviewer_a` / `reviewer_b` / `arbiter` | 双人独立标注 + 仲裁，记录分歧 |
| `occlusion_in_event` | 事件期间是否有遮挡/出画 |

### 12.4 标注难点提示

- 「打腿一次」的切分口径要统一：一次完整的屈—伸—回位算一次，还是按法向极值算一次；这直接决定 `dk_count` 的一致性。
- 出发水下段常常画面抖动、气泡多，建议单独标一档质量。
- 转身后第一次蛙泳蹬腿之前的窗口边界容易标错，建议同时标「第一次蹬腿起始」。
- 需要负样本：正常蛙泳腿、窄收腿蛙泳腿、交替打腿（自由泳/仰泳混入）、单纯收腿未蹬。

---

## 13. 未验证清单与下一步

| 项 | 状态 | 说明 |
|---|---|---|
| 真实比赛/训练数据上的召回率、误报率 | 未验证 | 本版只有合成数据 |
| PCK@0.2 / MPJPE | 未测 | 本模块不训练模型，直接用上游关键点 |
| 水下折射影响 | 未验证 | 未做折射校正 |
| 8 视角逐视角精度 | 未验证 | 只给了能力表与置信因子 |
| 端上时延（Orin NX / 浏览器 WASM） | 未验证 | 只有 node CPU 数值 |
| 与 BR-KICK-001/003 的互斥与合并 | 未定义 | 属规则侧 |
| 规则卡条款与允许次数措辞 | 未对齐 | 依据文档缺失 |
| 多人同框身份切换 | 未处理 | 沿用取最大框 |

建议顺序：

1. 规则与数据工程师补齐规则卡与规则定义表条目，确认允许次数与窗口定义。
2. 阶段标注补 `kick_release_t`，并在 3 类视角（above-oblique / under-oblique / above-front）各标一批正负样本。
3. 用标注数据做分视角标定：先定振幅与膝外展阈值，再看召回/误报曲线。
4. 用同一批数据评估与 `BR-KICK-001`（收腿过大）的冲突率，决定互斥规则。
5. 在目标机型上测时延与多路并发，再决定是否进 DEMO。

---

## 14. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| V0.1 | 2026-12-28 | 首版：相位门控 + 峰值计数 + 四项特征 + 合成测试 + DEMO 适配层 |

---

## 15. 声明

- 本原型**未使用真实比赛数据验证**，所有阈值均为建议初值，不得作为规则口径、验收指标或对外宣传依据。
- 输出是「动作模式提示 + 证据帧」，不是判罚结论，不替代裁判与救生员。
- 涉及运动员动作的描述只描述现象，不做医疗诊断。
