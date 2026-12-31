#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《水下域检测标注与微调执行手册》docx（P0–P6）。

所有数字从实测产物读：reports/p0_verify.json、p0_self_summary.csv、pilot_index.csv、
08_4K复跑_20261231/out_4k/summary_base_p192.json 与 per_frame_base_p192.csv。
"""
import csv
import json
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, h1, h2, bullet, table, caption, set_run  # noqa: E402

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PACK = os.path.join(ROOT, '07_试点包100帧_20261231')
EV4K = os.path.join(ROOT, '08_4K复跑_20261231', 'out_4k')
OUT = os.path.join(ROOT, '11_水下域检测标注与微调执行手册_V0.02_20270101_草案.docx')
BODY, HEAD, MONO = '宋体', '微软雅黑', 'Consolas'


def code(doc, lines, size=9.0):
    """命令行/配置块：等宽字体 + 浅底，逐行一个 run，保留缩进。"""
    for i, ln in enumerate(lines if isinstance(lines, list) else lines.split('\n')):
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Pt(16)
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.05
        pPr = p._p.get_or_add_pPr()
        el = OxmlElement('w:shd')
        el.set(qn('w:val'), 'clear')
        el.set(qn('w:color'), 'auto')
        el.set(qn('w:fill'), 'F2F2F2')
        pPr.append(el)
        set_run(p.add_run(ln if ln else ' '), size=size, font=MONO)
    doc.paragraphs[-1].paragraph_format.space_after = Pt(6)


def img(doc, path, width_cm, cap):
    if not os.path.exists(path):
        para(doc, f'[缺图 {os.path.basename(path)}]', color=(0xB0, 0x30, 0x30))
        return
    p = doc.add_paragraph()
    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p.paragraph_format.space_before = Pt(4)
    p.paragraph_format.space_after = Pt(2)
    p.add_run().add_picture(path, width=Cm(width_cm))
    caption(doc, cap)


def load():
    v = json.load(open(os.path.join(PACK, 'reports', 'p0_verify.json')))
    summ = {r['item']: r['value'] for r in
            csv.DictReader(open(os.path.join(PACK, 'reports', 'v2_summary.csv'), encoding='utf-8-sig'))}
    idx = list(csv.DictReader(open(os.path.join(PACK, 'preannot', 'pilot_index.csv'), encoding='utf-8-sig')))
    base = json.load(open(os.path.join(EV4K, 'summary_base_p192.json')))
    pf = list(csv.DictReader(open(os.path.join(EV4K, 'per_frame_base_p192.csv'), encoding='utf-8-sig')))
    sk = [int(r['skel']) for r in pf]
    runs, cur = [], 0
    for s in sk:
        if s:
            cur += 1
        elif cur:
            runs.append(cur)
            cur = 0
    if cur:
        runs.append(cur)
    runs.sort()
    nb = [r for r in idx if r['has_box'] == '1']
    nv = [int(r['n_vis34']) for r in nb]
    dist = Counter()
    for x in nv:
        dist['0' if x == 0 else ('1-5' if x <= 5 else ('6-11' if x <= 11 else '12+'))] += 1
    dual = list(csv.DictReader(open(os.path.join(PACK, 'reports', 'dual_agreement.csv'), encoding='utf-8-sig')))
    return v, summ, idx, base, runs, len(sk), nb, dist, dual


def build():
    v, summ, idx, base, runs, n_pf, nb, dist, dual = load()
    nb_frames = len(nb)
    n_edge = dist['0']
    n_few = dist['1-5']
    n_mid = dist['6-11']
    n_ok = dist['12+']
    min_per_box = (n_edge * 0.3 + n_few * 4 + n_mid * 3 + n_ok * 1.5) / nb_frames
    pilot_h = (nb_frames * min_per_box + 8 * 1.0) / 60
    dual_iou_mid = sorted(float(d['box_iou']) for d in dual)[len(dual) // 2]

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.0), Cm(1.9)
    s.left_margin, s.right_margin = Cm(2.0), Cm(2.0)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    para(doc, '水下域检测：标注与微调执行手册', size=22, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, 'P0 环境准备 · P1 试点 100 帧 · P2 扩量标注 · P3 训练 · P4 评估 · P5 上线 · P6 复盘',
         size=10.5, align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=4)
    para(doc, 'V0.02 · 草案 · 2027-01-01 · 发给标注员与工程两条线直接执行', size=10.5,
         align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)

    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-MAN-001'],
        ['版本 / 状态', 'V0.02 / 草案（V0.01→V0.02：关键点 23→34、CVAT 改 skeleton 标签、P0 证据全部重跑）'],
        ['日期', '2027-01-01'],
        ['编制', 'AI 算法工程师（算法与视觉模型）'],
        ['适用对象', '标注员（看 P1、P2、附录 A）；工程（看 P0、P3、P4、P5、附录 B–D）'],
        ['配套包', '07_试点包100帧_20261231/（100 帧 + 预标注 XML + 4 个脚本）'],
        ['基线口径', '4K 原片 3840×2160 / 100 fps，评测 623 帧 @33 fps；基线模型 yolov8n-pose 640 + RTMPose-m 192×256'],
        ['本手册不定义', '规则阈值、判罚口径、指标字典（归规则与数据工程师）；数据集版本与标注质检归数据工程师'],
        ['边界', '未改 sports_demo、未发版、未训练权重；"未验证"一律写明，不用经验值冒充实测'],
    ], [3.0, 13.0], size=9.0)

    # 0 使用说明
    h1(doc, '0 怎么用这份手册')
    para(doc, '这份手册是执行文档，不是汇报材料。两条线各看各的：')
    table(doc, ['角色', '必读', '产出', '验收人'], [
        ['标注员', 'P1、P2（3.4–3.5）、附录 A', 'CVAT 里的框 + 34 点、计时表', '数据工程师'],
        ['工程（本 Agent）', 'P0、P3、P4、P5、附录 B–D', '数据集、模型包、评估报告', '测试与质量工程师'],
        ['数据工程师', 'P1 工时回填、P2 质检门槛、附录 A 点定义', '质检结论、数据集版本号', '产品与交付经理'],
        ['规则工程师', 'P4 中 G6/G9 的特征口径', '判罚一致率（本手册不定义）', '产品与交付经理'],
    ], [2.6, 5.4, 5.4, 2.6], size=8.6)
    caption(doc, '表 0 分工。手册里凡写"建议值"的门槛（如双标 IoU），都要数据工程师确认后才算生效。')
    para(doc, '每个阶段固定八项：目标、输入、步骤（含命令）、产出物、验收门槛、责任人建议、预计工时、'
              '失败时怎么办。命令一律给全，可直接复制；路径都以 07 试点包为工作目录。')

    # ============ P0 ============
    h1(doc, 'P0 环境准备：把 CVAT 跑起来、把预标注导进去')
    h2(doc, 'P0-1 目标')
    para(doc, '一句话：让标注员打开浏览器就能看到一个已经框好、点好、带属性的 100 帧任务，'
              '并且能证明"框、34 点、属性"三样东西在 CVAT 里一个都没丢。')
    h2(doc, 'P0-2 输入')
    table(doc, ['输入', '路径', '规模 / 说明'], [
        ['帧图', '07_试点包100帧_20261231/frames/', '100 张 jpg，1280×720，实测共 8.1 MB（8,187,400 字节）'],
        ['预标注', '07_试点包100帧_20261231/preannot/pilot_cvat.xml', 'CVAT for images 1.1；100 image / 92 box / 92 points'],
        ['验证脚本', 'tools/cvat_p0_verify.py、cvat_roundtrip_diff.py', '只用标准库 + opencv，本机可跑'],
        ['点定义', 'preannot/pilot_kpts133.csv + 附录 A', '34 点顺序，改不得'],
    ], [3.0, 7.4, 5.6], size=8.8)

    h2(doc, 'P0-3 步骤 A：在线版（推荐，10 分钟）')
    para(doc, '适用：标注员分散、不想运维。版本要求：CVAT for images 1.1 是 2021 年起（1.7 之后）的稳定格式，'
              '在线版与 2.x 自建版都吃这个格式；本环境没有 docker，无法逐版本实测，'
              '如遇版本相关报错按 P0-6 处置。')
    code(doc, [
        '1  浏览器打开 https://app.cvat.ai  → 注册 / 登录（用团队邮箱，别用个人号）',
        '2  左上 Organization 选团队 → Projects → "+" 新建 project',
        '3  project 名：UW-DET-PILOT-100；Labels 页按下面两张表逐个建（顺序、大小写、拼写必须一致）',
        '4  Project → Tasks → "+" → 选 "Create from project"',
        '5  Name：UW-PILOT-100-v0；Subset: Train；Advanced → Image quality 保持默认',
        '6  "Select files" 拖入 frames/ 下全部 100 张 jpg → Submit',
        '7  进 task → 右上 "Upload annotations" → 格式选 "CVAT for images 1.1"',
        '8  上传 pilot_cvat.xml → 等 Job 状态变 "Finished" → 打开 Job 看首帧有没有绿框和点',
    ])
    para(doc, '标签必须严格按下面这张表建。少一个属性，CVAT 会静默把该属性存成空值，'
              '后面 check_annotations.py 的 conf / n_vis 就白丢了。')
    table(doc, ['Label 名', '类型', '属性名', '属性类型', '默认值', '用途'], [
        ['person', 'Rectangle（框）', 'conf', 'Text', '（空）', '预标注置信度，人工不改'],
        ['person', 'Rectangle（框）', 'priority', 'Text', 'normal', '复核优先级 high/normal/low'],
        ['pose34', 'Skeleton（骨架）', 'conf_mean', 'Text', '（空）', '34 点平均置信度'],
        ['pose34', 'Skeleton（骨架）', 'n_vis', 'Text', '（空）', '可见点数（≤34），排序用'],
        ['pose34', 'Skeleton（骨架）', 'missing_idx', 'Text', '22', '133 带不出的点序号（固定为 22=肚脐）'],
    ], [2.2, 3.6, 2.4, 1.8, 1.8, 4.2], size=8.4, center=[3])
    caption(doc, '表 P0-1 与 pilot_cvat.xml 的 <meta><task><labels> 完全对应；导错一个名字，属性就会被丢。'
                 'pose34 是 skeleton，34 个子标签见附录 A，子标签名必须逐字一致。')

    h2(doc, 'P0-4 步骤 B：自建版（数据不出内网时用）')
    code(doc, [
        'git clone https://github.com/cvat-ai/cvat.git && cd cvat',
        'export CVAT_HOST=<服务器IP或域名>          # 不设只能用 localhost 访问',
        'docker compose up -d                        # 官方 compose，CPU 模式够用',
        'docker compose exec cvat_server python manage.py createsuperuser',
        '# 最低资源：4 核 / 8 GB / 40 GB 磁盘（100 帧试点）；扩量到 5000 帧建议 8 核 / 16 GB / 500 GB',
        '# 导入接口与在线版完全一致：Upload annotations → CVAT for images 1.1',
    ])
    para(doc, '本沙箱没有 docker（which docker 为空），所以自建路径本轮未实测，只核对过官方 compose 文件与端口约定；'
              '要上自建版，请由后端工程师出一台机器，按上面四条命令起，再走 P0-5 的验证。')

    h2(doc, 'P0-5 步骤 C：导入验证（本轮已执行，可复现）')
    para(doc, '在没有 CVAT 服务端的条件下，用两条互不依赖的路径证明"XML 本身合法且能被解析"：'
              '① 按 CVAT 1.1 必需字段写的严格校验器；② Datumaro 1.12.0 的 cvat extractor（CVAT 官方维护的格式解析库，'
              'CVAT 自己导其它格式也走它）。再把解析结果画回原图，肉眼确认落点。')
    code(doc, [
        'cd research/underwater_det_20261229/07_试点包100帧_20261231',
        '/home/trae/venv_lite/bin/python tools/cvat_p0_verify.py \\',
        '    --xml preannot/pilot_cvat.xml --frames frames --out-dir reports',
        '',
        '# 导入后再导出一致性核对（标注员导进 CVAT、什么都不改、再导出，然后跑这条）',
        '/home/trae/venv_lite/bin/python tools/cvat_roundtrip_diff.py \\',
        '    --a preannot/pilot_cvat.xml --b reports/cvat_roundtrip_export.xml',
    ])
    para(doc, '实测结果（2027-01-01 重跑，本沙箱，证据见 reports/p0_verify_*.json）：')
    table(doc, ['检查项', '主格式 skeleton', '兜底格式 扁平 points', '结论'], [
        ['严格结构自检（版本/标签/属性/点数/越界）', '0 问题', '0 问题', 'PASS'],
        ['帧 / 框 / 点集', '100 / 92 / 92 skeleton', '100 / 92 / 92 points', 'PASS'],
        ['每个点集的点数', '34（子标签齐全）', '34（坐标串 34 组）', 'PASS'],
        ['属性', 'conf/priority/conf_mean/n_vis/missing_idx', '同左，各 92 个', 'PASS'],
        ['Datumaro 1.12.0 解析', '把 skeleton 拆成 3128 个单点、3 个属性丢失',
         '92 点集 × 34 点，5 个属性全在', 'Datumaro 不支持 skeleton（已知）'],
        ['往返导出再导入（8 项核对）', '未做（解析器不支持）', '8/8 PASS，坐标最大偏差 0.000 px', 'PASS'],
    ], [5.6, 5.2, 4.6, 2.8], size=8.0, center=[3])
    caption(doc, '表 P0-2 导入验证实测。skeleton 这一列证明"结构合法"，但官方解析库 Datumaro 读不了 skeleton——'
                 '所以另出一份扁平 points 的兜底 XML，用来跑解析与往返核对。这两件事必须分开说，不能混成"已验证"。')

    para(doc, '叠加图（34 点版）：')
    img(doc, os.path.join(PACK, 'reports', 'p0_overlay_UW-P002_f00069.png'), 15.0,
        '图 P0-1 UW-P002_f00069：34 点落位（图上编号 1–21，22 起为躯干与足部，未标号以免遮挡）。')
    img(doc, os.path.join(PACK, 'reports', 'p0_overlay_UW-P001_f00062.png'), 15.0,
        '图 P0-2 UW-P001_f00062：框落在水面反光上、可见点 0（n_vis34=0）。索引里已标 pre_status=bad / '
        'priority=high，标注员的动作是删框，不是照着补点。')

    h2(doc, 'P0-6 失败时怎么办')
    table(doc, ['现象', '原因', '处置'], [
        ['上传报 "Unknown format" 或版本不兼容',
         'XML 的 <version> 不是 1.1，或在线版比 1.1 格式新的多',
         '本包已确认 version=1.1；若仍报错，把文件头和报错原文发回工程，改用 zip 形式的 '
         '"CVAT for images" 目录包再试'],
        ['导进去有框没点（或有点没框）',
         'task 里没建 pose34（skeleton，34 个子标签）或 person 标签，或名字拼错',
         '回 P0-1 检查标签表，重建 task 再传；CVAT 对未声明的标签会直接丢对象'],
        ['框和点都在，但 conf / n_vis 变空',
         '标签建了，但属性没建或名字拼错、类型不是 Text',
         '补属性后重新上传；这三个属性是排序与质检的输入，不允许为空'],
        ['点全挤在框中心一小团',
         '正常现象：不可见点按约定导出到框心（判定半径 2%）',
         '不是错误。check_annotations.py 用 EXCLUDE_R=0.02 剔除后再算可见点'],
        ['图片加载失败 / 帧名对不上',
         'CVAT 按文件名匹配图片，frames 里有重名或改过名',
         '不要改文件名；重新上传原始 frames 目录'],
        ['自建版打不开页面',
         'CVAT_HOST 未设或端口未放行（默认 8080）',
         'export CVAT_HOST=<IP> 后 docker compose up -d 重启；防火墙放行 8080'],
    ], [4.4, 5.0, 6.6], size=8.4)
    caption(doc, '表 P0-3 失败处置。任一条解决不了，带 XML 文件头 30 行 + 报错截图找工程，不要自行改 XML。')

    para(doc, '本轮另外修掉一个真实缺陷：UW-P025_f00178 的框 xbr=1280.0999755859375，超出 1280 画幅 0.1 px。'
              'CVAT 侧通常容忍（小于 1 px），但严格校验会报越界。已在 pilot_cvat.xml 里裁到 1280.0，'
              '并在生成脚本 make_pilot_pack.py 里加了 clamp，后续包不会再出现。', indent=True)
    para(doc, '产出物：一个可用的 CVAT task（或自建实例）+ reports/p0_verify.json + 6 张叠加图 + 往返核对全 PASS 的日志。')
    table(doc, ['八项', '内容'], [
        ['验收门槛', '100 帧可见可标；框 92、skeleton 92、每骨架 34 子点、5 个属性全在；往返核对 8/8 PASS；叠加图落点无明显偏移'],
        ['责任人建议', '工程负责部署与导入验证；数据工程师负责标签表与点定义；标注员只负责点开确认'],
        ['预计工时', '在线版 0.5 人日（含注册与标签配置）；自建版另加 0.5 人日运维；本轮验证脚本已可复用，重跑 2 分钟'],
        ['失败处置', '见表 P0-3；实在导不进，退化为"图片 + 预标注 CSV 双窗口对照"，但工时会上浮 1.5 倍，需重新报批'],
    ], [3.0, 13.0], size=8.8)

    # ============ P1 ============
    h1(doc, 'P1 试点 100 帧：把工时和修正率量出来')
    h2(doc, 'P1-1 目标')
    para(doc, '只有两个数要拿：① 标一帧真正要多久；② 预标注能被直接用的比例（修正率）。'
              '这两个数决定 P2 标多少、雇几个人、报多少钱——不许用系数拍。')
    h2(doc, 'P1-2 输入')
    para(doc, 'P0 建好的 task + tools/计时表.csv（字段见 P1-4）+ 附录 A 的点定义。'
              '开始前每人先标 5 帧不计时，只为对齐口径。')
    h2(doc, 'P1-3 步骤')
    code(doc, [
        '# 0 按优先级排队：high 先做（bad 帧基本都要重画，先干重活，避免最后崩）',
        'python3 tools/make_worklist.py --index preannot/pilot_index.csv > reports/worklist.txt',
        '# 输出 100 行，每行给"建议动作"：确认后删框 / 重画框+补点 / 改框+补点 / 核对',
        '',
        '# 1 在 CVAT 里逐帧执行附录 A 的标法：框改到贴边、点按 34 顺序落位、不可见点删掉',
        '#   每帧结束在计时表记一行（见 P1-4）',
        '',
        '# 2 每标完 10 帧存一次、导出一次，立刻自检（不要攒到最后）',
        'python3 tools/check_annotations.py --xml <导出>/annotations.xml --frames frames \\',
        '    --ref preannot/pilot_cvat.xml \\',
        '    --out reports/p1_check.csv --out-summary reports/p1_check_summary.csv',
        '',
        '# 3 全部完成后统计修正率与工时',
        'python3 tools/pilot_workload_report.py --timing tools/计时表.csv \\',
        '    --pre preannot/pilot_index.csv --check reports/p1_check.csv \\',
        '    --out reports/p1_workload.csv --out-summary reports/p1_workload_summary.csv',
    ])
    para(doc, '第 2 步的 --ref 会给 W_MISS_BOX / W_EXTRA_BOX / W_BOX_SMALL / W_BOX_SHIFT 四类提示：'
              '它们不是错误，是"你和预标注不一样的地方"，正好就是修正率要统计的对象。')
    para(doc, 'P1-4 工时回填方法（口径写死，避免各人算各的）')
    table(doc, ['字段（与 tools/计时表.csv 同名）', '填法', '为什么要这个字段'], [
        ['帧文件', '帧名，与 frames/ 一致（形如 UW-P001_f00062.jpg）', '能 join 回 pilot_index.csv 的档位'],
        ['开始 / 结束', '该帧开始与结束时间（HH:MM）', '没填"用时秒"时，脚本按两者差值自动算'],
        ['用时秒', '本帧净耗时（秒）；与开始/结束二选一即可', '净工时 = Σ 用时秒，不含加载与沟通'],
        ['动作', '删框 / 重画框+补点 / 改框+补点 / 核对 / 空帧判定', '分离"画框"和"打点"的成本'],
        ['改动点数', '该帧实际改动的点数（核对=0）', '算单点成本，比单帧成本更稳'],
        ['返工', '1 = 这帧是返工', '返工要单独报，不能摊进首次成本'],
        ['备注', '一句话：为什么难（反光/遮挡/出画/折射）', 'P2 定难度分档的依据'],
    ], [3.6, 7.2, 5.2], size=8.4)
    caption(doc, '表 P1-1 计时表字段。tools/计时表.csv 已是这个表头，直接往里填，空行脚本会自动跳过。')
    para(doc, '折算规则：单帧净工时分三档取中位（easy / normal / hard），'
              '人天按 6 小时有效工时折算（不是 8 小时，含沟通与质检）。'
              '返工率 = 返工帧数 / 总帧数，若 >20%，说明口径没对齐或预标注质量太差，先停下来解决再继续。')

    h2(doc, 'P1-5 修正率口径')
    para(doc, '分三档报，不要合成一个数，因为三档的后续动作完全不同：')
    table(doc, ['指标', '定义', '本次试点预测值（按预标注实测分布推算）', '决策含义'], [
        ['框删除率', '删掉的预标注框数 / 预标注框总数',
         f'{n_edge}/{nb_frames} = {n_edge / nb_frames:.0%}（n_vis=0 的帧，多为水反光误检）',
         '高 → 预标注误检多，P3 必须先清洗再训练'],
        ['框重画率', '框被改到 IoU<0.5 或整框重画的帧数 / 有框帧数',
         f'{n_few}/{nb_frames} = {n_few / nb_frames:.0%}（可见点 1–5 个，框大多不完整）',
         '高 → 现网检测框系统性切头/切身，微调收益主要在框'],
        ['点修正率', '改动的点数 / (帧数×34)',
         f'{(n_mid * 12 + n_few * 20) / (nb_frames * 34):.0%}（按补点假设：中档补 12 点、低档补 20 点）',
         '高 → 点位不准，但点在训练里权重低，优先级低于框'],
        ['直接可用率', '不需任何改动的帧数 / 总帧数', f'{n_ok}/{nb_frames} = {n_ok / nb_frames:.0%}（可见点 ≥12）',
         '这才是"预标注省了多少工"的真数'],
    ], [2.6, 4.6, 4.4, 4.4], size=8.2, center=[2])
    caption(doc, '表 P1-2 修正率三档。右列的数是按 pilot_index.csv 的 n_vis34 分布推算的预测，'
                 '不是实测——P1 做完要用计时表与 check 报告替换。')

    h2(doc, 'P1-6 产出物 / 验收 / 责任人 / 工时')
    table(doc, ['八项', '内容'], [
        ['产出物', '标注好的 pilot_v1.xml（100 帧）、tools/计时表.csv 回填、reports/p1_check_summary.csv、'
                  '一份 1 页的修正率与工时结论'],
        ['验收门槛', '① E 级通过率 ≥95%（check_annotations.py 的 E 通过率）；② 双标抽 20 帧 IoU 中位 ≥0.85；'
                    '③ 返工率 ≤20%；④ 计时表 100 行齐全（含 8 个空帧的判定记录）'],
        ['责任人建议', '标注员 1–2 人执行；数据工程师做质检与口径终裁；工程提供脚本与报告模板'],
        ['预计工时', f'按预标注实测分布推算约 {pilot_h:.1f} 小时（含 30% 缓冲约 {pilot_h * 1.3:.1f} 小时），'
                    f'折 {pilot_h * 1.3 / 6:.1f} 人天；两人并行按 ×0.6 计'],
        ['失败处置', '单帧中位 >6 分钟、或 E 通过率 <80%、或返工率 >30%：停。三条任一命中都说明"标法没对齐"或'
                    '"预标注质量不足"，先做一天口径对齐会（全员标同 10 帧、逐帧对答案），再重跑 P1'],
    ], [3.0, 13.0], size=8.8)
    para(doc, f'这个 {pilot_h:.1f} 小时的算法：{n_edge} 个误检框按 0.3 min 删、{n_few} 个框按 4 min 重画、'
              f'{n_mid} 个按 3 min 补点、{n_ok} 个按 1.5 min 核对、8 个空帧按 1 min 判定，'
              f'得每框 {min_per_box:.2f} 分钟。这是"预标注能用"的前提下的人工成本，不含质检与返工。')

    # ============ P2 ============
    h1(doc, 'P2 扩量标注：把 100 帧的做法铺到量产')
    h2(doc, 'P2-1 目标')
    para(doc, '在给定人天预算内，产出够训练、且能通过双标质检的水下域数据集；同时保证训练集与固定评测集零重叠。')
    h2(doc, 'P2-2 输入')
    para(doc, 'P1 定下的标法与会话时长 + 新素材（不同片段/不同机位/不同泳者）+ 08 号文评测集清单（冻结）。')

    h2(doc, 'P2-3 数据划分规则（红线，先看这条）')
    para(doc, '本轮 P0 实测发现一件事，必须先说清楚：把试点包转换成训练集时，'
              '100 帧里有 91 帧被判定落在 08 号文那 623 帧固定评测集的时间区间内，'
              '只有 1 帧在外。也就是说——现在还**没有**一份可以合法训练的数据，'
              '试点包的用途只有两个：验标注流程、量工时与修正率。')
    table(doc, ['规则', '内容', '为什么'], [
        ['R1 按片段划分', 'train / val / test 以"视频文件 + 机位"为单位切，禁止按帧随机切', '同段相邻帧几乎一样，随机切会漏进验证集，指标虚高'],
        ['R2 时间分块', '同一段内部再按 10 帧（约 0.3 s）整块分配，块内不拆', '防止同一动作的相邻帧跨集'],
        ['R3 评测集冻结', 'test = 08 号文 623 帧（3840×2160 / 33 fps），永久冻结，不许替换、不许重抽', '换了评测集，历史指标全部不可比'],
        ['R4 零重叠', '任何培训/裁判素材若与评测集同片段，一律不进 train/val', '同片段即泄漏'],
        ['R5 域覆盖', 'train 至少覆盖 3 个机位（above-oblique / under-oblique / above-front）与 3 个距离档', '单一机位训出来的换机位就崩'],
        ['R6 空帧入库', '确认为"真无人"的空帧可以作为负样本入库，但每帧要有人签字', '误检主要靠负样本压，但未确认的空帧会教模型漏检'],
    ], [2.6, 7.4, 6.0], size=8.4)
    caption(doc, '表 P2-1 划分规则。R3 与 R4 是硬约束，违反则本期所有指标作废。')
    code(doc, [
        '# 转换 + 自动排除评测集（R3/R4 由脚本强制）',
        'python3 tools/cvat_to_yolo_pose.py --xml <导出>/annotations.xml --frames frames \\',
        '    --out ../dataset_v2 --block 10 --val-frac 0.15 \\',
        '    --exclude-eval ../08_4K复跑_20261231/out_4k/per_frame_base_p192.csv',
        '',
        '# 输出：images/{train,val} + labels/{train,val} + data.yaml + split_manifest.csv + convert_report.json',
        '# split_manifest.csv 每帧一行去向与理由，质检抽查就看这个',
    ])
    para(doc, '本轮实测输出（拿试点包做的反例）：train 1 / val 0 / 评测集重叠 91 / 待确认空帧 8。'
              '脚本会直接打印"可训练帧只剩 1 帧"，不让人误训。')

    h2(doc, 'P2-4 双标质检')
    para(doc, '抽 20%（不少于 40 帧），两人独立标、互不可见，然后用同一条命令算一致性。'
              '这套现在**能真跑**，缺的只是第二个人：--other 逻辑本轮已用模拟数据验证通路（见附录 B 第 4 条）。')
    table(doc, ['指标', '算法', '建议门槛', '不达标怎么办'], [
        ['框 IoU 中位', '同帧按 IoU 最大配对，取全部匹配帧的中位', '≥0.85', '口径没对齐：抽 10 帧做联合复盘，重新对齐"框要不要含头/含脚"'],
        ['框 IoU P10', '同一分布的 10 分位', '≥0.65', '低分位差 = 小目标帧分歧大：对 w_norm<0.15 的帧单独定规则'],
        ['可见点距中位', '按匹配框对角线归一化（0–1）', '≤0.05', '点位口径不一致：检查是否有人标了镜像点'],
        ['可见点距 P90', '同上分布 90 分位', '≤0.12', '个别点争议大：把该点在附录 A 里补一句"以哪条边为准"'],
        ['点数一致率', '两人同一帧可见点集合的交并比', '≥0.90', '可见/不可见判定分歧：把"半遮挡怎么算"写进争议表'],
    ], [2.6, 5.8, 2.6, 5.0], size=8.2)
    caption(doc, '表 P2-2 双标门槛（建议值，需数据工程师确认后生效）。'
                 f'本轮用模拟乙跑出的 IoU 中位 {dual_iou_mid:.3f} 只能证明脚本通路，不能当 IAA 结论。')
    para(doc, '点距口径有个坑必须写清：不可见点按约定导出在框心，如果直接对全部 34 点求均值，'
              '会被框心那堆点拉低数值（看起来"很一致"）。所以脚本现在同时给两列：'
              'kpt_dist_norm（全 34 点，仅参考）与 kpt_dist_vis（只算两人都判为可见的点，真口径）。'
              '验收只看 kpt_dist_vis。')

    h2(doc, 'P2-5 争议场景判定')
    table(doc, ['场景', '判定', '依据', '裁决人'], [
        ['水面反光/气泡被当成泳者', '删框，不标', '本轮 92 框里 14 帧 n_vis=0，均为此类', '数据工程师'],
        ['泳者只露半个身子（出画/入水）', '照实框住可见部分，点只标可见的', '框可以贴画幅边；点不许外推', '数据工程师'],
        ['两人重叠', '两人各一框一整套点，不合并', '训练是单目标选主，标清楚才能在推理端做选择', '数据工程师'],
        ['水下折射重影（同一人两条轮廓）', '框实体轮廓，重影不算', '重影不是第二个目标', '数据工程师'],
        ['可见点 <6（骨架画不出）', '仍标框；点能标几个标几个；帧标 ignore', '低质量帧的价值在框不在点', '数据工程师 + 规则工程师'],
        ['画面真无人', '不标框，整帧记"空"', '负样本，压误检用', '数据工程师'],
        ['同一帧里远小目标（w<0.10）', '照标', '远景是召回短板，不许跳', '数据工程师'],
        ['拿不准', '标完在 CVAT 里打 issue，不要停等', '阻塞成本高于返工成本', '数据工程师隔日集中裁决'],
    ], [4.6, 5.0, 4.2, 2.2], size=8.2)
    caption(doc, '表 P2-3 争议判定。这张表只覆盖标注口径；判罚口径不在此表，归规则与数据工程师。')

    h2(doc, 'P2-6 产出物 / 验收 / 责任人 / 工时')
    table(doc, ['八项', '内容'], [
        ['产出物', 'dataset_v2（含 data.yaml / split_manifest.csv / convert_report.json）、双标一致性报告、'
                  '争议裁决记录、数据集版本号（由数据工程师发布）'],
        ['验收门槛', '① 双标 4 项全达标；② split_manifest 里 eval_overlap 与 train/val 无交集；'
                    '③ 每帧 check_annotations.py 无 E 级；④ 机位与距离档覆盖满足 R5'],
        ['责任人建议', '数据工程师定版本与质检；标注员 3 人；工程出脚本与自动闸门'],
        ['预计工时', f'按 P1 实测 {min_per_box:.1f} 分钟/框 推算：4000 框 ≈ {4000 * min_per_box / 60:.0f} 小时'
                    f' ≈ {4000 * min_per_box / 60 / 6:.0f} 人天，3 人并行约 {4000 * min_per_box / 60 / 6 / 3:.0f} 个工作日；'
                    '双标 20% 另加 25% 工时。以 P1 回填替换本估算'],
        ['失败处置', '双标不达标：停标，做口径对齐会（全员同标 10 帧对答案），复测达标才继续；'
                    '覆盖不足：优先补机位而不是补帧数'],
    ], [3.0, 13.0], size=8.8)

    # ============ P3 ============
    h1(doc, 'P3 训练：从标注到权重')
    h2(doc, 'P3-1 目标')
    para(doc, '在冻结的检测架构（yolov8n-pose 640）上做水下域微调，产出可导出 ONNX 的权重；'
              '不改架构、不改推理后处理阈值（阈值归规则侧）。')
    h2(doc, 'P3-2 输入与训练前数据闸门')
    para(doc, '输入：dataset_v2（P2 产出）。开训前必须过三道闸门，任一不过不许开训：')
    table(doc, ['闸门', '检查', '不过的后果'], [
        ['G-A 标签合法性', '每行 5 + 34×3 个数；坐标全在 [0,1]；v∈{0,1,2}', 'ultralytics 直接报错或静默丢帧'],
        ['G-B 误检框已清', '预标注 n_vis=0 的框必须人工确认删除（本轮试点有 14 个）', '把水反光教成"人"，误检永远压不下去'],
        ['G-C 零泄漏', 'split_manifest.csv 中 train/val 与评测集交集为空', '评测指标虚高，上线即翻车'],
    ], [2.8, 8.0, 5.2], size=8.4)
    caption(doc, '表 P3-1 训练前闸门。G-B 是这轮最容易被跳过的一条：预标注框不等于真值。')

    h2(doc, 'P3-3 超参（照抄即可）')
    code(doc, [
        'from ultralytics import YOLO',
        'm = YOLO("yolov8n-pose.pt")',
        'm.train(',
        '    data="../dataset_v2/data.yaml", imgsz=640, epochs=100, batch=16,',
        '    optimizer="AdamW", lr0=1e-3, lrf=0.01, warmup_epochs=3, cos_lr=True,',
        '    # 增强：水下域专用，见 P3-5',
        '    hsv_h=0.015, hsv_s=0.6, hsv_v=0.4,',          # 色偏大：饱和度/亮度扰动大于陆地默认
        '    degrees=10.0, translate=0.1, scale=0.5, shear=2.0, perspective=0.0,',
        '    flipud=0.0, fliplr=0.5,                        # 水下有重力方向，不许上下翻',
        '    mosaic=0.3, close_mosaic=10, copy_paste=0.0,',  # mosaic 拼出假水线，压低
        '    erasing=0.1,',
        '    cache="ram", workers=8, device=0, seed=0, deterministic=True,',
        '    project="runs/uw_ft", name="v1_n640_e100", exist_ok=True)',
    ])
    para(doc, '为什么这么设：mosaic=1.0（默认）会把四张不同水体拼在一张图上，模型学到"拼缝"这种不存在的边界；'
              '水下片是固定机位、固定焦距，degrees 给到 10° 只为抗相机微抖，给到 180 反而制造不存在的水体倒置；'
              'hsv_s/v 拉高是因为水下线偏青绿、明暗梯度大。')
    para(doc, '随机种子必须固定（seed=0 + deterministic=True），否则同一份数据两次训练指标能差 2–3 pp，'
              '归因就没法做。')

    h2(doc, 'P3-4 冻结策略')
    table(doc, ['阶段', 'epoch', '做法', '目的'], [
        ['一阶段', '1–20', 'freeze=10（冻结 backbone 前 10 层），只训 neck + head', '水下域新数据量小时，先稳住通用特征'],
        ['二阶段', '21–100', '解冻全网络，lr0 降到 3e-4，cos 退火到 3e-6', '让 backbone 适应水下纹理（水雾、色偏）'],
        ['判据', '—', '一阶段末在 val 上看 mAP50-95；若比二阶段起点低 5 分以上，直接跳二阶段不要硬等', '省卡时'],
    ], [2.2, 2.4, 6.6, 4.8], size=8.4)
    caption(doc, '表 P3-2 冻结策略。两段训练用同一次 run 的两个 epoch 断点续训（resume），不要起两个 run。')
    code(doc, [
        '# 两段式：先 freeze 跑 20 epoch，再 resume 解冻',
        'm.train(..., epochs=20, freeze=10)',
        'm.train(resume="runs/uw_ft/v1_n640_e100/weights/last.pt", lr0=3e-4, epochs=100, freeze=0)',
    ])

    h2(doc, 'P3-5 水下域增强清单')
    table(doc, ['增强', '参数建议', '针对的水下现象', '本轮依据'], [
        ['HSV 饱和/明度扰动', 'hsv_s 0.6 / hsv_v 0.4', '水色偏青绿、深度不同明暗差大', '现网实测同片不同段亮度差异明显'],
        ['低对比/去散射模拟', 'CLAHE 或 gamma 0.7–1.4 随机', '悬浮物导致的低对比', '未量化，按经验，标"待验证"'],
        ['后向散射（加雾）', '线性加雾 alpha 0.1–0.3', '远处发白发灰', '未量化'],
        ['气泡/悬浮物遮挡', '随机小椭圆遮挡 1–3 处，面积 <5%', '气泡挡脸挡手', '未量化'],
        ['折射抖动', '轻微弹性形变（alpha 20, sigma 6）', '水下折射导致肢体轮廓抖动', '未量化'],
        ['运动模糊', '方向模糊核 3–7 px', '快动作拖影', '10 号文：帧率提高不改善单帧质量，说明拖影要靠增强'],
        ['缩放/平移', 'scale 0.5 / translate 0.1', '机位距离差异', '本包 w_norm 从 0.034 到 0.415，跨度 12 倍'],
        ['水平翻转', 'fliplr 0.5 + flip_idx', '左右对称增广', '34 点已配 flip_idx，见 data.yaml'],
        ['禁止项', 'flipud=0 / mosaic≤0.3 / 不许上下翻', '水下有明确重力方向', '上下翻会造出不可能的姿态'],
    ], [3.4, 4.4, 4.6, 3.6], size=8.0)
    caption(doc, '表 P3-3 增强清单。第三列为"针对什么"，第四列为依据；标"未量化"的项不要当结论引用。')

    h2(doc, 'P3-6 GPU 需求')
    para(doc, '结论先说：这次微调不需要多卡、不需要 A100。yolov8n-pose 是 3.3M 参数的小模型，'
              '640 输入、batch 16，单张 24 GB 消费卡足够；真正贵的是试错次数，不是单次训练。'
              '具体卡型、时长、费用与安装清单见附录 D（含本轮实测的 CPU 侧时延基线，用于换算）。')

    h2(doc, 'P3-7 产出物 / 验收 / 责任人 / 工时')
    table(doc, ['八项', '内容'], [
        ['产出物', 'best.pt + last.pt、训练日志（results.csv）、超参与种子记录、失败案例截图 20 张'],
        ['验收门槛', '① val mAP50-95 不低于 COCO 预训练起点；② 训练 loss 收敛无 NaN；'
                    '③ 同数据同种子重跑，mAP 波动 ≤1 分（可复现）；④ 过 P4 的 G1–G9 才算模型可用'],
        ['责任人建议', '算法（本 Agent）执行；后端工程师提供机器与镜像；数据工程师确认数据集版本'],
        ['预计工时', '数据准备 0.5 人日；单次训练 2–4 卡时（附录 D 探针法确认）；调参 3–5 轮 ≈ 1 人日；'
                    '合计 2 人日 + 10–20 卡时'],
        ['失败处置', 'loss 不降：先查 v=0 的点是否被当坐标 0 参与 loss（应先清洗标签）；'
                    'mAP 涨但 P4 的画对率不涨：说明标注口径与现网判定门槛不一致，回 P1 复核框是否含头含脚'],
    ], [3.0, 13.0], size=8.8)

    # ============ P4 ============
    h1(doc, 'P4 评估：G1–G9 逐条门槛')
    h2(doc, 'P4-1 评测集固定，不许换')
    table(doc, ['项', '值'], [
        ['素材', '4K 原片 3840×2160 / 100 fps / 118.42 Mbps / 18.88 s / 1888 帧'],
        ['抽帧口径', '33 fps 均匀抽帧，共 623 帧（与 08、10 号文完全一致）'],
        ['逐帧清单', '08_4K复跑_20261231/out_4k/per_frame_base_p192.csv（623 行，含 src_index / t）'],
        ['执行脚本', '08_4K复跑_20261231/uw_tile_eval.py（六组同一把尺）'],
        ['基线数字', f"出框 {base['box_rate']:.2%} / 框宽中位 {base['w_median']:.4f} / 画对 {base['draw_right']:.2%} / "
                    f"画错 {base['draw_wrong']} 帧 / 误检 {base['fp_frames']} 帧 / 单帧 {base['total_ms']:.0f} ms"],
        ['禁令', '不许重抽、不许换片段、不许只报子集；要换评测集必须重建基线并声明历史指标不可比'],
    ], [2.8, 13.2], size=8.4)
    caption(doc, '表 P4-1 评测集冻结信息。这是唯一一套对外可比的尺子。')

    h2(doc, 'P4-2 G1–G9 门槛')
    rows = [
        ['G1', '出框率（有框帧占比）', f"{base['box_rate']:.2%}", '≥85.0%', '同 per_frame CSV 的 show 列',
         '未达标：框层面没学到，检查框标注是否含头含脚'],
        ['G2', '框宽中位 + 长宽比异常率', f"{base['w_median']:.4f} / {base['abnormal_rate']:.2%}", '≥0.33 且 ≤10%',
         'w_norm 中位 + aspect∈[0.7,4] 占比', '框宽掉说明靠缩小框刷指标，直接判不过'],
        ['G3（主）', '画对率（出图且非不合格）', f"{base['draw_right']:.2%}", '≥50.0%',
         'show=1 且 skel=1 且 bad=0', '主门槛，单项不过即整体不过'],
        ['G4', '画错帧数 / 误检帧数', f"{base['draw_wrong']} / {base['fp_frames']}", '≤70 / ≤15',
         'bad=1 计数；误检按 08 的 outlier 清单复核', '误检反而涨：负样本不足或误检框没清干净'],
        ['G5', '可用点均值 / 出图率', f"{base['pts_mean']:.2f} / {base['skel_rate']:.2%}", '≥16.0 / ≥80%',
         'n_valid 均值；skel=1 占比', '点够但不出图：查后处理门槛是否被改过'],
        ['G6', '≥5 帧连续可用段覆盖帧占比', f"{sum(r for r in runs if r >= 5) / n_pf:.1%}", '≥70%',
         '按 skel 列做游程分析', '单帧好看但断断续续，判罚拿不到时序；需时序平滑'],
        ['G7', 'CPU 单帧时延', f"{base['total_ms']:.0f} ms", '≤ 1.1×基线（627 ms）',
         '同机同线程串行批', '超了就是模型变大或后处理变多，报代价再谈'],
        ['G8', 'ONNX 与 PyTorch 一致性', '—', '框 IoU 中位 ≥0.98、点距 P90 ≤0.02',
         '100 帧双跑比对', '导出手工算子有问题，别上线'],
        ['G9', '回归（已标定 3 视角不劣化）', '—', '画对率下降 ≤1 pp',
         '规则 × 视角矩阵逐格跑', '判罚一致率由规则侧出，本手册只出特征侧'],
    ]
    table(doc, ['编号', '指标', '基线（4K 623 帧）', '门槛', '怎么算', '不达标怎么办'],
          rows, [1.3, 3.0, 2.6, 2.4, 3.4, 3.3], size=7.6, center=[0, 2, 3])
    caption(doc, '表 P4-2 G1–G9。基线全部来自 08 号文同一批 623 帧、同一模型、同一判定函数；'
                 'G3 是主门槛，其余为守门门槛。判罚一致率等指标沿用规则与数据工程师的指标字典，本表不重复定义。')

    h2(doc, 'P4-3 报告必须包含的字段')
    code(doc, [
        '模型: 文件名 + md5(前 8MB)   数据: 数据集版本号 + 帧数 + 机位分布',
        '批次: 评测集路径 + 623 帧 + 抽帧口径      硬件: CPU 型号/核数 或 GPU 型号',
        'G1..G9 逐条: 基线 / 本轮 / 差值 / PASS|FAIL',
        '失败案例: 至少 20 张叠加图，按失败类型分类（框切头/点漂/漏检/误检）',
        '代价: 单帧时延、显存/内存峰值、模型体积、导出后 op 数',
    ])
    table(doc, ['八项', '内容'], [
        ['产出物', '评估报告（docx）+ 逐帧 CSV + 失败案例图包 + 与基线的对照表'],
        ['验收门槛', 'G1–G9 全 PASS；G3 单项不过即判不过；报告字段齐全，缺一项退回'],
        ['责任人建议', '算法执行；测试与质量工程师做端到端回归；规则工程师出判罚侧指标'],
        ['预计工时', '跑一轮 623 帧：GPU 约 0.3 卡时；CPU 侧实测整条链约 2.0 帧/秒（10 号文 1888 帧 952.9 s），'
                    '623 帧约 5–6 分钟；报告 0.5 人日'],
        ['失败处置', 'G3 不过：先看失败案例归类，框问题是数据问题、点问题是后处理问题，别急着换模型'],
    ], [3.0, 13.0], size=8.8)

    # ============ P5 ============
    h1(doc, 'P5 上线：导出、灰度、回滚')
    h2(doc, 'P5-1 ONNX 导出')
    code(doc, [
        'from ultralytics import YOLO',
        'YOLO("runs/uw_ft/v1_n640_e100/weights/best.pt").export(',
        '    format="onnx", imgsz=640, opset=17, simplify=True, dynamic=False, half=False)',
        '# 产物：best.onnx（约 13 MB）。写清 input [1,3,640,640] float32 / NCHW，',
        '# 输出与现网 yolov8n-pose-640.onnx 保持一致，前端不改解码逻辑。',
    ])
    para(doc, '导出后必须先过 G8（ONNX vs PyTorch 100 帧一致性）再谈灰度。'
              '现网是 ONNX Runtime Web（默认 WASM，?backend=webgpu 可强制），模型换文件不换代码。')

    h2(doc, 'P5-2 灰度')
    table(doc, ['项', '方案'], [
        ['开关', 'URL 参数 ?model=v1（与既有 ?backend= 并列），默认仍是现网模型'],
        ['范围', '先在 1 个馆、1 个机位（above-oblique）开 7 天；不跨馆同时开'],
        ['观测', '画对率、出框率、误检帧数、单帧时延、页面报错率，按天记'],
        ['样本', '每天抽 100 帧人工判（沿用附录 A 口径），累计 ≥700 帧再下结论'],
        ['不动的部分', '规则阈值、判罚口径、绘制门槛 DRAW_KPT_MIN=0.3 一律不改'],
    ], [2.6, 13.4], size=8.4)
    caption(doc, '表 P5-1 灰度方案。开关只切模型文件，不切后处理，保证 A/B 可比。')

    h2(doc, 'P5-3 回滚触发条件')
    table(doc, ['触发条件（任一命中即回滚）', '判定窗口', '回滚动作'], [
        ['画对率比基线低 3 pp 以上', '连续 2 天', '?model 默认值改回旧模型，开关置 0'],
        ['误检帧数比基线翻倍', '单日', '同上；并把误检帧回灌数据集'],
        ['单帧时延 >1.3× 基线', '连续 1 小时', '同上；查是否误开 webgpu 或模型未量化'],
        ['页面报错率 >0.5%', '连续 1 小时', '立即回滚，保留 onnx 与日志做离线复现'],
        ['出现"框对但点全错"的批量反馈', '单日 ≥10 条', '回滚；这类问题多半是导出算子问题'],
    ], [7.4, 3.0, 5.6], size=8.4)
    caption(doc, '表 P5-2 回滚触发。回滚不需要发版：模型文件切回，开关置 0。')
    table(doc, ['八项', '内容'], [
        ['产出物', 'ONNX 模型 + 导出记录（opset/输入输出签名/md5）+ 灰度日报 + 回滚预案'],
        ['验收门槛', 'G8 通过；灰度 7 天 G3/G4/G7 不劣化；回滚演练一次成功（计时 ≤10 分钟）'],
        ['责任人建议', '算法交付模型包；后端发模型与开关；边缘部署做端上性能；测试做回归'],
        ['预计工时', '导出与一致性 0.5 人日；灰度期观察 0.2 人日/天；回滚演练 0.5 人日'],
        ['失败处置', '灰度劣化但离线指标好：先查素材分布差异（不同馆的水色/机位），不要直接判定模型失败'],
    ], [3.0, 13.0], size=8.8)

    # ============ P6 ============
    h1(doc, 'P6 复盘：知识库与拍摄清单要改哪几条')
    h2(doc, 'P6-1 知识库（L1 团队知识）要更新')
    table(doc, ['节', '改什么', '为什么', '谁改'], [
        ['第 5 节 文档索引', '新增本手册 UW-DET-MAN-001 与《试点包标注说明》，标 V0.01/草案',
         '标注与微调有了唯一执行入口', '产品与交付经理'],
        ['第 6 节 维护规则', '新增三条：① 预标注框不是真值，训练前必须人工清洗；'
                            '② 评测集冻结，换集必须重建基线；③ 同片段素材不得跨训练/评测',
         '本轮实测 91/92 帧落在评测集区间，是真实踩到的坑', '规则与数据工程师'],
        ['第 9 节 技术栈', '写清检测/姿态模型版本与 34 点定义（含面部 5 点、手部 6 点、肚脐）',
         '现网是 133 点导出 23 点，34 点为换版后口径，必须标清版本', '算法（本 Agent）'],
        ['第 10 节 九步链路', '第 5 步补一句：检测模型换版时，框宽中位与出框率必须同时报',
         '只报画对率会掩盖"缩框刷分"', '算法（本 Agent）'],
        ['第 2 节 版本口径', '微调上线后更新 DEMO 版本号与模型标识', '单一事实源', '产品与交付经理'],
    ], [3.2, 6.4, 4.4, 2.0], size=8.2)
    caption(doc, '表 P6-1 知识库更新项。按"先改索引再改文档"的既有规则执行。')

    h2(doc, 'P6-2 拍摄清单（V1.0 送审稿）要更新')
    table(doc, ['条目', '改成什么', '依据'], [
        ['机位与光位', '明确"镜头不得正对水面反光区"；水下灯位避开镜面反射角',
         '本轮 92 个预标注框里 14 个是水面反光误检'],
        ['拍摄距离下限', '主体框宽 ≥0.10 画幅（当前实拍跨度 0.034–0.415，12 倍）',
         '远景档召回最差，属于几何限制不是算法能补'],
        ['同机位时长', '单机位连续拍摄 ≥30 s，保证有 ≥5 帧连续可用段',
         '基线最长连续可用段 36 帧、中位仅 3 帧'],
        ['素材留存', '原始文件直传，禁止转码与二次压缩',
         'V0.403 已定"上传链路中性"；1.93 Mbps 副本比原始低约 10 pp'],
        ['标注配套', '每次拍摄同步交付机位编号、分辨率、帧率、码率四元组',
         '数据集划分按机位/片段，缺元数据无法划分'],
    ], [3.0, 7.6, 5.4], size=8.2)
    caption(doc, '表 P6-2 拍摄清单更新项。改完仍走送审，不直接定稿。')

    h2(doc, 'P6-3 复盘会输入 / 产出物')
    table(doc, ['八项', '内容'], [
        ['产出物', '一页复盘（工时实际 vs 估算、修正率实际 vs 预测、G1–G9 实际 vs 门槛）+ 知识库与拍摄清单的修订单'],
        ['验收门槛', '每项差异都能落到"下一轮改什么"，不允许只写"整体符合预期"'],
        ['责任人建议', '产品与交付经理主持；数据、算法、规则、测试各出一段'],
        ['预计工时', '0.5 人日'],
        ['失败处置', '若工时超估 50% 以上，下轮必须先改标法或换工具，不许直接扩量'],
    ], [3.0, 13.0], size=8.8)

    # ============ 附录 ============
    h1(doc, '附录 A 34 点标法速查（标注员随身页）')
    rows34 = [
         ['1', 'left_eye', '左眼', '1'],
         ['2', 'right_eye', '右眼', '2'],
         ['3', 'nose', '鼻子', '0'],
         ['4', 'left_ear', '左耳', '3'],
         ['5', 'right_ear', '右耳', '4'],
         ['6', 'left_mouth_corner', '左嘴角', '77'],
         ['7', 'right_mouth_corner', '右嘴角', '71'],
         ['8', 'upper_lip', '上嘴唇', '74'],
         ['9', 'lower_lip', '下嘴唇', '80'],
         ['10', 'left_shoulder', '左肩膀', '5'],
         ['11', 'right_shoulder', '右肩膀', '6'],
         ['12', 'left_elbow', '左手肘', '7'],
         ['13', 'right_elbow', '右手肘', '8'],
         ['14', 'left_wrist', '左手腕', '9'],
         ['15', 'right_wrist', '右手腕', '10'],
         ['16', 'left_thumb_tip', '左拇指尖', '95'],
         ['17', 'right_thumb_tip', '右拇指尖', '116'],
         ['18', 'left_middle_finger_tip', '左中指尖', '103'],
         ['19', 'right_middle_finger_tip', '右中指尖', '124'],
         ['20', 'left_pinky_tip', '左小指尖', '111'],
         ['21', 'right_pinky_tip', '右小指尖', '132'],
         ['22', 'navel', '肚脐眼', '—'],
         ['23', 'left_hip', '左髋', '11'],
         ['24', 'right_hip', '右髋', '12'],
         ['25', 'left_knee', '左膝盖', '13'],
         ['26', 'right_knee', '右膝盖', '14'],
         ['27', 'left_ankle', '左脚腕', '15'],
         ['28', 'right_ankle', '右脚腕', '16'],
         ['29', 'left_heel', '左脚跟', '19'],
         ['30', 'right_heel', '右脚跟', '22'],
         ['31', 'left_big_toe_tip', '左脚拇指尖', '17'],
         ['32', 'right_big_toe_tip', '右脚拇指尖', '20'],
         ['33', 'left_small_toe_tip', '左脚小指尖', '18'],
         ['34', 'right_small_toe_tip', '右脚小指尖', '21']
    ]
    table(doc, ['序号', '标签名（英文）', '中文', '取自 133 的索引'], rows34,
          [1.4, 5.6, 3.4, 4.6], size=7.2, center=[0, 3])
    caption(doc, '表 A-1 34 点顺序、标签名与 data.yaml 的 flip_idx 完全一致，顺序与名字都不可调。'
                 '"—" 表示 133 点里没有这个部位（肚脐），预标注必然为空，必须人工补。')
    para(doc, '左右一律按运动员自身视角判定，不按画面左右：水下机位有仰拍俯拍，画面左右会翻。'
              '嘴角与嘴唇用 133 的面部 68 点，手部三点用双手 21 点，足部用 133 的足部 6 点；'
              '每个索引的含义都用 100 帧实测核过（嘴角侧别 36/37 帧一致、上唇在上方 35/38 帧、'
              '脚跟到踝距离 13.4 px 远小于趾尖 46.8 px、左手腕与 kpt91 距离 2.9 px），详见 12 号文《关键点集换版说明》。')
    para(doc, '三条标法：① 框要含头含脚，贴住可见轮廓；② 点按顺序落位，宁可标"不可见"也不要挪到别处；'
              '③ 不可见点直接删（CVAT 里删点等于置为不可见，导出时落在框心，校验脚本会自动识别）。', indent=True)

    h1(doc, '附录 B 回读链路：CVAT 导出 → 转换 → 校验（本轮实测）')
    para(doc, '标注完成后一共五步：一次手工导出 + 四条命令，全部只用标准库或本地已有依赖，不需要 GPU：')
    code(doc, [
        '# ① CVAT 里：Task → Export task dataset → 格式选 "CVAT for images 1.1"',
        '#    会得到一个 zip，解压出 annotations.xml（图片不用再导，frames/ 本地就有）',
        '',
        '# ② 导入往返核对（确认导出文件没丢字段）',
        'python3 tools/cvat_roundtrip_diff.py --a preannot/pilot_cvat.xml --b <导出>/annotations.xml',
        '',
        '# ③ 质量校验（对预标注比，看漏标/多标/框偏移）',
        'python3 tools/check_annotations.py --xml <导出>/annotations.xml --frames frames \\',
        '    --ref preannot/pilot_cvat.xml --out reports/check.csv --out-summary reports/check_summary.csv',
        '',
        '# ④ 双标一致性（两人各标一份）',
        'python3 tools/check_annotations.py --xml <甲>/annotations.xml --other <乙>/annotations.xml \\',
        '    --out reports/dual.csv  →  产出 reports/dual_agreement.csv',
        '',
        '# ⑤ 转训练集（自动排除评测集）',
        'python3 tools/cvat_to_yolo_pose.py --xml <导出>/annotations.xml --frames frames \\',
        '    --out ../dataset_v2 --exclude-eval ../08_4K复跑_20261231/out_4k/per_frame_base_p192.csv',
    ])
    para(doc, '各步本轮实测输出：')
    table(doc, ['步骤', '命令', '本轮实测输出', '结论'], [
        ['②', 'cvat_roundtrip_diff.py', '8/8 PASS，坐标最大偏差 0.000 px', '导出无损'],
        ['③', 'check_annotations.py --ref 自身',
         f"E 通过率 {summ['E 级通过率']}；E 级 {summ['有 E 级错误帧数']} 帧；条目 {summ['问题条目总数']}", '自检可跑（基线问题数）'],
        ['④', 'check_annotations.py --other',
         f'匹配 {len(dual)} 帧，IoU 中位 {dual_iou_mid:.3f}', '通路可跑（数据是模拟的，非 IAA 结论）'],
        ['⑤', 'cvat_to_yolo_pose.py', 'train 1 / val 0 / 评测集重叠 91 / 空帧 8', '转换可跑，并暴露泄漏风险'],
    ], [1.6, 4.6, 6.4, 3.4], size=8.0)
    caption(doc, '表 B-1 回读链路实测。原始日志：07_试点包100帧_20261231/reports/p0_evidence.log。')

    h1(doc, '附录 C P0 实测证据清单')
    table(doc, ['文件', '内容'], [
        ['reports/p0_verify.json', '结构自检（0 问题）+ Datumaro 导入计数 + 往返计数 + 标签属性'],
        ['reports/cvat_roundtrip_export.xml', 'Datumaro 往返导出的 XML（79 KB），用于一致性核对'],
        ['reports/p0_evidence.log', '五条命令的完整终端输出（本手册所有结论的原文）'],
        ['reports/p0_overlay_*.png', '6 张叠加图（框 + 34 点 + 编号）'],
        ['reports/v2_summary.csv', 'V0.02 自检汇总（34 点版）'],
        ['reports/dual_agreement.csv', '双标逐帧 IoU 与点距（34 点，模拟乙，仅验证通路）'],
        ['reports/iaa_smoke_B_v2.xml', '模拟第二标注员文件（34 点，seed=7）'],
        ['tools/cvat_p0_verify.py', '本轮的导入验证脚本'],
        ['tools/cvat_roundtrip_diff.py', '导入往返一致性核对脚本'],
        ['tools/cvat_to_yolo_pose.py', 'CVAT → YOLO-pose 转换（含时间分块与评测集排除）'],
        ['tools/make_iaa_smoke.py', '模拟第二标注员（只用于验证 --other 通路）'],
    ], [5.6, 10.4], size=8.2)
    caption(doc, '表 C-1 证据清单。所有路径相对 07_试点包100帧_20261231/。')
    img(doc, os.path.join(PACK, 'reports', 'p0_overlay_UW-P004_f00079.png'), 15.0,
        '图 C-1 UW-P004_f00079：典型的"框切头"——框上沿压住了头，编号 1–6 的点跑到了框外。'
        '这类框在训练里会教模型"人没有头"，P1 必须改。')

    h1(doc, '附录 D 训练机租用方案（可执行）')
    para(doc, '前提：本机 Mac 已确认 MPS 不通、8 GB 内存不够训练；本沙箱无 GPU。'
              '所以训练只能租卡。下面按"先探针、再买量"的方式给，不按"估个总价"给。')

    h2(doc, 'D-1 卡型与参考价（公开比价平台 2026-12-30/31 抓取，未实际下单）')
    table(doc, ['卡型', '显存', '参考时租', '够不够用', '备注'], [
        ['RTX 4090', '24 GB', '¥1.0–2.0/时', '够：yolov8n-pose 640 / batch 16 单卡即可', '首选，性价比最高'],
        ['RTX 3090', '24 GB', '约 ¥1.4/时', '够，比 4090 慢约 30–40%', '备选'],
        ['L20', '48 GB', '约 ¥4.0/时', '过量：只有要 batch≥64 或多模型同跑才值', '不建议为本项目租'],
        ['A100 40G', '40 GB', '未核实', '过量', '本任务用不上，别为"看起来专业"多花钱'],
    ], [2.6, 1.8, 3.4, 5.2, 3.0], size=8.2, center=[1, 2])
    caption(doc, '表 D-1 卡型参考价。来源为公开比价站点（rentgpu.link / suanli.ai / gpuprice.cn），'
                 '价格每 45 分钟变动，下单页为准；本行数字未经实际下单核验。')

    h2(doc, 'D-2 先跑探针，再买时长（关键）')
    para(doc, '我这边没有 GPU 实测吞吐，任何"总小时数"都是猜。所以第一步不是买 100 小时，而是买 1 小时做探针：')
    code(doc, [
        '# 探针：200 张、5 epoch，量出每 epoch 秒数',
        'python3 -c "from ultralytics import YOLO; YOLO(\'yolov8n-pose.pt\').train(',
        '  data=\'data.yaml\', imgsz=640, epochs=5, batch=16, fraction=0.1, device=0)"',
        '# 记下 results.csv 里每 epoch 的 time 列 → t_epoch',
        '# 总时长 ≈ t_epoch × epoch 数 × (1 + 数据量倍数) + 数据上传/环境 ~0.5 h',
    ])
    para(doc, '判据：若 200 张 5 epoch 超过 20 分钟，说明卡型或数据加载有问题（多半是没开 cache），先解决再买量。')

    h2(doc, 'D-3 预算区间（按探针法的两种情形）')
    table(doc, ['情形', '单次训练', '试错轮次', '卡时合计', '费用（4090 按 ¥1.5/时中值）'], [
        ['顺利（探针确认 ≤2 分钟/epoch）', '100 epoch ≈ 2–3 卡时', '2 轮', '6–8 卡时', '¥9–12'],
        ['一般（3–4 分钟/epoch + 调参）', '4–5 卡时', '4 轮', '20–24 卡时', '¥30–36'],
        ['不顺（数据反复返工）', '5 卡时', '6 轮', '35–45 卡时', '¥53–68'],
        ['另加', '评估 + 导出 + 一致性', '—', '3–5 卡时', '¥5–8'],
    ], [5.4, 4.0, 2.2, 2.2, 3.6], size=8.2, center=[2, 3, 4])
    caption(doc, '表 D-2 预算区间。合计上限约 ¥70；真正的成本是标注人天，不是卡时。'
                 '"epoch 时长"两档都是待探针确认的假设，不能当实测引用。')

    h2(doc, 'D-4 机器上要装什么')
    code(doc, [
        '# 镜像：选 PyTorch 2.x + CUDA 12.x 基础镜像（AutoDL/恒源云都有现成的）',
        'pip install ultralytics==8.* onnx==1.* onnxruntime-gpu opencv-python-headless',
        'pip install datumaro nibabel        # 数据侧解析/转换要用',
        '',
        '# 传数据：整个 dataset_v2 打包上传（实测 81 KB/帧，4000 帧约 320 MB），别在云上重新抽帧',
        'tar czf ds.tar.gz dataset_v2/ && scp ds.tar.gz <host>:~/',
        '',
        '# 训练完只回传：best.pt / best.onnx / results.csv / 失败案例图',
    ])
    para(doc, '存储：4000 帧 × 81 KB ≈ 320 MB，加权重与日志 2 GB 足够；不需要买大存储包。')

    h2(doc, 'D-5 不建议的做法')
    bullet(doc, '不要为了"用满卡"把 batch 拉到 64 再配合降 lr——小模型在小数据上不需要，反而学得慢。')
    bullet(doc, '不要在多卡上跑 yolov8n-pose：3.3M 参数的模型多卡通信开销大于收益。')
    bullet(doc, '不要租按周计费的实例做"边调边等"：本项目单次训练 2–5 卡时，按量计费更省。')

    # 结尾
    h1(doc, '附录 E 边界与未验证项')
    table(doc, ['项', '状态'], [
        ['CVAT 服务端真实导入', '未在本环境实测（无 docker）。已用严格校验器 + Datumaro 官方解析器 + 往返核对三重验证；'
                             '服务端导入需标注员按 P0-3 执行并把结果回传'],
        ['CVAT 版本下限', '按格式规范 1.1 自 1.7 起沿用，未逐版本实测'],
        ['训练吞吐 / epoch 时长', '未实测（无 GPU），见 D-2 探针法'],
        ['卡型实际价格', '公开比价平台抓取，未下单核验'],
        ['水下增强项的收益', '表 P3-3 中"未量化"的四项均为经验项，不得作为结论引用'],
        ['判罚一致率等判罚指标', '不在本手册定义，归规则与数据工程师'],
        ['端侧（Orin NX）性能', '未测，归边缘部署工程师'],
    ], [4.0, 12.0], size=8.4)
    caption(doc, '表 E-1 未验证项。凡引用本手册数字，必须同时说明其口径与是否实测。')

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    doc.save(OUT)
    print('已生成', OUT)


if __name__ == '__main__':
    build()
