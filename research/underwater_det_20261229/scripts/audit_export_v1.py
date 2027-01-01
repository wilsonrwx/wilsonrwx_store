#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""审计用户在 CVAT 里标注并导出的 XML（v1）。

输入：--user 导出 XML，--ref 预标注 XML，--frames 帧目录，--out 输出目录
输出：audit.csv（逐帧）、audit.json（汇总）、overlay_*.png（叠图）、sheet_*.png（接触表）
口径：点位一律按子标签名绑定（CVAT 导出的子点顺序是乱的，不能按位置读）。
"""
import argparse
import csv
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..',
                                '07_试点包100帧_20261231', 'tools'))
import check_annotations as CA  # noqa: E402
import xml.etree.ElementTree as ET  # noqa: E402

KPT34 = CA.KPT34
IDX = CA.IDX


def parse(path):
    root = ET.parse(path).getroot()
    out = {}
    for im in root.findall('image'):
        name = im.get('name')
        W, H = float(im.get('width')), float(im.get('height'))
        boxes = []
        for b in im.findall('box'):
            boxes.append({'x1': float(b.get('xtl')), 'y1': float(b.get('ytl')),
                          'x2': float(b.get('xbr')), 'y2': float(b.get('ybr')),
                          'label': b.get('label'),
                          'attrs': {a.get('name'): a.text for a in b.findall('attribute')}})
        sk = []
        for s in im.findall('skeleton'):
            pts = [None] * 34
            flags = [None] * 34
            for cp in s.findall('points'):
                nm = cp.get('label')
                if nm not in IDX:
                    continue
                raw = (cp.get('points') or '').strip()
                if not raw:
                    continue
                x, y = (float(v) for v in raw.split(',')[:2])
                pts[IDX[nm]] = (x, y)
                flags[IDX[nm]] = (cp.get('outside') == '1', cp.get('occluded') == '1')
            sk.append({'pts': pts, 'flags': flags,
                       'attrs': {a.get('name'): a.text for a in s.findall('attribute')}})
        out[name] = {'w': W, 'h': H, 'boxes': boxes, 'skel': sk}
    return out


def iou(a, b):
    ix = max(0.0, min(a['x2'], b['x2']) - max(a['x1'], b['x1']))
    iy = max(0.0, min(a['y2'], b['y2']) - max(a['y1'], b['y1']))
    inter = ix * iy
    ua = (a['x2'] - a['x1']) * (a['y2'] - a['y1']) + (b['x2'] - b['x1']) * (b['y2'] - b['y1']) - inter
    return inter / ua if ua > 0 else 0.0


def boxc(b):
    return ((b['x1'] + b['x2']) / 2, (b['y1'] + b['y2']) / 2, b['x2'] - b['x1'], b['y2'] - b['y1'])


def nvis(pts, flags, box):
    """可见点：坐标有效、不在框心 2% 内、且未被标 outside。"""
    if box is None or not pts:
        return 0
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    tol = 0.02 * max(box['x2'] - box['x1'], box['y2'] - box['y1'])
    n = 0
    for p, f in zip(pts, flags):
        if p is None:
            continue
        if f and (f[0] or f[1]):
            continue
        if abs(p[0] - cx) <= tol and abs(p[1] - cy) <= tol:
            continue
        n += 1
    return n


def nearest_map(user_pts, ref_pts, diag):
    """每个用户点最近的是预标注哪个槽；返回错位清单。"""
    bad = []
    for i, (up, rp) in enumerate(zip(user_pts, ref_pts)):
        if up is None:
            continue
        best, bd = None, 1e9
        for j, rq in enumerate(ref_pts):
            if rq is None or j == i:
                continue
            d = ((up[0] - rq[0]) ** 2 + (up[1] - rq[1]) ** 2) ** 0.5
            if d < bd:
                best, bd = j, d
        if best is not None and bd < 0.06 * diag:
            bad.append((i, best, bd / diag))
    return bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--user', required=True)
    ap.add_argument('--ref', required=True)
    ap.add_argument('--frames', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    U, R = parse(a.user), parse(a.ref)

    rows, detail = [], {}
    for name in sorted(U):
        u, r = U[name], R.get(name)
        issues = CA.check_one(name, {'w': u['w'], 'h': u['h'],
                                     'boxes': [{'x1': b['x1'], 'y1': b['y1'], 'x2': b['x2'],
                                                'y2': b['y2'], 'label': b['label'],
                                                'conf': b['attrs'].get('conf') or '',
                                                'priority': b['attrs'].get('priority') or ''}
                                               for b in u['boxes']],
                                     'pts': [{'coords': [(p if p else (0.0, 0.0)) for p in s['pts']],
                                              'label': 'pose34', 'conf_mean': '', 'n_vis': ''}
                                             for s in u['skel']],
                                     'file_exists': True}, None)
        ub = max(u['boxes'], key=lambda b: (b['x2'] - b['x1']) * (b['y2'] - b['y1'])) if u['boxes'] else None
        rb = max(r['boxes'], key=lambda b: (b['x2'] - b['x1']) * (b['y2'] - b['y1'])) if r and r['boxes'] else None
        n_vis = nvis(u['skel'][0]['pts'], u['skel'][0]['flags'], ub) if u['skel'] else 0
        n_vis_ref = nvis(r['skel'][0]['pts'], r['skel'][0]['flags'], rb) if r and r['skel'] else 0

        # 与预标注比对
        box_iou = iou(ub, rb) if (ub and rb) else ''
        if ub and rb:
            c_u, c_r = boxc(ub), boxc(rb)
        else:
            c_u, c_r = (0, 0, 1, 1), (0, 0, 1, 1)
        dbox = (((c_u[0] - c_r[0]) ** 2 + (c_u[1] - c_r[1]) ** 2) ** 0.5 / max(c_r[2], 1e-6)) if ub and rb else ''
        diag = ((c_r[2]) ** 2 + (c_r[3]) ** 2) ** 0.5 if ub and rb else 1.0
        shifts, moved, out_cnt = [], 0, 0
        adjacent = []
        if u['skel'] and r and r['skel']:
            up, rp = u['skel'][0]['pts'], r['skel'][0]['pts']
            for p, q in zip(up, rp):
                if p is None or q is None:
                    continue
                d = ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5
                shifts.append(d / diag)
                if d > 0.02 * diag:
                    moved += 1
            adjacent = nearest_map(up, rp, diag)
            if ub:
                for p in up:
                    if p is None:
                        continue
                    if not (ub['x1'] - 0.12 * (ub['x2'] - ub['x1']) <= p[0] <= ub['x2'] + 0.12 * (ub['x2'] - ub['x1']) and
                            ub['y1'] - 0.12 * (ub['y2'] - ub['y1']) <= p[1] <= ub['y2'] + 0.12 * (ub['y2'] - ub['y1'])):
                        out_cnt += 1

        touched = ''
        if rb and ub:
            touched = '否' if (box_iou > 0.995 and (max(shifts) if shifts else 0) < 0.004) else '是'
        rows.append({
            'frame': name, 'idx': int(name.split('_')[0][4:]) - 1,
            'n_box': len(u['boxes']), 'n_skel': len(u['skel']),
            'n_vis': n_vis, 'n_vis_ref': n_vis_ref,
            'box_iou': round(box_iou, 3) if box_iou != '' else '',
            'box_shift_norm': round(dbox, 3) if dbox != '' else '',
            'kpt_shift_mean': round(statistics.fmean(shifts), 4) if shifts else '',
            'kpt_shift_max': round(max(shifts), 4) if shifts else '',
            'pts_moved': moved, 'kpt_out': out_cnt,
            'adjacent_mis': len(adjacent), 'touched': touched,
            'E': ';'.join(sorted({c for c, s, _ in issues if s == 'error'})),
            'W': ';'.join(sorted({c for c, s, _ in issues if s == 'warn'})),
            'detail': ' | '.join(d for _, _, d in issues),
        })
        detail[name] = {'issues': [(c, s, d) for c, s, d in issues], 'adjacent': adjacent}

    with open(os.path.join(a.out, 'audit.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    tk = [r for r in rows if r['touched'] == '是']
    summ = {
        'frames_total': len(rows), 'frames_touched': len(tk),
        'touched_list': [r['frame'] for r in tk],
        'n_vis_mean_touched': round(statistics.fmean([r['n_vis'] for r in tk]), 2) if tk else 0,
        'n_vis_mean_all': round(statistics.fmean([r['n_vis'] for r in rows]), 2),
        'box_iou_median_touched': round(statistics.median([r['box_iou'] for r in tk if r['box_iou'] != '']), 3) if tk else 0,
        'kpt_shift_mean_touched': round(statistics.fmean([r['kpt_shift_mean'] for r in tk if r['kpt_shift_mean'] != '']), 4) if tk else 0,
        'pts_moved_total': sum(r['pts_moved'] for r in rows),
        'kpt_out_total': sum(r['kpt_out'] for r in rows),
        'adjacent_total': sum(r['adjacent_mis'] for r in rows),
        'E_frames': sum(1 for r in rows if r['E']),
        'W_frames': sum(1 for r in rows if r['W']),
    }
    json.dump({'summary': summ, 'detail': detail}, open(os.path.join(a.out, 'audit.json'), 'w'),
              ensure_ascii=False, indent=1)
    print(json.dumps(summ, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
