#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按复核优先级生成标注排班表（P1 第 0 步）。

排序：priority（high → normal → low），同档内按可见点由少到多（先干重活）。
输出直接打印到 stdout，可重定向成 txt。

用法：
  python3 make_worklist.py --index ../preannot/pilot_index.csv > ../reports/worklist.txt
"""
import argparse
import csv

ORDER = {'high': 0, 'normal': 1, 'low': 2}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--index', required=True)
    a = ap.parse_args()
    rows = list(csv.DictReader(open(a.index, encoding='utf-8-sig')))
    rows.sort(key=lambda r: (ORDER.get(r['priority'], 9), int(r['n_vis23']), int(r['src_frame'])))
    print('序号\t帧文件\t优先级\t可见点\t框宽\t预标注自评\t建议动作')
    for i, r in enumerate(rows, 1):
        nv = int(r['n_vis23'])
        if r['has_box'] == '0':
            act = '判定是否真无人'
        elif nv == 0:
            act = '确认后删框（疑似误检）'
        elif nv <= 5:
            act = '重画框 + 补点'
        elif nv <= 11:
            act = '改框 + 补点'
        else:
            act = '核对'
        print(f"{i}\t{r['frame']}\t{r['priority']}\t{nv}\t{r['w_norm']}\t{r['pre_status']}\t{act}")
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
