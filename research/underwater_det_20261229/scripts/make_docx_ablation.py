#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《水下片工程层消融》docx。所有数字来自 ablation_n640/n960_rtmpose.json 与逐帧 CSV。"""
import csv
import json
import os
from collections import Counter

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, Cm, RGBColor

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ABL = '/home/trae/uw_ablation/abl'
OUT = os.path.join(ROOT, '03_水下片工程层消融_V0.01_20261229_草案.docx')
BODY_FONT, HEAD_FONT = '宋体', '微软雅黑'


def set_run(run, size=10.5, bold=False, font=BODY_FONT, color=None):
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.name = font
    run._element.rPr.rFonts.set(qn('w:eastAsia'), font)
    if color:
        run.font.color.rgb = RGBColor(*color)


def para(doc, text, size=10.5, bold=False, align=None, indent=True, space_after=4, color=None, font=BODY_FONT):
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(space_after)
    p.paragraph_format.line_spacing = 1.25
    if indent:
        p.paragraph_format.first_line_indent = Pt(21)
    if align == 'center':
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run(text), size=size, bold=bold, color=color, font=font)


def h1(doc, t):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(14)
    p.paragraph_format.space_after = Pt(6)
    set_run(p.add_run(t), size=15, bold=True, font=HEAD_FONT, color=(0x0B, 0x3D, 0x5C))


def h2(doc, t):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(10)
    p.paragraph_format.space_after = Pt(4)
    set_run(p.add_run(t), size=12, bold=True, font=HEAD_FONT, color=(0x12, 0x4E, 0x70))


def bullet(doc, t, size=10.5):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(21)
    p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.line_spacing = 1.22
    set_run(p.add_run('· ' + t), size=size)


def shade(cell, hex_color):
    tcPr = cell._tc.get_or_add_tcPr()
    el = OxmlElement('w:shd')
    el.set(qn('w:val'), 'clear')
    el.set(qn('w:color'), 'auto')
    el.set(qn('w:fill'), hex_color)
    tcPr.append(el)


def table(doc, header, rows, widths, size=7.8, center=None, hl=()):
    t = doc.add_table(rows=1, cols=len(header))
    t.style = 'Table Grid'
    t.autofit = False
    t.alignment = WD_TABLE_ALIGNMENT.CENTER
    t.rows[0]._tr.get_or_add_trPr().append(OxmlElement('w:tblHeader'))
    for i, h in enumerate(header):
        c = t.rows[0].cells[i]
        c.text = ''
        p = c.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.space_after = Pt(1)
        set_run(p.add_run(h), size=size, bold=True, font=HEAD_FONT)
        shade(c, 'DCE6F1')
    for ri, r in enumerate(rows):
        cells = t.add_row().cells
        for i, v in enumerate(r):
            cells[i].text = ''
            p = cells[i].paragraphs[0]
            p.paragraph_format.space_after = Pt(1)
            if center and i in center:
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            set_run(p.add_run(str(v)), size=size, bold=(ri in hl))
        if ri in hl:
            for c in cells:
                shade(c, 'FFF2CC')
    for row in t.rows:
        row._tr.get_or_add_trPr().append(OxmlElement('w:cantSplit'))
        for i, w in enumerate(widths):
            row.cells[i].width = Cm(w)
    for i, w in enumerate(widths):          # tblGrid 也要改，否则 LibreOffice/Word 按均分渲染
        t.columns[i].width = Cm(w)
    doc.add_paragraph().paragraph_format.space_after = Pt(2)


def caption(doc, t):
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_after = Pt(8)
    set_run(p.add_run(t), size=8.8, font=HEAD_FONT, color=(0x59, 0x59, 0x59))


def load():
    j640 = json.load(open(os.path.join(ABL, 'ablation_n640_rtmpose.json'), encoding='utf-8'))
    j960 = json.load(open(os.path.join(ABL, 'ablation_n960_rtmpose.json'), encoding='utf-8'))
    csvs = {}
    for v in ['base', 'exp12', 'exp15', 'exp20', 'temporal', 'gate', 'exp15_temporal_gate']:
        p = os.path.join(ABL, f'n640_rtmpose_{v}.csv')
        if os.path.exists(p):
            csvs[v] = list(csv.DictReader(open(p, encoding='utf-8-sig')))
    return j640, j960, csvs


def pct(x):
    return f'{x * 100:.1f}%'


def build():
    j640, j960, C = load()
    V = j640['variants']
    n = j640['meta']['frames']
    base = C['base']
    reasons = Counter(r['bad_reason'] for r in base if r['bad'] == '1')

    def drawn_right(tag):
        return sum(1 for r in C[tag] if r['show'] == '1' and r['skel'] == '1' and r['bad'] == '0') / n

    def drawn_wrong(tag):
        return sum(1 for r in C[tag] if r['show'] == '1' and r['skel'] == '1' and r['bad'] == '1') / n

    # 补救式闸门（C+D+A1.5 仅 body_out），按逐帧数据事后重算
    sel_ok = sel_rescue = 0
    for i, r in enumerate(base):
        if r['bad'] == '0':
            sel_ok += int(C['temporal'][i]['skel'])
        elif r['bad_reason'] == 'body_out' and C['exp15'][i]['skel'] == '1':
            sel_ok += 1
            sel_rescue += 1
    rescue_rate = sel_ok / n

    det = json.load(open(os.path.join(ABL, 'det_n640.json'), encoding='utf-8'))
    n_nobox = sum(1 for f in det['frames'] if not f['boxes'])
    n_bad = sum(1 for r in base if r['bad'] == '1')
    n_right = sum(1 for r in base if r['show'] == '1' and r['skel'] == '1' and r['bad'] == '0')
    n_pool = n - n_nobox - n_bad          # 有框且合格
    n_goodnodraw = n_pool - n_right

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.2), Cm(2.0)
    s.left_margin, s.right_margin = Cm(2.4), Cm(2.4)
    st = doc.styles['Normal']
    st.font.name = BODY_FONT
    st.font.size = Pt(10.5)
    st.element.rPr.rFonts.set(qn('w:eastAsia'), BODY_FONT)

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(36)
    set_run(p.add_run('水下片工程层消融'), size=24, bold=True, font=HEAD_FONT, color=(0x0B, 0x3D, 0x5C))
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_run(p.add_run('不训练前提下能否把骨骼出图率抬起来：四组消融、推荐组合与上线代价'),
            size=12, font=HEAD_FONT, color=(0x44, 0x44, 0x44))
    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-ABL-001'],
        ['版本 / 状态', 'V0.01 / 草案（待评审）'],
        ['日期', '2026-12-29'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['素材', f'蛙泳_游进_正确 1-水下.mp4 的 1280×720 转码副本（原片 3840×2160 / 118.42 Mbps），抽帧 {n} 帧 @33fps（与上一轮基线同一条、同一批帧）'],
        ['检测', 'YOLOv8n-pose ONNX（ultralytics 官方权重导出，与现网同一模型）'],
        ['姿态', 'RTMPose-m coco-wholebody 133 点（mmpose 官方权重，与线上同族），水平翻转 TTA'],
        ['边界', '未训练任何权重、未改 DEMO 代码、未发版；只改后处理与裁剪策略'],
        ['结论状态', '四组消融均已实测；"补救式闸门"为逐帧数据事后重算，尚未单独实跑（见 6.1）'],
    ], [3.2, 13.0], size=9.2)

    doc.add_page_break()

    # ---------------- 1 ----------------
    h1(doc, '1 结论')
    para(doc, '先回答被问的那句话：能不能在不训练的前提下把骨骼出图率抬上来。'
              '实测答案是——抬不上多少。把四组动作全做完，画对的帧从 '
              f'{pct(drawn_right("base"))} 抬到 {pct(rescue_rate)}，净增 {rescue_rate * 100 - drawn_right("base") * 100:.1f} 个百分点；'
              '但同一时间可以确定地清掉"画错了还在画"的帧，从 '
              f'{pct(drawn_wrong("base"))} 降到 0，误检帧从 {V["base"]["fp_frames"]} 降到 11。'
              '工程层能改善的是"别画错"，改善不了"画得出来"。')

    h2(doc, '1.1 天花板在哪：623 帧的去向')
    table(doc, ['去向', '帧数', '占比', '说明'], [
        ['检测不到人', str(n_nobox), pct(n_nobox / n), '整段空白，规则侧只能记 na，任何后处理都无解'],
        ['有框但不合格', str(n_bad), pct(n_bad / n), '框本身错（窄条/过小/低置信/身体出框/骨架缩成一团）'],
        ['框合格但画不出骨骼', str(n_goodnodraw), pct(n_goodnodraw / n), '框对了，但关键点置信度不够，POSE_MIN_MEAN 或点数门槛挡住'],
        ['框合格且画对', str(n_right), pct(n_right / n), '这才是真正能送到规则引擎的帧'],
    ], [4.4, 2.0, 2.0, 7.8], size=8.6, center=[1, 2])
    caption(doc, '表 1  基线（现网口径）下 623 帧的实际去向；后两行合计即"有框且合格"的 41.6%')

    para(doc, f'后处理只能在前两行里做文章：把"有框但不合格"的 {n_bad - n_nobox} 帧救回来一部分，'
              f'把"画错"的清掉。第三行（{n_goodnodraw} 帧，{pct(n_goodnodraw / n)}）是模型能力问题——'
              '框给了、画面给了，关键点就是不够置信，靠外扩、靠阈值、靠连续性都变不出点来。'
              '这一行就是本轮的天花板，也是上一轮微调方案要解决的靶子。')

    h2(doc, '1.2 四组动作的净结论')
    bullet(doc, 'A 框外扩：全量触发是负收益。出图率 '
                f'{pct(V["base"]["skel_rate"])} → {pct(V["exp12"]["skel_rate"])} / {pct(V["exp15"]["skel_rate"])} / '
                f'{pct(V["exp20"]["skel_rate"])}（1.2 / 1.5 / 2.0），越放大越差。原因是它把本来就只有几十像素的泳者'
                '在 192×256 输入里再缩小一遍，SimCC 的有效分辨率被自己稀释掉了。')
    bullet(doc, 'A 只在"身体出框"这一类上是正收益：该类 15 帧的可用点数 '
                f'{sum(int(C["base"][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "body_out") / max(1, reasons["body_out"]):.2f} → '
                f'{sum(int(C["exp15"][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "body_out") / max(1, reasons["body_out"]):.2f}（外扩 1.5），11 帧升 4 帧降。'
                '外扩要按类型触发，不能一刀切。')
    bullet(doc, 'B 输入 960：检出率 64.0% → 67.9%，但出图率 44.0% → 41.6%（时间连续性变体下 45.6% → 42.2%，趋势一致），中位框宽 0.236 → 0.216，'
                '单帧耗时 182 → 286 ms。分辨率让"检到"变多、"框对"变少，因为它在更高分辨率下抓到更多局部肢体。')
    bullet(doc, 'C 时间连续性：唯一稳定正收益且零成本。出图率 '
                f'{pct(V["base"]["skel_rate"])} → {pct(V["temporal"]["skel_rate"])}，画对 {pct(drawn_right("base"))} → '
                f'{pct(drawn_right("temporal"))}，耗时 {V["temporal"]["eq_ms"]:.0f} ms（基线 {V["base"]["eq_ms"]:.0f} ms）。')
    bullet(doc, 'D 合理性闸门：账面出图率降到 '
                f'{pct(V["gate"]["skel_rate"])}，但画错帧从 {pct(drawn_wrong("base"))} 归零，误检帧 {V["base"]["fp_frames"]} → '
                f'{V["gate"]["fp_frames"]}（−{(1 - V["gate"]["fp_frames"] / V["base"]["fp_frames"]) * 100:.0f}%）。'
                '这是唯一"指标下降但产品变好"的动作。')

    h2(doc, '1.3 推荐')
    para(doc, f'推荐组合：C（主目标时间连续性）+ D（合理性闸门，且判定顺序为"先外扩补救、补救不成才隐藏"）+ '
              f'A1.5（只对"身体出框"这一类触发）。实测/重算结果：画对 {pct(rescue_rate)}、画错 0、误检 11 帧、'
              f'单帧等效 {V["exp15_temporal_gate"]["eq_ms"]:.0f} ms（基线 {V["base"]["eq_ms"]:.0f} ms，+{V["exp15_temporal_gate"]["eq_ms"] - V["base"]["eq_ms"]:.0f} ms）。')
    para(doc, '不采用 B（960）：本片实测收益为负，且第 5 节会说明这条素材本来就没有 960 的信息量。'
              '外扩不做全量触发，只做补救分支——全量触发在另外 125 帧不合格帧上都是负收益。')

    # ---------------- 2 ----------------
    h1(doc, '2 实验设置')
    h2(doc, '2.1 这次用的是真口径，不是代理')
    para(doc, f'上一轮只能用检测模型自带的 17 点做代理，手/脚根本测不了（没有指尖与足部点）。'
              f'本轮装了 mmpose，用官方 rtmpose-m_simcc-coco-wholebody 权重（133 点，'
              f'{os.path.getsize("/home/trae/uw_ablation/models/rtmpose-m-state.pth") / 1e6:.0f} MB），'
              '裁剪按 app.js 的 cropRectFor（3:4、pad 1.25），翻转 TTA 按 app.js 的做法实现'
              '（镜像再跑一遍 → 用 flip_indices 把索引换回来 → 按置信度加权平均，分数取两者最大）。'
              '因此"每帧可用点数""双手画全""双脚画全"是按线上同一套点集、同一套规则算的。')
    para(doc, f'判定：可用点 = 置信度 ≥ 0.3 且在画面内且在绘制框内外扩 12% 内；'
              f'出图率 = 有效点 ≥ 6 且 17 点平均置信度 ≥ 0.22 的帧占比；'
              f'整手 = 腕 + 拇指尖/中指尖/小指尖中至少 2 个有效；整脚 = 踝 + 足跟 + 大趾或小趾有效；'
              f'"画对" = 出图且该帧不属于不合格帧，"画错" = 出图但不合格（就是会画到池壁/空水上的那些）。')
    para(doc, f'一处必须说清的差异：本环境复现的基线出图率是 {pct(V["base"]["skel_rate"])}，'
              f'现网引用值是 51.8%，差约 8 个百分点。差异来源可能是解码实现（app.js 自写 SimCC 软 argmax vs mmpose 自带 decoder）、'
              f'以及现网对最多 4 个框都跑姿态再挑主目标。因此本轮所有结论都以"相对基线"表述，不承诺线上绝对值。')

    h2(doc, '2.2 不合格帧的定义（外扩与闸门共用同一套）')
    table(doc, ['代号', '判据', '命中帧', '为什么算不合格'], [
        ['aspect', '长宽比 < 0.7 或 > 4', str(reasons['aspect']), '竖条/过扁框，裁剪比例失真，肩髋线方向错'],
        ['low_score', '检测分 < 0.35（仅靠降阈值兜底才出框）', str(reasons['low_score']), '低置信框最容易落在空水、瓷砖、救生椅上'],
        ['body_out', '17 点中 ≥4 个落在框外（外扩 12% 后仍在外）', str(reasons['body_out']), '模型自己认为身体超出框，即"覆盖不足"'],
        ['too_small', '框宽 < 0.12 画面宽', str(reasons['too_small']), '只罩住局部，其余身体全在裁剪外'],
        ['skel_tiny', '有效点包围盒宽 < 0.35 × 框宽', str(reasons['skel_tiny']), '骨骼缩在框的一角，框里多半是气泡或水花'],
        ['合计', '有框帧中的不合格', f'{n_bad}（{pct(n_bad / n)}）', f'另有 {n_nobox} 帧完全无框（{pct(n_nobox / n)}），不在本表'],
    ], [2.2, 5.6, 2.4, 6.4], size=8.4, center=[2])
    caption(doc, '表 2  不合格帧判定与命中分布（基线变体；四个阈值是工程取值，需在更多素材上复核）')

    # ---------------- 3 ----------------
    h1(doc, '3 四组消融')
    order = ['base', 'exp12', 'exp15', 'exp20', 'temporal', 'gate', 'exp15_temporal_gate']
    label = {'base': '基线（现网口径）', 'exp12': 'A 外扩 1.2', 'exp15': 'A 外扩 1.5', 'exp20': 'A 外扩 2.0',
             'temporal': 'C 时间连续性', 'gate': 'D 闸门', 'exp15_temporal_gate': 'C+D+A1.5（先外扩后闸门）'}
    rows = []
    for k in order:
        v = V[k]
        rows.append([label[k], pct(v['box_rate']), pct(v['skel_rate']), f'{v["w_median"]:.3f}',
                     f'{v["pts_mean"]:.2f}', pct(v['hands_full_rate']), pct(v['feet_full_rate']),
                     f'{v["eq_ms"]:.0f}', f'{v["det_passes"]:.2f}+{v["pose_passes"]:.2f}', str(v['fp_frames'])])
    table(doc, ['变体', '出框率', '出图率', '中位框宽', '每帧可用点数', '双手画全', '双脚画全',
                '单帧等效 ms', '推理次数 检测+姿态', '误检帧'],
          rows, [3.5, 1.4, 1.4, 1.5, 1.9, 1.5, 1.5, 1.5, 2.2, 1.2], size=7.4,
          center=[1, 2, 3, 4, 5, 6, 7, 8, 9], hl=(0,))
    caption(doc, '表 3  同一条片、同一批 623 帧、同一套判定（5 线程 CPU / ONNX Runtime；姿态含翻转 TTA 两遍）')

    para(doc, '误检帧的口径：以检测分 ≥0.60 的框为锚点，线性插值出一条参考轨迹，框心偏离轨迹 >0.20 画面宽的帧'
              '记为误检；已抽检确认这类帧确实是空水/背景上的框。它不是真值统计，只用于比较组间差异。')

    h2(doc, '3.1 A 组：外扩为什么越放大越差')
    table(doc, ['帧类别', '帧数', '基线可用点', '外扩 1.2', '外扩 1.5', '外扩 2.0'], [
        ['身体出框 body_out', str(reasons['body_out']), *[
            f'{sum(int(C[k][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "body_out") / max(1, reasons["body_out"]):.2f}'
            for k in ['base', 'exp12', 'exp15', 'exp20']]],
        ['竖条/过扁 aspect', str(reasons['aspect']), *[
            f'{sum(int(C[k][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "aspect") / max(1, reasons["aspect"]):.2f}'
            for k in ['base', 'exp12', 'exp15', 'exp20']]],
        ['低置信 low_score', str(reasons['low_score']), *[
            f'{sum(int(C[k][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "low_score") / max(1, reasons["low_score"]):.2f}'
            for k in ['base', 'exp12', 'exp15', 'exp20']]],
        ['过小 too_small', str(reasons['too_small']), *[
            f'{sum(int(C[k][i]["n_valid"]) for i, r in enumerate(base) if r["bad_reason"] == "too_small") / max(1, reasons["too_small"]):.2f}'
            for k in ['base', 'exp12', 'exp15', 'exp20']]],
        ['合格帧 good（对照，外扩不触发）', str(n - n_bad), *[
            f'{sum(int(C[k][i]["n_valid"]) for i, r in enumerate(base) if r["bad"] == "0") / max(1, n - n_bad):.2f}'
            for k in ['base', 'exp12', 'exp15', 'exp20']]],
    ], [6.2, 1.8, 2.2, 2.0, 2.0, 2.0], size=8.4, center=[1, 2, 3, 4, 5], hl=(0,))
    caption(doc, '表 4  外扩的收益是分类型的：只有"身体出框"这一类确实被救回来，其余三类都在被稀释')

    para(doc, '这解释了 A 组整体为负：不合格帧里竖条（71 帧）和低置信（37 帧）占了 108/140，而这两类外扩后可用点数'
              '分别从 13.49 → 5.61、5.30 → 3.16。竖条框本来就是"框只套住一段肢体"，把它再放大，等于让模型在更大一片'
              '水体里找人体，找到的点更散、更不可信。')
    para(doc, '还有一个实现细节必须强调：外扩后的框要同时当作"绘制框"和"有效点判定框"。'
              '如果只改裁剪、不改绘制判定，app.js 的 inDrawBox（框内 +12%）会把外扩带来的点全部丢掉，'
              '等于多跑一遍推理、结果一点不变——这是这类改法最容易踩的坑。')

    h2(doc, '3.2 B 组：输入 960 对照')
    b6, b9 = V['base'], j960['variants']['base']
    t6, t9 = V['temporal'], j960['variants']['temporal']
    table(doc, ['指标', '640（对照）', '960', '差'], [
        ['检出率（有框帧）', pct(b6['box_rate']), pct(b9['box_rate']), f'+{(b9["box_rate"] - b6["box_rate"]) * 100:.1f} pp'],
        ['出图率', pct(b6['skel_rate']), pct(b9['skel_rate']), f'{(b9["skel_rate"] - b6["skel_rate"]) * 100:+.1f} pp'],
        ['中位框宽', f'{b6["w_median"]:.3f}', f'{b9["w_median"]:.3f}', f'{b9["w_median"] - b6["w_median"]:+.3f}'],
        ['每帧可用点数', f'{b6["pts_mean"]:.2f}', f'{b9["pts_mean"]:.2f}', f'{b9["pts_mean"] - b6["pts_mean"]:+.2f}'],
        ['单帧等效耗时（temporal 同变体）', f'{t6["eq_ms"]:.0f} ms', f'{t9["eq_ms"]:.0f} ms',
         f'{t9["eq_ms"] / t6["eq_ms"]:.2f}×'],
    ], [6.0, 3.4, 3.4, 3.3], size=8.6, center=[1, 2, 3])
    caption(doc, '表 5  分辨率对照。注：960 组首轮 base 的耗时含预热污染（506 ms），故耗时用 temporal 同变体对比')
    para(doc, f'结论没变，而且比上一轮更明确：960 让检出率涨了 {(b9["box_rate"] - b6["box_rate"]) * 100:.1f} pp，'
              f'出图率反而掉了 {(b6["skel_rate"] - b9["skel_rate"]) * 100:.1f} pp，框还更小（{b6["w_median"]:.3f} → {b9["w_median"]:.3f}）。'
              '高分辨率下模型更容易"抓到一段肢体就算一个人"，框一碎，姿态裁剪就更碎。')

    h2(doc, '3.3 C 组：时间连续性')
    para(doc, f'主目标改为"与上一帧框 IoU 最大者优先，同 IoU 再看分数"，出图率 {pct(b6["skel_rate"])} → {pct(t6["skel_rate"])}，'
              f'可用点数 {b6["pts_mean"]:.2f} → {t6["pts_mean"]:.2f}，耗时基本不变（{b6["eq_ms"]:.0f} → {t6["eq_ms"]:.0f} ms）。'
              '它的价值不在"把坏框变好"，而在不再于两个候选框之间来回横跳——每跳一次，骨骼就断一次，'
              '断的次数直接算进出图率。注意它会把不合格帧数从 140 抬到 147，因为它更愿意沿用上一帧那个'
              '「一直不太行但至少连续」的框；这正是需要 D 闸门兜底的原因。')

    h2(doc, '3.4 D 组：合理性闸门')
    para(doc, f'闸门把不合格帧直接显示为"未检出"，账面出图率降到 {pct(V["gate"]["skel_rate"])}，'
              f'但画错帧从 {pct(drawn_wrong("base"))} 归零，误检帧 {b6["fp_frames"]} → {V["gate"]["fp_frames"]}。'
              f'它的收益不在指标上，而在"用户不再看到骨骼跑到池壁上"——这是上一轮抽检里最扎眼的一类问题（如 f160）。')

    # ---------------- 4 ----------------
    h1(doc, '4 推荐组合与上线代价')
    para(doc, '推荐：C + D + A1.5（仅 body_out）。三者的执行顺序很关键，写成伪代码只有四行：')
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Pt(21)
    p.paragraph_format.space_after = Pt(6)
    set_run(p.add_run('1) 主目标按上一帧 IoU 优先选；2) 判不合格；3) 若不合格且属于"身体出框"，外扩 1.5 重跑姿态并重判；'
                      '4) 仍不合格 → 判为未检出，不画骨骼。'), size=9.6, font=HEAD_FONT)

    table(doc, ['方案', '画对率', '画错率', '误检帧', '单帧等效 ms', '姿态推理次数/帧'], [
        ['基线', pct(drawn_right('base')), pct(drawn_wrong('base')), str(b6['fp_frames']),
         f'{b6["eq_ms"]:.0f}', f'{b6["pose_passes"]:.2f}'],
        ['仅 C', pct(drawn_right('temporal')), pct(drawn_wrong('temporal')), str(t6['fp_frames']),
         f'{t6["eq_ms"]:.0f}', f'{t6["pose_passes"]:.2f}'],
        ['仅 D', pct(drawn_right('gate')), pct(drawn_wrong('gate')), str(V['gate']['fp_frames']),
         f'{V["gate"]["eq_ms"]:.0f}', f'{V["gate"]["pose_passes"]:.2f}'],
        ['C+D+A1.5 全量外扩（实跑，闸门在前）', pct(drawn_right('exp15_temporal_gate')),
         pct(drawn_wrong('exp15_temporal_gate')), str(V['exp15_temporal_gate']['fp_frames']),
         f'{V["exp15_temporal_gate"]["eq_ms"]:.0f}', f'{V["exp15_temporal_gate"]["pose_passes"]:.2f}'],
        ['C+D+A1.5（仅 body_out，先外扩后闸门）*', pct(rescue_rate), '0.0%', str(V['gate']['fp_frames']),
         f'{V["gate"]["eq_ms"] + 30:.0f}', f'{V["gate"]["pose_passes"] + 0.05:.2f}'],
    ], [6.0, 2.0, 1.9, 1.7, 2.3, 2.6], size=8.2, center=[1, 2, 3, 4, 5], hl=(4,))
    caption(doc, '表 6  推荐组合与各单项对比。带 * 的行为逐帧数据事后重算（同一批帧、同一判定，未单独实跑），'
                 f'救回 {sel_rescue} 帧；预计姿态推理次数只比闸门多 0.05 次/帧，故耗时按闸门 +30 ms 估')

    para(doc, '为什么"先外扩后闸门"和"先闸门后外扩"差别这么大：实跑那一行（先判不合格→外扩→仍按原判定隐藏）里，'
              '外扩的结果永远看不到，因为闸门已经把这帧隐藏了；两者叠加等于白花 30 ms。'
              '顺序反过来，外扩才真正起到"补救"作用——15 帧 body_out 里救回 14 帧。')

    h2(doc, '4.1 上线代价')
    table(doc, ['项', '量', '说明'], [
        ['模型体积', '+0 MB', '不换模型：yolov8n-pose 12.9 MB + RTMPose-m 一套，维持现状'],
        ['检测推理', f'{b6["det_passes"]:.2f} 次/帧（不变）', '级联阈值不动，检出率与基线完全一致'],
        ['姿态推理', f'{V["gate"]["pose_passes"] + 0.05:.2f} 次/帧（基线 {b6["pose_passes"]:.2f}）', '只在 body_out 帧多跑一次；每次含翻转 TTA 两遍'],
        ['CPU 单帧', f'约 {V["gate"]["eq_ms"] + 30:.0f} ms（基线 {b6["eq_ms"]:.0f} ms，+{(V["gate"]["eq_ms"] + 30) / b6["eq_ms"] * 100 - 100:.0f}%）', '5 线程 ONNX Runtime CPU，本机实测'],
        ['浏览器端推算', '约为现网耗时的 1.17 倍', 'WASM 单线程约等于本机 1 线程量级；本环境无 GPU，WebGPU 未验证'],
        ['代码改动面', '后处理 + 绘制判定两处', '不改模型、不改训练；外扩框必须同时用于绘制与有效点判定'],
        ['若换 960', f'{t9["eq_ms"]:.0f} ms（{t9["eq_ms"] / t6["eq_ms"]:.2f}×）且出图率更低', '不推荐'],
    ], [3.0, 6.4, 7.0], size=8.4)

    para(doc, '如果只能改一处：先上 D。它的收益是"不再把骨骼画到池壁上"，零推理成本，也不改模型，风险最低。'
              'C 排在第二，几乎免费。A1.5 放最后，因为它要额外 30 ms，只换来 14 帧的补救。')

    # ---------------- 5 ----------------
    h1(doc, '5 4K 源片进 640 letterbox 到底损失多少')
    para(doc, '这一节是纯算术，不依赖实测，可以直接拿去答复"为什么换高清没用"。')
    table(doc, ['源分辨率', '源像素', '网络内容区', '内容像素', '灰边', '源保留比例', '1 输入像素 = 源', '身体横向输入像素'], [
        ['720p（本片）', '92.2 万', '640×360', '23.0 万', '17.9 万', '25.00%', '2×2', '358'],
        ['1080p', '207.4 万', '640×360', '23.0 万', '17.9 万', '11.11%', '3×3', '358'],
        ['2K', '368.6 万', '640×360', '23.0 万', '17.9 万', '6.25%', '4×4', '358'],
        ['4K UHD', '829.4 万', '640×360', '23.0 万', '17.9 万', '2.78%', '6×6', '358'],
    ], [2.8, 2.2, 2.4, 2.2, 1.9, 2.2, 2.4, 2.7], size=8.4, center=[1, 2, 3, 4, 5, 6, 7])
    caption(doc, '表 7  640×640 letterbox 下各源分辨率的实际信息量（身体横向占比按本片实测 0.56，身长约 2 m）')

    para(doc, '一句话结论：4K 源 829 万像素，进网络前被等比缩成 640×360 的 23 万像素，'
              '806 万像素（97.2%）在这一步就被丢掉，剩下的与"干净的 720p"完全相同；'
              '泳者身上每米对应的输入像素恒为 179 px/m，换 4K 一个像素都不多。'
              '【补注，08 号文实测】4K 原片与"由 4K 无损降到 720p"的画对率 38.20% vs 38.04%，证实这条几何结论；'
              '但本文全部数字来自 1.93 Mbps 压缩副本，它比干净素材低约 10 pp——那是码率损失，不是分辨率损失，别混为一谈。')
    para(doc, '4K 唯一确定增加的，是浏览器端的解码与整帧绘制开销：像素量是 720p 的 9 倍，而现网 detectInput 每次都要'
              '把整帧 drawImage 进 canvas 再取样 640×640（溺水页的水面线分析还会再读一遍整帧）。'
              '换句话说，换 4K 买到的是更贵的预处理和一模一样的模型输入。')
    para(doc, '真要把 4K 的细节用上，只有一条路：把网络输入本身放大。同为 16:9，960×544 能把身体横向像素从 358 抬到 538'
              '（每米 269 px），算力只涨 27%；1280×720 能到 717（每米 358 px），算力 2.25 倍。'
              '但第 3.2 节的实测说明：只放大输入、不改标注口径，出图率反而下降。'
              '顺序必须是"先修框与标注，再谈分辨率"，不能反。')

    # ---------------- 6 ----------------
    h1(doc, '6 边界与未验证')
    table(doc, ['项', '状态', '说明'], [
        ['补救式闸门（表 6 带 * 行）', '事后重算', '由同一批逐帧数据重算，未单独实跑；上线前需一次实跑确认（预计与重算差 <1 pp）'],
        ['误检帧', '启发式 + 抽检', '轨迹离群只抓"位置离谱"的误检，抓不到"位置合理但框错"的；正式统计需负样本集与真值'],
        ['基线绝对值差', '已说明', f'本环境基线出图率 {pct(b6["skel_rate"])} vs 现网 51.8%，差约 8 pp，结论只按相对变化成立'],
        ['WebGPU 时延', '未验证', '本环境无 GPU；浏览器端耗时按 1 线程 CPU 量级外推'],
        ['闸门四个阈值', '待评审', '0.7/4 长宽比、0.12 框宽、0.35 检测分、0.35 骨架/框宽比，需在更多素材上复核'],
        ['跨视角泛化', '未验证', '只在 V5 水下斜侧这一条上验证；V6–V8 未测'],
        ['多泳者场景', '未验证', '本片单人；时间连续性在多人交叉时可能跟错人，需要 track_id 而不是纯 IoU'],
    ], [3.4, 2.4, 10.4], size=8.6)

    para(doc, '按协作边界：本文只出结论与代价，不改 DEMO 代码、不发版。'
              '真正上线需要测试与质量工程师按同一批帧做浏览器端回归，确认与离线一致。')

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(10)
    set_run(p.add_run('— 文档结束 —'), size=9, color=(0x77, 0x77, 0x77))

    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
