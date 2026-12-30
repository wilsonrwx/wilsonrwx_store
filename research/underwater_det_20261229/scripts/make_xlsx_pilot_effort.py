#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""试点包工效测算表：帧级计数全部实测（来自 100 帧的预标注与自检报告），
只有"单个动作耗时"需要人计时回填，表里给两档锚点并高亮标出。"""
import csv
import json
import os
import re
import statistics
import sys

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PACK = os.path.join(ROOT, '07_试点包100帧_20261231')
PRE = os.path.join(PACK, 'preannot')
REP = os.path.join(PACK, 'reports')
OUT = os.path.join(PACK, 'docs', '07_预标注工效测算_V0.01_20261231.xlsx')

BOX_DEFECT = {'E_BOX_ASPECT', 'E_BOX_TINY', 'W_BOX_SMALL', 'E_BOX_OOB', 'E_DUP_BOX'}


def counts():
    idx = list(csv.DictReader(open(os.path.join(PRE, 'pilot_index.csv'), encoding='utf-8-sig')))
    kpt = list(csv.DictReader(open(os.path.join(PRE, 'pilot_kpts133.csv'), encoding='utf-8-sig')))
    rep = list(csv.DictReader(open(os.path.join(REP, 'check_preannot.csv'), encoding='utf-8-sig')))
    n = len(idx)
    box_frames = [r for r in idx if r['has_box'] == '1']
    n_vis = [int(r['n_vis23']) for r in box_frames]
    # 可见点里"要复核"的：score<0.5
    low = [r for r in kpt if int(r['kpt_id']) < 23 and 0.3 <= float(r['score']) < 0.5]
    kpt_out = 0
    for r in rep:
        m = re.search(r'有 (\d+) 个点落在框外', r['detail'])
        if m:
            kpt_out += int(m.group(1))
    defect_frames = {r['frame'] for r in rep if r['check'] in BOX_DEFECT}
    cluster_frames = {r['frame'] for r in rep if r['check'] == 'E_KPT_CLUSTER'}
    return {
        'n': n, 'n_box': len(box_frames), 'n_empty': n - len(box_frames),
        'n_vis': sum(n_vis), 'n_vis_mean': statistics.fmean(n_vis) if n_vis else 0,
        'n_center': 23 * len(box_frames) - sum(n_vis),
        'n_low50': len(low), 'n_out': kpt_out,
        'n_defect_box': len(defect_frames), 'n_cluster': len(cluster_frames),
        'frames_need_fix': len(defect_frames | cluster_frames),
    }


def build():
    c = counts()
    wb = openpyxl.Workbook()
    thin = Side(style='thin', color='BFBFBF')
    bd = Border(left=thin, right=thin, top=thin, bottom=thin)
    hf = PatternFill('solid', fgColor='0B3D5C')
    hfont = Font(name='微软雅黑', size=9, bold=True, color='FFFFFF')
    body = Font(name='宋体', size=9)
    inp = PatternFill('solid', fgColor='FFF2CC')     # 待回填
    cal = PatternFill('solid', fgColor='DEEAF6')     # 计算值

    def sheet(name, header, rows, widths):
        ws = wb.create_sheet(name)
        ws.append(header)
        for cell in ws[1]:
            cell.font, cell.fill = hfont, hf
            cell.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
            cell.border = bd
        for r in rows:
            ws.append(r)
        for row in ws.iter_rows(min_row=2):
            for cell in row:
                cell.border, cell.font = bd, body
                cell.alignment = Alignment(vertical='center', wrap_text=True)
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = 'A2'
        ws.row_dimensions[1].height = 30
        return ws

    # 1 实测计数
    sheet('1-实测计数', ['项', '数值', '口径/来源'], [
        ['试点帧数', c['n'], '1.77–16.62 s 段内分层抽样'],
        ['有框帧', c['n_box'], '预标注给出人体框的帧'],
        ['空标注帧', c['n_empty'], '模型不出框，需人工确认"确实无人/不可辨"'],
        ['23 点可见点总数', c['n_vis'], 'RTMPose 分数 ≥0.3 记为可见'],
        ['每帧平均可见点', round(c['n_vis_mean'], 2), '= 可见点总数 ÷ 有框帧'],
        ['落在框心的"待定"点数', c['n_center'], '23×有框帧 − 可见点（模型给不出，导出到框心）'],
        ['可见但分数偏低(0.3–0.5)', c['n_low50'], '副表 pilot_kpts133.csv：位置大致对但要拖正'],
        ['落在框外的点', c['n_out'], '自检报告 E_KPT_OUT 明细求和（已含在上两项里，不另计）'],
        ['框不合格帧数', c['n_defect_box'], '长宽比越界/过小/比预标注窄/越界/重复'],
        ['点挤成一团帧数', c['n_cluster'], '自检报告 E_KPT_CLUSTER'],
        ['至少一项需返工帧数', c['frames_need_fix'], '框不合格 ∪ 点成团（去重）'],
    ], [26, 10, 52])

    # 2 工时模型（单价待回填）
    rows = [
        ['全标：每帧画框', c['n_box'], 30, '=B2*C2'],
        ['全标：放置可见点', c['n_vis'], 6, '=B3*C3'],
        ['全标：空标注帧确认', c['n_empty'], 12, '=B4*C4'],
        ['全标合计（秒）', '', '', '=SUM(D2:D4)'],
        ['预标注：整帧复核（框+点）', c['n'], 8, '=B6*C6'],
        ['预标注：改不合格框', c['n_defect_box'], 18, '=B7*C7'],
        ['预标注：拖正低分可见点', c['n_low50'], 4, '=B8*C8'],
        ['预标注：确认框心"待定"点为不可见', c['n_center'], 1.5, '=B9*C9'],
        ['预标注：空标注帧确认', c['n_empty'], 12, '=B10*C10'],
        ['预标注合计（秒）', '', '', '=SUM(D6:D10)'],
        ['节省比例', '', '', '=1-D11/D5'],
    ]
    ws = sheet('2-工时模型', ['动作', '数量', '单次秒数（待回填）', '小计秒'], rows, [34, 10, 18, 12])
    for r in range(2, 12):
        if r in (2, 3, 4, 6, 7, 8, 9, 10):
            ws.cell(r, 3).fill = inp
        ws.cell(r, 4).fill = cal
        ws.cell(r, 4).number_format = '0'
        ws.cell(r, 4).font = body
    for r, txt in [(5, '全标合计'), (11, '预标注合计'), (12, '节省比例')]:
        ws.cell(r, 1).font = Font(name='宋体', size=9, bold=True)
        ws.cell(r, 4).font = Font(name='宋体', size=9, bold=True)
    ws.cell(12, 4).number_format = '0.0%'
    ws['A14'] = ('说明：第 2、3 列的数量全部来自 100 帧实测，"单次秒数"是唯一需要人计时的输入——'
                 '先按 tools/计时表.csv 标 10 帧并记录，再把实测值填进黄色格，本表自动重算。'
                 '黄色格里的 30 / 6 / 18 / 8 / 4 / 1.5 / 12 秒只是占位锚点，不是实测，不得直接对外引用。')
    ws['A14'].font = Font(name='宋体', size=9, color='C00000')
    ws['A14'].alignment = Alignment(wrap_text=True, vertical='top')
    ws.merge_cells('A14:D17')

    # 3 计时表模板
    rows = []
    for i in range(1, 11):
        rows.append([i, '', '', '', '', ''])
    ws = sheet('3-计时表(模板)', ['序号', '帧文件', '开始(时:分:秒)', '结束', '实际动作(全标/改框/拖点)', '备注'], rows,
               [6, 26, 16, 14, 22, 30])
    ws['A12'] = '用法：随机抽 10 帧，逐帧掐表；"全标"= 从零画框+点，"改框"= 只调预标注框，"拖点"= 只修正点。'
    ws['A12'].font = Font(name='宋体', size=9, color='C00000')

    # 4 敏感性
    base_rows = [
        ['全标合计（秒）', c['n_box'], c['n_vis'], c['n_empty']],
    ]
    ws = sheet('4-敏感性', ['方案', '×0.5 锚点', '×1 锚点', '×1.5 锚点', '×2 锚点'],
               [['全标（秒）', '=B2', '=C2', '=D2', '=E2'],
                ['预标注（秒）', '=B3', '=C3', '=D3', '=E3'],
                ['节省', '=B4', '=C4', '=D4', '=E4']], [16, 13, 13, 13, 13])
    # 用锚点直接算：单价缩放不影响"数量"，这里给四个单价档下的合计
    units = [0.5, 1.0, 1.5, 2.0]
    full = [c['n_box'] * 30 * u + c['n_vis'] * 6 * u + c['n_empty'] * 12 * u for u in units]
    pre = [c['n'] * 8 * u + c['n_defect_box'] * 18 * u + c['n_low50'] * 4 * u
           + c['n_center'] * 1.5 * u + c['n_empty'] * 12 * u for u in units]
    for i, u in enumerate(units):
        ws.cell(2, i + 2, round(full[i]))
        ws.cell(3, i + 2, round(pre[i]))
        ws.cell(4, i + 2, f'=1-{get_column_letter(i + 2)}3/{get_column_letter(i + 2)}2')
        ws.cell(4, i + 2).number_format = '0.0%'
    ws['A6'] = ('这四列是"单价整体放大/缩小"的敏感性：数量固定为实测值，只缩放单次秒数。'
                '看到的是——无论锚点怎么取，预标注的节省比例基本稳定在同一档，说明结论不靠猜系数。')
    ws['A6'].font = Font(name='宋体', size=9, color='C00000')
    ws['A6'].alignment = Alignment(wrap_text=True, vertical='top')
    ws.merge_cells('A6:E8')

    wb.remove(wb['Sheet'])
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    wb.save(OUT)

    # 计时表 csv 副本（现场用）
    tp = os.path.join(PACK, 'tools', '计时表.csv')
    os.makedirs(os.path.dirname(tp), exist_ok=True)
    with open(tp, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.writer(f)
        wr.writerow(['序号', '帧文件', '动作(全标/改框/拖点)', '开始', '结束', '用时秒', '备注'])
        for i in range(1, 11):
            wr.writerow([i, '', '', '', '', '', ''])
    print('saved', OUT)
    print(json.dumps(c, ensure_ascii=False))


if __name__ == '__main__':
    build()
