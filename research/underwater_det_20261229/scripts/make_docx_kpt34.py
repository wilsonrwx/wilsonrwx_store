#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成《关键点集换版说明（34 点）》docx。"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_docx_ablation import para, h1, h2, bullet, table, caption, set_run  # noqa: E402

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, '12_关键点集换版_34点_V0.01_20270101_草案.docx')
BODY, HEAD, MONO = '宋体', '微软雅黑', 'Consolas'

K = [('left_eye', '左眼', 1, 'COCO 左眼'), ('right_eye', '右眼', 2, 'COCO 右眼'),
     ('nose', '鼻子', 0, 'COCO 鼻'), ('left_ear', '左耳', 3, 'COCO 左耳'), ('right_ear', '右耳', 4, 'COCO 右耳'),
     ('left_mouth_corner', '左嘴角', 77, '面部 54（嘴角）'), ('right_mouth_corner', '右嘴角', 71, '面部 48（嘴角）'),
     ('upper_lip', '上嘴唇', 74, '面部 51（上唇中点）'), ('lower_lip', '下嘴唇', 80, '面部 57（下唇中点）'),
     ('left_shoulder', '左肩膀', 5, 'COCO 左肩'), ('right_shoulder', '右肩膀', 6, 'COCO 右肩'),
     ('left_elbow', '左手肘', 7, 'COCO 左肘'), ('right_elbow', '右手肘', 8, 'COCO 右肘'),
     ('left_wrist', '左手腕', 9, 'COCO 左腕'), ('right_wrist', '右手腕', 10, 'COCO 右腕'),
     ('left_thumb_tip', '左拇指尖', 95, '左手 4'), ('right_thumb_tip', '右拇指尖', 116, '右手 4'),
     ('left_middle_finger_tip', '左中指尖', 103, '左手 12'), ('right_middle_finger_tip', '右中指尖', 124, '右手 12'),
     ('left_pinky_tip', '左小指尖', 111, '左手 20'), ('right_pinky_tip', '右小指尖', 132, '右手 20'),
     ('navel', '肚脐眼', None, '★ 133 无此点'), ('left_hip', '左髋', 11, 'COCO 左髋'), ('right_hip', '右髋', 12, 'COCO 右髋'),
     ('left_knee', '左膝盖', 13, 'COCO 左膝'), ('right_knee', '右膝盖', 14, 'COCO 右膝'),
     ('left_ankle', '左脚腕', 15, 'COCO 左踝'), ('right_ankle', '右脚腕', 16, 'COCO 右踝'),
     ('left_heel', '左脚跟', 19, '足部 19'), ('right_heel', '右脚跟', 22, '足部 22'),
     ('left_big_toe_tip', '左脚拇指尖', 17, '足部 17'), ('right_big_toe_tip', '右脚拇指尖', 20, '足部 20'),
     ('left_small_toe_tip', '左脚小指尖', 18, '足部 18'), ('right_small_toe_tip', '右脚小指尖', 21, '足部 21')]


def code(doc, lines, size=8.8):
    for ln in lines:
        p = doc.add_paragraph()
        p.paragraph_format.left_indent = Pt(14)
        p.paragraph_format.space_after = Pt(0)
        p.paragraph_format.line_spacing = 1.05
        set_run(p.add_run(ln if ln else ' '), size=size, font=MONO)
    doc.paragraphs[-1].paragraph_format.space_after = Pt(5)


def build():
    doc = Document()
    s = doc.sections[0]
    s.page_width, s.page_height = Cm(21.0), Cm(29.7)
    s.top_margin, s.bottom_margin = Cm(2.0), Cm(1.9)
    s.left_margin, s.right_margin = Cm(2.0), Cm(2.0)

    para(doc, '关键点集换版说明：23 点 → 34 点', size=21, bold=True, align='center',
         indent=False, font=HEAD, space_after=6)
    para(doc, 'V0.01 · 草案 · 2027-01-01 · 点集、映射、模型侧口径、CVAT 迁移步骤',
         size=10.5, align='center', indent=False, color=(0x60, 0x60, 0x60), space_after=14)

    table(doc, ['项目', '内容'], [
        ['文档编号', 'UW-DET-KPT-002'],
        ['版本 / 状态', 'V0.01 / 草案'],
        ['变更', '关键点 23 → 34；顺序与英文标签名按用户定稿，不得改；旧 23 点口径全部作废'],
        ['影响面', '预标注 XML、校验脚本、转训练脚本、标注说明、开工必读、执行手册、CVAT project'],
        ['不受影响', '检测模型（只吃框）；框标注口径；评测集（623 帧）与 G1–G9 的算法'],
        ['配套包', '07_试点包100帧_20261231/（V0.02，2027-01-01）'],
    ], [3.0, 13.0], size=8.8)

    h1(doc, '1 结论先行')
    bullet(doc, '34 点上下文里只有 1 个点（肚脐 navel）在 RTMPose-133 里没有对应部位，其余 33 个都能直接从 133 取。')
    bullet(doc, '所以短期不需要重训姿态模型：133 输出投影成 34 点即可，navel 留空由人工补；'
                '但 navel 要真正由模型吐出来，必须在 34 点数据集上重训一个 head（第 4 节 B 路线）。')
    bullet(doc, '**用户已经在用的 CVAT 旧 project 不能继续用**：标签集和 skeleton 结构都变了，'
                '旧 project 里已标的内容无法映射到 34 点，必须新建 project（第 5 节）。')

    h1(doc, '2 点集清单（34 点，顺序即编号）')
    rows = [[str(i + 1), n, c, ('—' if src is None else str(src))] for i, (n, c, src, _) in enumerate(K)]
    table(doc, ['序号', '标签名（英文，snake_case）', '中文', '取自 133 索引'], rows,
          [1.4, 6.4, 3.2, 4.0], size=7.6, center=[0, 3])
    caption(doc, '表 1 34 点清单。标签名不得加数字前缀、不得改名；中文只用于文档对照。')
    para(doc, '左右一律按运动员自身视角判定，不按画面左右。水下机位有仰拍与俯拍，画面左右会翻；'
              '按画面判会导致左右点整体互换，下游算左右对称性时符号全反。')

    h1(doc, '3 映射表：34 点 ← RTMPose 133')
    rows = [[str(i + 1), n, c, ('—' if src is None else str(src)),
             ('133 无此点，预标注留空' if src is None else m)] for i, (n, c, src, m) in enumerate(K)]
    table(doc, ['序号', '标签名', '中文', '133 索引', '映射方式 / 说明'], rows,
          [1.3, 5.6, 2.6, 1.9, 5.6], size=7.4, center=[0, 3])
    caption(doc, '表 2 逐点映射。"面部 xx" 指 133 里 23–90 的面部 68 点（iBUG 顺序，全局索引 = 23 + i）；'
                 '"左手/右手 x" 指 91–111 / 112–132 的手部 21 点（MediaPipe 顺序，全局索引 = 91 或 112 + x）。')
    h2(doc, '3.1 这张表怎么核出来的（不是照抄文档）')
    table(doc, ['待定事项', '检验方法', '100 帧实测结果', '结论'], [
        ['左右嘴角谁是 71、谁是 77',
         'kpt1（左眼）与 kpt71 的 x 相对位置是否同侧', '36/37 帧落在相反侧',
         '71 = 运动员右嘴角 → right_mouth_corner=71，left=77'],
        ['74/80 谁是上唇', '74 的 y 是否小于 80', '35/38 帧 74 在上方',
         '74 = 上嘴唇，80 = 下嘴唇'],
        ['74 是否在中线上', '74 的 x 是否落在 71–77 之间', '31/38 帧成立', '74 是上唇中点，不是某侧嘴角'],
        ['足部 17/18/19 谁是脚跟',
         '到同侧踝（15）的距离', '19 = 13.4 px，17 = 46.8，18 = 42.8', '19 = 脚跟'],
        ['17 与 18 谁是大趾', '脚跟到趾尖的距离（大趾更长）', '脚跟19→17 = 40.4 > →18 = 35.0',
         '17 = 大趾、18 = 小趾（右脚 20 = 大趾、21 = 小趾）'],
        ['91–111 是左手还是右手', '与 COCO 左腕（9）是否重合',
         'dist(91,9) = 2.9 px；dist(112,10) = 5.2 px', '91–111 = 左手，112–132 = 右手'],
    ], [4.4, 5.4, 4.0, 6.2], size=7.8)
    caption(doc, '表 3 映射的实测依据。样本为 100 帧中该点分数 ≥0.30 的帧；'
                 '结论全部来自实测，不是按公开文档推定。')
    para(doc, '另有一条必须写进记录：旧包 preannot/pilot_kpts133.csv 里 17–22 的名称（heelL/heelR/bigtoeL/…）'
              '与模型实际输出顺序不一致（实测 19 才是脚跟）。本版已按模型实际顺序重映射，'
              '旧包里那 6 个足部点的名字不能再引用。', indent=True)

    h1(doc, '4 navel（肚脐）：留空，不插值')
    para(doc, '结论：预标注里 navel 一律留空（落在框心 2% 半径内，脚本按"不可见"处理），框上带属性标记，由标注员人工补点。')
    para(doc, '为什么不用插值给初值：')
    bullet(doc, '肚脐在躯干中轴上、比双髋连线高约 15–20% 躯干长。用双髋中点（11/12）插值会稳定偏低，'
                '而且偏低量随人体姿态变化——这等于把一个系统性偏差写进训练标签，模型会学成"肚脐在髋线上"。')
    bullet(doc, '133 里最接近的候选是骨盆/髋部点，没有腹面中轴点，插值的几何依据不成立。')
    bullet(doc, '插值初值还带来一个隐性成本：标注员会倾向于"微调"而不是"重新判断"，错误会被固化。')
    para(doc, '配套约束（已写进校验脚本）：一帧若可见点 ≥18 而 navel 仍在框心，报 W_NAVEL_MISSING，'
              '要求人工确认——是躯干不可见，还是漏标。')

    h1(doc, '5 CVAT 迁移：旧 project 作废，必须新建')
    para(doc, '原因有三条，任何一条都足以让旧 project 不能用：① 标签集从 1 个 points 变成 1 个 skeleton + 34 个子标签；'
              '② 旧 project 里已标的 23 点无法自动升级到 34 点（顺序全变）；③ CVAT 的 label 建好后不能改结构。')
    h2(doc, '5.1 新建 project 与 skeleton 标签（在线版）')
    code(doc, [
        '1  https://app.cvat.ai → 左上 Organization 选团队 → Projects → "+" 新建',
        '2  Project name: UW-DET-PILOT-100-v2   （不要复用旧名字，便于区分）',
        '3  Labels 页 → "Add label"，先建 person：',
        '     Name: person      Type: Rectangle',
        '     Attributes → 加两条（都是 Text，mutable）：',
        '       conf        default 留空',
        '       priority    default normal',
        '4  再加一个 label，建骨架：',
        '     Name: pose34      Type: Skeleton',
        '     Attributes → 加三条（都是 Text，mutable）：',
        '       conf_mean     default 留空',
        '       n_vis         default 留空',
        '       missing_idx   default 22',
        '5  同一个 label 里点 "Setup skeleton"，按第 2 节表 1 的顺序逐个 Add point，',
        '   每个点的 Name 必须逐字等于英文标签名（left_eye … right_small_toe_tip，共 34 个）',
        '   —— 顺序即编号，加错名字会导致导入时该点被静默丢弃',
        '6  保存 project',
    ], size=8.2)
    para(doc, '说明：CVAT 里 skeleton 的每个子标签是一个"点"，图形上彼此独立；'
              '骨架连线只影响显示，不影响导出数据。中文名不进 CVAT，只在本文件表 1 里对照。')

    h2(doc, '5.2 建 task 并导入预标注')
    code(doc, [
        '1  Project → Tasks → "+" → Create from project',
        '2  Name: UW-PILOT-100-v2；Subset: Train',
        '3  Select files → 拖入 frames/ 下全部 100 张 jpg → Submit',
        '4  进 task → 右上 "Upload annotations" → 格式选 "CVAT for images 1.1"',
        '5  上传 preannot/pilot_cvat.xml（skeleton 版，主格式）',
        '6  等 Job 状态 Finished → 打开 Job，任选一帧看：框 1 个、点 34 个、属性面板有 conf_mean/n_vis/missing_idx',
    ], size=8.2)
    para(doc, '如果第 5 步报格式错误或导入后点数不对，改用兜底文件 preannot/pilot_cvat_points.xml：'
              '它把 34 点写成一个普通 points 对象（不依赖 skeleton 结构），前提是把 pose34 的类型改成 Points。'
              '两条路的区别只有一个：走 skeleton 时每个点带自己的名字，走 points 时只有一个坐标序列。'
              '当前包两种文件都自检通过（0 问题）。')

    h2(doc, '5.3 导入后怎么自查"点没被静默丢掉"')
    para(doc, 'CVAT 对未声明的子标签是静默丢弃的，不报错。所以必须做四步核对，缺一步都可能拿到一份缺点的标注：')
    table(doc, ['步骤', '做法', '通过标准', '不通过说明什么'], [
        ['1 数点', '打开一帧 → 右侧 Objects 面板点开 pose34，展开子对象', '34 个点全在', '子标签名与 XML 不一致'],
        ['2 看属性', '选中 pose34 主体，看 Attributes', 'conf_mean / n_vis / missing_idx 三条都在且有值',
         '属性名拼错或类型不是 Text'],
        ['3 导回比对', 'Export task dataset → CVAT for images 1.1 → 跑 '
                     'cvat_roundtrip_diff.py --a preannot/pilot_cvat_points.xml --b 导出.xml',
         '8 项全 PASS、坐标偏差 0.000 px', '有点或属性被丢'],
        ['4 跑校验', 'check_annotations.py --xml 导出.xml --frames frames --ref preannot/pilot_cvat.xml',
         'E 级 0；E_KPT_COUNT 不出现', '点数不是 34'],
    ], [2.4, 7.2, 4.2, 4.2], size=8.0)
    caption(doc, '表 4 CVAT 导入自查四步。第 3 步是唯一能证明"没丢"的客观证据，必须做一次并存档。')

    h1(doc, '6 模型侧：点集变化到底影响谁')
    h2(doc, '6.1 检测模型：零影响')
    para(doc, '检测（yolov8n-pose 640）在本链路里只提供人体框，框的口径没变（含头含脚、贴轮廓）。'
              '点集从 23 换到 34 不改变框的定义，也不改变检测训练所需的标签（框 + 类别）。'
              '所以 P3 的检测微调可以照原计划做，不受本次换版影响。')
    para(doc, '一句话边界：如果训练时把 yolov8-pose 的 pose 头也当成产物（kpt_shape 设成 34），'
              '那它就从"检测器"变成"单阶段 34 点姿态器"，量级要求完全不同（见 6.3 路线 C）。')

    h2(doc, '6.2 姿态侧两条路')
    table(doc, ['', 'A 路线：133 投影成 34', 'B 路线：重训 34 点 head'], [
        ['做法', 'RTMPose-m（133 点）原样推理，按表 2 索引取 33 个点，navel 置空',
         '保留 backbone，把 head 换成 34 输出，在 34 点数据集上微调'],
        ['navel', '拿不到，必须人工补或下游跳过', '能输出（前提是标注里有它）'],
        ['训练成本', '0', '单轮 2–5 卡时（按附录 D 探针法）；数据需 ≥2000 帧量级才有意义'],
        ['数据要求', '无（用现网权重）', '34 点人工标注；试点 100 帧落在评测集里，不能用于训练'],
        ['推理成本', '不变（133 头已在跑）', '同尺寸 head，时延基本不变；导出 ONNX 后需重跑 G7/G8'],
        ['精度风险', '嘴角/嘴唇依赖面部 68 点，192×256 输入下嘴部像素少，误差未实测',
         '嘴部由标注直接监督，理论更准；但 navel 标注一致性差会带偏'],
        ['适用范围', '立刻可用；判罚只需躯干/四肢角度时完全够',
         '要 navel 参与判据、或要把姿态头当成对外口径时'],
    ], [2.4, 6.8, 6.8], size=7.8)
    caption(doc, '表 5 A/B 两条路。A 不是临时凑合，是现网已经在跑的结构；B 是唯一能让 navel 由模型给出的办法。')
    para(doc, '推荐节奏：P1–P2 走 A（不阻塞标注与检测微调，34 点标注照常积累）；'
              '等 34 点数据攒到 ≥2000 帧再走 B，届时可把 133 权重的对应行拷进新 head 做冷启动'
              '（33 个点有对应行，navel 一行随机初始化），比从头训快得多。')

    h2(doc, '6.3 路线 C（不推荐，写清为什么不选）')
    para(doc, '用 yolov8n-pose 直接输出 34 点（单阶段）：省掉裁剪与二次推理，端上更快；'
              '但小目标、水下低对比下 34 点的点位精度明显不如"检测框 + 裁剪 + 大姿态模型"的两段式，'
              '而且与现网链路（九步链路的第 5–8 步）冲突，换版等于重做前端与绘制。'
              '除非将来要上更低算力的盒子，否则不走这条。')

    h1(doc, '7 本次改了哪些文件')
    table(doc, ['文件', '改动', '版本'], [
        ['preannot/pilot_cvat.xml', '点集 23→34，改为 skeleton（pose34 + 34 子标签），加 missing_idx 属性', 'V0.02'],
        ['preannot/pilot_cvat_points.xml', '新增：兜底格式（单 points 对象 34 坐标）', 'V0.02'],
        ['preannot/pilot_kpts34.csv', '新增：34 点逐点坐标 / 取自 133 哪一索引 / 状态（ok|low|unmapped）', 'V0.02'],
        ['preannot/pilot_index.csv', 'n_vis23 → n_vis34，新增 n_missing（固定 1）', 'V0.02'],
        ['preannot/pilot_stats.json', '按 34 点重算分布', 'V0.02'],
        ['tools/check_annotations.py', '34 点、skeleton 解析、W_NAVEL_MISSING、门槛 <8', 'V0.02'],
        ['tools/cvat_to_yolo_pose.py', '34 点、flip_idx 34 组、kpt_shape [34,3]、skeleton 解析', 'V0.02'],
        ['tools/cvat_p0_verify.py', '按 skeleton 结构自检 + 34 点叠加图', 'V0.02'],
        ['tools/cvat_roundtrip_diff.py', '支持 skeleton 子点比对', 'V0.02'],
        ['tools/make_worklist.py、pilot_workload_report.py', '列名改 n_vis34', 'V0.02'],
        ['docs/06_试点包标注说明', '2.2 节重写为 34 点 + 表 2-2；2.3 改"看不见的点"；插入 skeleton 说明', 'V0.02'],
        ['docs/00_开工必读_一页纸', '规则 2 换成 34 点顺序；首批 14 帧口径改 n_vis34', 'V0.02'],
        ['11_水下域检测标注与微调执行手册', '全文 23→34；附录 A 换 34 点表；P0 证据重跑', 'V0.02'],
    ], [5.6, 8.4, 1.6], size=7.6)
    caption(doc, '表 6 改动清单。旧 06 说明（V0.01）已移出交付包，避免两套点定义并存。')

    h1(doc, '8 未验证 / 待办')
    table(doc, ['项', '状态'], [
        ['CVAT 在线版真实导入 skeleton XML', '未实测（本环境无 docker、无账号）。结构与子标签数量已静态自检通过；'
                                        '必须按 5.3 四步在真实 task 上验一次'],
        ['Datumaro 对 skeleton 的支持', '实测不支持：会把 skeleton 拆成 3128 个单点并丢属性。'
                                    '因此解析类验证改用扁平 XML'],
        ['嘴角/嘴唇在 192×256 下的点位精度', '未实测。需要人工标 34 点后用可见点距算一次'],
        ['navel 的标注一致性', '未实测。第一批双标出来后要单独报这一个点的一致率'],
        ['34 点头重训后的 G1–G9', '未做。现有基线（出框 73.35%、画对 38.20%）是 23 点链路下测的，'
                             '换版后必须重建基线再比'],
    ], [4.4, 11.6], size=8.2)
    caption(doc, '表 7 未验证项。凡引用本文件数字，必须同时说明它属于哪条路线、哪个点集版本。')

    doc.save(OUT)
    print('已生成', OUT)


if __name__ == '__main__':
    build()
