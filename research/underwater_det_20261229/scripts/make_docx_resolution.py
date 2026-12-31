#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《分辨率路线评估》docx：分块检测 × 姿态输入分辨率。

所有指标从逐帧 CSV 现算（CSV 先于 JSON 落盘，抗中断）。
"""
import csv
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, h1, h2, bullet, table, caption  # noqa: E402

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, Cm

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ABL = '/home/trae/uw_ablation/abl'
OUT = os.path.join(ROOT, '05_分辨率路线评估_V0.02_20261231_草案.docx')
BODY, HEAD = '宋体', '微软雅黑'
BODY_W = 0.56          # 人体横向占画幅（实测）
BODY_M = 2.0           # 身长（估）
SRC_W = 1280

GROUPS = [
    ('base_p192', '整帧640/姿态192（基线）'),
    ('tile2x2_p192', '2×2 分块/姿态192'),
    ('tile1x2_p192', '1×2 分块/姿态192'),
    ('base_p384', '整帧640/姿态384'),
    ('tile2x2_p384', '2×2 分块/姿态384'),
    ('tile1x2_p384', '1×2 分块/姿态384'),
]


def stats(tag):
    p = os.path.join(ABL, f'res_{tag}.csv')
    if not os.path.exists(p):
        return None
    rows = list(csv.DictReader(open(p, encoding='utf-8-sig')))
    n = len(rows)
    shown = [r for r in rows if r['show'] == '1']
    wl = [float(r['w_norm']) for r in shown if r['w_norm'] != '']
    asp = [float(r['aspect']) for r in shown if r['aspect'] != '']
    outl = set()
    op = os.path.join(ABL, 'ref_outliers.json')
    if os.path.exists(op):
        outl = set(json.load(open(op)))
    d = {
        'n': n,
        'box_rate': len(shown) / n,
        'w_median': statistics.median(wl) if wl else 0,
        'w_cov': statistics.median(wl) / BODY_W if wl else 0,
        'abnormal': sum(1 for a in asp if a < 0.7 or a > 4) / len(asp) if asp else 0,
        'pts': statistics.fmean([int(r['n_valid']) for r in shown]) if shown else 0,
        'skel': sum(int(r['skel']) for r in rows) / n,
        'right': sum(1 for r in rows if r['show'] == '1' and r['skel'] == '1' and r['bad'] == '0') / n,
        'wrong': sum(1 for r in rows if r['show'] == '1' and r['skel'] == '1' and r['bad'] == '1'),
        'fp': sum(1 for i, r in enumerate(rows) if i in outl and r['show'] == '1'),
        'det_ms': statistics.fmean([float(r['det_ms']) for r in rows]),
        'pose_ms': statistics.fmean([float(r['pose_ms']) for r in rows]),
        'det_passes': statistics.fmean([float(r['det_passes']) for r in rows]),
        'pose_passes': statistics.fmean([float(r['pose_passes']) for r in rows]),
    }
    d['total'] = d['det_ms'] + d['pose_ms']
    return d


# px/m 几何推算：(块宽, 块高) → 640 letterbox 的缩放；身体不截断时的像素/米，以及被块宽截断后的上限
PX = {
    'base': dict(tile='整帧 1280×720', scale=0.5, full=358, capped=358, note='无截断'),
    'tile2x2': dict(tile='640×360 ×4', scale=1.0, full=717, capped=640, note='块宽 640 截断'),
    'tile1x2': dict(tile='640×720 ×2', scale=640 / 720, full=637, capped=569, note='块宽 640×0.889 截断'),
}


def pxm(tag):
    k = 'base' if tag.startswith('base') else ('tile2x2' if '2x2' in tag else 'tile1x2')
    v = PX[k]
    return v, v['full'] / BODY_M, v['capped'] / BODY_M


def build():
    D = {t: stats(t) for t, _ in GROUPS}
    have = [t for t, _ in GROUPS if D[t]]
    b = D['base_p192']

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.1), Cm(2.0)
    s.left_margin, s.right_margin = Cm(2.2), Cm(2.2)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    para(doc, '分辨率路线评估：分块检测 × 姿态输入', size=21, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, 'V0.02 · 草案 · 2026-12-31 · 720p 副本 623 帧 + 4K 原片 623 帧复测', size=10.5,
         align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)
    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-RES-001'],
        ['版本 / 状态', 'V0.02 / 草案（V0.01→V0.02：改用 4K 实测替换"上界推演"，结论不变）'],
        ['日期', '2026-12-30'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['素材', '本文字面数字来自 1280×720 压缩副本（1.93 Mbps）；第 2 节另附 4K 原片（3840×2160 / 118.42 Mbps）623 帧复测'],
        ['组别', '整帧/2×2 分块/1×2 分块 × 姿态 192×256/384×288，共 6 组'],
        ['口径', '识别率优先，耗时不设否决线，只报倍数与"慢在哪一级"'],
        ['边界', '未改 sports_demo、未发版、未训练权重；本文数字为 1.93 Mbps 副本口径，4K 原片复测见 08 号文（结论同向）'],
    ], [3.2, 13.2], size=9.2)

    # 1 结论
    h1(doc, '1 结论')
    t22 = D.get('tile2x2_p192')
    t12 = D.get('tile1x2_p192')
    para(doc, '直接判负：分块检测这条路在这条片子上是负收益，不是"略差"，是"把问题换了个地方"。'
              '2×2 分块把出框率从 '
              f'{b["box_rate"]:.1%} 抬到 {t22["box_rate"]:.1%}，但框宽中位从 {b["w_median"]:.3f} 掉到 '
              f'{t22["w_median"]:.3f}、覆盖率从 {b["w_cov"]:.0%} 掉到 {t22["w_cov"]:.0%}，'
              f'可用点数从 {b["pts"]:.2f} 掉到 {t22["pts"]:.2f}，画对率从 {b["right"]:.1%} 掉到 {t22["right"]:.1%}。'
              '换句话说：人确实"变大"了，但每次只变大半个——块边界把泳者切开了。')

    h2(doc, '1.1 被问的两件事，直接回答')
    q2 = (f'2×2 合计 {t22["total"] / b["total"]:.1f} 倍（检测 {t22["det_ms"] / b["det_ms"]:.1f} 倍、姿态 '
          f'{t22["pose_ms"] / b["pose_ms"]:.2f} 倍），1×2 合计 {t12["total"] / b["total"]:.1f} 倍'
          f'（检测 {t12["det_ms"] / b["det_ms"]:.1f} 倍）。慢的那一级是检测：分块 = 一帧跑 N 个块的完整级联。'
          if t12 else
          f'2×2 合计 {t22["total"] / b["total"]:.1f} 倍，慢在检测（{t22["det_ms"] / b["det_ms"]:.1f} 倍）。')
    table(doc, ['问题', '回答'], [
        ['分块有没有把"泳者身上的有效像素"提上去（px/m）？',
         '块内密度提上去了：179 → 320 px/m（1.79×，2×2）、179 → 284 px/m（1.59×，1×2）。'
         '但泳者横向跨 1.12 个块，永远被切断，所以"整个人在同一帧里的有效像素"反而降了——'
         f'框宽中位 {b["w_median"]:.3f} → {t22["w_median"]:.3f}，覆盖率 {b["w_cov"]:.0%} → {t22["w_cov"]:.0%}。'
         '结论：像素密度上升，有效信息下降。'],
        ['叠加之后总耗时多少倍，慢在哪一级？',
         q2 + '本轮按新口径不设否决线，耗时只作代价说明。'],
    ], [5.2, 11.3], size=8.4)
    caption(doc, '表 0 两个问题的直答；数字同表 1、表 2、表 3。')

    h2(doc, '1.2 为什么是这个结果')
    bullet(doc, f'泳者横向跨度 {BODY_W:.2f} 画幅，而切开后每块宽只有 {0.5:.1f} 画幅：'
                f'{BODY_W:.2f} ÷ 0.5 = {BODY_W / 0.5:.2f} 块。只要块宽小于身体宽度，切多少块都会被切断，'
                '这是几何事实，不是调参能解决的。')
    bullet(doc, 'px/m 确实上去了（179 → 320 px/m），但那是"块内可见部分"的密度，不是"整条人"的可辨识度。'
                '框覆盖率和可用点数同时下降，说明提升的像素没落在同一个目标上。')
    bullet(doc, f'耗时按新口径只作说明：2×2 是基线的 {t22["total"] / b["total"]:.1f} 倍'
                f'（检测 {t22["det_ms"] / b["det_ms"]:.1f} 倍、姿态 {t22["pose_ms"] / b["pose_ms"]:.2f} 倍），'
                '慢在检测这一级——4 个块各跑一遍级联。这条不做否决，因为它在识别率上就已经输了。')

    # 2 口径
    h1(doc, '2 评估口径与"4K 切块"的等价性')
    para(doc, '分析用的是这条片子的 1280×720 转码副本（原片 4K / 118.42 Mbps，见 08 号文）。'
              '真实 4K（3840×2160）切 2×2 后每块 1920×1080，缩进 640 后内容区仍是 640×360；'
              '本实验在 720p 上直接切 2×2，每块 640×360 原生像素进 640，内容区同样是 640×360。'
              '两者几何尺度完全一致，差别只在像素质量：4K 版是 3:1 平均降采样，本实验是 1:1 原生像素。')
    para(doc, '【V0.02 更正，已被 4K 实测替换】V0.01 此处写"本节数字是 4K 切块的上界，真 4K 只会更糊，不必再跑 4K"，'
              '该推理是错的。4K 原片（3840×2160 / 118.42 Mbps / 623 帧 @33fps）实测：整帧画对 38.20%、'
              '2×2 分块 9.47%、1×2 分块 26.00%——分块在 4K 上仍是明确负收益（−28.7 / −12.2 pp），'
              '但整体比 720p 副本高约 10 pp。归因实验（同一批 4K 帧无损降到 720p 再跑，画对 38.04%）表明：'
              '这 10 pp 全部来自压缩，分辨率本身零增益。所以（1）本文"几何等价"的结论成立；'
              '（2）"更糊所以更差"的机制说反了——4K 更清楚，分块反而更碎（框宽 0.343 → 0.202）；'
              '（3）本文其余数字不需修改，但必须记住它们都是 1.93 Mbps 副本口径，比干净素材低估约 10 pp。'
              '详见 08 号文。')
    para(doc, '其余口径与上一轮完全一致：同一批 623 帧、同一检测模型（yolov8n-pose 640）、同一套级联'
              '（0.35 / 兜底 0.22 / 旋转复核 / NMS 0.45）、同一姿态链路（翻转 TTA 两遍、按 flip_indices 换回后'
              '置信度加权平均）、同一判定（可用点 ≥6 且 17 点均置信度 ≥0.22；画对 = 出图且框不合格判据未命中）。'
              '唯一新增的是分块后跨块全局 NMS（IoU 0.45 或包含比 0.8 去重，最多保留 6 框）。'
              '姿态 192 组用 RTMPose-m wholebody 133 点，384 组用 rtmpose-l 384×288 ——'
              '这不是纯输入分辨率对照，5 节会单独交代口径偏差。'
              '所有耗时在同一次空载串行批里测得（5 线程 CPU / ONNX Runtime），六组都现场跑检测、检测会话关自旋'
              '（原因见 6.1），不并行，避免争核污染。')

    # 3 主表
    h1(doc, '3 六组对照')
    rows = []
    for t, label in GROUPS:
        d = D[t]
        if not d:
            rows.append([label, '未跑', '—', '—', '—', '—', '—', '—', '—', '—', '—', '—'])
            continue
        rows.append([label, f'{d["box_rate"]:.1%}', f'{d["w_median"]:.3f}', f'{d["w_cov"]:.0%}',
                     f'{d["abnormal"]:.1%}', f'{d["pts"]:.2f}', f'{d["skel"]:.1%}', f'{d["right"]:.1%}',
                     str(d['wrong']), str(d['fp']), f'{d["det_ms"]:.0f}+{d["pose_ms"]:.0f}', f'{d["total"]:.0f}'])
    table(doc, ['组', '出框', '框宽', '覆盖', '异常', '点数', '出图', '画对', '画错', '误检', '检测+姿态', '合计'],
          rows, [3.15, 1.15, 1.15, 1.15, 1.15, 1.05, 1.2, 1.25, 1.0, 1.0, 1.55, 1.0], size=7.0,
          center=[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], hl=(0,))
    caption(doc, '表 1 六组对照。出框=出框率；框宽=框宽中位；覆盖=框宽÷体宽 0.56；异常=长宽比越界占比；'
                 '点数=每帧可用点均值；出图=出图率；画对=出图且非不合格帧；画错/误检=帧数（同一把尺）；检测+姿态=单帧均值 ms。')

    # 4 px/m
    h1(doc, '4 分块到底有没有把"泳者身上的有效像素"提上去')
    para(doc, '按 px/m 折算（身长按 2 m 估，体宽按实测 0.56 画幅）：')
    rows = []
    for k, label in [('base', '整帧 640（基线）'), ('tile2x2', '2×2 分块'), ('tile1x2', '1×2 纵向分块')]:
        v = PX[k]
        rows.append([label, v['tile'], f'{v["scale"]:.3f}', f'{v["full"]}', f'{v["full"] / BODY_M:.0f}',
                     f'{v["capped"]}', f'{v["capped"] / BODY_M:.0f}', v['note']])
    table(doc, ['方案', '每块尺寸', '缩放', '不截断时身体像素', 'px/m（理论）', '截断后上限', 'px/m（实际）', '说明'],
          rows, [2.8, 2.4, 1.2, 2.4, 1.9, 1.9, 1.9, 2.1], size=8.0, center=[2, 3, 4, 5, 6])
    caption(doc, f'表 2 px/m 折算（身长 {BODY_M} m，体宽 {BODY_W:.2f} 画幅 = {BODY_W * SRC_W:.0f} px）。'
                 '"理论"指身体完整落在一块内；"实际"指被块宽截断后的可用上限——两者之差就是分块自带的损失。')
    para(doc, '所以答案是：提上去了，但没用。2×2 把块内像素密度从 179 px/m 提到 320 px/m（1.79 倍），'
              f'代价是每个泳者最多只剩 640/717 = {640 / 717:.0%} 的身体在块内，模型看到的是一个"半个人"，'
              f'于是框宽中位 {t22["w_median"]:.3f}（基线 {b["w_median"]:.3f}）、覆盖率 {t22["w_cov"]:.0%}（基线 {b["w_cov"]:.0%}）。'
              '判罚要的是"整条人的角度与相位"，半个人给不出来。')

    if t12:
        h2(doc, '4.1 1×2 纵向分块为什么也一样')
        para(doc, f'1×2 把帧切成左右两半（每块 640×720），缩放 0.889，理论 318 px/m、实际 284 px/m，'
                  f'只有基线的 1.59 倍；出框率 {t12["box_rate"]:.1%}、框宽中位 {t12["w_median"]:.3f}、'
                  f'画对率 {t12["right"]:.1%}，同样低于基线。'
                  '切得越少、px/m 提升越小；切得越多、人越碎——这就是分块在这类宽扁目标上的死结。')

    # 5 姿态
    d384 = D.get('base_p384')
    h1(doc, '5 姿态输入放大')
    if d384:
        bpc, d384pc = b['pose_ms'] / b['box_rate'], d384['pose_ms'] / d384['box_rate']
        para(doc, f'检测侧一行没动，所以出框率 {d384["box_rate"]:.1%}、框宽中位 {d384["w_median"]:.3f}、'
                  f'覆盖率 {d384["w_cov"]:.0%}、异常框 {d384["abnormal"]:.1%} 与基线逐位相同'
                  '（同一套检测、同一批帧，逐帧结果完全一致）；变的只有姿态侧指标：'
                  f'画对率 {b["right"]:.1%} → {d384["right"]:.1%}'
                  f'（{(d384["right"] - b["right"]) * 100:+.1f} pp），可用点数 {b["pts"]:.2f} → {d384["pts"]:.2f}，'
                  f'出图率 {b["skel"]:.1%} → {d384["skel"]:.1%}，画错数 {b["wrong"]} → {d384["wrong"]}，'
                  f'误检 {b["fp"]} → {d384["fp"]}。')
        para(doc, f'姿态单次调用 {bpc:.0f} → {d384pc:.0f} ms（{d384pc / bpc:.1f} 倍），折成逐帧均值 '
                  f'{b["pose_ms"]:.0f} → {d384["pose_ms"]:.0f} ms。这一档的耗时几乎全在姿态，检测一分钱没多花。')
        para(doc, f'要看清这 {(d384["right"] - b["right"]) * 100:+.1f} pp 的成分：出图率涨得更多'
                  f'（{(d384["skel"] - b["skel"]) * 100:+.1f} pp），但画错数也从 {b["wrong"]} 涨到 {d384["wrong"]}，'
                  '说明更大更厚的姿态模型"更敢画"，画出来的帧里不合格的比例并没有改善。'
                  '换句话说，加钱买到的主要是"多画"，不是"画对"。')
    else:
        para(doc, '姿态 384 组未产出，本节留空待补。')
    para(doc, '必须说清一个口径偏差：RTMPose-m 的 wholebody 权重只有 192×256，384×288 只有 rtmpose-l。'
              '所以这一组同时换了输入尺寸和模型规模（m → l，参数量约 4 倍），不是纯输入分辨率对照。'
              '要纯对照，需要重新训练一个 m 的 384×288 头部——本轮不训练，所以只能报"姿态侧整体升级"的效果，'
              '不能把它算成"输入放大"的功劳。')

    # 6 耗时
    h1(doc, '6 耗时倍数（按新口径只作说明，不设否决线）')
    rows = []
    for t, label in GROUPS:
        d = D[t]
        if not d:
            continue
        per_call = d['pose_ms'] / d['box_rate'] if d['box_rate'] else 0
        rows.append([label, f'{d["det_passes"]:.2f}', f'{d["det_ms"]:.0f}', f'{d["pose_ms"]:.0f}',
                     f'{per_call:.0f}', f'{d["total"]:.0f}', f'{d["total"] / b["total"]:.2f}×'])
    table(doc, ['组', '检测次数/帧', '检测 ms', '姿态 ms', '姿态/次 ms', '合计 ms', '合计倍数（对基线）'],
          rows, [3.4, 2.2, 1.9, 1.9, 2.0, 2.2, 2.8], size=8.2, center=[1, 2, 3, 4, 5, 6])
    caption(doc, '表 3 耗时拆分（5 线程 CPU / ONNX Runtime，同一批、串行、空载、检测会话关自旋）。"检测 ms""姿态 ms"是逐帧均值，'
                 '无框帧姿态计 0；"姿态/次"是实际调用一次的均值（= 姿态 ms ÷ 出框率）；姿态含翻转 TTA 两遍。'
                 '浏览器端为同量级外推，未实测。')
    para(doc, '表里有两处不算算法差异的差，先说清：'
              '一是整帧检测在 192 批实测 88 ms/帧，在 384 批实测 112 ms/帧，同代码同输入差 27%——'
              '是 rtmpose-l 常驻后的内存/cache 压力带来的批内波动，不要把它当成"姿态 384 让检测变慢了"；'
              '二是上一轮基线记的是 182 ms（检测会话开着自旋），本批统一关自旋后基线为 159 ms，'
              '所以倍数一律以本批的 159 ms 为分母。')
    bpc_v = b['pose_ms'] / b['box_rate']
    d384pc_v = (d384['pose_ms'] / d384['box_rate']) if d384 else 0.0
    txt = ['慢在哪一级，看检测次数与合计倍数就够：分块只压在检测上——2×2 一帧要跑 4 个块的完整级联'
           '（0.35 / 兜底 0.22 / 旋转复核），检测推理次数从 '
           f'{b["det_passes"]:.2f} 次/帧涨到 {t22["det_passes"]:.2f} 次/帧，检测耗时 {t22["det_ms"] / b["det_ms"]:.1f} 倍；']
    if t12:
        txt.append(f'1×2 是 2 个块，{t12["det_ms"] / b["det_ms"]:.1f} 倍。')
    txt.append(f'姿态一帧仍只跑一次，姿态倍数 '
               f'{t22["pose_ms"] / b["pose_ms"]:.2f}×' + (f' / {t12["pose_ms"] / b["pose_ms"]:.2f}×' if t12 else '') +
               '，属正常波动（同模型、同输入尺寸，框形不影响单次耗时）。')
    if d384:
        txt.append(f'叠加 384 之后代价才转到姿态侧：姿态单次 {bpc_v:.0f} → {d384pc_v:.0f} ms'
                   f'（{d384pc_v / bpc_v:.1f} 倍），检测侧一行没改。'
                   '所以"分辨率 + 大模型"的钱花在姿态上，不是花在分块上——'
                   '而姿态这条路目前只有 +2 个百分点的回报，见 7 节。')
    para(doc, ''.join(txt))
    if d384:
        para(doc, '按新口径，本表只报倍数、不设否决线，选型一律按识别率排序、耗时作代价说明。'
                  '作为量级参照（不作判据）：基线整帧 '
                  f'{b["total"]:.0f} ms，姿态 384 整帧 {d384["total"]:.0f} ms（{d384["total"] / 200:.1f} 个 200 ms）。'
                  '端侧要跑这一档得靠 GPU 或抽帧，属部署侧选型，不在本轮结论内。')

    h2(doc, '6.1 耗时口径里一个必须先拆掉的坑')
    para(doc, '第一轮跑分块组时，姿态单次耗时从 120 ms 跳到 1176 ms，与"同模型、同输入尺寸"的预期不符。'
              '做了对照实验（同一进程，逐段交替）：先只跑姿态 126.6 ms/次；只加一次整帧检测再跑姿态，'
              '跳到 1198.3 ms/次；把检测会话的 ONNX Runtime 自旋等待关掉（allow_spinning=0），回到 106.1 ms/次'
              '（此时检测本身慢约 14%）；再只跑姿态又回到 123.6 ms/次。')
    para(doc, '结论：这是同进程内 ONNX Runtime 的线程自旋与 torch 抢核，不是分块的算法代价。'
              '所以表 3 六组统一改为——检测会话关自旋、六组都现场跑检测（不用缓存），同机、串行、空载。'
              '改口径前后 2×2 组的差额是实打实的：姿态 1176 → 113 ms/次，整帧合计 1331 → 590 ms，'
              '也就是不拆这个坑会把分块组多算一倍多。'
              '附带一句给部署侧：检测与姿态在同进程交替跑时这个争用会真实发生，推理后端配置里要关掉自旋。')

    # 7 判定
    h1(doc, '7 排序与建议（识别率优先，耗时作代价说明）')
    order = sorted([t for t, _ in GROUPS if D[t]], key=lambda t: -D[t]['right'])
    rank = {t: i + 1 for i, t in enumerate(order)}
    rows = []
    for t, label in GROUPS:
        d = D[t]
        if not d:
            rows.append([label, '未跑', '—', '—', '—', '—', '—', '待补'])
            continue
        delta = (d['right'] - b['right']) * 100
        if t == 'base_p192':
            verdict = '基线'
        elif delta > 0:
            verdict = '唯一候选'
        else:
            verdict = '放弃（识别率净负）'
        rows.append([label, f'{d["right"]:.1%}', '—' if t == 'base_p192' else f'{delta:+.1f} pp',
                     str(d['wrong']), f'{d["pts"]:.2f}', f'{d["total"] / b["total"]:.2f}×',
                     f'{rank[t]}', verdict])
    table(doc, ['组', '画对率', '较基线', '画错数', '可用点数', '合计耗时倍数', '排名', '判定'],
          rows, [4.0, 1.6, 1.7, 1.3, 1.5, 2.0, 1.1, 3.2], size=8.2, center=[1, 2, 3, 4, 5, 6])
    caption(doc, '表 4 按画对率排序；耗时只列倍数，不参与否决。')
    best = order[0]
    if best == 'base_p192':
        para(doc, '六组跑完，没有任何一组的画对率超过基线——包括叠加组。所以本轮的判定不是"选哪一组"，'
                  '而是"分块与姿态放大这两条都不成立"：分块把人切碎，姿态放大（m→l + 384）没有把这部分补回来。'
                  '这不是耗时换来的结论，是识别率本身就不过关，因此不需要再拿端侧预算去权衡。')
    else:
        para(doc, f'画对率最高的是「{dict(GROUPS)[best]}」，{D[best]["right"]:.1%}（基线 {b["right"]:.1%}，'
                  f'{(D[best]["right"] - b["right"]) * 100:+.1f} pp），耗时 {D[best]["total"] * 1.0:.0f} ms'
                  f'（{D[best]["total"] / b["total"]:.1f} 倍）。按"识别率优先"的口径，这是本轮唯一值得继续推的组合，'
                  '代价与慢在哪一级见表 3。')
    para(doc, '分块这条路建议关掉，且已在 4K 上复测过（08 号文，623 帧）：整帧 38.20%、2×2 分块 9.47%、'
              '1×2 分块 26.00%，与 720p 同向为负。切边更清楚之后分块反而更碎，不是更糊。'
              '整帧 960 上一轮已验证为负（出框 64.0% → 67.9%，但出图率 44.0% → 41.6%、'
              '中位框宽 0.236 → 0.216）。剩下能动的只有姿态侧，而姿态侧的问题不是分辨率，是框本身给错了目标。')

    # 8 边界
    h1(doc, '8 边界与未验证')
    bullet(doc, '本文数字来自 720p 压缩副本；4K 原片已单独复跑（08 号文），几何等价、分块结论同向，'
                '但整体高约 10 pp——这部分差异来自码率，不是分辨率。')
    bullet(doc, '姿态 384 组混入了模型规模变化（m→l），不是纯输入分辨率对照；纯对照需重训 384×288 头部，本轮不训练。')
    bullet(doc, '误检数沿用轨迹离群启发式，非真值统计；跨组可比，但绝对值不可外推。')
    bullet(doc, '只有一条素材、无框/点真值；所有比例为相对基线，不是绝对精度。')
    bullet(doc, '耗时是 5 线程 CPU（ONNX Runtime + torch）口径，浏览器 WebGPU/WASM 是另一套数值，'
                '倍数不能直接套；端上是否复现同一倍数，需按 6.1 的配置在目标机上复测。')
    bullet(doc, '耗时结论依赖推理后端配置：若不关检测会话的自旋等待，分块组的姿态会被同进程争用拖慢约 10 倍（6.1 实测）。')
    bullet(doc, '未改 sports_demo、未发版、未训练。')

    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
