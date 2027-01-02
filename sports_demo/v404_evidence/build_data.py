#!/usr/bin/env python3
# 从 4K 原片重建 DEMO 分析阶段存下的三样东西：8 带边缘剖面(edge)、64x48 平面网格(plane)、逐帧检测框。
# 逐项严格照抄 app.js：makeFrameCanvas / writeEdgeFrame / writePlaneFrame / detectPersons。
import json
import os
import subprocess
import sys

import cv2
import numpy as np
import onnxruntime as ort

SRC = "/home/trae/uw4k4k/uw4k_水下.mp4"
OUT = "/home/trae/water404/data"
MODEL = "/home/trae/uw_ablation/models/yolov8n-pose-640.onnx"

BANDS = 8
DET_SIZE = 640
DET_SCORE_MIN = 0.35
DET_SCORE_FALLBACK = 0.22
PLANE_GW, PLANE_GH = 64, 48
NATIVE_FPS_CAP = 120
MAX_FRAMES = 900
FRAME_BUDGET_MAX = 3600


def probe(path):
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate,nb_frames",
        "-of", "json", path])
    st = json.loads(out)["streams"][0]
    num, den = st["r_frame_rate"].split("/")
    fps = float(num) / float(den)
    return int(st["width"]), int(st["height"]), fps, int(st.get("nb_frames") or 0)


def letterbox(img):
    h, w = img.shape[:2]
    scale = min(DET_SIZE / w, DET_SIZE / h)
    nw, nh = int(round(w * scale)), int(round(h * scale))
    resized = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((DET_SIZE, DET_SIZE, 3), 114, dtype=np.uint8)
    ox, oy = (DET_SIZE - nw) // 2, (DET_SIZE - nh) // 2
    canvas[oy:oy + nh, ox:ox + nw] = resized
    blob = canvas[:, :, ::-1].transpose(2, 0, 1).astype(np.float32) / 255.0
    return blob[None], scale, ox, oy


def nms(cand, thr=0.45, keep_max=6):
    cand.sort(key=lambda a: -a[4])
    kept = []
    for b in cand:
        ok = True
        for a in kept:
            ix = max(0.0, min(b[2], a[2]) - max(b[0], a[0]))
            iy = max(0.0, min(b[3], a[3]) - max(b[1], a[1]))
            inter = ix * iy
            uni = (b[2] - b[0]) * (b[3] - b[1]) + (a[2] - a[0]) * (a[3] - a[1]) - inter
            if uni > 0 and inter / uni > thr:
                ok = False
                break
        if ok:
            kept.append(b)
        if len(kept) >= keep_max:
            break
    return kept


def detect(sess, img):
    blob, scale, ox, oy = letterbox(img)
    o = sess.run(None, {"images": blob})[0]
    if o.ndim == 3:
        o = o[0]
    if o.shape[0] != 56 and o.shape[1] == 56:
        o = o.T

    def run(thr):
        cand = []
        for i in range(o.shape[1]):
            s = float(o[4, i])
            if s < thr:
                continue
            cx, cy, bw, bh = (float(o[j, i]) for j in range(4))
            cand.append([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2, s, i])
        return nms(cand)

    kept = run(DET_SCORE_MIN)
    if not kept:
        kept = run(DET_SCORE_FALLBACK)
    h, w = img.shape[:2]
    out = []
    for b in kept:
        x1 = (b[0] - ox) / scale / w
        y1 = (b[1] - oy) / scale / h
        x2 = (b[2] - ox) / scale / w
        y2 = (b[3] - oy) / scale / h
        x1, y1 = max(0.0, min(1.0, x1)), max(0.0, min(1.0, y1))
        x2, y2 = max(0.0, min(1.0, x2)), max(0.0, min(1.0, y2))
        bw, bh = x2 - x1, y2 - y1
        if bw <= 0 or bh <= 0 or bw * bh < 0.0015:
            continue  # 过小的框多为水面反光误检（与 DEMO 同一条闸门）
        kp = o[5:, b[5]]
        nx = (float(kp[0]) - ox) / scale / w
        ny = (float(kp[1]) - oy) / scale / h
        ns = float(kp[2])
        out.append({"x": x1, "y": y1, "w": bw, "h": bh, "score": float(b[4]),
                    "k": [max(0.0, min(1.0, nx)), max(0.0, min(1.0, ny)), ns]})
    return out


def edge_frame(gray):
    """严格照抄 writeEdgeFrame：灰度权重是 0.114R+0.587G+0.299B（原实现如此），
    取 y-1 与 y+1 的绝对差，按 8 个横向带各取均值，步长 stepX=max(1,round(w/(bands*36)))。"""
    h, w = gray.shape
    rows = h
    out = np.zeros((rows, BANDS), dtype=np.uint8)
    step_x = max(1, int(round(w / (BANDS * 36))))
    g = gray.astype(np.float32)
    for y in range(1, h - 1):
        diff = np.abs(g[y + 1, :] - g[y - 1, :])
        for b in range(BANDS):
            x0 = int(b * w / BANDS)
            x1 = int((b + 1) * w / BANDS)
            seg = diff[x0:x1:step_x]
            v = float(seg.mean()) if seg.size else 0.0
            out[y, b] = 255 if v > 255 else int(v)
    return out


def plane_frame(img):
    """照抄 writePlaneFrame：先 192x144 再 64x48，灰度 0.299R+0.587G+0.114B，
    逐格存 gx/gy/lum（中心差分 /2）。"""
    mid = cv2.resize(img, (192, 144), interpolation=cv2.INTER_LINEAR)
    small = cv2.resize(mid, (PLANE_GW, PLANE_GH), interpolation=cv2.INTER_LINEAR)
    lum = small[:, :, 2] * 0.299 + small[:, :, 1] * 0.587 + small[:, :, 0] * 0.114
    lum = lum.astype(np.float32)
    gx = np.zeros_like(lum)
    gy = np.zeros_like(lum)
    gx[:, 1:-1] = np.abs(lum[:, 2:] - lum[:, :-2]) / 2.0
    gx[:, 0] = np.abs(lum[:, 1] - lum[:, 0]) / 2.0
    gx[:, -1] = np.abs(lum[:, -1] - lum[:, -2]) / 2.0
    gy[1:-1, :] = np.abs(lum[2:, :] - lum[:-2, :]) / 2.0
    gy[0, :] = np.abs(lum[1, :] - lum[0, :]) / 2.0
    gy[-1, :] = np.abs(lum[-1, :] - lum[-2, :]) / 2.0
    out = np.zeros((PLANE_GH, PLANE_GW, 3), dtype=np.uint8)
    out[:, :, 0] = np.clip(gx, 0, 255).astype(np.uint8)
    out[:, :, 1] = np.clip(gy, 0, 255).astype(np.uint8)
    out[:, :, 2] = np.clip(lum, 0, 255).astype(np.uint8)
    return out


def main():
    src_w, src_h, native_fps, nb = probe(SRC)
    dur = nb / native_fps if nb else 0
    print(f"src {src_w}x{src_h} {native_fps}fps {nb}f dur={dur:.3f}s", flush=True)

    # 与 DEMO analyzeVideo 同一套采样口径：probeFps 上限 60，短片按该帧率跑满
    native_cap = min(native_fps, NATIVE_FPS_CAP)
    target_fps = native_cap if dur <= 30 else min(native_cap, 60)
    probe_capped = min(60.0, native_fps)          # probeFps 内部把 fps 夹在 5..60
    target_fps = probe_capped if dur <= 30 else min(probe_capped, 60)
    budget = max(MAX_FRAMES, min(FRAME_BUDGET_MAX, int(np.ceil(dur * native_cap))))
    count = max(1, min(budget, int(np.floor(dur * target_fps))))
    step = dur / count
    times = [min(dur - 0.005, (i + 0.5) * step) for i in range(count)]
    print(f"count={count} fps={count / dur:.3f} target={target_fps}", flush=True)

    canvas_w = max(2, int(round(src_w * min(1.0, 640 / max(src_w, src_h)))))
    canvas_h = max(2, int(round(src_h * min(1.0, 640 / max(src_w, src_h)))))
    print(f"analysis canvas {canvas_w}x{canvas_h}", flush=True)

    sess = ort.InferenceSession(MODEL, providers=["CPUExecutionProvider"])

    cap = cv2.VideoCapture(SRC)
    if not cap.isOpened():
        sys.exit("cannot open video")
    frame_idx = 0
    want = 0
    edge = np.zeros((count, canvas_h, BANDS), dtype=np.uint8)
    plane = np.zeros((count, PLANE_GH, PLANE_GW, 3), dtype=np.uint8)
    boxes = [None] * count
    while want < count:
        ok, frame = cap.read()
        if not ok:
            break
        t = frame_idx / native_fps
        if t + 1e-9 >= times[want]:
            canvas = cv2.resize(frame, (canvas_w, canvas_h), interpolation=cv2.INTER_AREA)
            edge[want] = edge_frame(cv2.cvtColor(canvas, cv2.COLOR_BGR2GRAY))
            plane[want] = plane_frame(canvas)
            boxes[want] = detect(sess, canvas)
            want += 1
            if want % 100 == 0:
                print(f"  {want}/{count}", flush=True)
        frame_idx += 1
    cap.release()
    if want < count:
        count = want
        edge, plane, boxes = edge[:count], plane[:count], boxes[:count]
        times = times[:count]
        print(f"truncated to {count} frames", flush=True)

    os.makedirs(OUT, exist_ok=True)
    edge.tofile(os.path.join(OUT, "edge.bin"))
    plane.tofile(os.path.join(OUT, "plane.bin"))
    meta = {
        "srcW": src_w, "srcH": src_h, "nativeFps": native_fps, "dur": dur,
        "count": count, "fps": count / dur, "canvasW": canvas_w, "canvasH": canvas_h,
        "bands": BANDS, "rows": canvas_h, "gw": PLANE_GW, "gh": PLANE_GH,
        "times": times, "boxes": boxes,
        "model": os.path.basename(MODEL),
        "srcMd5": "c904bb8ad4e3f1edced14f8a67c975dc",
    }
    with open(os.path.join(OUT, "meta.json"), "w") as f:
        json.dump(meta, f)
    det = sum(1 for b in boxes if b)
    print(f"done: frames={count} withBox={det} ({det / count * 100:.1f}%)", flush=True)


if __name__ == "__main__":
    main()
