import {randomInt} from 'node:crypto';
import {createSocket} from 'node:dgram';
import {isIP} from 'node:net';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import type {CameraStreamingDelegate, PrepareStreamRequest, PrepareStreamCallback, StreamingRequest,
  StreamRequestCallback, SnapshotRequest, SnapshotRequestCallback, VideoInfo, Resolution} from '@homebridge/hap-nodejs';
import {SrtpSession, SrtcpSession, RtpHeader, RtcpSrPacket, RtcpSenderInfo,
  ProtectionProfileAes128CmHmacSha1_80} from 'werift-rtp';
import type {Worker} from './worker.js';

export const resolutions:Resolution[] = [[1088,1088,30],[544,544,30],[320,240,15]];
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

class Viewer {
  readonly ssrc = randomInt(1,0x80000000);
  readonly socket;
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
  video?:VideoInfo;

  constructor(readonly request:PrepareStreamRequest, private fail:()=>void) {
    this.socket = createSocket(request.addressVersion==='ipv6'?'udp6':'udp4');
    const {srtp_key:key,srtp_salt:salt} = request.video;
    const config = {profile:ProtectionProfileAes128CmHmacSha1_80,keys:{
      localMasterKey:key,localMasterSalt:salt,remoteMasterKey:key,remoteMasterSalt:salt}};
    this.rtp = new SrtpSession(config);
    this.rtcp = new SrtcpSession(config);
    this.socket.on('message',packet=>{
      try { this.rtcp.decrypt(packet); this.arm(); } catch { /* Ignore unrelated UDP traffic. */ }
    });
    this.arm();
  }

  arm() {
    clearTimeout(this.timeout);
    this.timeout=setTimeout(this.fail,30000);
  }

  configure(video:VideoInfo,ffmpeg:string) {
    const {width:w,height:h,fps} = video;
    if (!resolutions.some(([x,y,f])=>x===w && y===h && f===fps)) throw Error('Unsupported video size');
    this.video=video;
    this.arm();
    this.waiting=true;
    this.scaling?.kill('SIGKILL');
    this.scaling=undefined;
    if (w===1088) return;
    // The native HomeView stream never gets a second lossy encode.
    const proc=this.scaling=spawn(ffmpeg,['-loglevel','error','-probesize','32','-analyzeduration','0',
      '-threads','1','-r','30','-f','h264','-i','pipe:0','-an','-vf',
      `fps=${fps},scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
      '-c:v','libx264','-threads','2','-tune','zerolatency','-preset','veryfast','-profile:v','high',
      '-g',String(fps),'-b:v',Math.max(64,video.max_bit_rate)+'k','-x264-params','aud=1:repeat-headers=1',
      '-f','h264','pipe:1']);
    let buf:Buffer=Buffer.alloc(0);
    proc.stderr.resume();
    const failed=()=>{ if(this.scaling===proc) this.fail(); };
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
    else if (this.scaling.stdin.writableLength>2*1024*1024) this.fail();
    else this.scaling.stdin.write(data);
  }

  private send(frame:Buffer) {
    const v=this.video!;
    try {
      const limit=Math.min(1200,Math.max(200,(v.mtu||1200)-32));
      for(const {data,marker} of payloads(frame,limit)) {
        const header=new RtpHeader({marker,ssrc:this.ssrc,payloadType:v.pt,
          sequenceNumber:this.seq,timestamp:this.timestamp});
        this.socket.send(this.rtp.encrypt(data,header));
        this.seq=(this.seq+1)&65535;
        this.packetCount=(this.packetCount+1)>>>0;
        this.octetCount=(this.octetCount+data.length)>>>0;
      }
      const now=Date.now();
      if(now>=this.reportAt){
        const ntpTimestamp=(BigInt(now)+2208988800000n)*4294967296n/1000n;
        const senderInfo=new RtcpSenderInfo({ntpTimestamp,rtpTimestamp:this.timestamp,
          packetCount:this.packetCount,octetCount:this.octetCount});
        this.socket.send(this.rtcp.encrypt(new RtcpSrPacket({ssrc:this.ssrc,senderInfo}).serialize()));
        this.reportAt=now+Math.max(500,v.rtcp_interval*1000);
      }
      this.timestamp=(this.timestamp+90000/v.fps)>>>0;
    } catch { this.fail(); }
  }

  close(){
    clearTimeout(this.timeout);
    this.scaling?.kill('SIGKILL');
    this.scaling=undefined;
    this.socket.close();
  }
}

export class Camera implements CameraStreamingDelegate {
  private viewers=new Map<string,Viewer>();
  private live=false;
  worker?:Worker;
  constructor(private forceStop:(id:string)=>void) {}

  attach(worker:Worker){
    this.worker=worker;
    worker.on('frame',(data,key)=>{for(const viewer of this.viewers.values()) viewer.frame(data,key);});
    worker.on('streamError',()=>this.close());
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
      srtp_key.length!==16 || srtp_salt.length!==14 || this.viewers.has(id))
      return cb(Error('Camera not ready or invalid stream parameters'));
    let prepared=false;
    const fail=()=>{
      if(!this.viewers.has(id)) return;
      this.stop(id);
      if(prepared) this.forceStop(id); else cb(Error('Could not open camera transport'));
    };
    const viewer=new Viewer(req,fail);
    this.viewers.set(id,viewer);
    viewer.socket.on('error',fail);
    viewer.socket.connect(port,req.targetAddress,()=>{
      if(!this.viewers.has(id)) return;
      prepared=true;
      cb(undefined,{video:{port:viewer.socket.address().port,ssrc:viewer.ssrc,srtp_key,srtp_salt}});
    });
  }

  handleStreamRequest(req:StreamingRequest,cb:StreamRequestCallback){
    const id=req.sessionID;
    if(req.type==='stop') { this.stop(id); return cb(); }
    const viewer=this.viewers.get(id);
    if(!viewer || !this.worker) return cb(Error('Unknown camera session'));
    try {
      viewer.configure({...viewer.video!,...req.video},this.worker.ffmpeg);
      if(!this.live){
        this.live=true;
        this.worker.request('live').catch(()=>this.close());
      }
    } catch {
      this.stop(id);
      return cb(Error('Unsupported camera request'));
    }
    cb();
  }

  private stop(id:string){
    this.viewers.get(id)?.close();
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
