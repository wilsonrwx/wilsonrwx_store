#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""诊断：分块组的姿态单次耗时为何是整帧组的 ~10 倍（同模型、同输入 192×256）。

段序：A 只跑姿态 → B 单次整帧检测+姿态 → C 2×2 分块检测+姿态 → D 分块检测(关自旋)+姿态 → E 只跑姿态。
若 A/E 快、C 慢，说明是"跑过多次 ONNX 推理后 torch 变慢"，是进程内运行时争用，不是框形。
"""
import os
import statistics
import sys
import time

import cv2
import onnxruntime as ort

sys.path.insert(0, '/workspace/wilsonrwx_store-j6e0tsig/research/underwater_det_20261229/scripts')
from ablation_eval import Det, PoseRTMPose  # noqa: E402
from resolution_eval import detect_tiled  # noqa: E402

CFG_M = '/tmp/venv_mm/lib/python3.13/site-packages/mmpose/.mim/configs/wholebody_2d_keypoint/rtmpose/coco-wholebody/rtmpose-m_8xb64-270e_coco-wholebody-256x192.py'
CK_M = '/home/trae/uw_ablation/models/rtmpose-m-state.pth'
MDL = '/home/trae/uw_ablation/models/yolov8n-pose-640.onnx'
FR = '/home/trae/uw_ablation/frames'


class DetNoSpin(Det):
    def __init__(self, model, imgsz=640, threads=5):
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.intra_op_num_threads = threads
        so.add_session_config_entry('session.intra_op.allow_spinning', '0')
        self.sess = ort.InferenceSession(model, so, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.imgsz = imgsz


det = Det(MDL, 640, 5)
det_ns = DetNoSpin(MDL, 640, 5)
pose = PoseRTMPose(CFG_M, CK_M, flip=True)
files = sorted(f for f in os.listdir(FR) if f.lower().endswith('.jpg'))
imgs = [cv2.imread(os.path.join(FR, f)) for f in files[60:68]]
BIG = {'x': 407.0, 'y': 273.0, 'w': 552.0, 'h': 136.0, 'score': 0.9}
pose.infer(imgs[0], BIG)


def seg(name, fn, n=6):
    ps, ds = [], []
    for i in range(n):
        d, p = fn(imgs[i])
        ds.append(d)
        ps.append(p)
    print(f'{name:26s} 姿态/次={statistics.median(ps):7.1f} ms   检测/帧={statistics.median(ds):7.1f} ms', flush=True)


def only_pose(img):
    _, ms, _ = pose.infer(img, BIG)
    return 0.0, ms


def one_det(img):
    t0 = time.perf_counter()
    det.raw(img)
    d = (time.perf_counter() - t0) * 1000
    _, ms, _ = pose.infer(img, BIG)
    return d, ms


def tile_then_pose(img, sess=det):
    t0 = time.perf_counter()
    boxes, _, _ = detect_tiled(sess, img, 2, 2)
    d = (time.perf_counter() - t0) * 1000
    prim = max(boxes, key=lambda b: (b['score'], b['w'] * b['h'])) if boxes else BIG
    _, ms, _ = pose.infer(img, prim)
    return d, ms


seg('A 只跑姿态', only_pose)
seg('B 1次整帧检测→姿态', one_det)
seg('C 2×2分块(默认)→姿态', tile_then_pose)
seg('D 2×2分块(关自旋)→姿态', lambda im: tile_then_pose(im, det_ns))
seg('E 只跑姿态(恢复)', only_pose)
