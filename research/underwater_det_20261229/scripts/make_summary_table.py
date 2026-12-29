#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把各配置 summary_*.json 汇总成一张对比表（基线汇总表.csv）。"""
import csv
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.join(HERE, '..', '基线数据')

CFG = [
    ('n640', 'YOLOv8n-pose @640（现网口径）'),
    ('n960', 'YOLOv8n-pose @960'),
    ('s640', 'YOLOv8s-pose @640'),
    ('n640_t1', 'YOLOv8n-pose @640（单线程，仅取时延；前 80 帧）'),
]


def main():
    rows = []
    for tag, name in CFG:
        p = os.path.join(BASE, f'summary_{tag}.json')
        if not os.path.exists(p):
            continue
        d = json.load(open(p, encoding='utf-8'))
        o = d['overall']
        rows.append({
            '配置': tag, '说明': name, '输入分辨率': d['imgsz'],
            '评估帧数': d['frames_evaluated'],
            '检出率': f"{o['det_rate']*100:.1f}%",
            '骨骼绘制率(代理口径)': f"{o['draw_rate_proxy']*100:.1f}%",
            '中位框宽(画面宽归一)': f"{o['w_norm_median']:.3f}",
            '框宽/身体实宽': f"{o['coverage_vs_body']:.3f}",
            '异常框比例(长宽比越界)': f"{o['abnormal_aspect_rate']*100:.1f}%",
            '单次推理耗时ms': f"{o['det_ms_mean']:.1f}",
            '每帧平均推理次数': f"{o['passes_mean']:.2f}",
            '每帧等效耗时ms': f"{o['det_ms_mean']*o['passes_mean']:.0f}",
            '多框帧占比': f"{o['multi_box_rate']*100:.1f}%",
            '线程数': d['threads'],
        })
    out = os.path.join(BASE, '基线汇总表.csv')
    with open(out, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        wr.writeheader()
        wr.writerows(rows)
    print('written', out)
    for r in rows:
        print(r['配置'], r['检出率'], r['中位框宽(画面宽归一)'], r['异常框比例(长宽比越界)'])


if __name__ == '__main__':
    main()
