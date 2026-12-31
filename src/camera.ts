import {randomBytes,randomInt} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {isIP, SocketAddress} from 'node:net';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {CameraStreamingDelegate, PrepareStreamRequest, PrepareStreamCallback, StreamingRequest,
  StreamRequestCallback, SnapshotRequest, SnapshotRequestCallback, VideoInfo, Resolution} from '@homebridge/hap-nodejs';
import {SrtpSession, SrtcpSession, RtpHeader, RtcpSrPacket, RtcpSenderInfo,
  RtcpSourceDescriptionPacket, SourceDescriptionChunk, SourceDescriptionItem,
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
// HomeView can alternate between the two 16:9 requests every few seconds,
// even when no packets are lost. Treat both as the same copy stream, including
// a fresh start at 640x360. Retain conversion for small and low-fps clients.
function nativeVideo({width,height,fps}:VideoInfo){
  return fps===30 && (width>=1024 || (width===640 && height===360));
}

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

// RFC 3550 §6.4.1. Use one clock for sample timestamps and sender reports.
// Pair each report's wall time with the corresponding 90 kHz clock reading,
// independent of timer jitter, packetization time and changes to system time.
export class VideoClock {
  private origin?:number;
  private wall=0;
  private sample=0;
  private completion=0;
  private margin=18;
  constructor(private initial=randomInt(0x100000000)) {}

  frame(now:number, fps:number, transfer:number) {
    const period=1000/fps;
    if(this.origin===undefined){
      this.origin=now;
      this.wall=Date.now();
      this.completion=now;
      // Budget for the opening IDR once. Chasing its transmission time by
      // running the next few seconds fast causes presentation clock drift.
      this.margin=Math.max(this.margin,transfer);
    } else {
      // A late encoder callback can still be on time for playout. Only
      // skip ticks if we can't deliver within the existing pacing budget.
      const delay=now-this.origin-this.sample;
      const missed=delay>=2*period && delay+transfer>period+this.margin;
      this.sample+=period*(missed ? Math.round(delay/period):1);
    }
    // Absorb short encoder stalls and recover gradually after an overrun.
    const target=this.origin+this.sample+this.margin;
    const earliest=Math.max(now,this.completion)+transfer;
    const previous=this.completion;
    this.completion=Math.max(earliest,target,previous+period*0.97);
    return {start:this.completion-transfer,timestamp:(this.initial+Math.round(this.sample*90))>>>0};
  }

  report(now:number){
    const ms=now-this.origin!;
    const micros=BigInt(this.wall+2208988800000)*1000n+BigInt(Math.round(ms*1000));
    return {ntpTimestamp:micros*4294967296n/1000000n,rtpTimestamp:(this.initial+Math.round(ms*90))>>>0};
  }
}

function receiverReport(packet:Buffer,ssrc:number){
  for(let offset=0;offset+4<=packet.length;){
    const size=4*(packet.readUInt16BE(offset+2)+1);
    if(packet[offset]>>6!==2 || offset+size>packet.length) break;
    const type=packet[offset+1];
    if(type===201 || type===200){
      let pos=offset+(type===201?8:28);
      for(let count=packet[offset]&31;count && pos+24<=offset+size;count--,pos+=24){
        if(packet.readUInt32BE(pos)===ssrc){
          const loss=(packet[pos+4]*100/256).toFixed(1);
          const jitter=(packet.readUInt32BE(pos+12)/90).toFixed(1);
          return {summary:`receiver loss ${loss}%, jitter ${jitter} ms`,
            lost:packet.readIntBE(pos+5,3),highest:packet.readUInt32BE(pos+8)};
        }
      }
    }
    offset+=size;
  }
}

// RFC 3550 §6.4.1. The fraction can round down to zero for a single
// missing packet. Compare signed cumulative totals across fresh reports.
// Wait for the next report to distinguish a gap from delayed packets.
export class ReceiverFeedback {
  private highest?:number;
  private lost=0;
  private missing=false;
  private clean=2;
  private repaired=false;
  private lastRequest=-Infinity;
  private nextRetry=0;
  private retryDelay=1500;
  summary='no loss report';

  // Repeated PLIs can mean a decoder cannot use even an intact IDR.
  // Back off per viewer so it cannot continually restart the shared
  // encoder. A quiet interval rearms normal recovery immediately.
  allowPictureRequest(now:number){
    const fresh=now-this.lastRequest>=1500;
    this.lastRequest=now;
    if(!fresh && now<this.nextRetry) return false;
    this.retryDelay=fresh?1500:Math.min(6000,this.retryDelay*2);
    this.nextRetry=now+this.retryDelay;
    return true;
  }

  update(packet:Buffer,ssrc:number){
    const report=receiverReport(packet,ssrc);
    if(!report) return false;
    const {highest,lost,summary}=report;
    if(this.highest!==undefined){
      const advance=(highest-this.highest)>>>0;
      if(!advance || advance>=0x80000000) return false;
    }
    this.highest=highest;
    this.summary=summary;
    const confirmed=this.missing && lost>=this.lost;
    this.missing=lost>this.lost;
    this.lost=lost;
    // Never keep sending large recovery pictures into sustained loss.
    this.clean=this.missing?0:this.clean+1;
    if(this.clean>=2) this.repaired=false;
    if(!confirmed || this.repaired) return false;
    this.repaired=true;
    return true;
  }

  fullPicture(){
    this.missing=false;
  }
}

// Bytes per millisecond, including RTP headers and authentication tags.
const pace=1800;

class Viewer {
  readonly ssrc = randomInt(1,0x1000000);
  readonly socket;
  readonly audioSocket;
  readonly audioSsrc=randomInt(1,0x1000000);
  private rtp:SrtpSession;
  private rtcp:SrtcpSession;
  private seq = randomInt(0x8000);
  private clock=new VideoClock();
  private previousFrame=0;
  private maxGap=0;
  private gaps=0;
  private peakQueued=0;
  private requests=0;
  private receiver=new ReceiverFeedback();
  private statsAt=0;
  private lastFrames=1;
  private packetCount = 0;
  private octetCount = 0;
  private reportAt = 0;
  // RFC 3550 compound reports. No host name, address or stable identifier.
  private description=new RtcpSourceDescriptionPacket({chunks:[new SourceDescriptionChunk({
    source:this.ssrc,items:[new SourceDescriptionItem({type:1,text:randomBytes(12).toString('hex')})]
  })]}).serialize();
  private timeout?:NodeJS.Timeout;
  private scaling?:ChildProcessWithoutNullStreams;
  private waiting = true;
  private queue:{packets:Buffer[],start:number,index:number,octets:number}[]=[];
  private queuedBytes=0;
  private pacing?:NodeJS.Timeout;
  private nextBatch=0;
  private closed=false;
  private frames=0;
  private feedback=false;
  video?:VideoInfo;

  constructor(readonly request:PrepareStreamRequest, private fail:(reason:string)=>void, private info:(message:string)=>void,
    requestPicture:(implicit:boolean)=>void) {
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
        const loss=this.receiver.update(report,this.ssrc);
        const explicit=requestsPicture(report,this.ssrc);
        if(this.frames && !this.scaling && (explicit || loss)){
          if(explicit) this.requests++;
          if(explicit && this.receiver.allowPictureRequest(performance.now())) requestPicture(false);
          else if(loss) requestPicture(true);
        }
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
    // Never interrupt a copy stream to acknowledge a different size hint.
    // Clearing the queue here also loses already numbered SRTP packets.
    if(prior && nativeVideo(prior) && nativeVideo(video)) return false;
    if(prior && prior.width===w && prior.height===h && prior.fps===fps &&
       prior.max_bit_rate===video.max_bit_rate) return false;
    this.clearQueue();
    this.waiting=true;
    this.scaling?.kill('SIGKILL');
    this.scaling=undefined;
    if (nativeVideo(video)) return true;
    const edge=Math.min(1088,w,h);
    const rate=Math.max(64,video.max_bit_rate||1000);
    const proc=this.scaling=spawn(ffmpeg,['-loglevel','error','-probesize','32','-analyzeduration','0',
      '-threads','1','-r','30','-f','h264','-i','pipe:0','-an','-vf',
      `fps=${fps},scale=${edge}:${edge}:flags=lanczos,setsar=1`,
      '-c:v','libx264','-threads','2','-tune','zerolatency','-preset','veryfast','-profile:v',['baseline','main','high'][video.profile]??'high',
      '-g',String(fps),'-b:v',rate+'k','-maxrate',rate+'k','-bufsize',rate+'k',
      '-x264-params','aud=1:repeat-headers=1:scenecut=0',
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
    return true;
  }

  frame(data:Buffer,keyframe:boolean) {
    if(!this.video || (this.waiting && !keyframe)) return;
    if(keyframe) this.receiver.fullPicture();
    this.waiting=false;
    if (!this.scaling) this.send(data);
    else if (this.scaling.stdin.writableLength>2*1024*1024) this.fail('video conversion stalled');
    else this.scaling.stdin.write(data);
  }

  get edge() { return this.scaling?Math.min(1088,this.video!.width,this.video!.height):1088; }

  get stats() {
    return `${this.frames} frames, ${this.feedback?'received':'no'} controller feedback, ${this.receiver.summary}, `+
      `${this.requests} picture requests, max send gap ${Math.round(this.maxGap)} ms, ${this.gaps} gaps over 50 ms, peak queue ${Math.ceil(this.peakQueued/1024)} KiB`;
  }

  private clearQueue(){
    clearTimeout(this.pacing);
    this.pacing=undefined;
    this.nextBatch=0;
    this.queue=[];
    this.queuedBytes=0;
  }

  private complete(now:number,octets:number,packets:number){
    this.packetCount=(this.packetCount+packets)>>>0;
    this.octetCount=(this.octetCount+octets)>>>0;
    if(!this.frames){
      this.statsAt=now;
      this.info('Camera sending first video frame.');
    } else {
      const gap=now-this.previousFrame;
      this.maxGap=Math.max(this.maxGap,gap);
      if(gap>50) this.gaps++;
    }
    this.previousFrame=now;
    this.frames++;
    if(now-this.statsAt>=30000){
      const fps=((this.frames-this.lastFrames)*1000/(now-this.statsAt)).toFixed(1);
      this.info(`Camera delivery ${fps} fps (${this.stats}).`);
      this.lastFrames=this.frames;
      this.statsAt=now;
      this.gaps=this.maxGap=this.peakQueued=0;
    }
    if(now>=this.reportAt){
      const senderInfo=new RtcpSenderInfo({...this.clock.report(now),
        packetCount:this.packetCount,octetCount:this.octetCount});
      const sr=new RtcpSrPacket({ssrc:this.ssrc,senderInfo}).serialize();
      const packet=this.rtcp.encrypt(Buffer.concat([sr,this.description]));
      this.socket.send(packet,this.request.video.port,this.request.targetAddress);
      // Follow FFmpeg's five-second SR cadence. HomeKit supplies a minimum
      // interval. Keep listening for loss and picture requests at all times.
      this.reportAt=now+Math.max(5000,(this.video!.rtcp_interval||0)*1000);
    }
  }

  // Pace the packets within each frame and also space frame completions.
  // A receiver can only display a picture once its last fragment arrives.
  private drain(){
    this.pacing=undefined;
    if(this.closed) return;
    try {
      const {video,targetAddress}=this.request;
      const now=performance.now();
      this.nextBatch=Math.max(now-6,this.nextBatch);
      while(this.queue.length){
        const frame=this.queue[0];
        if(!frame.index) this.nextBatch=Math.max(frame.start,this.nextBatch);
        const packet=frame.packets[frame.index];
        if(this.nextBatch>now+1 || (frame.index===0 && frame.start>now+0.5)){
          this.pacing=setTimeout(()=>this.drain(),Math.max(1,this.nextBatch-performance.now()));
          break;
        }
        this.nextBatch+=packet.length/pace;
        this.queuedBytes-=packet.length;
        this.socket.send(packet,video.port,targetAddress);
        if(++frame.index===frame.packets.length){
          this.queue.shift();
          this.complete(performance.now(),frame.octets,frame.index);
        }
      }
    } catch { this.fail('UDP send failed'); }
  }

  private send(frame:Buffer) {
    if(this.closed) return;
    const v=this.video!;
    try {
      const limit=Math.min(1200,Math.max(200,(v.mtu||1200)-32));
      const {start,timestamp}=this.clock.frame(performance.now(),v.fps,frame.length*1.025/pace);
      const packets:Buffer[]=[];
      let octets=0;
      for(const {data,marker} of payloads(frame,limit)) {
        const header=new RtpHeader({marker,ssrc:this.ssrc,payloadType:v.pt,
          sequenceNumber:this.seq,timestamp});
        const encrypted=this.rtp.encrypt(data,header);
        this.queuedBytes+=encrypted.length;
        if(this.queuedBytes>512*1024) return this.fail('video send queue stalled');
        packets.push(encrypted);
        this.seq=(this.seq+1)&65535;
        octets+=data.length;
      }
      if(!packets.length) return;
      this.peakQueued=Math.max(this.peakQueued,this.queuedBytes);
      this.queue.push({packets,start,index:0,octets});
      if(!this.pacing) this.drain();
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
  private snapshots=new Map<number,Promise<Buffer>>();
  private live=false;
  private lastPicture=-Infinity;

  private lastRepair=-Infinity;
  private recovery?:NodeJS.Timeout;

  private cancelRecovery(){
    clearTimeout(this.recovery);
    this.recovery=undefined;
  }

  private requestPicture(joining=false,implicit=false){
    // A new decoder needs an IDR immediately. Coalesce repeated loss
    // reports from both viewers while an IDR is still on its way.
    if(!this.live || !this.worker) return;
    const now=performance.now();
    if(implicit && now-this.lastRepair<6000) return;
    const wait=this.lastPicture+1500-now;
    if(!joining && wait>0){
      // The opening picture itself can be damaged. Keep one pending
      // request instead of ignoring feedback during the cooldown.
      this.recovery??=setTimeout(()=>{
        this.recovery=undefined;
        this.requestPicture(false,implicit);
      },Math.ceil(wait));
      return;
    }
    this.cancelRecovery();
    this.lastPicture=now;
    if(implicit) this.lastRepair=now;
    const worker=this.worker;
    this.info(joining?'Preparing a full frame for a new format or viewer.':
      implicit?'Recovering a picture after confirmed packet loss.':'Recovering a picture after receiver feedback.');
    worker.request('keyframe').catch(()=>{
      if(this.worker!==worker || !this.live) return;
      this.log.warn('Dashboard renderer could not refresh video.');
      this.close();
    });
  }
  worker?:Worker;
  constructor(private forceStop:(id:string)=>void, private log:Pick<Console,'info'|'warn'>,
    private diagnostics=false) {}

  private info(message:string){
    if(this.diagnostics) this.log.info(message);
  }

  attach(worker:Worker){
    this.worker=worker;
    worker.on('frame',(data,key)=>{
      if(key){
        this.cancelRecovery();
        this.lastPicture=performance.now();
      }
      for(const viewer of this.viewers.values()) viewer.frame(data,key);
    });
    worker.on('streamError',()=>{
      this.log.warn('Dashboard encoder stopped unexpectedly.');
      this.close();
    });
    worker.on('closed',()=>{this.worker=undefined; this.close();});
  }

  handleSnapshotRequest({width,height}:SnapshotRequest,cb:SnapshotRequestCallback) {
    if(!this.worker || ![width,height].every(n=>Number.isInteger(n) && n>0 && n<=4096))
      return cb(Error('Snapshot unavailable'));
    // Use the original artwork for HD tiles, avoiding a downscale just
    // before the controller switches to the native live stream.
    const edge=width>=1088 && height>=720 ? 1088 : Math.min(width,height,1088);
    let pending=this.snapshots.get(edge);
    if(!pending){
      const start=performance.now();
      const worker=this.worker;
      pending=worker.request('snapshot',{width:edge,height:edge}).then(jpeg=>{
        if(this.worker!==worker) throw Error('Renderer changed');
        const data=Buffer.from(jpeg,'base64');
        this.info(`Snapshot ${width}x${height} → ${edge}x${edge}, ${data.length} bytes in ${Math.round(performance.now()-start)} ms.`);
        return data;
      }).finally(()=>{
        if(this.snapshots.get(edge)===pending) this.snapshots.delete(edge);
      });
      this.snapshots.set(edge,pending);
    }
    pending.then(jpeg=>cb(undefined,jpeg),()=>{this.info('Snapshot failed. Check renderer readiness.');cb(Error('Snapshot unavailable'));});
  }

  prepareStream(req:PrepareStreamRequest,cb:PrepareStreamCallback){
    const id=req.sessionID;
    const {srtp_key,srtp_salt,srtpCryptoSuite,port}=req.video;
    if(!this.worker?.ffmpeg || !isIP(req.targetAddress) || !port || srtpCryptoSuite!==0 ||
      srtp_key.length!==16 || srtp_salt.length!==14 || this.viewers.has(id)){
      this.log.warn('Camera setup rejected. Check renderer readiness and the requested transport.');
      return cb(Error('Camera not ready or invalid stream parameters'));
    }
    this.info(`Camera setup requested (${req.addressVersion}).`);
    let prepared=false;
    const fail=(reason:string)=>{
      if(this.viewers.get(id)!==viewer) return;
      this.log.warn(`Camera stream failed (${reason}, ${viewer.stats}).`);
      this.stop(id);
      if(prepared) this.forceStop(id); else cb(Error('Could not open camera transport'));
    };
    const viewer=new Viewer(req,fail,message=>this.info(message),implicit=>this.requestPicture(false,implicit));
    this.viewers.set(id,viewer);
    let listening=0;
    const ready=()=>{
      if(this.viewers.get(id)!==viewer || ++listening!==2) return;
      prepared=true;
      this.info('Camera endpoints ready. Waiting for HomeKit to select video.');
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
      const changed=viewer.configure({...viewer.video!,...req.video},this.worker.ffmpeg);
      const edge=viewer.edge;
      this.info(`Camera ${req.type} (${format}, output ${edge}x${edge}${changed?'':', stream unchanged'}, ${this.viewers.size} sessions).`);
      if(!this.live){
        this.live=true;
        const worker=this.worker;
        worker.request('live').catch(()=>{
          if(this.worker!==worker || !this.live) return;
          this.log.warn('Dashboard renderer could not start video.');
          this.close();
        });
      } else if(changed) this.requestPicture(true);
    } catch {
      this.log.warn(`Camera request failed (${format}).`);
      this.stop(id);
      return cb(Error('Unsupported camera request'));
    }
    cb();
  }

  private stop(id:string){
    const viewer=this.viewers.get(id);
    if(viewer?.video) this.info(`Camera stopped (${viewer.stats}).`);
    else if(viewer) this.info('Camera session ended before video selection.');
    viewer?.close();
    this.viewers.delete(id);
    if(this.live && !Array.from(this.viewers.values()).some(v=>v.video)){
      this.live=false;
      this.cancelRecovery();
      this.lastRepair=-Infinity;
      this.worker?.request('stop').catch(()=>{});
    }
  }

  close(){
    this.snapshots.clear();
    for(const id of this.viewers.keys()){this.stop(id);this.forceStop(id);}
  }
}
