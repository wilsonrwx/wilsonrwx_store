#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""导入后再导出的一致性核对：把"CVAT 里看到的"和"发出去的"逐对象比一遍。

用途（P0 验收第二条证据）：
  1 标注员把 pilot_cvat.xml 导进 CVAT，什么都不改，直接 "Export task dataset → CVAT for images 1.1"
  2 工程侧跑这个脚本：pilot_cvat.xml（A）对 导出文件（B）
  3 全 PASS 才说明"框、23 点、属性"在 CVAT 里确实活着；任何一项 FAIL 都说明那部分被 CVAT 丢了

判据：
  帧名集合一致；每帧框数/点集数一致；框四边坐标差 ≤ TOL px；点坐标差 ≤ TOL px；
  属性名集合一致（值允许被 CVAT 改格式，例如 priority 默认值被补上）

用法：
  python3 cvat_roundtrip_diff.py --a ../preannot/pilot_cvat.xml --b ../reports/cvat_export.xml
"""
import argparse
import os
import xml.etree.ElementTree as ET

TOL = 0.5   # px
KPT34 = ['left_eye', 'right_eye', 'nose', 'left_ear', 'right_ear', 'left_mouth_corner',
         'right_mouth_corner', 'upper_lip', 'lower_lip', 'left_shoulder', 'right_shoulder',
         'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_thumb_tip',
         'right_thumb_tip', 'left_middle_finger_tip', 'right_middle_finger_tip',
         'left_pinky_tip', 'right_pinky_tip', 'navel', 'left_hip', 'right_hip', 'left_knee',
         'right_knee', 'left_ankle', 'right_ankle', 'left_heel', 'right_heel',
         'left_big_toe_tip', 'right_big_toe_tip', 'left_small_toe_tip', 'right_small_toe_tip']
IDX = {n: i for i, n in enumerate(KPT34)}


def load(path):
    root = ET.parse(path).getroot()
    d = {}
    for im in root.findall('.//image'):
        boxes = []
        for b in im.findall('box'):
            boxes.append({'c': [float(b.get(k)) for k in ('xtl', 'ytl', 'xbr', 'ybr')],
                          'label': b.get('label'),
                          'attrs': {a.get('name'): (a.text or '') for a in b.findall('attribute')}})
        pts = []
        for p in im.findall('points'):
            raw = (p.get('points') or '').strip()
            cs = [tuple(map(float, s.split(','))) for s in raw.split(';')] if raw else []
            pts.append({'c': cs, 'label': p.get('label'),
                        'attrs': {a.get('name'): (a.text or '') for a in p.findall('attribute')}})
        for sk in im.findall('skeleton'):
            cs = [None] * len(KPT34)
            for cp in sk.findall('points'):
                nm = cp.get('label')
                raw = (cp.get('points') or '').strip()
                if nm in IDX and raw:
                    x, y = raw.split(',')[:2]
                    cs[IDX[nm]] = (float(x), float(y))
            pts.append({'c': [c for c in cs if c is not None], 'label': sk.get('label'),
                        'attrs': {a.get('name'): (a.text or '') for a in sk.findall('attribute')}})
        d[im.get('name')] = {'w': float(im.get('width')), 'h': float(im.get('height')),
                             'boxes': boxes, 'pts': pts}
    return d


def attr_set(objs):
    s = set()
    for o in objs:
        s |= set(o['attrs'])
    return s


def compare(A, B, tol=TOL):
    rep = {'a_images': len(A), 'b_images': len(B),
           'only_in_a': sorted(set(A) - set(B))[:10], 'only_in_b': sorted(set(B) - set(A))[:10],
           'n_box_a': sum(len(v['boxes']) for v in A.values()),
           'n_box_b': sum(len(v['boxes']) for v in B.values()),
           'n_pts_a': sum(len(v['pts']) for v in A.values()),
           'n_pts_b': sum(len(v['pts']) for v in B.values()),
           'max_box_diff': 0.0, 'max_kpt_diff': 0.0, 'kpt_count_mismatch': [], 'attr_missing': [],
           'box_count_mismatch': [], 'fails': []}
    for name in sorted(set(A) & set(B)):
        a, b = A[name], B[name]
        if len(a['boxes']) != len(b['boxes']):
            rep['box_count_mismatch'].append(name)
        for x, y in zip(a['boxes'], b['boxes']):
            rep['max_box_diff'] = max(rep['max_box_diff'], max(abs(p - q) for p, q in zip(x['c'], y['c'])))
        if sorted(attr_set(a['boxes'])) != sorted(attr_set(b['boxes'])):
            rep['attr_missing'].append((name, 'box', sorted(attr_set(a['boxes'])), sorted(attr_set(b['boxes']))))
        for x, y in zip(a['pts'], b['pts']):
            if len(x['c']) != len(y['c']):
                rep['kpt_count_mismatch'].append((name, len(x['c']), len(y['c'])))
                continue
            for p, q in zip(x['c'], y['c']):
                rep['max_kpt_diff'] = max(rep['max_kpt_diff'], max(abs(p[0] - q[0]), abs(p[1] - q[1])))
        if sorted(attr_set(a['pts'])) != sorted(attr_set(b['pts'])):
            rep['attr_missing'].append((name, 'points', sorted(attr_set(a['pts'])), sorted(attr_set(b['pts']))))

    checks = [
        ('帧集合一致', not rep['only_in_a'] and not rep['only_in_b']),
        ('框数一致', rep['n_box_a'] == rep['n_box_b']),
        ('点集数一致', rep['n_pts_a'] == rep['n_pts_b']),
        ('每帧框数一致', not rep['box_count_mismatch']),
        ('每点集 34 点一致', not rep['kpt_count_mismatch']),
        ('框坐标不变', rep['max_box_diff'] <= tol),
        ('点坐标不变', rep['max_kpt_diff'] <= tol),
        ('属性名齐全', not rep['attr_missing']),
    ]
    rep['checks'] = [{'item': k, 'pass': v} for k, v in checks]
    rep['pass'] = all(v for _, v in checks)
    return rep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--a', required=True, help='原始（发出的）XML')
    ap.add_argument('--b', required=True, help='CVAT 再导出（或转换脚本产出）的 XML')
    ap.add_argument('--tol', type=float, default=TOL)
    a = ap.parse_args()
    tol = a.tol

    A, B = load(a.a), load(a.b)
    r = compare(A, B, tol)
    print('=' * 56)
    print(f"A {os.path.basename(a.a)}：{r['a_images']} 帧 / {r['n_box_a']} 框 / {r['n_pts_a']} 点集")
    print(f"B {os.path.basename(a.b)}：{r['b_images']} 帧 / {r['n_box_b']} 框 / {r['n_pts_b']} 点集")
    for c in r['checks']:
        print(f"  [{'PASS' if c['pass'] else 'FAIL'}] {c['item']}")
    print(f"  框坐标最大偏差 {r['max_box_diff']:.3f} px；点坐标最大偏差 {r['max_kpt_diff']:.3f} px（容差 {tol}）")
    if r['only_in_a']:
        print('  仅在 A：', r['only_in_a'])
    if r['only_in_b']:
        print('  仅在 B：', r['only_in_b'])
    if r['attr_missing']:
        print('  属性差异（前 3）：', r['attr_missing'][:3])
    print('结论：', 'PASS 导入无损' if r['pass'] else 'FAIL 有字段被丢，按手册 P0 失败处置排查')
    return 0 if r['pass'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
