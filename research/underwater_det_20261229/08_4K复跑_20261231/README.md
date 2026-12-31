# 4K 原片六组复跑（2026-12-31）

本目录只放这一轮的执行器与结果。结论见 [08_4K分块复跑结论_V0.01_20261231_草案.docx](../08_4K分块复跑结论_V0.01_20261231_草案.docx)。

## 素材

- 主素材：`/home/trae/uw4k4k/uw4k_水下.mp4`
  3840×2160 / HEVC Main / 100 fps / 1888 帧 / 18.88 s / 118.42 Mbps / 280,827,967 B
  MD5 `c904bb8ad4e3f1edced14f8a67c975dc`（与用户 Mac 原片逐字节一致）
- 抽帧：33 fps，623 帧（与 720p 那轮同一批帧、同一相位）
- 对照 A：同片 1280×720 压缩副本（1.93 Mbps），前几轮全部数字的来源
- 对照 B：由 4K 帧 INTER_AREA 降到 1280×720 存无损 PNG（`/home/trae/uw_ablation/f720_lossless`，685 MB PNG），用于把分辨率与码率拆开

## 复跑命令

```bash
# 六组（约 51 分钟，5 核）
python3 uw_tile_eval.py --video /home/trae/uw4k4k/uw4k_水下.mp4 \
        --out ./out_4k --dump-first

# 归因对照 B（约 4 分钟，单跑整帧/192）
python3 uw_tile_eval.py --frames-dir /home/trae/uw_ablation/f720_lossless --out ./out_720lossless \
        --modes base --poses p192
```

模型默认读 `/home/trae/uw_ablation/models`（yolov8n-pose-640.onnx、pose_m_192x256.onnx、pose_l_384x288.onnx 及两份 meta）。


## 追加：100 fps 全帧（10 号文）

```bash
# 原生 100fps 全帧 1888 帧，单组整帧/192（约 16 分钟）
python3 uw_tile_eval.py --video /home/trae/uw4k4k/uw4k_水下.mp4 --out ./out_100fps         --fps 100 --modes base --poses p192

# 三档对齐分析（50/33fps 由该母集按时间点取子集，并与 out_4k 的 33fps 独立跑逐帧对账）
python3 ../scripts/fps_analysis.py
```

产物：`out_100fps/per_frame_base_p192.csv`（1888 行，含 src_index 与 t）、`run_meta.json`（含 wall_s / frames_per_s / mem_peak_mb）。

## 产物

| 文件 | 内容 |
|---|---|
| `out_4k/run_meta.json` | 分辨率 3840×2160、源 100 fps、抽帧 33 fps、623 帧、模型校验和、环境、判定参数 |
| `out_4k/per_frame_<tag>.csv` | 六份逐帧结果（tag = base_p192 / tile2x2_p192 / tile1x2_p192 / *_p384） |
| `out_4k/summary_<tag>.json` / `summary.json` | 单组 / 六组汇总 |
| `out_4k/frame0000.png` | 首帧，用于核对分辨率 |

## 复核要点

1. `run_meta.json` 三行：`width/height=3840×2160`、`frames_evaluated=623`、`eval_fps=33.0`。
2. 三版本对照：`out_4k/summary_base_p192.json`（4K）、`out_720lossless/summary_base_p192.json`（无损720）、`/home/trae/uw_ablation/abl/res_base_p192.json`（压缩720）。
3. 分块判定：Δ画对率 ≥+3.0 pp 且框宽中位降幅 ≤0.02、可用点不降、画错帧增 ≤10 才算反转；本轮 2×2 为 −28.73 pp、1×2 为 −12.20 pp，均不反转。

## 已知偏差

- 720p 那轮的耗时来自另一个 harness（ORT 关自旋），与本次不可直接比；本目录只报同批内比值。
- 姿态 384 组同时换了模型规模（m→l），不是纯输入分辨率对照。
