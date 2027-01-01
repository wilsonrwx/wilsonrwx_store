#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""试点包 V0.02：23 点 → 34 点（2027-01-01）。

从 pilot_kpts133.csv（133 点逐点坐标/分数）重新导出 34 点，不重跑模型。
映射表 MAP 是唯一事实源，索引含义已用实测核过（见下）。

实测依据（2026-12-31，100 帧）：
  · 嘴角侧别：kpt1(左眼) 与 kpt71 在 36/37 帧里落在相反侧 → 71=运动员右嘴角、77=左嘴角
  · 上唇：kpt74 在 kpt80 上方 35/38 帧；且 74 在 71–77 之间 31/38 帧 → 74=上唇、80=下唇
  · 足部：dist(踝15, 19)=13.4 px 远小于 dist(踝15,17)=46.8、18=42.8 → 19=脚跟
          脚跟19→17 中位 40.4 > →18 35.0 → 17=大趾、18=小趾（右脚同理 20=大趾、21=小趾）
  · 手：dist(91, 9)=2.9 px ≈ 0 → 91–111 是左手；dist(112,10)=5.2 → 112–132 是右手
  · 旧包 pilot_kpts133.csv 的 17–22 名称（heelL/heelR/bigtoeL/…）与模型实际顺序不符，本版按模型实际顺序重映射

输出：
  preannot/pilot_cvat.xml          主格式：CVAT skeleton（pose34 + 34 个子标签）
  preannot/pilot_cvat_points.xml   兜底格式：单个 points 对象（34 坐标），import 报错时用
  preannot/pilot_kpts34.csv        34 点逐点：坐标 / 来自 133 的哪个索引 / 状态
  preannot/pilot_index.csv         每帧：n_vis34、框宽、优先级、缺失点数
  preannot/pilot_stats.json        汇总
"""
import csv
import json
import os
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PACK = os.path.join(ROOT, '07_试点包100帧_20261231')
SRC = os.path.join(PACK, 'preannot', 'pilot_kpts133.csv')
OUT_XML = os.path.join(PACK, 'preannot', 'pilot_cvat.xml')
OUT_XML_FLAT = os.path.join(PACK, 'preannot', 'pilot_cvat_points.xml')
OUT_K34 = os.path.join(PACK, 'preannot', 'pilot_kpts34.csv')
OUT_IDX = os.path.join(PACK, 'preannot', 'pilot_index.csv')
OUT_STAT = os.path.join(PACK, 'preannot', 'pilot_stats.json')

SCORE_MIN = 0.30      # 与现网 KPT_SCORE_MIN / DRAW_KPT_MIN 一致
CENTER_R = 0.02       # 不可见点落在框心的半径（按框宽），与校验脚本一致

# 34 点：序号 / 标签名（用户定稿，不得改） / 中文 / 取自 133 的索引（None=133 无此点）
KPT34 = [
    ('left_eye', '左眼', 1),
    ('right_eye', '右眼', 2),
    ('nose', '鼻子', 0),
    ('left_ear', '左耳', 3),
    ('right_ear', '右耳', 4),
    ('left_mouth_corner', '左嘴角', 77),
    ('right_mouth_corner', '右嘴角', 71),
    ('upper_lip', '上嘴唇', 74),
    ('lower_lip', '下嘴唇', 80),
    ('left_shoulder', '左肩膀', 5),
    ('right_shoulder', '右肩膀', 6),
    ('left_elbow', '左手肘', 7),
    ('right_elbow', '右手肘', 8),
    ('left_wrist', '左手腕', 9),
    ('right_wrist', '右手腕', 10),
    ('left_thumb_tip', '左拇指尖', 95),
    ('right_thumb_tip', '右拇指尖', 116),
    ('left_middle_finger_tip', '左中指尖', 103),
    ('right_middle_finger_tip', '右中指尖', 124),
    ('left_pinky_tip', '左小指尖', 111),
    ('right_pinky_tip', '右小指尖', 132),
    ('navel', '肚脐眼', None),
    ('left_hip', '左髋', 11),
    ('right_hip', '右髋', 12),
    ('left_knee', '左膝盖', 13),
    ('right_knee', '右膝盖', 14),
    ('left_ankle', '左脚腕', 15),
    ('right_ankle', '右脚腕', 16),
    ('left_heel', '左脚跟', 19),
    ('right_heel', '右脚跟', 22),
    ('left_big_toe_tip', '左脚拇指尖', 17),
    ('right_big_toe_tip', '右脚拇指尖', 20),
    ('left_small_toe_tip', '左脚小指尖', 18),
    ('right_small_toe_tip', '右脚小指尖', 21),
]
NAMES = [k[0] for k in KPT34]


def load133():
    d = defaultdict(dict)
    for r in csv.DictReader(open(SRC, encoding='utf-8-sig')):
        d[r['frame']][int(r['kpt_id'])] = (float(r['x']), float(r['y']), float(r['score']))
    return d


def load_boxes():
    """框与画幅从旧 XML 取（旧 XML 的框没变，只换点集）。"""
    import xml.etree.ElementTree as ET
    root = ET.parse(os.path.join(PACK, 'preannot', 'pilot_cvat.xml')).getroot()
    out = {}
    for im in root.findall('.//image'):
        bs = []
        for b in im.findall('box'):
            at = {a.get('name'): (a.text or '') for a in b.findall('attribute')}
            bs.append({'x1': float(b.get('xtl')), 'y1': float(b.get('ytl')),
                       'x2': float(b.get('xbr')), 'y2': float(b.get('ybr')),
                       'conf': at.get('conf', '')})
        out[im.get('name')] = {'w': float(im.get('width')), 'h': float(im.get('height')), 'boxes': bs}
    return out


def build_points(k133, box, W, H):
    """按 34 顺序出点：能映射且分数够→真实坐标；否则→框心（CVAT 无法表达空点）。"""
    cx, cy = (box['x1'] + box['x2']) / 2, (box['y1'] + box['y2']) / 2
    pts, missing = [], []
    for name, cn, src in KPT34:
        if src is None:
            pts.append({'name': name, 'cn': cn, 'src': src, 'x': cx, 'y': cy, 'score': 0.0, 'state': 'unmapped'})
            missing.append(name)
            continue
        p = k133.get(src)
        if p is None or p[2] < SCORE_MIN:
            pts.append({'name': name, 'cn': cn, 'src': src, 'x': cx, 'y': cy,
                        'score': p[2] if p else 0.0, 'state': 'low'})
            continue
        x, y = min(max(p[0], 0.0), W), min(max(p[1], 0.0), H)
        pts.append({'name': name, 'cn': cn, 'src': src, 'x': x, 'y': y, 'score': p[2], 'state': 'ok'})
    return pts, missing


def attr(name, default=''):
    return (f'<attribute><name>{name}</name><mutable>True</mutable>'
            f'<input_type>text</input_type><default_value>{default}</default_value></attribute>')


def write_xml(path, images, flat=False):
    o = ['<?xml version="1.0" encoding="utf-8"?>', '<annotations>', '  <version>1.1</version>',
         '  <meta>', '    <task>', '      <id>0</id>',
         f'      <name>UW-DET-PILOT-100-v2-{"flat" if flat else "skeleton"}</name>',
         f'      <size>{len(images)}</size>', '      <mode>annotation</mode>', '      <labels>',
         '        <label>', '          <name>person</name>', '          <attributes>',
         '            ' + attr('conf'), '            ' + attr('priority', 'normal'),
         '          </attributes>', '        </label>',
         '        <label>', '          <name>pose34</name>',
         '          <type>points</type>' if flat else '          <type>skeleton</type>',
         '          <attributes>',
         '            ' + attr('conf_mean'), '            ' + attr('n_vis'),
         '            ' + attr('missing_idx'),
         '          </attributes>']
    if not flat:
        o += ['          <sub_labels>']
        for i, (name, cn, _) in enumerate(KPT34, 1):
            o += ['            <label>', f'              <name>{i}</name>',
                  '              <attributes/>', '            </label>']
        o += ['          </sub_labels>']
    o += ['        </label>', '      </labels>', '    </task>', '  </meta>']

    for i, im in enumerate(images):
        o.append(f'  <image id="{i}" name="{im["name"]}" width="{im["w"]:.0f}" height="{im["h"]:.0f}">')
        if im['box']:
            b = im['box']
            o.append(f'    <box label="person" source="auto" occluded="0" z_order="0" '
                     f'xtl="{b["x1"]:.1f}" ytl="{b["y1"]:.1f}" xbr="{b["x2"]:.1f}" ybr="{b["y2"]:.1f}">')
            o.append(f'      <attribute name="conf">{b["conf"]}</attribute>')
            o.append('      <attribute name="priority">normal</attribute>')
            o.append('    </box>')
        if im['pts']:
            miss = ','.join(str(NAMES.index(m) + 1) for m in im['missing'])
            if flat:
                s = ';'.join(f'{p["x"]:.1f},{p["y"]:.1f}' for p in im['pts'])
                o.append(f'    <points label="pose34" source="auto" occluded="0" z_order="0" points="{s}">')
                o.append(f'      <attribute name="conf_mean">{im["conf_mean"]}</attribute>')
                o.append(f'      <attribute name="n_vis">{im["n_vis"]}</attribute>')
                o.append(f'      <attribute name="missing_idx">{miss}</attribute>')
                o.append('    </points>')
            else:
                o.append('    <skeleton label="pose34" source="auto" z_order="0">')
                for i, p in enumerate(im['pts'], 1):
                    o.append(f'      <points label="{i}" points="{p["x"]:.1f},{p["y"]:.1f}" '
                             f'occluded="0" outside="0" z_order="0"/>')
                o.append(f'      <attribute name="conf_mean">{im["conf_mean"]}</attribute>')
                o.append(f'      <attribute name="n_vis">{im["n_vis"]}</attribute>')
                o.append(f'      <attribute name="missing_idx">{miss}</attribute>')
                o.append('    </skeleton>')
        o.append('  </image>')
    o += ['</annotations>', '']
    open(path, 'w', encoding='utf-8').write('\n'.join(o))


def main():
    k133 = load133()
    boxes = load_boxes()
    images = []
    k34_rows = []
    for name in sorted(boxes):
        info = boxes[name]
        bx = info['boxes'][0] if info['boxes'] else None
        rec = {'name': name, 'w': info['w'], 'h': info['h'], 'box': bx, 'pts': None,
               'missing': [], 'n_vis': 0, 'conf_mean': 0.0}
        if bx:
            pts, miss = build_points(k133[name], bx, info['w'], info['h'])
            vis = [p for p in pts if p['state'] == 'ok']
            rec['pts'], rec['missing'], rec['n_vis'] = pts, miss, len(vis)
            rec['conf_mean'] = round(sum(p['score'] for p in vis) / len(vis), 4) if vis else 0.0
            for i, p in enumerate(pts, 1):
                k34_rows.append([name, i, p['name'], p['cn'],
                                 '' if p['src'] is None else p['src'],
                                 f"{p['x']:.1f}", f"{p['y']:.1f}", f"{p['score']:.4f}", p['state']])
        images.append(rec)

    write_xml(OUT_XML, images, flat=False)
    write_xml(OUT_XML_FLAT, images, flat=True)

    with open(OUT_K34, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.writer(f)
        w.writerow(['frame', 'kpt_id', 'name_en', 'name_cn', 'from_kpt133', 'x', 'y', 'score', 'state'])
        w.writerows(k34_rows)

    idx_rows = []
    for rec in images:
        bx = rec['box']
        if bx:
            bw = bx['x2'] - bx['x1']
            bh = bx['y2'] - bx['y1']
            wn = bw / rec['w']
            asp = bw / bh if bh > 0 else 0
        else:
            wn = asp = 0
        nv = rec['n_vis']
        status = 'empty' if not bx else ('ok' if nv >= 18 else 'bad')
        prio = 'high' if (status != 'ok' or wn < 0.12) else ('low' if (nv >= 26 and wn >= 0.30) else 'normal')
        import re as _re
        _m = _re.search(r'_f(\d+)', rec['name'])
        _si = int(_m.group(1)) if _m else ''
        _t = round(_si / (100.0 / 3), 2) if _si != '' else ''
        idx_rows.append([rec['name'], _si, _t, status, prio, '1' if bx else '0', nv,
                         f'{wn:.4f}', f'{asp:.2f}', (bx['conf'] if bx else ''), len(rec['missing'])])
    with open(OUT_IDX, 'w', newline='', encoding='utf-8-sig') as f:
        w = csv.writer(f)
        w.writerow(['frame', 'src_frame', 't_sec', 'pre_status', 'priority', 'has_box',
                    'n_vis34', 'w_norm', 'aspect', 'box_conf', 'n_missing'])
        w.writerows(idx_rows)

    nv = [r[6] for r in idx_rows if r[5] == '1']
    ts = [float(r[2]) for r in idx_rows if r[2] != '']
    wn = [float(r[7]) for r in idx_rows if r[5] == '1']
    nvs = [int(r[6]) for r in idx_rows if r[5] == '1']
    stat = {
        'version': 'V0.02', 'date': '2027-01-01', 'n_kpt': 34,
        'span_sec': [min(ts), max(ts)] if ts else [0, 0],
        'dist': {'A_远景<0.10': sum(1 for w in wn if w < 0.10),
                 'B_中远0.10-0.18': sum(1 for w in wn if 0.10 <= w < 0.18),
                 'C_中0.18-0.30': sum(1 for w in wn if 0.18 <= w < 0.30),
                 'D_中近0.30-0.45': sum(1 for w in wn if 0.30 <= w < 0.45),
                 'E_近景>0.45': sum(1 for w in wn if w >= 0.45),
                 'X_空标注': sum(1 for r in idx_rows if r[5] == '0')},
        'state': {'S1_正常': sum(1 for v in nvs if v >= 18),
                  'S2_部分遮挡': sum(1 for v in nvs if 8 <= v <= 17),
                  'S3_严重': sum(1 for v in nvs if 1 <= v <= 7),
                  'X_空标注': sum(1 for v in nvs if v == 0)},
        'n_vis34_mean': round(sum(nvs) / len(nvs), 2) if nvs else 0,
        'n_vis23_mean': round(sum(nvs) / len(nvs), 2) if nvs else 0,
        'frames': len(images),
        'frames_with_box': len(nv),
        'frames_empty': sum(1 for r in idx_rows if r[5] == '0'),
        'n_vis34_mean': round(sum(nv) / len(nv), 2) if nv else 0,
        'n_vis34_median': sorted(nv)[len(nv) // 2] if nv else 0,
        'dist': {'0': sum(1 for x in nv if x == 0),
                 '1-7': sum(1 for x in nv if 1 <= x <= 7),
                 '8-17': sum(1 for x in nv if 8 <= x <= 17),
                 '18+': sum(1 for x in nv if x >= 18)},
        'unmapped_points': [m for m in NAMES if [k for k in KPT34 if k[0] == m][0][2] is None],
        'priority': dict(Counter(r[4] for r in idx_rows)),
        'pre_status': dict(Counter(r[3] for r in idx_rows)),
        'score_min': SCORE_MIN,
    }
    json.dump(stat, open(OUT_STAT, 'w'), ensure_ascii=False, indent=2)
    print(f'34 点包已生成：{len(images)} 帧 / 有框 {len(nv)} / 空 {stat["frames_empty"]}')
    print(f'  n_vis34 均值 {stat["n_vis34_mean"]}  中位 {stat["n_vis34_median"]}  分布 {stat["dist"]}')
    print(f'  优先级 {stat["priority"]}')
    print(f'  133 带不出的点：{stat["unmapped_points"]}')
    print('  输出：', os.path.basename(OUT_XML), '/', os.path.basename(OUT_XML_FLAT), '/',
          os.path.basename(OUT_K34), '/', os.path.basename(OUT_IDX))


if __name__ == '__main__':
    main()
