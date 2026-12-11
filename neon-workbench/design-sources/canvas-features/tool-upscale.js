(function (root) {
  'use strict';
  const resolutions = [2048, 4096];
  const scales = ['2x', '4x'];
  root.CanvasFeatureRegistry.registerTool({
    id: 'quality',
    open: ({ node, button }) => root.openCanvasImageQualityMenu(node, button),
    close: () => root.document.querySelectorAll('.flora-image-quality-menu').forEach(menu => {
      const node = menu.closest('.canvas-node');
      if (node) root.closeCanvasImageQualityMenu(node);
      else menu.remove();
    }),
  });
  async function inspect({ signal } = {}) {
    try {
      const response = await root.fetch('/api/upscale2', { cache: 'no-store', signal });
      const data = await response.json();
      const supported = resolutions.filter(value => data.resolutions?.includes(value));
      if (response.ok && data.available === true && supported.length) {
        return { ok: true, available: true, input: 'image', resolutions: supported };
      }
      return { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: data.error || '图片超清暂不可用。' };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: '无法连接图片超清服务。' };
    }
  }
  root.CanvasFeatureRegistry.registerTool({
    id: 'upscale',
    open: ({ node }) => root.openCanvasImageToolPanel(node, 'upscale', { resolutions }),
    close: () => root.document.querySelectorAll('.canvas-node[data-flora-tool-panel="upscale"]').forEach(node => root.closeCanvasImageToolPanel(node)),
    inspect,
    async execute({ node, resolution, signal, guard, onProgress, expectedSource }) {
      if (!resolutions.includes(resolution)) {
        return { ok: false, state: 'failed', code: 'invalid_arguments', error: '超清长边仅支持 2K 或 4K。' };
      }
      return root.runCanvasImageTool(node, 'upscale', { resolution, signal, guard, onProgress, expectedSource, structured: true });
    },
  });
  root.CanvasFeatureRegistry.registerTool({
    id: 'kandinsky-sr',
    open: ({ node }) => root.openCanvasImageToolPanel(node, 'kandinsky-sr', { scales }),
    close: () => root.document.querySelectorAll('.canvas-node[data-flora-tool-panel="kandinsky-sr"]').forEach(node => root.closeCanvasImageToolPanel(node)),
    async inspect({ signal } = {}) {
      try {
        const response = await root.fetch('/api/kandinsky-sr', { cache: 'no-store', signal });
        const data = await response.json();
        return response.ok && data.available === true && scales.every(scale => data.scales?.includes(scale))
          ? { ok: true, available: true, input: 'image', scales }
          : { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: data.error || 'KandinskySR 高清暂不可用。' };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: '无法连接 KandinskySR 高清服务。' };
      }
    },
    async execute({ node, scale = '4x', signal, guard, onProgress, expectedSource }) {
      if (!scales.includes(scale)) return { ok: false, state: 'failed', code: 'invalid_arguments', error: '高清放大倍率仅支持 2x 或 4x。' };
      return root.runCanvasImageTool(node, 'kandinsky-sr', { scale, signal, guard, onProgress, expectedSource, structured: true });
    },
  });
  root.CanvasFeatureRegistry.registerTool({
    id: 'video-upscale',
    open: ({ node }) => root.openCanvasImageToolPanel(node, 'video-upscale', { scales }),
    close: () => root.document.querySelectorAll('.canvas-node[data-flora-tool-panel="video-upscale"]')
      .forEach(node => root.closeCanvasImageToolPanel(node)),
    execute: ({ node, scale }) => root.runCanvasVideoUpscale(node, scale),
  });
  root.CanvasFeatureRegistry.registerTool({
    id: 'klein-relight',
    open: ({ node }) => root.openCanvasImageToolPanel(node, 'klein-relight'),
    close: () => root.document
      .querySelectorAll('.canvas-node[data-flora-tool-panel="klein-relight"]')
      .forEach(node => root.closeCanvasImageToolPanel(node)),
    async inspect({ signal } = {}) {
      try {
        const response = await root.fetch('/api/klein-relight', { cache: 'no-store', signal });
        const data = await response.json();
        return response.ok && data.available === true
          ? { ok: true, available: true, input: 'image', profiles: data.profiles, workflowVersion: data.workflow_version }
          : { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: data.error || '溶图暂不可用。' };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ok: false, state: 'unavailable', code: 'plugin_unavailable', error: '无法连接溶图服务。' };
      }
    },
    async execute({ node, profile = 'medium', signal, guard, onProgress, expectedSource }) {
      if (!['light', 'medium', 'heavy'].includes(profile)) {
        return { ok: false, state: 'failed', code: 'invalid_arguments', error: '溶图强度无效，请选择轻度、中度或重度。' };
      }
      return root.runCanvasImageTool(node, 'klein-relight', {
        profile, signal, guard, onProgress, expectedSource, structured: true,
      });
    },
  });
})(window);
