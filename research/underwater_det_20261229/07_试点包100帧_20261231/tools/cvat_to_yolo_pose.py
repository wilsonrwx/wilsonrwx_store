#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CVAT 标注 → YOLO-pose 训练集。只用标准库。

输入：CVAT for images 1.1 XML（标注员标完从 CVAT 导出的就是这个格式）+ 原帧目录
输出：YOLO 目录结构，可直接给 ultralytics 训练

  dataset_v1/
    images/train/*.jpg   labels/train/*.txt
    images/val/*.jpg     labels/val/*.txt
    data.yaml
    split_manifest.csv   每帧去向（train/val/eval_overlap/unconfirmed）与理由
    convert_report.json  计数、丢弃原因、重叠核查结果

YOLO-pose 每行：cls cx cy w h  x1 y1 v1  x2 y2 v2 ... （23 组，全部 /W,/H 归一化）
  v=2 可见；v=1 在画内但被遮挡/不可辨；v=0 不可见（坐标写 0 0，含 133 带不出的 navel）
  约定：预标注把不可见点导出到框心 2% 内，转换时视为 v=0。

关键：时间分块划分 + 评测集排除
  - 同一段片子的相邻帧高度相似，随机分帧会把"训练帧"漏进验证集，指标虚高。这里按
    连续 block（默认 10 帧 ≈ 0.3 s @33fps）整块分到 train/val，块不拆。
  - --exclude-eval 传 08 号文评测集的逐帧 CSV，凡 src_index 命中的帧一律不进 train/val，
    单独记 eval_overlap。试点 100 帧就是从评测集那段里抽的，默认会被全部排除——这是故意的。

用法：
  python3 cvat_to_yolo_pose.py --xml ../reports/标注_v1.xml --frames ../frames \\
      --out ../dataset_v1 --exclude-eval ../08_4K复跑_20261231/out_4k/per_frame_base_p192.csv
"""
import argparse
import csv
import json
import os
import re
import shutil
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict

W_H = (1280, 720)          # 兜底画幅，XML 里每帧自带 width/height 时以 XML 为准
EXCLUDE_R = 0.02           # 与框心重合的判定半径（按框宽比例），与 check_annotations.py 一致
FPS33 = 100.0 / 3          # 本包抽帧帧率，用于把评测集时间戳换算成 fNNNNN
# 34 点左右镜像（左↔右），中线点自配对；与 data.yaml 的 flip_idx 一致
FLIP_IDX = [1, 0, 2, 4, 3, 6, 5, 7, 8, 10, 9, 12, 11, 14, 13, 16, 15, 18, 17,
            20, 19, 21, 23, 22, 25, 24, 27, 26, 29, 28, 31, 30, 33, 32]
KPT34 = ['left_eye', 'right_eye', 'nose', 'left_ear', 'right_ear', 'left_mouth_corner',
         'right_mouth_corner', 'upper_lip', 'lower_lip', 'left_shoulder', 'right_shoulder',
         'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_thumb_tip',
         'right_thumb_tip', 'left_middle_finger_tip', 'right_middle_finger_tip',
         'left_pinky_tip', 'right_pinky_tip', 'navel', 'left_hip', 'right_hip', 'left_knee',
         'right_knee', 'left_ankle', 'right_ankle', 'left_heel', 'right_heel',
         'left_big_toe_tip', 'right_big_toe_tip', 'left_small_toe_tip', 'right_small_toe_tip']
N_KPT = len(KPT34)
IDX = {n: i for i, n in enumerate(KPT34)}
IDX.update({str(i + 1): i for i in range(len(KPT34))})   # 兼容旧 job 的数字子标签；主路径是英文名


def src_index(name):
    """从 UW-P001_f00062.jpg 取 62。"""
    m = re.search(r'_f(\d+)', name)
    return int(m.group(1)) if m else None


def parse(xml_path):
    root = ET.parse(xml_path).getroot()
    out = []
    for im in root.findall('.//image'):
        W, H = float(im.get('width', W_H[0])), float(im.get('height', W_H[1]))
        boxes = []
        for b in im.findall('box'):
            boxes.append({'x1': float(b.get('xtl')), 'y1': float(b.get('ytl')),
                          'x2': float(b.get('xbr')), 'y2': float(b.get('ybr')),
                          'label': b.get('label'),
                          'conf': {a.get('name'): a.text for a in b.findall('attribute')}.get('conf', '')})
        pts = []
        for p in im.findall('points'):
            raw = (p.get('points') or '').strip()
            cs = [tuple(map(float, s.split(','))) for s in raw.split(';')] if raw else []
            pts.append({'coords': cs, 'label': p.get('label')})
        for sk in im.findall('skeleton'):
            cs = [(0.0, 0.0)] * N_KPT
            for cp in sk.findall('points'):
                nm = cp.get('label')
                raw = (cp.get('points') or '').strip()
                if nm in IDX and raw:
                    x, y = raw.split(',')[:2]
                    cs[IDX[nm]] = (float(x), float(y))
            pts.append({'coords': cs, 'label': sk.get('label')})
        out.append({'name': im.get('name'), 'W': W, 'H': H, 'boxes': boxes, 'pts': pts})
    return out


def at_center(c, box):
    bw = box['x2'] - box['x1']
    bh = box['y2'] - box['y1']
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    return abs(c[0] - cx) <= EXCLUDE_R * bw and abs(c[1] - cy) <= EXCLUDE_R * bh


def to_line(im, box, pts_obj):
    """一帧里"框 + 点集"配对 → 一条 YOLO-pose 行。"""
    W, H = im['W'], im['H']
    cx, cy = (box['x1'] + box['x2']) / 2 / W, (box['y1'] + box['y2']) / 2 / H
    bw, bh = (box['x2'] - box['x1']) / W, (box['y2'] - box['y1']) / H
    vals = []
    for c in pts_obj['coords']:
        if at_center(c, box):
            vals += ['0.000000', '0.000000', '0']
        else:
            x, y = c[0] / W, c[1] / H
            inb = 0 <= x <= 1 and 0 <= y <= 1
            vals += [f'{min(1.0, max(0.0, x)):.6f}', f'{min(1.0, max(0.0, y)):.6f}', '2' if inb else '1']
    return f'0 {cx:.6f} {cy:.6f} {bw:.6f} {bh:.6f} ' + ' '.join(vals)


def split_blocks(items, block, val_frac):
    """按 src 帧号排序，连续 block 帧为一组，整组进 train 或 val（组内不拆）。"""
    items = sorted(items, key=lambda r: src_index(r['name']) or 0)
    groups = defaultdict(list)
    for r in items:
        groups[(src_index(r['name']) or 0) // block].append(r)
    keys = sorted(groups)
    n_val = max(1, round(len(keys) * val_frac)) if len(keys) > 1 else 0
    step = max(1, len(keys) // max(1, n_val))
    val_keys = set(keys[::-1][::step][:n_val])   # 从尾部隔组取，避免整段都是 val
    res = {}
    for k in keys:
        for r in groups[k]:
            res[r['name']] = 'val' if k in val_keys else 'train'
    return res


def load_eval_set(path, col, eval_fps=100.0):
    """评测集帧号对齐到本包的 33.33 fps 帧号。

    08 号文的评测 CSV 里 src_index 是 100 fps 源片帧号（0–1885），本包的 fNNNNN 是 33.33 fps
    帧号（62 = 1.86 s）。直接比数字只会有 36 帧"巧合命中"，所以统一换算到秒再回到 33.33 fps。
    """
    if not path:
        return set(), 0
    rows = list(csv.DictReader(open(path, encoding='utf-8-sig')))
    s = set()
    for r in rows:
        if r.get('t'):
            t = float(r['t'])
        elif r.get(col, '') != '':
            t = float(r[col]) / eval_fps
        else:
            continue
        s.add(int(round(t * FPS33)))
    return s, len(rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--frames', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--block', type=int, default=10, help='时间分块帧数，块内不拆到两边')
    ap.add_argument('--val-frac', type=float, default=0.15)
    ap.add_argument('--exclude-eval', default='', help='08 号文评测集逐帧 CSV')
    ap.add_argument('--eval-col', default='src_index')
    ap.add_argument('--include-empty', action='store_true',
                    help='把无框无点的帧当背景负样本写进 train（默认不写，先等人工确认）')
    ap.add_argument('--link', action='store_true', help='用硬链接代替复制，省磁盘')
    a = ap.parse_args()

    ims = parse(a.xml)
    evals, n_eval_rows = load_eval_set(a.exclude_eval, a.eval_col)

    rep = Counter()
    overlap, unconfirmed, rows_manifest, lines = [], [], [], []
    for im in ims:
        si = src_index(im['name'])
        n_box, n_pts = len(im['boxes']), len(im['pts'])
        if not os.path.exists(os.path.join(a.frames, im['name'])):
            rep['missing_image'] += 1
            rows_manifest.append({'frame': im['name'], 'split': 'missing', 'reason': 'frames/ 里没有这张图'})
            continue
        if n_box == 0 or n_pts == 0:
            rep['empty_frame'] += 1
            unconfirmed.append(im['name'])
            rows_manifest.append({'frame': im['name'], 'split': 'unconfirmed',
                                  'reason': f'框 {n_box} / 点集 {n_pts}，需人工确认是否真无人'})
            continue
        if n_box != n_pts:
            rep['box_pts_mismatch'] += 1
        n = min(n_box, n_pts)
        if n_box > 1:
            rep['multi_box_frame'] += 1
        for i in range(n):
            lines.append((im['name'], to_line(im, im['boxes'][i], im['pts'][i])))
        if si is not None and si in evals:
            overlap.append(im['name'])
            rep['eval_overlap'] += 1
            rows_manifest.append({'frame': im['name'], 'split': 'eval_overlap',
                                  'reason': f'src_index {si} 属 08 号文固定评测集，禁止进训练'})
            continue
        rep['candidate'] += 1

    cand = [{'name': n} for n in {l[0] for l in lines}
            if n not in set(unconfirmed) and n not in set(overlap)]
    assign = split_blocks(cand, a.block, a.val_frac)

    for split in ('train', 'val'):
        os.makedirs(os.path.join(a.out, 'images', split), exist_ok=True)
        os.makedirs(os.path.join(a.out, 'labels', split), exist_ok=True)
    os.makedirs(os.path.join(a.out, 'images', 'unconfirmed'), exist_ok=True)

    by_frame = defaultdict(list)
    for name, line in lines:
        by_frame[name].append(line)

    for name, split in assign.items():
        src = os.path.join(a.frames, name)
        dst_img = os.path.join(a.out, 'images', split, name)
        if a.link:
            if not os.path.exists(dst_img):
                os.link(src, dst_img)
        else:
            shutil.copy(src, dst_img)
        stem = os.path.splitext(name)[0]
        with open(os.path.join(a.out, 'labels', split, stem + '.txt'), 'w', encoding='utf-8') as f:
            f.write('\n'.join(by_frame[name]) + '\n')
        rep[f'wrote_{split}'] += 1
        rows_manifest.append({'frame': name, 'split': split, 'reason': f"block {((src_index(name) or 0) // a.block)}"})

    for name in unconfirmed:
        if a.include_empty:
            shutil.copy(os.path.join(a.frames, name), os.path.join(a.out, 'images', 'train', name))
            stem = os.path.splitext(name)[0]
            open(os.path.join(a.out, 'labels', 'train', stem + '.txt'), 'w').close()
            rep['wrote_train'] += 1
            rep['empty_as_background'] += 1
        else:
            shutil.copy(os.path.join(a.frames, name), os.path.join(a.out, 'images', 'unconfirmed', name))

    with open(os.path.join(a.out, 'data.yaml'), 'w', encoding='utf-8') as f:
        f.write('# 由 cvat_to_yolo_pose.py 生成，勿手改\n')
        f.write(f'path: {os.path.abspath(a.out)}\n')
        f.write('train: images/train\nval: images/val\n')
        f.write(f'kpt_shape: [{N_KPT}, 3]\n')
        f.write('flip_idx: ' + json.dumps(FLIP_IDX) + '\n')
        f.write('names:\n  0: person\n')
        f.write(f'# 关键点顺序（{N_KPT}）：' + ', '.join(f'{i}:{k}' for i, k in enumerate(KPT34)) + '\n')

    with open(os.path.join(a.out, 'split_manifest.csv'), 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=['frame', 'split', 'reason'])
        wr.writeheader()
        wr.writerows(rows_manifest)

    report = {
        'xml': a.xml, 'frames_dir': a.frames,
        'n_images': len(ims), 'n_label_lines': len(lines),
        'eval_set_rows': n_eval_rows, 'eval_overlap': len(overlap),
        'counts': dict(rep),
        'split_frames': dict(Counter(assign.values())),
        'block': a.block, 'val_frac': a.val_frac,
        'rule': '连续 block 帧整块进同一侧；src_index 命中评测集的一律 eval_overlap，不进 train/val',
        'warning': (f"可训练帧只剩 {rep['candidate']} 帧：{rep['eval_overlap']} 帧落在 08 号文固定评测集区间内。"
                    "试点包来自评测集同一段，训练必须补本段以外的新素材" ) if rep['eval_overlap'] and \
                   rep['eval_overlap'] >= 0.5 * max(1, len(ims)) else '',
        'eval_overlap_frames': overlap[:20],
        'unconfirmed_frames': unconfirmed,
    }
    json.dump(report, open(os.path.join(a.out, 'convert_report.json'), 'w'), ensure_ascii=False, indent=2)

    print('=' * 56)
    print(f"读入 {len(ims)} 帧，生成 {len(lines)} 条标注行")
    print(f"  train {rep['wrote_train']} / val {rep['wrote_val']} / 评测集重叠 {rep['eval_overlap']}"
          f" / 待确认空帧 {rep['empty_frame']} / 缺图 {rep['missing_image']}")
    if rep['box_pts_mismatch']:
        print(f"  框点数不等的帧：{rep['box_pts_mismatch']}（已按 min(框,点集) 配对）")
    if report['warning']:
        print('  ' + report['warning'])
    print('  data.yaml / split_manifest.csv / convert_report.json 已写入', a.out)


if __name__ == '__main__':
    main()
