#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""标注校验脚本（试点包用）。只用标准库，数据工程师直接 python3 跑。

用法：
  python3 check_annotations.py --xml ../preannot/pilot_cvat.xml --frames ../frames
  python3 check_annotations.py --xml 标注_v1.xml --ref ../preannot/pilot_cvat.xml   # 与预标注对比
  python3 check_annotations.py --xml 甲.xml --other 乙.xml                          # 双标一致性
  python3 check_annotations.py --xml a.xml --frames ../frames --out ../reports/r.csv

判据（E=错误，必须改；W=待确认，需人工看一眼）：
  E_IMG_MISSING     XML 引用的图在 frames 目录不存在
  E_IMG_NO_ANNOT    frames 有的图在 XML 里没有记录（漏交整帧）
  E_BOX_OOB         框越界（超出画面 >1 px）
  E_BOX_ASPECT      框长宽比 w/h <0.7 或 >4（现网异常框口径）
  E_BOX_TINY        框宽 < 3% 画幅（远景仍要标，但不能是几个像素）
  E_KPT_COUNT       关键点数 ≠ 23
  E_KPT_OUT         可见点落在框外（按框外扩 12% 判）
  E_KPT_CLUSTER     可见点挤在一处（包围盒 < 12% 框宽×12% 框高）
  E_DUP_BOX         同帧两框 IoU>0.6 或 包含比>0.85（重复框/两人重叠）
  W_EMPTY_FRAME     整帧无标注（需确认是真无人还是漏标）
  W_KPT_FEW         可见点 <6（骨架画不出，确认是否整帧 ignore）
  W_MISS_BOX        预标注有框（conf≥0.35）而本文件无对应框（疑似漏标）
  W_EXTRA_BOX       本文件有框而预标注无对应（可能是真检出，确认）
  W_BOX_SMALL       框宽 / 预标注框宽 <0.85（疑似只框躯干）
  W_BOX_SHIFT       与预标注框 0.3≤IoU<0.6（位置差异大）
"""
import argparse
import csv
import json
import os
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

PAD = 0.12          # 框外扩容差
EXCLUDE_R = 0.02    # 与框心重合（不可见点约定导出到框心）的判定半径，按框宽比例


def parse_xml(path, img_dir=None):
    root = ET.parse(path).getroot()
    data = {}
    for im in root.findall('image'):
        name = im.get('name')
        w, h = float(im.get('width')), float(im.get('height'))
        boxes, pts = [], []
        for b in im.findall('box'):
            x1, y1 = float(b.get('xtl')), float(b.get('ytl'))
            x2, y2 = float(b.get('xbr')), float(b.get('ybr'))
            attrs = {a.get('name'): (a.text or '') for a in b.findall('attribute')}
            boxes.append({'x1': x1, 'y1': y1, 'x2': x2, 'y2': y2, 'label': b.get('label'),
                          'conf': attrs.get('conf', ''), 'priority': attrs.get('priority', '')})
        for p in im.findall('points'):
            raw = (p.get('points') or '').strip()
            coords = []
            if raw:
                for seg in raw.split(';'):
                    xs = seg.split(',')
                    coords.append((float(xs[0]), float(xs[1])))
            attrs = {a.get('name'): (a.text or '') for a in p.findall('attribute')}
            pts.append({'coords': coords, 'label': p.get('label'), 'conf_mean': attrs.get('conf_mean', ''),
                        'n_vis': attrs.get('n_vis', '')})
        data[name] = {'w': w, 'h': h, 'boxes': boxes, 'pts': pts,
                      'file_exists': (os.path.exists(os.path.join(img_dir, name)) if img_dir else None)}
    return data


def iou(a, b):
    ix = max(0.0, min(a['x2'], b['x2']) - max(a['x1'], b['x1']))
    iy = max(0.0, min(a['y2'], b['y2']) - max(a['y1'], b['y1']))
    inter = ix * iy
    ua = (a['x2'] - a['x1']) * (a['y2'] - a['y1']) + (b['x2'] - b['x1']) * (b['y2'] - b['y1']) - inter
    return inter / ua if ua > 0 else 0.0, inter


def box_of_points(coords):
    xs = [c[0] for c in coords]
    ys = [c[1] for c in coords]
    return {'x1': min(xs), 'y1': min(ys), 'x2': max(xs), 'y2': max(ys)}


def visible_points(coords, box, r=EXCLUDE_R):
    """剔除导出约定放在框心附近的点（不可见点），剩下的当可见点。"""
    if not coords or box is None:
        return coords
    bw = box['x2'] - box['x1']
    bh = box['y2'] - box['y1']
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    tol = r * max(bw, bh)
    return [c for c in coords if abs(c[0] - cx) > tol or abs(c[1] - cy) > tol]


def check_one(name, im, ref=None):
    issues = []
    W, H = im['w'], im['h']
    boxes = im['boxes']
    pts = im['pts']

    if im['file_exists'] is False:
        issues.append(('E_IMG_MISSING', 'error', f'frames/ 下没有 {name}'))

    if not boxes and not pts:
        issues.append(('W_EMPTY_FRAME', 'warn', '整帧无框无点，需确认是真无人还是漏标'))

    for bi, b in enumerate(boxes, start=1):
        bw, bh = b['x2'] - b['x1'], b['y2'] - b['y1']
        if b['x1'] < -1 or b['y1'] < -1 or b['x2'] > W + 1 or b['y2'] > H + 1:
            issues.append(('E_BOX_OOB', 'error',
                           f'框{bi} 越界 x[{b["x1"]:.0f},{b["x2"]:.0f}] y[{b["y1"]:.0f},{b["y2"]:.0f}] 画面{W:.0f}×{H:.0f}'))
        if bh > 0 and (bw / bh < 0.7 or bw / bh > 4):
            issues.append(('E_BOX_ASPECT', 'error', f'框{bi} 长宽比 {bw / max(bh, 1e-6):.2f} 越界(0.7–4)'))
        if bw < 0.03 * W:
            issues.append(('E_BOX_TINY', 'error', f'框{bi} 宽 {bw:.0f}px < 3% 画幅'))

    # 重复框 / 两人重叠
    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            v, inter = iou(boxes[i], boxes[j])
            a1 = (boxes[i]['x2'] - boxes[i]['x1']) * (boxes[i]['y2'] - boxes[i]['y1'])
            a2 = (boxes[j]['x2'] - boxes[j]['x1']) * (boxes[j]['y2'] - boxes[j]['y1'])
            contain = inter / min(a1, a2) if min(a1, a2) > 0 else 0
            if v > 0.6 or contain > 0.85:
                issues.append(('E_DUP_BOX', 'error',
                               f'框{i + 1}与框{j + 1} IoU={v:.2f} 包含比={contain:.2f}'))

    for pi, p in enumerate(pts, start=1):
        coords = p['coords']
        if len(coords) != 23:
            issues.append(('E_KPT_COUNT', 'error', f'点集{pi} 有 {len(coords)} 个点，应为 23'))
        if not boxes:
            issues.append(('E_KPT_NO_BOX', 'error', f'点集{pi} 没有对应的人体框'))
            continue
        # 取包含该点集大部分点的框
        best, bestn = None, -1
        for b in boxes:
            n = sum(1 for c in coords if b['x1'] - PAD * (b['x2'] - b['x1']) <= c[0] <= b['x2'] + PAD * (b['x2'] - b['x1'])
                    and b['y1'] - PAD * (b['y2'] - b['y1']) <= c[1] <= b['y2'] + PAD * (b['y2'] - b['y1']))
            if n > bestn:
                best, bestn = b, n
        b = best
        bw, bh = b['x2'] - b['x1'], b['y2'] - b['y1']
        out = [c for c in coords
               if not (b['x1'] - PAD * bw <= c[0] <= b['x2'] + PAD * bw
                       and b['y1'] - PAD * bh <= c[1] <= b['y2'] + PAD * bh)]
        if out:
            issues.append(('E_KPT_OUT', 'error', f'点集{pi} 有 {len(out)} 个点落在框外(外扩{PAD:.0%})'))
        vis = visible_points(coords, b)
        if len(vis) < 6:
            issues.append(('W_KPT_FEW', 'warn', f'点集{pi} 可见点仅 {len(vis)} 个（<6 画不出骨架）'))
        if len(vis) >= 3:
            pb = box_of_points(vis)
            if (pb['x2'] - pb['x1']) < 0.12 * bw and (pb['y2'] - pb['y1']) < 0.12 * bh:
                issues.append(('E_KPT_CLUSTER', 'error',
                               f'点集{pi} 可见点挤在 {(pb["x2"] - pb["x1"]):.0f}×{(pb["y2"] - pb["y1"]):.0f} px 内'))

    # 与预标注对照
    if ref:
        rb = ref['boxes']
        for b in rb:
            cand = max([iou(b, x)[0] for x in boxes] or [0.0])
            conf = float(b['conf']) if b['conf'] not in ('', None) else 1.0
            if cand < 0.3 and conf >= 0.35:
                issues.append(('W_MISS_BOX', 'warn', f'预标注框(conf={conf:.2f}) 在标注里无对应，疑似漏标'))
        for x in boxes:
            if not rb:
                break
            best = max(iou(x, b)[0] for b in rb)
            if best < 0.3:
                issues.append(('W_EXTRA_BOX', 'warn', '标注框在预标注里无对应，确认是否真检出'))
            elif best < 0.6:
                issues.append(('W_BOX_SHIFT', 'warn', f'与预标注框 IoU={best:.2f}，位置差异大'))
            else:
                b0 = max(rb, key=lambda b: iou(x, b)[0])
                rw = b0['x2'] - b0['x1']
                if rw > 0 and (x['x2'] - x['x1']) / rw < 0.85:
                    issues.append(('W_BOX_SMALL', 'warn',
                                   f'框宽为预标注的 {(x["x2"] - x["x1"]) / rw:.0%}，疑似只框躯干'))
    return issues


def dual_compare(A, B):
    """双标一致性：同帧匹配框的 IoU 与点平均距离。

    点距分两列：
      kpt_dist_norm  全部 23 点均值——会被"不可见点导出到框心"稀释，只作参考
      kpt_dist_vis   只算两人都判为可见的点（剔除落在框心 EXCLUDE_R 内的点），这才是真口径
    """
    rows = []
    for name in sorted(set(A) & set(B)):
        a, b = A[name], B[name]
        if not a['boxes'] or not b['boxes']:
            continue
        best = max(((iou(x, y)[0], x, y) for x in a['boxes'] for y in b['boxes']), key=lambda t: t[0])
        v, ba, bb = best
        d = dv = ''
        nvis = 0
        if a['pts'] and b['pts'] and len(a['pts'][0]['coords']) == len(b['pts'][0]['coords']):
            diag = ((ba['x2'] - ba['x1']) ** 2 + (ba['y2'] - ba['y1']) ** 2) ** 0.5
            pa, pb = a['pts'][0]['coords'], b['pts'][0]['coords']
            ds = [((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5 / diag for p, q in zip(pa, pb)]
            d = sum(ds) / len(ds)
            va, vb = set(map(id, visible_points(pa, ba))), set(map(id, visible_points(pb, bb)))
            keep = [k for k in range(len(pa)) if id(pa[k]) in va and id(pb[k]) in vb]
            nvis = len(keep)
            if keep:
                dv = sum(ds[k] for k in keep) / len(keep)
        rows.append({'frame': name, 'box_iou': round(v, 3),
                     'kpt_dist_norm': round(d, 4) if d != '' else '',
                     'kpt_dist_vis': round(dv, 4) if dv != '' else '', 'n_vis_pair': nvis})
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--ref', default='')
    ap.add_argument('--other', default='')
    ap.add_argument('--frames', default='')
    ap.add_argument('--out', default='check_report.csv')
    ap.add_argument('--out-summary', default='check_summary.csv')
    args = ap.parse_args()

    A = parse_xml(args.xml, args.frames or None)
    R = parse_xml(args.ref, args.frames or None) if args.ref else None

    rows, per_frame = [], {}
    for name in sorted(A):
        iss = check_one(name, A[name], R.get(name) if R else None)
        per_frame[name] = iss
        for cid, sev, detail in iss:
            rows.append({'frame': name, 'check': cid, 'severity': sev, 'detail': detail})

    if args.frames:
        on_disk = {f for f in os.listdir(args.frames) if f.lower().endswith(('.jpg', '.jpeg', '.png'))}
        for f in sorted(on_disk - set(A)):
            rows.append({'frame': f, 'check': 'E_IMG_NO_ANNOT', 'severity': 'error', 'detail': 'XML 里没有这一帧'})
            per_frame.setdefault(f, []).append(('E_IMG_NO_ANNOT', 'error', 'XML 里没有这一帧'))

    with open(args.out, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=['frame', 'check', 'severity', 'detail'])
        wr.writeheader()
        wr.writerows(rows)

    all_checks = ['E_IMG_MISSING', 'E_IMG_NO_ANNOT', 'E_BOX_OOB', 'E_BOX_ASPECT', 'E_BOX_TINY',
                  'E_KPT_COUNT', 'E_KPT_NO_BOX', 'E_KPT_OUT', 'E_KPT_CLUSTER', 'E_DUP_BOX',
                  'W_EMPTY_FRAME', 'W_KPT_FEW', 'W_MISS_BOX', 'W_EXTRA_BOX', 'W_BOX_SMALL', 'W_BOX_SHIFT']
    cnt = defaultdict(int)
    for r in rows:
        cnt[r['check']] += 1
    n = len(per_frame)
    e_frames = sum(1 for v in per_frame.values() if any(s == 'error' for _, s, _ in v))
    w_frames = sum(1 for v in per_frame.values() if any(s == 'warn' for _, s, _ in v))
    clean = sum(1 for v in per_frame.values() if not v)
    summ = [{'item': '帧数', 'value': n},
            {'item': '无任何问题帧数', 'value': clean},
            {'item': '总通过率(无 E/W)', 'value': f'{clean / n:.1%}' if n else '—'},
            {'item': '有 E 级错误帧数', 'value': e_frames},
            {'item': 'E 级通过率', 'value': f'{1 - e_frames / n:.1%}' if n else '—'},
            {'item': '仅有 W 级待确认帧数', 'value': w_frames},
            {'item': '问题条目总数', 'value': len(rows)}]
    for c in all_checks:
        summ.append({'item': c, 'value': cnt.get(c, 0)})
    with open(args.out_summary, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=['item', 'value'])
        wr.writeheader()
        wr.writerows(summ)

    if args.other:
        dual = dual_compare(A, parse_xml(args.other, args.frames or None))
        p = os.path.join(os.path.dirname(args.out) or '.', 'dual_agreement.csv')
        with open(p, 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.DictWriter(f, fieldnames=list(dual[0].keys()) if dual else ['frame'])
            wr.writeheader()
            wr.writerows(dual)
        if dual:
            def q(vals, r):
                s = sorted(vals)
                return s[min(len(s) - 1, int(len(s) * r))]
            ious = [d['box_iou'] for d in dual]
            dv = [d['kpt_dist_vis'] for d in dual if d['kpt_dist_vis'] != '']
            print(f'双标：匹配帧 {len(dual)}｜框 IoU 中位 {q(ious, .5):.3f}、P10 {q(ious, .1):.3f}'
                  f'（门槛：中位 ≥0.85 且 P10 ≥0.65）')
            if dv:
                print(f'      可见点距（按框对角归一）中位 {q(dv, .5):.4f}、P90 {q(dv, .9):.4f}'
                      f'（门槛：中位 ≤0.05 且 P90 ≤0.12）')
            print(f'      明细 {p}')
            if n_small := sum(1 for d in dual if d['box_iou'] < 0.65):
                print(f'      注意：{n_small} 帧 IoU<0.65，需人工裁决')

    print(f'帧数 {n}｜无问题 {clean}（{clean / n:.1%}）｜E 级 {e_frames} 帧'
          f'（E 通过率 {1 - e_frames / n:.1%}）｜仅 W {w_frames} 帧｜条目 {len(rows)}')
    for c in all_checks:
        if cnt.get(c):
            print(f'  {c:16s} {cnt[c]}')
    print('明细 ->', args.out)
    print('汇总 ->', args.out_summary)


if __name__ == '__main__':
    main()
