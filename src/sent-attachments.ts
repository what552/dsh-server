// 0.11.3 inserted bare paths in the draft. 0.11.4 added an attachment heading.
// Only recognize complete lines in folders created by the remote upload handler.
export function uploadedPaths(text: string) {
  const files: {start:number; end:number; path:string; name:string}[] = [];
  const lines = /^(?:@"(\/[^"\r\n]+)"|(\/[^\r\n]+))$/gm;
  for (const match of text.matchAll(lines)) {
    const path = match[1] ?? match[2];
    const parts = path.split('/');
    const name = parts.at(-1)!;
    if (!/^上传-[A-Za-z0-9]{6}$/.test(parts.at(-2) ?? '') || !name || name.startsWith('.') ||
        parts.slice(1).some(p => !p || p === '.' || p === '..') || /[\\\x00-\x1f]/.test(path)) continue;
    files.push({path,name,start:match.index!,end:match.index! + match[0].length});
  }
  return files;
}

export function attachmentCaption(text:string, files:ReturnType<typeof uploadedPaths>) {
  let end = text.length, tail = '';
  for (const file of [...files].reverse()) {
    tail = text.slice(file.end,end) + tail;
    end = file.start;
  }
  const caption = (text.slice(0,end).replace(/(?:^|\n)附件\n$/, '') + tail).trim();
  return caption === '请查看上传的文件。' ? '' : caption;
}
