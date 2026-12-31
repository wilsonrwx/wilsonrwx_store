#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《试点包标注说明》docx（06 号）。示例帧号从自检报告里取，保证可点开核对。"""
import csv
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, h1, h2, bullet, table, caption  # noqa: E402

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PACK = os.path.join(ROOT, '07_试点包100帧_20261231')
OUT = os.path.join(PACK, 'docs', '06_试点包标注说明_V0.01_20261231.docx')
BODY, HEAD = '宋体', '微软雅黑'


def load():
    idx = list(csv.DictReader(open(os.path.join(PACK, 'preannot', 'pilot_index.csv'), encoding='utf-8-sig')))
    rep = list(csv.DictReader(open(os.path.join(PACK, 'reports', 'check_preannot.csv'), encoding='utf-8-sig')))
    stat = json.load(open(os.path.join(PACK, 'preannot', 'pilot_stats.json')))
    return idx, rep, stat


def ex(rep, check, n=2):
    return [r['frame'] for r in rep if r['check'] == check][:n]


def build():
    idx, rep, stat = load()
    bad_cnt = sum(1 for r in idx if r['pre_status'] == 'bad')
    ok_cnt = sum(1 for r in idx if r['pre_status'] == 'ok')
    empty_cnt = sum(1 for r in idx if r['pre_status'] == 'empty')

    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.1), Cm(2.0)
    s.left_margin, s.right_margin = Cm(2.2), Cm(2.2)
    st = doc.styles['Normal']
    st.font.name = BODY
    st.font.size = Pt(10.5)
    st._element.rPr.rFonts.set(qn('w:eastAsia'), BODY)

    para(doc, '水下人体框与关键点：试点包标注说明', size=21, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, 'V0.01 · 2026-12-31 · 配套 100 帧试点包 · 照此文档即可独立完成标注', size=10.5,
         align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)
    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-PILOT-001'],
        ['配套包', '07_试点包100帧_20261231/'],
        ['帧数 / 段', f'{stat["frames"]} 帧，源片 {stat["span_sec"][0]}–{stat["span_sec"][1]} s'],
        ['标注内容', '人体框（person）+ 23 个关键点（pose23）+ 帧级元数据（副表）'],
        ['预标注来源', '现网同模型：yolov8n-pose 640（框）+ RTMPose-m wholebody 133（点），已导出 23 点'],
        ['适用人', '没做过水下标注的人，按第 2–6 节即可上手'],
        ['不在本包范围', '训练、发版、判罚阈值；面部 68 点与手部 42 点本轮不标'],
    ], [3.0, 13.4], size=9.2)

    h1(doc, '1 先弄清三件事')
    h2(doc, '1.1 我拿到的是 720p 副本，原片是 4K')
    para(doc, '这一点必须写在最前面，因为它决定了后面所有"看不清"的判断标准：'
              '分析环境里这份是 1280×720 / 100 fps / 18.87 s 的 H.264 转码副本（原片为 3840×2160 / 118.42 Mbps，'
              '已核对 MD5 与分辨率）。'
              '我们抽帧为 33.33 fps，1.77–16.62 s 对应 f_00060–f_00555 共 496 帧候选，从中分层抽 100 帧。'
              '如果后续改用 4K 源重做抽样，本包的"看不清就到 ignore"的尺度要重定，'
              '但框与点的标法不变。')
    h2(doc, '1.2 这 100 帧是怎么抽的')
    para(doc, '按"距离（主目标框宽归一化）× 状态（正常/部分遮挡/严重）"分 11 个格子，'
              '每格按时间等分位取帧，相邻两帧至少间隔 3 帧（0.09 s），因此不会出现连续帧扎堆。'
              '抽的是源片的真实分布，不是"挑好标的帧"——所以你会看到不少很难的帧，这是故意的。')
    dist = [['远景 w<0.10', stat['dist'].get('A_远景<0.10', 0)],
            ['中远 0.10–0.18', stat['dist'].get('B_中远0.10-0.18', 0)],
            ['中 0.18–0.30', stat['dist'].get('C_中0.18-0.30', 0)],
            ['中近 0.30–0.45', stat['dist'].get('D_中近0.30-0.45', 0)],
            ['近景 w>0.45', stat['dist'].get('E_近景>0.45', 0)],
            ['空标注（画面无人/不可辨）', stat['dist'].get('X_空标注', 0)]]
    stt = [['正常（可见点 ≥12）', stat['state'].get('S1_正常', 0)],
           ['部分遮挡（可见点 6–11）', stat['state'].get('S2_部分遮挡', 0)],
           ['严重（越界/框错/点<6）', stat['state'].get('S3_严重', 0)],
           ['空标注', stat['state'].get('X_空标注', 0)]]
    table(doc, ['距离档', '帧数', '状态档', '帧数'],
          [[dist[i][0], dist[i][1], stt[i][0], stt[i][1]] for i in range(4)] +
          [[dist[4][0], dist[4][1], '', ''], [dist[5][0], dist[5][1], '', '']],
          [5.4, 2.2, 6.2, 2.2], size=8.6, center=[1, 3])
    caption(doc, f'表 1 抽样分布。可见点均值 {stat["n_vis23_mean"]:.1f} 个/帧；'
                 f'预标注自评：{ok_cnt} 帧框点都可用、{bad_cnt} 帧必须复核、{empty_cnt} 帧空标注待确认。')

    h2(doc, '1.3 包内有什么')
    table(doc, ['路径', '内容', '用途'], [
        ['frames/', '100 张原始帧（UW-P001…UW-P100_fNNNNN.jpg）', '导入 CVAT；文件名里带源帧号，可回溯'],
        ['preannot/pilot_cvat.xml', 'CVAT 1.1 格式预标注（框 + 23 点 + 属性）', '直接上传到 task'],
        ['preannot/pilot_kpts133.csv', '133 点逐点坐标/置信度/可见性', '复核排序、后期训练用'],
        ['preannot/pilot_boxes.csv', '框坐标/分数/长宽比', '快速筛异常框'],
        ['preannot/pilot_index.csv', '每帧的分层档位、可见点数、优先级', '安排复核顺序'],
        ['tools/check_annotations.py', '校验脚本', '交标前自检'],
        ['tools/计时表.csv', '10 帧计时模板', '回填工时'],
        ['docs/', '本文档 + 07 工效测算表', '——'],
    ], [4.6, 7.0, 4.8], size=8.6)

    h1(doc, '2 要标什么：两层形状 + 一张副表')
    h2(doc, '2.1 人体框（person）')
    para(doc, '每帧每个可见人体一个矩形框，框住"头到趾尖/指尖"的全部可见部分。'
              '属性里带了两个只读字段：conf（模型置信度）、priority（high/normal）——'
              'priority=high 的帧是模型自己都没把握的，请优先看。')
    h2(doc, '2.2 关键点（pose23）')
    para(doc, '23 个点 = COCO-17（鼻/双眼/双耳/双肩/双肘/双腕/双髋/双膝/双踝）+ 足部 6 点（双足跟/双大趾/双小趾）。'
              '必须按固定顺序，23 个点一个都不能删——顺序错位等于把一个点标成了另一个点，'
              '下游算肘角膝角会直接错。顺序：鼻、左眼、右眼、左耳、右耳、左肩、右肩、左肘、右肘、左腕、右腕、'
              '左髋、右髋、左膝、右膝、左踝、右踝、左足跟、右足跟、左大趾、右大趾、左小趾、右小趾。')
    para(doc, '为什么只标 23 点而不是模型输出的 133 点：133 点里 68 个是面部、42 个是手部。'
              '面部对判罚没有增量（头是否出水用鼻/耳就够），手部本轮不进必标集；'
              '按 02 号清单 K-03/K-04，这两块是选标。133 点的全部坐标与置信度都在副表里，没有丢。')
    h2(doc, '2.3 帧级副表（不放进 CVAT）')
    para(doc, 'CVAT 的 points 形状只能给整组点一个 occluded 标记，装不下"第 7 个点看不见"。'
              '所以约定：可见性记在副表 pilot_kpts133.csv 的 visible 列（0/1），CVAT 里只保证 23 个点的位置。'
              '交标时副表跟着 CVAT 导出一起交，校验脚本会读它。')

    h1(doc, '3 边界怎么判：六种吵架高发场景')
    table(doc, ['场景', '怎么判', '框怎么画', '点怎么处理'], [
        ['身体出画\n（贴边/贴壁近景）', '只要身体还有一部分在画面内就要标；'
                                  '框裁到画面边界，不许延伸到画面外', '框边贴画面边，不补画',
         '出画的点标在"最后一个可见部位"的位置，visible=0'],
        ['被遮挡 >50%', '记 ignore，不进损失也不进指标（按 02 清单 B-05）', '仍按可见部分画框',
         '看不见的点放框心，visible=0'],
        ['贴壁近景\n（人占半个画面）', '这是最难档：框不可能既包全身又不出画，此时以"包住可见部分"为准',
         '框到画面边界，宁大勿小', '按可见部分标，看不见的置 0'],
        ['气泡/水花盖住身体', '盖住的那一段不猜，按不可见处理；框要包住气泡下的人形轮廓',
         '框随人形，不随气泡', '被盖住的点放框心，visible=0'],
        ['水面把身体切成上下两段', '只标一个整体框，不要上下各画一个（现网竖条框多由此产生）',
         '一个框跨水面', '按可见段标，被水面遮挡的点置 0'],
        ['画面里有多人（含岸上/邻道）', '全部可见人体都要标；主角用固定 track 提示，其余照标',
         '每人一个框', '只标主角的 23 点，其他人不标点'],
    ], [3.4, 5.6, 3.8, 3.6], size=8.0)
    caption(doc, '表 2 边界判定。拿不准时一律"标出来 + 标不可见"，不要"删掉不标"——删了就无法在质检里发现。')

    h1(doc, '4 框的规则（这一节最容易做错）')
    bullet(doc, '框必须包含脚尖与指尖。蛙泳伸展期手脚是伸直最远的，框要跟到趾尖和指尖，'
                '不能只框到躯干或膝——现网老大难就是"只罩躯干"，实测框宽只有真值的 0.42。')
    bullet(doc, '框面积 / 真值外接框 ≥0.90，框宽 / 真值宽 ≥0.95。'
                '做不到就先按"宁大勿小"贴外缘，别留大空隙。')
    bullet(doc, '禁止三种框：竖条框（宽/高<0.7）、过扁框（宽/高>4）、把气泡或池壁圈进来的大框。'
                '现网异常框 17.8% 主要就来自这三类。')
    bullet(doc, '水下斜侧视角身体是横向的，正常框宽/高通常在 1.5–3.5 之间；'
                '如果你画出来是 0.6 这种竖条，基本可以确定是把水面上下两段各画了一个。')
    bullet(doc, '折射不反算：屏幕上看着在哪就标哪，不要按"真实解剖位置"修正（M7 折射校正不在这条链路上）。')

    h1(doc, '5 关键点的规则')
    bullet(doc, '看不见的点不要删，放在框心（模型预标注就是这么放的），副表里 visible=0。'
                '框心不是"位置估计"，而是"这里待定"的记号——所以你看到一堆点叠在框心，就是模型认不出的那些点。')
    bullet(doc, '看得见但被水波揉糊的点：只要能判断大致解剖位置就标上去，visible=1；'
                '连"大致在哪"都判断不了，按不可见处理。这条线就是"人眼能不能指出这个关节"。')
    bullet(doc, '一帧可见点 <6 个时，骨架画不出来，按 02 清单记整帧 ignore，不要硬凑。')
    bullet(doc, '左右不要标反。水下斜侧最容易左右颠倒，判据：以泳者自身左右为准，不以画面左右为准。')
    bullet(doc, '23 个点相对框要有合理分布：若所有点都挤在框内 12% 的范围里，校验脚本会直接判错（E_KPT_CLUSTER）。')

    h1(doc, '6 常见错误：本包里就能找到的例子')
    zero_vis = [r['frame'] for r in idx if r['has_box'] == '1' and int(r['n_vis23']) == 0][:2]
    rows = [
        ['框在空水上（误检）', zero_vis or ['（本包无）'],
         '框里根本没有该标的人——这不是"框小了"，而是整帧该改成空标注；看 reports/preview_*.png 有例图'],
        ['竖条框 / 长宽比越界', ex(rep, 'E_BOX_ASPECT', 2), '宽/高 <0.7 或 >4，多为水面切分或只框躯干'],
        ['框偏小 / 只框躯干', ex(rep, 'W_BOX_SMALL', 2) or ['（需 --ref 对比才触发）'],
         '框宽不到预标注的 85%，脚或头被漏在外；你交的框用 --ref 跑一遍就会报出来'],
        ['点落在框外', ex(rep, 'E_KPT_OUT', 2), '常见于脚尖、指尖：点标了但框没跟上去'],
        ['点挤成一团', ex(rep, 'E_KPT_CLUSTER', 2), '23 点全堆在躯干，等于没标'],
        ['可见点太少', ex(rep, 'W_KPT_FEW', 2), '骨架画不出，应整帧 ignore 而不是硬凑'],
        ['空标注帧：确认无人', ex(rep, 'W_EMPTY_FRAME', 2),
         '模型没出框的帧：要么确认"确实无人"留空，要么补框；不许随便框一个'],
    ]
    table(doc, ['错误类型', '本包示例帧', '怎么错、怎么改'],
          [[r[0], '\n'.join(r[1]) if r[1] else '（本包无）', r[2]] for r in rows],
          [4.0, 5.2, 7.2], size=8.4)
    caption(doc, '表 3 错误示例帧均可在 frames/ 里按文件名找到；这些正是预标注给你的"待改"样本。')

    h1(doc, '7 作业流程（照着做）')
    para(doc, '第一步：建 task 并导入。在 CVAT 里新建 task → 上传 frames/ 全部 jpg（顺序无所谓，'
              '文件名即帧 ID）→ 手工添加两个 label：person、pose23；'
              '并给 person 加两个 text 属性 conf、priority，给 pose23 加 conf_mean、n_vis（默认值留空）→'
              '在 Actions 里 Upload annotation，选 "CVAT 1.1"，上传 preannot/pilot_cvat.xml。'
              '属性名对不上会导入失败，这是唯一容易卡住的地方。')
    para(doc, '第二步：按 priority 复核。先筛 priority=high 的帧（模型自己没把握的），'
              '再从 pilot_index.csv 里按 n_vis23 升序排，可见点最少的先做——那是信息量最大的难例。')
    para(doc, '第三步：逐帧改。框：拉外缘到指尖趾尖；点：把框心那堆"待定"点拖到正确位置或确认不可见。')
    para(doc, '第四步：交标前自检。导出 CVAT 1.1 XML，然后跑：')
    para(doc, 'python3 tools/check_annotations.py --xml 你的标注.xml --frames frames --ref preannot/pilot_cvat.xml',
         size=9, indent=False)
    para(doc, '第五步：看报告。E 级必须清零；W 级逐条确认。双人标同一批时加 --other 另一个人.xml，会额外输出框 IoU 与点距离一致性。')
    h2(doc, '7.1 验收门槛（沿用 02 号清单）')
    bullet(doc, '框 IoU 一致性 ≥0.85，点距离 ≤0.05 倍框对角线（双标 100 帧重叠）。')
    bullet(doc, '异常框（长宽比越界）≤3%，漏标率 ≤2%，点在框内率 100%。')
    bullet(doc, 'E 级问题清零；W_EMPTY_FRAME 需逐帧写明"确认无人"或"不可辨"。')

    h1(doc, '8 这一步能省多少工')
    para(doc, '按本包实测计数（不是空想系数）：全标需要画 92 个框、放 1044 个可见点、确认 8 帧空标注；'
              '用预标注则是复核 100 帧、改 14 个不合格框、拖正 712 个低分点、'
              '确认 1072 个"框心待定"点为不可见。')
    para(doc, '在"框 30 s / 点 6 s / 改框 18 s / 拖点 4 s / 待定确认 1.5 s / 复核 8 s"这组占位锚点下，'
              '全标 ≈9120 s（2.5 h）、预标注修正 ≈5604 s（1.6 h），省 38.6%。'
              '注意：数量是实测的，秒数是占位的——真实秒数要用 tools/计时表.csv 掐 10 帧回填，'
              '填进 07 号表后结论自动重算。把秒数整体放大或缩小 2 倍，节省比例不变（见 07 号表第 4 页），'
              '所以"省三成多"这个结论不依赖具体秒数，但"省多少分钟"依赖。')

    h1(doc, '9 待确认')
    bullet(doc, '原片确为 4K（已核对）；若改用 4K 源，本包的"看不清"尺度要重定，抽样也要重做。')
    bullet(doc, '面部 68 点 / 手部 42 点是否进入下一轮必标集（本轮按 02 清单不标）。')
    bullet(doc, '多人帧的"主角 track"由谁指定：本包暂按最大框当主角，需规则侧确认口径。')
    bullet(doc, 'CVAT 版本若 ≥2.4，可改用 skeleton 标签直接承载 23 点与逐点可见性，届时可取消副表约定。')

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
