// Node.js 24+. Run with node proxy.js issue <tokens> or node proxy.js serve.
import { createServer } from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';

const file = process.env.QSW_DB;
if (!file) throw Error('请设置 QSW_DB 为扩展目录外的 SQLite 文件路径。');
const db = new DatabaseSync(resolve(file));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS members(code TEXT PRIMARY KEY, quota INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, expires INTEGER);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, member TEXT NOT NULL UNIQUE, started INTEGER NOT NULL);`);
const hash = key => createHash('sha256').update(key).digest('hex');
const member = key => db.prepare('SELECT * FROM members WHERE code=?').get(key);
const models = (process.env.MODELS || process.env.DEFAULT_MODEL || '').split(',').map(x=>x.trim()).filter(Boolean);
const month = 30*24*3600*1000;

function settle(id, tokens) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const job = db.prepare('SELECT member FROM jobs WHERE id=?').get(id);
    if (!job) throw Error('结算记录不存在或已结算。');
    db.prepare('UPDATE members SET used=min(quota,used+?) WHERE code=?').run(tokens,job.member);
    db.prepare('DELETE FROM jobs WHERE id=?').run(id);
    db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}
const [cmd='serve',arg,value] = process.argv.slice(2);
if (cmd === 'issue') {
  if (!Number.isSafeInteger(Number(arg)) || Number(arg)<1) throw Error('请提供正整数 token 额度。');
  const code = 'QSW-'+randomBytes(20).toString('hex');
  db.prepare('INSERT INTO members(code,quota) VALUES(?,?)').run(hash(code),Number(arg));
  console.log(code);
} else if (cmd === 'pending') {
  console.table(db.prepare('SELECT id,started FROM jobs').all());
} else if (cmd === 'settle') {
  if (!Number.isSafeInteger(Number(value)) || Number(value)<0) throw Error('请提供核实后的 token 数。');
  settle(arg, Number(value));
} else if (cmd === 'serve') {
  if (!process.env.UPSTREAM_KEY || !process.env.UPSTREAM_BASE || !models.length)
    throw Error('请配置 UPSTREAM_BASE、UPSTREAM_KEY 和 MODELS。');
  createServer(handle).listen(Number(process.env.PORT||8787),process.env.HOST||'127.0.0.1',()=>console.log('QSW 网关已启动'));
} else throw Error('支持 serve / issue / pending / settle');

function reply(res,status,body) {
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(body));
}
async function readPayload(req) {
  const sizeLimit=24*1024*1024;
  if (Number(req.headers['content-length'])>sizeLimit) throw Error('too_large');
  let size=0;
  const chunks=[];
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>sizeLimit) throw Error('too_large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
async function handle(req,res) {
  try {
    if (req.method==='OPTIONS') {
      res.writeHead(204,{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'Authorization,Content-Type,X-QSW-Client'});res.end();return;
    }
    res.setHeader('Access-Control-Allow-Origin','*');
    const m=member(hash((req.headers.authorization||'').replace(/^Bearer\s+/i,'')));
    if (!m) return reply(res,401,{error:'invalid_member_key'});
    const path=new URL(req.url,'http://localhost').pathname;
    if(path==='/v1/activate' && req.method==='POST' && m.expires===null)
      db.prepare('UPDATE members SET expires=? WHERE code=? AND expires IS NULL').run(Date.now()+month,m.code);
    const current=member(m.code);
    if (current.expires!==null && current.expires<=Date.now()) return reply(res,403,{error:'expired'});
    if ((path==='/v1/activate' && req.method==='POST') || (path==='/v1/me' && req.method==='GET'))
      return reply(res,200,{tier:'月卡',expiresAt:current.expires,quota:{used:current.used,limit:current.quota},models});
    if (path==='/v1/models' && req.method==='GET') return reply(res,200,{data:models.map(id=>({id}))});
    if (path!=='/v1/chat/completions'||req.method!=='POST') return reply(res,404,{error:'not_found'});
    if (!current.expires) return reply(res,403,{error:'activate_first'});
    let body;
    try {body=await readPayload(req);} catch(e) {return reply(res,e.message==='too_large'?413:400,{error:'invalid_payload'});}
    if (!models.includes(body?.model)) return reply(res,403,{error:'model_not_in_plan'});
    if (!Array.isArray(body.messages)||!body.messages.length) return reply(res,400,{error:'messages_required'});
    const id=randomUUID();
    // One outstanding request per card. Recheck balance and expiry at reservation time.
    const reserved=db.prepare(`INSERT OR IGNORE INTO jobs(id,member,started)
      SELECT ?,code,? FROM members WHERE code=? AND used<quota AND expires>?`).run(id,Date.now(),m.code,Date.now());
    if (!reserved.changes) {
      const latest=member(m.code);
      if (latest.expires<=Date.now()) return reply(res,403,{error:'expired'});
      if (latest.used>=latest.quota) return reply(res,402,{error:'quota_exceeded'});
      return reply(res,429,{error:'member_request_pending'});
    }
    const latest=member(m.code);
    const remaining=latest.quota-latest.used;
    const payload={model:body.model,messages:body.messages,temperature:0.7,
      stream:true,stream_options:{include_usage:true},max_tokens:Math.min(4096,remaining)};
    let upstream;
    try {
      upstream=await fetch(process.env.UPSTREAM_BASE.replace(/\/+$/,'')+'/chat/completions',
        {method:'POST',headers:{Authorization:'Bearer '+process.env.UPSTREAM_KEY,'Content-Type':'application/json'},
         body:JSON.stringify(payload),signal:AbortSignal.timeout(150000)});
    } catch (err) {
      if(err.cause?.code==='ECONNREFUSED' || err.cause?.code==='ENOTFOUND') settle(id,0);
      return reply(res,502,{error:'upstream_unreachable',request:id});
    }
    if (!upstream.ok || !upstream.body) {
      settle(id,0);
      return reply(res,upstream.status>=400?upstream.status:502,{error:'upstream_rejected',detail:(await upstream.text()).slice(0,320)});
    }
    if (!upstream.headers.get('content-type')?.includes('text/event-stream')) {
      const result=await upstream.json();
      const tokens=result.usage?.total_tokens;
      if (!Number.isSafeInteger(tokens)||tokens<0) return reply(res,502,{error:'usage_missing',request:id});
      settle(id,tokens); return reply(res,200,result);
    }
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    let tokens=null, buffer='';
    const decoder=new TextDecoder();
    const consume=line=>{
      if (!line.startsWith('data:')) return;
      const data=line.slice(5).trim();
      if(!data||data==='[DONE]') return;
      const usage=JSON.parse(data).usage?.total_tokens;
      if (Number.isSafeInteger(usage)&&usage>=0) tokens=usage;
    };
    try {
      for await (const chunk of upstream.body) {
        buffer+=decoder.decode(chunk,{stream:true});
        const lines=buffer.split('\n');buffer=lines.pop();
        for(const line of lines) consume(line);
        if (!res.destroyed) res.write(chunk);
      }
      consume(buffer+decoder.decode());
      if (tokens===null) throw Error('上游未返回 token 用量');
      settle(id,tokens);
    } catch {
      // Preserve the reservation for operator reconciliation after an incomplete response.
      if (!res.destroyed) res.write('\n\ndata: '+JSON.stringify({error:{message:'用量待核对，请联系发码人。记录 '+id}})+'\n\n');
    }
    res.end();
  } catch(e) {
    if(!res.headersSent) reply(res,502,{error:'gateway_error'});
    else res.end();
    console.error('网关处理异常', e.name);
  }
}

