#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""源分辨率 → 网络输入的信息量换算（纯算术，无实测依赖）。

回答"换 4K 为什么没用"：检测网络的输入是固定 640×640 letterbox，
内容区恒为 640×360，源分辨率再高也在这步被压回去。
用法：python vision_budget.py --body-ratio 0.56 --body-m 2.0
"""
import argparse
import csv
import os

SOURCES = [
    ('720p（本次素材）', 1280, 720),
    ('1080p', 1920, 1080),
    ('2K', 2560, 1440),
    ('4K UHD', 3840, 2160),
]
INPUTS = [(640, 640, '现网 letterbox'), (960, 544, '建议 16:9 矩形'), (1280, 720, '原始 720p 直送')]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--body-ratio', type=float, default=0.56, help='泳者横向占画幅（实测）')
    ap.add_argument('--body-m', type=float, default=2.0, help='身长（米，估）')
    ap.add_argument('--out', default='/home/trae/uw_ablation')
    args = ap.parse_args()

    rows = []
    for in_w, in_h, tag in INPUTS:
        for name, sw, sh in SOURCES:
            r = min(in_w / sw, in_h / sh)
            cw, ch = round(sw * r), round(sh * r)
            content = cw * ch
            src = sw * sh
            body_in = args.body_ratio * cw            # 身体在输入中的横向像素
            rows.append({
                '输入方案': tag,
                '输入尺寸': f'{in_w}×{in_h}',
                '源': name,
                '源像素': src,
                '内容区': f'{cw}×{ch}',
                '内容像素': content,
                '灰边像素': in_w * in_h - content,
                '源保留比例': f'{content / src * 100:.2f}%',
                '缩放比': f'{r:.4f}',
                '一个输入像素覆盖的源像素': f'{1 / r:.2f}×{1 / r:.2f}',
                '身体横向输入像素': f'{body_in:.0f}',
                '每米人体输入像素': f'{body_in / args.body_m:.0f}',
            })

    out = []
    for in_w, in_h, tag in INPUTS:
        for name, sw, sh in SOURCES:
            r = min(in_w / sw, in_h / sh)
            cw, ch = round(sw * r), round(sh * r)
            out.append({
                '输入方案': tag, '输入尺寸': f'{in_w}×{in_h}', '源': name,
                '源像素': sw * sh, '内容区': f'{cw}×{ch}', '内容像素': cw * ch,
                '灰边像素': in_w * in_h - cw * ch,
                '源保留': f'{cw * ch / (sw * sh) * 100:.2f}%',
                '线性缩放': f'{r:.4f}',
                '1 输入像素=源像素': f'{1 / r:.2f}',
                '身体横向输入像素': f'{args.body_ratio * cw:.0f}',
                '每米人体输入像素': f'{args.body_ratio * cw / args.body_m:.0f}',
            })

    path = os.path.join(args.out, 'resolution_budget.csv')
    with open(path, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=list(out[0].keys()))
        wr.writeheader()
        wr.writerows(out)
    for r in out:
        print(' | '.join(f'{k}={v}' for k, v in r.items()))
    print('written', path)

    # 关键对照
    print('\n--- 关键对照（640×640 letterbox）---')
    a = [r for r in out if r['输入尺寸'] == '640×640' and r['源'].startswith('720p')][0]
    b = [r for r in out if r['输入尺寸'] == '640×640' and r['源'].startswith('4K')][0]
    print('720p → 内容', a['内容像素'], 'px；4K → 内容', b['内容像素'], 'px；差值',
          int(b['内容像素']) - int(a['内容像素']))
    print('身体横向输入像素 720p =', a['身体横向输入像素'], '；4K =', b['身体横向输入像素'])
    print('4K 被丢弃的源像素 =', 3840 * 2160 - int(b['内容像素']),
          '（占源', f"{(1 - int(b['内容像素']) / (3840 * 2160)) * 100:.1f}%" '）')


if __name__ == '__main__':
    main()
