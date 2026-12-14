(function installCanvasFileImport(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CanvasFileImport = api;
})(typeof window === 'object' ? window : globalThis, function(root) {
  'use strict';
  let host, readerLoading;
  const preparation = { active: 0, waiting: [] };
  const transfers = { active: 0, waiting: [] };

  function queueImageWork(queue, run) {
    return new Promise((resolve, reject) => {
      const start = () => {
        queue.active++;
        Promise.resolve().then(run).then(resolve, reject).finally(() => {
          queue.active--;
          queue.waiting.shift()?.();
        });
      };
      if (queue.active < 2) start();
      else queue.waiting.push(start);
    });
  }
  const extensions = {
    png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', bmp: 'image', avif: 'image', svg: 'image',
    mp4: 'video', webm: 'video', mov: 'video', m4v: 'video', wmv: 'video', mkv: 'video', avi: 'video',
    mp3: 'audio', wav: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio', ogg: 'audio', opus: 'audio',
    txt: 'txt', md: 'md', docx: 'docx', pdf: 'pdf',
  };
  function kind(file) {
    const extension = String(file?.name || '').split('.').at(-1).toLowerCase();
    if (extensions[extension]) return extensions[extension];
    const type = String(file?.type || '');
    return /^(image|video|audio)\//.test(type) ? type.split('/')[0] : type === 'application/pdf' ? 'pdf'
      : type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ? 'docx' : type === 'text/markdown' ? 'md' : type === 'text/plain' ? 'txt' : '';
  }
  function files(transfer) {
    const listed = Array.from(transfer?.files || []);
    return listed.length ? listed : Array.from(transfer?.items || []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  }

  function imageSource(transfer) {
    const read = type => transfer?.getData(type) || '';
    let image = '';
    const markup = read('text/html');
    if (markup && root.document) {
      const fragment = root.document.createElement('template');
      fragment.innerHTML = markup;
      image = fragment.content.querySelector('img')?.getAttribute('src') || '';
    }
    const uri = read('text/uri-list').split(/\r?\n/).find(line => line && !line.startsWith('#'));
    const text = (image || uri || read('text/plain')).trim();
    if (image && /^data:image\//i.test(text)) return text;
    if (!/^https?:\/\/[^\s]+$/i.test(text)) return '';
    try {
      const url = new URL(text);
      if (url.username || url.password) return '';
      const extension = url.pathname.split('.').at(-1).toLowerCase();
      const format = url.searchParams.get('format')?.toLowerCase();
      return image || extensions[extension] === 'image' || extensions[format] === 'image' ? url.href : '';
    } catch {
      return '';
    }
  }

  async function readImageLink(source, signal) {
    let response;
    try {
      response = await root.fetch(source, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('无法读取网页图片，请检查网络或来源站点的跨域访问权限。');
    }
    if (!response.ok) throw new Error(`网页图片读取失败（HTTP ${response.status}）。`);
    const blob = await response.blob();
    if (!/^image\//i.test(blob.type)) throw new Error('该地址未返回可用图片。');
    const subtype = blob.type.split('/')[1]?.split('+')[0] || 'png';
    const last = source.startsWith('data:') ? '' : new URL(source).pathname.split('/').at(-1) || '';
    let filename;
    try { filename = decodeURIComponent(last); } catch { filename = last; }
    if (!/\.[a-z0-9]+$/i.test(filename)) filename = `${filename.slice(0, 60) || '网页图片'}.${subtype}`;
    return new File([blob], filename.replace(/[\\/]/g, '_'), { type: blob.type });
  }

  function prepareImagePreview(file, signal) {
    return queueImageWork(preparation, async () => {
      signal?.throwIfAborted();
      const source = URL.createObjectURL(file);
      try {
        const preview = file.type === 'image/svg+xml' ? await root.imageResources.decodeSource(source)
          : await root.imageResources.generateThumbnail(source);
        signal?.throwIfAborted();
        if (preview.thumbnail) {
          URL.revokeObjectURL(source);
          return { url: URL.createObjectURL(preview.thumbnail), width: preview.width, height: preview.height };
        }
        return { url: source, width: preview.width, height: preview.height };
      } catch (error) {
        URL.revokeObjectURL(source);
        throw error;
      }
    });
  }
  function withMime(file, type) {
    if (/^(image|video|audio)\//.test(file.type || '')) return file;
    const extension = String(file.name || '').split('.').at(-1).toLowerCase();
    const subtypes = { jpg: 'jpeg', svg: 'svg+xml', mp3: 'mpeg', m4a: 'mp4', mov: 'quicktime', wmv: 'x-ms-wmv', mkv: 'x-matroska', avi: 'x-msvideo' };
    return new File([file], file.name, { type: `${type}/${subtypes[extension] || extension}`, lastModified: file.lastModified });
  }
  async function reader() {
    if (root.CanvasDocumentReader) return root.CanvasDocumentReader;
    if (!readerLoading) readerLoading = import('/canvas-document-reader.js?v=20261008-text-tools-import')
      .then(api => { root.CanvasDocumentReader = api; return api; })
      .catch(() => { readerLoading = null; throw new Error('文档解析组件加载失败，请刷新重试。'); });
    return readerLoading;
  }
  async function readDocument(file, type) {
    if (type === 'txt' || type === 'md') {
      if (file.size > 50 * 1024 * 1024) throw new Error('文档不能超过 50 MB。');
      const bytes = new Uint8Array(await file.arrayBuffer()); let text;
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
      catch { text = new TextDecoder('gb18030').decode(bytes); }
      text = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
      if (text.length > 2000000) throw new Error('文档正文过长，请拆分后导入。');
      return { text, markdown: type === 'md' };
    }
    return (await reader()).read(file, type);
  }
  async function importFiles(entries, point) {
    if (!host) throw new Error('画布文件导入尚未准备好，请刷新后重试。');
    const scope = host.scope(), active = () => host.scope() === scope;
    await host.prepare();
    if (!active()) return [];
    const created = [], failures = [], imageTasks = [];
    let x = point.x, y = point.y, rowHeight = 0, column = 0;
    for (const file of entries) {
      if (!active()) break;
      const type = typeof file === 'string' ? 'image' : kind(file);
      if (!type) { failures.push(`${file.name || '文件'}：不支持此格式`); continue; }
      const media = ['image', 'video', 'audio'].includes(type);
      const node = host.create(typeof file === 'string' ? { name: '网页图片' } : file, media, { x, y }); created.push(node);
      host.nodeStatus(node, media ? '正在上传素材…' : '正在读取文档…');
      try {
        if (type === 'image' && host.stageImage) {
          const job = host.stageImage(node, typeof file === 'string' ? file : withMime(file, type));
          imageTasks.push(job.completion.catch(error => {
            if (active()) failures.push(`${file.name || '图片'}：${error.message}`);
          }));
          // A slow URL response has no dimensions yet. Its position is reserved
          // while the remaining imports start independently.
          if (typeof file !== 'string') await job.preview.catch(() => {});
        } else if (media) await host.fillMedia(node, withMime(file, type), type);
        else {
          const value = await readDocument(file, type);
          if (!active() || !node.isConnected) break;
          host.fillText(node, value);
        }
        if (!active() || (!node.isConnected && !(type === 'image' && host.stageImage))) break;
        if (type !== 'image' || !host.stageImage) host.nodeStatus(node, '');
      } catch (error) {
        if (!active()) break;
        const message = `${file.name || '文件'}：${error.message || '导入失败，请重试'}`;
        host.nodeStatus(node, error.name === 'AbortError' ? '已取消导入' : `导入失败：${error.message || '请重试'}`);
        failures.push(message);
      }
      const size = host.size(node); rowHeight = Math.max(rowHeight, size.height);
      column++; x += size.width + 72;
      if (column === 4) { column = 0; x = point.x; y += rowHeight + 72; rowHeight = 0; }
    }
    if (imageTasks.length) await Promise.all(imageTasks);
    if (active()) {
      host.finish(created);
      host.status(failures.length ? `部分文件未成功导入：${failures.join('；')}` : `已导入 ${created.length} 个节点。`);
    }
    return created;
  }
  return Object.freeze({ kind, files, imageSource, readImageLink, prepareImagePreview, queueImageTransfer: run => queueImageWork(transfers, run),
    readDocument, importFiles, setHost(value) { host = value; } });
});
