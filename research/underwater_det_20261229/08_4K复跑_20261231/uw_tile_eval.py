#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""水下片「整帧 vs 分块 × 姿态分辨率」六组对照执行器（4K 复跑用）。

依赖：numpy / opencv-python / onnxruntime（不需要 torch / mmpose）
模型：默认读 /home/trae/uw_ablation/models 或 --models 指定

用法：
    python3 uw_tile_eval.py --video foo.mp4 --probe
    python3 uw_tile_eval.py --video foo.mp4 --out out_4k
    python3 uw_tile_eval.py --frames-dir frames/ --out out --limit 40
"""
import argparse
import csv
import hashlib
import json
import math
import os
import platform
import resource
import statistics
import sys
import time

import cv2
import numpy as np
import onnxruntime as ort

# ---------------------------------------------------------------- 口径常量（与 app.js 及前序评估一致）
DET_SIZE = 640
DET_SCORE_MIN = 0.35
DET_SCORE_FALLBACK = 0.22
DET_RECHECK_SCORE = 0.45
NMS_IOU = 0.45
MAX_KEEP = 6
MIN_AREA_RATIO = 0.0015
DRAW_BOX_PAD = 0.12
POSE_MIN_MEAN = 0.22
KPT_THR = 0.30
BODY_W_RATIO = 0.56
BODY_M = 2.0

L_ANKLE, R_ANKLE, L_HEEL, R_HEEL = 15, 16, 19, 22
LHAND_BASE, RHAND_BASE = 91, 112
HAND_TIPS = [4, 12, 20]

POSES = [('p192', 'pose_m_192x256'), ('p384', 'pose_l_384x288')]


# ---------------------------------------------------------------- 检测
def letterbox(img, size):
    h, w = img.shape[:2]
    r = min(size / w, size / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    ox, oy = (size - nw) / 2.0, (size - nh) / 2.0
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    interp = cv2.INTER_AREA if r < 1 else cv2.INTER_LINEAR
    x0, y0 = int(round(ox)), int(round(oy))
    canvas[y0:y0 + nh, x0:x0 + nw] = cv2.resize(img, (nw, nh), interpolation=interp)
    blob = canvas[:, :, ::-1].astype(np.float32) / 255.0
    return np.ascontiguousarray(np.transpose(blob, (2, 0, 1))[None]), ox, oy, r, w, h


def nms(cand):
    cand.sort(key=lambda b: -b[4])
    kept = []
    for b in cand:
        ok = True
        for a in kept:
            ix = max(0.0, min(b[2], a[2]) - max(b[0], a[0]))
            iy = max(0.0, min(b[3], a[3]) - max(b[1], a[1]))
            inter = ix * iy
            uni = (b[2] - b[0]) * (b[3] - b[1]) + (a[2] - a[0]) * (a[3] - a[1]) - inter
            if uni > 0 and inter / uni > NMS_IOU:
                ok = False
                break
        if ok:
            kept.append(b)
        if len(kept) >= MAX_KEEP:
            break
    return kept


def merge_boxes(a, b):
    allb = sorted(a + b, key=lambda x: -x['score'])
    kept = []
    for x in allb:
        dup = False
        for y in kept:
            ix = max(0.0, min(x['x'] + x['w'], y['x'] + y['w']) - max(x['x'], y['x']))
            iy = max(0.0, min(x['y'] + x['h'], y['y'] + y['h']) - max(x['y'], y['y']))
            inter = ix * iy if ix > 0 and iy > 0 else 0.0
            ax, ay = x['w'] * x['h'], y['w'] * y['h']
            uni = ax + ay - inter
            if (uni > 0 and inter / uni > 0.45) or (inter > 0 and inter / min(ax, ay) > 0.8):
                dup = True
                break
        if not dup:
            kept.append(x)
        if len(kept) >= MAX_KEEP:
            break
    return kept


class Det:
    def __init__(self, model, imgsz=DET_SIZE, threads=0):
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if threads:
            so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.imgsz = imgsz

    def raw(self, img):
        blob, ox, oy, r, w, h = letterbox(img, self.imgsz)
        t0 = time.perf_counter()
        out = self.sess.run(None, {self.inp: blob})[0]
        ms = (time.perf_counter() - t0) * 1000.0
        return out, ox, oy, r, w, h, ms

    def decode(self, out, ox, oy, r, w, h, thr):
        o = out[0]
        if o.shape[0] == 56:
            get = lambda c, i: o[c, i]
            num = o.shape[1]
        else:
            get = lambda c, i: o[i, c]
            num = o.shape[0]
        cand = []
        for i in range(num):
            if get(4, i) < thr:
                continue
            cx, cy, bw, bh = get(0, i), get(1, i), get(2, i), get(3, i)
            cand.append([float(cx - bw / 2), float(cy - bh / 2), float(cx + bw / 2), float(cy + bh / 2),
                         float(get(4, i))])
        kept = nms(cand)
        min_area = MIN_AREA_RATIO * w * h
        boxes = []
        for b in kept:
            x1, y1 = (b[0] - ox) / r, (b[1] - oy) / r
            x2, y2 = (b[2] - ox) / r, (b[3] - oy) / r
            bw, bh = x2 - x1, y2 - y1
            if not (bw > 6) or not (bh > 6) or bw * bh < min_area:
                continue
            boxes.append({'x': float(x1), 'y': float(y1), 'w': float(bw), 'h': float(bh), 'score': float(b[4])})
        boxes.sort(key=lambda z: -z['w'] * z['h'])
        return boxes


def detect_frame(det, img):
    """复现 app.js 级联：0.35 → 兜底 0.22 → 旋转 90° 复核。"""
    w, h = img.shape[1], img.shape[0]
    n, ms_total = 0, 0.0
    out, ox, oy, r, W, H, ms = det.raw(img)
    n += 1
    ms_total += ms
    boxes = det.decode(out, ox, oy, r, W, H, DET_SCORE_MIN)
    stage = 'normal'
    if not boxes:
        out, ox, oy, r, W, H, ms = det.raw(img)
        n += 1
        ms_total += ms
        boxes = det.decode(out, ox, oy, r, W, H, DET_SCORE_FALLBACK)
        stage = 'fallback'
    best = max([b['score'] for b in boxes], default=0.0)
    if (not boxes) or best < DET_RECHECK_SCORE:
        rot = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
        out_r, ox, oy, r, W, H, ms = det.raw(rot)
        n += 1
        ms_total += ms
        rb = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_MIN)
        if not rb:
            out_r, ox, oy, r, W, H, ms = det.raw(rot)
            n += 1
            ms_total += ms
            rb = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_FALLBACK)
        mapped = [{'x': w - (b['y'] + b['h']), 'y': b['x'], 'w': b['h'], 'h': b['w'],
                   'score': b['score']} for b in rb]
        if mapped:
            boxes = merge_boxes(boxes, mapped)
            stage = 'rotated' if stage == 'normal' else 'fallback+rotated'
    return boxes, stage, n, ms_total


def detect_tiled(det, img, nx, ny):
    h, w = img.shape[:2]
    tw, th = w // nx, h // ny
    allb, passes, ms = [], 0, 0.0
    for j in range(ny):
        for i in range(nx):
            tile = img[j * th:(j + 1) * th, i * tw:(i + 1) * tw]
            bs, _stage, n, m = detect_frame(det, tile)
            passes += n
            ms += m
            for z in bs:
                allb.append({'x': float(z['x']) + i * tw, 'y': float(z['y']) + j * th,
                             'w': float(z['w']), 'h': float(z['h']), 'score': float(z['score'])})
    return merge_boxes(allb, []), passes, ms


# ---------------------------------------------------------------- 姿态（纯 ONNX + NumPy）
class PoseONNX:
    """RTMPose wholebody 133 点；预处理/仿射/SimCC 解码/flip TTA 与 mmpose 1.3.2 逐位对齐。"""

    def __init__(self, model, meta_path=None, threads=0):
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if threads:
            so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        meta = json.load(open(meta_path or model.replace('.onnx', '_meta.json'), encoding='utf-8'))
        self.W = int(meta['input_w'])
        self.H = int(meta['input_h'])
        self.split = float(meta.get('simcc_split_ratio', 2.0))
        self.flip_idx = np.asarray(meta['flip_indices'], dtype=np.int64)
        self.mean = np.asarray(meta['mean'], dtype=np.float32).reshape(3, 1, 1)
        self.std = np.asarray(meta['std'], dtype=np.float32).reshape(3, 1, 1)
        self.bgr2rgb = bool(meta.get('bgr_to_rgb', True))

    def _warp(self, img, box):
        x1, y1, x2, y2 = box
        cx, cy = (x1 + x2) * 0.5, (y1 + y2) * 0.5
        bw, bh = (x2 - x1) * 1.25, (y2 - y1) * 1.25
        ar = self.W / self.H
        if bw > bh * ar:
            bh = bw / ar
        else:
            bw = bh * ar
        sx, sy = self.W / bw, self.H / bh
        M = np.array([[sx, 0, self.W / 2 - sx * cx], [0, sy, self.H / 2 - sy * cy]], dtype=np.float32)
        warp = cv2.warpAffine(img, M, (self.W, self.H), flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0))
        return warp, M

    def _simcc(self, warp):
        x = warp[:, :, ::-1] if self.bgr2rgb else warp
        x = x.astype(np.float32)              # mean/std 是 0–255 量纲，不要先除 255
        x = np.transpose(x, (2, 0, 1))[None]
        x = np.ascontiguousarray((x - self.mean) / self.std)
        return self.sess.run(None, {self.inp: x})

    @staticmethod
    def _decode(sx, sy, split):
        ax = sx[0].argmax(-1).astype(np.float32)
        ay = sy[0].argmax(-1).astype(np.float32)
        vals = np.minimum(sx[0].max(-1), sy[0].max(-1)).astype(np.float32)
        locs = np.stack([ax, ay], -1) / split
        locs[vals <= 0] = -1.0
        return locs, vals

    def _once(self, img, fimg, xyxy, w):
        warp, M = self._warp(img, xyxy)
        sx, sy = self._simcc(warp)
        bx = (w - xyxy[2], xyxy[1], w - xyxy[0], xyxy[3])
        warp2, _ = self._warp(fimg, bx)
        sx2, sy2 = self._simcc(warp2)
        sx2 = sx2[:, self.flip_idx][:, :, ::-1]       # flip_vectors：换行 + 最后一个轴反转
        sy2 = sy2[:, self.flip_idx]
        sx = (sx + sx2) * 0.5
        sy = (sy + sy2) * 0.5
        locs, vals = self._decode(sx, sy, self.split)
        inv = np.linalg.inv(np.vstack([M, [0, 0, 1]]))[:2]
        kp = locs @ inv[:, :2].T + inv[:, 2]
        return kp.astype(np.float32), vals

    def infer(self, img, box, fimg=None):
        h, w = img.shape[:2]
        x1, y1 = max(0.0, box['x']), max(0.0, box['y'])
        x2, y2 = min(float(w), box['x'] + box['w']), min(float(h), box['y'] + box['h'])
        t0 = time.perf_counter()
        if fimg is None:
            fimg = img[:, ::-1].copy()
        kp, sc = self._once(img, fimg, (x1, y1, x2, y2), w)
        kp2, sc2 = self._once(fimg, img, (w - x2, y1, w - x1, y2), w)
        kp2 = kp2.copy()
        kp2[:, 0] = w - kp2[:, 0]
        kp2s = np.zeros_like(kp2)
        sc2s = np.zeros_like(sc2)
        kp2s[self.flip_idx] = kp2
        sc2s[self.flip_idx] = sc2
        tot = sc + sc2s
        tot[tot <= 0] = 1.0
        kp = (kp * sc[:, None] + kp2s * sc2s[:, None]) / tot[:, None]
        sc = np.maximum(sc, sc2s)
        ms = (time.perf_counter() - t0) * 1000.0
        pts = np.concatenate([kp / np.array([w, h], dtype=np.float32), sc[:, None]], axis=1)
        return pts.astype(np.float32), ms, 4


# ---------------------------------------------------------------- 判定
def in_box(px, py, box, pad=DRAW_BOX_PAD):
    dx, dy = box['w'] * pad, box['h'] * pad
    return (box['x'] - dx <= px <= box['x'] + box['w'] + dx and
            box['y'] - dy <= py <= box['y'] + box['h'] + dy)


def valid_mask(pts, box, thr, w, h):
    return [bool((pts[k, 2] >= thr) and 0 <= pts[k, 0] <= 1 and 0 <= pts[k, 1] <= 1
                 and in_box(pts[k, 0] * w, pts[k, 1] * h, box)) for k in range(pts.shape[0])]


def frame_bad(box, pts, ok, w, h):
    if box is None:
        return True, 'no_box'
    asp = box['w'] / max(1e-6, box['h'])
    if asp < 0.7 or asp > 4:
        return True, 'aspect'
    if box['w'] / w < 0.12:
        return True, 'too_small'
    if box['score'] < DET_SCORE_MIN:
        return True, 'low_score'
    if pts is not None:
        outside = sum(1 for k in range(17) if pts[k, 2] >= 0.3 and not in_box(pts[k, 0] * w, pts[k, 1] * h, box))
        if outside >= 4:
            return True, 'body_out'
        good = [k for k in range(17) if ok[k]]
        if len(good) >= 4:
            xs = [pts[k, 0] * w for k in good]
            if (max(xs) - min(xs)) / max(1e-6, box['w']) < 0.35:
                return True, 'skel_tiny'
    return False, ''


def limb_flags(pts, ok):
    def hand(base):
        if not ok[base]:
            return False
        return sum(1 for t in HAND_TIPS if ok[base + t]) >= 2
    lf = ok[L_ANKLE] and ok[L_HEEL] and (ok[17] or ok[18])
    rf = ok[R_ANKLE] and ok[R_HEEL] and (ok[20] or ok[21])
    return {'hands_full': hand(LHAND_BASE) and hand(RHAND_BASE), 'feet_full': lf and rf}


def track_outliers(recs, tol=0.20):
    anchors = [(i, float(r['cx']), float(r['cy'])) for i, r in enumerate(recs)
               if r['cx'] != '' and float(r['score']) >= 0.60]
    if len(anchors) < 8:
        return set()
    ai = [a[0] for a in anchors]
    ax = [a[1] for a in anchors]
    ay = [a[2] for a in anchors]
    out = set()
    for i, r in enumerate(recs):
        if r['cx'] == '':
            continue
        j = int(np.searchsorted(ai, i))
        if j == 0:
            ex, ey = ax[0], ay[0]
        elif j >= len(ai):
            ex, ey = ax[-1], ay[-1]
        else:
            i0, i1 = ai[j - 1], ai[j]
            wgt = (i - i0) / max(1, (i1 - i0))
            ex = ax[j - 1] * (1 - wgt) + ax[j] * wgt
            ey = ay[j - 1] * (1 - wgt) + ay[j] * wgt
        if abs(float(r['cx']) - ex) > tol or abs(float(r['cy']) - ey) > tol:
            out.add(i)
    return out


# ---------------------------------------------------------------- 抽帧
def probe(path):
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise SystemExit(f'打不开视频：{path}（缺 HEVC 解码器？）')
    info = {
        'video': os.path.abspath(path),
        'width': int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
        'height': int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
        'src_fps': round(float(cap.get(cv2.CAP_PROP_FPS)), 3),
        'src_frames': int(cap.get(cv2.CAP_PROP_FRAME_COUNT)),
    }
    cap.release()
    info['duration_s'] = round(info['src_frames'] / info['src_fps'], 3) if info['src_fps'] else None
    return info


def iter_frames(path, fps_out, start, end, limit=0):
    cap = cv2.VideoCapture(path)
    src_fps = float(cap.get(cv2.CAP_PROP_FPS))
    src_n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    dur = src_n / src_fps if src_fps else 0.0
    t0 = max(0.0, start or 0.0)
    t1 = min(dur, end) if end else dur
    n_out = int(math.floor((t1 - t0) * fps_out + 1e-6))
    if limit:
        n_out = min(n_out, limit)
    j0 = int(round(t0 * src_fps))
    cap.set(cv2.CAP_PROP_POS_FRAMES, j0)
    idx, k = j0, 0
    while k < n_out:
        ok, frame = cap.read()
        if not ok:
            break
        target = int(round((t0 + k / fps_out) * src_fps))
        if idx >= target:
            yield k, idx, frame
            k += 1
        idx += 1
    cap.release()


def iter_folder(folder, limit=0):
    files = sorted(f for f in os.listdir(folder) if f.lower().endswith(('.jpg', '.png')))
    if limit:
        files = files[:limit]
    for k, fn in enumerate(files):
        img = cv2.imread(os.path.join(folder, fn))
        if img is None:
            raise SystemExit(f'读不出图片：{fn}')
        yield k, k, img


# ---------------------------------------------------------------- 汇总
def summarize(recs, outliers, tag, mode, pose_name, w_img, h_img):
    n = len(recs)
    shown = [r for r in recs if r['show']]
    wl = [r['w_norm'] for r in shown if r['w_norm'] != '']
    asp = [r['aspect'] for r in shown if r['aspect'] != '']
    tw, th = (w_img, h_img) if mode == 'base' else (
        (w_img // 2, h_img // 2) if mode == 'tile2x2' else (w_img // 2, h_img))
    scale = min(DET_SIZE / tw, DET_SIZE / th)
    body_px = BODY_W_RATIO * w_img * scale
    capped = min(body_px, tw * scale)
    res = {
        'tag': tag, 'mode': mode, 'pose': pose_name, 'frames': n,
        'img_w': w_img, 'img_h': h_img, 'tile_w': tw, 'det_scale': round(scale, 4),
        'body_px_in_net_theory': round(body_px, 1), 'body_px_in_net_capped': round(capped, 1),
        'px_per_m_theory': round(body_px / BODY_M, 1), 'px_per_m_capped': round(capped / BODY_M, 1),
        'box_rate': round(len(shown) / n, 4),
        'w_median': round(float(statistics.median(wl)), 4) if wl else None,
        'w_coverage': round(float(statistics.median(wl)) / BODY_W_RATIO, 4) if wl else None,
        'abnormal_rate': round(sum(1 for a in asp if a < 0.7 or a > 4) / len(asp), 4) if asp else None,
        'pts_mean': round(float(statistics.fmean([r['n_valid'] for r in shown])), 2) if shown else 0,
        'skel_rate': round(sum(r['skel'] for r in recs) / n, 4),
        'draw_right': round(sum(1 for r in recs if r['show'] and r['skel'] and not r['bad']) / n, 4),
        'draw_wrong': sum(1 for r in recs if r['show'] and r['skel'] and r['bad']),
        'fp_frames': sum(1 for i, r in enumerate(recs) if i in outliers and r['show']),
        'det_ms': round(statistics.fmean([r['det_ms'] for r in recs]), 1),
        'pose_ms': round(statistics.fmean([r['pose_ms'] for r in recs]), 1),
        'det_passes': round(statistics.fmean([r['det_passes'] for r in recs]), 2),
        'hands_full': round(sum(1 for r in shown if r['hands_full'] == 1) / n, 4),
        'feet_full': round(sum(1 for r in shown if r['feet_full'] == 1) / n, 4),
    }
    res['total_ms'] = round(res['det_ms'] + res['pose_ms'], 1)
    return res


def partial_md5(path, cap=8 << 20):
    h = hashlib.md5()
    read = 0
    with open(path, 'rb') as f:
        while read < cap:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
            read += len(b)
    tag = '' if read >= os.path.getsize(path) else f'(前{read // (1 << 20)}MB)'
    return h.hexdigest() + tag


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--video', default=None)
    ap.add_argument('--frames-dir', default=None)
    ap.add_argument('--out', default='out')
    ap.add_argument('--models', default='/home/trae/uw_ablation/models')
    ap.add_argument('--fps', type=float, default=33.0)
    ap.add_argument('--start', type=float, default=0.0)
    ap.add_argument('--end', type=float, default=0.0)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--modes', default='base,tile2x2,tile1x2')
    ap.add_argument('--poses', default='p192,p384')
    ap.add_argument('--threads', type=int, default=0)
    ap.add_argument('--probe', action='store_true')
    ap.add_argument('--dump-first', action='store_true')
    args = ap.parse_args()
    if not args.video and not args.frames_dir:
        ap.error('--video 与 --frames-dir 至少给一个')

    modes = [m for m in args.modes.split(',') if m]
    poses = [p for p in args.poses.split(',') if p]

    if args.frames_dir:
        first = sorted(f for f in os.listdir(args.frames_dir) if f.lower().endswith(('.jpg', '.png')))[0]
        p0 = cv2.imread(os.path.join(args.frames_dir, first))
        info = {'video': os.path.abspath(args.frames_dir), 'width': p0.shape[1], 'height': p0.shape[0],
                'src_fps': None, 'src_frames': None, 'duration_s': None}
    else:
        info = probe(args.video)
    print('=' * 64)
    print(f'素材   : {info["video"]}')
    print(f'分辨率 : {info["width"]}×{info["height"]}')
    if args.frames_dir:
        print(f'抽帧   : 读目录，共 {len(os.listdir(args.frames_dir))} 个文件')
    else:
        print(f'源帧率 : {info["src_fps"]} fps，总帧 {info["src_frames"]}，时长 {info["duration_s"]} s')
        print(f'抽帧   : {args.fps} fps，区间 {args.start}–{args.end or info["duration_s"]} s')
    print('=' * 64)
    if args.probe:
        return

    os.makedirs(args.out, exist_ok=True)
    det = Det(os.path.join(args.models, 'yolov8n-pose-640.onnx'), DET_SIZE, args.threads)
    pose_models = {p: PoseONNX(os.path.join(args.models, dict(POSES)[p] + '.onnx'),
                               os.path.join(args.models, dict(POSES)[p] + '_meta.json'), args.threads)
                   for p in poses}

    tags = [f'{m}_{p}' for m in modes for p in poses]
    recs = {t: [] for t in tags}
    t_start = time.perf_counter()
    n_done = 0
    for k, idx_src, frame in (iter_folder(args.frames_dir, args.limit) if args.frames_dir
                              else iter_frames(args.video, args.fps, args.start, args.end, args.limit)):
        h_img, w_img = frame.shape[:2]
        if k == 0 and args.dump_first:
            cv2.imwrite(os.path.join(args.out, 'frame0000.png'), frame)
        boxes_by_mode = {}
        for m in modes:
            if m == 'base':
                bs, _st, np_, ms_ = detect_frame(det, frame)
                boxes_by_mode[m] = (bs, np_, ms_)
            elif m == 'tile2x2':
                boxes_by_mode[m] = detect_tiled(det, frame, 2, 2)
            else:
                boxes_by_mode[m] = detect_tiled(det, frame, 2, 1)
        for m in modes:
            boxes, passes, det_ms = boxes_by_mode[m]
            prim = max(boxes, key=lambda b: (b['score'], b['w'] * b['h'])) if boxes else None
            fimg = frame[:, ::-1].copy() if prim is not None else None
            for p in poses:
                pose_passes, pose_ms, used, pts, ok = 0, 0.0, None, None, []
                bad, why = False, ''
                if prim is not None:
                    pts, pose_ms, pose_passes = pose_models[p].infer(frame, prim, fimg)
                    ok = valid_mask(pts, prim, KPT_THR, w_img, h_img)
                    bad, why = frame_bad(prim, pts, ok, w_img, h_img)
                    used = prim
                if pts is not None:
                    n_valid = int(sum(ok[:23]))
                    mean17 = float(np.mean([max(0.0, float(pts[i, 2])) for i in range(17)]))
                    skel = (n_valid >= 6) and (mean17 >= POSE_MIN_MEAN)
                    limbs = limb_flags(pts, ok)
                else:
                    n_valid, skel, limbs = 0, False, None
                recs[f'{m}_{p}'].append({
                    'frame': k + 1, 'src_index': idx_src, 't': round(k / args.fps, 3),
                    'show': int(used is not None), 'skel': int(skel), 'bad': int(bad), 'bad_reason': why,
                    'w_norm': round(used['w'] / w_img, 5) if used else '',
                    'aspect': round(used['w'] / used['h'], 4) if used else '',
                    'n_valid': n_valid,
                    'score': round(prim['score'], 4) if prim else 0.0,
                    'cx': round((used['x'] + used['w'] / 2) / w_img, 5) if used else '',
                    'cy': round((used['y'] + used['h'] / 2) / h_img, 5) if used else '',
                    'hands_full': (1 if limbs['hands_full'] else 0) if limbs else '',
                    'feet_full': (1 if limbs['feet_full'] else 0) if limbs else '',
                    'det_passes': passes, 'det_ms': round(det_ms, 2),
                    'pose_passes': pose_passes, 'pose_ms': round(pose_ms, 2),
                })
        n_done += 1
        if n_done % 25 == 0:
            print(f'  {n_done} 帧 / 已用 {time.perf_counter() - t_start:.0f}s', flush=True)

    ref_tag = f'base_{poses[0]}'
    outliers = track_outliers(recs[ref_tag]) if ref_tag in recs else set()

    summaries = {}
    for t in tags:
        m, p = t.rsplit('_', 1)
        s = summarize(recs[t], outliers, t, m, dict(POSES)[p], w_img, h_img)
        summaries[t] = s
        with open(os.path.join(args.out, f'per_frame_{t}.csv'), 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.DictWriter(f, fieldnames=list(recs[t][0].keys()))
            wr.writeheader()
            wr.writerows(recs[t])
        json.dump(s, open(os.path.join(args.out, f'summary_{t}.json'), 'w'),
                  ensure_ascii=False, indent=2, default=float)
        print(f'{t:16s} 出框 {s["box_rate"]:.1%} 框宽 {s["w_median"]} 画对 {s["draw_right"]:.1%} '
              f'画错 {s["draw_wrong"]} 误检 {s["fp_frames"]} 耗时 {s["total_ms"]} ms')

    meta = {
        'video': info, 'eval_fps': args.fps, 'frames_evaluated': len(recs[tags[0]]),
        'start_s': args.start, 'end_s': args.end or info['duration_s'],
        'modes': modes, 'poses': poses,
        'models': {f: partial_md5(os.path.join(args.models, f))
                   for f in sorted(os.listdir(args.models)) if f.endswith(('.onnx', '.json'))},
        'env': {'python': sys.version.split()[0], 'numpy': np.__version__, 'cv2': cv2.__version__,
                'onnxruntime': ort.__version__, 'machine': platform.platform(), 'cpu_count': os.cpu_count()},
        'params': {'det_score_min': DET_SCORE_MIN, 'det_score_fallback': DET_SCORE_FALLBACK,
                   'det_recheck_score': DET_RECHECK_SCORE, 'nms_iou': NMS_IOU, 'kpt_thr': KPT_THR,
                   'pose_min_mean': POSE_MIN_MEAN, 'body_w_ratio': BODY_W_RATIO, 'body_m': BODY_M},
        'outliers': sorted(int(i) for i in outliers),
        'wall_s': round(time.perf_counter() - t_start, 1),
        'frames_per_s': round(len(recs[tags[0]]) / max(1e-6, time.perf_counter() - t_start), 3),
        'mem_peak_mb': round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1024.0 * 1024.0 if sys.platform == 'darwin' else 1024.0), 1),
    }
    json.dump(meta, open(os.path.join(args.out, 'run_meta.json'), 'w'), ensure_ascii=False,
              indent=2, default=float)
    json.dump(summaries, open(os.path.join(args.out, 'summary.json'), 'w'), ensure_ascii=False,
              indent=2, default=float)
    print(f'完成：{args.out}（{len(recs[tags[0]])} 帧，{meta["wall_s"]} s）')


if __name__ == '__main__':
    main()
