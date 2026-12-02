---
name: upscale-image
description: 用画布超清工具放大已有图片，或按明确要求配置可用的 ComfyUI 放大工作流
canvas:
  label: 放大图片
  category: image
  icon: maximize
  required_context: image
  triggers: [放大图片, 放大这张, 放大到, 超分, 高清化, 提高清晰度, 无损放大, 输出2K, 输出4K, 输出6K]
  capabilities: [image.upscale, node.comfy.create, node.run, node.connect, node.update, node.arrange, canvas.node.focus]
---

# 放大图片

## 前置条件

必须有一张已生成或已上传的图片节点作为源图。多张候选无法判定时请用户选择一张。

## 工作流程

1. 一般超清用 `upscale_canvas_image`，传入真实源图节点 ID。目标长边为 2K 或 4K 时分别传数字 `2048` 或 `4096`。没有指定时传 `null`，由超清工具收集规格并按现有规则确认。
2. 用户明确要求配置 ComfyUI 流程或 6K 时，先核实相应工作流可用，再用 `create_comfy_node`。SeedVR2 模式 `upscale2` 对应 2K 和 4K，TTP 模式 `upscale` 还支持 6K。将 `resolution` 作为字符串传入，并通过 `reference_node_ids` 连接源图。
3. ComfyUI 流程获得本次执行确认后调用 `run_canvas_node`。需要调整已有节点时优先更新其参数。
4. 以真实执行结果报告输出尺寸。等待选择、等待确认和执行中按实际状态反馈。

## 质量规则

- 放大只能提升清晰度，不能改变原图内容、构图和文字。
- ComfyUI 未连接或工作流不可用时，明确说明是环境问题并保留节点，不虚构放大结果。
- 不自动连续重试付费任务；失败就停下来说明原因。
