#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""分辨率路线评估：分块检测 × 姿态输入分辨率。

组：
  base       检测 640 整帧（沿用上一轮缓存）+ 姿态 192×256
  tile2x2    帧切 2×2（每块 640×360 原生像素，scale=1.0）→ 全局 NMS → 姿态 192×256
  tile1x2    帧纵向切成左右两半（每块 640×720）→ 全局 NMS → 姿态 192×256
  *_p384     同上，但姿态改用 rtmpose-m 288×384 权重（同族 1.5×，3:4）

说明：源片是 1280×720。真实 4K 帧切 2×2 后每块 1920×1080，缩到 640 内容区仍是 640×360，
与本实验每块 640×360 原生进 640 的**几何尺度完全一致**，但真实 4K 是 3:1 平均降采样、我们这里是 1:1 原生像素。
因此本实验给出的是"4K 切块"这条路的上界，不是它的实测值。

用法：
  python resolution_eval.py --mode tile2x2 --pose 192 --cfg ... --ckpt ... --tag tile2x2_p192
"""
import argparse
import json
import os
import statistics
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ablation_eval import (Det, detect_frame, merge_boxes, PoseRTMPose, valid_mask,  # noqa: E402
                           frame_bad, limb_flags, POSE_MIN_MEAN, DET_SCORE_MIN, in_box)

W_IMG, H_IMG = 1280, 720


def detect_tiled(det, img, nx, ny):
    h, w = img.shape[:2]
    tw, th = w // nx, h // ny
    allb, passes, ms = [], 0, 0.0
    for j in range(ny):
        for i in range(nx):
            tile = img[j * th:(j + 1) * th, i * tw:(i + 1) * tw]
            bs, stage, n, m = detect_frame(det, tile)
            passes += n
            ms += m
            for z in bs:
                allb.append({'x': float(z['x']) + i * tw, 'y': float(z['y']) + j * th,
                             'w': float(z['w']), 'h': float(z['h']), 'score': float(z['score'])})
    merged = merge_boxes(allb, [])            # 跨块全局 NMS（IoU 0.45 / 包含 0.8，最多 6 框）
    return merged, passes, ms


def build_pose(kind, cfg, ckpt):
    return PoseRTMPose(cfg, ckpt, flip=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', choices=['base', 'tile2x2', 'tile1x2'], required=True)
    ap.add_argument('--pose', choices=['192', '384'], default='192')
    ap.add_argument('--frames', default='/home/trae/uw_ablation/frames')
    ap.add_argument('--cache', default='/home/trae/uw_ablation/abl')
    ap.add_argument('--det-model', default='/home/trae/uw_ablation/models/yolov8n-pose-640.onnx')
    ap.add_argument('--cfg', required=True)
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--tag', required=True)
    ap.add_argument('--threads', type=int, default=5)
    ap.add_argument('--kpt-thr', type=float, default=0.3)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--live-det', action='store_true',
                    help='base 组也现场跑检测（不用缓存），让六组处在同一运行时口径')
    args = ap.parse_args()

    det = Det(args.det_model, 640, args.threads, spin=False)   # 关自旋：否则同进程姿态被拖慢约 10 倍（见 6.1）
    pose = build_pose(args.pose, args.cfg, args.ckpt)
    files = sorted(f for f in os.listdir(args.frames) if f.lower().endswith('.jpg'))
    if args.limit:
        files = files[:args.limit]

    base_cache = None
    if args.mode == 'base' and not args.live_det:
        base_cache = {f['frame']: f for f in json.load(
            open(os.path.join(args.cache, 'det_n640.json')))['frames']}

    recs = []
    for idx, fn in enumerate(files, start=1):
        img = cv2.imread(os.path.join(args.frames, fn))
        if base_cache is not None:
            c = base_cache[idx]
            boxes, det_passes, det_ms = c['boxes'], c['det_passes'], c['det_ms']
        elif args.mode == 'tile2x2':
            boxes, det_passes, det_ms = detect_tiled(det, img, 2, 2)
        elif args.mode == 'tile1x2':
            boxes, det_passes, det_ms = detect_tiled(det, img, 2, 1)
        else:
            boxes, det_passes, det_ms = detect_tiled(det, img, 1, 1)

        prim = None
        if boxes:
            prim = max(boxes, key=lambda b: (b['score'], b['w'] * b['h']))
        pose_passes, pose_ms, used, pts, ok = 0, 0.0, None, None, []
        bad, why = False, ''
        if prim is not None:
            pts, pose_ms, pose_passes = pose.infer(img, prim)
            ok = valid_mask(pts, prim, args.kpt_thr, W_IMG, H_IMG)
            bad, why = frame_bad(prim, pts, ok, W_IMG, H_IMG, pose.kind)
            used = prim
        if pts is not None:
            n_valid = int(sum(ok[:23]))
            mean17 = float(np.mean([max(0.0, float(pts[i, 2])) for i in range(17)]))
            skel = (n_valid >= 6) and (mean17 >= POSE_MIN_MEAN)
            limbs = limb_flags(pts, ok, pose.kind)
        else:
            n_valid, skel, limbs = 0, False, None
        recs.append({
            'frame': idx, 'show': int(used is not None), 'skel': int(skel),
            'bad': int(bad), 'bad_reason': why,
            'w_norm': (used['w'] / W_IMG) if used else '',
            'aspect': (used['w'] / used['h']) if used else '',
            'n_valid': n_valid,
            'score': round(prim['score'], 4) if prim else 0.0,
            'cx': (used['x'] + used['w'] / 2) / W_IMG if used else '',
            'cy': (used['y'] + used['h'] / 2) / H_IMG if used else '',
            'hands_full': (1 if limbs['hands_full'] else 0) if limbs else '',
            'feet_full': (1 if limbs['feet_full'] else 0) if limbs else '',
            'det_passes': det_passes, 'det_ms': round(det_ms, 2),
            'pose_passes': pose_passes, 'pose_ms': round(pose_ms, 2),
        })
        if idx % 100 == 0:
            print(f'  {args.tag} {idx}/{len(files)}', flush=True)

    # 误检：以 base 组高分框为锚的参考轨迹做离群判定（各组同一把尺）
    from ablation_eval import track_outliers
    if args.mode == 'base':
        ref = [{'cx': r['cx'], 'cy': r['cy'], 't': r['frame'] / 33.0, 'score': r['score']} for r in recs]
        outliers = track_outliers(ref)
        json.dump(sorted(outliers), open(os.path.join(args.cache, 'ref_outliers.json'), 'w'))
    else:
        outliers = set(json.load(open(os.path.join(args.cache, 'ref_outliers.json'))))

    n = len(recs)
    shown = [r for r in recs if r['show']]
    wl = [r['w_norm'] for r in shown if r['w_norm'] != '']
    asp = [r['aspect'] for r in shown if r['aspect'] != '']
    res = {
        'tag': args.tag, 'mode': args.mode, 'pose_input': args.pose, 'frames': n,
        'box_rate': round(len(shown) / n, 4),
        'w_median': round(statistics.median(wl), 4) if wl else None,
        'w_coverage': round(statistics.median(wl) / 0.56, 4) if wl else None,
        'abnormal_rate': round(sum(1 for a in asp if a < 0.7 or a > 4) / len(asp), 4) if asp else None,
        'pts_mean': round(statistics.fmean([r['n_valid'] for r in shown]), 2) if shown else 0,
        'skel_rate': round(sum(r['skel'] for r in recs) / n, 4),
        'draw_right': round(sum(1 for r in recs if r['show'] and r['skel'] and not r['bad']) / n, 4),
        'draw_wrong': sum(1 for r in recs if r['show'] and r['skel'] and r['bad']),
        'fp_frames': sum(1 for i, r in enumerate(recs) if i in outliers and r['show']),
        'det_ms': round(statistics.fmean([r['det_ms'] for r in recs]), 1),
        'pose_ms': round(statistics.fmean([r['pose_ms'] for r in recs]), 1),
        'det_passes': round(statistics.fmean([r['det_passes'] for r in recs]), 2),
        'pose_passes': round(statistics.fmean([r['pose_passes'] for r in recs]), 2),
        'hands_full': round(sum(1 for r in shown if r['hands_full'] == 1) / n, 4),
        'feet_full': round(sum(1 for r in shown if r['feet_full'] == 1) / n, 4),
    }
    res['total_ms'] = round(res['det_ms'] + res['pose_ms'], 1)
    import csv
    with open(os.path.join(args.cache, f'res_{args.tag}.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=list(recs[0].keys()))
        wr.writeheader()
        wr.writerows(recs)
    json.dump(res, open(os.path.join(args.cache, f'res_{args.tag}.json'), 'w'),
              ensure_ascii=False, indent=2, default=lambda o: float(o))
    print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
