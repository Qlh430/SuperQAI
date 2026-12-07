# V4.0.4 待发布清单

V4.0.3 已正式发布。其发布内容见 `v4.0.3` 标签内的本文件。本清单汇总 V4.0.3 发布后的待发布改动。

- Agent 附件栏、素材选择器和 `@视频` 标签优先使用已有视频封面。缺少封面时异步提取有效画面并缓存，跳过片头黑帧。支持本地上传、画布、资产库及可读取的网页视频。跨域限制或无法解码时保留视频图标。
- 修复普通图片结果节点点选时闪烁。恢复交互外壳期间保留已显示的画面和保存尺寸，原图解码信息到达后按实际比例同步。缩略图和原图使用相同的素材地址识别几何状态。
- 修复工具栏「换角度」结果沿用来源节点比例造成的黑边。实际输出 PNG 的上下边缘均有画面。每张结果各自读取并保存像素宽高，生成完成即以正确比例显示。
- 修复 Agent 输入后点击画布仍残留输入焦点的问题。点击节点或空白会切换到画布键盘操作，编辑器内部仍处理文本和素材标签复制粘贴。
- 修复粘贴分组或大批节点时沿用原层级的问题。粘贴为副本分配新的持久化层级，同批节点保留相对顺序，组成员和内部连线随副本恢复。
- 点击画布节点后保存其置顶顺序，取消选中、缩放、虚拟化重挂和重新打开画布均保持层级。重复点击已经置顶的节点不产生节点写入，组框继续绘制在成员下方。
- 修复粘贴图片与分组时首帧空白的问题。普通与批量粘贴共用预览准备，在显示前恢复历史、尺寸和外壳，并复用已解码的缩略图。同批粘贴可以整体撤销和重做。
- 修复连续粘贴形成的重叠图片队列在滚轮缩放时闪烁和视觉错序的问题。重叠图片保持在同一场景渲染层，沿用原有世界坐标和层级。
- 修复图片节点边缘在连续复制、缩放、悬停或取消选中时偶发的黑边和暗影。缩略图和原图共用图片边界与圆角裁切，完成出图的节点只绘制一层图片表面。保留选中绿色反馈、原有宽高比和遮挡顺序。
- 图片节点工具栏新增「画质」菜单。「放大」继续使用 SeedVR2 和原有目标长边设置。「高清」使用 KandinskySR 2.0 的完整工作流，默认 4x，可选 2x，从当前节点读取原始素材，产物沿用结果连线、生成历史和素材保存。2x、4x 均已在局域网 ComfyUI 出图，2x 已通过固定 33200 的实际执行入口完成全链路验收。
- 修复图片节点预览倍率定义。打开和切换历史图片时，将完整适应窗口统一定义为 100%，50%、150%、200% 分别按适应态线性显示尺寸缩放；用户相对倍率与实际 CSS/设备像素显示比例分开计算。窗口、信息栏或历史栏改变时，适应模式重新计算基准；原图解码、缩略图、下载、缓存与释放机制保持不变。以 4320 × 5760、1080 × 1448 真实图片验证默认适应 100%、50%/150%/200% 缩放、复位、历史切换和侧栏变化，固定 33200 实际响应与截图记录在 `.design/canvas-image-original-preview-20261205/real-33200.json`、`deployment.json` 和 `REPORT.md`。

## 专项回归证据

| 范围 | 已有记录 |
| --- | --- |
| Agent 视频封面与引用缩略图 | [专项检查](../.design/agent-video-cover-qa/checks.json) |
| 图片点选、工具栏换角度、Agent 焦点、粘贴层级 | [点选](../.design/canvas-interaction-0404/image.json)、[换角度原图像素](../.design/canvas-interaction-0404/output-pixels.json)、[焦点与剪贴板](../.design/canvas-interaction-0404/focus.json)、[层级](../.design/canvas-interaction-0404/layers.json) |
| 持久化置顶、粘贴首帧、分组 | [置顶](../.design/canvas-stacking-paste-0404/after-stack.json)、[批量粘贴](../.design/canvas-stacking-paste-0404/after-batch.json)、[分组](../.design/canvas-stacking-paste-0404/after-group.json) |
| 33 个真实图片节点反复缩放 | [真实素材验证](../.design/canvas-paste-zoom-0404/real-zoom-validation.json)、[连续缩放录屏](../.design/canvas-paste-zoom-0404/real-zoom-10-rounds.mp4)、[画布修订记录核对](../.design/canvas-paste-zoom-0404/revision-58-111.json) |
| 图片四边、圆角和显示连续性 | [边缘专项结果](../.design/canvas-image-edges-0404/after.json)、[桌面启动核验](../.design/canvas-image-edges-0404/restart-verification.json) |
| 画质菜单、KandinskySR 与 SeedVR2 入口 | [实机 2x 请求、出图与保存](../.design/kandinsky-sr-20261205/live-33200-2x.json)、[两档实图与尺寸](../.design/kandinsky-sr-20261205/verified-results.json)、[菜单与参数回归](../.design/kandinsky-sr-20261205/ui-replay.json)、[桌面和固定 33200 文件指纹](../.design/kandinsky-sr-20261205/live-startup-verification.json) |
| 图片预览、适应窗口倍率与原件下载 | [真实素材验收、截图与哈希](../.design/canvas-image-original-preview-20261205/REPORT.md)、[原目录启动与文件指纹](../.design/canvas-image-original-preview-20261205/runtime-startup-verification.json) |

2026-12-05 用户验收通过。固定 33200 的真实 2x 任务生成 2496 × 2496 PNG，结果节点、来源连线、历史和素材均已保存并回读。4x 沿用已确认的 4992 × 4992 真实产物，SeedVR2 的 2K、4K 接口能力已核验。当前成果保留在原目录开发 Runtime 和固定 33200。

画布专项回归见 `neon-workbench/canvas-interaction-0404-regression.cjs`。固定 33200 已通过选中时的连续帧采样、横竖方结果回放及保存恢复、焦点与原生剪贴板、重叠粘贴和分组跨画布验证。换角度回放使用已有 PNG 检查真实像素，并通过隔离任务接口验证多尺寸结果和连续提交。

图片边缘专项已纳入画布回归基线。使用画布 888 的真实图片和本地缩略图在隔离环境中复制至 33 个节点，以 61%、91%、100%、150% 核对四条边，共 1,056 项。基线另检查高清切换、悬停与选中状态，以及缩放期间的挂载、解码和媒体请求。验收脚本为 `neon-workbench/canvas-image-edge-regression.cjs`，证据在 `.design/canvas-image-edges-0404/`。从仓库根目录执行时使用已有的本地真实素材清单。

```powershell
$env:AI_OS_TEST_URL = 'http://127.0.0.1:33200'
$env:QA_RUNTIME_ROOT = (Resolve-Path '../AI-OS-Preview-Staging/video-hover-icon-centered-20261023-stage-r1/resources/app').Path
node neon-workbench/canvas-image-edge-regression.cjs regression .design/canvas-image-edges-0404/fixture.json
```
