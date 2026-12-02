import React, { useEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { PANEL_PDF_ROUTE } from './routes.js';

function pdfAsset(kind: string, name = '') {
  return new URL('/' + PANEL_PDF_ROUTE + '?' + new URLSearchParams({ kind, name }), document.baseURI).href;
}

export function PdfPreview({ url, name }: { url: string; name: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [rendered, setRendered] = useState(0);
  const [error, setError] = useState('');
  const [width, setWidth] = useState(0);
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const container = frame.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const lifetime = new AbortController();
    let task: PDFDocumentLoadingTask | undefined;
    void (async () => {
      const [library, response] = await Promise.all([
        import('pdfjs-dist/legacy/build/pdf.mjs'), fetch(url, { signal: lifetime.signal }),
      ]);
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        if (!lifetime.signal.aborted && typeof body.error === 'string') setError(body.error);
        throw new Error('Preview download failed');
      }
      const data = new Uint8Array(await response.arrayBuffer());
      if (!/^https?:$/.test(window.location.protocol)) {
        // The desktop application's protocol is unavailable to browser workers.
        const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
        Object.assign(globalThis, { pdfjsWorker: worker });
      }
      if (lifetime.signal.aborted) return;
      library.GlobalWorkerOptions.workerSrc = pdfAsset('worker');
      class BinaryDataFactory {
        async fetch({ kind, filename }: { kind: string; filename: string }) {
          const asset = await fetch(pdfAsset(kind, filename), { signal: lifetime.signal });
          if (!asset.ok) throw new Error('PDF asset not available');
          return new Uint8Array(await asset.arrayBuffer());
        }
      }
      task = library.getDocument({ data, useWorkerFetch: false, BinaryDataFactory, cMapPacked: true,
        cMapUrl: './cmaps/', standardFontDataUrl: './standard_fonts/', wasmUrl: './wasm/', enableXfa: false,
        maxImageSize: 24_000_000, canvasMaxAreaInBytes: 96_000_000 });
      task.onPassword = () => {
        if (!lifetime.signal.aborted) setError('这个 PDF 有密码保护，请下载后打开。');
        void task?.destroy().catch(() => {});
      };
      const document = await task.promise;
      if (!lifetime.signal.aborted) setPdf(document);
    })().catch(() => {
      if (!lifetime.signal.aborted) setError((message) => message || '这个文件暂时无法预览，请下载后打开。');
    });
    return () => { lifetime.abort(); void task?.destroy().catch(() => {}); };
  }, [url]);

  useEffect(() => {
    const target = canvas.current;
    if (!pdf || !target || width <= 0) return;
    let cancelled = false;
    let drawing: RenderTask | undefined;
    setError('');
    void (async () => {
      const sheet = await pdf.getPage(page);
      if (cancelled) return;
      const natural = sheet.getViewport({ scale: 1 });
      const scale = Math.min(width / natural.width, 2);
      const viewport = sheet.getViewport({ scale });
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(12_000_000 / (viewport.width * viewport.height)));
      // PDF.js clears its destination as it draws. Keep the current bitmap on screen
      // until the replacement for this width or page is completely painted.
      const bitmap = document.createElement('canvas');
      bitmap.width = Math.ceil(viewport.width * ratio);
      bitmap.height = Math.ceil(viewport.height * ratio);
      try {
        drawing = sheet.render({ canvas: bitmap, viewport, transform: [ratio, 0, 0, ratio, 0, 0], background: '#fff' });
        await drawing.promise;
        if (cancelled) return;
        target.width = bitmap.width;
        target.height = bitmap.height;
        target.style.width = viewport.width + 'px';
        target.getContext('2d')!.drawImage(bitmap, 0, 0);
        setRendered(page);
      } finally {
        bitmap.width = bitmap.height = 0;
      }
    })().catch(() => { if (!cancelled) setError('这一页暂时无法预览，请下载后打开。'); });
    return () => { cancelled = true; drawing?.cancel(); };
  }, [pdf, page, width]);

  return <div className="cos-pdf" ref={frame}>
    {pdf && pdf.numPages > 1 && <nav className="cos-pdf-pages" aria-label="PDF 翻页">
      <button type="button" className="cos-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
      <span aria-live="polite">第 {page} / {pdf.numPages} 页</span>
      <button type="button" className="cos-ghost" disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}>下一页</button>
    </nav>}
    {error ? <p role="alert">{error}</p> : rendered !== page && <p className="cos-muted" role="status">正在生成预览…</p>}
    <canvas ref={canvas} hidden={rendered !== page || Boolean(error)} aria-label={`${name}，第 ${page} 页`} role="img" />
  </div>;
}
