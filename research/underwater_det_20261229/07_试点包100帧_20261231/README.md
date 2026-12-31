# 水下检测标注试点包（100 帧）

UW-DET-PILOT-001 · V0.01 · 2026-12-31

一个能直接交给标注员的闭环包：原始帧 → 预标注 → 说明文档 → 校验脚本 → 工时回填表。
本轮只做数据与流程，**不训练、不改 sports_demo、不发版**。

---

## 1 目录

```
07_试点包100帧_20261231/
├── README.md                        ← 本文件
├── frames/                          100 张原始帧（8.8 MB）
│   └── UW-P001_f00062.jpg …         文件名 = 包内序号 + 源片帧号
├── preannot/
│   ├── pilot_cvat.xml               ★ CVAT 1.1 预标注（框 + 23 点 + 属性），直接上传
│   ├── pilot_kpts133.csv            133 点逐点坐标 / 置信度 / 可见性（含不可见点的框心坐标）
│   ├── pilot_boxes.csv              框坐标 / 置信度 / 长宽比
│   ├── pilot_index.csv              每帧分层档位、可见点数、优先级、预标注自评
│   └── pilot_stats.json             抽样统计
├── docs/
│   ├── 06_试点包标注说明_V0.01_20261231.docx     ★ 给标注员的说明（5 页）
│   └── 07_预标注工效测算_V0.01_20261231.xlsx     ★ 工时模型 + 计时表 + 敏感性
├── tools/
│   ├── check_annotations.py         ★ 校验脚本（纯标准库）
│   ├── cvat_p0_verify.py            ★ P0 导入验证：结构自检 + Datumaro 解析 + 叠加图
│   ├── cvat_roundtrip_diff.py       ★ 导入往返一致性核对（8 项 PASS/FAIL）
│   ├── cvat_to_yolo_pose.py         ★ CVAT → YOLO-pose（时间分块划分 + 评测集排除）
│   ├── make_worklist.py             按优先级生成排班表（P1 第 0 步）
│   ├── pilot_workload_report.py     工时与修正率统计（读计时表）
│   ├── make_iaa_smoke.py            模拟第二标注员（只验证 --other 通路，非 IAA）
│   └── 计时表.csv                   100 帧计时模板（回填用）
└── reports/
    ├── check_preannot.csv           预标注自检：逐帧问题清单
    ├── check_summary_preannot.csv   预标注自检：汇总
    ├── p0_verify.json               P0 验证结果（结构 0 问题 / 导入 100-92-92 / 往返一致）
    ├── p0_evidence.log              P0 五条命令的完整终端输出
    ├── p0_overlay_*.png             6 张叠加图（框 + 23 点 + 编号）
    ├── cvat_roundtrip_export.xml    往返导出的 XML（一致性核对的 B 文件）
    └── dual_agreement.csv           双标逐帧 IoU / 点距（模拟乙，仅验证通路）
```

## 2 素材与抽样口径

- 源片：`蛙泳_游进_正确 1-水下.mp4`，**实测 1280×720 / 100 fps / 18.87 s**。
  ⚠️ 口径更正：分析环境里这条素材是 **1280×720 的转码副本**（1.93 Mbps，FFmpeg 派生）；
  原片确为 4K（3840×2160 / 118.42 Mbps，MD5 已核对）。本包的抽样与"看不清"尺度按 720p 副本定。
  若改用 4K 源重做，抽样与尺度需重定。
- 可用段：1.77–16.62 s；抽帧率 33.33 fps，对应源帧 f_00060–f_00555，共 **496 帧候选**。
- 抽样：按「距离（框宽归一化 5 档）× 状态（正常 / 部分遮挡 / 严重）」分格，格内按时间等分位取帧，
  相邻帧至少间隔 3 帧（0.09 s），**不扎堆**。空标注帧固定 8 帧。

| 距离档 | 帧数 | 状态档 | 帧数 |
|---|---|---|---|
| 远景 w<0.10 | 6 | 正常（可见点 ≥12） | 30 |
| 中远 0.10–0.18 | 10 | 部分遮挡（6–11） | 20 |
| 中 0.18–0.30 | 50 | 严重（越界/框错/点<6） | 42 |
| 中近 0.30–0.45 | 20 | 空标注 | 8 |
| 近景 w>0.45 | 6 | | |
| 空标注 | 8 | | |

抽的是源片真实分布，**故意保留难帧**。可见点均值 10.4 个/帧。

## 3 预标注怎么来的

现网同一套模型：

- 框：`yolov8n-pose-640.onnx`（与 sports_demo 上线权重同一个文件），含原有级联（0.35 / 兜底 0.22 / 旋转复核 / NMS 0.45）
- 点：`RTMPose-m wholebody 133 点`，翻转 TTA 两遍
- 导出：CVAT 里只放 **23 点**（COCO-17 + 足 6），因为 133 点里 68 个面部、42 个手部本轮不标（02 号清单 K-03/K-04）；
  全部 133 点的坐标与置信度在 `pilot_kpts133.csv`，没有丢
- 置信度：框上写 `conf`（模型分数）、`priority`（high/normal）；点集上写 `conf_mean`、`n_vis`
- 不可见点（置信度 <0.3）统一导出到**框心**，副表 `visible=0`。框心那堆点就是"这里待定"

## 4 为什么选 CVAT 1.1 XML（而不是 COCO JSON）

| 方案 | 能不能装下我们的东西 | 结论 |
|---|---|---|
| **CVAT for images 1.1** | 任意点数（23/133 都行）、每形状可挂自定义属性（置信度、优先级）、能原样导出再导入 | **选它** |
| COCO keypoints | 固定 17 点骨架、点只有 v(0/1/2)、没有置信度字段、导出会丢 shape 身份 | 不合适 |
| Label Studio JSON | 灵活但要重写转换与质检脚本，团队现有流程是 CVAT | 不划算 |

已知限制：CVAT 的 points 形状只能给**整组点**一个 `occluded`，装不下"第 7 个点看不见"。
所以可见性记在副表，说明文档 2.3 节写清了；若 CVAT ≥2.4，可改用 skeleton 标签，届时取消副表约定。

## 5 怎么用（三步）

```bash
# 1) 导入：CVAT 新建 task → 上传 frames/ → 建 person、pose23 两个 label（属性名见说明 7 节）
#     → Upload annotation → 选 "CVAT 1.1" → 上传 preannot/pilot_cvat.xml
# 2) 标注：先做 priority=high 的帧；按 pilot_index.csv 的 n_vis23 升序，可见点最少的先做
# 3) 自检（交标前必跑）：
python3 tools/check_annotations.py --xml 你的标注.xml --frames frames \
        --ref preannot/pilot_cvat.xml --out reports/check_mine.csv --out-summary reports/sum_mine.csv
# 双人重叠帧一致性：
python3 tools/check_annotations.py --xml 甲.xml --other 乙.xml --frames frames
```

校验脚本判据（E=必须改，W=待确认）：框越界、长宽比越界、框过小、点数≠23、点在框外（外扩 12%）、
可见点挤成一团、同帧重复/重叠框、整帧无标注、可见点<6、与预标注对比的漏框/多框/框偏小/框位移。

## 6 预标注自检结果（包内 reports/check_preannot.csv）

| 项 | 值 |
|---|---|
| 帧数 | 100 |
| 完全无问题 | 46 帧（46.0%） |
| E 级通过率 | 71.0%（29 帧有必须改的错） |
| E_BOX_ASPECT 长宽比越界 | 14 处 |
| E_KPT_OUT 点落框外 | 14 处 |
| E_KPT_CLUSTER 点成团 | 5 处 |
| W_KPT_FEW 可见点<6 | 25 处 |
| W_EMPTY_FRAME 待确认空帧 | 8 处 |

也就是说：**预标注能省时间，但一半以上的帧仍要动手**——这与"画对率 28.3%"的结论一致。

## 7 工效能省多少（docs/07 表）

数量全部实测，只有"单个动作秒数"需要人计时：

- 全标：92 个框 + 1044 个可见点 + 8 帧空标注确认
- 预标注：复核 100 帧 + 改 14 个不合格框 + 拖正 712 个低分点 + 确认 1072 个"框心待定"点
- 占位锚点下：全标 ≈9120 s（2.5 h）vs 预标注 ≈5604 s（1.6 h），**省 38.6%**
- 秒数整体 ×0.5 / ×2 时，节省比例不变（数量固定），所以"省三成多"不依赖具体秒数，
  但"省多少分钟"依赖——必须用 `tools/计时表.csv` 掐 10 帧回填到 07 表黄色格。

## 8 复现

以下命令在 `research/underwater_det_20261229/` 下执行：

```bash
# 预标注 + 抽样（需 mmpose 环境：/tmp/venv_mm，脚本 scripts/make_pilot_pack.py）
python3 scripts/make_pilot_pack.py --out 07_试点包100帧_20261231
# 自检报告
cd 07_试点包100帧_20261231/tools && python3 check_annotations.py \
   --xml ../preannot/pilot_cvat.xml --frames ../frames \
   --out ../reports/check_preannot.csv --out-summary ../reports/check_summary_preannot.csv
# 文档
python3 scripts/make_docx_pilot_guide.py
python3 scripts/make_xlsx_pilot_effort.py
```

## 9 P0 导入验证（2026-12-31 补，实测）

本环境无 docker，起不了 CVAT 服务端，改用两条互不依赖的路径证明 XML 合法可解析：
严格结构校验器 + Datumaro 1.12.0 的 cvat extractor（CVAT 官方解析库），再把解析结果画回原图。

```bash
# 1 结构自检 + Datumaro 导入 + 往返 + 叠加图
python3 tools/cvat_p0_verify.py --xml preannot/pilot_cvat.xml --frames frames --out-dir reports
# 2 导入往返一致性（标注员导进 CVAT 后再导出，跑这条对比）
python3 tools/cvat_roundtrip_diff.py --a preannot/pilot_cvat.xml --b reports/cvat_roundtrip_export.xml
# 3 校验（自检 / 对预标注 / 双标）
python3 tools/check_annotations.py --xml preannot/pilot_cvat.xml --frames frames
python3 tools/check_annotations.py --xml preannot/pilot_cvat.xml --other reports/iaa_smoke_B.xml
# 4 转训练集（自动排除 08 号文评测集）
python3 tools/cvat_to_yolo_pose.py --xml preannot/pilot_cvat.xml --frames frames \
    --out /tmp/ds --exclude-eval ../08_4K复跑_20261231/out_4k/per_frame_base_p192.csv
```

实测结果：结构自检 0 问题；解析 100 image / 92 box / 92 points / 每点集 23 点；
属性 conf、priority、conf_mean、n_vis 各 92 个；往返导出再导入计数一致；逐对象核对 8/8 PASS，坐标最大偏差 0.000 px。

两个必须知道的事实：

1. **预标注框不是真值**。92 个框里 14 个可见点为 0（水面反光误检），25 个可见点 <6。
   直接拿去训练会把反光教成"人"。P1 的第一件事就是删这些框。
2. **试点 100 帧基本都在评测集区间内**。转训练集时 91/92 帧被判为 `eval_overlap`
   （08 号文固定评测集 623 帧覆盖 0–18.88 s，本包 1.86–16.62 s 全落在里面）。
   所以本包只能用来验流程、量工时，不能当训练数据。

另修正一个缺陷：`UW-P025_f00178` 的框 xbr=1280.1，超画幅 0.1 px，已裁到 1280.0，
并在 `scripts/make_pilot_pack.py` 加了 clamp。

## 10 已知边界

- 本包基于 720p 副本；4K 切块路线已由 08 号文单独复跑，不用本包验证。
- 预标注只有一条素材、一个机位（V5 水下斜侧），换池子/换机位要重抽。
- 点可见性存在副表而非 CVAT 内部，导入 CVAT 的人看不到逐点可见性，只能看 `n_vis` 汇总。
- 工时模型里的秒数是占位锚点，不是实测；正式报价前必须回填。
- 未改 sports_demo、未发版、未训练。
- CVAT 服务端真实导入未实测（无 docker）；`--other` 双标通路已用模拟数据验证，真实 IAA 需第二个人工标注。
