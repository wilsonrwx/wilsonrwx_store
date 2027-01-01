#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""框高/人体纵向跨度：三套口径并列（全 34 点、旧版可见点、新版可见点），外加轮廓口径交叉验证。"""
import importlib.util
import json
import os
import sys

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('a', os.path.join(HERE, 'audit_export_v1.py'))
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
spec2 = importlib.util.spec_from_file_location('c', os.path.join(HERE, 'compare_export_v1_v2.py'))
m = importlib.util.module_from_spec(spec2)
spec2.loader.exec_module(m)

OLD, NEW = m.OLD, m.NEW
FR = os.path.join(HERE, '..', '07_试点包100帧_20261231', 'frames')


def fg_span(img, box):
    """轮廓口径：在框外扩 1.5 倍的裁片里，用"与水体颜色的距离"取前景，量其纵向跨度。

    水体颜色取裁片四周边缘像素的中位数；前景=与水体色差 > 阈值。
    返回 (前景纵向跨度, 前景像素数, 框内前景占比)。
    """
    x1, y1, x2, y2 = int(box['x1']), int(box['y1']), int(box['x2']), int(box['y2'])
    bw, bh = x2 - x1, y2 - y1
    X1, Y1 = max(0, x1 - bw // 2), max(0, y1 - bh // 2)
    X2, Y2 = min(img.shape[1], x2 + bw // 2), min(img.shape[0], y2 + bh // 2)
    roi = img[Y1:Y2, X1:X2].astype(np.float32)
    if roi.size == 0:
        return 0, 0, 0.0
    edge = np.concatenate([roi[:3].reshape(-1, 3), roi[-3:].reshape(-1, 3),
                           roi[:, :3].reshape(-1, 3), roi[:, -3:].reshape(-1, 3)])
    water = np.median(edge, axis=0)
    dist = np.linalg.norm(roi - water, axis=2)
    thr = max(18.0, float(np.percentile(dist, 72)))
    mask = (dist > thr).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    if n <= 1:
        return 0, 0, 0.0
    # 取与框中心重合、面积最大的连通域
    cy, cx = (y1 + y2) // 2 - Y1, (x1 + x2) // 2 - X1
    cx = min(max(cx, 0), lab.shape[1] - 1); cy = min(max(cy, 0), lab.shape[0] - 1)
    pick, best = 0, -1
    for k in range(1, n):
        if stats[k, cv2.CC_STAT_AREA] < 400:
            continue
        if lab[cy, cx] == k:
            pick = k
            break
        if stats[k, cv2.CC_STAT_AREA] > best:
            best, pick = stats[k, cv2.CC_STAT_AREA], k
    ys = np.where(lab == pick)[0]
    span = int(ys.max() - ys.min()) if len(ys) else 0
    inside = float(((lab == pick)[(y1 - Y1):(y2 - Y1), (x1 - X1):(x2 - X1)]).mean()) if bw > 0 and bh > 0 else 0.0
    return span, int((lab == pick).sum()), round(inside, 3)


def span_of(pts):
    ys = [p[1] for p in pts if p]
    return (max(ys) - min(ys)) if len(ys) > 1 else 0


def main():
    O, N = a.parse(OLD), a.parse(NEW)
    rows = []
    for n in sorted(N):
        if not N[n]['skel']:
            continue
        nb, ob = N[n]['boxes'][0], O[n]['boxes'][0]
        nsk, osk = N[n]['skel'][0], O[n]['skel'][0]
        if m.outside_cnt(nsk) == 0:
            continue
        bh = nb['y2'] - nb['y1']
        nb_old = ob['y2'] - ob['y1']
        s_all = span_of(nsk['pts'])
        nm, om = m.vis_mask(nsk, nb), m.vis_mask(osk, ob)
        s_vis_new = span_of([p for p, v in zip(nsk['pts'], nm) if v])
        s_vis_old = span_of([p for p, v in zip(osk['pts'], om) if v])
        img = cv2.imread(os.path.join(FR, n))
        fg, fgpx, inside = fg_span(img, nb) if img is not None else (0, 0, 0)
        # 点是否在两个版本间移动过
        drift = max((((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5
                     for p, q in zip(nsk['pts'], osk['pts']) if p and q), default=0)
        rows.append({
            'idx': int(n.split('_')[0][4:]) - 1, 'frame': n,
            'box_h': round(bh, 1), 'box_h_old': round(nb_old, 1),
            'r_all34': round(s_all / bh, 2), 'r_vis_old': round(s_vis_old / nb_old, 2),
            'r_vis_new': round(s_vis_new / bh, 2),
            'r_silhouette': round(bh / fg, 2) if fg else '',
            'fg_span': fg, 'fg_px': fgpx, 'inside_ratio': inside,
            'pt_drift_px': round(drift, 1),
        })
    rows.sort(key=lambda r: -r['r_all34'])
    json.dump(rows, open('/tmp/u28b/span.json', 'w'), ensure_ascii=False, indent=1)
    print('帧 框高 全34点 旧可见 新可见 轮廓 框内前景占比 点漂移')
    for r in rows:
        print(f"{r['idx']:>2} {r['box_h']:>6} {r['r_all34']:>6} {r['r_vis_old']:>6} {r['r_vis_new']:>6} "
              f"{str(r['r_silhouette']):>5} {r['inside_ratio']:>6} {r['pt_drift_px']:>4}")


if __name__ == '__main__':
    main()
