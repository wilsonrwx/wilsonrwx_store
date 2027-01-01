#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成标注包里的《开工必读》一页纸。内容全部对应当前包内实测数据。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, table, caption, set_run  # noqa: E402

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, '07_试点包100帧_20261231', 'docs', '00_开工必读_一页纸.docx')
BODY, HEAD = '宋体', '微软雅黑'

# 14 帧 n_vis=0：逐帧人眼判定的建议动作（"工程预判，标注员复核"）
FIRST14 = [
    ('UW-P001_f00062', '框在反光，人在右 → 删框＋重画'),
    ('UW-P008_f00098', '框在空水，人在右 → 删框＋重画'),
    ('UW-P009_f00102', '框在空水，人在右 → 删框＋重画'),
    ('UW-P014_f00119', '框在空水，人在右 → 删框＋重画'),
    ('UW-P018_f00137', '框压泳道线，人在右上 → 删框＋重画'),
    ('UW-P019_f00142', '框在空水，人在右上 → 删框＋重画'),
    ('UW-P029_f00199', '框在左侧空水 → 删框＋重画'),
    ('UW-P035_f00230', '框压躯干，点全废 → 重画框＋补点'),
    ('UW-P045_f00287', '框压在身上，泳道线穿过 → 重画框＋补点'),
    ('UW-P053_f00324', '框压在腿上 → 重画框＋补点'),
    ('UW-P065_f00380', '框压在腿上 → 重画框＋补点'),
    ('UW-P075_f00442', '框压在腿上 → 重画框＋补点'),
    ('UW-P091_f00513', '框在下方空水 → 删框＋重画'),
    ('UW-P100_f00550', '近景糊成一片 → 删框，记不可辨'),
]


def build():
    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(0.85), Cm(0.5)
    s.left_margin, s.right_margin = Cm(1.6), Cm(1.6)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(8.9)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_after = Pt(2)
    set_run(p.add_run('开工必读（100 帧试点包 · 34 点版 V0.05）'), size=16, bold=True, font=HEAD)

    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_after = Pt(6)
    set_run(p.add_run('V0.05 · 2027-01-01 · 先看这一页 10 分钟；细节看 docs/06_试点包标注说明_V0.05'),
            size=9, color=(0x60, 0x60, 0x60))

    # 0 定位
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.line_spacing = 1.15
    set_run(p.add_run('这是练手包，不是训练数据。'), size=10, bold=True)
    set_run(p.add_run('100 帧全部落在 08 号文固定评测集的时间区间内（1.86–16.62 s），'
                      '标完只用来验证流程和量工时，不进训练、不进评测。'), size=9.5)

    # 1 先删
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(4)
    p.paragraph_format.space_after = Pt(1)
    set_run(p.add_run('一、先处理这 14 帧（框内几乎没有可用点）'), size=10.0, bold=True, font=HEAD)
    p = doc.add_paragraph()
    p.paragraph_format.space_after = Pt(3)
    set_run(p.add_run('92 个框里 14 个框内几乎取不到点（n_vis34≤2）。先做完这 14 帧再动其余 78 帧。'
                      '下表为工程侧预判，你按画面复核：框不在人身上就删，在人身上就重画。'), size=9)
    rows = [[FIRST14[i][0], FIRST14[i][1], FIRST14[i + 7][0], FIRST14[i + 7][1]] for i in range(7)]
    t = table(doc, ['帧文件', '建议动作', '帧文件', '建议动作'], rows,
              [2.9, 5.8, 2.9, 6.2], size=6.6)
    caption(doc, '表 1 首批 14 帧。"删框"= 删掉这个错框；若画面里确实有泳者，必须另外补一个框并把 34 点标上。')

    # 2 三条硬规则
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(4)
    p.paragraph_format.space_after = Pt(1)
    set_run(p.add_run('二、三条硬规则（违反任何一条，这一帧就算白标）'), size=10.0, bold=True, font=HEAD)
    rules = [
        ('规则 1｜框住"整条人"，不是框住一块肉。', '框要含头含脚、贴住可见轮廓。本轮有一批框把头顶或腿切掉了，必须改大——判罚要算关节角度，切了头等于没标。'),
        ('规则 2｜34 个点按顺序落位，看不见就删，不许挪。', '顺序固定（中文）：1左眼 2右眼 3鼻子 4左耳 5右耳 6左嘴角 7右嘴角 8上嘴唇 9下嘴唇 10左肩膀 11右肩膀 12左手肘 13右手肘 14左手腕 15右手腕 16左拇指尖 17右拇指尖 18左中指尖 19右中指尖 20左小指尖 21右小指尖 22肚脐眼 23左髋 24右髋 25左膝盖 26右膝盖 27左脚腕 28右脚腕 29左脚跟 30右脚跟 31左脚拇指尖 32右脚拇指尖 33左脚小指尖 34右脚小指尖。'
         '左右一律按运动员自身视角，不按画面左右。看不见/糊掉就留空（不点或标 Outside），绝不"大概放一个"；'
         '删掉的点导出后落在框心，校验脚本认得，不算错。'),
        ('规则 3｜文件名与帧数一个字都不能动。', '不许改名、不许换图、不许增删帧，少一帧校验直接报 E_IMG_NO_ANNOT。标签名用英文 snake_case'
         '（person / pose34 + 34 个子标签）。★ 画布上子标签只显示数字 1–34，对照见说明文档表 2-2。'),
    ]
    for head, body in rules:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(2)
        p.paragraph_format.line_spacing = 1.12
        set_run(p.add_run(head), size=9.5, bold=True)
        set_run(p.add_run(body), size=9)

    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(2)
    p.paragraph_format.space_after = Pt(2)
    p.paragraph_format.line_spacing = 1.12
    set_run(p.add_run('画骨架 / 遮挡点（务必看）：'), size=8.9, bold=True)
    set_run(p.add_run('画骨架=画一个框（两下），34 点自动铺进去再逐点拖；'
                      '遮挡点悬停后按 O 标 Outside（侧栏也可逐点勾），'
                      '绝不按 Del 删点——删了回读直接报 E_KPT_COUNT。'
                      '能看到关节轮廓边/皮肤边、或前后帧能对上的，照常点；靠左右对称推的一律留空（不点或标 Outside）。'
                      '缺失数系统自动算（34 − n_vis），missing_idx 也由系统填，两个都别动。'
                      '禁止对称外推（侧视有厚度、两侧髋前后错开会稳定偏移）；髋被遮时改用肩线或膝线。'), size=8.9)

    # 3 计时
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(4)
    p.paragraph_format.space_after = Pt(1)
    set_run(p.add_run('三、计时怎么回填（这个包一半的价值在工时数据）'), size=10.0, bold=True, font=HEAD)
    steps = [
        '每帧标完立刻在 tools/计时表.csv 记一行。必填：用时秒（或开始/结束）、动作、改动点数。'
        '动作只填五种：删框 / 重画框+补点 / 改框+补点 / 核对 / 空帧判定（核对=没改，只确认）。',
        '只算净画图时间：加载、等人、看说明都不算；返工帧在"返工"列填 1。',
        '空行脚本跳过；每标 10 帧导出一次并跑自检。',
    ]
    for i, t_ in enumerate(steps, 1):
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Pt(12)
        p.paragraph_format.space_after = Pt(1)
        p.paragraph_format.line_spacing = 1.12
        set_run(p.add_run(f'{i}. {t_}'), size=9)

    # 4 自检
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(4)
    p.paragraph_format.space_after = Pt(1)
    set_run(p.add_run('四、交标前必须跑这一条'), size=10.0, bold=True, font=HEAD)
    for ln in [
        'python3 tools/check_annotations.py --xml <你导出的>/annotations.xml --frames frames \\',
        '    --ref preannot/pilot_cvat.xml --out reports/check_mine.csv',
    ]:
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Pt(12)
        p.paragraph_format.space_after = Pt(0)
        set_run(p.add_run(ln), size=8.4, font='Consolas')
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(2)
    p.paragraph_format.space_after = Pt(2)
    set_run(p.add_run('E 级必须为 0。W 级是你和预标注不一样的地方，逐条看一眼。'), size=8.9)

    # 5 画质与卡住
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(3)
    p.paragraph_format.line_spacing = 1.10
    p.paragraph_format.space_after = Pt(0)
    set_run(p.add_run('画质：'), size=8.9, bold=True)
    set_run(p.add_run('1280×720 JPEG（81 KB/帧），4K 对应的 720p 副本未再压缩；坐标即 720p 系，换 4K 会让框点错位。'
                      '看不清判"不可辨"写备注，别猜；拿不准就打 issue 往下走。'), size=8.9)

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    doc.save(OUT)
    print('已生成', OUT)


if __name__ == '__main__':
    build()
