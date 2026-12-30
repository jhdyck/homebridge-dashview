import {createServer, type Server, type IncomingMessage} from 'node:http';
import {randomBytes,timingSafeEqual} from 'node:crypto';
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
  return Buffer.concat(chunks).toString('utf8');
}

export class Services {
  private sync:Server;
  private control:Server;
  private keyPath:string;
  private key:string;
  private received=0;
  private connected=false;

  constructor(root:string,port:number,private worker:()=>Worker|undefined,log:(msg:string)=>void,bind='0.0.0.0'){
    this.keyPath=join(root,'sync.key');
    this.key=existsSync(this.keyPath)?readFileSync(this.keyPath,'utf8'):this.rotate();

    // The Mac can only submit snapshots. All management stays on a local socket.
    this.sync=createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
      const reply=(n:number)=>{res.writeHead(n,{'Cache-Control':'no-store'});res.end();};
      if(req.method!=='POST' || req.url!=='/sync/apple') return reply(404);
      const auth=Buffer.from(req.headers.authorization||'');
      const expected=Buffer.from('Bearer '+this.key);
      if(req.headers['x-dashview']!=='1' || auth.length!==expected.length || !timingSafeEqual(auth,expected))
        return reply(401);
      try {
        const raw=await body(req,512*1024);
        const renderer=worker();
        if(!renderer?.ffmpeg) return reply(503);
        if(expected.toString()!=='Bearer '+this.key) return reply(401);
        await renderer.request('sync',{raw});
        this.received=Date.now();
        reply(204);
      } catch { reply(400); }
    });
    this.sync.maxConnections=8;
    this.sync.on('error',()=>log('Cannot listen on port '+port+'. Check the Calendar & Reminders port.'));
    this.sync.listen(port,bind,()=>{this.connected=true;});

    const socket=join(root,'settings.sock');
    if(existsSync(socket)) unlinkSync(socket);
    this.control=createServer(async(req,res)=>{
      res.setHeader('Content-Type','application/json');
      try{
        const data=JSON.parse(await body(req,2048));
        const action=req.url?.slice(1);
        const renderer=worker();
        if(action==='key') return res.end(JSON.stringify({key:this.key}));
        if(action==='reset'){
          this.key=this.rotate();
          this.received=0;
          if(renderer?.ffmpeg) await renderer.request('clear');
          return res.end('{}');
        }
        if(!action || !['info','pair','finish','cancel','forget'].includes(action)) throw Error('Invalid action');
        const status=renderer?.ffmpeg ? await renderer.request(action,{host:data.host,pin:data.pin}) :
          {status:'Starting renderer…'};
        res.end(JSON.stringify({...status,port,connected:this.connected,received:this.received}));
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
