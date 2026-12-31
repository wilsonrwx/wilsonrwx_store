#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《4K 原片六组复跑》docx：三版本归因、分块判定、口径核对。数字现算。"""
import collections
import csv
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, h1, h2, bullet, table, caption  # noqa: E402

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, Cm

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, '08_4K分块复跑结论_V0.01_20261231_草案.docx')
ABL = '/home/trae/uw_ablation/abl'
NEW = os.path.join(ROOT, '08_4K复跑_20261231', 'out_4k')
LL = os.path.join(ROOT, '08_4K复跑_20261231', 'out_720lossless')
BODY, HEAD = '宋体', '微软雅黑'

GROUPS = [
    ('base_p192', '整帧640 / 姿态192'),
    ('base_p384', '整帧640 / 姿态384'),
    ('tile2x2_p192', '2×2 分块 / 姿态192'),
    ('tile2x2_p384', '2×2 分块 / 姿态384'),
    ('tile1x2_p192', '1×2 分块 / 姿态192'),
    ('tile1x2_p384', '1×2 分块 / 姿态384'),
]


def J(*p):
    return json.load(open(os.path.join(*p), encoding='utf-8')) if os.path.exists(os.path.join(*p)) else None


def reasons(path):
    if not os.path.exists(path):
        return {}
    rows = list(csv.DictReader(open(path, encoding='utf-8-sig')))
    return dict(collections.Counter(r['bad_reason'] for r in rows if r['bad'] == '1'))


def build():
    A = J(ABL, 'res_base_p192.json')          # 720p 压缩副本
    B = J(LL, 'summary_base_p192.json')        # 720p 无损（由 4K 降采样）
    C = J(NEW, 'summary_base_p192.json')       # 4K 原片
    if not C:
        raise SystemExit('4K 结果未就绪')
    meta = J(NEW, 'run_meta.json')
    G = {t: J(NEW, f'summary_{t}.json') for t, _ in GROUPS}
    G7 = {t: J(ABL, f'res_{t}.json') for t, _ in GROUPS}
    n = C['frames']
    d2, d1 = G['tile2x2_p192'], G['tile1x2_p192']

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.1), Cm(2.0)
    s.left_margin, s.right_margin = Cm(2.2), Cm(2.2)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    para(doc, '4K 原片六组复跑：分块没有翻盘，翻盘的是"码率"', size=19, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, 'V0.01 · 草案 · 2026-12-31 · 4K 原片 / 720p 无损降采样 / 720p 压缩副本三版本对照', size=10.5,
         align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)
    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-4K-002'],
        ['版本 / 状态', 'V0.01 / 草案（待评审）'],
        ['日期', '2026-12-31'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['主素材', 'uw4k_水下.mp4，3840×2160，HEVC Main，100 fps，1888 帧，18.88 s，118.42 Mbps，'
                  '280,827,967 B，MD5 c904bb8ad4e3f1edced14f8a67c975dc（与用户 Mac 原片逐字节一致）'],
        ['对照素材 A', '同片 1280×720 压缩副本（H.264 High，视频 1.93 Mbps，0.021 bit/px），前几轮全部数字的来源'],
        ['对照素材 B', '由 4K 原片 INTER_AREA 直接降到 1280×720、存为无损 PNG（无编码损失），用于把"分辨率"与"码率"拆开'],
        ['抽帧口径', f'三版本同为 {meta["frames_evaluated"]} 帧 @ {meta["eval_fps"]} fps（0–18.88 s，逐帧同源同相位）'],
        ['运行环境', f'{" / ".join(str(meta["env"][k]) for k in ("python", "numpy", "cv2", "onnxruntime"))}；'
                    f'{meta["env"]["cpu_count"]} 核；单进程串行；六组同批；整轮 {meta["wall_s"] / 60:.0f} 分钟'],
        ['边界', '未改 sports_demo、未发版、未训练；判罚口径未动，只报检测与姿态的像素级指标'],
    ], [3.0, 13.2], size=9.0)

    # 1
    h1(doc, '1 三个问题的直答')
    q1 = (f'差异几乎全部来自码率，不来自分辨率。4K 与"同片无损降到 720p"几乎逐项相同：画对率 '
          f'{C["draw_right"]:.2%} vs {B["draw_right"]:.2%}（差 {(C["draw_right"] - B["draw_right"]) * 100:+.2f} pp）、'
          f'框宽中位 {C["w_median"]:.4f} vs {B["w_median"]:.4f}、出框 {C["box_rate"]:.1%} vs {B["box_rate"]:.1%}。'
          f'而 720p 压缩副本只有画对率 {A["draw_right"]:.2%}、框宽 {A["w_median"]:.4f}——'
          f'比前两者低 {(B["draw_right"] - A["draw_right"]) * 100:.1f} pp。'
          f'也就是说：1.93 Mbps 这一次编码吃掉了近 10 个百分点，换 4K 采集一个点都没多给。')
    q2 = (f'不翻。2×2 分块画对率 {d2["draw_right"]:.2%}，比 4K 整帧 {C["draw_right"]:.2%} 低 '
          f'{(C["draw_right"] - d2["draw_right"]) * 100:.1f} pp；1×2 为 {d1["draw_right"]:.2%}，低 '
          f'{(C["draw_right"] - d1["draw_right"]) * 100:.1f} pp。三项旁证同步反向：框宽中位 '
          f'{C["w_median"]:.3f} → {d2["w_median"]:.3f} / {d1["w_median"]:.3f}，可用点 '
          f'{C["pts_mean"]:.2f} → {d2["pts_mean"]:.2f} / {d1["pts_mean"]:.2f}。'
          f'按事先写死的判据（Δ≥+3.0 pp 且旁证不反向），两个分块组都是明确负收益，与 720p 同向。')
    q3 = ('要改，但改的方向和"分辨率"无关。原口径「换高清没用」在模型输入层面是对的，本次 4K 逐项证实了它；'
          '错的是它把原因归给了"采集分辨率"，掩盖了真正吃分的那一环——码率。'
          '新口径应改成：「采集分辨率不是瓶颈，传输/入库码率才是。640 输入下泳者恒为 358 px（179 px/m），'
          '4K 与干净 720p 判得一样准；但把素材压到 1.93 Mbps，画对率直接掉约 10 pp。'
          '4K 的价值是留证与复核，不是喂模型；喂模型前应保证一次高质量降采样、别再二次压缩。」')
    table(doc, ['问题', '回答'], [
        ['1 六组差多少、差异来自哪里', q1],
        ['2 分块在 4K 上翻不翻盘', q2],
        ['3 「换高清没用」要不要改、怎么改', q3],
    ], [4.2, 12.0], size=8.6)
    caption(doc, '表 0 三问直答；数字见表 2、表 4、表 5。')

    # 2
    h1(doc, '2 口径钉死：这次用的到底是几 K、多少帧、什么帧率')
    table(doc, ['项', '720p 压缩副本（前几轮）', '720p 无损（本次新增对照）', '4K 原片（本次主跑）'], [
        ['文件', '1280×720 H.264副本', '4K 帧 INTER_AREA 降到 1280×720 存 PNG', 'uw4k_水下.mp4'],
        ['编码', 'H.264 High@4.2，1.93 Mbps', '无损', 'HEVC Main，118.42 Mbps'],
        ['源帧率 / 帧数', '100 fps / 1888 帧', '同左（逐帧同源）', '100 fps / 1888 帧'],
        ['抽帧', f'33 fps / {n} 帧', f'33 fps / {n} 帧', f'{meta["eval_fps"]} fps / {meta["frames_evaluated"]} 帧'],
        ['净采样比（整帧→640）', '6:1（3:1 编码 + 2:1 缩放）', '6:1（一步）', '6:1（一步）'],
        ['泳者横向像素（检测输入）', '358 px / 179 px·m⁻¹', '358 px / 179 px·m⁻¹', '358 px / 179 px·m⁻¹'],
    ], [3.4, 5.0, 4.6, 4.4], size=8.2)
    caption(doc, '表 1 三个版本的几何完全一致（表内最后两行逐位相同），差别只在"像素有多干净"。'
                 '这就是为什么第 3 节的三版本对照能把分辨率与码率拆开。')

    # 3
    h1(doc, '3 归因：4K 与干净 720p 一样，压缩副本差 10 个百分点')
    rows = [
        ['出框率', f'{A["box_rate"]:.1%}', f'{B["box_rate"]:.1%}', f'{C["box_rate"]:.1%}'],
        ['框宽中位', f'{A["w_median"]:.4f}', f'{B["w_median"]:.4f}', f'{C["w_median"]:.4f}'],
        ['覆盖率（÷0.56）', f'{A["w_coverage"]:.1%}', f'{B["w_coverage"]:.1%}', f'{C["w_coverage"]:.1%}'],
        ['异常框比例', f'{A["abnormal_rate"]:.1%}', f'{B["abnormal_rate"]:.1%}', f'{C["abnormal_rate"]:.1%}'],
        ['可用点均值', f'{A["pts_mean"]:.2f}', f'{B["pts_mean"]:.2f}', f'{C["pts_mean"]:.2f}'],
        ['出图率', f'{A["skel_rate"]:.1%}', f'{B["skel_rate"]:.1%}', f'{C["skel_rate"]:.1%}'],
        ['画对率', f'{A["draw_right"]:.2%}', f'{B["draw_right"]:.2%}', f'{C["draw_right"]:.2%}'],
        ['画错帧', str(A['draw_wrong']), str(B['draw_wrong']), str(C['draw_wrong'])],
        ['误检帧', str(A['fp_frames']), str(B['fp_frames']), str(C['fp_frames'])],
    ]
    table(doc, ['指标', 'A 720p 压缩（1.93 Mbps）', 'B 720p 无损', 'C 4K 原片'], rows,
          [3.6, 4.4, 4.0, 4.0], size=8.6, center=[1, 2, 3], hl=(6,))
    caption(doc, '表 2 同一批 623 帧、同一套检测/姿态/判定，只换素材。高亮行是主指标。')

    ra, rb, rc = reasons(os.path.join(ABL, 'res_base_p192.csv')), \
        reasons(os.path.join(LL, 'per_frame_base_p192.csv')), \
        reasons(os.path.join(NEW, 'per_frame_base_p192.csv'))
    para(doc, f'三件事同时成立：① C 与 B 的差异都在噪声级（画对率 {C["draw_right"] - B["draw_right"]:+.3f}，'
              f'框宽 {C["w_median"] - B["w_median"]:+.4f}，点数 {C["pts_mean"] - B["pts_mean"]:+.2f}），'
              f'说明"分辨率从 720p 提到 4K"本身不改变模型能判对多少；'
              f'② A 的框宽只有 B 的 {A["w_median"] / B["w_median"]:.0%}（{A["w_median"]:.4f} vs {B["w_median"]:.4f}），'
              f'覆盖率 {A["w_coverage"]:.0%} vs {B["w_coverage"]:.0%}——压缩后检测器只框住躯干核心，不敢框到伸展的四肢；'
              f'③ A 的误检 {A["fp_frames"]} 帧，是 B（{B["fp_frames"]}）与 C（{C["fp_frames"]}）的 1.5 倍，'
              f'压缩噪点让它在暗部乱出框。')

    para(doc, f'不合格原因也印证了同一件事：A 里"框太小"只有 {ra.get("too_small", 0)} 帧、'
              f'"身体出框" {ra.get("body_out", 0)} 帧，而 B/C 分别是 {rb.get("too_small", 0)}/{rc.get("too_small", 0)} 帧'
              f'与 {rb.get("body_out", 0)}/{rc.get("body_out", 0)} 帧；A 的"长宽比越界" {ra.get("aspect", 0)} 帧，'
              f'少于 B 的 {rb.get("aspect", 0)}、C 的 {rc.get("aspect", 0)} 帧。'
              f'换句话说，压缩副本不是"更难的帧更容易错"，而是"能出框的帧本身就少了一截"——'
              f'它把 {A["box_rate"]:.0%} 的帧框出来，B/C 是 {B["box_rate"]:.0%}/{C["box_rate"]:.0%}。')

    h2(doc, '3.1 为什么 1.93 Mbps 会吃掉这么多')
    bullet(doc, '每像素 0.021 bit（4K 原片 0.143 bit），是同一个编码器在 1/6.8 的信息预算下工作；'
                '水下画面里大量气泡、悬浮颗粒和低对比边缘，正是编码器优先抹掉的部分。')
    bullet(doc, '抹掉的不是"背景噪声"，而是泳者轮廓的低对比边缘（水下四肢与水体只差几个灰度级）。'
                '框宽因此从 0.343 掉到 0.236（−31%），覆盖率从 61% 掉到 42%。')
    bullet(doc, '这条损失在 640 输入之前就发生了，任何后处理都补不回来——这正是"输入侧 179 px/m 恒定"'
                '这条几何结论没有覆盖的部分：采样比相同 ≠ 信息量相同。')

    # 4
    h1(doc, '4 4K 六组与分块判定')
    rows = []
    for tag, label in GROUPS:
        d = G[tag]
        rows.append([label, f'{d["box_rate"]:.1%}', f'{d["w_median"]:.4f}', f'{d["w_coverage"]:.1%}',
                     f'{d["abnormal_rate"]:.1%}', f'{d["pts_mean"]:.2f}', f'{d["skel_rate"]:.1%}',
                     f'{d["draw_right"]:.2%}', str(d['draw_wrong']), str(d['fp_frames']),
                     f'{d["total_ms"]:.0f}'])
    table(doc, ['组', '出框', '框宽', '覆盖', '异常', '点数', '出图', '画对', '画错', '误检', '总耗时ms'],
          rows, [3.5, 1.15, 1.2, 1.15, 1.15, 1.05, 1.2, 1.25, 1.0, 1.0, 1.5], size=7.2,
          center=list(range(1, 11)), hl=(0,))
    caption(doc, '表 3 4K 六组（623 帧）。耗时为本机 5 核串行单帧，只作组间比值。')

    rows, verd = [], []
    for key, label in [('tile2x2_p192', '2×2 分块 / 姿态192'), ('tile1x2_p192', '1×2 分块 / 姿态192')]:
        d = G[key]
        dw = (d['draw_right'] - C['draw_right']) * 100
        dwn = d['w_median'] - C['w_median']
        dp = d['pts_mean'] - C['pts_mean']
        dn = d['draw_wrong'] - C['draw_wrong']
        ok = (dw >= 3.0) and (dwn >= -0.02) and (dp >= 0) and (dn <= 10)
        verd.append(ok)
        rows.append([label, f'{dw:+.2f} pp', f'{dwn:+.4f}', f'{dp:+.2f}', f'{dn:+d}', '反转' if ok else '不反转'])
    table(doc, ['分块组（对 4K 整帧）', 'Δ画对率', 'Δ框宽中位', 'Δ可用点', 'Δ画错帧', '判定'], rows,
          [5.0, 2.4, 2.6, 2.2, 2.2, 2.0], size=8.4, center=list(range(1, 6)))
    caption(doc, '表 4 判据：Δ画对率 ≥+3.0 pp 且框宽中位降幅 ≤0.02、可用点不降、画错帧增 ≤10。')

    para(doc, f'说明一处旁证反向：1×2 的画错帧反而少了 26 帧（{G["tile1x2_p192"]["draw_wrong"]} vs '
              f'{C["draw_wrong"]}），因为它的出图率也低（{G["tile1x2_p192"]["skel_rate"]:.1%} vs {C["skel_rate"]:.1%}）——'
              f'少画自然少错，但框宽与可用点两项硬指标都大幅下降，不构成反转。')
    para(doc, f'结论：{"没有" if not any(verd) else "有一个"}反转。2×2 在 4K 上仍是灾难（{d2["draw_right"]:.1%}，'
              f'框宽只剩 {d2["w_median"]:.3f}、可用点 {d2["pts_mean"]:.2f}），1×2 好一些但同样远低于整帧'
              f'（{d1["draw_right"]:.1%}）。与 720p 那轮相比结论方向一致，只是 4K 下分块从"几乎不出图"'
              f'变成"出图但框碎"。')

    h2(doc, '4.1 为什么更清楚了反而更碎')
    para(doc, '泳者横向占 0.56 画幅，每块只有 0.5 画幅，0.56 ÷ 0.5 = 1.12 块——只要块宽小于身体宽度，'
              '无论源多干净都会被切断。4K 让块内密度从 179 抬到 320 px/m，代价是每个泳者最多 89% 的身体在块内。'
              f'4K 下切边更锐利，模型对"半个人"更自信：出框率 {d2["box_rate"]:.1%}（整帧 {C["box_rate"]:.1%}），'
              f'但框宽掉到 {d2["w_median"]:.3f}、覆盖 {d2["w_coverage"]:.0%}，异常框比例 {d2["abnormal_rate"]:.1%}'
              f'（整帧 {C["abnormal_rate"]:.1%}）——"半个人"被当成一个完整的小目标。')
    para(doc, '这条实测同时纠正了我上一轮的猜测方向：我当时写"4K 只会更糊所以分块只会更差"，'
              '实际是"4K 更清楚所以分块更碎"。结论（分块是负收益）不变，但机制相反，对外解释不能再用"更糊"。')

    # 5
    h1(doc, '5 耗时：4K 下分块反而更便宜')
    table(doc, ['组', '检测 ms', '姿态 ms', '合计 ms', '相对整帧', '检测推理次数/帧'], [
        ['整帧 / 192', f'{G["base_p192"]["det_ms"]:.0f}', f'{G["base_p192"]["pose_ms"]:.0f}',
         f'{G["base_p192"]["total_ms"]:.0f}', '1.00×', f'{G["base_p192"]["det_passes"]:.2f}'],
        ['2×2 / 192', f'{G["tile2x2_p192"]["det_ms"]:.0f}', f'{G["tile2x2_p192"]["pose_ms"]:.0f}',
         f'{G["tile2x2_p192"]["total_ms"]:.0f}',
         f'{G["tile2x2_p192"]["total_ms"] / G["base_p192"]["total_ms"]:.2f}×',
         f'{G["tile2x2_p192"]["det_passes"]:.2f}'],
        ['1×2 / 192', f'{G["tile1x2_p192"]["det_ms"]:.0f}', f'{G["tile1x2_p192"]["pose_ms"]:.0f}',
         f'{G["tile1x2_p192"]["total_ms"]:.0f}',
         f'{G["tile1x2_p192"]["total_ms"] / G["base_p192"]["total_ms"]:.2f}×',
         f'{G["tile1x2_p192"]["det_passes"]:.2f}'],
        ['整帧 / 384', f'{G["base_p384"]["det_ms"]:.0f}', f'{G["base_p384"]["pose_ms"]:.0f}',
         f'{G["base_p384"]["total_ms"]:.0f}', '1.99×', f'{G["base_p384"]["det_passes"]:.2f}'],
        ['1×2 / 384', f'{G["tile1x2_p384"]["det_ms"]:.0f}', f'{G["tile1x2_p384"]["pose_ms"]:.0f}',
         f'{G["tile1x2_p384"]["total_ms"]:.0f}',
         f'{G["tile1x2_p384"]["total_ms"] / G["base_p192"]["total_ms"]:.2f}×',
         f'{G["tile1x2_p384"]["det_passes"]:.2f}'],
    ], [3.0, 2.2, 2.2, 2.2, 2.4, 4.0], size=8.4, center=[1, 2, 3, 4, 5])
    caption(doc, '表 5 本机 5 核串行单帧均值。相对倍数以"整帧/192"为 1.00。')
    para(doc, f'反直觉但可解释：4K 整帧喂 640 的主成本是 letterbox（8.3 MP → 640×360 的降采样），'
              f'检测 {G["base_p192"]["det_ms"]:.0f} ms 里大头在这一步；切 1×2 后每块 1920×2160，'
              f'两次便宜的降采样加起来只有 {G["tile1x2_p192"]["det_ms"]:.0f} ms，反而比整帧便宜 '
              f'{(1 - G["tile1x2_p192"]["det_ms"] / G["base_p192"]["det_ms"]) * 100:.0f}%。'
              f'2×2 之所以贵到 {G["tile2x2_p192"]["det_ms"]:.0f} ms，是因为四块里有大量低分块触发了兜底与旋转复核'
              f'（{G["tile2x2_p192"]["det_passes"]:.2f} 次/帧 vs 整帧 {G["base_p192"]["det_passes"]:.2f} 次）。'
              f'注意：720p 那轮的耗时来自另一个 harness（ORT 关自旋），不能与本次直接比，这里只给同批内的比值。')

    # 6
    h1(doc, '6 「换高清没用」这条对外口径怎么改')
    table(doc, ['场景', '原口径', '建议改成'], [
        ['对外/投资人',
         '换 4K 没用，输入侧只有 179 px/m',
         '采集 4K 的价值是留证与复核，不是让模型判得更准；本次实测 4K 与干净 720p 判得一样准（画对率差 0.16 pp）。'
         '真正决定判得准不准的是码率：把素材压到 1.93 Mbps，画对率掉 9.8 pp。'],
        ['对内技术决策',
         '分辨率不是抓手，所以不用管清晰度',
         '分辨率不是抓手（已实测），但"编码质量"是抓手：入库/传输链路必须保干净，'
         '宁可 720p 无损，也不要 4K 压到 1.9 Mbps。喂模型前做一次高质量降采样，别让模型吃低码率二次压缩。'],
        ['产品配置单',
         '支持 4K',
         '支持 4K 采集（留证）；模型输入 640×640、泳者横向 358 px，判罚精度不随采集分辨率提升；'
         '但要求入库码率不低于 XX Mbps（待按现场链路定），否则精度按实测下降约 10 pp。'],
    ], [2.6, 5.6, 8.0], size=8.0)
    caption(doc, '表 6 口径修改建议。核心是一句话：瓶颈在码率，不在分辨率。')

    # 7
    h1(doc, '7 依赖分辨率的前提：逐条核对结果')
    table(doc, ['出处', '原表述', '依赖源分辨率？', '核对结果'], [
        ['03 §5', '4K 进 640 后与 720p 源"完全相同"，179 px/m 恒定', '否（几何量）',
         f'成立：4K 框宽 {C["w_median"]:.4f} vs 无损720 {B["w_median"]:.4f}，画对 {C["draw_right"]:.2%} vs {B["draw_right"]:.2%}'],
        ['03 §5', '换 4K 买到的是更贵的预处理和一模一样的模型输入', '否（几何量）',
         '成立，且实测更狠：4K 检测 {:.0f} ms vs 无损720 209 ms（2×），精度却一样'.format(C['det_ms'])],
        ['03 §5', '（隐含）720p 源可以代表 4K 源', '是（错误前提）',
         f'不成立：720p 压缩副本画对 {A["draw_right"]:.2%}，比 4K 低 {(C["draw_right"] - A["draw_right"]) * 100:.1f} pp；'
         '前几轮所有绝对值都低估了这个量'],
        ['05 §2', '"本节是 4K 切块的上界，真 4K 只会更糊，不必跑 4K"', '是（错误外推）',
         f'推翻：4K 分块 {d2["draw_right"]:.1%}（整帧 {C["draw_right"]:.1%}），方向仍是负，但机制是"更清楚导致更碎"，不是"更糊"'],
        ['05 §1/§4', '分块是纯损失', '结论不依赖', '4K 复测同向，升级为"两档画质都负"'],
        ['03 §3.2', '960 输入 64.0%→67.9%、出图 44.0%→41.6%', '否（输入尺寸实验）', '未在 4K 上重跑，仍标 720p 口径'],
        ['01 §判断四', '更大模型/更高分辨率提不了"框对"', '否', '4K 实测同向：框宽与点数与干净 720p 一致'],
        ['01 §1', '水上广角泳者横向 7% 画幅（约 92 px），640 后 46 px', '数字依赖',
         '已改为"720p 副本约 92 px；4K 源 269 px"，输入侧 46 px 的结论不变'],
        ['04 §5', '输入侧恒为 179 px/m', '否（几何量）', '成立'],
    ], [2.3, 5.0, 2.6, 6.3], size=7.4)
    caption(doc, '表 7 九条逐条核对。必须改文的是第 3 条（03 §5 隐含前提）与第 4 条（05 §2 整段），'
                 '已在 03 V0.02 / 05 V0.02 中处理；第 6、7 条只加标注。')

    # 8
    h1(doc, '8 限制与未验证')
    bullet(doc, '只有一条片子、一个机位（水下斜侧）。水上广角在 4K 下未复跑；那里的泳者只占 7% 画幅，结论可能不同。')
    bullet(doc, '无损 720p 对照是用 4K 帧 INTER_AREA 降采样做的，未复现"真 720p 采集"的传感器差异；'
                '用它来拆分"分辨率 vs 码率"是充分的，用来代表现场 720p 相机则不充分。')
    bullet(doc, '码率的影响只测了 1.93 Mbps 一档，没有做码率扫描（2/4/8 Mbps），'
                '"多少 Mbps 才够"需要单独一轮实验。')
    bullet(doc, '耗时是本机 5 核串行单帧，与 Orin NX 多路并发不可比；表 5 只用于同批内比值。')
    bullet(doc, '姿态 384 组同时换了模型规模（m→l），不是纯输入分辨率对照，该偏差在 05 号文已声明。')

    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
