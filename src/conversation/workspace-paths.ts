import { fileURLToPath, pathToFileURL } from 'node:url';
import { isWorkspaceRoot, type SharedEvent } from './protocol.js';

export function hasWorkspacePaths(type: string) {
  return type === 'assistant/message' || type === 'tool/call' || type === 'tool/result';
}

const fileTools = new Set(['write', 'read', 'edit', 'present', 'read_image', 'read_file', 'write_file', 'edit_file', 'str_replace_editor']);
const pathKeys = new Set(['path', 'file_path', 'filePath', 'old_path', 'new_path', 'oldPath', 'newPath']);
const pathCollections = new Set(['files', 'diffs', 'locations', 'items', 'edits', 'changes', 'presentedFiles']);
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const urlPath = (path: string) => path.split('/').map(encodeURIComponent).join('/').replace(/[()]/g, (c) => c === '(' ? '%28' : '%29');

function safeSuffix(suffix: string) {
  return !/[\x00-\x1f]/.test(suffix) && !suffix.split('/').some((part) => part === '..' || part === '.');
}

function decode(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function rebaser(from: string, to: string) {
  const windowsFrom = /^[a-z]:\\/i.test(from);
  const windowsTo = /^[a-z]:\\/i.test(to);
  const source = windowsFrom ? from.replaceAll('\\', '/') : from;
  function path(value: string) {
    const portable = windowsFrom ? value.replaceAll('\\', '/') : value;
    const prefix = portable.slice(0, source.length);
    if (windowsFrom ? prefix.toLowerCase() !== source.toLowerCase() : prefix !== source) return value;
    const suffix = portable.slice(source.length);
    if ((suffix && !suffix.startsWith('/')) || !safeSuffix(suffix)) return value;
    if (windowsTo && suffix.split('/').some(part => /[\\<>:"|?*]|[. ]$/u.test(part))) return value;
    return to + (windowsTo ? suffix.replaceAll('/', '\\') : suffix);
  }
  // Native quoted paths can contain spaces. Keep unquoted matches bounded to a token.
  const sourcePattern = windowsFrom ? from.split('\\').map(escapeRegex).join('[\\\\/]') : escapeRegex(from);
  const separator = windowsFrom ? '[\\\\/]' : '/';
  const boundary = '(^|[\\s(\\[{<：、，。；])';
  const native = new RegExp(boundary + '(?:(["\\x27\x60])(' + sourcePattern + '(?:' + separator +
    '[^\\r\\n]*?)?)\\2|(' + sourcePattern + '(?:' + separator + '[^\\s)\\]}>"\\x27\x60，。；：]*)?)(?=[\\s)\\]}>"\\x27\x60，。；：]|$))',
    windowsFrom ? 'giu' : 'gu');
  const encoded = urlPath(from);
  const roots = [...new Set([from, encoded])].map(escapeRegex).join('|');
  const prefix = new RegExp(`(^|[\\s(\\[{'"\x60<：、，。；])(${roots})(?=/|[\\s)\\]}>"'\x60，。；：]|$)`, 'gu');
  const posixPlain = (text: string) => text.replace(prefix, (match, left: string, root: string, offset: number) => {
    const start = offset + match.length;
    const tail = decode(text.slice(start, start + 4096).match(/^[^\r\n)\]}>"'`，。；：]*/u)?.[0] ?? '');
    if (/[\x00-\x1f]|\/(?:\.{1,2})(?=\/|\s|$)/u.test(tail)) return match;
    return left + (root === from ? to : urlPath(to));
  });

  function plain(text: string) {
    if (!windowsFrom && !windowsTo) return posixPlain(text);
    return text.replace(native, (match, left: string, quote: string, quoted: string, token: string, offset: number) => {
      if (!quote) {
        const tail = text.slice(offset + match.length).split(/[\r\n)\]}>"'\x60，。；：]/u, 1)[0];
        if (/[\\/]\.{1,2}(?=[\\/\s]|$)/u.test(tail)) return match;
      }
      return left + (quote ?? '') + path(quoted ?? token) + (quote ?? '');
    });
  }

  function link(destination: string) {
    const angled = destination.startsWith('<');
    const entry = angled ? /^<([^>]+)>(.*)$/u.exec(destination) : /^(.*?)(\s+["'][^\r\n]*["'])?$/u.exec(destination);
    if (!entry) return destination;
    const [, token, title = ''] = entry;
    const unescaped = token.replace(/\\([ ()<>])/g, '$1');
    if (unescaped.startsWith('file://')) {
      try {
        const url = new URL(unescaped);
        const original = fileURLToPath(url, { windows: windowsFrom });
        const updated = path(original);
        if (updated === original) return destination;
        const out = pathToFileURL(updated, { windows: windowsTo });
        out.search = url.search;
        out.hash = url.hash;
        return out.href + title;
      } catch { return destination; }
    }
    if (!unescaped.startsWith('/') && !windowsFrom) return destination;
    const hash = unescaped.indexOf('#');
    const original = decode(hash < 0 ? unescaped : unescaped.slice(0, hash));
    const updated = path(original);
    if (updated === original) return destination;
    const href = windowsTo ? pathToFileURL(updated, { windows: true }).href.replace(/[()]/g, c => c === '(' ? '%28' : '%29') : urlPath(updated);
    return href + (hash < 0 ? '' : unescaped.slice(hash)) + title;
  }

  function text(value: string) {
    // Match inline Markdown destinations separately so raw spaces can be encoded without rewriting the link label or title.
    const destinations = /\]\(\s*(<[^>\r\n]+>(?:[ \t]+["'][^\r\n]*?["'])?|(?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]*\))+?)(?=\))/gu;
    let start = 0;
    let result = '';
    for (const match of value.matchAll(destinations)) {
      const destination = match[1];
      const offset = match.index + match[0].length - destination.length;
      result += plain(value.slice(start, offset)) + link(destination);
      start = offset + destination.length;
    }
    return result + plain(value.slice(start));
  }
  return { path, text };
}

function pathFields(value: unknown, map: (text: string) => string, depth = 0): unknown {
  if (depth > 5) return value;
  if (Array.isArray(value)) return value.map((item) => pathFields(item, map, depth + 1));
  const fields = record(value);
  if (!fields) return value;
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key,
    pathKeys.has(key) && typeof field === 'string' ? map(field) : pathCollections.has(key) ? pathFields(field, map, depth + 1) : field,
  ]));
}

function argumentsWithPaths(input: unknown, path: (text: string) => string) {
  if (typeof input !== 'string') return pathFields(input, path);
  try {
    const parsed = JSON.parse(input);
    const updated = pathFields(parsed, path);
    return JSON.stringify(updated) === JSON.stringify(parsed) ? input : JSON.stringify(updated);
  } catch { return input; }
}

type MapText = (text: string) => string;

function toolArguments(name: unknown, args: unknown, path: MapText) {
  return typeof name === 'string' && fileTools.has(name) ? argumentsWithPaths(args, path) : args;
}

function contentBlock(value: unknown, text: MapText, path?: MapText) {
  const block = record(value);
  if (block?.type === 'text' && typeof block.text === 'string') return { ...block, text: text(block.text) };
  if (path && block?.type === 'tool-call' && 'arguments' in block) {
    return { ...block, arguments: toolArguments(block.name, block.arguments, path) };
  }
  return value;
}

function messageText(value: unknown, text: MapText, path?: MapText) {
  const message = record(value);
  if (!message || !Array.isArray(message.content)) return value;
  return { ...message, content: message.content.map((block) => contentBlock(block, text, path)) };
}

/** Replay streams preserve both final blocks and arbitrarily split text or tool arguments. */
function streamPaths(value: unknown, text: MapText, path: MapText) {
  if (!Array.isArray(value)) return value;
  type Part = { text: string; replace(text: string): void };
  const texts = new Map<number, Part[]>();
  const argumentsByIndex = new Map<number, Part[]>();
  const toolNames = new Map<number, string>();
  function add(runs: Map<number, Part[]>, index: number, text: string, replace: (text: string) => void) {
    const parts = runs.get(index);
    if (parts) parts.push({ text, replace });
    else runs.set(index, [{ text, replace }]);
  }
  const stream = value.map((row) => {
    const frame = record(row);
    if ((frame?.type === 'text-chunks' || frame?.type === 'tool-call-chunks') && typeof frame.index === 'number') {
      const tool = frame.type === 'tool-call-chunks';
      const key = tool ? 'args' : 'texts';
      const fragments = frame[key];
      if (!Array.isArray(fragments) || !fragments.every((part) => typeof part === 'string')) return row;
      const index = frame.index;
      if (tool && typeof frame.name === 'string') toolNames.set(index, frame.name);
      const parts = [...fragments] as string[];
      parts.forEach((part, i) => add(tool ? argumentsByIndex : texts, index, part, (updated) => { parts[i] = updated; }));
      return { ...frame, [key]: parts };
    }
    const chunk = frame?.type === 'chunk' ? record(frame.chunk) : undefined;
    if (!chunk || typeof chunk.index !== 'number') return row;
    if (chunk.type === 'block-end' && 'block' in chunk) {
      const block = record(chunk.block);
      if (block?.type === 'tool-call' && typeof block.name === 'string') toolNames.set(chunk.index, block.name);
      return { ...frame, chunk: { ...chunk, block: contentBlock(chunk.block, text, path) } };
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      const copy = { ...chunk };
      add(texts, chunk.index, chunk.text, (updated) => { copy.text = updated; });
      return { ...frame, chunk: copy };
    }
    if (chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string') {
      if (typeof chunk.name === 'string') toolNames.set(chunk.index, chunk.name);
      const copy = { ...chunk };
      add(argumentsByIndex, chunk.index, chunk.argumentsDelta, (updated) => { copy.argumentsDelta = updated; });
      return { ...frame, chunk: copy };
    }
    return row;
  });
  function replace(run: Part[], map: MapText) {
    const original = run.map((part) => part.text).join('');
    const updated = map(original);
    if (original === updated) return;
    const chars = Array.from(updated);
    let start = 0;
    run.forEach((part, index) => {
      const end = index === run.length - 1 ? chars.length :
        Math.min(start + Array.from(part.text).length, Math.max(start, chars.length - (run.length - index - 1)));
      part.replace(chars.slice(start, end).join(''));
      start = end;
    });
  }
  for (const run of texts.values()) replace(run, text);
  for (const [index, run] of argumentsByIndex) {
    replace(run, (original) => toolArguments(toolNames.get(index), original, path) as string);
  }
  return stream;
}

/** Rebase display and typed path fields before replay. Keep the shared journal and attachment identities intact. */
export function localWorkspacePaths(events: readonly SharedEvent[], workspaceRoot: string): SharedEvent[] {
  const rules = new Map<string, ReturnType<typeof rebaser>>();
  return events.map(({ workspaceRoot: source, ...event }) => {
    if (!isWorkspaceRoot(source) || source === workspaceRoot || !hasWorkspacePaths(event.type)) return event;
    if (!rules.has(source)) rules.set(source, rebaser(source, workspaceRoot));
    const { path, text } = rules.get(source)!;
    const data = record(event.data);
    if (!data) return event;
    if (event.type === 'assistant/message') return { ...event, data: { ...data, message: messageText(data.message, text, path),
      ...(data.stream !== undefined ? { stream: streamPaths(data.stream, text, path) } : {}) } };
    // Harness compares this string byte-for-byte with the advertised assistant tool-call block.
    if (event.type === 'tool/call') return 'arguments' in data ?
      { ...event, data: { ...data, arguments: toolArguments(data.name, data.arguments, path) } } : event;
    return { ...event, data: { ...data,
      // Native file tool result text starts with this path header. The file body and snippets stay byte-for-byte intact.
      message: messageText(data.message, (text) => text.replace(/^(<path>)([^\r\n]+?)(<\/path>)/u,
        (_match, start: string, value: string, end: string) => start + path(value) + end)),
      ...(data.meta !== undefined ? { meta: pathFields(data.meta, path) } : {}),
    } };
  });
}
