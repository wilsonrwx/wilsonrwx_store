#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成"第二标注员"的模拟文件，用来验证 check_annotations.py --other 这条链路能不能真跑。

重要：这不是人工双标，产出的不是 IAA（双标一致性）结论，只是给流水线做冒烟测试。
真实 IAA 必须由第二名标注员独立标同一批帧，再用 --other 比。本文档里凡是引用本脚本产出的
数字，都必须标注"模拟"。

模拟方式（模仿人工标注与预标注之间的典型偏差）：
  - 框：四条边各加 N(0, sigma_box) 的高斯抖动，sigma 按框宽/高比例给（默认 2%）
  - 点：每个点加 N(0, sigma_kpt) 的抖动，sigma 按框对角线比例给（默认 1%）
  - 按 5% 概率整框漏标（模拟漏标）
  - 坐标裁到画面内，保留原有属性（属性值与抖动后数据不一致，仅用于结构测试）

用法：
  python3 make_iaa_smoke.py --xml ../preannot/pilot_cvat.xml --out ../reports/iaa_smoke_B.xml --seed 7
"""
import argparse
import os
import random
import xml.etree.ElementTree as ET


def jitter(src, out, seed=7, sigma_box=0.02, sigma_kpt=0.01, miss_rate=0.05):
    rnd = random.Random(seed)
    tree = ET.parse(src)
    root = tree.getroot()
    n_box = n_pts = n_miss = 0
    for im in root.findall('.//image'):
        W, H = float(im.get('width')), float(im.get('height'))
        for b in list(im.findall('box')):
            if rnd.random() < miss_rate:
                im.remove(b)
                n_miss += 1
                continue
            x1, y1 = float(b.get('xtl')), float(b.get('ytl'))
            x2, y2 = float(b.get('xbr')), float(b.get('ybr'))
            bw, bh = x2 - x1, y2 - y1
            x1 = max(0.0, x1 + rnd.gauss(0, sigma_box * bw))
            y1 = max(0.0, y1 + rnd.gauss(0, sigma_box * bh))
            x2 = min(W, x2 + rnd.gauss(0, sigma_box * bw))
            y2 = min(H, y2 + rnd.gauss(0, sigma_box * bh))
            b.set('xtl', f'{x1:.2f}')
            b.set('ytl', f'{y1:.2f}')
            b.set('xbr', f'{x2:.2f}')
            b.set('ybr', f'{y2:.2f}')
            n_box += 1
        for p in im.findall('points'):
            cs = [tuple(map(float, s.split(','))) for s in p.get('points').split(';')]
            bx = [b for b in im.findall('box')]
            diag = 100.0
            if bx:
                b0 = bx[0]
                diag = ((float(b0.get('xbr')) - float(b0.get('xtl'))) ** 2 +
                        (float(b0.get('ybr')) - float(b0.get('ytl'))) ** 2) ** 0.5
            cs2 = [(min(W, max(0.0, x + rnd.gauss(0, sigma_kpt * diag))),
                    min(H, max(0.0, y + rnd.gauss(0, sigma_kpt * diag)))) for x, y in cs]
            p.set('points', ';'.join(f'{x:.2f},{y:.2f}' for x, y in cs2))
            n_pts += 1
    tree.write(out, encoding='utf-8', xml_declaration=True)
    return {'box': n_box, 'points': n_pts, 'dropped_box': n_miss}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--sigma-box', type=float, default=0.02)
    ap.add_argument('--sigma-kpt', type=float, default=0.01)
    ap.add_argument('--miss-rate', type=float, default=0.05)
    a = ap.parse_args()
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    r = jitter(a.xml, a.out, a.seed, a.sigma_box, a.sigma_kpt, a.miss_rate)
    print(f"模拟乙：框 {r['box']}（漏 {r['dropped_box']}） / 点集 {r['points']} -> {a.out}")
    print('注意：这是模拟数据，不能当 IAA 结论。')


if __name__ == '__main__':
    main()
