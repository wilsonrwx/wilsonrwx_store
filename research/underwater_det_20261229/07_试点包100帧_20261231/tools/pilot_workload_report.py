#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P1 工时与修正率统计：读计时表 + 预标注索引 + 校验明细，一次算出。

只用标准库。空行（帧文件为空）自动跳过，所以计时表可以先只填一部分。

用法：
  python3 pilot_workload_report.py --timing tools/计时表.csv \\
      --pre preannot/pilot_index.csv \\
      --check reports/p1_check.csv \\
      --out reports/p1_workload.csv --out-summary reports/p1_workload_summary.csv

口径（与手册 P1-4 / P1-5 一致）：
  净工时         = Σ 用时秒 / 3600，不含加载与沟通
  每帧中位       = median(用时秒)，比均值抗极端值
  每框分钟       = Σ 用时秒 / 60 / 有框帧数（空帧不算分母）
  人天           = Σ 用时秒 / 3600 / 6（按 6 小时有效工时折算）
  返工率         = 返工=1 的帧数 / 有计时的帧数
  框删除率       = 动作含"删"的帧数 / 预标注有框帧数
  框重画率       = 动作含"重画"或"改框"的帧数 / 预标注有框帧数
  点修正率       = Σ 改动点数 / (有框帧数 × 23)
"""
import argparse
import csv
import os
import statistics
from collections import Counter, defaultdict

ACT_DEL = ('删', 'del', 'delete')
ACT_BOX = ('重画', '改框', 'redraw', 'box')
ACT_KPT = ('点', 'kpt', 'point')


def to_sec(row):
    if row.get('用时秒'):
        return float(row['用时秒'])
    s, e = (row.get('开始') or '').strip(), (row.get('结束') or '').strip()
    if s and e and ':' in s and ':' in e:
        def m(t):
            hh, mm = t.split(':')[:2]
            return int(hh) * 60 + int(mm)
        d = m(e) - m(s)
        return float(d * 60 if d >= 0 else (d + 1440) * 60)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--timing', required=True)
    ap.add_argument('--pre', required=True)
    ap.add_argument('--check', default='')
    ap.add_argument('--out', default='p1_workload.csv')
    ap.add_argument('--out-summary', default='p1_workload_summary.csv')
    a = ap.parse_args()

    pre = {r['frame']: r for r in csv.DictReader(open(a.pre, encoding='utf-8-sig'))}
    n_box_frames = sum(1 for r in pre.values() if r['has_box'] == '1')

    rows, skipped = [], 0
    for r in csv.DictReader(open(a.timing, encoding='utf-8-sig')):
        f = (r.get('帧文件') or '').strip()
        if not f:
            skipped += 1
            continue
        sec = to_sec(r)
        if sec is None:
            skipped += 1
            continue
        p = pre.get(f, {})
        rows.append({'frame': f, 'sec': sec, 'act': (r.get('动作') or '').strip(),
                     'n_edit': int(r.get('改动点数') or 0), 'rework': int(r.get('返工') or 0),
                     'n_vis': p.get('n_vis23', ''), 'priority': p.get('priority', ''),
                     'bin': ('0' if p.get('n_vis23') == '0' else
                             ('1-5' if p.get('n_vis23', '').isdigit() and int(p['n_vis23']) <= 5 else
                              ('6-11' if p.get('n_vis23', '').isdigit() and int(p['n_vis23']) <= 11 else '12+')))
                     if p else ''})

    if not rows:
        print('计时表里没有有效行（帧文件与用时都为空），先填表再跑。')
        return 1

    tot = sum(r['sec'] for r in rows)
    n = len(rows)
    by_act = defaultdict(list)
    for r in rows:
        by_act[r['act'] or '未填'].append(r['sec'])
    by_bin = defaultdict(list)
    for r in rows:
        by_bin[r['bin']].append(r['sec'])

    n_del = sum(1 for r in rows if any(k in r['act'].lower() for k in ACT_DEL))
    n_redraw = sum(1 for r in rows if any(k in r['act'].lower() for k in ACT_BOX))
    n_kpt_edit = sum(r['n_edit'] for r in rows)
    n_rework = sum(r['rework'] for r in rows)

    summ = [
        ('有效计时帧数', n),
        ('跳过行数（空行/缺用时）', skipped),
        ('净工时(小时)', round(tot / 3600, 2)),
        ('每帧中位(秒)', round(statistics.median(r['sec'] for r in rows), 1)),
        ('每帧均值(秒)', round(tot / n, 1)),
        ('每帧最大(秒)', round(max(r['sec'] for r in rows), 1)),
        ('每框分钟(按预标注有框帧)', round(tot / 60 / max(1, n_box_frames), 2)),
        ('折算人天(6h/人天)', round(tot / 3600 / 6, 2)),
        ('返工率', f"{n_rework / n:.1%}"),
        ('框删除帧数', n_del),
        ('框删除率', f"{n_del / max(1, n_box_frames):.1%}"),
        ('框改/重画帧数', n_redraw),
        ('框改/重画率', f"{n_redraw / max(1, n_box_frames):.1%}"),
        ('改动点数合计', n_kpt_edit),
        ('点修正率', f"{n_kpt_edit / max(1, n_box_frames * 23):.1%}"),
        ('直接可用帧数(未删未改)', sum(1 for r in rows if not any(
            k in r['act'].lower() for k in ACT_DEL + ACT_BOX) and r['n_edit'] == 0)),
        ('直接可用率', f"{sum(1 for r in rows if not any(k in r['act'].lower() for k in ACT_DEL + ACT_BOX) and r['n_edit'] == 0) / n:.1%}"),
    ]
    for b in ('0', '1-5', '6-11', '12+'):
        if by_bin.get(b):
            summ.append((f'{b} 档每帧中位(秒)', round(statistics.median(by_bin[b]), 1)))
    for k, v in sorted(by_act.items(), key=lambda t: -len(t[1])):
        summ.append((f'动作「{k}」帧数/中位秒', f'{len(v)} / {statistics.median(v):.0f}'))

    with open(a.out, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=['frame', 'bin', 'priority', 'n_vis', 'act', 'n_edit', 'rework', 'sec'])
        wr.writeheader()
        wr.writerows(rows)
    with open(a.out_summary, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.writer(f)
        wr.writerow(['item', 'value'])
        wr.writerows(summ)

    print('=' * 56)
    for k, v in summ:
        print(f'  {k}: {v}')
    print('明细 ->', a.out)
    print('汇总 ->', a.out_summary)
    if n < 0.5 * n_box_frames:
        print(f'提示：只填了 {n} 帧计时（预标注有框 {n_box_frames} 帧），样本不足，结论仅供参考。')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
