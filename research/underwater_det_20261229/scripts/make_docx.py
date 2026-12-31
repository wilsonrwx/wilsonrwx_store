#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《水下视角检测器微调方案》docx。"""
import os

from docx import Document
from docx.enum.section import WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, Cm, RGBColor

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)          # research/underwater_det_20261229
OUT = os.path.join(ROOT, '01_水下视角检测器微调方案_V0.01_20261229_草案.docx')

BODY_FONT = '宋体'
HEAD_FONT = '微软雅黑'


def set_run(run, size=10.5, bold=False, font=BODY_FONT, color=None):
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.name = font
    run._element.rPr.rFonts.set(qn('w:eastAsia'), font)
    if color:
        run.font.color.rgb = RGBColor(*color)
    return run


def para(doc, text, size=10.5, bold=False, font=BODY_FONT, align=None, space_after=4,
         first_indent=True, color=None):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(space_after)
    p.paragraph_format.line_spacing = 1.25
    if first_indent:
        p.paragraph_format.first_line_indent = Pt(21)
    if align == 'center':
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run(text), size=size, bold=bold, font=font, color=color)
    return p


def h1(doc, text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(14)
    p.paragraph_format.space_after = Pt(6)
    set_run(p.add_run(text), size=15, bold=True, font=HEAD_FONT, color=(0x0B, 0x3D, 0x5C))
    return p


def h2(doc, text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(10)
    p.paragraph_format.space_after = Pt(4)
    set_run(p.add_run(text), size=12, bold=True, font=HEAD_FONT, color=(0x12, 0x4E, 0x70))
    return p


def h3(doc, text):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(8)
    p.paragraph_format.space_after = Pt(3)
    set_run(p.add_run(text), size=11, bold=True, font=HEAD_FONT)
    return p


def bullet(doc, text, size=10.5):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(21)
    p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.line_spacing = 1.22
    set_run(p.add_run('· ' + text), size=size)
    return p


def shade(cell, hex_color):
    tcPr = cell._tc.get_or_add_tcPr()
    el = OxmlElement('w:shd')
    el.set(qn('w:val'), 'clear')
    el.set(qn('w:color'), 'auto')
    el.set(qn('w:fill'), hex_color)
    tcPr.append(el)


def table(doc, header, rows, widths=None, size=9, header_fill='DCE6F1', align_center=None):
    t = doc.add_table(rows=1, cols=len(header))
    t.style = 'Table Grid'
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    trPr = t.rows[0]._tr.get_or_add_trPr()
    trPr.append(OxmlElement('w:tblHeader'))          # 跨页重复表头
    hdr = t.rows[0].cells
    for i, h in enumerate(header):
        hdr[i].text = ''
        p = hdr[i].paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.space_after = Pt(1)
        set_run(p.add_run(h), size=size, bold=True, font=HEAD_FONT)
        shade(hdr[i], header_fill)
    for r in rows:
        cells = t.add_row().cells
        for i, v in enumerate(r):
            cells[i].text = ''
            p = cells[i].paragraphs[0]
            p.paragraph_format.space_after = Pt(1)
            if align_center and i in align_center:
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            set_run(p.add_run(str(v)), size=size)
    for row in t.rows:
        row._tr.get_or_add_trPr().append(OxmlElement('w:cantSplit'))
    if widths:
        for row in t.rows:
            for i, w in enumerate(widths):
                row.cells[i].width = Cm(w)
    doc.add_paragraph().paragraph_format.space_after = Pt(2)
    return t


def caption(doc, text):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_after = Pt(8)
    set_run(p.add_run(text), size=9, font=HEAD_FONT, color=(0x59, 0x59, 0x59))


def build():
    doc = Document()
    sec = doc.sections[0]
    sec.page_width = Cm(21.0)
    sec.page_height = Cm(29.7)
    sec.top_margin = Cm(2.2)
    sec.bottom_margin = Cm(2.0)
    sec.left_margin = Cm(2.4)
    sec.right_margin = Cm(2.4)

    style = doc.styles['Normal']
    style.font.name = BODY_FONT
    style.font.size = Pt(10.5)
    style.element.rPr.rFonts.set(qn('w:eastAsia'), BODY_FONT)

    # ---------------- 封面区 ----------------
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(40)
    set_run(p.add_run('水下视角检测器微调方案'), size=24, bold=True, font=HEAD_FONT, color=(0x0B, 0x3D, 0x5C))
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run('前期闭环：素材盘点 · 标注规格 · 基线复现 · 微调与端上代价'), size=12, font=HEAD_FONT,
            color=(0x44, 0x44, 0x44))

    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-PLAN-001'],
        ['版本 / 状态', 'V0.01 / 草案（待评审）'],
        ['日期', '2026-12-29'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['消费方', '规则与数据工程师（标注执行）、后端工程师（训练环境与流水线）、测试与质量工程师（回归）'],
        ['适用范围', 'V5 水下斜侧为主，兼顾 V6–V8 水下正前/正后/正底；水上 V1–V4 只作域差对照'],
        ['边界', '本文件不改 DEMO 代码、不发版、不训练权重。权重训练与线上接入另行排期'],
        ['结论状态', '基线已复现（离线实测）；微调后精度未验证；PCK@0.2、WebGPU 时延未验证'],
    ], widths=[3.6, 12.6], size=9.5)

    doc.add_page_break()

    # ---------------- 1 结论摘要 ----------------
    h1(doc, '1 结论摘要')
    para(doc, '本次前期闭环只做四件事：盘点素材与标注、定标注规格、用现网同口径做一次基线复现、给微调与端上代价方案。'
              '权重训练、DEMO 代码改动与发版均不在本次范围内。')

    h2(doc, '1.1 问题定位：不是浏览器端的锅，是模型与数据侧的能力上限')
    para(doc, '把现网同一条链路（YOLOv8n-pose 检测 → 阈值 0.35 / 兜底 0.22 / 旋转 90° 复核 / NMS 0.45 / '
              '最小面积 0.0015·W·H）原样搬到浏览器之外，用 CPU + ONNX Runtime 复跑同一条素材，三个指标同时复现：')
    table(doc, ['指标', '现网实测（引用）', '本次离线复现', '差异'], [
        ['检出 ≥1 人', '62.3%', '64.0%（399/623 帧）', '+1.7 pp'],
        ['有框帧中位框宽（画面宽归一）', '0.241', '0.236', '−0.005'],
        ['异常框比例（长宽比不在 0.7–4）', '18.3%', '17.8%', '−0.5 pp'],
        ['有主目标并画出骨骼', '51.8%（RTMPose-133）', '61.2%（代理口径，见 4.4）', '不可比'],
    ], widths=[5.4, 4.0, 4.6, 2.2], size=9, align_center=[1, 2, 3])
    caption(doc, '表 1  基线复现与现网实测对齐（同素材、同模型、同后处理口径；本次抽帧 623 帧 @33fps）')

    para(doc, '差异量级可以用三处口径差解释，不构成"复现失败"：抽帧 623 帧对 624 帧（ffmpeg fps 滤波舍入）、'
              'JPEG 重编码、以及骨骼绘制门槛（本机快照 DRAW_KPT_MIN=0.5，线上自 V0.397 起为 0.3）。'
              '结论：水下检出率低与框偏小可以在训练侧完整复现，与 WebGPU/WASM、canvas 缩放无关，'
              '因此修复点在数据与模型，不在前端参数。')

    h2(doc, '1.2 四条判断')
    bullet(doc, '判断一：这条"水下"素材本身混了水上广角。18.87 s 里有 2 处镜头切换（1.75 s、16.62 s），'
                '水下斜侧段只占 1.76–16.60 s（490 帧，78.6%）。整条报 62.3% 会把两种视角的失效混在一起：'
                '水下段 73.5%，水上广角段只有 29.3%。以后口径必须按段、按视角报。')
    bullet(doc, '判断二：框偏小是"部分命中"，不是抖动。水下段有框帧中位框宽 0.236，对实测身体横向宽 0.56 只覆盖 42%；'
                '相邻帧框宽跳变 >0.25 的只有 2.1%，说明框稳定地只罩住躯干，不是逐帧乱跳。')
    bullet(doc, '判断三：靠调阈值解决不了。52.3% 的帧要把阈值降到 0.22 才出框，再降只会把空水、瓷砖、'
                '救生椅一起判成人；抽检已抓到 f160 这类"空水上画出完整骨骼"的误检。')
    bullet(doc, '判断四：光换更大的模型/更高分辨率提不了"框对"。yolov8s-pose@640 把检出从 64.0% 抬到 76.1%，'
                '框宽只到 0.331（覆盖 59%），异常框反而从 17.8% 涨到 30.0%，单帧耗时翻倍。'
                '要修的是标注口径（框必须包住伸展的四肢）+ 宽扁目标的训练分布。')

    h2(doc, '1.3 交付清单')
    table(doc, ['交付物', '文件', '说明'], [
        ['方案', '01_水下视角检测器微调方案_V0.01_20261229_草案.docx', '本文件'],
        ['标注需求清单', '02_水下检测标注需求清单_V0.01_20261229.xlsx', '9 个工作表，可直接派工'],
        ['基线数据', '基线数据/基线汇总表.csv、per_frame_n640.csv、summary_*.json', '逐帧与汇总，可复算'],
        ['证据图', '基线数据/证据图/*.jpg', '抽检帧框叠加，含误检与竖条框样本'],
        ['评估脚本', 'scripts/baseline_eval.py、viz_boxes.py、make_summary_table.py', '统一 eval 入口'],
    ], widths=[2.8, 7.4, 6.0], size=9)

    # ---------------- 2 素材与标注盘点 ----------------
    h1(doc, '2 素材与标注盘点')
    h2(doc, '2.1 本沙箱实测可见的部分')
    table(doc, ['对象', '实际状态（实测）', '对微调的作用'], [
        ['本任务素材 1 条', '蛙泳_游进_正确 1-水下.mp4 的 1280×720 转码副本（原片 4K / 118.42 Mbps）；100 fps / 1888 帧 / 18.87 s；'
                        '2 处镜头切换（1.75 s、16.62 s），水下段 1.76–16.60 s', '唯一可用的水下斜侧样本，无标注，只能做基线，不能训练'],
        ['标注文件', '无。该素材无任何框/关键点/阶段标注', '等于零监督数据'],
        ['/home/trae/champion_rules', '规则定义表 V0.001 与 V0.1、阶段配置表 V0.376、三条犯规规则卡与标注规范 V0.1',
         '可继承口径：V1–V8 视角编号、周期/事件/帧四级对象、规范表 12 机位参数；但不是检测框标注规格'],
        ['/home/trae/champion_plans', '教学进度配置表 V0.01/V0.02、official_breast_15.json', '教学侧口径，与检测标注无关'],
        ['/data/user/resources', '中科院 AI 体育技术情报、单目姿态羽毛球精度分裂等研究报告', '选型参考，非素材'],
        ['03_PRD 包（四泳姿标注规范等）', '本沙箱不可见（无 03_PRD 目录）；需产品/数据侧提供', '标注规格的上级文档，缺失会导致口径不一致'],
        ['standards / refstandards 素材库', '无实体文件，无法清点条数与视角分布', '无法给出"已有多少条水下素材"的实数'],
        ['数据集版本目录', '无', '微调前必须由数据工程师建版本，本文件只提需求'],
    ], widths=[4.0, 7.4, 4.8], size=8.8)

    h2(doc, '2.2 盘点结论')
    para(doc, '就水下检测而言，当前处于"一条素材、零标注"的状态。规则侧的口径（视角、阶段、事件）已经比较完整，'
              '但检测与关键点的标注规格是空白，这正是本次要补的第一件事。')
    para(doc, '需要数据工程师补齐的分为两类，逐条写在 xlsx 的 2、3 两个工作表里（可直接派工）：')
    bullet(doc, '补拍：水下斜侧 V5 至少 55 段、每段 ≥15 s、覆盖近/中/远三档距离、顺光/逆光、有/无气泡、'
                '水面巡航/水下潜行/出发后水下段/转身后水下段四种场景；水下正前/正后/正底（V6–V8）各 10 段；'
                '水上 V1–V4 各 5 段只作域差对照。单段内禁止剪接。')
    bullet(doc, '补标：P0 阶段先标 V5 水下斜侧的框（约 1 800 帧）与关键点（600 帧）；P1 再扩其他视角。'
                '现有这条素材建议整体保留为"评测集固定片段"，不参与训练，便于逐版本对比。')

    # ---------------- 3 标注规格 ----------------
    h1(doc, '3 标注规格（摘要；执行版见 xlsx）')
    h2(doc, '3.1 框级口径')
    table(doc, ['条目', '规定'], [
        ['框的定义', '人体外接矩形，须包住头、躯干、双臂、双腿的可见部分；泳者伸展时（手臂前伸、腿后伸）'
                 '框必须覆盖到指尖与趾尖'],
        ['最少覆盖率', '框面积 / 真值全身外接框面积 ≥ 0.90；框宽 / 真值全身宽 ≥ 0.95。'
                  '现网中位覆盖只有 42%，这是本次微调要修正的核心偏差'],
        ['禁止的框', '只框躯干、只框头、竖条框（长宽比 < 0.7）、被水线切成两截的框、把气泡或泳道线并入的框'],
        ['出画与遮挡', '身体出画时框裁到画面边界并记 truncated=1；被遮挡 >50% 的记 ignore=1，不参与损失'],
        ['多人', '每帧标全部可见人体；另用 track_id 标出主角（本业务的主角 = 泳道内被拍摄的运动员），'
              '其余人记 other，训练时不作为主目标'],
        ['水下折射', '只标屏幕可见位置，不做折射反算。折射校正属于 M7 的工作，标注阶段不引入'],
        ['水面切分', '泳者在水平面处被分成水上/水下两段时，标一个整体框，不拆成两个'],
    ], widths=[3.0, 13.2], size=9)

    h2(doc, '3.2 是否同时标关键点：是，分层标')
    bullet(doc, '必标：COCO-17 人体 + 足部 6 点（踝→足跟→大趾/小趾），共 23 点。这 23 点直接支撑规则侧的肘角、膝角、'
                '髋膝踝相位与阶段切分，是角度类规则的输入。')
    bullet(doc, '选标：双手各 21 点（共 42 点），只在"手部动作窗口"（划手外划—内收、触壁前 0.5 s）标，'
                '其余时段留空，不做整段补标。')
    bullet(doc, '不标：面部 68 点。面部在当前规则里只用于头破水面判定，用人体框上缘 + 头部关键点即可，'
                '整段标 68 点的成本换不来判罚收益。')
    para(doc, '这样 133 点链路的评估可以分两块报：23 点报 PCK@0.2 与角度误差，42 点只报手部窗口内的 PCK，'
              '不把面部点混进总分，避免"整体 PCK 好看、判罚用到的点很差"。')

    h2(doc, '3.3 抽帧率与最少帧数')
    table(doc, ['用途', '抽帧', '最少帧数', '说明'], [
        ['框训练（主体）', '3 fps', '每段 ≥ 300 帧', '水下段连续抽，不跳段；同一段内前 20% 与后 20% 必须入选，防止只标好标的帧'],
        ['框训练（水下事件段）', '10 fps', '出发/转身后水下段每段 ≥ 90 帧', '水下段只有 3–5 s，3 fps 会漏掉关键姿态'],
        ['关键点训练', '3 fps', '≥ 600 帧（P0）', '与框标注同帧，不另抽'],
        ['评测集', '33 fps 全帧', '固定 5 段 × 全帧', '评测集固定不变，逐版本比同一批帧'],
        ['负样本（空池/空水）', '1 fps', '≥ 300 帧', '专治空水误检；本次抽检已抓到 f160 这类误检'],
    ], widths=[3.0, 2.2, 3.8, 7.2], size=9)

    h2(doc, '3.4 质检规则（摘要）')
    table(doc, ['检查项', '方法', '阈值 / 判定'], [
        ['框覆盖率', '与复核框比：面积比、宽度比', '面积 ≥ 0.90、宽度 ≥ 0.95；否则退回'],
        ['框完整性', '框内关键点是否都在框内（外扩 12%）', '任一必标点落在框外 → 退回'],
        ['长宽比', '统计每帧框 w/h 分布', '长宽比 < 0.7 或 > 4 的帧占比 ≤ 3%'],
        ['漏标', '每 20 帧人工回看一遍', '漏框率 ≤ 2%'],
        ['关键点可见性', '遮挡/出画时点是否置 0 并记 v=0', '误标可见（点在不可见位置）≤ 1%'],
        ['一致性', '双人独立标注比 IoU；全量自检 + 20% 交叉复核 + 100% 争议帧仲裁', '框 IoU ≥ 0.85，否则进仲裁；仲裁记录留档'],
    ], widths=[3.0, 7.0, 6.2], size=9)

    # ---------------- 4 基线复现 ----------------
    h1(doc, '4 基线复现')
    h2(doc, '4.1 复现方法：逐项抄 app.js，不自创口径')
    para(doc, '评估脚本 scripts/baseline_eval.py 从 sports_demo/app.js（V0.386 快照）逐函数对齐，常量表如下；'
              '任何一条改了都不再与现网同口径。')
    table(doc, ['环节', 'app.js 行为', '脚本实现'], [
        ['预处理 detectInput', '等比缩放 + 灰底 rgb(114,114,114) 填到 640×640，RGB，/255，NCHW', '一致（cv2 缩放后填灰）'],
        ['阈值', 'DET_SCORE_MIN=0.35；空结果降 DET_SCORE_FALLBACK=0.22', '一致'],
        ['NMS', 'IoU 0.45，最多 6 框，按分数排序', '一致'],
        ['尺寸过滤', 'w>6、h>6、面积 ≥ 0.0015·W·H', '一致'],
        ['旋转复核', '最高分 < DET_RECHECK_SCORE=0.45 时旋转 90° 再检，mergeDetBoxes 去重', '一致（顺时针 90°）'],
        ['主目标', 'primaryPersonIndex：检出分优先，同分取面积大者；有效点 ≥6', '一致'],
        ['有效点判定', 'score ≥ DRAW_KPT_MIN、在画面内、在框内外扩 12%', '一致'],
    ], widths=[3.0, 8.4, 4.8], size=8.8)

    h2(doc, '4.2 结果：整段与分段')
    table(doc, ['段', '时间', '视角', '帧数', '检出 ≥1 人', '中位框宽', '异常框比例'], [
        ['S1', '0–1.75 s', '水上广角', '59', '50.8%', '0.072', '63.3%'],
        ['S2', '1.76–16.60 s', '水下斜侧 V5', '490', '73.5%', '0.240', '14.2%'],
        ['S3', '16.62–18.87 s', '水上广角', '74', '12.2%', '0.260', '11.1%'],
        ['整段', '0–18.87 s', '混合', '623', '64.0%', '0.236', '17.8%'],
    ], widths=[1.3, 3.4, 3.0, 1.5, 2.5, 2.1, 2.4], size=9, align_center=[3, 4, 5, 6])
    caption(doc, '表 2  按镜头分段统计（yolov8n-pose@640，与现网同口径）')
    para(doc, '整条 64.0% 这个数字掩盖了两件事：水下斜侧实际是 73.5%，而两段水上广角合计 133 帧、只有 29.3% 能检出。'
              '水上广角的泳者横向只占 7% 画面宽（720p 副本口径约 92 px；4K 源为 269 px），在 640 输入下只剩 46 px，属分辨率不足；'
              '水下段是姿态先验不匹配（横卧目标当成直立人）。两个问题不同源，不能混在一个数字里报。')

    h2(doc, '4.3 级联分层：一半的帧靠降阈值才出框')
    table(doc, ['命中所处阶段', '帧数', '占比'], [
        ['常规阈值 0.35 直接命中', '280', '44.9%'],
        ['降到 0.22 才命中', '282', '45.3%'],
        ['旋转 90° 复核后合并（常规阈值）', '17', '2.7%'],
        ['旋转 90° + 降阈值', '44', '7.1%'],
    ], widths=[8.0, 3.0, 3.0], size=9, align_center=[1, 2])
    para(doc, '有框帧的置信度分布：[0.22, 0.35) 19.0%、[0.35, 0.45) 15.3%、[0.45, 0.6) 22.8%、≥0.6 42.9%。'
              '也就是说，现网在这条素材上有近半帧处在"随时会掉"的低置信区，2D 关键点的置信度、角度稳定性都会被带着走。')

    h2(doc, '4.4 失败模式（逐帧看，不是只看统计）')
    para(doc, '按 50 帧间隔抽 12 帧（覆盖水下段与两段水上广角）并与若干单帧放大核对，failures 分三类，证据图在 基线数据/证据图/：')
    table(doc, ['类型', '表现', '证据帧', '对下游的影响'], [
        ['框偏小 / 只罩躯干', '伸展期身体横跨 0.5 以上，框只到 0.22–0.24，腿与手臂落在框外',
         'f210、f310、f410', 'RTMPose 按框裁 3:4 再缩到 192×256，框外的肢体直接被裁掉，关键点必然缺失'],
        ['竖条框', '长宽比 < 0.7，占全部有框帧的 10.3%；长宽比 >4 的过扁框占 7.5%',
         'f410（框宽 0.078）', '裁剪比例失真，肩髋线方向错误，角度类规则直接失效'],
        ['空水误检', '健康水面上画出"完整骨骼"，关键点置信度还过了 0.5',
         'f160（框 0.18w，框内无人）', '会污染检出率统计，也会污染自动标柱；必须补负样本'],
        ['完全漏检', '水下段 26.5% 的帧无任何框', 'f460、f510', '整段无特征，规则侧只能记 na'],
    ], widths=[2.6, 5.4, 2.4, 5.8], size=8.8)
    para(doc, '需要说明的是，框偏小不是"所有帧都偏小"：f250 这类贴近镜头、身体伸展的帧，框能贴到身体边缘。'
              '偏小集中在泳者远离镜头、气泡多、以及被水面切成上下两段的帧上。这也是为什么只看中位数会低估问题的分散程度'
              '（框宽 p10 只有 0.077，p75 到 0.315）。')

    h2(doc, '4.5 消融：换模型、提分辨率都只能"检到"，不能"框对"')
    table(doc, ['配置', '检出 ≥1 人', '中位框宽', '框宽/身体实宽', '异常框比例', '单次推理', '每帧等效'], [
        ['yolov8n-pose@640（现网）', '64.0%', '0.236', '42.2%', '17.8%', '99.9 ms', '271 ms'],
        ['yolov8n-pose@960', '67.9%', '0.216', '38.6%', '17.5%', '201.0 ms', '535 ms'],
        ['yolov8s-pose@640', '76.1%', '0.331', '59.0%', '30.0%', '204.6 ms', '516 ms'],
    ], widths=[3.8, 2.1, 1.9, 2.4, 2.3, 1.9, 1.8], size=8.8, align_center=[1, 2, 3, 4, 5, 6])
    caption(doc, '表 3  同素材消融（5 线程 CPU；每帧等效 = 单次推理 × 每帧平均推理次数 2.5–2.7）')
    para(doc, '三点读数：分辨率翻倍只换来 +3.9 pp 检出，框反而更小（模型在更高分辨率下抓到更多"局部肢体"）；'
              '换 s 模型检出 +12.1 pp，但异常框涨到 30%，说明它在猜更多不完整的框；两者耗时都翻倍。'
              '结论：容量与分辨率能改善"有没有人"，改善不了"框是否等于身体"。后者的唯一解是标注口径 + 宽扁目标进入训练分布。')

    # ---------------- 5 微调方案 ----------------
    h1(doc, '5 微调方案')
    h2(doc, '5.1 模型选型')
    table(doc, ['项', '选择', '理由'], [
        ['主选', 'YOLOv8n-pose（沿用现网架构）', '端上成本不变；导出口径、后处理、浏览器端 engine 全不用改；'
                                        '微调后可直接替换同路径的 onnx 文件'],
        ['备选', 'YOLOv8s-pose（仅当 n 微调后召回仍 <85%）', '本次消融显示 s 能把水下段拉到 86.3%，但异常框 30%、耗时翻倍，'
                                                '只能作为对照实验，不作为首选'],
        ['不选', '换成分割模型 / 人体检测 + 独立 RTMPose 两段式', '链路改动大，浏览器端要重排；'
                                                '且框偏小问题在检测段，与姿态段解耦无关'],
    ], widths=[2.2, 6.4, 7.6], size=9)

    h2(doc, '5.2 输入分辨率：先把 letterbox 的浪费省下来')
    para(doc, '现网把 1280×720 塞进 640×640：内容区只有 640×360，上下各 140 px 是灰边，垂直方向 43.75% 的算力花在填充上。'
              '泳者是宽扁目标（伸展时约 0.56 宽 × 0.16 高），把输入改成接近 16:9 的矩形是零成本收益。')
    table(doc, ['方案', '有效内容像素', '相对算力', '说明'], [
        ['640×640（现状）', '640×360 = 23.0 万', '1.00×', '垂直 43.75% 为灰边'],
        ['960×544（推荐）', '960×540 = 51.8 万', '1.27×', '内容像素 2.25 倍，算力只涨 27%；导出时设 imgsz=[544,960]'],
        ['800×448（保守）', '800×450 = 36.0 万', '0.88×', '算力低于现状，适合先在小样本上验证'],
    ], widths=[3.4, 4.4, 3.0, 5.4], size=9, align_center=[1, 2])

    h2(doc, '5.3 训练配置（建议值，训练侧可按实测调）')
    table(doc, ['项', '建议值', '说明'], [
        ['初始化', 'yolov8n-pose 官方 COCO 权重', '从头训在 1 800 帧上不现实'],
        ['输入', 'imgsz=[544, 960]，rect=True', '见 5.2；验证集同尺寸'],
        ['epochs', '80–120，patience=30', '以验证集召回与框覆盖率为早停依据，不看 mAP 单项'],
        ['batch', '16（16 GB 显存）', '显存不足改 8 并等比降 lr'],
        ['优化器 / lr', 'SGD，lr0=0.002，lrf=0.01，cos_lr，warmup 5 epoch', '微调不宜用大 lr'],
        ['损失权重', 'box=7.5、kpt=12（默认）先跑；若框仍偏小再抬 box 到 10', '不做无依据的权重调参，一轮一改'],
        ['随机种子', '0 / 1 / 2 三组，报均值 ± 极差', '单次结果不作为结论'],
        ['训练环境', '≥1 张 16 GB 显存 GPU；CPU 不用于训练', '具体机型与时长由后端排期后回填，本文件不预估'],
    ], widths=[2.6, 7.0, 6.6], size=9)

    h2(doc, '5.4 数据增强')
    table(doc, ['增强', '建议', '为什么'], [
        ['mosaic', '0.3（默认 1.0 要降）', '水下多为单人近距离，mosaic 拼出的人数分布与真实场景不符'],
        ['scale', '0.5', '同一段素材里泳者从 0.07 到 0.6 画幅变化极大，必须覆盖尺度'],
        ['fliplr', '0.5', '泳道左右对称，安全'],
        ['hsv_h', '0.01（默认 0.015 再收窄）', '水下整体偏青，色相抖动过大会破坏水体特征'],
        ['hsv_v / hsv_s', '0.4 / 0.5', '水下照度差异大（本次素材同一段内明暗差 2 档以上）'],
        ['blur / 折射条纹', 'blur=0.2；另建议自建"水平条纹"增强（概率 0.2）', '水下折射条纹横穿关节是 V5 判罚的硬条件，'
                                                              '现网模型没见过这种纹理'],
        ['erasing（气泡遮挡）', '0.2', '气泡是水下关键点丢失的主因之一'],
        ['旋转', '±10°（小角度）', '水下机位安装有俯角 15–30°，允许小幅旋转；不做 90° 增强，'
                          '旋转复核是后处理策略，不是数据分布'],
    ], widths=[3.2, 5.0, 8.0], size=8.8)

    h2(doc, '5.5 数据切分')
    bullet(doc, '按"段"切分，禁止同段跨训练/验证/测试集（同段相邻帧几乎重复，跨集会让指标虚高）。')
    bullet(doc, '比例 8:1:1；验证集与测试集必须含：未参与训练的泳池、至少 2 个不同俯角、水上广角对照段各 1 段。')
    bullet(doc, '本次这条素材整体划入测试集固定片段，不参与训练，用于逐版本横向对比。')
    bullet(doc, '负样本（空池、空水、救生椅、泳道线）按 1:10 混入训练集，专治空水误检。')

    h2(doc, '5.6 评估口径')
    para(doc, '检测与关键点分开报，不合成一个分数；所有指标按视角（V5/V6/V7/V8）、按水上/水下分段给出。')
    table(doc, ['指标', '定义', '目标（建议门槛，待评审）'], [
        ['检出召回 Recall', 'IoU ≥ 0.5 且 track_id 一致的帧占比', 'V5 水下段 ≥ 90%（基线 73.5%）'],
        ['框覆盖率', '预测框宽 / 真值框宽，取中位与 p10', '中位 ≥ 0.95，p10 ≥ 0.85（基线 0.42）'],
        ['异常框比例', '长宽比不在 0.7–4 的帧占比', '≤ 3%（基线 17.8%）'],
        ['误检率', '空水/背景框数 / 帧', '≤ 0.02 / 帧（基线未统计，需先建负样本集）'],
        ['PCK@0.2', '预测点与真值点距离 ≤ 0.2 × 真值框对角线；分 23 点与手部 42 点报',
         '23 点 ≥ 85%；当前无关键点真值，未验证'],
        ['角度误差', '肘角、膝角的 MAE（度），只统计两端点都可见的帧', '待与规则侧对齐后定，本文件不预设'],
        ['时延', '单帧端到端（含级联）；GPU 与 CPU/WASM 分开报', '不超过基线 1.3×（640 基线 271 ms / 5 线程）'],
    ], widths=[3.0, 7.4, 5.8], size=8.8)

    # ---------------- 6 端上代价 ----------------
    h1(doc, '6 浏览器端部署代价')
    h2(doc, '6.1 模型体积')
    table(doc, ['项', '数值', '说明'], [
        ['yolov8n-pose fp32 ONNX', '12.9 MB', '本次导出的实际文件大小'],
        ['yolov8n-pose@960 输入', '13.2 MB', '改输入尺寸不改变参数量'],
        ['yolov8s-pose fp32 ONNX', '44.6 MB', '备选方案，体积 3.5 倍'],
        ['fp16 / int8', '未验证', '可压到约一半 / 四分之一，但精度影响未测，不在本次结论内'],
    ], widths=[4.6, 3.4, 8.2], size=9)

    h2(doc, '6.2 单帧耗时（实测，CPU + ONNX Runtime）')
    table(doc, ['配置', '线程', '单次推理', '每帧平均推理次数', '每帧等效耗时'], [
        ['yolov8n-pose@640', '5', '99.9 ms', '2.71', '271 ms'],
        ['yolov8n-pose@640', '1', '245.6 ms', '2.71（推理次数由模型输出决定，与线程数无关）', '665 ms'],
        ['yolov8n-pose@960', '5', '201.0 ms', '2.66', '535 ms'],
        ['yolov8s-pose@640', '5', '204.6 ms', '2.52', '516 ms'],
    ], widths=[4.4, 1.8, 3.0, 3.6, 3.4], size=9, align_center=[1, 2, 3, 4])
    para(doc, '每帧等效耗时之所以是单次推理的 2.5–2.7 倍，是因为这条素材上 52% 的帧要走降阈值兜底、'
              '9.8% 的帧还要再走一遍旋转复核——级联把成本放大了近 3 倍，这是当前最容易被忽略的一笔开销。')

    h2(doc, '6.3 WASM 与 WebGPU 差异')
    para(doc, '现网 createSession 只挂 wasm（注释说明 WebGPU 三模型同驻会 device lost），numThreads 在非隔离环境下为 1、'
              'COOP/COEP 隔离下取 min(4, 核数)。据此换算：浏览器端单线程与本次 1 线程 CPU 实测属同一量级，'
              '18.87 s 素材（623 帧）按 665 ms/帧算约 6.9 分钟；4 线程按 271 ms 量级算约 2.8 分钟。')
    para(doc, '必须说明：本环境无 GPU，WebGPU 路径未验证；WASM 与原生 CPU 也不是一一对应（SIMD、线程、内存拷贝都不同）。'
              '上段数字是量级参考，不是现网实测值。要拿到可信的浏览器数字，需在目标机型上跑一次带计时的回归。')

    h2(doc, '6.4 降本建议（按性价比排序）')
    table(doc, ['措施', '预期收益', '风险 / 前提'], [
        ['输入改 960×544 矩形', '内容像素 2.25 倍，算力只 +27%', '浏览器端 pre 处理要改 letterbox 比例，属 DEMO 改动，另行排期'],
        ['水下段按 3 fps 检测 + 跟踪插值', '帧数降到 1/11，端到端缩短一个数量级', '依赖跟踪器，且判罚需要的帧级特征要靠插值补齐，需规则侧确认可接受'],
        ['收窄旋转复核触发条件', '省掉 9.8% 帧的重复推理', '现网按最高分 <0.45 触发，几乎一半帧会进，建议改成"无框或最高分 <0.3"'],
        ['int8 量化', '体积约 1/4，CPU 侧通常 1.5–2× 加速', '精度影响未验证，关键点头部对量化敏感，需先测 PCK'],
        ['边缘盒（Orin NX）承接检测与姿态', '时延与并发由边缘决定', '属边缘部署工程师范围，另排期'],
    ], widths=[4.4, 6.0, 5.8], size=8.8)

    # ---------------- 7 未验证与风险 ----------------
    h1(doc, '7 未验证项与风险')
    table(doc, ['项', '状态', '原因 / 需要的条件'], [
        ['PCK@0.2', '未验证', '无关键点真值；需先完成 3.2 的关键点标注'],
        ['WebGPU 时延', '未验证', '本环境无 GPU'],
        ['RTMPose-m 单帧耗时与显存', '未验证', '沙箱内无该模型文件（assets/models 未随仓库提供）'],
        ['微调后精度', '未验证', '无 GPU，本文件不含训练结果，也未做任何精度承诺'],
        ['误检率', '未统计', '需要负样本集与真值；本次只做了抽检定性（f160）'],
        ['与浏览器端逐帧一致性', '未验证', '未在浏览器里跑同一批帧做差分'],
        ['训练时长 / 硬件', '未验证', '待后端提供环境后回填'],
    ], widths=[4.4, 2.6, 9.2], size=9)

    h2(doc, '7.1 主要风险')
    bullet(doc, '标注口径风险：如果框仍按"躯干可见范围"标，微调只会把偏小固化成学到的分布。3.1 的覆盖率阈值必须在试点 100 帧后复核。')
    bullet(doc, '口径串味风险：水上广角与水下斜侧混在一段素材里（本次就是），会导致"改好了水下、整体数字没变"。切分与报数必须分段。')
    bullet(doc, '成本风险：960×544 + 级联，端上每帧接近 700 ms，33 fps 抽帧的交互体验会明显变差。降本措施要先于精度上线。')
    bullet(doc, '协作风险：训练环境、模型仓库与发布流水线归后端；本 Agent 只交付模型包与评估报告。端侧移植与多路并发归边缘。'
                '若两边排期不接，微调结果只能停在离线报告。')

    # ---------------- 8 后续 ----------------
    h1(doc, '8 后续排期与协作边界')
    table(doc, ['序号', '事项', '负责', '前置条件', '本次是否完成'], [
        ['1', '标注规格评审（框口径、覆盖率阈值、关键点分层）', 'AI 算法 + 规则与数据工程师', '本文件', '待评审'],
        ['2', '试点 100 帧标注 + 计时，回填工时与覆盖率', '数据工程师', '1 通过', '未开始'],
        ['3', 'P0 补拍（V5 水下斜侧 55 段）与补标', '数据工程师 + 游泳技术专家', '1 通过', '未开始'],
        ['4', '数据集版本建立（含负样本集）', '数据工程师', '3 完成', '未开始'],
        ['5', '微调训练（3 个种子）与消融', 'AI 算法', '4 完成、GPU 就绪', '另排期'],
        ['6', '离线评估报告（召回 / 覆盖率 / 异常框 / PCK@0.2）', 'AI 算法', '5 完成', '另排期'],
        ['7', 'ONNX 导出与浏览器端回归', '后端 + 测试与质量', '6 通过', '另排期'],
        ['8', '端侧量化与多路并发调优', '边缘部署工程师', '7 完成', '另排期'],
    ], widths=[1.0, 6.0, 4.0, 3.2, 2.0], size=8.6, align_center=[0, 4])

    para(doc, '本次交付止于"方案 + 清单 + 基线"。未改动 sports_demo 任何文件，未发版，未训练任何权重。')

    # ---------------- 附录 ----------------
    doc.add_page_break()
    h1(doc, '附录 A 复现方式与文件清单')
    para(doc, '运行环境：Python 3.13、onnxruntime 1.26.0（CPU）、opencv 4.13、numpy 2.5；容器 5 核 CPU、无 GPU。', first_indent=False)
    para(doc, '抽帧：ffmpeg -i <素材> -vf fps=33 frames/f_%05d.jpg → 623 帧（18.87 s × 33 fps，ffmpeg 舍入后为 623，'
              '引用数据为 624）。', first_indent=False)
    para(doc, '评估：python scripts/baseline_eval.py --frames frames --model yolov8n-pose-640.onnx '
              '--out 基线数据 --tag n640 --imgsz 640 --threads 5', first_indent=False)
    para(doc, '证据图：python scripts/viz_boxes.py --frames frames --model yolov8n-pose-640.onnx --out viz --ids 100,160,250,410', first_indent=False)
    para(doc, '汇总：python scripts/make_summary_table.py', first_indent=False)
    para(doc, '模型来源：ultralytics 官方 yolov8n-pose / yolov8s-pose 权重经 export(format=onnx, opset=12, '
              'dynamic=False) 导出，未做任何训练或量化。', first_indent=False)

    h1(doc, '附录 B 指标字典（本文件用到的）')
    table(doc, ['指标', '定义', '口径注意'], [
        ['检出率', '至少检出 1 个框的帧 / 总帧数', '不等于"检对了"；含误检，且未区分水上/水下'],
        ['中位框宽', '主目标框宽 / 画面宽，取中位数', '只统计有框帧；分母固定为画面宽'],
        ['框宽/身体实宽', '中位框宽 / 0.56', '0.56 为人工实测的人体横向宽（画面宽归一），是本素材的近似常量，不同素材需重测'],
        ['异常框比例', '长宽比 w/h < 0.7 或 > 4 的有框帧占比', '阈值来自现网口径，未按泳姿区分'],
        ['骨骼绘制率', '主目标有效点 ≥6 的帧占比', '线上用 RTMPose-133、门槛 0.3；本文件代理口径用 YOLO 自带 17 点、门槛 0.5，不可直接比'],
        ['PCK@0.2', '预测点与真值点距离 ≤ 0.2 × 真值框对角线', '需关键点真值；按点集分开报，不混算'],
        ['召回', 'IoU ≥ 0.5 的命中帧 / 真值有人的帧', '需框真值；与"检出率"的区别是要求框对'],
    ], widths=[3.0, 7.4, 5.8], size=8.8)

    para(doc, '— 文档结束 —', align='center', first_indent=False, size=9, color=(0x77, 0x77, 0x77))

    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
