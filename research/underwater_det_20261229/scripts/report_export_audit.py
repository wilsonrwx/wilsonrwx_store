#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""导出审计报告：逐帧 / 逐点问题 + 工时口径 + xlsx。"""
import csv
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audit_export_v1 import parse, iou  # noqa: E402
import check_annotations as CA  # noqa: E402

KPT = CA.KPT34
CN = ['左眼', '右眼', '鼻子', '左耳', '右耳', '左嘴角', '右嘴角', '上嘴唇', '下嘴唇', '左肩膀',
      '右肩膀', '左手肘', '右手肘', '左手腕', '右手腕', '左拇指尖', '右拇指尖', '左中指尖',
      '右中指尖', '左小指尖', '右小指尖', '肚脐眼', '左髋', '右髋', '左膝盖', '右膝盖',
      '左脚腕', '右脚腕', '左脚跟', '右脚跟', '左脚拇指尖', '右脚拇指尖', '左脚小指尖', '右脚小指尖']
PAD = 0.12
TOUCH = '/tmp/u28/audit/audit.csv'
OUT = '/tmp/u28/final'


def diag(b):
    return ((b['x2'] - b['x1']) ** 2 + (b['y2'] - b['y1']) ** 2) ** 0.5


def main():
    os.makedirs(OUT, exist_ok=True)
    U, R = parse('/tmp/u28/annotations.xml'), parse(
        '/workspace/wilsonrwx_store-j6e0tsig/research/underwater_det_20261229/07_试点包100帧_20261231/preannot/pilot_cvat.xml')
    touched = [r['frame'] for r in csv.DictReader(open(TOUCH, encoding='utf-8-sig')) if r['touched'] == '是']
    per_frame, per_pt = [], []
    for n in touched:
        u, r = U[n], R[n]
        ub, rb = u['boxes'][0], r['boxes'][0]
        D = diag(ub)
        cx, cy = (rb['x1'] + rb['x2']) / 2, (rb['y1'] + rb['y2']) / 2
        tol = 0.02 * max(rb['x2'] - rb['x1'], rb['y2'] - rb['y1'])
        rv = [p is not None and not (abs(p[0] - cx) <= tol and abs(p[1] - cy) <= tol) for p in r['skel'][0]['pts']]
        up, rp = u['skel'][0]['pts'], r['skel'][0]['pts']
        filled = [i for i, (v, p) in enumerate(zip(rv, up)) if not v and p is not None]
        out_pts, near = [], 0
        for i, p in enumerate(up):
            if p is None:
                continue
            if not (ub['x1'] - PAD * (ub['x2'] - ub['x1']) <= p[0] <= ub['x2'] + PAD * (ub['x2'] - ub['x1']) and
                    ub['y1'] - PAD * (ub['y2'] - ub['y1']) <= p[1] <= ub['y2'] + PAD * (ub['y2'] - ub['y1'])):
                ex = max(ub['x1'] - p[0], p[0] - ub['x2'], ub['y1'] - p[1], p[1] - ub['y2'])
                out_pts.append((i + 1, KPT[i], CN[i], round(ex, 1)))
            for j, q in enumerate(rp):
                if q is None or j == i or not rv[j]:
                    continue
                dj = ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5
                di = ((p[0] - rp[i][0]) ** 2 + (p[1] - rp[i][1]) ** 2) ** 0.5 if rp[i] else 1e9
                if dj < 0.35 * di and dj < 0.03 * D:
                    near += 1
                    per_pt.append([n, i + 1, KPT[i], CN[i], j + 1, KPT[j], CN[j], round(dj / D, 4)])
        for i, nm, cn, ex in out_pts:
            per_pt.append([n, i, nm, cn, '框外', '', f'超出 {ex}px', ''])
        per_frame.append({
            'frame': n, 'idx': int(n.split('_')[0][4:]) - 1,
            'n_vis': sum(1 for p in up if p is not None),
            'ref_vis': sum(rv), 'filled_hidden': len(filled),
            'moved_vis': sum(1 for i, (v, p, q) in enumerate(zip(rv, up, rp))
                             if v and p and q and ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5 > 0.02 * D),
            'box_iou': round(iou(ub, rb), 3),
            'kpt_out': len(out_pts), 'near_mis': near,
            'out_names': ' '.join(f'{i}{nm}' for i, nm, _, _ in out_pts),
        })
    json.dump({'frames': per_frame, 'points': per_pt}, open(f'{OUT}/detail.json', 'w'), ensure_ascii=False, indent=1)

    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    wb = Workbook()
    ws = wb.active
    ws.title = '①逐帧'
    head = ['帧号', '文件名', '可见点', '预标注可见点', '补的隐藏点', '移动的已可见点', '框IoU', '越界点', '疑似邻点错位', '越界点名单']
    ws.append(head)
    for c in ws[1]:
        c.fill = PatternFill('solid', fgColor='1F3864')
        c.font = Font(color='FFFFFF', bold=True)
    for f in per_frame:
        ws.append([f['idx'], f['frame'], f['n_vis'], f['ref_vis'], f['filled_hidden'],
                   f['moved_vis'], f['box_iou'], f['kpt_out'], f['near_mis'], f['out_names']])
    for col, w in zip('ABCDEFGHIJ', [7, 24, 8, 12, 12, 14, 8, 8, 13, 46]):
        ws.column_dimensions[col].width = w
    ws2 = wb.create_sheet('②逐点问题')
    ws2.append(['帧文件', '用户点号', '英文名', '中文', '更接近的预标注点号', '该点英文', '该点中文', '归一化距离'])
    for c in ws2[1]:
        c.fill = PatternFill('solid', fgColor='C00000')
        c.font = Font(color='FFFFFF', bold=True)
    for row in per_pt:
        ws2.append(row)
    for col, w in zip('ABCDEFGH', [24, 9, 22, 8, 16, 22, 8, 12]):
        ws2.column_dimensions[col].width = w
    wb.save(f'{OUT}/32_导出校验_逐帧逐点_V0.01.xlsx')
    print('xlsx ok', len(per_frame), '帧', len(per_pt), '条逐点')


if __name__ == '__main__':
    main()
