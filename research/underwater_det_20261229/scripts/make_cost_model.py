#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《水下检测微调：可行性与成本测算 V0.01》docx + 成本模型 xlsx。

约定：
- 帧数取自 02_水下检测标注需求清单（BL-001~BL-008）；
- 标注速率为行业口径估算，本项目无实测，全部标"估算"，由试点 100 帧校准；
- 端侧门槛的"现状值"取本机 Node/ONNX Runtime 实测（非浏览器实测），已标注。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import set_run, para, h1, h2, bullet, table, caption  # noqa: E402

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Pt, Cm, RGBColor
from docx.oxml.ns import qn
import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DOCX = os.path.join(ROOT, '04_水下检测微调可行性与成本测算_V0.01_20261229_草案.docx')
XLSX = os.path.join(ROOT, '04附件_微调工作量与成本测算模型_V0.01.xlsx')
HEAD_FONT, BODY_FONT = '微软雅黑', '宋体'

# ---------------------------------------------------------------- 参数（唯一事实源）
DAY_S = 8 * 3600            # 人天 = 8h
EFF = 0.60                  # 有效标注系数（返工/加载/切段/沟通损耗）
QA = 0.20                   # 质检占标注工时比例
SPEED = {                   # 单帧标注秒数（估算，非实测）
    'box': 15,              # 逐帧手框，水下低对比
    'kpt23': 120,           # 框 + COCO17 + 足6
    'kpt17': 100,           # 框 + COCO17（水上）
    'kpt42': 210,           # 双手各21点
    'neg': 4,               # 空标注（确认无人）
    'k133_mul': (3.5, 5.0),  # 133 点相对 23 点的单帧工时倍率（区间）
}
SPEED_RANGE = {'box': (10, 20), 'kpt23': (90, 150), 'kpt17': (70, 130),
               'kpt42': (150, 300), 'neg': (2, 5)}

# 数据量：P0
P0_BOX_ONLY = 900           # 只标框的帧（含负样本 300）
P0_NEG = 300
P0_KPT23 = 1623             # BL-001 子集 600 + BL-002 400 + BL-005 623
P0_KPT23_ALT = 2223         # 若 BL-001 全部 1200 帧都标点
P1_KPT23 = 900              # V6/V7/V8 各 300
P1_KPT17 = 800              # 水上 4 视角各 200
P2_KPT42 = 200

# GPU：YOLOv8n-pose @960，3200 图含负样本
EPOCH_S_640, EPOCH_S_960 = 40, 90
EPOCHS = 200
N_RUNS_SEARCH = 8
SEARCH_EP = 100
GPU_PRICE = (2.0, 3.5)      # 元/GPU·h，4090 云市场价区间（需后端确认单价）
GPU_PRICE_A100 = (8.0, 12.0)
RTMPOSE_H = (6.0, 9.0)      # 单次 133 点微调机时
N_RUNS_POSE = 3

# 端侧现状（本机实测）
CUR_SIZE_MB = 12.9
CUR_DET_MS = 99.9
CUR_EQ_MS = 182.0
CUR_PASSES = 2.71


def fdays(frames, sec, eff=EFF):
    return frames * sec / eff / DAY_S


def calc():
    d = {}
    d['p0_kpt23'] = fdays(P0_KPT23, SPEED['kpt23'])
    d['p0_boxonly'] = fdays(P0_BOX_ONLY - P0_NEG, SPEED['box']) + fdays(P0_NEG, SPEED['neg'])
    d['p0_low'] = fdays(P0_KPT23, SPEED_RANGE['kpt23'][0]) + fdays(P0_BOX_ONLY, SPEED_RANGE['box'][0])
    d['p0_high'] = fdays(P0_KPT23, SPEED_RANGE['kpt23'][1]) + fdays(P0_BOX_ONLY, SPEED_RANGE['box'][1])
    d['p0_main'] = d['p0_kpt23'] + d['p0_boxonly']
    d['p0_qa'] = d['p0_main'] * QA
    d['p0_dbl'] = 100 * SPEED['kpt23'] * 2 / EFF / DAY_S      # 双标一致性 Q-06
    d['p0_total'] = d['p0_main'] + d['p0_qa'] + d['p0_dbl']
    d['p0_alt'] = fdays(P0_KPT23_ALT - P0_KPT23, SPEED['kpt23'])   # 若全标点

    d['p1'] = fdays(P1_KPT23, SPEED['kpt23']) + fdays(P1_KPT17, SPEED['kpt17'])
    d['p1_total'] = d['p1'] * (1 + QA)
    d['p2'] = fdays(P2_KPT42, SPEED['kpt42'])
    d['p2_total'] = d['p2'] * (1 + QA)
    d['all_total'] = d['p0_total'] + d['p1_total'] + d['p2_total']

    # 133 点方案
    mul = sum(SPEED['k133_mul']) / 2
    d['k133_mul'] = mul
    d['p0_133'] = d['p0_kpt23'] * mul
    d['p0_133_total'] = (d['p0_133'] + d['p0_boxonly']) * (1 + QA) + d['p0_dbl'] * mul

    # GPU
    d['train_h'] = EPOCHS * EPOCH_S_960 / 3600
    d['search_h'] = N_RUNS_SEARCH * SEARCH_EP * EPOCH_S_960 / 3600
    d['gpu_det'] = d['train_h'] + d['search_h'] + 2
    d['gpu_det_lo'] = (d['train_h'] + d['search_h']) * 0.8 + 2
    d['gpu_pose'] = RTMPOSE_H[0] * N_RUNS_POSE
    d['gpu_pose_hi'] = RTMPOSE_H[1] * N_RUNS_POSE
    d['cost_lo'] = d['gpu_det_lo'] * GPU_PRICE[0]
    d['cost_hi'] = d['gpu_det'] * GPU_PRICE[1]
    d['cost_pose_lo'] = (d['gpu_det_lo'] + d['gpu_pose']) * GPU_PRICE[0]
    d['cost_pose_hi'] = (d['gpu_det'] + d['gpu_pose_hi']) * GPU_PRICE[1]
    return d


def scen():
    """出图率情景：新召回 × 框内姿态可用率（现测 0.283/0.640 = 0.442）。"""
    cur_pose_use = 0.283 / 0.640
    rows = [
        ('保守', 0.80, 0.55, '只微调检测，框变准但姿态侧折损改善有限'),
        ('基准', 0.88, 0.65, '检测召回 0.88 + 框准确带来的姿态可用率提升'),
        ('乐观', 0.92, 0.72, '检测接近饱和，且关键点置信度随框改善同步上升'),
    ]
    out = [(n, r, u, r * u, why) for n, r, u, why in rows]
    return cur_pose_use, out


# ---------------------------------------------------------------- docx
def build_docx(d):
    doc = Document()
    sec = doc.sections[0]
    sec.top_margin = Cm(2.0)
    sec.bottom_margin = Cm(2.0)
    sec.left_margin = Cm(2.2)
    sec.right_margin = Cm(2.2)

    st = doc.styles['Normal']
    st.font.name = BODY_FONT
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY_FONT)

    # 封面
    para(doc, '水下视角检测器微调：可行性与成本测算', size=21, bold=True, align='center',
         indent=False, font=HEAD_FONT, space_after=6)
    para(doc, 'V0.01 · 草案 · 2026-12-29', size=11, align='center', indent=False, color=(0x60, 0x60, 0x60))
    para(doc, '《冠军路》AI 算法工程师 · 供产品、规则与数据、后端、边缘部署四方评审',
         size=9.5, align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)

    meta = [
        ('文档编号', 'UW-DET-COST-001'),
        ('版本 / 状态', 'V0.01 / 草案（待评审，未计入任何已批准预算）'),
        ('前置文档', '01 微调方案 V0.01、02 标注需求清单 V0.01、03 工程层消融 V0.01'),
        ('范围', '只做测算与门槛定义；不排训练、不改 DEMO、不发版'),
        ('数字性质', '帧数=清单实数；速率/机时=估算（区间）；端侧现状值=本机 Node 实测（非浏览器实测）'),
        ('需他方确认', 'GPU 单价（后端）、判罚侧验收口径（规则与数据）、端上回归环境（边缘部署）'),
    ]
    table(doc, ['项', '内容'], meta, [3.2, 13.0], size=8.6)

    # 1 结论
    h1(doc, '1 结论先行')
    para(doc, '不能根治。检测侧微调能修的是"框框错"这一类，修不了折射、贴壁近景、剪影与"人根本不在画里"的帧。'
              '按下面的推演，只微调检测器，出图率的合理落点是 55%–60%（基准 57%），代价是 16 人天标注 + 约 27 GPU·h；'
              f'想再往上到 65% 量级必须同时微调姿态模型（133 点），标注成本乘以约 {d["k133_mul"]:.1f} 倍到 {d["p0_133_total"]:.0f} 人天。')
    bullet(doc, f'标注（P0，检测侧，23 点）：框 {900 + 300} 帧 + 点 {P0_KPT23} 帧，合计约 {d["p0_total"]:.0f} 人天（区间 '
                f'{d["p0_low"] * 1.2:.0f}–{d["p0_high"] * 1.2:.0f} 人天）。')
    bullet(doc, f'GPU：检测侧 {d["gpu_det_lo"]:.0f}–{d["gpu_det"]:.0f} GPU·h，费用约 ¥{d["cost_lo"]:.0f}–{d["cost_hi"]:.0f}'
                f'（4090 云，单价待后端确认）；含 133 点姿态微调则 {d["gpu_det_lo"] + d["gpu_pose"]:.0f}–'
                f'{d["gpu_det"] + d["gpu_pose_hi"]:.0f} GPU·h、¥{d["cost_pose_lo"]:.0f}–{d["cost_pose_hi"]:.0f}。')
    bullet(doc, '端侧硬门槛：体积 ≤14.0 MB、单次检测 p50 ≤100 ms、单帧等效 ≤200 ms。'
                '上一轮已证 960 输入使单帧 182→286 ms，直接不过，所以微调必须锁 640 部署。')
    bullet(doc, '上线判据只有一条：冻结评测集上 8 项硬门槛全过 + 浏览器端实测过 + 回滚开关就绪。'
                '任一不过就保留现网模型，只上后处理组合（已实测画对 31.6%、画错 0、+16% 耗时）。')

    # 2 情景推演
    h1(doc, '2 微调能到什么程度：三情景推演')
    cur, rows = scen()
    para(doc, '推导链只有一步乘法：出图率 = 框级召回 × 框内姿态可用率。当前实测 '
              f'画对 28.3% ÷ 出框 64.0% = {cur:.3f}，即框对了也只有 44% 的帧能让关键点过门槛——'
              '这一项由 RTMPose 决定，只微调检测器不会直接改善它，只能通过"框更准"间接抬升。')
    table(doc, ['情景', '框级召回', '框内姿态可用率', '出图率', '成立条件'],
          [[n, f'{r:.0%}', f'{u:.0%}', f'{r * u:.1%}', why] for n, r, u, _, why in rows],
          [2.2, 2.6, 3.2, 2.4, 5.8], size=8.4)
    caption(doc, '表 1 出图率情景推演。召回与可用率均为假设值，不是实测；上线前必须用微调后的真实召回替换重算。')
    para(doc, f'三个情景的差别全在"姿态可用率"这一列，而它恰恰是检测微调管不到的。'
              f'这也是为什么基准情景只有 {rows[1][3]:.0%}：把召回从 64% 拉到 88%，天花板仍在 60% 附近。'
              '要突破这一层，得对姿态模型动刀，而 133 点的标注成本是 23 点的 3.5–5 倍。')

    # 3 数据量
    h1(doc, '3 需要标多少：框与点分开算')
    para(doc, '下表把 02 清单的 BL 条目折算成"帧数 × 内容"，框与关键点分开计，因为两者单价差 8 倍。'
              'BL-003 与 BL-001 是同一批帧的两次口径描述（一处写"框+23 点 1200 帧"，一处写"23 点 600 帧"），'
              '本次按"框全标 1200、点只标其中 600"执行，此口径需数据工程师确认。')
    rows3 = [
        ['BL-001', 'V5 水下斜侧 训练', '1200', '1200（其中 600 加标点）', '3 fps'],
        ['BL-002', '水下事件段 训练', '400', '400', '10 fps'],
        ['BL-004', '负样本（空标注）', '300', '0', '1 fps'],
        ['BL-005', '冻结评测集', '623', '623', '33 fps 全帧'],
        ['P0 合计', '——', '2523', str(P0_KPT23), '——'],
        ['P1 · BL-006', 'V6/V7/V8 各 300', '900', '900', '3 fps'],
        ['P1 · BL-007', '水上 4 视角（只评测）', '800', '800（17 点）', '3 fps'],
        ['P2 · BL-008', '手部窗口', '200', '200（42 点）', '选标'],
    ]
    table(doc, ['条目', '用途', '框帧数', '关键点帧数', '抽帧率'], rows3, [2.6, 4.4, 2.2, 4.2, 2.8], size=8.4)
    caption(doc, '表 2 标注量折算。P0 框帧 2523（其中 1623 帧带 23 点）；P1 1700 帧；P2 200 帧。')
    para(doc, f'如果按 BL-001 原文口径把 1200 帧全部加标点，点的帧数变成 {P0_KPT23_ALT}，'
              f'P0 工时 +{d["p0_alt"]:.1f} 人天。建议先按 1623 走，因为 PCK 的分母不需要 1200 帧。')

    # 4 人天
    h1(doc, '4 工作量：多少个人天')
    para(doc, '速率是行业口径估算——本项目零标注历史，没有任何一条实测记录，所以下表每个速率都给区间而非点值。'
              '有效系数 0.6 覆盖返工、素材加载、切段与沟通损耗；质检按工时 20% 另计。'
              '正式执行前必须先跑清单里的 BL-000 试点 100 帧，用实测速率重算整张表。')
    table(doc, ['环节', '帧数', '单帧秒数（估算区间）', '人天（点估）', '说明'],
          [['框（只框）', str(P0_BOX_ONLY - P0_NEG), '10–20', f'{fdays(600, SPEED["box"]):.1f}', '逐帧手框'],
           ['负样本（空标注）', str(P0_NEG), '2–5', f'{fdays(300, SPEED["neg"]):.1f}', '确认无人'],
           ['框 + 23 点', str(P0_KPT23), '90–150', f'{d["p0_kpt23"]:.1f}', 'P0 主体成本项'],
           ['质检（20%）', '—', '—', f'{d["p0_qa"]:.1f}', 'Q-01~Q-09'],
           ['双标一致性', '100×2 人', '120', f'{d["p0_dbl"]:.1f}', 'Q-06，必须做'],
           ['P0 合计', '—', '—', f'{d["p0_total"]:.1f}', f'区间 {d["p0_low"] * 1.2:.0f}–{d["p0_high"] * 1.2:.0f}'],
           ['P1 合计', '1700', '70–150', f'{d["p1_total"]:.1f}', '多视角 + 水上评测'],
           ['P2 合计', '200', '150–300', f'{d["p2_total"]:.1f}', '手部，可选'],
           ['全量合计', '—', '—', f'{d["all_total"]:.1f}', 'P0+P1+P2'],
           ['若加 133 点', str(P0_KPT23), f'×{d["k133_mul"]:.2f}', f'{d["p0_133_total"]:.1f}', '仅 P0 部分']],
          [3.4, 2.4, 3.6, 2.4, 4.6], size=8.2)
    caption(doc, '表 3 工时测算。点估含有效系数 0.6 与质检 20%；区间按最慢/最快速率计。速率全部为估算。')
    para(doc, f'两个判断：一是 P0 的 {d["p0_total"]:.0f} 人天里 {d["p0_kpt23"]:.0f} 人天（'
              f'{d["p0_kpt23"] / d["p0_total"]:.0%}）花在关键点上，框本身几乎不花钱——因为框可以按 3 fps 抽，点不能少；'
              f'二是 133 点方案要 {d["p0_133_total"]:.0f} 人天，是 23 点方案的 {d["p0_133_total"] / d["p0_total"]:.1f} 倍，'
              '而它买到的是姿态侧能力，属于另一条线，不该挤在同一批预算里谈判。')

    # 5 GPU
    h1(doc, '5 GPU 机时与费用')
    para(doc, f'按 3200 张（含负样本）、yolov8n-pose、960 输入、200 epoch 计：单 epoch 约 {EPOCH_S_960} 秒（4090，估算），'
              f'最终训练约 {d["train_h"]:.1f} 小时；搜参 8 组按 100 epoch 短程计约 {d["search_h"]:.0f} 小时。'
              '搜参不能省——上一轮证明外扩、时间连续性这类改动会让指标反向，不搜就是赌。')
    table(doc, ['项', '机时（GPU·h）', '说明'],
          [['最终训练（960，200 ep）', f'{d["train_h"]:.1f}', f'640 约 {EPOCH_S_640 * EPOCHS / 3600:.1f} h'],
           ['搜参 8 组（100 ep 短程）', f'{d["search_h"]:.0f}', '分辨率/增强/损失权重'],
           ['推理回归（离线）', '≈2', '冻结集逐版本重跑'],
           ['检测侧合计', f'{d["gpu_det_lo"]:.0f}–{d["gpu_det"]:.0f}', '——'],
           ['133 点微调（可选）', f'{d["gpu_pose"]:.0f}–{d["gpu_pose_hi"]:.0f}', f'{N_RUNS_POSE} 次 × {RTMPOSE_H[0]}–{RTMPOSE_H[1]} h'],
           ['费用（4090 云）', f'¥{d["cost_lo"]:.0f}–{d["cost_hi"]:.0f}', f'单价 {GPU_PRICE[0]}–{GPU_PRICE[1]} 元/h，待后端确认'],
           ['费用（A100 参考）', f'¥{d["gpu_det_lo"] * GPU_PRICE_A100[0]:.0f}–{d["gpu_det"] * GPU_PRICE_A100[1]:.0f}',
            'n 级模型用不上，仅作上限参考']],
          [4.6, 4.0, 7.8], size=8.4)
    caption(doc, '表 4 GPU 机时与费用。机时为按单 epoch 秒数外推的估算，未含数据加载与失败重跑；单价未核实。')
    para(doc, f'费用本身不是瓶颈——检测侧训练不到 {d["cost_hi"]:.0f} 元。真正的成本在标注的 '
              f'{d["p0_total"]:.0f} 人天，按 500 元/人天外包口径约 ¥{d["p0_total"] * 500:.0f}；'
              '这才是决定"做不做"的量级，GPU 只是零头。')

    # 6 端侧门槛
    h1(doc, '6 端侧回归硬门槛与回滚条件')
    para(doc, '下表"现状"列是本机 Node + ONNX Runtime CPU（5 线程）实测，不是浏览器实测。'
              '浏览器端（WASM/WebGPU）本环境无 GPU，WebGPU 一列没有任何实测，只作量级参考。'
              '上线判定必须以边缘部署工程师的浏览器真机回归为准。')
    table(doc, ['编号', '门槛', '阈值', '现状（实测/推定）', '不过的处理'],
          [['G1', '框级召回（IoU≥0.5，V5 冻结集）', '≥0.90', '0.64', '不上线'],
           ['G2', '框宽覆盖中位（pred/gt）', '0.95–1.05', '0.236/0.56 ≈ 0.42', '不上线'],
           ['G3', '异常框比例（w/h<0.7 或 >4）', '≤3%', '17.8%', '不上线'],
           ['G4', 'PCK@0.2（23 点）', '≥85%', '未测（无真值）', '不上线'],
           ['G5', '负样本帧误检率', '≤3%', '未测', '不上线'],
           ['G6', '模型体积', '≤14.0 MB', '12.9 MB', '量化或放弃'],
           ['G7', '单次检测耗时 p50（640，5 线程）', '≤100 ms', '99.9 ms', '放弃该权重'],
           ['G8', '单帧等效耗时（含级联+姿态）', '≤200 ms', '182 ms', '放弃该权重'],
           ['G9', '浏览器/Node 差值', '≤15%', '未测', '以浏览器为准重判']],
          [1.2, 5.0, 2.6, 3.6, 4.0], size=8.2)
    caption(doc, '表 5 端侧硬门槛。G6–G8 现状值为本机实测；G4/G5/G9 需冻结标注集与浏览器环境才能测，当前为"未测"。')
    para(doc, 'G7/G8 是这次最容易被忽略的一条：960 输入会让单帧从 182 ms 涨到 286 ms，'
              '模型再准也过不了门槛。所以微调方案已经锁定 640 部署，960 只用于离线对照。')
    h2(doc, '6.1 回滚条件（任意一条触发即回滚权重，不回滚后处理）')
    bullet(doc, 'G1–G8 任一未过，或浏览器端实测比 Node 慢 20% 以上。')
    bullet(doc, '上线后 2 周内，出图率或误报率相对现网回归超过 5 个百分点。')
    bullet(doc, '新权重在任一已交付场馆的场景上出现"骨骼画到池壁/救生椅上"的可见误检（用户可见，零容忍）。')
    bullet(doc, '回滚包：现网 yolov8n-pose.onnx + 后处理配置，一个开关切回，不重新发版。')

    # 7 分阶段验收线
    h1(doc, '7 分阶段验收线：训练到哪一步算可上线')
    table(doc, ['阶段', '内容', '投入', '达标线', '达不到怎么办'],
          [['L0', '现网', '已投入', '出图 44.0%，画对 28.3%，画错 15.7%', '——'],
           ['L1', '只上后处理（时间连续性 + 闸门 + 定向外扩）', '2–3 人天工程，0 标注',
            '画对 ≥31%，画错 0，单帧 ≤200 ms', 'L1 本身是兜底，不存在"达不到"'],
           ['L2', '微调检测 v1（P0 数据）', f'{d["p0_total"]:.0f} 人天 + ≈{d["gpu_det"]:.0f} GPU·h',
            '出图 ≥55%、画对 ≥40%、PCK ≥85%、异常框 ≤3%（G1–G8 全过）', '保留现网模型，只留 L1'],
           ['L3', '加姿态 133 点微调（P1/P2 数据）',
            f'+{d["p0_133_total"]:.0f} 人天 + {d["gpu_pose"]:.0f}–{d["gpu_pose_hi"]:.0f} GPU·h',
            '出图 ≥65%、PCK ≥90%', '停在 L2']],
          [1.2, 5.4, 3.6, 4.0, 3.2], size=8.2)
    caption(doc, '表 6 分阶段验收线。L2 的"出图 ≥55%"是在基准情景 57% 上打折留的缓冲，是"能拿出来卖"的最低线，不是目标值。')
    para(doc, '顺序不能倒：L1 现在就能做，且不依赖任何标注；L2 要等 16 人天标注到货。'
              '这也是我建议先上 L1 的原因——它是唯一在数据没到位时还能交付的确定性收益，'
              '而且它把"画错"从 15.7% 压到 0，消掉的正是用户最扎眼的那类问题。')

    # 8 不能保证
    h1(doc, '8 微调不能保证什么')
    para(doc, '这一节比前面任何一张表都重要，因为它决定了对用户的承诺边界。以下七条，微调都不解决：')
    bullet(doc, '折射定位偏差。水下斜侧 15°–30° 俯角下，屏幕位置与解剖真实位置差一个折射量；'
                '微调只能让框"看得见"，改不了光线路径。属 M7 折射校正。')
    bullet(doc, '贴壁近景与身体出画。身体横向已占 0.56 画幅时，框不可能同时覆盖全身又不出画；'
                '框覆盖率指标在这一档天然失效，出画的点也无法标注，只能靠 truncated 加权缓解。')
    bullet(doc, '完全剪影、强逆光、气泡遮挡 >50%。没有可标注信息，标了也是错的，属数据不可用而非模型不行。')
    bullet(doc, '远景（<3% 画幅）。本次已算过：输入侧恒为 179 px/m，5% 画幅时人体只有几十像素，'
                '检出提升不等于可用性提升。')
    bullet(doc, '跨池泛化。水色、浊度、灯位一变，效果回到未知；只能靠补拍覆盖，微调不保证新池子。')
    bullet(doc, '浏览器侧那 8 个百分点。离线复现 44.0% 对现网 51.8%，差在解码与绘制链路，训练侧看不见，'
                '必须端上回归单独验证。')
    bullet(doc, '本片 36% 的整段无框帧。其中一部分是泳者极小或不在画内，属内容问题，任何权重都救不回来。')

    # 9 来源
    h1(doc, '9 数字来源与不确定性登记')
    table(doc, ['数字', '来源', '性质', '置信度'],
          [['帧数 1200/400/300/623/900/800/200', '02 清单 BL-001~BL-008', '实数', '高'],
           ['速率 10–20 / 90–150 / 70–130 / 150–300 s', '行业口径 + 水下低对比经验修正', '估算', '低，试点校准'],
           ['有效系数 0.60、质检 20%', '同类项目经验值', '估算', '中'],
           ['单 epoch 40/90 s（4090）', 'n 级模型常规量级外推', '估算', '中，未在本机实测'],
           ['GPU 单价 2.0–3.5 元/h', '云市场公开价区间', '估算', '需后端确认'],
           ['现状体积/耗时 12.9 MB、99.9 ms、182 ms', '上一轮本机 Node 实测', '实测', '高（限本机）'],
           ['现网 51.8% 出图率', '用户提供', '引用', '中，未在本环境复现'],
           ['情景召回 0.80/0.88/0.92、可用率 0.55/0.65/0.72', '假设推演', '假设', '未验证，必须替换为实测'],
           ['WebGPU 性能', '无实测（本环境无 GPU）', '未验证', '——']],
          [5.6, 5.2, 2.4, 4.2], size=8.2)
    caption(doc, '表 7 数字登记。凡标"估算/假设/未验证"的数字，不得直接进入对外报价或承诺。')
    para(doc, '要改这张表只有一个办法：先跑 BL-000 试点 100 帧、实测每帧工时与框覆盖率分布，'
              '把第 4 节和表 1 的假设换成实测值，再重算。在那之前，这些数字只能用于"排不排得上优先级"的判断，'
              '不能用于"卖多少钱"的判断。')

    # 边界
    h1(doc, '10 边界与待确认')
    bullet(doc, '本文不改 DEMO 代码、不发版、不排训练期；权重训练与线上接入另行排期。')
    bullet(doc, 'G1–G5 的判据与阈值需与规则与数据工程师对齐后定稿；本文给的是建议值。')
    bullet(doc, '端侧 G6–G9 由边缘部署工程师在浏览器真机回归；本文的 Node 数值不能替代。')
    bullet(doc, 'GPU 单价、训练环境与模型仓库归后端；本文的费用区间为量级估算。')
    bullet(doc, '标注量与速率需数据工程师签字确认，BL-000 试点后回填实数。')

    doc.save(DOCX)
    print('saved', DOCX)


# ---------------------------------------------------------------- xlsx
def build_xlsx(d):
    wb = openpyxl.Workbook()
    thin = Side(style='thin', color='BFBFBF')
    bd = Border(left=thin, right=thin, top=thin, bottom=thin)
    hf = PatternFill('solid', fgColor='0B3D5C')
    hfont = Font(name='微软雅黑', size=9, bold=True, color='FFFFFF')
    inc = PatternFill('solid', fgColor='FFF2CC')   # 可改参数
    out = PatternFill('solid', fgColor='DEEAF6')   # 计算输出

    def sheet(name, header, rows, widths, fmts=None):
        ws = wb.create_sheet(name)
        ws.append(header)
        for i, c in enumerate(ws[1], 1):
            c.font = hfont
            c.fill = hf
            c.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
            c.border = bd
        for r in rows:
            ws.append(r)
        for row in ws.iter_rows(min_row=2):
            for c in row:
                c.border = bd
                c.font = Font(name='宋体', size=9)
                c.alignment = Alignment(vertical='center', wrap_text=True)
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[openpyxl.utils.get_column_letter(i)].width = w
        ws.freeze_panes = 'A2'
        ws.row_dimensions[1].height = 30
        return ws

    # 1 参数
    ws = sheet('1-参数', ['参数', '取值', '单位', '说明'],
               [['人天工时', DAY_S, '秒', '8 小时'],
                ['有效系数', EFF, '', '返工/加载/切段/沟通损耗'],
                ['质检比例', QA, '', '占标注工时'],
                ['速率·框', SPEED['box'], '秒/帧', '估算，试点校准'],
                ['速率·23点', SPEED['kpt23'], '秒/帧', '估算'],
                ['速率·17点', SPEED['kpt17'], '秒/帧', '估算'],
                ['速率·42点', SPEED['kpt42'], '秒/帧', '估算'],
                ['速率·空标注', SPEED['neg'], '秒/帧', '估算'],
                ['133点倍率', d['k133_mul'], '倍', '相对 23 点'],
                ['单epoch 640', EPOCH_S_640, '秒', '4090 估算'],
                ['单epoch 960', EPOCH_S_960, '秒', '4090 估算'],
                ['epoch 数', EPOCHS, '', ''],
                ['搜参组数', N_RUNS_SEARCH, '', ''],
                ['GPU 单价低', GPU_PRICE[0], '元/h', '待后端确认'],
                ['GPU 单价高', GPU_PRICE[1], '元/h', '待后端确认'],
                ['外包人天单价', 500, '元/人天', '仅作量级参考']],
               [16, 12, 10, 46])
    for r in range(2, ws.max_row + 1):
        ws.cell(r, 2).fill = inc

    # 2 工时（人天 = 帧数 × 速率 ÷ 有效系数 ÷ 人天秒数）
    P = "'1-参数'!"
    rows = [
        ['框（只框）', 600, f"=B2*{P}B5/{P}B3/{P}B2"],
        ['负样本', 300, f"=B3*{P}B9/{P}B3/{P}B2"],
        ['框+23点', P0_KPT23, f"=B4*{P}B6/{P}B3/{P}B2"],
        ['小计 P0（标注）', None, '=D2+D3+D4'],
        ['质检', None, f'=D5*{P}B4'],
        ['双标一致性（100 帧×2 人）', None, f'=200*{P}B6/{P}B3/{P}B2'],
        ['P0 合计', None, '=D5+D6+D7'],
        ['P1（900 帧 23 点 + 800 帧 17 点）', None, f'=(900*{P}B6+800*{P}B7)/{P}B3/{P}B2*(1+{P}B4)'],
        ['P2（200 帧 42 点）', None, f'=200*{P}B8/{P}B3/{P}B2*(1+{P}B4)'],
        ['全量合计', None, '=D8+D9+D10'],
        ['若 133 点（P0 点帧）', None,
         f'=((B4*{P}B6*{P}B10)/{P}B3/{P}B2+D2+D3)*(1+{P}B4)+D7*{P}B10'],
    ]
    ws = sheet('2-工时', ['环节', '帧数', '公式（人天）', '人天'], [], [32, 8, 30, 12])
    for i, r in enumerate(rows, start=2):
        ws.cell(i, 1, r[0])
        ws.cell(i, 2, r[1])
        c3 = ws.cell(i, 3, r[2].lstrip('='))
        c3.font = Font(name='Consolas', size=8, color='606060')
        c = ws.cell(i, 4)
        if r[2].startswith('='):
            c.value = r[2]
        c.fill = out
        c.number_format = '0.00'
    ws['A14'] = '说明：速率在"1-参数"表里改，本表自动重算。速率当前为估算值，试点 100 帧后请替换。'
    ws['A14'].font = Font(name='宋体', size=9, color='C00000')

    # 3 GPU
    ws = sheet('3-GPU', ['项', '机时 GPU·h', '说明'], [
        ['最终训练 960（200 ep）', f"={P}B13*{P}B12/3600", '200 ep'],
        ['搜参 8 组（100 ep）', f"={P}B14*100*{P}B12/3600", '100 ep 短程，未参数化'],
        ['推理回归', 2, '离线冻结集'],
        ['检测侧合计（低）', '=(B2+B3)*0.8+B4', '按 -20% 估'],
        ['检测侧合计（高）', '=B2+B3+B4', ''],
        ['133 点微调（低，3×6h）', '=3*6', '估算'],
        ['133 点微调（高，3×9h）', '=3*9', '估算'],
        ['费用低（检测侧，元）', f'=B5*{P}B15', '低机时×低单价'],
        ['费用高（检测侧，元）', f'=B6*{P}B16', '高机时×高单价'],
        ['费用低（含姿态，元）', f'=(B5+B7)*{P}B15', ''],
        ['费用高（含姿态，元）', f'=(B6+B8)*{P}B16', ''],
        ['标注外包（量级，元）', f"='2-工时'!D8*{P}B17", '仅量级参考'],
    ], [26, 16, 24])
    for r in range(2, ws.max_row + 1):
        ws.cell(r, 2).fill = out

    # 4 门槛
    ws = sheet('4-端侧门槛', ['编号', '门槛', '阈值', '现状', '结论', '依据'], [
        ['G1', '框级召回', '≥0.90', 0.64, '=IF(D2>=0.9,"PASS","FAIL")', '本机复现'],
        ['G2', '框宽覆盖中位', '0.95–1.05', 0.42, '=IF(D3>=0.95,"PASS","FAIL")', '0.236/0.56'],
        ['G3', '异常框比例', '≤0.03', 0.178, '=IF(D4<=0.03,"PASS","FAIL")', '本机复现'],
        ['G4', 'PCK@0.2', '≥0.85', None, '未测', '无真值'],
        ['G5', '负样本误检', '≤0.03', None, '未测', '无负样本集'],
        ['G6', '体积 MB', '≤14.0', 12.9, '=IF(D7<=14,"PASS","FAIL")', 'onnx 文件'],
        ['G7', '单次检测 p50 ms', '≤100', 99.9, '=IF(D8<=100,"PASS","FAIL")', '5 线程 CPU'],
        ['G8', '单帧等效 ms', '≤200', 182, '=IF(D9<=200,"PASS","FAIL")', '含级联'],
        ['G9', '浏览器/Node 差值', '≤0.15', None, '未测', '需真机'],
    ], [6, 18, 12, 10, 10, 18])

    # 5 情景
    cur, srows = scen()
    ws = sheet('5-情景', ['情景', '框级召回', '姿态可用率', '出图率', '成立条件'], [
        [n, r, u, '=B' + str(i + 2) + '*C' + str(i + 2), why] for i, (n, r, u, _, why) in enumerate(srows)
    ], [8, 12, 12, 10, 44])
    for r in range(2, ws.max_row + 1):
        ws.cell(r, 4).fill = out
        ws.cell(r, 2).fill = inc
        ws.cell(r, 3).fill = inc
    ws['A6'] = f'现状：画对 28.3% ÷ 出框 64.0% = {cur:.3f}（框对了也只有 44% 能过关键点门槛）'
    ws['A6'].font = Font(name='宋体', size=9, color='C00000')

    # 6 来源
    sheet('6-来源登记', ['数字', '来源', '性质', '置信度'], [
        ['帧数', '02 清单 BL-001~008', '实数', '高'],
        ['标注速率', '行业口径估算', '估算', '低（试点校准）'],
        ['有效系数/质检比例', '同类项目经验', '估算', '中'],
        ['单 epoch 秒数', 'n 级模型量级外推', '估算', '中'],
        ['GPU 单价', '云市场区间', '估算', '待后端确认'],
        ['体积/耗时现状', '本机 Node 实测', '实测', '高（限本机）'],
        ['情景召回/可用率', '假设', '假设', '未验证'],
        ['WebGPU', '无实测', '未验证', '——'],
    ], [22, 26, 10, 18])

    wb.remove(wb['Sheet'])
    wb.save(XLSX)
    print('saved', XLSX)


if __name__ == '__main__':
    dd = calc()
    build_docx(dd)
    build_xlsx(dd)
