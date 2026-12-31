#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 100 帧试点包：分层抽样 → 现网同模型预标注 → CVAT 可导入 XML + 副表。

源片：1280×720 转码副本（原片 4K / 118.42 Mbps）/ 100 fps / 18.87 s，见 README。
可用段 1.77–16.62 s，按 33.33 fps 抽帧后对应 f_00060–f_00555，共 496 帧候选。

分层维度：
  距离 = 主目标框宽归一化 w_norm 的 5 档
  状态 = 正常 / 部分遮挡 / 严重（含空标注）
分层内按时间等分位取帧，保证不扎堆。
"""
import argparse
import csv
import json
import os
import shutil
import statistics
import sys

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ablation_eval import Det, detect_frame, PoseRTMPose  # noqa: E402

FRAMES = '/home/trae/uw_ablation/frames'
ABL = '/home/trae/uw_ablation/abl'
W, H = 1280, 720
FPS = 33.3333

DIST_BINS = [(0.0, 0.10, 'A_远景<0.10'), (0.10, 0.18, 'B_中远0.10-0.18'),
             (0.18, 0.30, 'C_中0.18-0.30'), (0.30, 0.45, 'D_中近0.30-0.45'),
             (0.45, 9.9, 'E_近景>0.45')]

KPT23 = ['nose', 'eyeL', 'eyeR', 'earL', 'earR', 'shoL', 'shoR', 'elbL', 'elbR', 'wriL', 'wriR',
         'hipL', 'hipR', 'kneL', 'kneR', 'ankL', 'ankR', 'heelL', 'heelR', 'bigtoeL', 'bigtoeR',
         'smalltoeL', 'smalltoeR']


def load_base():
    rows = list(csv.DictReader(open(os.path.join(ABL, 'res_base_p192.csv'), encoding='utf-8-sig')))
    return {int(r['frame']): r for r in rows}


def dist_bin(w):
    for lo, hi, name in DIST_BINS:
        if lo <= w < hi:
            return name
    return 'E_近景>0.45'


def state_of(r):
    if r['show'] == '0':
        return 'X_空标注'
    n = int(r['n_valid'])
    if r['bad'] == '1' or n < 6:
        return 'S3_严重'
    if n < 12:
        return 'S2_部分遮挡'
    return 'S1_正常'


def pick(cands, n, used, gap=3):
    """在候选（按帧号排序）中等分位取 n 帧，并强制与已选帧间隔 ≥gap。"""
    out = []
    if n <= 0 or not cands:
        return out
    step = len(cands) / float(n)
    for i in range(n):
        c = cands[int(step * (i + 0.5))]
        for cand in sorted(cands, key=lambda x: abs(x - c)):
            if cand not in used and all(abs(cand - u) >= gap for u in used):
                out.append(cand)
                used.add(cand)
                break
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--n', type=int, default=100)
    ap.add_argument('--det-model', default='/home/trae/uw_ablation/models/yolov8n-pose-640.onnx')
    ap.add_argument('--mm-cfg', default='/tmp/venv_mm/lib/python3.13/site-packages/mmpose/.mim/configs/'
                                       'wholebody_2d_keypoint/rtmpose/coco-wholebody/'
                                       'rtmpose-m_8xb64-270e_coco-wholebody-256x192.py')
    ap.add_argument('--mm-ckpt', default='/home/trae/uw_ablation/models/rtmpose-m-state.pth')
    args = ap.parse_args()

    base = load_base()
    pool = [i for i in range(60, 556) if i in base]        # 1.77–16.62 s
    cells = {}
    for i in pool:
        r = base[i]
        key = ('X_空标注', 'X_空标注') if r['show'] == '0' else (dist_bin(float(r['w_norm'])), state_of(r))
        cells.setdefault(key, []).append(i)
    for k in cells:
        cells[k].sort()

    # 配额：空标注固定 8 帧（教"该空就空"）；其余按可用量加权，每格至少 2 帧、单格不超过 18 帧
    EMPTY_KEY = ('X_空标注', 'X_空标注')
    n_empty = 8 if EMPTY_KEY in cells else 0
    quota = {}
    normal_keys = [k for k in cells if k != EMPTY_KEY]
    total_cap = sum(len(cells[k]) for k in normal_keys)
    for k in normal_keys:
        quota[k] = min(18, max(2, int(round((args.n - n_empty) * len(cells[k]) / total_cap))))
    if n_empty:
        quota[EMPTY_KEY] = n_empty
    # 校正到 n：先砍超额的，再从余量最大的普通格补
    while sum(quota.values()) > args.n:
        cand = [k for k in quota if k != EMPTY_KEY and quota[k] > 2]
        if not cand:
            break
        quota[max(cand, key=lambda x: quota[x])] -= 1
    while sum(quota.values()) < args.n:
        cand = [k for k in normal_keys if quota[k] < len(cells[k])]
        if not cand:
            cand = [k for k in quota if quota[k] < len(cells[k])]
            if not cand:
                break
        k = max(cand, key=lambda x: min(18, len(cells[x])) - quota[x])
        quota[k] += 1

    used = set()
    keep = []
    for k, q in sorted(quota.items()):
        for i in pick(cells[k], q, used):
            keep.append((i, k))
    # 冲突/不足时，从普通格补（优先不动空标注）
    if len(keep) < args.n:
        rest = [i for i in pool if i not in used and
                not (base[i]['show'] == '0')]
        rest.sort(key=lambda i: min(abs(i - j) for j in used) if used else 0, reverse=True)
        for i in rest:
            if len(keep) >= args.n:
                break
            if any(abs(i - j) < 3 for j in used):
                continue
            r = base[i]
            keep.append((i, (dist_bin(float(r['w_norm'])), state_of(r))))
            used.add(i)
    keep.sort()

    # ---- 预标注：现网同模型
    det = Det(args.det_model, 640, 5, spin=False)
    pose = PoseRTMPose(args.mm_cfg, args.mm_ckpt, flip=True)
    out = args.out
    if os.path.exists(out):
        shutil.rmtree(out)
    os.makedirs(os.path.join(out, 'frames'), exist_ok=True)
    os.makedirs(os.path.join(out, 'preannot'), exist_ok=True)

    idx_rows, box_rows, kpt_rows = [], [], []
    for n, (i, k) in enumerate(keep, start=1):
        name = f'UW-P{n:03d}_f{i:05d}.jpg'
        src = os.path.join(FRAMES, f'f_{i:05d}.jpg')
        shutil.copyfile(src, os.path.join(out, 'frames', name))
        img = cv2.imread(src)
        boxes, stage, npass, dms = detect_frame(det, img)
        prim = max(boxes, key=lambda b: (b['score'], b['w'] * b['h'])) if boxes else None
        conf_mean, n_vis, prio, status = 0.0, 0, 'low', 'empty'
        if prim is not None:
            pts, pms, ppass = pose.infer(img, prim)
            sc = pts[:23, 2]
            vis = (sc >= 0.3).astype(int)
            n_vis = int(vis.sum())
            conf_mean = float(np.mean(sc[vis == 1])) if n_vis else 0.0
            status = 'ok' if (n_vis >= 12 and prim['score'] >= 0.35) else 'bad'
            prio = 'high' if (n_vis < 12 or prim['score'] < 0.35) else 'normal'
            box_rows.append({'frame': name, 'x': round(prim['x'], 1), 'y': round(prim['y'], 1),
                             'w': round(prim['w'], 1), 'h': round(prim['h'], 1),
                             'score': round(prim['score'], 4),
                             'aspect': round(prim['w'] / max(1e-6, prim['h']), 2),
                             'w_norm': round(prim['w'] / W, 4)})
            for kk in range(133):
                rx, ry = float(pts[kk, 0]) * W, float(pts[kk, 1]) * H
                s = float(pts[kk, 2])
                vis = int(s >= 0.3)
                # 不可见点（置信度 <0.3）统一导出到框心：模型给的散点没有意义，
                # 框心是"这里待定"的明确记号，标注员一眼能看出要拖走。
                ex, ey = (rx, ry) if vis else (prim['x'] + prim['w'] / 2, prim['y'] + prim['h'] / 2)
                kpt_rows.append({'frame': name, 'kpt_id': kk,
                                 'name': KPT23[kk] if kk < 23 else f'kpt{kk}',
                                 'x': round(ex, 1), 'y': round(ey, 1), 'score': round(s, 4),
                                 'visible': vis,
                                 'raw_x': round(rx, 1), 'raw_y': round(ry, 1)})
        else:
            pts = None
        idx_rows.append({'frame': name, 'src_frame': i, 't_sec': round(i / FPS, 2),
                         'dist_bin': k[0], 'state': k[1],
                         'has_box': int(prim is not None),
                         'box_score': round(float(prim['score']), 3) if prim else '',
                         'w_norm': round(float(prim['w']) / W, 3) if prim else '',
                         'n_vis23': n_vis, 'conf_mean23': round(conf_mean, 3),
                         'pre_status': status, 'priority': prio,
                         'det_passes': npass})
        if n % 20 == 0:
            print(f'  preannot {n}/{len(keep)}', flush=True)

    # ---- 写 CVAT for images 1.1 XML
    bmap = {r['frame']: r for r in box_rows}
    kmap = {}
    for r in kpt_rows:
        kmap.setdefault(r['frame'], {})[int(r['kpt_id'])] = r
    xml = ['<?xml version="1.0" encoding="utf-8"?>', '<annotations>', '  <version>1.1</version>', '  <meta>',
           '    <task>', '      <name>uw_pilot_100</name>', f'      <size>{len(idx_rows)}</size>',
           '      <mode>annotation</mode>', '      <labels>',
           '        <label><name>person</name><attributes>',
           '          <attribute><name>conf</name><mutable>False</mutable><input_type>text</input_type>'
           '<default_value></default_value></attribute>',
           '          <attribute><name>priority</name><mutable>False</mutable><input_type>text</input_type>'
           '<default_value>normal</default_value></attribute>',
           '        </attributes></label>',
           '        <label><name>pose23</name><attributes>',
           '          <attribute><name>conf_mean</name><mutable>False</mutable><input_type>text</input_type>'
           '<default_value></default_value></attribute>',
           '          <attribute><name>n_vis</name><mutable>False</mutable><input_type>text</input_type>'
           '<default_value></default_value></attribute>',
           '        </attributes></label>',
           '      </labels>', '    </task>', '  </meta>']
    for n, row in enumerate(idx_rows):
        name = row['frame']
        xml.append(f'  <image id="{n}" name="{name}" width="{W}" height="{H}">')
        b = bmap.get(name)
        if b:
            # 裁到画面内：模型框按浮点还原后可能超出 0.1 px（UW-P025 曾出现 xbr=1280.1）
            bx1 = max(0.0, min(float(b['x']), W - 0.1))
            by1 = max(0.0, min(float(b['y']), H - 0.1))
            bx2 = max(bx1 + 0.1, min(round(float(b['x']) + float(b['w']), 1), W))
            by2 = max(by1 + 0.1, min(round(float(b['y']) + float(b['h']), 1), H))
            xml.append(f'    <box label="person" source="auto" occluded="0" z_order="0" '
                       f'xtl="{round(bx1, 1)}" ytl="{round(by1, 1)}" xbr="{round(bx2, 1)}" '
                       f'ybr="{round(by2, 1)}">')
            xml.append(f'      <attribute name="conf">{b["score"]}</attribute>')
            xml.append(f'      <attribute name="priority">{row["priority"]}</attribute>')
            xml.append('    </box>')
            ks = kmap[name]
            pts = ';'.join(f'{ks[k]["x"]},{ks[k]["y"]}' for k in range(23))
            xml.append(f'    <points label="pose23" source="auto" occluded="0" z_order="0" points="{pts}">')
            xml.append(f'      <attribute name="conf_mean">{row["conf_mean23"]}</attribute>')
            xml.append(f'      <attribute name="n_vis">{row["n_vis23"]}</attribute>')
            xml.append('    </points>')
        xml.append('  </image>')
    xml.append('</annotations>')
    open(os.path.join(out, 'preannot', 'pilot_cvat.xml'), 'w', encoding='utf-8').write('\n'.join(xml))

    for fn, rows in [('pilot_index.csv', idx_rows), ('pilot_boxes.csv', box_rows),
                     ('pilot_kpts133.csv', kpt_rows)]:
        with open(os.path.join(out, 'preannot', fn), 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            wr.writeheader()
            wr.writerows(rows)

    gaps = [keep[i + 1][0] - keep[i][0] for i in range(len(keep) - 1)]
    stat = {
        'frames': len(keep), 'min_gap_frames': min(gaps) if gaps else None,
        'min_gap_sec': round(min(gaps) / FPS, 3) if gaps else None,
        'span_sec': [round(keep[0][0] / FPS, 2), round(keep[-1][0] / FPS, 2)],
        'dist': {}, 'state': {}, 'pre_status': {}, 'cell_avail': {},
        'n_vis23_mean': round(statistics.fmean([r['n_vis23'] for r in idx_rows]), 2),
    }
    for k, v in cells.items():
        stat['cell_avail']['|'.join(k)] = len(v)
    for r in idx_rows:
        stat['dist'][r['dist_bin']] = stat['dist'].get(r['dist_bin'], 0) + 1
        stat['state'][r['state']] = stat['state'].get(r['state'], 0) + 1
        stat['pre_status'][r['pre_status']] = stat['pre_status'].get(r['pre_status'], 0) + 1
    json.dump(stat, open(os.path.join(out, 'preannot', 'pilot_stats.json'), 'w'),
              ensure_ascii=False, indent=2)
    print(json.dumps(stat, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
