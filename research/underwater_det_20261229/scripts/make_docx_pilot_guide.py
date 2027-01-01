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
OUT = os.path.join(PACK, 'docs', '06_试点包标注说明_V0.07_20270101.docx')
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
    para(doc, 'V0.05 · 2027-01-01 · 配套 100 帧试点包（34 点版） · 照此文档即可独立完成标注', size=10.5,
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
    caption(doc, f'表 1 抽样分布。可见点均值 {stat["n_vis34_mean"]:.1f} 个/帧；'
                 f'预标注自评：{ok_cnt} 帧框点都可用、{bad_cnt} 帧必须复核、{empty_cnt} 帧空标注待确认。')

    h2(doc, '1.3 包内有什么')
    table(doc, ['路径', '内容', '用途'], [
        ['frames/', '100 张原始帧（UW-P001…UW-P100_fNNNNN.jpg）', '导入 CVAT；文件名里带源帧号，可回溯'],
        ['preannot/pilot_cvat.xml', 'CVAT 1.1 格式预标注（框 + skeleton 34 点 + 属性）', '直接上传到 task'],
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
    h2(doc, '2.2 关键点（pose34，34 个）')
    para(doc, '34 个点，顺序与名称由用户定稿，不得改名、不得调序。左右一律按运动员自身视角判定，'
              '不按画面左右——水下机位有仰拍和俯拍，画面左右会翻。')
    table(doc, ['序号', '子标签名（英文）', '中文'], [['1', 'left_eye', '左眼'], ['2', 'right_eye', '右眼'], ['3', 'nose', '鼻子'], ['4', 'left_ear', '左耳'], ['5', 'right_ear', '右耳'], ['6', 'left_mouth_corner', '左嘴角'], ['7', 'right_mouth_corner', '右嘴角'], ['8', 'upper_lip', '上嘴唇'], ['9', 'lower_lip', '下嘴唇'], ['10', 'left_shoulder', '左肩膀'], ['11', 'right_shoulder', '右肩膀'], ['12', 'left_elbow', '左手肘'], ['13', 'right_elbow', '右手肘'], ['14', 'left_wrist', '左手腕'], ['15', 'right_wrist', '右手腕'], ['16', 'left_thumb_tip', '左拇指尖'], ['17', 'right_thumb_tip', '右拇指尖'], ['18', 'left_middle_finger_tip', '左中指尖'], ['19', 'right_middle_finger_tip', '右中指尖'], ['20', 'left_pinky_tip', '左小指尖'], ['21', 'right_pinky_tip', '右小指尖'], ['22', 'navel', '肚脐眼'], ['23', 'left_hip', '左髋'], ['24', 'right_hip', '右髋'], ['25', 'left_knee', '左膝盖'], ['26', 'right_knee', '右膝盖'], ['27', 'left_ankle', '左脚腕'], ['28', 'right_ankle', '右脚腕'], ['29', 'left_heel', '左脚跟'], ['30', 'right_heel', '右脚跟'], ['31', 'left_big_toe_tip', '左脚拇指尖'], ['32', 'right_big_toe_tip', '右脚拇指尖'], ['33', 'left_small_toe_tip', '左脚小指尖'], ['34', 'right_small_toe_tip', '右脚小指尖']],
          [1.4, 8.2, 6.4], size=8.2, center=[0])
    caption(doc, '表 2-2 34 点定义。子标签名就是英文这一列，中文只在本表做对照；顺序即编号，不得调换。')
    para(doc, '导入后第一件事：在 CVAT 标签设置里展开 pose34，确认 34 个子标签名与本表逐个对应。'
              '已知事实——你当前 job 里子标签的展示顺序与包内顺序不一致（首个子点显示为 right_small_toe_tip），'
              '这不影响结果：解析与导出都按子标签名绑定，不依赖顺序。但顺序不一致时容易误读，'
              '所以先对一遍名字，再开始标。')
    para(doc, '为什么是这 34 个而不是别的：比旧版 23 点多出 11 个，分布在三处——'
              '面部 5 个（左右嘴角、上下嘴唇），手部 6 个（左右拇指尖/中指尖/小指尖），躯干 1 个（肚脐），'
              '同时把旧的"足部 6 点"改成更明确的"足跟 + 大趾尖 + 小趾尖"。'
              '嘴角与嘴唇是"头出水/换气"判定的直接依据，手部三点是划水对称性的依据，'
              '肚脐是躯干中轴，用来算身体滚转角比髋部两点稳。')
    h2(doc, '2.3 看不见的点怎么处理')
    para(doc, 'CVAT 无法表达"这一组里第 7 个点是空的"。所以约定：看不见的点、以及模型带不出的点'
              '（例如肚脐，133 点里没有这个部位），一律落在框心 2% 半径内；导出后由脚本按"是否落在框心"'
              '判定为不可见，不计入 n_vis。你不需要为它们找位置，也不许凭猜挪到别处。')
    para(doc, '预标注里 navel 一定是空点（133 无此点），这是设计如此，不是漏标。'
              '但只要你判断这帧的躯干可见，就必须人工把肚脐点上——校验脚本会对"可见点≥18 但肚脐仍为空"报 '
              'W_NAVEL_MISSING。')

    h2(doc, '2.4 被遮挡的关键点：有证据就点，没证据不点')
    para(doc, '遮挡不等于不可见。判据只有一条：画面里有没有可定位的证据。')
    table(doc, ['情形', '怎么点', '算不算已标'], [
        ['遮了一半，但仍能看到该关节的轮廓边、皮肤边缘', '照常点在关节实际位置', '算已标'],
        ['完全被水花/气泡/另一只手挡住，但前后帧能对上位置', '照常点，位置以前后帧为准', '算已标'],
        ['画面里没有任何证据，只能靠"左右应该对称"推出来', '不点，留空（标高 Outside 或直接不点，两者等价）', '算未标'],
    ], [8.2, 5.6, 2.2], size=8.4)
    caption(doc, '表 2-3 遮挡三档。分界线是"画面上有没有证据"，不是"我大概知道它在哪"。')
    para(doc, '明令禁止"透视式/对称式"猜点。原因：侧视时身体有厚度，两侧髋沿视线前后错开，'
              '被遮挡那一侧的投影位置并不满足镜像关系——按对称外推会稳定偏移，而且偏移量随姿态变化。'
              '模型学到这种"猜出来的位置"，遮挡时就会输出看似合理实则错误的点，直接污染下游的角度与左右对称判据。'
              '宁可少一个点，也不许造一个点。')
    para(doc, '连带口径：髋被遮挡时，不得用髋做左右对称判据，改用肩线或膝线。'
              '这条只影响判据选择，不影响标注——髋看不见就留空，不要为了"凑齐对称"去补。缺失数不用你填：'
              '系统按"落在框心"自动统计，缺失数 = 34 − n_vis。')
    para(doc, '关于 missing_idx：这个属性由系统自动填，只表示"133 点里带不出、预标注阶段就没有"的点'
              '（当前只有肚脐，值固定为 22）。标注员不需要、也不要改它；人工没标的点由几何位置表达'
              '（落框心），导出后脚本自动算进缺失数。')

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
         '每人一个框', '只标主角的 34 点，其他人不标点'],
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
    bullet(doc, '34 个点相对框要有合理分布：若所有点都挤在框内 12% 的范围里，校验脚本会直接判错（E_KPT_CLUSTER）。')

    h1(doc, '6 常见错误：本包里就能找到的例子')
    zero_vis = [r['frame'] for r in idx if r['has_box'] == '1' and int(r['n_vis34']) == 0][:2]
    rows = [
        ['框在空水上（误检）', zero_vis or ['（本包无）'],
         '框里根本没有该标的人——这不是"框小了"，而是整帧该改成空标注；看 reports/preview_*.png 有例图'],
        ['竖条框 / 长宽比越界', ex(rep, 'E_BOX_ASPECT', 2), '宽/高 <0.7 或 >4，多为水面切分或只框躯干'],
        ['框偏小 / 只框躯干', ex(rep, 'W_BOX_SMALL', 2) or ['（需 --ref 对比才触发）'],
         '框宽不到预标注的 85%，脚或头被漏在外；你交的框用 --ref 跑一遍就会报出来'],
        ['点落在框外', ex(rep, 'E_KPT_OUT', 2), '常见于脚尖、指尖：点标了但框没跟上去'],
        ['点挤成一团', ex(rep, 'E_KPT_CLUSTER', 2), '34 点全堆在躯干，等于没标'],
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
              '再从 pilot_index.csv 里按 n_vis34 升序排，可见点最少的先做——那是信息量最大的难例。')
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
    bullet(doc, '本版已改用 skeleton 标签承载 34 点（逐点独立子标签），不再依赖副表传可见性；副表 pilot_kpts34.csv 退为追溯用（记录每个点取自 133 的哪个索引）。')

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    doc.save(OUT)
    print('saved', OUT)


if __name__ == '__main__':
    build()
