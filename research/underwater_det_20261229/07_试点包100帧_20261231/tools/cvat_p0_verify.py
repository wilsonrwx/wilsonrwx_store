#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P0 导入验证：用 CVAT 官方解析库（Datumaro）实际吃一遍 pilot_cvat.xml。

做四件事：
  1 结构自检（按 CVAT for images 1.1 的必需字段逐项查）
  2 用 datumaro 导入（CVAT 服务端用的同一套解析器），比对数量、类别、属性
  3 用 datumaro 再导出成 cvat 格式并重新导入，做一次往返（round-trip）
  4 按解析结果在原图上画框 + 23 点，证明坐标落点正确

用法：
  python3 cvat_p0_verify.py --xml preannot/pilot_cvat.xml --frames frames --out-dir reports
"""
import argparse
import json
import os
import shutil
import tempfile
import xml.etree.ElementTree as ET

KPT23 = ['nose', 'eyeL', 'eyeR', 'earL', 'earR', 'shoL', 'shoR', 'elbL', 'elbR', 'wriL', 'wriR',
         'hipL', 'hipR', 'kneL', 'kneR', 'ankL', 'ankR', 'halluxL', 'halluxR', 'kneeL2', 'kneeR2',
         'bigtoeL', 'bigtoeR']


def strict_check(root, img_dir):
    res, errs, warns = {}, [], []
    if root.tag != 'annotations':
        errs.append(f'根节点应为 annotations，实际 {root.tag}')
    ver = root.findtext('version')
    if ver != '1.1':
        errs.append(f'version 应为 1.1，实际 {ver}')
    labels = {}
    for lb in root.findall('.//meta/task/labels/label'):
        nm = lb.findtext('name')
        labels[nm] = [a.findtext('name') for a in lb.findall('attributes/attribute')]
    res['labels'] = labels
    imgs = root.findall('.//image')
    res['n_images'] = len(imgs)
    n_box = n_pts = 0
    bad = []
    for im in imgs:
        w, h = float(im.get('width')), float(im.get('height'))
        name = im.get('name')
        if img_dir and not os.path.exists(os.path.join(img_dir, name)):
            bad.append(f'缺图 {name}')
        for b in im.findall('box'):
            n_box += 1
            x1, y1, x2, y2 = (float(b.get(k)) for k in ('xtl', 'ytl', 'xbr', 'ybr'))
            if not (0 <= x1 < x2 <= w and 0 <= y1 < y2 <= h):
                bad.append(f'{name} 框越界 {x1:.1f},{y1:.1f},{x2:.1f},{y2:.1f}')
            for at in b.findall('attribute'):
                if at.get('name') not in labels.get(b.get('label'), []):
                    bad.append(f'{name} 框属性 {at.get("name")} 未在 meta 里声明')
            if b.get('label') not in labels:
                bad.append(f'{name} 框标签 {b.get("label")} 未在 meta 里声明')
        for p in im.findall('points'):
            n_pts += 1
            coords = [tuple(map(float, s.split(','))) for s in p.get('points').split(';')]
            if len(coords) != 23:
                bad.append(f'{name} 点数 {len(coords)} ≠ 23')
            for x, y in coords:
                if not (0 <= x <= w and 0 <= y <= h):
                    bad.append(f'{name} 点越界 {x:.1f},{y:.1f}')
                    break
            for at in p.findall('attribute'):
                if at.get('name') not in labels.get(p.get('label'), []):
                    bad.append(f'{name} 点属性 {at.get("name")} 未在 meta 里声明')
    res['n_box'], res['n_points_obj'] = n_box, n_pts
    res['errors'] = errs + bad[:20]
    res['n_error'] = len(errs) + len(bad)
    res['warnings'] = warns
    return res


def datumaro_import(root_dir):
    import datumaro as dm
    ds = dm.Dataset.import_from(root_dir, 'cvat')
    cats = ds.categories()
    out = {'items': len(ds),
           'labels': [(c.name, sorted(c.attributes or [])) for c in cats[dm.AnnotationType.label].items],
           'bbox': 0, 'points_obj': 0, 'n_points_set': {}, 'attrs': {}}
    for it in ds:
        for a in it.annotations:
            if a.type.name == 'bbox':
                out['bbox'] += 1
            elif a.type.name == 'points':
                out['points_obj'] += 1
                out['n_points_set'][len(a.points) // 2] = out['n_points_set'].get(len(a.points) // 2, 0) + 1
            for k in (a.attributes or {}):
                out['attrs'][k] = out['attrs'].get(k, 0) + 1
    return ds, out


def roundtrip(ds, tmp):
    """导出再导入：先带媒体导出，缺图时补拷到 images/ 再读回。"""
    import datumaro as dm
    out = os.path.join(tmp, 'rt')
    os.makedirs(out, exist_ok=True)
    ds.export(out, 'cvat', save_media=True)
    files = sorted(os.listdir(out))
    imgs = os.path.join(out, 'images')
    if not os.path.isdir(imgs):
        src = os.path.join(tmp, 'cvat', 'images')
        imgs = os.path.join(out, 'images')
        os.makedirs(imgs, exist_ok=True)
        for f in os.listdir(src):
            shutil.copy(os.path.join(src, f), os.path.join(imgs, f))
    ds2 = dm.Dataset.import_from(out, 'cvat')
    c2 = {'items': len(ds2), 'bbox': 0, 'points_obj': 0, 'n_points_set': {}, 'attrs': {}}
    for it in ds2:
        for a in it.annotations:
            if a.type.name == 'bbox':
                c2['bbox'] += 1
            elif a.type.name == 'points':
                c2['points_obj'] += 1
                c2['n_points_set'][len(a.points) // 2] = c2['n_points_set'].get(len(a.points) // 2, 0) + 1
            for k in (a.attributes or {}):
                c2['attrs'][k] = c2['attrs'].get(k, 0) + 1
    return c2, files[:8]


def render(xml_path, img_dir, out_dir, picks=3):
    import cv2
    root = ET.parse(xml_path).getroot()
    out = []
    for im in root.findall('.//image')[:picks]:
        p = os.path.join(img_dir, im.get('name'))
        img = cv2.imread(p)
        if img is None:
            continue
        for b in im.findall('box'):
            x1, y1, x2, y2 = (int(float(b.get(k))) for k in ('xtl', 'ytl', 'xbr', 'ybr'))
            cv2.rectangle(img, (x1, y1), (x2, y2), (60, 220, 60), 2)
            cv2.putText(img, 'person ' + dict((a.get('name'), a.text) for a in b.findall('attribute')).get('conf', ''),
                        (x1 + 2, max(12, y1 - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (60, 220, 60), 1)
        for p_obj in im.findall('points'):
            cs = [tuple(map(float, s.split(','))) for s in p_obj.get('points').split(';')]
            for i, (x, y) in enumerate(cs):
                cv2.circle(img, (int(x), int(y)), 2, (40, 200, 255), -1)
                if i < 17:
                    cv2.putText(img, str(i), (int(x) + 3, int(y) - 3),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.32, (40, 200, 255), 1)
        op = os.path.join(out_dir, 'p0_overlay_' + im.get('name').replace('.jpg', '.png'))
        cv2.imwrite(op, img)
        out.append(op)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--xml', required=True)
    ap.add_argument('--frames', required=True)
    ap.add_argument('--out-dir', default='reports')
    ap.add_argument('--picks', type=int, default=3)
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)

    root = ET.parse(a.xml).getroot()
    res = {'xml': a.xml, 'strict': strict_check(root, a.frames)}

    ds = None
    tmp = tempfile.mkdtemp()
    layout = os.path.join(tmp, 'cvat')
    os.makedirs(os.path.join(layout, 'images'), exist_ok=True)
    shutil.copy(a.xml, os.path.join(layout, 'annotations.xml'))
    for f in os.listdir(a.frames):
        shutil.copy(os.path.join(a.frames, f), os.path.join(layout, 'images', f))
    try:
        ds, imp = datumaro_import(layout)
        res['datumaro_import'] = imp
        res['datumaro_ok'] = True
    except Exception as e:
        res['datumaro_ok'] = False
        res['datumaro_error'] = f'{type(e).__name__}: {e}'

    if ds is not None:
        try:
            rt, files = roundtrip(ds, tmp)
            res['roundtrip'] = {'ok': True, 'counts': rt, 'exported_files': files}
        except Exception as e:
            res['roundtrip'] = {'ok': False, 'error': f'{type(e).__name__}: {e}'}

    res['overlays'] = render(a.xml, a.frames, a.out_dir, a.picks)
    json.dump(res, open(os.path.join(a.out_dir, 'p0_verify.json'), 'w'), ensure_ascii=False, indent=2)

    print('=' * 56)
    print('结构自检：', '通过' if res['strict']['n_error'] == 0 else f"{res['strict']['n_error']} 处问题")
    print(f"  images {res['strict']['n_images']} / box {res['strict']['n_box']} / points {res['strict']['n_points_obj']}")
    print('  标签与属性声明：', res['strict']['labels'])
    if res['datumaro_ok']:
        i = res['datumaro_import']
        print('Datumaro 导入（CVAT 官方解析器）：OK')
        print(f"  items {i['items']} / bbox {i['bbox']} / points {i['points_obj']} / 每点集点数 {i['n_points_set']}")
        print(f"  属性计数 {i['attrs']}")
        rt = res.get('roundtrip', {})
        print('  往返导出再导入：', rt.get('counts') if rt.get('ok') else 'FAIL ' + str(rt.get('error')))
    else:
        print('Datumaro 导入失败：', res['datumaro_error'])
    print('叠加图：', [os.path.basename(p) for p in res['overlays']])
    print('报告：', os.path.join(a.out_dir, 'p0_verify.json'))


if __name__ == '__main__':
    main()
