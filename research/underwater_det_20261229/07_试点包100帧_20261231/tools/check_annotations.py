#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""标注校验脚本（试点包 V0.02 · 34 点版）。只用标准库。

点集：34 点，顺序与名称见 KPT34（用户定稿，不得改名改序）。
左右按运动员自身视角判定，不按画面左右。

用法：
  python3 check_annotations.py --xml ../preannot/pilot_cvat.xml --frames ../frames
  python3 check_annotations.py --xml 标注_v1.xml --ref ../preannot/pilot_cvat.xml
  python3 check_annotations.py --xml 甲.xml --other 乙.xml      # 双标一致性
  python3 check_annotations.py --xml a.xml --frames ../frames --out ../reports/r.csv

判据（E=必须改，W=待确认）：
  E_IMG_MISSING   XML 引用的图不存在
  E_IMG_NO_ANNOT  frames 有的图 XML 里没有（漏交整帧）
  E_BOX_OOB       框越界（>1 px）
  E_BOX_ASPECT    框长宽比 w/h <0.7 或 >4
  E_BOX_TINY      框宽 <3% 画幅
  E_KPT_COUNT     关键点数 ≠ 34
  E_KPT_NO_BOX    有点没框
  E_KPT_OUT       可见点落在框外（外扩 12%）
  E_KPT_CLUSTER   可见点挤在一处（包围盒 <12% 框宽 × 12% 框高）
  E_DUP_BOX       同帧两框 IoU>0.6 或包含比>0.85
  W_EMPTY_FRAME   整帧无标注
  W_KPT_FEW       可见点 <8（34 点里不到 8 个，骨架画不出）
  W_MISS_BOX      预标注有框（conf≥0.35）而本文件无对应
  W_EXTRA_BOX     本文件有框而预标注无对应
  W_BOX_SMALL     框宽 / 预标注框宽 <0.85
  W_BOX_SHIFT     与预标注框 0.3≤IoU<0.6
  W_NAVEL_MISSING 可见点≥18 但 navel 仍在框心——大概率漏标肚脐（133 没有这个点，必须人工补）
"""
import argparse
import csv
import os
import xml.etree.ElementTree as ET

PAD = 0.12
EXCLUDE_R = 0.02
N_KPT = 34
NAVEL_NAME = 'navel'

KPT34 = ['left_eye', 'right_eye', 'nose', 'left_ear', 'right_ear', 'left_mouth_corner',
         'right_mouth_corner', 'upper_lip', 'lower_lip', 'left_shoulder', 'right_shoulder',
         'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist', 'left_thumb_tip',
         'right_thumb_tip', 'left_middle_finger_tip', 'right_middle_finger_tip',
         'left_pinky_tip', 'right_pinky_tip', 'navel', 'left_hip', 'right_hip', 'left_knee',
         'right_knee', 'left_ankle', 'right_ankle', 'left_heel', 'right_heel',
         'left_big_toe_tip', 'right_big_toe_tip', 'left_small_toe_tip', 'right_small_toe_tip']
# 主路径：子标签用英文名（现行标准）。数字名 "1".."34" 仅作兼容，供旧 job 回读，不再作为主路径。
LABELS = [str(i) for i in range(1, len(KPT34) + 1)]
IDX = {n: i for i, n in enumerate(KPT34)}
IDX.update({str(i + 1): i for i in range(len(KPT34))})   # 数字名 → 同一序号
ALIAS = {str(i + 1): KPT34[i] for i in range(len(KPT34))}
NAVEL_IDX = IDX[NAVEL_NAME]


def parse_xml(path, img_dir=None):
    """兼容两种写法：单个 <points>（34 坐标）与 <skeleton> 下 34 个子 <points>。"""
    root = ET.parse(path).getroot()
    data = {}
    for im in root.findall('image'):
        name = im.get('name')
        w, h = float(im.get('width')), float(im.get('height'))
        boxes, pts = [], []
        for b in im.findall('box'):
            at = {a.get('name'): (a.text or '') for a in b.findall('attribute')}
            boxes.append({'x1': float(b.get('xtl')), 'y1': float(b.get('ytl')),
                          'x2': float(b.get('xbr')), 'y2': float(b.get('ybr')),
                          'label': b.get('label'), 'conf': at.get('conf', ''),
                          'priority': at.get('priority', '')})
        for p in im.findall('points'):
            raw = (p.get('points') or '').strip()
            cs = [tuple(map(float, s.split(','))) for s in raw.split(';')] if raw else []
            at = {a.get('name'): (a.text or '') for a in p.findall('attribute')}
            pts.append({'coords': cs, 'labels': None, 'label': p.get('label'),
                        'conf_mean': at.get('conf_mean', ''), 'n_vis': at.get('n_vis', '')})
        for sk in im.findall('skeleton'):
            at = {a.get('name'): (a.text or '') for a in sk.findall('attribute')}
            cs = [(0.0, 0.0)] * N_KPT
            lab = [None] * N_KPT
            got = 0
            n_out = 0
            for cp in sk.findall('points'):
                nm = cp.get('label')
                raw = (cp.get('points') or '').strip()
                if nm in IDX and raw:
                    x, y = raw.split(',')[:2]
                    cs[IDX[nm]] = (float(x), float(y))
                    lab[IDX[nm]] = nm
                    got += 1
                    # CVAT 的 Outside / Occluded 点：坐标仍在原处，但语义是"没标"。
                    # 归到框心，让既有的框心口径把它判成不可见（与人工留空同义）。
                    if cp.get('outside') == '1' or cp.get('occluded') == '1':
                        if boxes:
                            b0 = boxes[0]
                            cs[IDX[nm]] = ((b0['x1'] + b0['x2']) / 2, (b0['y1'] + b0['y2']) / 2)
                        n_out += 1
            pts.append({'coords': cs, 'labels': lab, 'label': sk.get('label'),
                        'conf_mean': at.get('conf_mean', ''), 'n_vis': at.get('n_vis', ''),
                        'n_sub': got, 'n_outside': n_out})
        data[name] = {'w': w, 'h': h, 'boxes': boxes, 'pts': pts,
                      'file_exists': (os.path.exists(os.path.join(img_dir, name)) if img_dir else None)}
    return data


def iou(a, b):
    ix = max(0.0, min(a['x2'], b['x2']) - max(a['x1'], b['x1']))
    iy = max(0.0, min(a['y2'], b['y2']) - max(a['y1'], b['y1']))
    inter = ix * iy
    ua = (a['x2'] - a['x1']) * (a['y2'] - a['y1']) + (b['x2'] - b['x1']) * (b['y2'] - b['y1']) - inter
    return (inter / ua if ua > 0 else 0.0), inter


def box_of_points(coords):
    return {'x1': min(c[0] for c in coords), 'y1': min(c[1] for c in coords),
            'x2': max(c[0] for c in coords), 'y2': max(c[1] for c in coords)}


def visible_mask(coords, box, r=EXCLUDE_R):
    if not coords or box is None:
        return [True] * len(coords)
    bw, bh = box['x2'] - box['x1'], box['y2'] - box['y1']
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    tol = r * max(bw, bh)
    return [not (abs(c[0] - cx) <= tol and abs(c[1] - cy) <= tol) for c in coords]


def best_box(boxes, coords):
    best, bestn = None, -1
    for b in boxes:
        bw, bh = b['x2'] - b['x1'], b['y2'] - b['y1']
        n = sum(1 for c in coords
                if b['x1'] - PAD * bw <= c[0] <= b['x2'] + PAD * bw
                and b['y1'] - PAD * bh <= c[1] <= b['y2'] + PAD * bh)
        if n > bestn:
            best, bestn = b, n
    return best


def check_one(name, im, ref=None):
    issues = []
    W, H = im['w'], im['h']
    boxes, pts = im['boxes'], im['pts']
    if im['file_exists'] is False:
        issues.append(('E_IMG_MISSING', 'error', f'frames/ 下没有 {name}'))
    if not boxes and not pts:
        issues.append(('W_EMPTY_FRAME', 'warn', '整帧无框无点，需确认是真无人还是漏标'))

    for bi, b in enumerate(boxes, 1):
        bw, bh = b['x2'] - b['x1'], b['y2'] - b['y1']
        if b['x1'] < -1 or b['y1'] < -1 or b['x2'] > W + 1 or b['y2'] > H + 1:
            issues.append(('E_BOX_OOB', 'error',
                           f'框{bi} 越界 x[{b["x1"]:.0f},{b["x2"]:.0f}] y[{b["y1"]:.0f},{b["y2"]:.0f}] '
                           f'画面{W:.0f}×{H:.0f}'))
        if bh > 0 and (bw / bh < 0.7 or bw / bh > 4):
            issues.append(('E_BOX_ASPECT', 'error', f'框{bi} 长宽比 {bw / max(bh, 1e-6):.2f} 越界(0.7–4)'))
        if bw < 0.03 * W:
            issues.append(('E_BOX_TINY', 'error', f'框{bi} 宽 {bw:.0f}px < 3% 画幅'))

    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            v, inter = iou(boxes[i], boxes[j])
            a1 = (boxes[i]['x2'] - boxes[i]['x1']) * (boxes[i]['y2'] - boxes[i]['y1'])
            a2 = (boxes[j]['x2'] - boxes[j]['x1']) * (boxes[j]['y2'] - boxes[j]['y1'])
            contain = inter / min(a1, a2) if min(a1, a2) > 0 else 0
            if v > 0.6 or contain > 0.85:
                issues.append(('E_DUP_BOX', 'error', f'框{i + 1}与框{j + 1} IoU={v:.2f} 包含比={contain:.2f}'))

    for pi, p in enumerate(pts, 1):
        coords = p['coords']
        if len(coords) != N_KPT:
            issues.append(('E_KPT_COUNT', 'error', f'点集{pi} 有 {len(coords)} 个点，应为 {N_KPT}'))
            continue
        if 'n_sub' in p and p['n_sub'] != N_KPT:
            issues.append(('E_KPT_COUNT', 'error',
                           f'skeleton 只解析出 {p["n_sub"]}/{N_KPT} 个子点（子标签名对不上会被静默丢）'))
        if not boxes:
            issues.append(('E_KPT_NO_BOX', 'error', f'点集{pi} 没有对应的人体框'))
            continue
        b = best_box(boxes, coords)
        bw, bh = b['x2'] - b['x1'], b['y2'] - b['y1']
        mask = visible_mask(coords, b)
        out = [c for c, m in zip(coords, mask) if m and not (
            b['x1'] - PAD * bw <= c[0] <= b['x2'] + PAD * bw
            and b['y1'] - PAD * bh <= c[1] <= b['y2'] + PAD * bh)]
        if out:
            issues.append(('E_KPT_OUT', 'error', f'点集{pi} 有 {len(out)} 个点落在框外(外扩{PAD:.0%})'))
        nvis = sum(mask)
        if nvis < 8:
            issues.append(('W_KPT_FEW', 'warn', f'点集{pi} 可见点仅 {nvis} 个（<8 画不出骨架）'))
        vis = [c for c, m in zip(coords, mask) if m]
        if len(vis) >= 3:
            pb = box_of_points(vis)
            if (pb['x2'] - pb['x1']) < 0.12 * bw and (pb['y2'] - pb['y1']) < 0.12 * bh:
                issues.append(('E_KPT_CLUSTER', 'error',
                               f'点集{pi} 可见点挤在 {(pb["x2"] - pb["x1"]):.0f}×{(pb["y2"] - pb["y1"]):.0f} px 内'))
        if nvis >= 18 and not mask[NAVEL_IDX]:
            issues.append(('W_NAVEL_MISSING', 'warn',
                           f'可见点 {nvis} 个但 navel 仍在框心——133 带不出肚脐，必须人工补'))

    if ref:
        rb = ref['boxes']
        for b in rb:
            cand = max([iou(b, x)[0] for x in boxes] or [0.0])
            conf = float(b['conf']) if b['conf'] not in ('', None) else 1.0
            if cand < 0.3 and conf >= 0.35:
                issues.append(('W_MISS_BOX', 'warn', f'预标注框(conf={conf:.2f}) 在标注里无对应，疑似漏标'))
        for x in boxes:
            if not rb:
                break
            best = max(iou(x, b)[0] for b in rb)
            if best < 0.3:
                issues.append(('W_EXTRA_BOX', 'warn', '标注框在预标注里无对应，确认是否真检出'))
            elif best < 0.6:
                issues.append(('W_BOX_SHIFT', 'warn', f'与预标注框 IoU={best:.2f}，位置差异大'))
            else:
                b0 = max(rb, key=lambda b: iou(x, b)[0])
                rw = b0['x2'] - b0['x1']
                if rw > 0 and (x['x2'] - x['x1']) / rw < 0.85:
                    issues.append(('W_BOX_SMALL', 'warn',
                                   f'框宽为预标注的 {(x["x2"] - x["x1"]) / rw:.0%}，疑似只框躯干'))
    return issues


def dual_compare(A, B):
    """双标一致性。点距分两列：全 34 点（会被框心空点稀释）与只算两人都判可见的点（真口径）。"""
    rows = []
    for name in sorted(set(A) & set(B)):
        a, b = A[name], B[name]
        if not a['boxes'] or not b['boxes']:
            continue
        best = max(((iou(x, y)[0], x, y) for x in a['boxes'] for y in b['boxes']), key=lambda t: t[0])
        v, ba, bb = best
        d = dv = ''
        nvis = 0
        if a['pts'] and b['pts'] and len(a['pts'][0]['coords']) == len(b['pts'][0]['coords']):
            diag = ((ba['x2'] - ba['x1']) ** 2 + (ba['y2'] - ba['y1']) ** 2) ** 0.5
            pa, pb = a['pts'][0]['coords'], b['pts'][0]['coords']
            ds = [((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2) ** 0.5 / diag for p, q in zip(pa, pb)]
            d = sum(ds) / len(ds)
            ma, mb = visible_mask(pa, ba), visible_mask(pb, bb)
            keep = [k for k in range(len(pa)) if ma[k] and mb[k]]
            nvis = len(keep)
            if keep:
                dv = sum(ds[k] for k in keep) / len(keep)
        rows.append({'frame': name, 'box_iou': round(v, 3),
                     'kpt_dist_norm': round(d, 4) if d != '' else '',
                     'kpt_dist_vis': round(dv, 4) if dv != '' else '', 'n_vis_pair': nvis})
    return rows


ALL_CHECKS = ['E_IMG_MISSING', 'E_IMG_NO_ANNOT', 'E_BOX_OOB', 'E_BOX_ASPECT', 'E_BOX_TINY',
              'E_KPT_COUNT', 'E_KPT_NO_BOX', 'E_KPT_OUT', 'E_KPT_CLUSTER', 'E_DUP_BOX',
              'W_EMPTY_FRAME', 'W_KPT_FEW', 'W_NAVEL_MISSING', 'W_MISS_BOX', 'W_EXTRA_BOX',
              'W_BOX_SMALL', 'W_BOX_SHIFT']


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--ref', default='')
    ap.add_argument('--other', default='')
    ap.add_argument('--frames', default='')
    ap.add_argument('--out', default='check_report.csv')
    ap.add_argument('--out-summary', default='check_summary.csv')
    args = ap.parse_args()

    A = parse_xml(args.xml, args.frames or None)
    R = parse_xml(args.ref, args.frames or None) if args.ref else None

    rows, per_frame = [], {}
    for name in sorted(A):
        iss = check_one(name, A[name], R.get(name) if R else None)
        per_frame[name] = iss
        for cid, sev, detail in iss:
            rows.append({'frame': name, 'check': cid, 'severity': sev, 'detail': detail})

    if args.frames:
        on_disk = {f for f in os.listdir(args.frames) if f.lower().endswith(('.jpg', '.jpeg', '.png'))}
        for f in sorted(on_disk - set(A)):
            rows.append({'frame': f, 'check': 'E_IMG_NO_ANNOT', 'severity': 'error', 'detail': 'XML 里没有这一帧'})
            per_frame.setdefault(f, []).append(('E_IMG_NO_ANNOT', 'error', 'XML 里没有这一帧'))

    with open(args.out, 'w', newline='', encoding='utf-8-sig') as f:
        wr = csv.DictWriter(f, fieldnames=['frame', 'check', 'severity', 'detail'])
        wr.writeheader()
        wr.writerows(rows)

    cnt = {}
    for r in rows:
        cnt[r['check']] = cnt.get(r['check'], 0) + 1
    n_err_frames = sum(1 for v in per_frame.values() if any(s == 'error' for _, s, _ in v))
    n_clean = sum(1 for v in per_frame.values() if not v)
    total = len(per_frame)
    summ = [['item', 'value'],
            ['帧数', total],
            ['无任何问题帧数', n_clean],
            ['总通过率(无 E/W)', f'{n_clean / total:.1%}' if total else '—'],
            ['有 E 级错误帧数', n_err_frames],
            ['E 级通过率', f'{(total - n_err_frames) / total:.1%}' if total else '—'],
            ['问题条目总数', len(rows)]]
    for c in ALL_CHECKS:
        summ.append([c, cnt.get(c, 0)])
    with open(args.out_summary, 'w', newline='', encoding='utf-8-sig') as f:
        csv.writer(f).writerows(summ)

    print(f'帧数 {total}｜无问题 {n_clean}（{n_clean / total:.1%}）｜'
          f'E 级 {n_err_frames} 帧（E 通过率 {(total - n_err_frames) / total:.1%}）｜'
          f'仅 W {sum(1 for v in per_frame.values() if v and not any(s == "error" for _, s, _ in v))} 帧｜'
          f'条目 {len(rows)}')
    for c in ALL_CHECKS:
        if cnt.get(c):
            print(f'  {c:16s}{cnt[c]}')

    if args.other:
        dual = dual_compare(A, parse_xml(args.other, args.frames or None))
        p = os.path.join(os.path.dirname(args.out) or '.', 'dual_agreement.csv')
        with open(p, 'w', newline='', encoding='utf-8-sig') as f:
            wr = csv.DictWriter(f, fieldnames=list(dual[0].keys()) if dual else ['frame'])
            wr.writeheader()
            wr.writerows(dual)
        if dual:
            def q(vals, r):
                s = sorted(vals)
                return s[min(len(s) - 1, int(len(s) * r))]
            ious = [d['box_iou'] for d in dual]
            dv = [d['kpt_dist_vis'] for d in dual if d['kpt_dist_vis'] != '']
            print(f'双标：匹配帧 {len(dual)}｜框 IoU 中位 {q(ious, .5):.3f}、P10 {q(ious, .1):.3f}')
            if dv:
                print(f'      可见点距中位 {q(dv, .5):.4f}、P90 {q(dv, .9):.4f}｜明细 {p}')
            if (n := sum(1 for d in dual if d['box_iou'] < 0.65)):
                print(f'      注意：{n} 帧 IoU<0.65，需人工裁决')


if __name__ == '__main__':
    main()
