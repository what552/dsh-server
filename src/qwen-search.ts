const credential = 'QWEN_TOKEN_PLAN_API_KEY';
const endpoint = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/responses';
const model = 'qwen3.8-flash';

export const name = 'qwen-token-plan-search';
export const inject = ['web', 'credentials'];

interface SearchSource {
  url: string;
  title?: string;
  snippet?: string;
}

interface SearchResult {
  sources: SearchSource[];
  content?: string;
  truncated?: true;
}

interface SearchProvider {
  id: string;
  title: { en: string; zh: string };
  available(): boolean;
  ready(): Promise<boolean>;
  search(request: { query: string; maxResults?: number }, signal?: AbortSignal): Promise<SearchResult>;
}

interface SearchContext {
  web: { registerSearchProvider(provider: SearchProvider): void };
  credentials: {
    describe(ref: string): Promise<{ configured: boolean }>;
    resolve(ref: string): Promise<{ value: string } | undefined>;
  };
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [];
}

function shortText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function normalize(data: { output?: unknown; error?: unknown; status?: unknown }, maxResults: number): SearchResult {
  const output = rows(data?.output);
  const searches = output.filter((item) => item.type === 'web_search_call' && item.status !== 'failed');
  if (data?.error || data?.status === 'failed' || !searches.length) {
    throw new Error('Qwen Token Plan 没有返回已执行的联网搜索。');
  }
  const messages = output.filter((item) => item.type === 'message').flatMap((item) => rows(item.content));
  const sources = new Map<string, SearchSource>();
  const primary = searches.flatMap((item) =>
    rows((item.action as { sources?: unknown } | undefined)?.sources));
  const citations = messages.flatMap((part) => rows(part.annotations)).filter((item) => item.type === 'url_citation');
  for (const item of [...primary, ...citations]) {
    if (typeof item.url !== 'string' || item.url.length > 4096) continue;
    const parsed = URL.parse(item.url);
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) continue;
    const url = parsed.href;
    const previous = sources.get(url);
    const title = previous?.title ?? shortText(item.title, 500);
    const snippet = previous?.snippet ?? shortText(item.snippet, 1_000);
    sources.set(url, { url, ...(title && { title }), ...(snippet && { snippet }) });
  }
  const content = sources.size
    ? shortText(messages.filter((part) => part.type === 'output_text').map((part) => shortText(part.text, 4_000)).join('\n'), 4_000)
    : '';
  return { sources: [...sources.values()].slice(0, maxResults), ...(content && { content }), ...(sources.size > maxResults && { truncated: true }) };
}

export function apply({ web, credentials }: SearchContext) {
  web.registerSearchProvider({
    id: name,
    title: { en: 'Qwen Token Plan Search', zh: 'Qwen Token Plan 联网搜索' },
    available: () => true,
    async ready() {
      return (await credentials.describe(credential).catch(() => undefined))?.configured === true;
    },
    async search({ query, maxResults = 10 }, signal) {
      signal?.throwIfAborted();
      const key = (await credentials.resolve(credential))?.value;
      if (!key) throw new Error('请在当前云端账号设置里保存 Qwen Token Plan API Key。');
      const deadline = AbortSignal.timeout(45_000);
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          input: `请调用联网搜索，查询以下主题并简要总结来源。查询主题：${query}`,
          tools: [{ type: 'web_search' }],
          enable_thinking: false,
          max_output_tokens: 512,
        }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Qwen Token Plan 联网搜索失败（HTTP ${response.status}）。`);
      }
      return normalize(await response.json(), maxResults);
    },
  });
}
