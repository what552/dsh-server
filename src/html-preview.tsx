import React, { useEffect, useState } from 'react';

function isolatedPage(content: string) {
  const template = document.createElement('template');
  template.innerHTML = content;
  for (const element of template.content.querySelectorAll('base, meta, link, script, form, iframe, object, embed, svg animate, svg set')) {
    element.remove();
  }
  for (const element of template.content.querySelectorAll('a, area')) {
    for (const attribute of ['href', 'xlink:href', 'ping', 'target', 'download']) element.removeAttribute(attribute);
  }
  return `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
    <style>body{margin:12px;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>${template.innerHTML}`;
}

export function HtmlPreview({ url, name }: { url: string; name: string }) {
  const [html, setHtml] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const lifetime = new AbortController();
    void (async () => {
      const response = await fetch(url, { signal: lifetime.signal });
      if (!response.ok) throw new Error('HTML preview unavailable');
      const text = await response.text();
      if (!lifetime.signal.aborted) setHtml(isolatedPage(text));
    })().catch(() => { if (!lifetime.signal.aborted) setFailed(true); });
    return () => lifetime.abort();
  }, [url]);
  if (failed) return <p role="alert">这个 HTML 文件暂时无法预览，请下载后打开。</p>;
  if (!html) return <p role="status" className="cos-muted">正在读取 HTML…</p>;
  return <iframe className="cos-preview-html" title={`${name}，HTML 预览`} sandbox="" srcDoc={html} />;
}
