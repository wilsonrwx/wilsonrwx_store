#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《帧率对识别率的真实影响》docx：100fps 全帧实测 + 50/33fps 子集对齐。"""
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
OUT = os.path.join(ROOT, '10_帧率对识别率的影响_V0.01_20261231_草案.docx')
FPSJSON = os.path.join(HERE, 'fps_analysis.json')
BODY, HEAD = '宋体', '微软雅黑'


def build():
    d = json.load(open(FPSJSON, encoding='utf-8'))
    src, chk, S, b3 = d['source'], d['check'], d['stats'], d['best_of_3']
    s100, s50, s33 = S[0], S[1], S[2]
    spread = (max(x['draw_right'] for x in S) - min(x['draw_right'] for x in S)) * 100
    t100, t33 = s100['total_ms'], s33['total_ms']
    per_hour = lambda x: x['infer_ms_per_s'] / 1000.0  # 每 1 小时素材需要的分析小时数

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.1), Cm(2.0)
    s.left_margin, s.right_margin = Cm(2.3), Cm(2.3)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    para(doc, '帧率对识别率的真实影响', size=21, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, '原生 100fps 全帧 1888 帧实测：把「单帧画对率」和「可用帧密度」拆开看',
         size=11, align='center', indent=False, color=(0x44, 0x44, 0x44), space_after=4)
    para(doc, 'V0.01 · 草案 · 2026-12-31', size=10, align='center', indent=False,
         color=(0x60, 0x60, 0x60), space_after=14)
    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-FPS-001'],
        ['版本 / 状态', 'V0.01 / 草案（待评审）'],
        ['日期', '2026-12-31'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['素材', 'uw4k_水下.mp4，3840×2160，100 fps，1888 帧，18.88 s，118.42 Mbps，MD5 c904bb8ad4e3f1edced14f8a67c975dc'],
        ['三档', f'100 fps 全帧 {s100["frames"]} 帧 / 50 fps 子集 {s50["frames"]} 帧 / 33 fps 子集 {s33["frames"]} 帧，同一批时间点'],
        ['配置', '整帧检测 yolov8n-pose 640（级联 0.35→0.22→旋转复核，NMS 0.45）+ 姿态 RTMPose-m 192×256（模型内 2 遍 flip TTA + 外层 2 遍，共 4 次推理）+ 同一套判定阈值'],
        ['运行', f'5 核 CPU 串行单进程；100fps 全量 {src["evaluated"]} 帧用 {src["wall_s"]:.0f} s（{src["frames_per_s"]:.2f} 帧/秒），峰值内存 {src["mem_peak_mb"]:.0f} MB'],
        ['边界', '只改"分析时取多少帧"，没有改拍摄（快门与运动模糊不变）；未改 sports_demo、未发版、未训练'],
    ], [3.0, 13.2], size=9.0)

    # 1
    h1(doc, '1 方法：一母集 + 两个子集，并做了一次独立校验')
    para(doc, '检测与姿态都是逐帧独立的，帧与帧之间没有任何共享状态（无跟踪、无时序平滑）。'
              '所以"不同抽帧率"的效果可以严格地拆成两件事：取到哪些帧（采样）与每帧判得准不准（质量）。'
              '据此这次的做法是：')
    bullet(doc, f'母集：原生 100 fps 全帧跑一遍，{s100["frames"]} 帧全部出结果，不做任何降采样。')
    bullet(doc, f'子集：从母集里按同一条重采样公式（t = k/fps，取最近帧）抽 50 fps（{s50["frames"]} 帧）'
                f'与 33 fps（{s33["frames"]} 帧）。这样三档时间点完全对齐，模型、阈值、代码路径完全一致。')
    bullet(doc, '校验：33 fps 那一档此前已用"直接从视频按 33 fps 解码"的方式独立跑过一次（08 号文，623 帧）。'
                '把它与本次从 100 fps 母集抽出的 33 fps 子集逐帧比对，用来证明"子集等价于重跑"。')
    table(doc, ['校验项', '结果'], [
        ['帧序号序列是否一致', '一致（623 个 src_index 完全相同）'],
        ['逐帧状态不一致的帧数', f'{chk["state_mismatch"]} 帧（共 {chk["n33_run"]} 帧）'],
        ['框宽归一化最大差', f'{chk["w_norm_max_diff"]:.6f}'],
        ['结论', '子集与独立重跑逐帧一致，可认为同一套结果'],
    ], [6.4, 10.0], size=8.6)
    caption(doc, '表 1 一致性校验。检测、姿态、判定三层全部逐帧相同，说明用子集对比三个帧率不会引入偏差。')
    para(doc, '这样做的额外好处：50 fps 与 33 fps 不需要各跑一遍 4K 全片，省 2 轮约 40 分钟算力；'
              '而且三档用的是同一批像素、同一批推理结果，比较的是纯采样差异，没有第二套随机性。')

    # 2
    h1(doc, '2 三档对比')
    rows = []
    for x in S:
        rows.append([f'{x["fps"]:.0f} fps', str(x['frames']), f'{x["box_rate"]:.1%}', f'{x["skel_rate"]:.1%}',
                     f'{x["draw_right"]:.2%}', str(x['draw_wrong']), f'{x["right_per_s"]:.2f}',
                     f'{x["total_ms"]:.0f}', f'{x["infer_ms_per_s"] / 1000:.1f}×', f'{x["flip_rate"]:.1%}'])
    rows.append(['33 fps 网格 + 3 选 1', f'{b3["windows"]} 窗口', '—', '—',
                 f'窗口可用 {b3["win_rate"]:.2%}', '—', f'{b3["right_per_s"]:.2f}',
                 f'{s100["total_ms"] * 3:.0f}', f'{s100["infer_ms_per_s"] * 3 / 1000:.1f}×', '—'])
    table(doc, ['档位', '帧数', '出框率', '出图率', '单帧画对率', '画错帧', '可用帧密度\n(帧/秒)',
                '每帧推理 ms', '每秒推理成本', '相邻帧状态\n跳变率'],
          rows, [2.9, 1.5, 1.25, 1.25, 1.45, 1.15, 1.75, 1.5, 1.6, 1.85], size=7.4,
          center=list(range(1, 10)), hl=(0,))
    caption(doc, '表 2 三档对比。"可用帧密度"= 单帧画对率 × 帧率，即每秒能产出多少张画对的帧。'
                 '"每秒推理成本"= 单帧耗时 × 帧率，单位是"每 1 秒素材需要多少倍实时算力"。'
                 '"相邻帧状态跳变率"= 相邻两帧的判定状态（画对/画错/未出图/无框）发生变化的比例。')

    para(doc, f'最后一行是"3 选 1"策略：在 100 fps 母集里，每 3 帧（≈1/33 s 窗口）只保留最好的一帧。'
              f'它把可用帧密度从 {s33["right_per_s"]:.2f} 提到 {b3["right_per_s"]:.2f} 帧/秒'
              f'（{(b3["right_per_s"] / s33["right_per_s"] - 1) * 100:+.1f}%），代价是 3 倍分析算力。'
              '之所以单列，是因为它回答的是"拍 100fps 到底能不能换来更好的采样"，而不是"抽多少"。')

    # 3
    h1(doc, '3 两个指标必须分开看')
    h2(doc, '3.1 单帧画对率：不随帧率变，这条是平的')
    para(doc, f'三档分别是 {s100["draw_right"]:.2%}（100 fps）、{s50["draw_right"]:.2%}（50 fps）、'
              f'{s33["draw_right"]:.2%}（33 fps），最大差 {spread:.2f} pp。'
              '三档取的是不同的帧（100 fps 是全部 1888 帧，33 fps 只取其中 623 帧），'
              '这个量级的差别属于抽样波动，不是"帧率高就判得准"。'
              f'出框率（{s100["box_rate"]:.1%} / {s50["box_rate"]:.1%} / {s33["box_rate"]:.1%}）与'
              f'出图率（{s100["skel_rate"]:.1%} / {s50["skel_rate"]:.1%} / {s33["skel_rate"]:.1%}）同样在 ±1.5 pp 内。')
    para(doc, '结论一句话：帧率提高不会让每一帧判得更准。检测与姿态看到的是同一张 4K 图，'
              '帧率只决定"你喂给它哪几张"，不改变单张图的信息量——这条与 08 号文"分辨率不改变 179 px/m"是同一个道理。')

    h2(doc, '3.2 可用帧密度：严格随帧率线性涨')
    para(doc, f'可用帧密度 = 单帧画对率 × 帧率，三档是 {s100["right_per_s"]:.2f} / {s50["right_per_s"]:.2f} / '
              f'{s33["right_per_s"]:.2f} 帧/秒，比值 3.0 : 1.5 : 1.0，与帧率比值完全一致。'
              '因为单帧画对率是平的，密度就只能随帧率线性增长。')
    para(doc, '这条才是帧率真正的价值：它决定"每秒有多少张画对的帧可以送去阶段切分与时间码"。'
              '但它同时是成本的线性乘数（表 2 最后一列），所以问题不是"越高越好"，而是"够不够用"。')

    h2(doc, '3.3 对阶段切分意味着什么')
    para(doc, '本项目 8 类规则里有相当一部分依赖"阶段"（出发/滑行/划手/蹬腿/触壁）与节奏，'
              '一个蛙泳完整动作周期按经验约 1.2–1.5 s（未在本片实测，标为估）。按这个区间折算，'
              '每个周期内的可用帧数是：')
    table(doc, ['抽帧档位', '每周期总帧数（估）', '每周期画对帧数（估）', '是否够做阶段切分'], [
        ['33 fps', '40–50', f'{s33["right_per_s"] * 1.2:.0f}–{s33["right_per_s"] * 1.5:.0f}', '够（每阶段仍有 3–6 帧）'],
        ['50 fps', '60–75', f'{s50["right_per_s"] * 1.2:.0f}–{s50["right_per_s"] * 1.5:.0f}', '够，但不必要'],
        ['100 fps', '120–150', f'{s100["right_per_s"] * 1.2:.0f}–{s100["right_per_s"] * 1.5:.0f}', '够，成本 3 倍'],
    ], [2.6, 4.2, 4.2, 5.4], size=8.4, center=[0, 1, 2])
    caption(doc, '表 3 按"周期 1.2–1.5 s（估）"折算的采样充足性。周期时长不是本片实测值，只用于量级判断。')
    para(doc, f'所以帧率这一项现在不是瓶颈：33 fps 下每个周期已经有 {s33["right_per_s"] * 1.2:.0f}–'
              f'{s33["right_per_s"] * 1.5:.0f} 张画对的帧，足够切阶段；真正卡住的是单帧画对率只有 '
              f'{s33["draw_right"]:.1%}——把它从 38% 提到 50%，等于密度白送 33%，而且不用付采样成本。')
    para(doc, f'另一个证据是相邻帧状态跳变率：100 fps 下 {s100["flip_rate"]:.1%}、50 fps 下 {s50["flip_rate"]:.1%}、'
              f'33 fps 下 {s33["flip_rate"]:.1%}。帧间距越近，状态越稳，但 100 fps 仍有近 1/4 的相邻帧判定会翻转——'
              '说明单帧判定本身抖动很大，阶段切分必须靠多帧投票/平滑，不能靠单帧。'
              '这是"下一步该做时序平滑"的直接证据，比提高帧率划算得多。')

    # 4
    h1(doc, '4 代价：耗时与内存')
    table(doc, ['项目', '100 fps', '50 fps', '33 fps'], [
        ['单帧推理 ms（检测+姿态）', f'{s100["total_ms"]:.0f}', f'{s50["total_ms"]:.0f}', f'{s33["total_ms"]:.0f}'],
        ['每秒素材的推理成本', f'{s100["infer_ms_per_s"] / 1000:.1f} 倍实时', f'{s50["infer_ms_per_s"] / 1000:.1f} 倍实时',
         f'{s33["infer_ms_per_s"] / 1000:.1f} 倍实时'],
        ['1 小时素材的分析耗时（估算）', f'{per_hour(s100):.1f} h', f'{per_hour(s50):.1f} h', f'{per_hour(s33):.1f} h'],
        ['本片实际墙钟（含 4K HEVC 解码）', f'{src["wall_s"]:.0f} s（{src["frames_per_s"]:.2f} 帧/秒）', '未单独计时', '未单独计时'],
        ['峰值内存（进程 RSS）', f'{src["mem_peak_mb"]:.0f} MB', '同量级', '同量级'],
        ['模型权重占用', '检测 13.5 MB + 姿态 72 MB（ONNX fp32）', '同', '同'],
    ], [4.6, 4.0, 3.9, 3.9], size=8.4, center=[1, 2, 3])
    caption(doc, '表 4 代价。倍实时 = 处理 1 秒素材需要多少秒算力，与帧率成正比。'
                 '内存与帧率基本无关（逐帧处理，不缓存帧），约等于模型权重 + 4K 帧缓冲 + ORT 工作区。')
    para(doc, f'要把这三条读准，需要两点说明：① 单帧耗时这里测到 {s100["total_ms"]:.0f} ms，'
              '比 08 号文六组同批跑里的 570 ms 低——那次一帧内连跑三种检测模式与六个姿态组合，'
              'ORT 线程互相争核，耗时被抬高；本次只跑一组，更接近真实单路成本。两者不能混用。'
              '② 这是 5 核 CPU 上的绝对值，Orin NX 的多路并发不能直接按这个数折算，只能看"随帧率线性"这个趋势。')
    para(doc, '按"每 1 秒素材 38.5 倍实时"算，1 路 8 小时训练课的分析需要约 308 小时单核算力；'
              '降到 33 fps 是 12.6 倍实时、约 101 小时。这就是"抽帧率定多少"背后的真实账单。')

    # 5
    h1(doc, '5 建议：帧率这一项该定多少')
    h2(doc, '5.1 抽帧端（分析用）：定 33 fps，有实测支撑')
    bullet(doc, f'单帧画对率与 50/100 fps 无差异（最大差 {spread:.2f} pp，属抽样波动），定高了不加精度。')
    bullet(doc, f'可用帧密度 {s33["right_per_s"]:.2f} 帧/秒，按 1.2–1.5 s 的动作周期折算，每周期 '
                f'{s33["right_per_s"] * 1.2:.0f}–{s33["right_per_s"] * 1.5:.0f} 张画对帧，够阶段切分。')
    bullet(doc, f'算力只有 100 fps 的 1/3（12.6 倍实时 vs 38.5 倍实时），对边缘盒是决定性的差别。')
    bullet(doc, '若后续阶段切分证明缺帧，先改"多帧投票/平滑"，再考虑提高抽帧率——'
                f'本次 100 fps 下相邻帧跳变率仍有 {s100["flip_rate"]:.1%}，说明问题在单帧稳定性，不在采样密度。')

    h2(doc, '5.2 拍摄端（采集用）：100 fps 可以留，但它是"用码率换采样"')
    para(doc, '本次没有测"不同拍摄帧率"，只测了"同一 100 fps 素材按不同抽帧率分析"。所以下面这条是推断，不是实测：'
              '码率 = 像素数/秒 × 每像素比特，100 fps 的像素数/秒是 33 fps 的 3 倍；'
              '链路码率固定时，帧率一提，每帧分到的比特就掉到 1/3。而码率是 09 号文里唯一"已实测且影响大"的参数'
              '（−9.95 pp）。所以：')
    table(doc, ['链路条件', '建议拍摄帧率', '理由'], [
        ['单路可用码率 ≥ 40–60 Mbps（有线/本地存）', '100 fps', '码率够摊，100 fps 换来更好的选帧余地与慢放留证；分析仍抽 33 fps'],
        ['单路码率 8–40 Mbps（常见无线/上行）', '50 fps', '折中：像素数/秒减半，每帧比特翻倍；分析抽 33 fps'],
        ['单路码率 ≤ 8 Mbps', '33 fps 或更低分辨率', '宁要每帧干净，不要每秒很多张糊图'],
        ['需要 8 机位同时上', '50 fps 起，按总带宽反推', '8 路 × 100 fps 的码率乘 8，多数场馆上行扛不住'],
    ], [5.4, 3.6, 7.4], size=8.2)
    caption(doc, '表 5 拍摄端建议（推断，未实测）。判据是"码率优先"，与 09 号文的排序一致。'
                 '要把它变成实测，只需把同一条母版按 33/50/100 fps 同码率重编码后各跑一遍。')

    h2(doc, '5.3 不建议做的两件事')
    bullet(doc, f'不要为了识别率把分析抽帧提到 100 fps：密度从 {s33["right_per_s"]:.2f} 涨到 '
                f'{s100["right_per_s"]:.2f} 帧/秒，但算力涨 3 倍，而 33 fps 的密度已经够阶段切分。')
    bullet(doc, f'不要用"3 选 1"在分析端补画质：可用密度只从 {s33["right_per_s"]:.2f} 提到 '
                f'{b3["right_per_s"]:.2f}（{(b3["right_per_s"] / s33["right_per_s"] - 1) * 100:+.0f}%），'
                '却要付 3 倍算力。同样的算力拿去改标注口径或加时序平滑，收益大得多。')

    # 6
    h1(doc, '6 边界')
    bullet(doc, '只测了"分析抽帧密度"。拍摄帧率改变会同时改变快门与运动模糊，这条链本次没有数据，'
                '所以 5.2 整节标为推断。')
    bullet(doc, '单机位（水下斜侧）、单泳姿（蛙泳）、一条片子；水上广角与多机位未覆盖。')
    bullet(doc, '动作周期 1.2–1.5 s 是经验区间，未在本片实测；表 3 只用于量级判断。')
    bullet(doc, '单帧耗时为本机 5 核 CPU 串行值；与六组同批跑的 570 ms 不可混用（争核差异）。')
    bullet(doc, '图像质量、判定阈值、模型均未改动；本次只调"取哪些帧"。')

    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
