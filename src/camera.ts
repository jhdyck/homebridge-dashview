import {randomInt} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {isIP, SocketAddress} from 'node:net';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {CameraStreamingDelegate, PrepareStreamRequest, PrepareStreamCallback, StreamingRequest,
  StreamRequestCallback, SnapshotRequest, SnapshotRequestCallback, VideoInfo, Resolution} from '@homebridge/hap-nodejs';
import {SrtpSession, SrtcpSession, RtpHeader, RtcpSrPacket, RtcpSenderInfo,
  ProtectionProfileAes128CmHmacSha1_80} from 'werift-rtp';
import type {Worker} from './worker.js';

// HomeKit chooses a conventional format before asking the delegate to start.
// Keep the whole list in the first 255-byte video codec configuration.
export const resolutions:Resolution[] = [
  [320,180,30],[320,240,15],[320,240,30],[480,270,30],[480,360,30],
  [640,360,30],[640,480,30],[1024,768,30],[1280,720,30],[1280,960,30],
  [1920,1080,30],[1600,1200,30]
];
// Accept cached formats from 1.0.0 and 1.0.1 as well.
const accepted:Resolution[]=[...resolutions,[1088,1088,30],[544,544,30]];
const delimiter = Buffer.from([0,0,1]);
const aud = Buffer.from([0,0,0,1,9]);

// RFC 6184 single NAL units and FU-A fragments. Mark only the end of a frame.
export function* payloads(frame:Buffer,limit:number) {
  let start = frame.indexOf(delimiter);
  while (start >= 0) {
    const next = frame.indexOf(delimiter,start+3);
    const end = next<0 ? frame.length : next-Number(frame[next-1]===0);
    const nal = frame.subarray(start+3,end);
    start = next;
    if (!nal.length || (nal[0]&31)===9) continue;
    if (nal.length <= limit) {
      yield {data:nal, marker:next<0};
      continue;
    }
    for (let i=1;i<nal.length;i+=limit-2) {
      const last = i+limit-2>=nal.length;
      const prefix = Buffer.from([(nal[0]&224)|28,(nal[0]&31)|(i===1?128:0)|(last?64:0)]);
      yield {data:Buffer.concat([prefix,nal.subarray(i,i+limit-2)]),marker:last && next<0};
    }
  }
}

// A receiver report can be followed by picture loss (RFC 4585) or
// full intra request (RFC 5104) feedback in the same compound RTCP packet.
export function requestsPicture(packet:Buffer,ssrc:number){
  for(let offset=0;offset+4<=packet.length;){
    const size=4*(packet.readUInt16BE(offset+2)+1);
    if((packet[offset]>>6)!==2 || offset+size>packet.length) return false;
    if(packet[offset+1]===206 && size>=12){
      const fmt=packet[offset]&31;
      if(fmt===1 && packet.readUInt32BE(offset+8)===ssrc) return true;
      if(fmt===4){
        for(let i=offset+12;i+8<=offset+size;i+=8)
          if(packet.readUInt32BE(i)===ssrc) return true;
      }
    }
    offset+=size;
  }
  return false;
}

class Viewer {
  readonly ssrc = randomInt(1,0x1000000);
  readonly socket;
  readonly audioSocket;
  readonly audioSsrc=randomInt(1,0x1000000);
  private rtp:SrtpSession;
  private rtcp:SrtcpSession;
  private seq = randomInt(0x8000);
  private timestamp = randomInt(0x100000000);
  private packetCount = 0;
  private octetCount = 0;
  private reportAt = 0;
  private timeout?:NodeJS.Timeout;
  private scaling?:ChildProcessWithoutNullStreams;
  private waiting = true;
  private queue:Buffer[]=[];
  private queuedBytes=0;
  private pacing?:NodeJS.Timeout;
  private nextBatch=0;
  private closed=false;
  private frames=0;
  private feedback=false;
  video?:VideoInfo;

  constructor(readonly request:PrepareStreamRequest, private fail:(reason:string)=>void, private info:(message:string)=>void,
    requestPicture:()=>void) {
    const type=request.addressVersion==='ipv6'?'udp6':'udp4';
    this.socket=createSocket(type);
    // Reserve a distinct local return port for HomeKit. No audio is captured or sent.
    this.audioSocket=createSocket(type);
    const {srtp_key:key,srtp_salt:salt} = request.video;
    const config = {profile:ProtectionProfileAes128CmHmacSha1_80,keys:{
      localMasterKey:key,localMasterSalt:salt,remoteMasterKey:key,remoteMasterSalt:salt}};
    this.rtp = new SrtpSession(config);
    this.rtcp = new SrtcpSession(config);
    // A controller can return SRTCP from another port on the same host.
    const family=request.addressVersion;
    const peer=new SocketAddress({family,address:request.targetAddress}).address;
    this.socket.on('message',(packet,remote)=>{
      if(packet.length<22 || packet[1]<192 || packet[1]>223) return;
      try {
        if(new SocketAddress({family,address:remote.address}).address!==peer) return;
        const report=this.rtcp.decrypt(packet);
        if(this.frames && !this.scaling && requestsPicture(report,this.ssrc)) requestPicture();
        if(!this.feedback) this.info('Camera received controller feedback.');
        this.feedback=true;
        this.arm();
      } catch { /* Ignore unrelated UDP traffic. */ }
    });
    this.arm();
  }

  arm() {
    clearTimeout(this.timeout);
    this.timeout=setTimeout(()=>this.fail(this.video?'no camera feedback for 30 seconds':'start timed out'),30000);
  }

  configure(video:VideoInfo,ffmpeg:string) {
    const {width:w,height:h,fps} = video;
    if (!Number.isInteger(fps) || fps<1 || !accepted.some(([x,y,f])=>x===w && y===h && fps<=f))
      throw Error('Unsupported video size');
    const prior=this.video;
    this.video=video;
    this.arm();
    // Bitrate-only reconfiguration must not interrupt the native stream.
    if(prior && prior.width===w && prior.height===h && prior.fps===fps &&
      (!this.scaling || prior.max_bit_rate===video.max_bit_rate)) return;
    this.clearQueue();
    this.waiting=true;
    this.scaling?.kill('SIGKILL');
    this.scaling=undefined;
    // Like the original direct-copy camera, keep the native square picture
    // for HD sessions. Padding an HD feed would shrink it on HomeView.
    if (w>=1024 && fps===30) return;
    const proc=this.scaling=spawn(ffmpeg,['-loglevel','error','-probesize','32','-analyzeduration','0',
      '-threads','1','-r','30','-f','h264','-i','pipe:0','-an','-vf',
      `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
      '-c:v','libx264','-threads','2','-tune','zerolatency','-preset','veryfast','-profile:v',['baseline','main','high'][video.profile]??'high',
      '-g',String(fps),'-b:v',Math.max(64,video.max_bit_rate||1000)+'k','-x264-params','aud=1:repeat-headers=1',
      '-f','h264','pipe:1']);
    let buf:Buffer=Buffer.alloc(0);
    proc.stderr.resume();
    const failed=()=>{ if(this.scaling===proc) this.fail('video conversion failed'); };
    proc.on('error',failed).on('close',failed);
    proc.stdin.on('error',failed);
    proc.stdout.on('data',chunk=>{
      if(this.scaling!==proc) return;
      buf=Buffer.concat([buf,chunk]);
      let end;
      while((end=buf.indexOf(aud,5))>=0){
        this.send(buf.subarray(0,end));
        buf=buf.subarray(end);
      }
      if(buf.length>4*1024*1024) failed();
    });
  }

  frame(data:Buffer,keyframe:boolean) {
    if(!this.video || (this.waiting && !keyframe)) return;
    this.waiting=false;
    if (!this.scaling) this.send(data);
    else if (this.scaling.stdin.writableLength>2*1024*1024) this.fail('video conversion stalled');
    else this.scaling.stdin.write(data);
  }

  get needsPicture() { return this.waiting; }

  get stats() {
    return `${this.frames} frames, ${this.feedback?'received':'no'} controller feedback`;
  }

  private clearQueue(){
    clearTimeout(this.pacing);
    this.pacing=undefined;
    this.nextBatch=0;
    this.queue=[];
    this.queuedBytes=0;
  }

  // Drain at most ~14 Mbit/s in small batches. Sending a whole keyframe in
  // one tick can exhaust a Wi-Fi receiver's queue before it sees the IDR.
  private drain(){
    this.pacing=undefined;
    try {
      const {video,targetAddress}=this.request;
      const now=performance.now();
      // Account for timer drift on slower hosts. Limit catch-up to 6 ms.
      this.nextBatch=Math.max(now-6,this.nextBatch);
      let budget=3600+Math.max(0,now-this.nextBatch)*1800;
      while(this.queue.length && this.queue[0].length<=budget){
        const packet=this.queue.shift()!;
        budget-=packet.length;
        this.nextBatch+=packet.length/1800;
        this.queuedBytes-=packet.length;
        this.socket.send(packet,video.port,targetAddress);
      }
      if(this.queue.length) this.pacing=setTimeout(()=>this.drain(),Math.max(1,this.nextBatch-performance.now()));
      else this.nextBatch=0;
    } catch { this.fail('UDP send failed'); }
  }

  private enqueue(packet:Buffer){
    this.queuedBytes+=packet.length;
    this.queue.push(packet);
  }

  private send(frame:Buffer) {
    if(this.closed) return;
    const v=this.video!;
    try {
      const limit=Math.min(1200,Math.max(200,(v.mtu||1200)-32));
      for(const {data,marker} of payloads(frame,limit)) {
        const header=new RtpHeader({marker,ssrc:this.ssrc,payloadType:v.pt,
          sequenceNumber:this.seq,timestamp:this.timestamp});
        this.enqueue(this.rtp.encrypt(data,header));
        this.seq=(this.seq+1)&65535;
        this.packetCount=(this.packetCount+1)>>>0;
        this.octetCount=(this.octetCount+data.length)>>>0;
      }
      const now=Date.now();
      if(now>=this.reportAt){
        const ntpTimestamp=(BigInt(now)+2208988800000n)*4294967296n/1000n;
        const senderInfo=new RtcpSenderInfo({ntpTimestamp,rtpTimestamp:this.timestamp,
          packetCount:this.packetCount,octetCount:this.octetCount});
        this.enqueue(this.rtcp.encrypt(new RtcpSrPacket({ssrc:this.ssrc,senderInfo}).serialize()));
        this.reportAt=now+Math.max(500,v.rtcp_interval*1000);
      }
      this.timestamp=(this.timestamp+Math.round(90000/v.fps))>>>0;
      if(!this.frames) this.info('Camera sending first video frame.');
      this.frames++;
      if(this.queuedBytes>512*1024) return this.fail('video send queue stalled');
      if(!this.pacing){this.nextBatch=performance.now();this.drain();}
    } catch { this.fail('video packetization failed'); }
  }

  close(){
    this.closed=true;
    this.clearQueue();
    clearTimeout(this.timeout);
    this.scaling?.kill('SIGKILL');
    this.scaling=undefined;
    this.socket.close();
    this.audioSocket.close();
  }
}

export class Camera implements CameraStreamingDelegate {
  private viewers=new Map<string,Viewer>();
  private live=false;
  private lastPicture=-Infinity;

  private requestPicture(joining=false){
    // A new decoder needs an IDR immediately. Coalesce repeated loss
    // reports from both viewers while an IDR is still on its way.
    if(!this.live || !this.worker || (!joining && performance.now()-this.lastPicture<1500)) return;
    this.lastPicture=performance.now();
    this.worker.request('keyframe').catch(()=>{
      this.log.warn('Dashboard renderer could not refresh video.');
      this.close();
    });
  }
  worker?:Worker;
  constructor(private forceStop:(id:string)=>void, private log:Pick<Console,'info'|'warn'>) {}

  attach(worker:Worker){
    this.worker=worker;
    worker.on('frame',(data,key)=>{
      if(key) this.lastPicture=performance.now();
      for(const viewer of this.viewers.values()) viewer.frame(data,key);
    });
    worker.on('streamError',()=>{
      this.log.warn('Dashboard encoder stopped unexpectedly.');
      this.close();
    });
    worker.on('closed',()=>{this.worker=undefined; this.close();});
  }

  handleSnapshotRequest({width,height}:SnapshotRequest,cb:SnapshotRequestCallback) {
    if(!this.worker || !(width>0 && width<=4096 && height>0 && height<=4096)) return cb(Error('Snapshot unavailable'));
    this.worker.request('snapshot',{width,height}).then(jpeg=>cb(undefined,Buffer.from(jpeg,'base64')),cb);
  }

  prepareStream(req:PrepareStreamRequest,cb:PrepareStreamCallback){
    const id=req.sessionID;
    const {srtp_key,srtp_salt,srtpCryptoSuite,port}=req.video;
    if(!this.worker?.ffmpeg || !isIP(req.targetAddress) || !port || srtpCryptoSuite!==0 ||
      srtp_key.length!==16 || srtp_salt.length!==14 || this.viewers.has(id)){
      this.log.warn('Camera setup rejected. Check renderer readiness and the requested transport.');
      return cb(Error('Camera not ready or invalid stream parameters'));
    }
    this.log.info(`Camera setup requested (${req.addressVersion}).`);
    let prepared=false;
    const fail=(reason:string)=>{
      if(this.viewers.get(id)!==viewer) return;
      this.log.warn(`Camera stream failed (${reason}, ${viewer.stats}).`);
      this.stop(id);
      if(prepared) this.forceStop(id); else cb(Error('Could not open camera transport'));
    };
    const viewer=new Viewer(req,fail,message=>this.log.info(message),()=>this.requestPicture());
    this.viewers.set(id,viewer);
    let listening=0;
    const ready=()=>{
      if(this.viewers.get(id)!==viewer || ++listening!==2) return;
      prepared=true;
      this.log.info('Camera endpoints ready. Waiting for HomeKit to select video.');
      cb(undefined,{
        video:{port:viewer.socket.address().port,ssrc:viewer.ssrc,srtp_key,srtp_salt},
        audio:{port:viewer.audioSocket.address().port,ssrc:viewer.audioSsrc,
          srtp_key:req.audio.srtp_key,srtp_salt:req.audio.srtp_salt}
      });
    };
    for(const socket of [viewer.socket,viewer.audioSocket]){
      socket.on('error',err=>fail((err as NodeJS.ErrnoException).code||'UDP error'));
      socket.bind(0,ready);
    }
  }

  handleStreamRequest(req:StreamingRequest,cb:StreamRequestCallback){
    const id=req.sessionID;
    if(req.type==='stop') { this.stop(id); return cb(); }
    const viewer=this.viewers.get(id);
    if(!viewer || !this.worker) return cb(Error('Unknown camera session'));
    const {width,height,fps,max_bit_rate}=req.video;
    const format=`requested ${width}x${height} at ${fps} fps, ${max_bit_rate} kbps`;
    try {
      viewer.configure({...viewer.video!,...req.video},this.worker.ffmpeg);
      this.log.info(`Camera ${req.type} (${format}).`);
      if(!this.live){
        this.live=true;
        this.worker.request('live').catch(()=>{
          this.log.warn('Dashboard renderer could not start video.');
          this.close();
        });
      } else if(viewer.needsPicture) this.requestPicture(true);
    } catch {
      this.log.warn(`Camera request failed (${format}).`);
      this.stop(id);
      return cb(Error('Unsupported camera request'));
    }
    cb();
  }

  private stop(id:string){
    const viewer=this.viewers.get(id);
    if(viewer?.video) this.log.info(`Camera stopped (${viewer.stats}).`);
    else if(viewer) this.log.info('Camera session ended before video selection.');
    viewer?.close();
    this.viewers.delete(id);
    if(this.live && !Array.from(this.viewers.values()).some(v=>v.video)){
      this.live=false;
      this.worker?.request('stop').catch(()=>{});
    }
  }

  close(){
    for(const id of this.viewers.keys()){this.stop(id);this.forceStop(id);}
  }
}
