#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P0 导入验证（V0.02 · 34 点 / skeleton 版）。

三件事：
  1 严格结构自检：版本、标签声明、属性声明、框在画内、每个点集 34 点、点不越界
  2 官方解析器 Datumaro 能否读（skeleton 是新结构，读不了就如实报，不装作通过）
  3 叠加图：把解析出来的框和 34 点画回原帧，肉眼确认落点

用法：
  python3 cvat_p0_verify.py --xml ../preannot/pilot_cvat.xml --frames ../frames --out-dir ../reports
"""
import argparse
import json
import os
import shutil
import tempfile
import xml.etree.ElementTree as ET

import cv2

N_KPT = 34
KPT34 = ['left_eye', 'right_eye', 'nose', 'left_ear', 'right_ear', 'left_mouth_corner',
         'right_mouth_corner', 'upper_lip', 'lower_lip', 'left_shoulder', 'right_shoulder',
         'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_thumb_tip',
         'right_thumb_tip', 'left_middle_finger_tip', 'right_middle_finger_tip',
         'left_pinky_tip', 'right_pinky_tip', 'navel', 'left_hip', 'right_hip', 'left_knee',
         'right_knee', 'left_ankle', 'right_ankle', 'left_heel', 'right_heel',
         'left_big_toe_tip', 'right_big_toe_tip', 'left_small_toe_tip', 'right_small_toe_tip']
IDX = {n: i for i, n in enumerate(KPT34)}


def strict_check(root, img_dir):
    errs, info = [], {}
    ver = (root.findtext('version') or '').strip()
    if ver != '1.1':
        errs.append(f'version={ver}，应为 1.1')
    labels = {}
    for lb in root.findall('.//meta/task/labels/label'):
        nm = lb.findtext('name')
        attrs = [a.findtext('name') for a in lb.findall('attributes/attribute')]
        subs = [s.findtext('name') for s in lb.findall('sub_labels/label')]
        labels[nm] = {'type': (lb.findtext('type') or 'rectangle'), 'attrs': attrs, 'subs': subs}
    imgs = root.findall('image')
    info['n_images'] = len(imgs)
    info['labels'] = {k: {'type': v['type'], 'attrs': v['attrs'], 'n_subs': len(v['subs'])} for k, v in labels.items()}
    n_box = n_sk = n_flat = 0
    sub_missing = []
    for im in imgs:
        W, H = float(im.get('width')), float(im.get('height'))
        for b in im.findall('box'):
            n_box += 1
            if b.get('label') not in labels:
                errs.append(f'{im.get("name")}: 框标签 {b.get("label")} 未在 meta 声明')
            x1, y1, x2, y2 = (float(b.get(k)) for k in ('xtl', 'ytl', 'xbr', 'ybr'))
            if x1 < -1 or y1 < -1 or x2 > W + 1 or y2 > H + 1:
                errs.append(f'{im.get("name")}: 框越界 {x1},{y1},{x2},{y2}')
            for a in b.findall('attribute'):
                if a.get('name') not in labels[b.get('label')]['attrs']:
                    errs.append(f'{im.get("name")}: 框属性 {a.get("name")} 未声明')
        for sk in im.findall('skeleton'):
            n_sk += 1
            subs = [cp.get('label') for cp in sk.findall('points')]
            decl = labels.get(sk.get('label'), {}).get('subs', [])
            if len(subs) != N_KPT:
                errs.append(f'{im.get("name")}: skeleton 子点数 {len(subs)} ≠ {N_KPT}')
            for s in subs:
                if s not in decl:
                    sub_missing.append((im.get('name'), s))
            for cp in sk.findall('points'):
                x, y = (float(v) for v in cp.get('points').split(',')[:2])
                if not (0 <= x <= W and 0 <= y <= H):
                    errs.append(f'{im.get("name")}: 点 {cp.get("label")} 越界 {x},{y}')
            for a in sk.findall('attribute'):
                if a.get('name') not in labels.get(sk.get('label'), {}).get('attrs', []):
                    errs.append(f'{im.get("name")}: skeleton 属性 {a.get("name")} 未声明')
        for p in im.findall('points'):
            n_flat += 1
            cs = [s for s in (p.get('points') or '').split(';') if s]
            if len(cs) != N_KPT:
                errs.append(f'{im.get("name")}: points 点数 {len(cs)} ≠ {N_KPT}')
    if sub_missing:
        errs.append(f'有 {len(sub_missing)} 个子点标签未声明，CVAT 会静默丢弃：{sub_missing[:3]}')
    info.update({'n_box': n_box, 'n_skeleton': n_sk, 'n_points_flat': n_flat})
    return errs, info


def datumaro_try(root_dir):
    try:
        import datumaro as dm
    except Exception as e:
        return {'ok': False, 'error': f'无 datumaro: {e}'}
    try:
        ds = dm.Dataset.import_from(root_dir, 'cvat')
        c = {'items': len(ds), 'bbox': 0, 'points_obj': 0, 'skeleton': 0, 'n_points_set': {}, 'attrs': {}}
        for it in ds:
            for a in it.annotations:
                t = a.type.name
                if t == 'bbox':
                    c['bbox'] += 1
                elif t == 'points':
                    c['points_obj'] += 1
                    c['n_points_set'][len(a.points) // 2] = c['n_points_set'].get(len(a.points) // 2, 0) + 1
                elif t == 'skeleton':
                    c['skeleton'] += 1
                for k in (a.attributes or {}):
                    c['attrs'][k] = c['attrs'].get(k, 0) + 1
        return {'ok': True, 'counts': c}
    except Exception as e:
        return {'ok': False, 'error': f'{type(e).__name__}: {e}'}


def render(xml_path, img_dir, out_dir, picks=3, min_vis=18):
    root = ET.parse(xml_path).getroot()
    out = []
    for im in root.findall('image'):
        sk = im.findall('skeleton')
        if not sk:
            continue
        pts = []
        for cp in sk[0].findall('points'):
            nm = cp.get('label')
            x, y = (float(v) for v in cp.get('points').split(',')[:2])
            pts.append((IDX.get(nm, -1) + 1, x, y))
        box = im.find('box')
        if box is None:
            continue
        x1, y1, x2, y2 = (int(float(box.get(k))) for k in ('xtl', 'ytl', 'xbr', 'ybr'))
        cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
        vis = [(i, x, y) for i, x, y in pts if abs(x - cx) > 0.02 * (x2 - x1) or abs(y - cy) > 0.02 * (y2 - y1)]
        if len(vis) < min_vis:
            continue
        img = cv2.imread(os.path.join(img_dir, im.get('name')))
        if img is None:
            continue
        cv2.rectangle(img, (x1, y1), (x2, y2), (60, 220, 60), 2)
        for i, x, y in pts:
            on = (i, x, y) in vis
            cv2.circle(img, (int(x), int(y)), 3, (0, 220, 255) if on else (150, 150, 150), -1)
            if on and i <= 21:
                cv2.putText(img, str(i), (int(x) + 3, int(y) - 3), cv2.FONT_HERSHEY_SIMPLEX, 0.36, (0, 255, 255), 1)
        p = os.path.join(out_dir, 'p0_overlay_' + im.get('name').replace('.jpg', '') + '.png')
        cv2.imwrite(p, img)
        out.append(p)
        if len(out) >= picks:
            break
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--frames', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--picks', type=int, default=3)
    ap.add_argument('--min-vis', type=int, default=18)
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)

    root = ET.parse(a.xml).getroot()
    errs, info = strict_check(root, a.frames)
    print('=' * 58)
    print(f"严格结构自检：{len(errs)} 问题")
    for e in errs[:8]:
        print('  -', e)
    print(f"  帧 {info['n_images']} / 框 {info['n_box']} / skeleton {info['n_skeleton']} / 扁平 points {info['n_points_flat']}")
    for k, v in info['labels'].items():
        print(f"  标签 {k}: type={v['type']} 属性={v['attrs']} 子标签={v['n_subs']}")

    tmp = tempfile.mkdtemp()
    layout = os.path.join(tmp, 'cvat')
    os.makedirs(os.path.join(layout, 'images'), exist_ok=True)
    shutil.copy(a.xml, os.path.join(layout, 'annotations.xml'))
    for f in os.listdir(a.frames):
        shutil.copy(os.path.join(a.frames, f), os.path.join(layout, 'images', f))
    dmr = datumaro_try(layout)
    print('Datumaro 1.12.0 导入：', 'OK ' + str(dmr.get('counts')) if dmr['ok'] else '不通过 ' + dmr['error'])

    figs = render(a.xml, a.frames, a.out_dir, a.picks, a.min_vis)
    print(f'叠加图 {len(figs)} 张 -> {a.out_dir}')

    json.dump({'strict': {'n_error': len(errs), 'errors': errs[:20], **info},
               'datumaro': dmr, 'figures': [os.path.basename(f) for f in figs]},
              open(os.path.join(a.out_dir, 'p0_verify.json'), 'w'), ensure_ascii=False, indent=2)


if __name__ == '__main__':
    main()
