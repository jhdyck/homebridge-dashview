import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {join} from 'node:path';
import {renderer} from './setup.js';

const messages:Record<string,string>={
  redraw:'Visible content changed. Refreshing the active encoder.',
  weatherReady:'Weather available.',weatherDelayed:'Weather delayed or unavailable.',
  playerReady:'Now Playing received an update.',playerIdle:'Now Playing idle or disconnected.',
  refreshError:'Dashboard refresh failed. Retrying automatically.'
};

export class Worker extends EventEmitter {
  private proc:ChildProcessWithoutNullStreams;
  private next = 0;
  private pending = new Map<number,(error?:Error,value?:any)=>void>();
  ffmpeg = '';

  constructor(python:string, config:Record<string,unknown> & {root:string}) {
    super();
    const env:NodeJS.ProcessEnv={...process.env,TMPDIR:config.root};
    if(process.platform==='darwin') env.DYLD_FALLBACK_LIBRARY_PATH??='/opt/homebrew/lib:/usr/local/lib:/usr/lib';
    this.proc = spawn(python,['-Bu', join(renderer,'worker.py')],{cwd:renderer,env});
    this.proc.stderr.resume(); // Libraries may log private metadata.
    this.proc.stdin.on('error',()=>this.proc.kill());
    this.proc.on('error',()=>this.proc.kill());
    this.proc.once('close',()=>{
      this.ffmpeg = '';
      for (const done of this.pending.values()) done(Error('Renderer stopped'));
      this.emit('closed');
    });
    createInterface({input:this.proc.stdout}).on('line',line=>{
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.ready) { this.ffmpeg=msg.ready; this.emit('ready'); }
      else if (msg.name) this.emit('name',msg.name);
      else if (msg.diagnostic && Object.hasOwn(messages,msg.diagnostic))
        this.emit('diagnostic',messages[msg.diagnostic]);
      else if (msg.streamError) this.emit('streamError');
      else if (msg.frame) this.emit('frame',Buffer.from(msg.frame,'base64'),msg.keyframe);
      else this.pending.get(msg.id)?.(msg.error ? Error(msg.error) : undefined,msg.result);
    });
    this.proc.stdin.write(JSON.stringify(config)+'\n');
  }

  request(action:string, data:object={}): Promise<any> {
    return new Promise((resolve,reject)=>{
      if (!this.ffmpeg || this.pending.size>=24) return reject(Error('Renderer not ready'));
      const id = ++this.next;
      const timeout = setTimeout(()=>done(Error('Renderer timed out')),25000);
      const done = (error?:Error,value?:any)=>{
        clearTimeout(timeout);
        this.pending.delete(id);
        if (error) reject(error); else resolve(value);
      };
      this.pending.set(id,done);
      this.proc.stdin.write(JSON.stringify({...data,action,id})+'\n');
    });
  }

  close() {
    this.proc.stdin.end();
    const kill = setTimeout(()=>this.proc.kill(),4000);
    kill.unref();
    this.proc.once('close',()=>clearTimeout(kill));
  }
}
