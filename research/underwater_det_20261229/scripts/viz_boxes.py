#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""基线证据图：逐帧框 + 关键点 + 0.1 格网格，用于人工核对"框 vs 身体实宽"。

用法：python viz_boxes.py --frames <抽帧目录> --model <onnx> --out <目录> --ids 120,250,380,500
"""
import argparse
import os

import cv2
import numpy as np

from baseline_eval import Detector, detect_frame

SKELETON = [(5, 7), (7, 9), (6, 8), (8, 10), (5, 6), (5, 11), (6, 12), (11, 12),
            (11, 13), (13, 15), (12, 14), (14, 16), (0, 1), (0, 2), (1, 3), (2, 4), (3, 5), (4, 6)]


def draw_grid(img):
    h, w = img.shape[:2]
    for i in range(1, 10):
        x = int(w * i / 10)
        cv2.line(img, (x, 0), (x, h), (255, 255, 255), 1)
        cv2.putText(img, f'{i/10:.1f}', (x + 3, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1)
    cv2.line(img, (0, int(h * 0.5)), (w, int(h * 0.5)), (200, 200, 200), 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--frames', required=True)
    ap.add_argument('--model', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--ids', default='120,250,380,500')
    ap.add_argument('--imgsz', type=int, default=640)
    ap.add_argument('--kpt-thr', type=float, default=0.5)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    det = Detector(args.model, args.imgsz, 0)
    for fid in [int(x) for x in args.ids.split(',')]:
        p = os.path.join(args.frames, f'f_{fid:05d}.jpg')
        if not os.path.exists(p):
            continue
        img = cv2.imread(p)
        h, w = img.shape[:2]
        boxes, kpts, stage, ms, passes = detect_frame(det, img, args.kpt_thr)
        vis = img.copy()
        draw_grid(vis)
        best_i, best_key = -1, -1e18
        for i, b in enumerate(boxes):
            key = b['score'] * 1000 + min(999, b['w'] * b['h'] * 1000)
            if key > best_key:
                best_key, best_i = key, i
        for i, b in enumerate(boxes):
            col = (0, 0, 255) if i == best_i else (0, 165, 255)
            cv2.rectangle(vis, (int(b['x']), int(b['y'])), (int(b['x'] + b['w']), int(b['y'] + b['h'])), col, 2)
            cv2.putText(vis, f"{b['w']/w:.2f}w x {b['h']/h:.2f}h s={b['score']:.2f}",
                        (int(b['x']), max(14, int(b['y']) - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, col, 2)
        if best_i >= 0 and kpts[best_i]:
            for (nx, ny, s) in kpts[best_i]:
                if s >= args.kpt_thr:
                    cv2.circle(vis, (int(nx * w), int(ny * h)), 3, (0, 255, 0), -1)
            for a, b2 in SKELETON:
                pa, pb = kpts[best_i][a], kpts[best_i][b2]
                if pa[2] >= args.kpt_thr and pb[2] >= args.kpt_thr:
                    cv2.line(vis, (int(pa[0] * w), int(pa[1] * h)), (int(pb[0] * w), int(pb[1] * h)), (0, 255, 0), 1)
        cv2.putText(vis, f'f{fid} n={len(boxes)} stage={stage}', (8, h - 10),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 255, 255), 2)
        cv2.imwrite(os.path.join(args.out, f'viz_{fid:05d}.jpg'), vis, [cv2.IMWRITE_JPEG_QUALITY, 88])
        print(fid, len(boxes), stage, [round(b['w'] / w, 3) for b in boxes])


if __name__ == '__main__':
    main()
