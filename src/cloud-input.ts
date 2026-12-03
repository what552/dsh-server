import { Readable } from 'node:stream';
import { digest } from './handoff/protocol.js';
import { servePreviewFile } from './drive.js';
import { REMOTE_INPUT_LIMIT, WEB_REQUEST_HEADER } from './routes.js';

async function bytes(request: Request) {
  if (!request.body) throw new Error('没有收到文件');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > REMOTE_INPUT_LIMIT) { await reader.cancel(); throw new Error('单个文件最大为 8 MiB'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}

const audioFormats = new Map([['audio/webm','webm'], ['audio/mp4','m4a'], ['audio/ogg','ogg'], ['audio/wav','wav']]);
export async function transcribe(request: Request, resolveKey: (name:string) => Promise<string | undefined>) {
  const mime = request.headers.get('content-type')?.split(';')[0] ?? '';
  const format = audioFormats.get(mime);
  if (!format) throw new Error('录音格式不支持');
  const audio = await bytes(request);
  if (!audio.length) throw new Error('录音为空');
  const dashscope = await resolveKey('DASHSCOPE_API_KEY');
  const key = dashscope || await resolveKey('QWEN_TOKEN_PLAN_API_KEY');
  if (!key) throw new Error('请在当前云端账号配置 DashScope 或千问 Token Plan 密钥');
  const origin = dashscope ? 'https://dashscope.aliyuncs.com' : 'https://token-plan.cn-beijing.maas.aliyuncs.com';
  const recording = `data:${mime};base64,${audio.toString('base64')}`;
  const content = dashscope ? [{audio:recording}] : [{type:'input_audio',input_audio:{data:recording}}];
  const response = await fetch(origin + '/api/v1/services/aigc/multimodal-generation/generation', {
    method:'POST', redirect:'error', signal:AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
    headers:{Authorization:'Bearer ' + key, 'Content-Type':'application/json'},
    body:JSON.stringify({model:dashscope ? 'qwen3-asr-flash' : 'qwen-audio-3.0-asr-flash',
      input:{messages:[{role:'user',content}]},parameters:dashscope ? {asr_options:{enable_itn:true}} : {format}}),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`千问语音识别失败（HTTP ${response.status}）`); }
  const result = await response.json();
  const text = result.output?.text ?? result.output?.sentence?.text ?? result.output?.choices?.[0]?.message?.content?.[0]?.text;
  if (typeof text !== 'string' || !text.trim()) throw new Error('没有识别到语音，请重试');
  return {text:text.trim()};
}

export async function uploadToMac(request: Request, relay: (command:object, signal:AbortSignal) => Promise<unknown>) {
  if (request.headers.get('content-type') !== 'application/octet-stream') throw new Error('文件格式无效');
  const query = new URL(request.url).searchParams;
  const data = await bytes(request);
  return relay({op:query.get('shared') === '1' ? 'shared-upload' : 'upload', webRequest:request.headers.get(WEB_REQUEST_HEADER) ?? undefined, session:query.get('session'), name:query.get('name'), data:data.toString('base64')}, request.signal);
}

export async function remoteAttachment(request: Request, relay:(command:object, signal:AbortSignal)=>Promise<unknown>) {
  const query = new URL(request.url).searchParams;
  if (!query.has('seq') || !query.has('index')) throw new Error('附件标识不完整');
  const result = await relay({op:'attachment',webRequest:request.headers.get(WEB_REQUEST_HEADER) ?? undefined,session:query.get('session'),seq:Number(query.get('seq')),index:Number(query.get('index'))},request.signal) as {name:string;data:string};
  const bytes = Buffer.from(result.data,'base64');
  const sha256 = digest(bytes);
  return servePreviewFile({id:sha256,etag:sha256,sha256,path:result.name,size:bytes.length,directory:false},
    query.get('preview') === '1',async () => Readable.from([bytes]),request.signal);
}
