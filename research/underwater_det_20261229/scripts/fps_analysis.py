#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""帧率分析：以 100fps 逐帧结果为母集，按同一批时间点抽 50fps / 33fps 子集，
并与独立跑过的 33fps 623 帧逐帧对账。

输出 fps_analysis.json 供文档生成使用。
"""
import csv
import json
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
P100 = os.path.join(ROOT, '08_4K复跑_20261231', 'out_100fps')
P33 = os.path.join(ROOT, '08_4K复跑_20261231', 'out_4k')
OUT = os.path.join(HERE, 'fps_analysis.json')
SRC_FPS = 100.0


def rows(p):
    return list(csv.DictReader(open(p, encoding='utf-8-sig')))


def state(r):
    if r['show'] != '1':
        return 'no_box'
    if r['skel'] != '1':
        return 'nodraw'
    return 'wrong' if r['bad'] == '1' else 'right'


def stats(sel, tag, fps):
    n = len(sel)
    ok = sum(1 for r in sel if state(r) == 'right')
    shown = sum(1 for r in sel if r['show'] == '1')
    skel = sum(1 for r in sel if r['skel'] == '1')
    wrong = sum(1 for r in sel if state(r) == 'wrong')
    det = statistics.fmean(float(r['det_ms']) for r in sel)
    pose = statistics.fmean(float(r['pose_ms']) for r in sel)
    flips = sum(1 for a, b in zip(sel, sel[1:]) if state(a) != state(b))
    return {
        'tag': tag, 'fps': fps, 'frames': n,
        'box_rate': round(shown / n, 4), 'skel_rate': round(skel / n, 4),
        'draw_right': round(ok / n, 4), 'draw_wrong': wrong,
        'right_per_s': round(ok / n * fps, 2),
        'det_ms': round(det, 1), 'pose_ms': round(pose, 1), 'total_ms': round(det + pose, 1),
        'infer_ms_per_s': round((det + pose) * fps, 0),
        'flip_rate': round(flips / max(1, n - 1), 4),
    }


def main():
    r100 = rows(os.path.join(P100, 'per_frame_base_p192.csv'))
    r33 = rows(os.path.join(P33, 'per_frame_base_p192.csv'))
    meta100 = json.load(open(os.path.join(P100, 'run_meta.json'), encoding='utf-8'))
    by_idx = {int(r['src_index']): r for r in r100}
    n_src = max(by_idx) + 1

    # 目标时间点：与执行器同一条重采样公式
    sel33 = [round(k / 33.0 * SRC_FPS) for k in range(int(meta100['frames_evaluated'] * 33 / 100) + 1)]
    sel33 = [i for i in sel33 if i in by_idx]
    sel50 = [i for i in range(n_src) if i % 2 == 0]

    # 与独立 33fps 跑对账
    idx33_run = [int(r['src_index']) for r in r33]
    same_idx = idx33_run == sel33
    diffs = 0
    for a, b in zip(r33, [by_idx[i] for i in sel33]):
        if state(a) != state(b):
            diffs += 1
    wn_max = max(abs(float(a['w_norm'] or 0) - float(b['w_norm'] or 0))
                 for a, b in zip(r33, [by_idx[i] for i in sel33]))

    S = [stats(r100, '100fps 全帧', 100.0),
         stats([by_idx[i] for i in sel50], '50fps 子集', 50.0),
         stats([by_idx[i] for i in sel33], '33fps 子集', 33.0)]

    # 3 选 1：每 1/33 s 窗口（3 帧）里取最优，看"窗口可用率"
    win_ok = win_n = 0
    for w in range(0, n_src - 2, 3):
        win_n += 1
        if any(state(by_idx[w + j]) == 'right' for j in range(3)):
            win_ok += 1
    best3 = {'windows': win_n, 'win_ok': win_ok,
             'win_rate': round(win_ok / win_n, 4),
             'right_per_s': round(win_ok / win_n * 33.0, 2)}

    out = {
        'source': {'width': meta100['video']['width'], 'height': meta100['video']['height'],
                   'src_fps': meta100['video']['src_fps'], 'src_frames': meta100['video']['src_frames'],
                   'evaluated': meta100['frames_evaluated'], 'wall_s': meta100['wall_s'],
                   'frames_per_s': meta100.get('frames_per_s'), 'mem_peak_mb': meta100.get('mem_peak_mb')},
        'check': {'same_index': same_idx, 'n33': len(sel33), 'n33_run': len(idx33_run),
                  'state_mismatch': diffs, 'w_norm_max_diff': round(float(wn_max), 6)},
        'stats': S, 'best_of_3': best3,
    }
    json.dump(out, open(OUT, 'w'), ensure_ascii=False, indent=2)
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
