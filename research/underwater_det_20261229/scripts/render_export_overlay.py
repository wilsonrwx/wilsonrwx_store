#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""渲染导出标注的叠图：框 + 34 点（带编号）+ 越界点标红，并拼接触表。

用法：--user 导出XML --frames 帧目录 --out 输出目录 [--only 帧名清单]
"""
import argparse
import csv
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audit_export_v1 import parse  # noqa: E402

PAD = 0.12


def draw(img, boxes, skel, name):
    out = img.copy()
    h, w = out.shape[:2]
    for b in boxes:
        cv2.rectangle(out, (int(b['x1']), int(b['y1'])), (int(b['x2']), int(b['y2'])), (0, 255, 0), 2)
    if skel:
        s = skel[0]
        box = boxes[0] if boxes else None
        for i, (p, f) in enumerate(zip(s['pts'], s['flags']), 1):
            if p is None:
                continue
            outside = f and (f[0] or f[1])
            if outside:
                col = (255, 0, 255)
            elif box and (p[0] < box['x1'] - PAD * (box['x2'] - box['x1']) or
                          p[0] > box['x2'] + PAD * (box['x2'] - box['x1']) or
                          p[1] < box['y1'] - PAD * (box['y2'] - box['y1']) or
                          p[1] > box['y2'] + PAD * (box['y2'] - box['y1'])):
                col = (0, 0, 255)
            else:
                col = (0, 255, 255)
            cv2.circle(out, (int(p[0]), int(p[1])), 3, col, -1)
            cv2.putText(out, str(i), (int(p[0]) + 3, int(p[1]) - 3),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.35, col, 1, cv2.LINE_AA)
    cv2.putText(out, name, (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2, cv2.LINE_AA)
    cv2.putText(out, name, (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 1, cv2.LINE_AA)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--user', required=True)
    ap.add_argument('--frames', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--only', default='')
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    U = parse(a.user)
    only = set(x.strip() for x in a.only.split(',') if x.strip())
    names = [n for n in sorted(U) if (not only or n in only)]
    tiles = []
    for n in names:
        p = os.path.join(a.frames, n)
        img = cv2.imread(p)
        if img is None:
            continue
        im = draw(img, U[n]['boxes'], U[n]['skel'], n.replace('.jpg', ''))
        cv2.imwrite(os.path.join(a.out, 'ov_' + n.replace('.jpg', '.png')), im)
        tiles.append(cv2.resize(im, (640, 360)))
    if tiles:
        cols = 3
        rows = (len(tiles) + cols - 1) // cols
        sheet = np.zeros((rows * 360, cols * 640, 3), np.uint8)
        for i, t in enumerate(tiles):
            r, c = divmod(i, cols)
            sheet[r * 360:(r + 1) * 360, c * 640:(c + 1) * 640] = t
        cv2.imwrite(os.path.join(a.out, 'contact_sheet.png'), sheet)
        print('渲染', len(tiles), '张，接触表 contact_sheet.png')


if __name__ == '__main__':
    main()
