import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../packages/plugin/dist/qwen-search.js';

const keyRef = 'QWEN_TOKEN_PLAN_API_KEY';

test('Qwen search uses the managed Token Plan credential and only structured search sources', async (t) => {
  let provider;
  let credential;
  apply({
    web: { registerSearchProvider: (value) => { provider = value; } },
    credentials: {
      async describe(ref) { assert.equal(ref, keyRef); return { configured: Boolean(credential) }; },
      async resolve(ref) { assert.equal(ref, keyRef); return credential && { value: credential }; },
    },
  });
  assert.equal(provider.id, 'qwen-token-plan-search');
  assert.equal(await provider.ready(), false);
  const network = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer ' + credential);
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'qwen3.8-flash');
    assert.ok(body.input.includes('Pandoc'));
    assert.deepEqual(body.tools, [{ type: 'web_search' }]);
    return Response.json({ output: [
      { type: 'web_search_call', status: 'completed', action: { sources: [
        { url: 'https://pandoc.org/MANUAL.html' },
        { url: 'javascript:alert(1)' },
        { url: 'https://user:password@example.test/' },
      ] } },
      { type: 'message', content: [{ type: 'output_text', text: 'Pandoc manual [unverified](https://example.test/guess)', annotations: [
        { type: 'url_citation', url: 'https://pandoc.org/MANUAL.html', title: 'Pandoc User’s Guide' },
        { type: 'url_citation', url: 'https://pandoc.org/', title: 'Pandoc' },
      ] }] },
    ] });
  });
  await assert.rejects(provider.search({ query: 'Pandoc' }), /API Key/);
  assert.equal(network.mock.callCount(), 0);
  credential = 'synthetic-first';
  assert.equal(await provider.ready(), true);
  assert.deepEqual(await provider.search({ query: 'Pandoc', maxResults: 1 }), {
    sources: [{ url: 'https://pandoc.org/MANUAL.html', title: 'Pandoc User’s Guide' }],
    content: 'Pandoc manual [unverified](https://example.test/guess)',
    truncated: true,
  });
  credential = 'synthetic-rotated';
  const later = await provider.search({ query: 'Pandoc' });
  assert.equal(later.sources.length, 2);
  assert.equal(network.mock.calls[1].arguments[1].headers.Authorization, 'Bearer synthetic-rotated');
});

test('Qwen search surfaces auth and no-search failures and honors cancellation', async (t) => {
  let provider;
  apply({
    web: { registerSearchProvider: (value) => { provider = value; } },
    credentials: { async resolve() { return { value: 'synthetic-secret' }; } },
  });
  const request = { query: 'Pandoc' };
  const network = t.mock.method(globalThis, 'fetch', async () =>
    new Response('upstream error synthetic-secret', { status: 401 }));
  await assert.rejects(provider.search(request), { message: 'Qwen Token Plan 联网搜索失败（HTTP 401）。' });
  network.mock.mockImplementation(async () => Response.json({ output: [{ type: 'message', content: [] }] }));
  await assert.rejects(provider.search(request), /没有返回已执行/);
  const abort = AbortSignal.abort();
  await assert.rejects(provider.search(request, abort), { name: 'AbortError' });
  assert.equal(network.mock.callCount(), 2);
});
