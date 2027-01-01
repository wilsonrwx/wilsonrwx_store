#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 CVAT 帧号对照单（xlsx + md）。

数据源：preannot/pilot_cvat.xml（帧顺序与 id）+ preannot/pilot_index.csv（每帧状态）
口径：CVAT 导入后按文件名升序编号，从 0 起；XML 的 image id 与文件名升序完全一致，
      且文件名 UW-Pnnn → 帧号 = nnn − 1。
"""
import csv
import os
import re
import xml.etree.ElementTree as ET

PACK = '/workspace/wilsonrwx_store-j6e0tsig/research/underwater_det_20261229/07_试点包100帧_20261231'
ROOT = os.path.dirname(PACK)
XLSX = os.path.join(ROOT, 'CVAT帧号对照单_100帧_V0.01_20270101.xlsx')
MD = os.path.join(ROOT, 'CVAT帧号对照单_100帧_V0.01_20270101.md')

# 14 个必改帧（与开工必读表一致，逐字来自 make_docx_readme_pack.py）
MUST = [
    ('UW-P001_f00062', '删框＋重画', '框在反光，人在右'),
    ('UW-P008_f00098', '删框＋重画', '框在空水，人在右'),
    ('UW-P009_f00102', '删框＋重画', '框在空水，人在右'),
    ('UW-P014_f00119', '删框＋重画', '框在空水，人在右'),
    ('UW-P018_f00137', '删框＋重画', '框压泳道线，人在右上'),
    ('UW-P019_f00142', '删框＋重画', '框在空水，人在右上'),
    ('UW-P029_f00199', '删框＋重画', '框在左侧空水'),
    ('UW-P035_f00230', '重画框＋补点', '框压躯干，点全废'),
    ('UW-P045_f00287', '重画框＋补点', '框压在身上，泳道线穿过'),
    ('UW-P053_f00324', '重画框＋补点', '框压在腿上'),
    ('UW-P065_f00380', '重画框＋补点', '框压在腿上'),
    ('UW-P075_f00442', '重画框＋补点', '框压在腿上'),
    ('UW-P091_f00513', '删框＋重画', '框在下方空水'),
    ('UW-P100_f00550', '删框，记不可辨', '近景糊成一片'),
]
MUST_MAP = {k: (a, r) for k, a, r in MUST}


def load():
    root = ET.parse(os.path.join(PACK, 'preannot', 'pilot_cvat.xml')).getroot()
    idx = {r['frame']: r for r in csv.DictReader(
        open(os.path.join(PACK, 'preannot', 'pilot_index.csv'), encoding='utf-8-sig'))}
    out = []
    for pos, im in enumerate(root.findall('image')):
        name = im.get('name')
        r = idx[name]
        out.append({
            'idx': pos, 'xml_id': int(im.get('id')), 'name': name,
            'n_box': len(im.findall('box')), 'n_skel': len(im.findall('skeleton')),
            'n_vis': int(r['n_vis34']), 'status': r['pre_status'], 'prio': r['priority'],
            't': r['t_sec'], 'w': r['w_norm'],
        })
    return out


def action(row):
    stem = row['name'].rsplit('.', 1)[0]
    if stem in MUST_MAP:
        return MUST_MAP[stem]
    if row['n_vis'] >= 18:
        return '保留原标（核对即可）', '可见点 ≥18，框点基本可用'
    if row['n_vis'] >= 8:
        return '补点为主', f'可见点 {row["n_vis"]} 个（8–17），框大体可用，缺的点补上'
    if row['n_vis'] >= 1:
        return '重画框＋补点', f'可见点仅 {row["n_vis"]} 个（1–7），框八成偏了'
    if row['n_box'] == 0:
        return '判空帧／不可辨', '无框无点，确认是否真无人'
    return '重画框＋补点', '有框但可见点 0 个'


def build_md(rows):
    must = [r for r in rows if r['name'].rsplit('.', 1)[0] in MUST_MAP]
    L = []
    L.append('# CVAT 帧号对照单（100 帧试点包）\n')
    L.append('V0.01 · 2027-01-01 · 配套 UW-DET-PILOT-100_标注包_V0.06\n')
    L.append('## 一、帧号怎么算\n')
    L.append('CVAT 导入后按**文件名升序**编号，**从 0 起**。本包的帧文件名是 `UW-P001…UW-P100`，'
             '按字典序升序排列，所以：\n')
    L.append('> **口算规则：CVAT 帧号 = 文件名里 `UW-P` 后面的编号 − 1。**\n')
    L.append('`UW-P001_f00062` → 帧 0；`UW-P022_f00156` → 帧 21；`UW-P100_f00550` → 帧 99。\n')
    L.append('已核对：100 帧的 XML `image id` 与文件名升序位置完全一致（0–99 无缺号），'
             '且全部满足 `id = P 编号 − 1`。所以你在 CVAT 右下角看到的帧号，可以直接用文件名换算。\n')
    L.append('## 二、14 个必改帧（先做这些）\n')
    L.append('| CVAT 帧号 | 文件名 | 可见点 | 动作 | 理由 |')
    L.append('|---:|---|---:|---|---|')
    for r in must:
        a, why = MUST_MAP[r['name'].rsplit('.', 1)[0]]
        L.append(f'| **{r["idx"]}** | `{r["name"]}` | {r["n_vis"]} | {a} | {why} |')
    L.append('\n做到第 14 个再动其余 86 帧。这 14 帧的处理结果决定这批包的返工率，'
             '做完先看返工率是否 ≤20%（见开工必读第三节）。\n')
    L.append('## 三、其余 86 帧怎么批量处理\n')
    L.append('不必逐帧查表，按可见点数分档：\n')
    L.append('| 可见点 | 动作 | 帧数 |')
    L.append('|---:|---|---:|')
    from collections import Counter
    c = Counter(action(r)[0] for r in rows if r['name'].rsplit('.', 1)[0] not in MUST_MAP)
    for k in ['保留原标（核对即可）', '补点为主', '重画框＋补点', '判空帧／不可辨']:
        L.append(f'| — | {k} | {c.get(k, 0)} |')
    L.append('\n完整 100 行见同名 xlsx（两个表：`①必改14帧`、`②全量100帧`）。\n')
    L.append('## 四、注意\n')
    L.append('- 跳转别用「上一帧/下一帧」去数，直接在底部工具条的帧号输入框里敲数字。')
    L.append('- 帧号与文件名是**一对一**的，没有重名、没有缺号；如果你看到的帧号与表里差 1，'
             '说明导入时不是按文件名排序编号，停下来告诉我，不要硬标。')
    open(MD, 'w', encoding='utf-8').write('\n'.join(L) + '\n')


def build_xlsx(rows):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill, Border, Side
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    head_fill = PatternFill('solid', fgColor='1F3864')
    head_font = Font(color='FFFFFF', bold=True, size=10)
    must_fill = PatternFill('solid', fgColor='FFE699')
    thin = Side(style='thin', color='BFBFBF')
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    cols = ['CVAT帧号', '文件名', '时间(s)', '框数', '骨架数', '可见点(34)',
            '预标注状态', '建议动作', '理由']
    widths = [9, 24, 8, 6, 7, 10, 11, 18, 30]

    def sheet(ws, data, title):
        ws.title = title
        ws['A1'] = title
        ws['A1'].font = Font(bold=True, size=12)
        ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(cols))
        ws['A2'] = '帧号 = 文件名 UW-P 编号 − 1；帧号从 0 起，按文件名升序'
        ws['A2'].font = Font(size=9, color='C00000')
        ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=len(cols))
        for j, (c, w) in enumerate(zip(cols, widths), 1):
            cell = ws.cell(row=3, column=j, value=c)
            cell.fill, cell.font, cell.border = head_fill, head_font, border
            cell.alignment = Alignment(horizontal='center', vertical='center')
            ws.column_dimensions[get_column_letter(j)].width = w
        for i, r in enumerate(data, 4):
            a, why = action(r)
            vals = [r['idx'], r['name'], float(r['t']), r['n_box'], r['n_skel'],
                    r['n_vis'], r['status'], a, why]
            for j, v in enumerate(vals, 1):
                cell = ws.cell(row=i, column=j, value=v)
                cell.border = border
                cell.font = Font(size=9.5)
                cell.alignment = Alignment(horizontal='center' if j != 2 and j != 9 else 'left',
                                           vertical='center', wrap_text=(j == 9))
            if r['name'].rsplit('.', 1)[0] in MUST_MAP:
                for j in range(1, len(cols) + 1):
                    ws.cell(row=i, column=j).fill = must_fill
                    ws.cell(row=i, column=j).font = Font(size=9.5, bold=True)
        ws.freeze_panes = 'A4'
        ws.auto_filter.ref = f'A3:{get_column_letter(len(cols))}{3 + len(data)}'

    must = [r for r in rows if r['name'].rsplit('.', 1)[0] in MUST_MAP]
    sheet(wb.active, must, '①必改14帧')
    sheet(wb.create_sheet(), rows, '②全量100帧')
    wb.save(XLSX)


if __name__ == '__main__':
    rows = load()
    assert [r['idx'] for r in rows] == list(range(100))
    assert all(r['idx'] == r['xml_id'] for r in rows), 'XML id 与位置不一致'
    for r in rows:
        m = re.search(r'UW-P(\d+)_', r['name'])
        assert int(m.group(1)) - 1 == r['idx'], r['name']
    build_xlsx(rows)
    build_md(rows)
    print('OK', XLSX, MD)
    print('必改', sum(1 for r in rows if r['name'].rsplit('.', 1)[0] in MUST_MAP))
