import {createServer, type Server, type IncomingMessage} from 'node:http';
import {createDecipheriv,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,existsSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import type {Worker} from './worker.js';

async function body(req:IncomingMessage,limit:number){
  const chunks:Buffer[]=[];
  let size=0;
  for await (const data of req){
    size+=data.length;
    if(size>limit) throw Error('Too large');
    chunks.push(data);
  }
  return Buffer.concat(chunks);
}

export class Services {
  private sync:Server;
  private control:Server;
  private keyPath:string;
  private key:string;
  private received=0;
  private connected=false;

  constructor(root:string,port:number,private worker:()=>Worker|undefined,log:(msg:string)=>void,bind='0.0.0.0',
    diagnostic?:(message:string)=>void){
    this.keyPath=join(root,'sync.key');
    this.key=existsSync(this.keyPath)?readFileSync(this.keyPath,'utf8'):this.rotate();

    const upgraded=join(root,'sync-v2');
    let secure=existsSync(upgraded);
    const challenges=new Map<string,number>();
    const lastStatus=new Map<number,number>();
    // Suppress repeated failures and never print an address, payload or key.
    const outcome:Record<number,string>={200:'encrypted update received',204:'legacy update received',
      400:'invalid update',401:'check the sync key or retry the challenge',426:'update DashView Sync',
      429:'too many challenges',503:'renderer unavailable'};
    // The Mac can only submit snapshots. All management stays on a local socket.
    this.sync=createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
      res.once('finish',()=>{
        const code=res.statusCode;
        if(!diagnostic || !outcome[code] || (code===200 && req.url==='/sync/v2/challenge')) return;
        const now=performance.now();
        if(now-(lastStatus.get(code)??-Infinity)<30000) return;
        lastStatus.set(code,now);
        diagnostic(`Sync HTTP ${code} (${outcome[code]}).`);
      });
      const reply=(n:number)=>{res.writeHead(n,{'Cache-Control':'no-store'});res.end();};
      if(req.method!=='POST') return reply(404);
      if(req.url==='/sync/v2/challenge'){
        const now=Date.now();
        for(const [id,expires] of challenges) if(expires<=now) challenges.delete(id);
        if(challenges.size>=128) return reply(429);
        const nonce=randomBytes(32);
        challenges.set(nonce.toString('hex'),now+60000);
        res.writeHead(200,{'Cache-Control':'no-store','Content-Type':'application/octet-stream'});
        return res.end(nonce);
      }
      if(req.url==='/sync/v2'){
        // CryptoKit combined format after the single-use server challenge:
        // 12-byte nonce, AES-GCM ciphertext, 16-byte authentication tag.
        try {
          const packet=await body(req,512*1024+60);
          if(packet.length<=60) return reply(400);
          const challenge=packet.subarray(0,32);
          const id=challenge.toString('hex');
          const expires=challenges.get(id);
          if(!expires || expires<=Date.now()) return reply(401);
          const secret=this.key;
          const key=Buffer.from(secret,'base64url');
          const box=createDecipheriv('aes-256-gcm',key,packet.subarray(32,44),{authTagLength:16});
          box.setAAD(challenge);
          const tag=packet.subarray(-16);
          box.setAuthTag(tag);
          let raw:string;
          try { raw=Buffer.concat([box.update(packet.subarray(44,-16)),box.final()]).toString('utf8'); }
          catch { return reply(401); }
          challenges.delete(id);
          const renderer=worker();
          if(!renderer?.ffmpeg) return reply(503);
          await renderer.request('sync',{raw});
          if(secret!==this.key) return reply(401);
          if(!secure){
            writeFileSync(upgraded,'2',{mode:0o600});
            secure=true;
          }
          this.received=Date.now();
          const receipt=createHmac('sha256',key).update('DashView accepted v2').update(challenge).update(tag).digest();
          res.writeHead(200,{'Cache-Control':'no-store','Content-Type':'application/octet-stream'});
          return res.end(receipt);
        } catch {return reply(400);}
      }
      if(req.url!=='/sync/apple') return reply(404);
      if(secure) return reply(426);
      const auth=Buffer.from(req.headers.authorization||'');
      const expected=Buffer.from('Bearer '+this.key);
      if(req.headers['x-dashview']!=='1' || auth.length!==expected.length || !timingSafeEqual(auth,expected))
        return reply(401);
      try {
        const raw=(await body(req,512*1024)).toString('utf8');
        const renderer=worker();
        if(!renderer?.ffmpeg) return reply(503);
        if(secure || expected.toString()!=='Bearer '+this.key) return reply(401);
        await renderer.request('sync',{raw});
        if(secure || expected.toString()!=='Bearer '+this.key) return reply(401);
        this.received=Date.now();
        reply(204);
      } catch { reply(400); }
    });
    this.sync.maxConnections=8;
    this.sync.on('error',()=>log('Cannot listen on port '+port+'. Check the Calendar & Reminders port.'));
    this.sync.listen(port,bind,()=>{this.connected=true;diagnostic?.('Sync listener ready.');});

    const socket=join(root,'settings.sock');
    if(existsSync(socket)) unlinkSync(socket);
    this.control=createServer(async(req,res)=>{
      res.setHeader('Content-Type','application/json');
      try{
        const data=JSON.parse((await body(req,2048)).toString('utf8'));
        const action=req.url?.slice(1);
        const renderer=worker();
        if(action==='key') return res.end(JSON.stringify({key:this.key}));
        if(action==='reset'){
          this.key=this.rotate();
          challenges.clear();
          this.received=0;
          if(renderer?.ffmpeg) await renderer.request('clear');
          return res.end('{}');
        }
        if(!action || !['info','pair','finish','cancel','forget'].includes(action)) throw Error('Invalid action');
        const status=renderer?.ffmpeg ? await renderer.request(action,{host:data.host,pin:data.pin}) :
          {status:'Starting renderer…'};
        res.end(JSON.stringify({...status,port,secure,connected:this.connected,received:this.received}));
      } catch(e) { res.end(JSON.stringify({error:(e as Error).message})); }
    });
    this.control.on('error',()=>log('Cannot open the local DashView settings socket.'));
    this.control.listen(socket);
  }

  private rotate(){
    const key=randomBytes(32).toString('base64url');
    writeFileSync(this.keyPath+'.new',key,{mode:0o600});
    renameSync(this.keyPath+'.new',this.keyPath);
    return key;
  }

  close(){
    for(const server of [this.sync,this.control]){
      server.close();
      server.closeAllConnections();
    }
  }
}
