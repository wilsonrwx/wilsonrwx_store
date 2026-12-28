# BR-KICK-004 蛙泳腿后附加蝶泳腿 · 2D 检测原型设计说明（V0.2）

- 规则 ID：`BR-KICK-004`
- 版本：V0.2 / 2026-12-28（V0.1 为无规则卡版本，本版按规则卡与两张表对齐）
- 状态：草案（可运行原型，未接前端，**未用真实比赛数据验证**）
- 规则依据：`蛙泳三条犯规规则卡与标注规范_V0.1_20261228_草案.md`（ADJ-BR-RC-001）、`蛙泳规则定义表_V0.1_20261228_草案.xlsx`、`蛙泳阶段配置表_V0.376_20261228_草案.xlsx`、`rules_views_矩阵变更_V0.376_20261228_草案.csv`
- 目录：`prototype/br_kick_004/`

---

## 0. 结论

按规则卡对齐后，本原型只做三件事：**数完整下行相位（dk_count）**、**按 context 判成立门槛（swim ≥1 / 出发转身 ≥2）**、**swim 额外检查膝角未回收至 <90°**。2D 特征的振幅、膝外展、同步性、轴向占比都只是「怎么把一次打腿数出来」的检测代理，**不是判罚阈值**，配置表里也没有对应列。

对齐后只有 **V5 水下斜侧（●）** 能出事件；V1 水上斜侧在游程内只能作辅助（○），V3/V7 部分可判（◐）只出辅助计数，其余视角（✕）直接 na。规则在规则表里是 **draft、提示级、仅疑似提示、能否对外=否**，因此输出统一带 `rule_status: "draft"`、`can_conclude: false`、`severity: "info"`，不产出违规结论。

合成测试 7 个用例 + 4 项检查全部通过；真实数据仍未验证。

---

## 1. 依据与状态

### 1.1 本次对齐使用的文件

| 文件 | 用途 |
|---|---|
| 蛙泳三条犯规规则卡与标注规范 V0.1（ADJ-BR-RC-001） | context 定义、成立条件、计数口径、字段与 na 枚举、视角判定表、验收 |
| 蛙泳规则定义表 V0.1 | BR-KICK-004 三条记录（swim/start/turn）、判定单元、主导阶段、严重度、规则状态 |
| 蛙泳阶段配置表 V0.376-草案 | 新增 15 列中的 7 列（3 枚举 + 4 阈值），4 个阈值列均为「未标定」 |
| rules_views_矩阵变更 V0.376 CSV | 8 视角 × 3 context 的可判等级 |

### 1.2 规则状态（照规则定义表）

| 字段 | 值 |
|---|---|
| 规则状态 | draft（提示级） |
| 能否出结论 | 仅疑似提示 |
| 能否对外 | 否 |
| 是否接入判定 | 未接入；现网白名单（V0.363 app.js RULE_VIEWS）无本规则 |
| 严重度 | info |
| 判定单元 | swim = 周期；start / turn = 事件 |
| 主导阶段 | swim = kick（蹬夹结束后同周期）；start / turn = underwater |

以上决定本模块定位：**离线原型 + 证据输出**，不是线上判罚链路。

### 1.3 仍未验证

没有真实比赛/训练数据；没有 PCK、召回、误报、跨视角泛化、水下折射影响的实测。配置表 4 个阈值列全部未标定。

---

## 2. 规则语义（按规则卡）

### 2.1 context 与成立条件

| context | 判定单元 | 窗口 | 成立条件 |
|---|---|---|---|
| `swim` | 周期 | 蛙泳蹬夹结束后的同周期滑行段 | ≥1 次完整下行相位，且**膝角未回收至 <90°**（髋主导） |
| `start` | 事件 | 入水帧 → **第一次蛙泳蹬夹结束帧** | 窗口内 ≥2 次完整下行相位 |
| `turn` | 事件 | 离壁帧 → 第一次蛙泳蹬夹结束帧 | 窗口内 ≥2 次完整下行相位 |

- `start`/`turn` 的「允许 1 次」是门槛 ≥2 的另一种说法，本版把参数命名为 `minViolationCount`（swim 1 / window 2），不再用 `allowedDk` 作为主参数，避免和规则表「最少下打次数」列混淆。
- 同一段出发视频里，第一次蹬夹结束之后的窗口回到游程内口径（1 次即成立）。实现上用 `hadKickBefore` 把 `context` 从 start/turn 降级为 swim，并在输出里保留 `session_context` 供溯源。

### 2.2 计数口径

- 一次计数 = 髋由伸展转屈、膝由屈转伸的**连续向下推进段**；峰值帧取踝最低点。
- 不计数：仅上收、仅踝屈伸而无髋膝相位变化、蹬边/入水后的被动下沉、半程试探；后两类记 uncertain。
- 单次相位最短 0.20 s（30 fps 6 帧）；配置表把 swim 与 window 拆成两列，值都未标定。
- 左右脚峰值相差 >5 帧时分别记录、以较早者为主——**本版未实现**（当前按显著峰做时间 NMS，会把左右合并成一次），列入待办。

### 2.3 不适用的情形

- 混合泳 / 非蛙泳：不判，`na_reason = im_scope`（输入 `stroke` 非 `breast` 时直接返回空）。
- 镜头切走、半身出画、折射导致踝髋垂直位移失真、水下画面看不清膝角、事件窗被截断：分别对应 `na_reason` 的 `window_truncated` / `hand_occluded` / `low_conf` / `short_phase` / `no_wall_ref`；本版可映射 `window_truncated`、`low_conf`、`short_phase`，其余需上游给。
- 出发犯规、转身犯规（未触壁/违规蹬壁）优先，由 BR-TURN-001 / BR-FINISH-001 判；本规则不处理那 8 列。

### 2.4 与其它规则的关系

- 与 **BR-KICK-003（蹬腿不对称）并列**：规则定义表里两条都在册，没有互斥登记；一次动作可同时命中（例如两次打腿且左右不对称），本模块不合并、不抑制。
- 与 **BR-KICK-001（收腿过大）/ BR-IN-003（收手收腿同时）**：并列，规则卡把「收腿与打腿同时」列为本规则的混淆项；不互斥，也不做联合判罚。
- 合并展示与优先级由规则侧决定，本模块只输出单规则事件。

---

## 3. 交付物

```
prototype/br_kick_004/
├─ package.json                      # type: module，npm test
├─ src/
│  ├─ br-kick-004.mjs                # 主检测器：相位门控、脉冲判定、视角等级、事件输出
│  ├─ features.mjs                   # 逐帧特征序列
│  ├─ keypoints.mjs                  # 关键点归一（COCO-17 / 133 点 Float32Array）
│  ├─ thresholds.mjs                 # 阈值表 + 配置表列来源 + 视角等级
│  └─ demo-adapter.mjs               # DEMO result ↔ 本模块；hits 字段映射
├─ test/
│  ├─ synthetic.mjs                  # 合成骨架生成器（7 个用例）
│  └─ run-tests.mjs                  # 测试入口（7 用例 + 4 项检查）
└─ docs/
   └─ 设计说明_BR-KICK-004_2D检测原型_V0.2_20261228.md
```

```bash
cd prototype/br_kick_004
npm test
```

---

## 4. 输入接口（v2）

```js
detectBRKICK004({
  frames: [{
    t: 1.233,
    view: 'under-oblique',          // 8 视角键；只有 V5 可判
    points: { left_shoulder:{x,y,score}, right_shoulder:{...},
              left_hip:{...}, right_hip:{...},
              left_knee:{...}, right_knee:{...},
              left_ankle:{...}, right_ankle:{...} }
  }],
  phases: [
    { phase: 'underwater', startT: 0, endT: 1.65 },   // 出发/转身事件窗（配置表枚举列）
    { phase: 'kick',   startT: 1.65, endT: 2.55 },
    { phase: 'glide',  startT: 2.55, endT: 3.95 }
  ],
  context: 'start',                 // swim | start | turn
  stroke: 'breast',                 // 非 breast 直接 na(im_scope)
  contextWindows: [{ context:'start', startFrame:0, endFrame:48 }],
  thresholds: { /* 深合并；见第 8 节 */ }
})
```

- 关键点仍支持扁平三元组 / 对象数组 / 命名对象；DEMO 的 133 点 `Float32Array` 取前 17 组。
- 阶段枚举新增 `underwater`（配置表 `枚举_phase_underwater = {underwater}`）；`underwater` 段之后的第一段 `kick` 结束帧作为事件窗终点。
- 没有 `underwater` 段时退回「蹬夹前的 glide 段」近似，并在 `warnings` 里说明；此时事件窗语义不完整，按规则卡应补标。
- 坐标 x/y 必须同尺度；DEMO 归一化坐标需按 `srcW/srcH` 校正（适配层已处理）。

---

## 5. 输出接口（v2，对齐规则卡 7.2 / 7.3）

无事件返回 `[]`。事件字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `error_id` | string | 固定 `BR-KICK-004`（原来叫 `ruleId`，已改） |
| `rule_name` | string | 按 context 三段名称：游程内 / 出发窗口 / 转身窗口 |
| `context` | enum | swim / start / turn（蹬夹后的窗口会降级为 swim） |
| `session_context` | enum | 原始会话 context，供溯源 |
| `judgement_unit` | enum | `cycle`（swim）/ `event`（start/turn） |
| `event_type` | enum\|null | start / turn / finish；swim 为 null |
| `window_start` / `window_end` | frame | 判定窗口 |
| `frame_start` / `frame_end` / `peak_frame` | frame | 违规段起止与首个峰值帧 |
| `startT` / `endT` / `peakT` / `timecode` | number/string | 时间码（人类可读，非规则表字段） |
| `dk_count` | int | 完整下行相位次数 |
| `dk_phases[]` | array | 每次相位 `{start,end,peak,start_t,peak_t,end_t,dk_down_amp,knee_min_deg,knee_angle_swing_deg,knee_abduction,leg_sync,axial_share,confidence}` |
| `dk_down_amp` | number | 踝相对髋的体轴法向位移峰峰值 / 躯干长（原型代理，不是规则指标） |
| `allowed_dk` | int | 展示用 = `min_violation_count - 1` |
| `min_violation_count` | int | swim 1 / start-turn 2 |
| `metrics` / `measured` | array/object | 只放 `dk_phase_count`、`dk_down_amp` |
| `metrics_unavailable` | array | `hip_knee_phase`（D-03 登记中，2D 未实现） |
| `severity` | enum | `info` |
| `rule_status` | enum | `draft` |
| `can_conclude` / `external` | bool | false / false |
| `confidence` | 0~1 | 启发式，不是概率 |
| `lowConfidence` | bool | < `confidence.min` |
| `visibility` | enum | clear / partial / occluded |
| `na_reason` | enum\|null | 事件恒为 null；窗口级给 no_wall_ref / hand_occluded / window_truncated / short_phase / im_scope / low_conf |
| `feet_break_surface` / `dk_after_feet_out` | null | 规则卡标注字段，本版不检测；列在 `unavailable_fields` |
| `evidence_frames` / `evidence` | array | 峰值帧与时间码 |
| `note` | string | 以「疑似：」开头的命中原因（原 `reason`） |
| `view` | string | 实际使用的视角键 |
| `thresholds` | object | 本次生效值 + `provenance`（配置表列名 / 来源 / 是否标定） |
| `unverified` | bool | true |

`analyzeBRKICK004()` 另外返回 `windows[]`（每窗含 `view_grade`、`judgeable`、`visibility`、`na_reason`、`allowed_dk`、`dk_count`、`dk_phases`、`rejectedSamples`、`diagnostics`）与 `meta`（规则状态、阈值状态、视角等级表）。

事件样例（合成 illegal-twice）：

```json
{
  "error_id": "BR-KICK-004",
  "rule_name": "蛙泳腿后附加蝶泳腿（游程内）",
  "context": "swim",
  "judgement_unit": "cycle",
  "event_type": null,
  "window_start": 39, "window_end": 102,
  "frame_start": 48, "frame_end": 81, "peak_frame": 55,
  "dk_count": 2,
  "dk_phases": [
    { "start": 48, "end": 60, "peak": 55,
      "dk_down_amp": 0.427, "knee_min_deg": 150.2,
      "knee_angle_swing_deg": 25.9, "knee_abduction": 0.292,
      "leg_sync": 1, "axial_share": 0.401 }
  ],
  "allowed_dk": 0, "min_violation_count": 1,
  "metrics": ["dk_phase_count", "dk_down_amp"],
  "measured": { "dk_phase_count": 2, "dk_down_amp": 0.427 },
  "severity": "info", "rule_status": "draft",
  "can_conclude": false, "external": false,
  "confidence": 0.693, "visibility": "clear", "na_reason": null,
  "note": "疑似：途中游窗口（第 39-102 帧）检出 2 次完整下行相位，成立门槛 1 次；…",
  "unverified": true
}
```

---

## 6. 算法流程

```
frames ──► 关键点归一 ──► 体轴/特征序列 ──► 插值+中值 ──┐
                                                        ▼
phases ──► 窗口构建：underwater 事件窗优先，glide/kick 兜底
                                                        ▼
                      context（出发/转身的后蹬夹窗口降级为 swim）
                                                        ▼
                      视角等级（CSV 矩阵）──► ✕ 直接 na；○/◐ 只出辅助计数
                                                        ▼
                      窗口质量：有效帧占比、visibility、na_reason
                                                        ▼
        基线（膝角 ≥165° 的腿伸直帧）──► 偏离基线的显著峰 ──► 时间 NMS
                                                        ▼
                每个峰：向两侧走到回落基线 ──► dk_down_amp / 时长 / 膝角
                                                        ▼
        swim 追加：膝角最小值 <90° → knee-recovered，不计次
        其余闸门：膝角摆幅 / 膝外展 / 双腿同步性 / 轴向占比 / 有效帧
                                                        ▼
             dk_count ≥ minViolationCount（且视角=●）──► 事件
```

要点：

1. **视角先于判定**：只有 ● 出事件，避免拿「仅辅助」视角当判罚依据。
2. **context 先于阈值**：蹬夹后的窗口一律按游程内门槛，防止出发片段后半段漏判。
3. **swim 膝角条件**：`knee_min_deg < 90` 的相位记 uncertain（`knee-recovered`），不计入 `dk_count`；start/turn 不加此条件。
4. **保守优先**：有效帧不足、visibility=occluded、视角 ✕、窗口被截断时不出事件，只写 `na_reason` 与 `diagnostics`。

---

## 7. 特征定义

记当帧肩中点 `S`、髋中点 `H`、躯干长 `L=|S−H|`，体轴 `u=(S−H)/L`，图像平面法向 `n=rot90(u)` 且 `n.y≥0`。

```
A(P) = ((P − H) · n) / L      // 法向（垂直）分量
X(P) = ((P − H) · u) / L      // 轴向分量
```

| 输出字段 | 定义 | 用途 | 2D 可见性 |
|---|---|---|---|
| `knee_min_deg` / `knee_angle_swing_deg` | 膝角 `∠(H,K,A)` 的最小值与极差（左右取均值） | swim 的「膝角未回收 <90°」条件；屈伸幅度 | 各视角可用，侧视最稳 |
| `dk_down_amp` | `A(踝)` 的峰峰值（左右均值） | 数出一次下行相位 | V5/V3/V7 可用；V1 仅辅助；V4/V8 沿光轴不可用 |
| `leg_sync` | 去均值后 `1 − Σ|dL−dR| / Σ(|dL|+|dR|)` | 排除交替/单腿动作 | 需左右腿可分 |
| `knee_abduction` | `|(K_L−K_R)·n| / L` | 排除蛙泳蹬夹（膝外开） | 纯侧视不可测；V5/V3/V7 可测 |
| `axial_share` | `(max X − min X) / (dk_down_amp + max X − min X)` | 排除以收腿/后蹬为主的相位 | 各视角可用 |

说明：

- 单位统一为躯干长，与像素尺度、远近无关。
- 膝外展用躯干长归一（不用髋宽，侧视髋宽会退化）。
- `leg_sync` 逐窗口去均值，恒定横向偏移不影响；随时间变化的外展会压低同步性，方向与「外展大=蛙泳腿」的判据一致。
- 这些是**检测代理**；规则卡认可的可解释量只有 `dk_count` 与膝角回收条件。

---

## 8. 阈值与参数来源

### 8.1 与配置表 15 列的关系

配置表新增 15 列中，属于 BR-KICK-004 的只有 7 列：

| 配置表列 | 本模块参数 | 默认值 | 来源 | 状态 |
|---|---|---|---|---|
| `枚举_phase_underwater` | 阶段枚举 `underwater` | — | 规则定义表 / 配置表 | 已接入 |
| `枚举_判错context` | `context` | swim/start/turn | 规则定义表 | 已接入 |
| `枚举_event_type` | `event_type` | start/turn/finish | 规则定义表 | start/turn 输出；finish 不适用本规则 |
| `阈值_BR-KICK-004_swim_膝角回收上限` | `kick004.swim.kneeRecoveryMaxDeg` | 90° | 规则卡 4.2 条款值（配置表未标定） | 未标定 |
| `阈值_BR-KICK-004_swim_最短相位_秒` | `kick004.swim.minPhaseSec` | 0.20 s | 规则卡 4.5（配置表未标定） | 未标定 |
| `阈值_BR-KICK-004_window_最少下打次数` | `kick004.window.minViolationCount` | 2 | SW 7.1 / 规则卡结构值（配置表未标定） | 未标定（结构值） |
| `阈值_BR-KICK-004_window_最短相位_秒` | `kick004.window.minPhaseSec` | 0.20 s | 规则卡 2.3 / 4.5（配置表未标定） | 未标定 |

其余 8 列（BR-TURN-001 4 列、BR-FINISH-001 4 列）**不属本规则**，本模块不读取、不实现。

### 8.2 配置表没有对应列的原型参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `pulse.minAnkleTransverseAmp` | 0.35 躯干长 | 下行相位幅度下限 |
| `pulse.minKneeAngleSwingDeg` | 18° | 屈伸幅度下限 |
| `pulse.maxKneeAbduction` | 0.45 躯干长 | 膝外展上限（区分蛙泳蹬夹） |
| `pulse.minLegSync` | 0.65 | 双腿同步性下限 |
| `pulse.maxAxialShare` | 0.6 | 轴向占比上限 |
| `pulse.maxDurationSec` | 0.8 s | 单次相位最长时长 |
| `pulse.straightKneeMinDeg` | 165° | 基线估计的「腿伸直」膝角 |
| `pulse.maxPulsesPerWindow` | 6 | 防抖上限 |
| `smoothMedianFrames` / `maxGapFrames` / `minPointScore` / `minValidFrameRatio` | 5 / 6 / 0.3 / 0.6 | 信号与质量 |
| `visibility.*` | 0.9 / 0.8 / 0.6 | visibility 枚举映射（非规则阈值） |

这些参数统一标 `configColumn: null`、`source: "原型自拟，配置表无对应列"`；每个事件都带 `thresholds.provenance`，可直接看出哪些值有表可依、哪些是原型自拟。

### 8.3 视角等级（CSV / 规则卡 3.3）

| 视角 | swim | start | turn | 本版行为 |
|---|---|---|---|---|
| V1 above-oblique | ○ aux | ✕ na | ✕ na | 只出辅助计数，不出事件 |
| V2 above-front | ✕ | ✕ | ✕ | 跳过，na |
| V3 above-back | ◐ partial | ◐ | ◐ | 只出辅助计数 |
| V4 above-top | ✕ | ✕ | ✕ | 跳过，na |
| V5 under-oblique | ● judge | ● | ● | 唯一可出事件 |
| V6 under-front | ✕ | ✕ | ✕ | 跳过，na |
| V7 under-back | ◐ | ◐ | ◐ | 只出辅助计数 |
| V8 under-bottom | ✕ | ✕ | ✕ | 跳过，na |

对应 `thresholds.views[key].grades = {swim, start, turn}`；未登记视角一律按 ✕ 处理。

> 口径差异提示：规则卡摘要把 BR-KICK-004 写作「部分可判（仅水下斜侧、且限于连续 ≥2 次或膝角未回收）」，CSV 矩阵把水下斜侧记作 ●。本版按 CSV 的 ● 放行事件，但事件仍是 draft/仅疑似提示（`can_conclude=false`），并要求 swim 满足膝角未回收条件；若规则侧最终按「部分可判」收紧，只需把 V5 的等级改成 `partial`，不改代码逻辑。

### 8.4 配置表缺失时的回退

配置表「阈值字段说明」的要求是：缺失/未标定 → 本条不出判定，记 na（uncalibrated）。本原型为了跑通仍给出数值，但：

- `_meta.calibrated = false`、`dataBasis = none`；
- 事件带 `unverified: true` 与 `thresholds.provenance`；
- 文档与测试都声明「不得作为判罚依据」。

上生产前必须按配置表回退：4 个 KICK-004 列未标定时不出结论，而不是用本原型默认值。

---

## 9. 测试与结果

### 9.1 条件

- 合成骨架，视角固定 **V5 under-oblique**（唯一 ●）；抖动 σ=0.0035，缺帧 18% + 两段 3 帧连续缺失。
- 种子固定；同一输入连跑两次逐字节一致（测试内断言）。
- node v22.23.4，单线程 CPU，纯 JS。

### 9.2 结果（7 用例 + 4 项检查，11 通过 0 失败）

| # | 用例 | 期望 | 实际 |
|---|---|---|---|
| 1 | 出发段允许 1 次 | 0 事件 | 0；事件窗 [0-76] 允许1 检出1，蹬夹后窗口降级 swim 检出0 |
| 2 | 蹬夹后两次 | 1 事件 dk=2 | 1，dk=2，conf 0.693，visibility clear |
| 3 | 正常蛙泳腿 | 0 事件 | 0，dk=0 |
| 4 | 抖动 + 缺帧 | 1 事件 dk=2 | 1，dk=2，conf 0.652（−0.041），visibility partial |
| 5 | 途中游仅 1 次 | 1 事件 dk=1 | 1，dk=1，conf 0.669 |
| 6 | 出发窗口两次 | 1 事件 dk=2 | 1，dk=2，conf 0.699，允许1/门槛2 |
| 7 | 深屈膝假相位 | 0 事件 | 0，拒绝码 `knee-recovered` |

附加检查：

- 空帧返回 `[]`；缺阶段返回 `[]` 并告警；`stroke=im` → `na_reason=im_scope`；
- 视角：V1 → `view_grade=aux`、0 事件但有辅助计数；V8 → `view_grade=na`、`na_reason=low_conf`；
- DEMO 适配往返：拆 `kickReleaseT` 后 dk=2；不拆时 0 事件并告警；
- 阈值注入：调高振幅门限抑制事件；拼错键告警；事件带配置表列来源与 `calibrated=false`。

合计 840 帧 16~18 ms，约 0.02 ms/帧（node，单线程，一次运行）。

### 9.3 能说明 / 不能说明

能说明：相位门控、事件窗、门槛、视角等级、膝角条件、字段与阈值来源按规则卡工作。

不能说明：真实召回/误报、跨视角泛化、水下折射、端上时延。**不得对外。**

---

## 10. 失败模式

### 10.1 视角与几何

- 只有 V5 可判；V1 在游程内是「仅辅助」——本版不再把水上斜侧当判罚依据，`above-oblique` 只出辅助计数。
- V3/V7 部分可判：能数次数，但读不出髋主导/膝主导；本版不区分（`hip_knee_phase` 未实现）。
- V4/V8 上下相位投影成一个平面，V2/V6 沿视线压缩，直接 na。

### 10.2 水下折射

- 折弯使踝/膝法向位置出现系统性偏移，V5 的 `dk_down_amp` 会失真；本版未做折射校正，阈值未按水下单独标定。
- 气泡/水纹带来高频抖动，中值滤波可压，但缺帧多时会低估振幅 → 漏检（FN）。

### 10.3 遮挡与出画

- 半身出画、双腿互遮、脚部丢点：连续缺帧 ≤6 帧插值，超过则窗口有效帧下降；<60% 不出结论，visibility=occluded 记 na。
- 漏检多于误报，方向对裁判辅助更安全，但需要人工补漏。

### 10.4 低置信

- 置信度是启发式，不是概率；<0.5 仍出事件但标 `lowConfidence`，建议人工复核。
- 规则状态 draft、仅疑似提示、能否对外=否，已在事件里硬编码。

### 10.5 规则卡点名的难负样本

- **N3 收腿不全**（膝角行程 30–50°、无外翻）：膝角不会 <90°，可能被当成一次下行相位；这是规则卡 4.4 第 6 条承认的最大误报源，本版没有额外判据，未验证。
- **B1 蛙泳窄蹬腿**、**B3 水下长划臂**：靠相位门控与膝角条件兜底，未验证。
- 仅上收、半程试探：本版按幅度/时长过滤，可能漏或误；未与标注对齐。

### 10.6 计数与左右差异

- 左右脚峰值相差 >5 帧应分别记录、以较早为主，本版未实现（按显著峰 NMS 合并），可能少计一次。
- 连续两次打腿间隔很短（<0.8×最短相位）会被合并。

### 10.7 相位切分

- swim 依赖蹬夹结束边界；`glide` 起点早了会把蹬夹尾算进窗口，晚了会漏掉贴蹬夹的打腿。
- start/turn 依赖 `underwater` 段终点与第一次蹬夹结束帧；没有 `underwater` 时退回 glide 近似，语义不完整。
- DEMO 第 4 段「蹬夹与滑行」必须拆段或给 `kickReleaseT`，否则无窗口（已明确告警）。

### 10.8 阈值与标定

- 配置表 4 个 KICK-004 列均未标定；本版默认值来自规则卡条款或原型自拟。
- 没有真实数据，无法判断 0.35 躯干长、0.45 膝外展等代理阈值是否合理。

### 10.9 范围外

- 不判出发/转身犯规（BR-TURN-001 / BR-FINISH-001 的 8 列）；不判收腿过大、不对称等并列规则。
- 不用于救生链路、家长端评分；不替代裁判。
- 多人同框身份切换沿用「取最大框」，切换会污染特征。

---

## 11. 与 DEMO 的集成接口

### 11.1 现状

- DEMO 是单文件 IIFE，规则在 `judgeVideo(item, std)`；`result.boxes[i]` 为 `{k: Float32Array(133×3), w, h}`，`result.times` 为秒，`result.phases.segments` 为 `{phase:1..4, startT, endT}`，视角在 `item.autoView.key`。
- 现网白名单 `RULE_VIEWS` 里**没有** BR-KICK-004，规则表也登记「未接入判定」；本版不改白名单。

### 11.2 接入方式

```js
import { analyzeFromDemoResult, toDemoHits } from './prototype/br_kick_004/src/demo-adapter.mjs';

const analysis = analyzeFromDemoResult(item.result, {
  view: item.autoView && item.autoView.key,   // 只有 under-oblique 会出事件
  context: phaseContextOf(item),              // swim | start | turn
  kickReleaseT: kickReleaseTimeOf(item),      // 蹬夹结束时刻，必须补
  thresholds: calibratedThresholds            // 未标定就不要传
});

// 只把 events 当「疑似提示」用；hits 里带 rule_status=draft / can_conclude=false
const hits = toDemoHits(analysis.events);
```

`toDemoHits` 同时输出规则表字段（`error_id`、`frame_start`、`frame_end`、`peak_frame`、`note`）与 DEMO 现用别名（`errorId`、`startT`、`endT`、`text`），避免改前端。

### 11.3 接入前必须补

1. **蹬夹结束时刻 / underwater 段**：否则没有正确事件窗或滑行窗。
2. **视角键**：只有 `under-oblique` 可判；V1 只出辅助计数。
3. **context**：出发/转身区间必须显式给；蹬夹后的窗口会自动降级为游程内。
4. **规则登记**：`ERR_DEFS` / `ERR_ORDER` / 规则×视角矩阵 / 配置表 4 列标定，均由规则与数据工程师负责，本 Agent 不改。

### 11.4 性能

- 纯 CPU 单线程、无模型；840 帧 16~18 ms（node 22），约 0.02 ms/帧；内存 O(帧数)。
- 浏览器 ESM 可直接引入；DEMO 是 IIFE + 传统 script，接入需 `<script type="module">` 或打包。
- 端上时延未验证。

---

## 12. 需要的数据标注

字段名按规则卡 7.2/7.3，样本量、配比、质检由数据工程师定：

### 12.1 片段级

`clip_id`、`stroke`、`view_key`（8 视角）、`medium`（above/under）、`scene`、`fps`、`srcW/srcH`、`context_windows[{context,start,end}]`、`quality_flags`（遮挡/折射/出画/低光）。

### 12.2 事件级（start/turn）

`event_id`、`event_type`（start/turn/finish）、`window_start` / `window_end`（入水/离壁 → 第一次蹬夹结束）、`visibility`（clear/partial/occluded）、`na_reason`（no_wall_ref/hand_occluded/window_truncated/short_phase/im_scope/low_conf）。

### 12.3 相位级

每次下行相位：`start` / `peak` / `end` 帧号（峰值=踝最低点）、左右脚分别的峰值帧（差 >5 帧分别记录）、`dk_down_amp`、`knee_angle` 行程（标出膝角最小值）、`feet_break_surface`（boolean）、`dk_after_feet_out`（boolean）、`hip_knee_phase`（髋主导/膝主导）。

### 12.4 标签

`label`（violation / legal / uncertain）、`label_reason`、`reviewer_a` / `reviewer_b` / `arbiter`、`occlusion_in_event`。

### 12.5 难点

- 「一次打腿」的切分口径要统一（完整屈—伸—回位 vs 按法向极值）。
- 出发水下段抖动/气泡多，单独一档质量。
- 转身后「第一次蹬夹结束」边界容易标错，建议同时标蹬腿起始。
- 必须包含 N3 收腿不全、窄蹬腿、仅上收、半程试探等难负样本。

---

## 13. 差异清单（V0.1 假设 → V0.2 按规则对齐）

| # | 项 | V0.1（假设） | 规则卡 / 规则表 / 配置表 | V0.2 处理 | 类型 |
|---|---|---|---|---|---|
| 1 | 规则名称 | 单一「蛙泳腿后附加蝶泳腿」 | 三条记录带 context 后缀 | `rule_name` 按 context 输出三段名称 | 已修正 |
| 2 | context 取值 | swim/start/turn | 配置表 `枚举_判错context` 一致 | 不变，非法值按 swim 并告警 | 已确认 |
| 3 | 出发/转身允许次数 | `allowedDk.start/turn = 1` | 窗口内 ≥2 次才成立 | 改为 `minViolationCount`（swim 1 / window 2），行为等价 | 命名对齐 |
| 4 | swim 成立条件 | 只看次数 ≥1 | 还需「膝角未回收至 <90°，髋主导」 | 新增 `kneeRecoveryMaxDeg=90` 与 `knee-recovered` 拒绝 | 已补语义 |
| 5 | 最短相位 | 0.18 s 单一值 | 0.20 s，且分 swim / window 两列 | 拆成 `kick004.swim/window.minPhaseSec = 0.20` | 已修正 |
| 6 | 判定单元 | 统一按滑行窗口 | swim=周期，start/turn=事件 | 输出 `judgement_unit`；事件窗用 underwater 段 | 已修正 |
| 7 | start/turn 窗口 | 蹬夹前的 glide 段 | 入水/离壁 → 第一次蹬夹结束 | 新增 `underwater` 段作为事件窗；无则退回 glide 并告警 | 已补语义 |
| 8 | 阶段枚举 | entry/out/in/kick/glide | 新增 `underwater`（草案） | `phases` 支持 `underwater` / `水下段` | 已修正 |
| 9 | 视角可判性 | 自拟：V1/V2/V3/V5/V6/V7 均可 | CSV：V1○、V2✕、V3◐、V4✕、V5●、V6✕、V7◐、V8✕ | 重写 `views[].grades`；只有 V5 出事件，V1/V3/V7 只出辅助计数 | 已修正（重要） |
| 10 | 字段命名 | `ruleId / startFrame / reason / pulses / ankleTransverseAmp` | `error_id / frame_start / note / dk_phases / dk_down_amp` | 全部重命名，保留 DEMO 侧少量别名 | 已修正 |
| 11 | 规则状态/严重度 | 仅 `unverified` | draft、提示级、仅疑似提示、不可对外 | 输出 `rule_status=draft`、`severity=info`、`can_conclude=false`、`external=false` | 已补 |
| 12 | 与 001/003 关系 | 「待规则侧定义」 | 三条 KICK 记录并列，无互斥登记 | 改为并列、可同时命中；不合并、不抑制 | 文档修正 |
| 13 | 阈值参数 | 15+ 个自拟参数混在一起 | 配置表只有 4 个 KICK-004 阈值列，均未标定 | 4 个参数按列名语义命名并标列名；其余标「原型自拟，无对应列」 | 部分对齐 |
| 14 | 允许次数来源 | 自拟 | 结构值：swim 1 / 窗口 2 | 标 `structural`，不是可标定阈值 | 已修正 |
| 15 | 混合泳 | 未处理 | 不判，na(im_scope) | 新增 `stroke` 输入；非 breast 直接返回空并给 na | 已补 |
| 16 | visibility / na_reason | 未输出 | clear/partial/occluded；6 类 na | 新增两字段与窗口级映射 | 已补 |
| 17 | 左右峰差 >5 帧 | 未处理 | 分别记录、以较早为主 | **未实现**；当前按显著峰 NMS 合并，列入待办 | 未对齐 |
| 18 | `feet_break_surface` / `dk_after_feet_out` | 未处理 | 标注必填布尔 | 输出 null + `unavailable_fields`，待水面线/足部检测 | 未对齐 |
| 19 | `hip_knee_phase` | 未实现 | 登记为新派生量（D-03） | 列 `metrics_unavailable`，不进 metrics | 未对齐 |
| 20 | 配置表缺失回退 | 无定义 | 缺失 → 不出判定、记 na(uncalibrated) | 原型仍用默认值跑，但 `calibrated=false` + provenance；文档要求上生产按表回退 | 差异保留 |
| 21 | TURN/FINISH 列 | — | 配置表 15 列中 8 列属其它规则 | 本模块不读取、不实现 | 范围外 |
| 22 | V5 等级口径 | 自拟「可判」 | 规则卡摘要「部分可判」，CSV 记 ● | 按 CSV ● 放行事件，但保留 draft/仅疑似提示；若收紧只改等级参数 | 待规则侧确认 |

**结论：判罚口径未改。** 改动集中在：字段命名、context 事件窗、视角等级、膝角回收条件、门槛参数命名、阈值来源标注。第 17–19 项是规则卡要求但本版未实现的字段/行为，已明确标注，不用推测填充。

---

## 14. 未验证清单与下一步

| 项 | 状态 |
|---|---|
| 真实数据召回/误报 | 未验证 |
| 8 视角精度（尤其 V1 仅辅助、V3/V7 部分可判） | 未验证 |
| 水下折射影响 | 未验证 |
| 配置表 4 个阈值列标定 | 未标定 |
| 左右峰差 >5 帧分别记录 | 未实现 |
| feet_break_surface / dk_after_feet_out | 未实现 |
| hip_knee_phase | 未实现 |
| 难负样本 N3 收腿不全 / 窄蹬腿 / 仅上收 | 未验证 |
| 与 001/003 同时命中时的展示 | 未定义（规则侧） |
| 端上时延 | 未验证 |

建议顺序：

1. 规则侧确认 `kneeRecoveryMaxDeg`、两列最短相位与 `minViolationCount` 的标定值（当前均为未标定/结构值）。
2. 数据侧补 `underwater` 段、蹬夹结束帧、左右脚峰值与 `feet_break_surface` / `dk_after_feet_out`。
3. 先标 V5 与 V1 两档，量出「V1 辅助计数」与 V5 判罚的一致率，再决定 V3/V7 是否升格。
4. 用 N3/窄蹬腿负样本量误报，再决定是否加膝关节外展/轴向的规则侧判据（属规则口径，本 Agent 不自行定）。

---

## 15. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| V0.1 | 2026-12-28 | 首版：相位门控 + 峰值计数 + 四项特征 + 合成测试 + DEMO 适配；规则卡缺失，口径为假设 |
| V0.2 | 2026-12-28 | 按规则卡 V0.1 / 规则定义表 / 配置表 V0.376 / 视角矩阵对齐：字段重命名、underwater 事件窗、视角等级、膝角回收条件、门槛参数与阈值来源；新增 knee-folded 用例；输出差异清单 |

---

## 16. 声明

- 未使用真实比赛数据验证；配置表 4 个 KICK-004 阈值列均未标定；不得作为判罚依据或对外材料。
- 输出为「疑似提示 + 证据帧」，规则状态 draft，不替代裁判与救生员。
- 动作描述只描述现象，不做医疗诊断。
