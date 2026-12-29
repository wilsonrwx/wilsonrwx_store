#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""水下视角检测器基线复现（离线，CPU + ONNX Runtime）。

目的：在浏览器之外用与 DEMO 完全相同的模型与后处理口径复跑同一段素材，
判断"水下检出率低 / 框只罩住四成 / 竖条框"是浏览器端（WebGPU/WASM、canvas 缩放）
造成的现象，还是模型与数据本身的能力上限。

逐项对齐 sports_demo/app.js（V0.386 快照，线上 V0.400 同链路）：
  detectInput()        : letterbox 到 640×640，灰底 rgb(114,114,114)，RGB/255，NCHW
  detectPersons()      : score=DET_SCORE_MIN(0.35)，NMS IoU 0.45，最多 6 框，
                         回映射 (x-ox)/scale，丢弃 w<=6 或 h<=6 或 area<0.0015*W*H
  级联                 : 空结果 → DET_SCORE_FALLBACK(0.22) 重试；
                         最高分 < DET_RECHECK_SCORE(0.45) → 旋转 90° 复核 → mergeDetBoxes
  primaryPersonIndex() : DRAW_KPT_MIN 门槛 + 点必须在框内(外扩 12%) + 有效点 >= 6
  cropRectFor()        : 3:4 裁剪 + 1.25 扩边，192×256，ImageNet 归一化（姿态二次回归用）

用法：
  python baseline_eval.py --frames <抽帧目录> --model <yolov8n-pose.onnx> \
      --out <输出目录> --tag n640 --imgsz 640
"""
import argparse
import json
import os
import statistics
import time

import cv2
import numpy as np
import onnxruntime as ort

# ---- 与 app.js 对齐的常量（改动前必须回读 app.js，勿凭记忆） ----
DET_SIZE = 640            # DET_SIZE
DET_SCORE_MIN = 0.35      # DET_SCORE_MIN
DET_SCORE_FALLBACK = 0.22  # DET_SCORE_FALLBACK
DET_RECHECK_SCORE = 0.45  # DET_RECHECK_SCORE
NMS_IOU = 0.45
MAX_KEEP = 6
MIN_AREA_RATIO = 0.0015   # minArea = 0.0015 * w * h
DRAW_BOX_PAD = 0.12       # DRAW_BOX_PAD
NUM_KPT = 17


def pct(v, q):
    return float(np.percentile(np.asarray(v, dtype=np.float64), q)) if len(v) else float('nan')


def letterbox(img, size=DET_SIZE):
    """等比缩放 + 灰边填充到 size×size，返回 NCHW float32 blob 与回映射参数。"""
    h, w = img.shape[:2]
    r = min(size / w, size / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    ox, oy = (size - nw) / 2.0, (size - nh) / 2.0
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    interp = cv2.INTER_AREA if r < 1 else cv2.INTER_LINEAR
    canvas[int(round(oy)):int(round(oy)) + nh, int(round(ox)):int(round(ox)) + nw] = cv2.resize(
        img, (nw, nh), interpolation=interp)
    blob = canvas[:, :, ::-1].astype(np.float32) / 255.0      # BGR→RGB，/255
    blob = np.transpose(blob, (2, 0, 1))[None]
    return np.ascontiguousarray(blob), ox, oy, r, w, h


def nms(cand):
    """cand: [[x1,y1,x2,y2,score]]，与 app.js 相同的简单贪心 NMS。"""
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


def merge_det_boxes(a, b):
    """app.js mergeDetBoxes：IoU>0.45 或 交并比(min面积)>0.8 视为重复。"""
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


class Detector:
    def __init__(self, model, imgsz=640, threads=0):
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if threads:
            so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.imgsz = imgsz
        self.threads = threads

    def run(self, img):
        """单次前向，返回 (boxes_frame_coords, kpts_normalized, ms, blob_meta)。"""
        blob, ox, oy, r, w, h = letterbox(img, self.imgsz)
        t0 = time.perf_counter()
        out = self.sess.run(None, {self.inp: blob})[0]
        ms = (time.perf_counter() - t0) * 1000.0
        return out, ox, oy, r, w, h, ms

    def decode(self, out, ox, oy, r, w, h, thr, split_kpt=True):
        """按 app.js 的通道布局解析：[1,56,N] 或 [1,N,56]。"""
        o = out[0] if out.ndim == 3 else out
        if o.shape[0] == 56:
            ch, num = o.shape
            get = lambda c, i: o[c, i]
        else:
            num, ch = o.shape
            get = lambda c, i: o[i, c]
        cand = []
        for i in range(num):
            if get(4, i) < thr:
                continue
            cx, cy, bw, bh = get(0, i), get(1, i), get(2, i), get(3, i)
            cand.append([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, float(get(4, i)), i])
        kept = nms(cand)
        min_area = MIN_AREA_RATIO * w * h
        boxes, kpts = [], []
        for b in kept:
            x1 = (b[0] - ox) / r
            y1 = (b[1] - oy) / r
            x2 = (b[2] - ox) / r
            y2 = (b[3] - oy) / r
            bw, bh = x2 - x1, y2 - y1
            if not (bw > 6) or not (bh > 6) or bw * bh < min_area:
                continue
            boxes.append({'x': x1, 'y': y1, 'w': bw, 'h': bh, 'score': b[4]})
            if split_kpt:
                cand_i = b[5]
                kp = []
                for j in range(NUM_KPT):
                    kx, ky = get(5 + j * 3, cand_i), get(6 + j * 3, cand_i)
                    ks = float(get(7 + j * 3, cand_i))
                    # 输出为 letterbox 输入像素坐标 → 画面归一化坐标
                    kp.append([((kx - ox) / r) / w, ((ky - oy) / r) / h, ks])
                kpts.append(kp)
        boxes.sort(key=lambda z: -z['w'] * z['h'])
        return boxes, kpts


def detect_frame(det, img, kpt_thr):
    """完整复现 app.js 逐帧级联，返回 (boxes, kpts, stage, det_ms, passes)。"""
    w, h = img.shape[1], img.shape[0]
    total_ms, passes = 0.0, 0
    out, ox, oy, r, W, H, ms = det.run(img)
    total_ms += ms
    passes += 1
    boxes, kpts = det.decode(out, ox, oy, r, W, H, DET_SCORE_MIN)
    stage = 'normal'
    if not boxes:
        out, ox, oy, r, W, H, ms = det.run(img)
        total_ms += ms
        passes += 1
        boxes, kpts = det.decode(out, ox, oy, r, W, H, DET_SCORE_FALLBACK)
        stage = 'fallback'
    best = max([b['score'] for b in boxes], default=0.0)
    if (not boxes) or best < DET_RECHECK_SCORE:
        # 逆时针以外的口径：app.js 用 translate(0,rotH)+rotate(-90°)，等价顺时针 90°
        rot = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
        out_r, ox, oy, r, W, H, ms = det.run(rot)
        total_ms += ms
        passes += 1
        rb, rk = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_MIN)
        rboxes, rkpts = rb, rk
        if not rb:
            out_r, ox, oy, r, W, H, ms = det.run(rot)
            total_ms += ms
            passes += 1
            rboxes, rkpts = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_FALLBACK)
        # 旋转画布坐标 → 原画面坐标
        mapped, mapped_k = [], []
        for b, kp in zip(rboxes, rkpts):
            mapped.append({'x': w - (b['y'] + b['h']), 'y': b['x'], 'w': b['h'], 'h': b['w'],
                           'score': b['score']})
            mk = []
            for (nx, ny, s) in kp:      # 旋转归一化坐标 → 原图归一化坐标
                xr, yr = nx * rot.shape[1], ny * rot.shape[0]   # 旋转图像素
                ox_, oy_ = w - yr, xr                            # 逆变换到原图像素
                mk.append([ox_ / w, oy_ / h, s])
            mapped_k.append(mk)
        if mapped:
            merged = merge_det_boxes(boxes, mapped)
            # 给合并后的框配关键点：按中心距离就近取原始关键点集合
            pool = [(b, kp) for b, kp in zip(boxes, kpts)] + [(b, kp) for b, kp in zip(mapped, mapped_k)]
            nk, used = [], set()
            for b in merged:
                cx, cy = b['x'] + b['w'] / 2, b['y'] + b['h'] / 2
                bi, bd = -1, 1e18
                for idx, (pb, _) in enumerate(pool):
                    if idx in used:
                        continue
                    d = (pb['x'] + pb['w'] / 2 - cx) ** 2 + (pb['y'] + pb['h'] / 2 - cy) ** 2
                    if d < bd:
                        bd, bi = d, idx
                if bi >= 0:
                    used.add(bi)
                    nk.append(pool[bi][1])
                else:
                    nk.append([])
            boxes, kpts = merged, nk
            stage = 'rotated_merge' if stage == 'normal' else 'fallback+rotated_merge'
    return boxes, kpts, stage, total_ms, passes


def valid_kpts(kp, box, w, h, kpt_thr):
    """app.js primaryPersonIndex 的有效点判定：置信度 + 画面内 + 框内(外扩 12%)。"""
    if not kp:
        return 0
    padx, pady = box['w'] * DRAW_BOX_PAD, box['h'] * DRAW_BOX_PAD
    n = 0
    for nx, ny, s in kp:
        x, y = nx * w, ny * h
        if s >= kpt_thr and 0 <= nx <= 1 and 0 <= ny <= 1 and \
                box['x'] - padx <= x <= box['x'] + box['w'] + padx and \
                box['y'] - pady <= y <= box['y'] + box['h'] + pady:
            n += 1
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--frames', required=True)
    ap.add_argument('--model', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--tag', default='run')
    ap.add_argument('--imgsz', type=int, default=640)
    ap.add_argument('--kpt-thr', type=float, default=0.5, help='DRAW_KPT_MIN')
    ap.add_argument('--threads', type=int, default=0)
    ap.add_argument('--seg-split', default='1.76,16.62', help='镜头切换时间点')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--body-w', type=float, default=0.56, help='实测人体横向宽度（画面宽归一化）')
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    files = sorted(f for f in os.listdir(args.frames) if f.lower().endswith(('.jpg', '.png')))
    if args.limit:
        files = files[:args.limit]
    fps = 33.0
    splits = [float(s) for s in args.seg_split.split(',') if s.strip()]

    def seg_of(t):
        if not splits:
            return 'all'
        if t < splits[0]:
            return 'S1_above'
        return 'S2_under' if (len(splits) < 2 or t < splits[1]) else 'S3_above'

    det = Detector(args.model, args.imgsz, args.threads)
    rows = []
    t_start = time.perf_counter()
    for idx, fn in enumerate(files):
        img = cv2.imread(os.path.join(args.frames, fn))
        if img is None:
            continue
        t = idx / fps
        w, h = img.shape[1], img.shape[0]
        boxes, kpts, stage, ms, passes = detect_frame(det, img, args.kpt_thr)

        # 主目标：检出分最高、同分取面积更大（primaryPersonIndex 的 key 规则）
        best_i, best_key = -1, -1e18
        for i, b in enumerate(boxes):
            key = b['score'] * 1000 + min(999, b['w'] * b['h'] * 1000)
            if key > best_key:
                best_key, best_i = key, i
        primary = boxes[best_i] if best_i >= 0 else None
        nvalid = valid_kpts(kpts[best_i], primary, w, h, args.kpt_thr) if primary else 0
        draw = 1 if (primary is not None and nvalid >= 6) else 0

        row = {
            'frame': idx + 1, 't': round(t, 3), 'seg': seg_of(t),
            'n_boxes': len(boxes), 'stage': stage, 'det_ms': round(ms, 2), 'passes': passes,
            'primary_score': round(primary['score'], 4) if primary else '',
            'w_norm': round(primary['w'] / w, 4) if primary else '',
            'h_norm': round(primary['h'] / h, 4) if primary else '',
            'aspect_wh': round(primary['w'] / primary['h'], 3) if primary else '',
            'abnormal': ('' if not primary else int(not (0.7 <= primary['w'] / primary['h'] <= 4))),
            'valid_kpt': nvalid if primary else '',
            'draw_proxy': draw,
        }
        rows.append(row)

    elapsed = time.perf_counter() - t_start
    summarize(rows, args, elapsed, fps, len(files))


def summarize(rows, args, elapsed, fps, n_files):
    def block(rs):
        n = len(rs)
        det = [r for r in rs if r['n_boxes'] >= 1]
        wl = [r['w_norm'] for r in det]
        asp = [r['aspect_wh'] for r in det]
        ab = [r['abnormal'] for r in det if r['abnormal'] != '']
        stages = {}
        for r in rs:
            stages[r['stage']] = stages.get(r['stage'], 0) + 1
        return {
            'frames': n,
            'det_rate': round(len(det) / n, 4) if n else None,
            'draw_rate_proxy': round(sum(r['draw_proxy'] for r in rs) / n, 4) if n else None,
            'multi_box_rate': round(sum(1 for r in rs if r['n_boxes'] >= 2) / n, 4) if n else None,
            'w_norm_median': round(statistics.median(wl), 4) if wl else None,
            'w_norm_mean': round(statistics.fmean(wl), 4) if wl else None,
            'w_norm_p10': round(pct(wl, 10), 4) if wl else None,
            'w_norm_p90': round(pct(wl, 90), 4) if wl else None,
            'coverage_vs_body': round(statistics.median(wl) / args.body_w, 4) if wl else None,
            'aspect_median': round(statistics.median(asp), 3) if asp else None,
            'abnormal_aspect_rate': round(sum(ab) / len(ab), 4) if ab else None,
            'stage_counts': stages,
            'det_ms_mean': round(statistics.fmean([r['det_ms'] for r in rs]), 2) if rs else None,
            'passes_mean': round(statistics.fmean([r['passes'] for r in rs]), 2) if rs else None,
        }

    segs = sorted({r['seg'] for r in rows})
    summary = {
        'tag': args.tag, 'model': os.path.basename(args.model), 'imgsz': args.imgsz,
        'draw_kpt_thr': args.kpt_thr, 'threads': args.threads or 'auto',
        'frames_evaluated': len(rows), 'frames_in_dir': n_files, 'fps_sampled': fps,
        'wall_seconds': round(elapsed, 1),
        'overall': block(rows),
        'by_segment': {s: block([r for r in rows if r['seg'] == s]) for s in segs},
        'note': 'draw_rate_proxy 用检测模型自带 17 点代替 RTMPose-133，为代理口径，不等同线上骨骼绘制率',
    }
    with open(os.path.join(args.out, f'summary_{args.tag}.json'), 'w', encoding='utf-8') as f:
        json.dump(summary, f, ensure_ascii=False, indent=2, default=lambda o: float(o))
    import csv
    with open(os.path.join(args.out, f'per_frame_{args.tag}.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        wr.writeheader()
        wr.writerows(rows)
    print(json.dumps(summary, ensure_ascii=False, indent=2, default=lambda o: float(o)))


if __name__ == '__main__':
    main()
