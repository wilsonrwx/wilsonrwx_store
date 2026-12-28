# V0.386 发布说明（APPLY）

生成时间：2026-12-28 14:20（Asia/Shanghai）
站点：`37j9fxco3g2crbn6cw1`，https://37j9fxco3g2crbn6cw1.traesite.cn/
基线：线上 V0.385（本次改造前，文件由线上逐个下载，MD5 见第 1 节）
目标：V0.386 —— 进度比对页官方教案改为运行时读取配置表 JSON，官方课次数 8 → 12

> 本次执行环境无 `trae-deploy`、无站点凭证，**未对线上做任何写操作**；本包为可直接整包覆盖的发布包。

---

## 1. 改动文件（覆盖顺序 1→5）

| 顺序 | 仓库相对路径 | 字节 | MD5（新） | 基线 MD5（V0.385 线上） |
|---|---|---|---|---|
| 1 | sports_demo/app.js | 735776 | 624efb5aab189da78fd2d9957279d0a1 | 6dfbcdf27e7948aa1debe97c943e9efa |
| 2 | sports_demo/styles.css | 91811 | 419cf0838940d469c9164feb55040a0e | ba291ea5b90df9077bc22929a38e5eec |
| 3 | sports_demo/index.html | 24793 | 4079b2569809f96194a0f72ead6f22db | 5fabd31c25a5fd32dbb41c3594c5f36d |
| 4 | sports_demo/camera.html | 8895 | 85b540143ca2d2151ad30a804e4a45b5 | 922a4a5899824422d292d49de1bf3d67 |
| 5 | sports_demo/assets/plans/official_breast.json（**新增**） | 21527 | c53640a8cd11f4939646058f63a99f44 | — |

不改动：`coach-ai.js`、`coach-ai.config.js`、`coach-lib.js`、`spec-tables.js`、`camera.js`、`camera.css`、`camera-worker.js`、`assets/models/*`、`assets/ort/*`、`assets/mediapipe/*`、90 张规范表（`assets/spec-tables/`，仅在工作区补齐用于本地回归，线上无需重传）。

---

## 2. 覆盖要点

1. 先替换 `app.js`、`styles.css`（`?v=0.386` 立即生效，旧 HTML 也能跑新脚本）；
2. 再替换 `index.html`、`camera.html`（title、品牌标签、`?v=` 一起升级）；
3. 最后上传 `assets/plans/official_breast.json`（新目录 `assets/plans/`，需确保站点静态目录可访问该路径）；
4. JSON 必须以 `application/json` 可读、无 BOM；文件名固定为 `official_breast.json`。

回滚：恢复 1–4 号文件为第 1 节基线 MD5，删除 `assets/plans/official_breast.json`，首页标题应回到 V0.385。

---

## 3. 发布后核对清单（带破坏缓存参数 `?cb=随机数`）

1. **版本**：`<title>` = `救生员和裁判的 AI 助手 · 技术验证 DEMO · V0.386`；品牌标签 `V0.386 · 技术验证 DEMO`；`index.html` 6 处 `?v=0.386`、`camera.html` 3 处。
2. **JSON 可读**：`GET /assets/plans/official_breast.json` 返回 200，`lessonCount=12`、`stageCount=5`、`lessons` 12 条。
3. **课次数**：进度比对页官方案例红圈 12 个（1–12），终点旗「共 12 节」。
4. **阶段与门**：5 个阶段标题；5 道门，位置在第 2、5、7、11、12 节之后；末门名「结课考核」、状态「课程结束」。
5. **红绿映射**：绿 1→红 1、绿 2→红 2、绿 3→门一、绿 4→红 3、绿 5（未通过）/绿 6（通过）→红 4、绿 7→红 5。
6. **详情页**：点第 12 节气泡进入详情，含「本节目标 / 训练内容 / 阶段考核门 / 我的记录」与「来源：p.193…p.194…」，可返回。
7. **只读**：官方教案不可编辑；「添加进度」仅追加学员记录（第 8 条 → 对应官方第 5 节，默认未通过）。
8. **机构 A/B**：仍为 8 节 3 阶段、6 条绿记录，文案逐字未变。
9. **已结业**：17 个绿圈，最后一个为奖杯。
10. **回归**：阶段配置条「已生效 5/5」；规范表 90 张可枚举；控制台无异常。

自动化脚本（本地已验证，可直接指向线上域名复用）：`deliverables/教学进度同步_V0.02/shots/` 同源的 `dump.js`（在 `/tmp/work/`，如需长期保留请自行拷贝）。

---

## 4. 已知限制

- 12 节/5 阶段中的阶段边界、阶段名与阶段三/四门是派生内容，页面标注「草案·教材未明示」，不得对外表述为教材要求。
- 官方示例记录（7 读 / 17 结业）是按新结构生成的示例数据，仅用于演示映射，不是真实学员数据。
- `official_breast.json` 以 `?v=0.386` 请求；后续若改 JSON 内容但版本位不变，浏览器可能命中旧缓存，需同步升版本位。
