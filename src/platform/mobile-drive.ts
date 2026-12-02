import {pipeline} from 'node:stream/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {downloadMime} from '../drive.js';
import {ProtocolError} from '../handoff/protocol.js';
import type {Account} from './accounts.js';
import type {Store} from './adapters.js';
import {CHUNK_SIZE} from './storage.js';
import {bytes,data,json} from './http.js';

export async function mobileDrive(req:IncomingMessage,res:ServerResponse,url:URL,drive:Store,account:Account,active:()=>void,audit:(op:string,target:string)=>void) {
  const path=url.pathname.slice('/api/v1/mobile/drive/'.length), q=url.searchParams;
  if(req.method==='GET' && path==='tree') return json(res,200,drive.directory(account,q.get('path') ?? '',q.get('cwd') ?? '.'));
  if(req.method==='GET' && path==='file') {
    try {
      const {entry,stream,part}=drive.download(account,q.get('path'),q.get('etag'),req.headers.range);
      res.writeHead(part?206:200,{'Content-Type':downloadMime(entry.path),
        'Cache-Control':'no-store','Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff','ETag':'"'+entry.etag+'"',
        'Content-Length':part?part.end-part.start+1:entry.size,...part && {'Content-Range':'bytes '+part.start+'-'+part.end+'/'+entry.size}});
      return await pipeline(stream,res);
    } catch(error) {
      if(error instanceof ProtocolError && error.status===416 && 'size' in error) res.setHeader('Content-Range','bytes */'+error.size);
      throw error;
    }
  }
  if(req.method!=='POST') throw new ProtocolError(404,'网盘接口不存在');
  const part=/^uploads\/([a-f\d-]{36})\/(?:chunks\/(\d+)|(complete))$/i.exec(path);
  if(part && part[2]!==undefined) {
    if (req.headers['content-type']!=='application/octet-stream') throw new ProtocolError(415,'需要二进制分片');
    const buffer=await bytes(req,CHUNK_SIZE); active();
    await drive.chunk(account,part[1],Number(part[2]),buffer); return json(res,200,{ok:true});
  }
  const body=await data(req); active();
  let result;
  if (part?.[3]) result=await drive.complete(account,part[1]);
  else if(path==='uploads') result=await drive.initUpload(account,body);
  else {
    if (!['mkdir','move','remove'].includes(path)) throw new ProtocolError(404,'网盘接口不存在');
    if (typeof body.etag!=='string' || !body.etag) throw new ProtocolError(400,'缺少文件或目录版本');
    if (path==='mkdir') result=drive.mkdir(account,body.path,body.etag);
    if (path==='move') result=drive.move(account,body.path,body.to,body.etag);
    if (path==='remove') { drive.remove(account,body.path,body.etag);result={ok:true}; }
  }
  audit(part?'complete':path,String(body.path ?? part?.[1] ?? ''));
  json(res,200,result);
}
