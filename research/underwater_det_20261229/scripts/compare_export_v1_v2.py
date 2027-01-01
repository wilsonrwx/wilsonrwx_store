#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""两版导出的逐帧对比：Outside 数量、n_vis 变化、由标转未标清单、越界点、框质量。"""
import importlib.util
import json
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('a', os.path.join(HERE, 'audit_export_v1.py'))
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
sys.path.insert(0, os.path.join(HERE, '..', '07_试点包100帧_20261231', 'tools'))
import check_annotations as C  # noqa: E402

KPT, CN = C.KPT34, None
CN = ['左眼', '右眼', '鼻子', '左耳', '右耳', '左嘴角', '右嘴角', '上嘴唇', '下嘴唇', '左肩膀',
      '右肩膀', '左手肘', '右手肘', '左手腕', '右手腕', '左拇指尖', '右拇指尖', '左中指尖',
      '右中指尖', '左小指尖', '右小指尖', '肚脐眼', '左髋', '右髋', '左膝盖', '右膝盖',
      '左脚腕', '右脚腕', '左脚跟', '右脚跟', '左脚拇指尖', '右脚拇指尖', '左脚小指尖', '右脚小指尖']
OLD = '/tmp/u28/annotations.xml'
NEW = '/tmp/u28b/annotations.xml'
REF = os.path.join(HERE, '..', '07_试点包100帧_20261231', 'preannot', 'pilot_cvat.xml')
PAD = 0.12


def vis_mask(sk, box):
    """可见 = 有坐标、非 outside/occluded、不在框心 2% 内。"""
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    tol = 0.02 * max(box['x2'] - box['x1'], box['y2'] - box['y1'])
    out = []
    for p, f in zip(sk['pts'], sk['flags']):
        ok = p is not None and not (f and (f[0] or f[1])) and not (abs(p[0] - cx) <= tol and abs(p[1] - cy) <= tol)
        out.append(ok)
    return out


def outside_cnt(sk):
    return sum(1 for f in sk['flags'] if f and (f[0] or f[1]))


def out_of_box(sk, box, mask):
    """只统计"可见"且落在框外扩 12% 之外的点。"""
    bad = []
    for i, (p, v) in enumerate(zip(sk['pts'], mask)):
        if not v:
            continue
        if not (box['x1'] - PAD * (box['x2'] - box['x1']) <= p[0] <= box['x2'] + PAD * (box['x2'] - box['x1']) and
                box['y1'] - PAD * (box['y2'] - box['y1']) <= p[1] <= box['y2'] + PAD * (box['y2'] - box['y1'])):
            ex = max(box['x1'] - p[0], p[0] - box['x2'], box['y1'] - p[1], p[1] - box['y2'])
            bad.append((i + 1, KPT[i], round(ex, 1)))
    return bad


def main():
    O, N, R = a.parse(OLD), a.parse(NEW), a.parse(REF)
    rows = []
    for n in sorted(N):
        if not N[n]['skel'] or not N[n]['boxes']:
            continue
        nb, ob = N[n]['boxes'][0], (O[n]['boxes'][0] if O[n]['boxes'] else None)
        nsk, osk = N[n]['skel'][0], (O[n]['skel'][0] if O[n]['skel'] else None)
        if osk is None:
            continue
        nm, om = vis_mask(nsk, nb), vis_mask(osk, ob)
        if sum(om) == 0 and sum(nm) == 0:
            continue  # 未改动帧
        to_hidden = [(i + 1, KPT[i], CN[i]) for i in range(34) if om[i] and not nm[i]]
        to_vis = [(i + 1, KPT[i]) for i in range(34) if nm[i] and not om[i]]
        nboxes = [p for p, v in zip(nsk['pts'], nm) if v]
        span_y = (max(p[1] for p in nboxes) - min(p[1] for p in nboxes)) / (nb['y2'] - nb['y1']) if len(nboxes) > 1 else 0
        rows.append({
            'frame': n, 'idx': int(n.split('_')[0][4:]) - 1,
            'outs_old': outside_cnt(osk), 'outs_new': outside_cnt(nsk),
            'nvis_old': sum(om), 'nvis_new': sum(nm),
            'to_hidden': len(to_hidden), 'to_vis': len(to_vis),
            'hidden_names': ' '.join(f'{i}{nm_}' for i, nm_, _ in to_hidden),
            'out_old': len(out_of_box(osk, ob, om)), 'out_new': len(out_of_box(nsk, nb, nm)),
            'box_iou_old_new': round(a.iou(nb, ob), 3) if ob else '',
            'box_changed_by_user': '否' if (ob and a.iou(nb, ob) > 0.98) else '是',
            'span_y': round(span_y, 2),
        })
    json.dump(rows, open('/tmp/u28b/cmp.json', 'w'), ensure_ascii=False, indent=1)
    print('改动帧', len(rows))
    print('Outside 合计 旧 %d → 新 %d' % (sum(r['outs_old'] for r in rows), sum(r['outs_new'] for r in rows)))
    print('可见点合计 旧 %d → 新 %d' % (sum(r['nvis_old'] for r in rows), sum(r['nvis_new'] for r in rows)))
    print('由标转未标合计 %d | 由未标转标 %d' % (sum(r['to_hidden'] for r in rows), sum(r['to_vis'] for r in rows)))
    print('越界点(仅可见) 旧 %d → 新 %d' % (sum(r['out_old'] for r in rows), sum(r['out_new'] for r in rows)))
    print('框被改过的帧 %d / %d' % (sum(1 for r in rows if r['box_changed_by_user'] == '是'), len(rows)))
    print('点跨度/框高 >1.2 的帧 %d | 中位 %.2f' % (
        sum(1 for r in rows if r['span_y'] > 1.2), statistics.median([r['span_y'] for r in rows])))
    for r in rows:
        print(f"  {r['idx']:>3} {r['frame'][:12]:<12} out {r['outs_old']:>2}→{r['outs_new']:>2} "
              f"nvis {r['nvis_old']:>2}→{r['nvis_new']:>2} 转隐藏 {r['to_hidden']:>2} "
              f"越界 {r['out_old']:>2}→{r['out_new']:>2} 框改{r['box_changed_by_user']} spanY {r['span_y']:.2f}")


if __name__ == '__main__':
    main()
