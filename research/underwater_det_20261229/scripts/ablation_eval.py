#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""水下片工程层消融：不训练，只改后处理与姿态重跑策略。

四组消融：
  A 框外扩后重跑姿态（1.2 / 1.5 / 2.0，只对不合格帧触发）
  B 输入短边 960 对照（换 960 导出的 onnx，其余不变）
  C 主目标时间连续性（上一帧框 IoU 优先）
  D 框合理性闸门（不合格帧不画骨骼，显示未检出）

口径与 app.js（V0.386 快照）对齐处：letterbox 640 + 灰底 114、DET_SCORE_MIN 0.35 /
DET_SCORE_FALLBACK 0.22 / DET_RECHECK_SCORE 0.45、NMS 0.45、最小面积 0.0015·W·H、
cropRectFor(3:4, pad 1.25)、DRAW_KPT_MIN、POSE_MIN_MEAN=0.22、primaryPersonIndex。
姿态后端两种：
  --pose rtmpose : mmpose RTMPose-m coco-wholebody 133 点（与线上同族，flip TTA 两份加权）
  --pose yolo    : 退化为 yolov8n-pose 在裁剪图上重跑（代理，只有 17 点，手/脚口径不可用）

阶段化执行：
  python ablation_eval.py --phase det  ...   # 只跑检测并缓存，不同变体共用
  python ablation_eval.py --phase eval ...   # 读缓存跑各变体
"""
import argparse
import json
import os
import statistics
import time

import cv2
import numpy as np
import onnxruntime as ort

DET_SIZE = 640
DET_SCORE_MIN = 0.35
DET_SCORE_FALLBACK = 0.22
DET_RECHECK_SCORE = 0.45
NMS_IOU = 0.45
MAX_KEEP = 6
MIN_AREA_RATIO = 0.0015
DRAW_BOX_PAD = 0.12
POSE_MIN_MEAN = 0.22

# COCO-wholebody 133 索引
BODY = list(range(17))
L_TOE, L_HEEL = 17, 19
R_TOE, R_HEEL = 20, 22
LHAND_BASE, RHAND_BASE = 91, 112
HAND_TIPS = [4, 12, 20]          # 拇指尖 / 中指尖 / 小指尖（app.js HAND_TIPS）
KPT23 = BODY + list(range(17, 23))
L_SHOULDER, R_SHOULDER, L_ELBOW, R_ELBOW, L_WRIST, R_WRIST = 5, 6, 7, 8, 9, 10
L_HIP, R_HIP, L_KNEE, R_KNEE, L_ANKLE, R_ANKLE = 11, 12, 13, 14, 15, 16


# ------------------------------------------------------------------ 检测
def letterbox(img, size):
    h, w = img.shape[:2]
    r = min(size / w, size / h)
    nw, nh = int(round(w * r)), int(round(h * r))
    ox, oy = (size - nw) / 2.0, (size - nh) / 2.0
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    interp = cv2.INTER_AREA if r < 1 else cv2.INTER_LINEAR
    canvas[int(round(oy)):int(round(oy)) + nh, int(round(ox)):int(round(ox)) + nw] = cv2.resize(
        img, (nw, nh), interpolation=interp)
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
    def __init__(self, model, imgsz=640, threads=0, spin=True):
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if threads:
            so.intra_op_num_threads = threads
        # 自旋等待会与同进程的 torch 抢核（实测可把随后的姿态推理拖慢约 10 倍），
        # 需要同进程交替跑姿态时传 spin=False。默认保持原行为，以免改变已交付的消融口径。
        so.add_session_config_entry('session.intra_op.allow_spinning',
                                    '1' if spin else '0')
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.imgsz = imgsz

    def raw(self, img):
        blob, ox, oy, r, w, h = letterbox(img, self.imgsz)
        t0 = time.perf_counter()
        out = self.sess.run(None, {self.inp: blob})[0]
        ms = (time.perf_counter() - t0) * 1000.0
        return out, ox, oy, r, w, h, ms

    def decode(self, out, ox, oy, r, w, h, thr, keep_kpt=True):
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
            cand.append([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, float(get(4, i)), i])
        kept = nms(cand)
        min_area = MIN_AREA_RATIO * w * h
        boxes, kpts = [], []
        for b in kept:
            x1, y1 = (b[0] - ox) / r, (b[1] - oy) / r
            x2, y2 = (b[2] - ox) / r, (b[3] - oy) / r
            bw, bh = x2 - x1, y2 - y1
            if not (bw > 6) or not (bh > 6) or bw * bh < min_area:
                continue
            boxes.append({'x': x1, 'y': y1, 'w': bw, 'h': bh, 'score': b[4]})
            if keep_kpt:
                ci = b[5]
                kp = []
                for j in range(17):
                    kx, ky = get(5 + j * 3, ci), get(6 + j * 3, ci)
                    ks = float(get(7 + j * 3, ci))
                    kp.append([((kx - ox) / r), ((ky - oy) / r), ks])
                kpts.append(kp)
        boxes.sort(key=lambda z: -z['w'] * z['h'])
        return boxes, kpts


def detect_frame(det, img):
    """复现 app.js 级联，返回 boxes / stage / 推理次数 / 毫秒。"""
    w, h = img.shape[1], img.shape[0]
    n, ms_total = 0, 0.0
    out, ox, oy, r, W, H, ms = det.raw(img)
    n += 1
    ms_total += ms
    boxes, _ = det.decode(out, ox, oy, r, W, H, DET_SCORE_MIN, keep_kpt=False)
    stage = 'normal'
    if not boxes:
        out, ox, oy, r, W, H, ms = det.raw(img)
        n += 1
        ms_total += ms
        boxes, _ = det.decode(out, ox, oy, r, W, H, DET_SCORE_FALLBACK, keep_kpt=False)
        stage = 'fallback'
    best = max([b['score'] for b in boxes], default=0.0)
    if (not boxes) or best < DET_RECHECK_SCORE:
        rot = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
        out_r, ox, oy, r, W, H, ms = det.raw(rot)
        n += 1
        ms_total += ms
        rb, _ = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_MIN, keep_kpt=False)
        if not rb:
            out_r, ox, oy, r, W, H, ms = det.raw(rot)
            n += 1
            ms_total += ms
            rb, _ = det.decode(out_r, ox, oy, r, W, H, DET_SCORE_FALLBACK, keep_kpt=False)
        mapped = [{'x': w - (b['y'] + b['h']), 'y': b['x'], 'w': b['h'], 'h': b['w'],
                   'score': b['score']} for b in rb]
        if mapped:
            boxes = merge_boxes(boxes, mapped)
            stage = 'rotated' if stage == 'normal' else 'fallback+rotated'
    return boxes, stage, n, ms_total


# ------------------------------------------------------------------ 姿态
class PoseRTMPose:
    """mmpose RTMPose-m coco-wholebody 133 点，flip TTA 与 app.js 一致。"""
    kind = 'rtmpose'
    NUM = 133

    def __init__(self, cfg, ckpt, device='cpu', flip=True):
        from mmpose.apis import init_model, inference_topdown
        self._inf = inference_topdown
        self.model = init_model(cfg, ckpt, device=device)
        self.flip = flip
        fi = self.model.dataset_meta.get('flip_indices')
        self.flip_idx = np.asarray(fi if fi is not None else list(range(133)), dtype=np.int64)

    @staticmethod
    def _np(x):
        return x.detach().cpu().numpy() if hasattr(x, 'detach') else np.asarray(x)

    def _once(self, img, xyxy):
        res = self._inf(self.model, img, xyxy, bbox_format='xyxy')
        pred = res[0].pred_instances
        return self._np(pred.keypoints[0]), self._np(pred.keypoint_scores[0])

    def infer(self, img, box):
        h, w = img.shape[:2]
        x1, y1 = max(0.0, box['x']), max(0.0, box['y'])
        x2, y2 = min(float(w), box['x'] + box['w']), min(float(h), box['y'] + box['h'])
        t0 = time.perf_counter()
        kp, sc = self._once(img, np.array([[x1, y1, x2, y2]], dtype=np.float32))
        npass = 1
        if self.flip:
            # 与 app.js FLIP_TTA 一致：镜像再跑一次，按 flip_indices 换回索引后按置信度加权平均
            fimg = img[:, ::-1].copy()
            kp2, sc2 = self._once(fimg, np.array([[w - x2, y1, w - x1, y2]], dtype=np.float32))
            kp2 = kp2.copy()
            kp2[:, 0] = w - kp2[:, 0]
            kp2s = np.zeros_like(kp2)
            sc2s = np.zeros_like(sc2)
            kp2s[self.flip_idx] = kp2
            sc2s[self.flip_idx] = sc2
            wa, wb = sc, sc2s
            tot = wa + wb
            tot[tot <= 0] = 1.0
            kp = (kp * wa[:, None] + kp2s * wb[:, None]) / tot[:, None]
            sc = np.maximum(sc, sc2s)
            npass = 2
        ms = (time.perf_counter() - t0) * 1000.0
        pts = np.concatenate([kp / np.array([w, h]), sc[:, None]], axis=1).astype(np.float32)
        return pts, ms, npass


class PoseYolo:
    """代理后端：yolov8n-pose 在 3:4 裁剪图上重跑，只有 17 点。"""
    kind = 'yolo'
    NUM = 17

    def __init__(self, model):
        so = ort.SessionOptions()
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name

    @staticmethod
    def crop_rect(box, w, h, pad=1.25, ar=192 / 256.0):
        cx, cy = box['x'] + box['w'] / 2, box['y'] + box['h'] / 2
        bw, bh = box['w'] * pad, box['h'] * pad
        if bw / bh > ar:
            bh = bw / ar
        else:
            bw = bh * ar
        return cx - bw / 2, cy - bh / 2, bw, bh

    def infer(self, img, box):
        h, w = img.shape[:2]
        rx, ry, rw, rh = self.crop_rect(box, w, h)
        M = np.array([[640.0 / rw, 0, -rx * 640.0 / rw], [0, 640.0 / rh, -ry * 640.0 / rh]], dtype=np.float32)
        crop = cv2.warpAffine(img, M, (640, 640), flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0))
        blob = crop[:, :, ::-1].astype(np.float32) / 255.0
        blob = np.ascontiguousarray(np.transpose(blob, (2, 0, 1))[None])
        t0 = time.perf_counter()
        out = self.sess.run(None, {self.inp: blob})[0][0]
        ms = (time.perf_counter() - t0) * 1000.0
        if out.shape[0] == 56:
            get = lambda c, i: out[c, i]
            num = out.shape[1]
        else:
            get = lambda c, i: out[i, c]
            num = out.shape[0]
        best, bs = -1, -1
        for i in range(num):
            if get(4, i) > bs:
                bs, best = get(4, i), i
        pts = np.zeros((17, 3), dtype=np.float32)
        if best >= 0:
            for j in range(17):
                cx_, cy_ = get(5 + j * 3, best), get(6 + j * 3, best)
                pts[j, 0] = (rx + cx_ / 640.0 * rw) / w
                pts[j, 1] = (ry + cy_ / 640.0 * rh) / h
                pts[j, 2] = get(7 + j * 3, best)
        return pts, ms, 1


# ------------------------------------------------------------------ 工具
def expand_box(box, k, w, h):
    cx, cy = box['x'] + box['w'] / 2, box['y'] + box['h'] / 2
    nw, nh = box['w'] * k, box['h'] * k
    return {'x': cx - nw / 2, 'y': cy - nh / 2, 'w': nw, 'h': nh, 'score': box['score']}


def iou(a, b):
    ix = max(0.0, min(a['x'] + a['w'], b['x'] + b['w']) - max(a['x'], b['x']))
    iy = max(0.0, min(a['y'] + a['h'], b['y'] + b['h']) - max(a['y'], b['y']))
    inter = ix * iy
    uni = a['w'] * a['h'] + b['w'] * b['h'] - inter
    return inter / uni if uni > 0 else 0.0


def in_box(nx, ny, box, pad=DRAW_BOX_PAD):
    px, py = box['w'] * pad, box['h'] * pad
    return (box['x'] - px <= nx <= box['x'] + box['w'] + px and
            box['y'] - py <= ny <= box['y'] + box['h'] + py)


def valid_mask(pts, box, thr, w, h):
    """app.js 绘制有效点判定：置信度 + 画面内 + 框内外扩 12%。"""
    out = []
    for k in range(pts.shape[0]):
        nx, ny, s = pts[k]
        ok = (s >= thr) and 0 <= nx <= 1 and 0 <= ny <= 1 and in_box(nx * w, ny * h, box)
        out.append(ok)
    return out


def limb_flags(pts, ok, backend):
    """整手/整脚：133 点按腕+≥2 指尖 / 踝+足跟+趾；17 点后端返回 None（无法测）。"""
    if backend != 'rtmpose':
        return None
    def hand(base):
        if not ok[base]:
            return False
        return sum(1 for t in HAND_TIPS if ok[base + t]) >= 2
    lh, rh = hand(LHAND_BASE), hand(RHAND_BASE)
    lf = ok[L_ANKLE] and ok[L_HEEL] and (ok[17] or ok[18])
    rf = ok[R_ANKLE] and ok[R_HEEL] and (ok[20] or ok[21])
    return {'hand_L': lh, 'hand_R': rh, 'foot_L': lf, 'foot_R': rf,
            'hands_full': lh and rh, 'feet_full': lf and rf}


def build_pose(args):
    if args.pose == 'rtmpose':
        return PoseRTMPose(args.mm_cfg, args.mm_ckpt, flip=not args.no_flip)
    return PoseYolo(args.yolo_pose)


# ------------------------------------------------------------------ 主流程
def phase_det(args):
    files = sorted(f for f in os.listdir(args.frames) if f.lower().endswith(('.jpg', '.png')))
    if args.limit:
        files = files[:args.limit]
    det = Det(args.det_model, args.imgsz, args.threads)
    cache = []
    t0 = time.perf_counter()
    for idx, fn in enumerate(files):
        img = cv2.imread(os.path.join(args.frames, fn))
        boxes, stage, n, ms = detect_frame(det, img)
        cache.append({'frame': idx + 1, 't': idx / args.fps, 'boxes': boxes,
                      'stage': stage, 'det_passes': n, 'det_ms': ms})
    path = os.path.join(args.cache, f'det_{args.det_tag}.json')
    json.dump({'imgsz': args.imgsz, 'model': os.path.basename(args.det_model),
               'frames': cache, 'wall': round(time.perf_counter() - t0, 1)}, open(path, 'w'),
              default=lambda o: float(o))
    print('det cached ->', path, 'frames', len(cache), 'wall', round(time.perf_counter() - t0, 1))


VARIANTS = {
    # name: (expand_k or None, use_temporal, use_gate)
    'base': (None, False, False),
    'exp12': (1.2, False, False),
    'exp15': (1.5, False, False),
    'exp20': (2.0, False, False),
    'temporal': (None, True, False),
    'gate': (None, False, True),
    'exp15_temporal_gate': (1.5, True, True),
    'exp20_temporal_gate': (2.0, True, True),
}


def frame_bad(box, pts, ok, w, h, backend):
    """不合格帧判定（闸门与"外扩触发"共用同一口径）：
    a 长宽比越界（窄条/过扁） b 极小框 c 仅靠降阈值才出框 d 姿态点大面积落在框外（身体被裁掉）
    e 骨架尺度与框严重不符（框里多是气泡/水花，骨骼缩在一角）
    """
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
            ys = [pts[k, 1] * h for k in good]
            spread = (max(xs) - min(xs)) / max(1e-6, box['w'])
            if spread < 0.35:
                return True, 'skel_tiny'
    return False, ''


def track_outliers(recs, tol=0.20):
    """误检帧估计：以高分帧的框心为锚，线性插值出参考轨迹，
    框心偏离轨迹 > tol 画面宽的帧记为离群（抽检确认为空水/背景误检）。"""
    anchors = [(i, float(r['cx']), float(r['cy']), r['t']) for i, r in enumerate(recs)
               if r['cx'] != '' and r['score'] >= 0.60]
    if len(anchors) < 8:
        return set()
    ai = [a[0] for a in anchors]
    ax = [a[1] for a in anchors]
    ay = [a[2] for a in anchors]
    out = set()
    for i, r in enumerate(recs):
        if r['cx'] == '':
            continue
        j = np.searchsorted(ai, i)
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


def phase_eval(args):
    cache = json.load(open(os.path.join(args.cache, f'det_{args.det_tag}.json')))
    frames = cache['frames']
    w_img, h_img = args.width, args.height
    pose = build_pose(args)
    all_recs = {}
    for vname, (k, temporal, gate) in VARIANTS.items():
        prev, recs = None, []
        t_start = time.perf_counter()
        for fr in frames:
            img = cv2.imread(os.path.join(args.frames, f"f_{fr['frame']:05d}.jpg"))
            boxes = fr['boxes']
            prim = None
            if boxes:
                if temporal and prev is not None:
                    prim = sorted(boxes, key=lambda b: (-iou(b, prev), -b['score']))[0]
                else:
                    prim = max(boxes, key=lambda b: (b['score'], b['w'] * b['h']))
            pose_passes, pose_ms, used, pts = 0, 0.0, None, None
            bad, bad_reason = False, ''
            ok = []
            if prim is not None:
                pts0, ms0, p0 = pose.infer(img, prim)
                pose_ms += ms0
                pose_passes += p0
                ok0 = valid_mask(pts0, prim, args.kpt_thr, w_img, h_img)
                bad, bad_reason = frame_bad(prim, pts0, ok0, w_img, h_img, pose.kind)
                used, pts, ok = prim, pts0, ok0
                if k is not None and bad:
                    eb = expand_box(prim, k, w_img, h_img)
                    pts1, ms1, p1 = pose.infer(img, eb)
                    pose_ms += ms1
                    pose_passes += p1
                    used, pts = eb, pts1
                    ok = valid_mask(pts, used, args.kpt_thr, w_img, h_img)
            if pts is not None:
                n_valid = sum(ok[:23]) if pose.NUM >= 133 else sum(ok)
                mean17 = float(np.mean([max(0.0, float(pts[i, 2])) for i in range(17)]))
                skel = (n_valid >= 6) and (mean17 >= POSE_MIN_MEAN)
                limbs = limb_flags(pts, ok, pose.kind)
            else:
                n_valid, skel, limbs = 0, False, None
            show = used is not None
            if gate and bad:
                show, skel = False, False
            recs.append({
                'frame': fr['frame'], 't': fr['t'], 'show': int(show), 'skel': int(skel),
                'bad': int(bad), 'bad_reason': bad_reason, 'stage': fr['stage'],
                'w_norm': (used['w'] / w_img) if used else '',
                'aspect': (used['w'] / used['h']) if used else '',
                'n_valid': n_valid, 'det_passes': fr['det_passes'], 'det_ms': fr['det_ms'],
                'pose_passes': pose_passes, 'pose_ms': pose_ms,
                'score': round(prim['score'], 4) if prim else 0.0,
                'cx': (used['x'] + used['w'] / 2) / w_img if used else '',
                'cy': (used['y'] + used['h'] / 2) / h_img if used else '',
                'hands_full': (1 if limbs['hands_full'] else 0) if limbs else '',
                'feet_full': (1 if limbs['feet_full'] else 0) if limbs else '',
                'hand_any': (1 if (limbs and (limbs['hand_L'] or limbs['hand_R'])) else 0) if limbs else '',
                'foot_any': (1 if (limbs and (limbs['foot_L'] or limbs['foot_R'])) else 0) if limbs else '',
            })
            if used is not None:
                prev = used
        all_recs[vname] = recs
        print(f'[{vname}] {time.perf_counter() - t_start:.0f}s', flush=True)

    outliers = track_outliers(all_recs['base'])
    summary = {}
    for vname, recs in all_recs.items():
        summary[vname] = summarize(recs, len(frames), pose.kind, outliers)
    meta = {'det_tag': args.det_tag, 'imgsz': args.imgsz, 'pose': pose.kind,
            'kpt_thr': args.kpt_thr, 'flip_tta': not args.no_flip,
            'frames': len(frames), 'note': 'eq_ms = 每帧检测+姿态推理耗时；FP 为轨迹离群启发式估计'}
    import csv
    for vname, recs in all_recs.items():
        with open(os.path.join(args.cache, f'{args.det_tag}_{pose.kind}_{vname}.csv'), 'w',
                  newline='', encoding='utf-8-sig') as f:
            wr = csv.DictWriter(f, fieldnames=list(recs[0].keys()))
            wr.writeheader()
            wr.writerows(recs)
    with open(os.path.join(args.cache, f'ablation_{args.det_tag}_{pose.kind}.json'), 'w') as f:
        json.dump({'meta': meta, 'variants': summary}, f, ensure_ascii=False, indent=2,
                  default=lambda o: float(o))
    print(json.dumps({'meta': meta, 'variants': summary}, ensure_ascii=False, indent=2,
                     default=lambda o: float(o)))



def summarize(recs, n, pose_kind, outliers):
    shown = [r for r in recs if r['show']]
    skel = [r for r in recs if r['skel']]
    wl = [r['w_norm'] for r in shown if r['w_norm'] != '']
    nv = [r['n_valid'] for r in shown]
    eq = statistics.fmean([r['det_ms'] + r['pose_ms'] for r in recs])
    d = {
        'box_rate': round(len(shown) / n, 4),
        'skel_rate': round(len(skel) / n, 4),
        'w_median': round(statistics.median(wl), 4) if wl else None,
        'pts_mean': round(statistics.fmean(nv), 2) if nv else 0,
        'pts_median': round(statistics.median(nv), 1) if nv else 0,
        'bad_frames': sum(r['bad'] for r in recs),
        'fp_frames': sum(1 for i, r in enumerate(recs) if i in outliers and r['show'] == 1),
        'eq_ms': round(eq, 1),
        'det_passes': round(sum(r['det_passes'] for r in recs) / n, 2),
        'pose_passes': round(sum(r['pose_passes'] for r in recs) / n, 2),
    }
    if pose_kind == 'rtmpose':
        d['hands_full_rate'] = round(sum(1 for r in shown if r['hands_full'] == 1) / n, 4)
        d['feet_full_rate'] = round(sum(1 for r in shown if r['feet_full'] == 1) / n, 4)
        d['hand_any_rate'] = round(sum(1 for r in shown if r['hand_any'] == 1) / n, 4)
        d['foot_any_rate'] = round(sum(1 for r in shown if r['foot_any'] == 1) / n, 4)
    return d


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--phase', choices=['det', 'eval'], default='eval')
    ap.add_argument('--frames', default='/tmp/pose_work/frames')
    ap.add_argument('--cache', default='/tmp/pose_work/abl')
    ap.add_argument('--det-model', default='/tmp/yolov8n-pose-640.onnx')
    ap.add_argument('--det-tag', default='n640')
    ap.add_argument('--imgsz', type=int, default=640)
    ap.add_argument('--pose', choices=['rtmpose', 'yolo'], default='rtmpose')
    ap.add_argument('--yolo-pose', default='/tmp/yolov8n-pose-640.onnx')
    ap.add_argument('--mm-cfg', default='')
    ap.add_argument('--mm-ckpt', default='')
    ap.add_argument('--no-flip', action='store_true')
    ap.add_argument('--threads', type=int, default=5)
    ap.add_argument('--fps', type=float, default=33.0)
    ap.add_argument('--kpt-thr', type=float, default=0.3, help='DRAW_KPT_MIN（线上 V0.397 起 0.3）')
    ap.add_argument('--width', type=int, default=1280)
    ap.add_argument('--height', type=int, default=720)
    ap.add_argument('--limit', type=int, default=0)
    args = ap.parse_args()
    os.makedirs(args.cache, exist_ok=True)
    (phase_det if args.phase == 'det' else phase_eval)(args)


if __name__ == '__main__':
    main()
