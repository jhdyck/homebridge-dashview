import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter,once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSocket} from 'node:dgram';
import {Server} from 'node:net';
import {createCipheriv,randomBytes} from 'node:crypto';
import {promisify} from 'node:util';
import {join,resolve} from 'node:path';
import {fork,spawnSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {RtpPacket, SrtpSession, SrtcpSession, ProtectionProfileAes128CmHmacSha1_80} from 'werift-rtp';
import {encode,decode,decodeWithLists,writeUInt16 as u16,writeUInt32 as u32,writeFloat32LE as float}
  from '../node_modules/@homebridge/hap-nodejs/dist/lib/util/tlv.js';
import {REQUIRED_VIDEO_RESOLUTIONS} from '../node_modules/@homebridge/hap-nodejs/dist/lib/camera/videoCodecConfiguration.js';
import {HomebridgeAPI} from '../node_modules/homebridge/dist/api.js';
import register,{DashView} from '../dist/index.js';
import {candidates,select} from '../dist/location.js';
import {Camera,VideoClock,payloads,requestsPicture,ReceiverFeedback} from '../dist/camera.js';

const root=resolve('.local/hb');
mkdirSync(root,{recursive:true});
new HomebridgeAPI().user.setStoragePath(root);

test('video clock stays aligned across report jitter, timestamp wrap and pauses',()=>{
  const clock=new VideoClock(0xffffff00);
  const first=clock.frame(500,30,135);
  assert.equal(first.timestamp,0xffffff00);
  let previous=first;
  for(let n=1;n<=120;n++){
    const next=clock.frame(500+n*1000/30+(n%3)*4,30,2);
    assert.equal((next.timestamp-previous.timestamp)>>>0,3000);
    assert(next.start+2>previous.start+(n===1?135:2)+30);
    assert(Math.abs(next.start+2-(500+135+n*1000/30))<.01);
    previous=next;
  }
  const a=clock.report(500.25),b=clock.report(1009.75);
  assert.equal((b.rtpTimestamp-a.rtpTimestamp)>>>0,45855);
  assert(Math.abs(Number(b.ntpTimestamp-a.ntpTimestamp)/2**32-.5095)<1e-8);
  assert.equal((clock.frame(5500,15,1).timestamp-first.timestamp)>>>0,450000);
});

test('a late burst inside the sender budget keeps its original presentation times',()=>{
  const clock=new VideoClock(0);
  clock.frame(0,30,135);
  for(const [i,now] of [95,96,100,134,167].entries()){
    const next=clock.frame(now,30,2);
    assert.equal(next.timestamp,(i+1)*3000);
    assert(Math.abs(next.start+2-(135+(i+1)*1000/30))<.01);
  }
  assert.equal(clock.frame(600,30,2).timestamp,54000);
});

function receiverReport(ssrc,highest,lost){
  const rr=Buffer.alloc(32);
  rr.set([129,201,0,7]);
  rr.writeUInt32BE(ssrc,8);
  rr.writeIntBE(lost,13,3);
  rr.writeUInt32BE(highest,16);
  rr.writeUInt32BE(180,20);
  return rr;
}

test('repeated picture requests back off without blocking a new loss or viewer',()=>{
  const feedback=new ReceiverFeedback();
  const other=new ReceiverFeedback();
  const accepted=[];
  for(let i=0;i<116;i++){
    const now=i*32000/116;
    assert(!feedback.update(receiverReport(42,100+i,0),42));
    if(feedback.allowPictureRequest(now)){
      accepted.push(now);
      feedback.fullPicture();
    }
  }
  assert.equal(accepted.length,7);
  assert.equal(accepted[0],0);
  for(let i=3;i<accepted.length;i++) assert(accepted[i]-accepted[i-1]>=6000);
  assert(other.allowPictureRequest(32000));
  assert(!feedback.allowPictureRequest(32000));
  assert(feedback.allowPictureRequest(33500));
});

test('only new confirmed loss on this stream requests repair',()=>{
  const feedback=new ReceiverFeedback();
  const rr=receiverReport(42,500,1);
  rr[12]=16;
  assert.equal(feedback.update(rr,43),false);
  assert.equal(feedback.update(rr.subarray(0,20),42),false);
  assert.equal(feedback.summary,'no loss report');
  assert.equal(feedback.update(rr,42),false);
  assert.equal(feedback.summary,'receiver loss 6.3%, jitter 2.0 ms');
  const report=(highest,lost)=>feedback.update(receiverReport(42,highest,lost),42);
  assert(!report(500,1)); // duplicate
  assert(!report(499,1)); // reordered
  assert(!report(550,0)); // delayed packet arrived
  assert(!report(600,1));
  assert(report(650,1)); // even when loss rounds to zero percent
  assert(!report(700,2));
  assert(!report(750,3));
  assert(!report(800,3)); // same burst
  assert(!report(850,3));
  assert(!report(900,4));
  assert(report(950,4));
  assert(!report(1000,5));
  feedback.fullPicture();
  assert(!report(1050,5)); // new picture already sent
  const wrap=new ReceiverFeedback();
  assert(!wrap.update(receiverReport(42,0xfffffff0,-1),42));
  assert(!wrap.update(receiverReport(42,4,0),42));
  assert(wrap.update(receiverReport(42,15,0),42));
});

test('only simultaneous identical snapshots share work and diagnostics start off',async()=>{
  const logs=[];
  const cam=new Camera(()=>{},{info:v=>logs.push(v),warn:v=>logs.push(v)});
  const renderer=new EventEmitter();
  let calls=0;
  renderer.request=async()=>Buffer.from(String(++calls)).toString('base64');
  cam.attach(renderer);
  const snap=promisify(cam.handleSnapshotRequest.bind(cam));
  const [one,two]=await Promise.all([snap({width:640,height:360}),snap({width:360,height:360})]);
  assert.deepEqual(one,two);
  assert.equal(calls,1);
  assert.notDeepEqual(await snap({width:640,height:360}),one);
  await assert.rejects(snap({width:1.5,height:360}));
  assert.equal(calls,2);
  assert.deepEqual(logs,[]);
});

test('city, region and country disambiguate names',()=>{
  const rows=['Illinois','Missouri'].map(admin1=>({admin1,name:'Springfield',country:'United States',
    country_code:'US',latitude:39,longitude:-89,timezone:'America/Chicago'}));
  assert.equal(select(candidates(rows,'Springfield'),'Springfield'),undefined);
  const name='Springfield, Illinois, United States';
  assert.equal(select(candidates(rows,name),name).zone,'America/Chicago');
  assert.equal(candidates(rows,'Austin').length,0);
});

test('compound feedback requests a new picture only for the affected viewer',()=>{
  const rr=Buffer.from('80c9000100000001','hex');
  const pli=Buffer.from('81ce00020000000100000002','hex');
  const fir=Buffer.from('84ce000400000001000000000000000201000000','hex');
  for(const msg of [pli,fir]){
    assert(requestsPicture(Buffer.concat([rr,msg]),2));
    assert(!requestsPicture(msg,3));
    assert(!requestsPicture(msg.subarray(0,-1),2));
  }
  assert(!requestsPicture(rr,2));
});

test('RTP packetization preserves all bytes across short and long start codes',()=>{
  const nal=Buffer.concat([Buffer.from([0x65]),Buffer.alloc(10240,4)]);
  const units=[...payloads(Buffer.concat([Buffer.from([0,0,0,1,9,10,0,0,0,1,103,21,0,0,1]),nal]),600)];
  assert.deepEqual(units.shift().data,Buffer.from([103,21]));
  assert.equal(units.filter(p=>p.marker).length,1);
  assert(units.at(-1).marker);
  assert(units.every(p=>p.data.length<=600));
  assert.deepEqual(Buffer.concat(units.map(p=>p.data.subarray(2))),nal.subarray(1));
});

// Drive the actual HAP characteristics, including the capability selection that
// happens before the camera delegate gets a request. All keys are ephemeral.
async function openHomeKitStream(accessory,hap,sock,key,salt) {
  const service=accessory.getService(hap.Service.CameraRTPStreamManagement);
  const char=name=>service.getCharacteristic(hap.Characteristic[name]);
  const video=decode(Buffer.from(char('SupportedVideoStreamConfiguration').value,'base64'))[1];
  assert(video.length<=255);
  const formats=decodeWithLists(video)[3].map(entry=>{
    const size=decode(entry);
    return [size[1].readUInt16LE(),size[2].readUInt16LE(),size[3][0]];
  });
  for(const [w,h] of REQUIRED_VIDEO_RESOLUTIONS)
    assert(formats.some(([x,y,f])=>x===w && y===h && f===30),`missing ${w}x${h} at 30 fps`);
  const codec=decode(decode(video)[2]);
  assert.deepEqual([...codec[1]],[0,1,2]);
  assert.deepEqual([...codec[2]],[0,1,2]);
  const audio=decode(decode(Buffer.from(char('SupportedAudioStreamConfiguration').value,'base64'))[1]);
  assert.equal(audio[1][0],2); // AAC-ELD
  assert.equal(decode(audio[2])[3][0],1); // 16 kHz
  const peer=Object.assign(new EventEmitter(),{isAlive:()=>true,localAddress:'127.0.0.1',getLocalAddress:()=>'127.0.0.1'});
  const session=randomBytes(16);
  const address=encode(1,0,2,peer.localAddress,3,u16(sock.address().port),4,u16(9000));
  const setup=char('SetupEndpoints');
  await setup.handleSetRequest(encode(1,session,3,address,4,encode(1,0,2,key,3,salt),
    5,encode(1,0,2,randomBytes(16),3,randomBytes(14))).toString('base64'),peer);
  const response=decode(Buffer.from(await setup.handleGetRequest(peer),'base64'));
  assert.equal(response[2][0],0);
  assert.deepEqual(response[1],session);
  const ports=decode(response[3]);
  assert.notEqual(ports[3].readUInt16LE(),ports[4].readUInt16LE());
  const selected=char('SelectedRTPStreamConfiguration');
  const control=cmd=>encode(1,session,2,cmd);
  const params=encode(1,0,2,encode(1,1,2,1,3,0),3,encode(1,u16(1280),2,u16(720),3,30),
    4,encode(1,99,2,u32(1234),3,u16(2000),4,float(.5),5,u16(1200)));
  const sound=encode(1,2,2,encode(1,1,2,0,3,1,4,20),
    3,encode(1,110,2,u32(4321),3,u16(24),4,float(.5),6,13),4,0);
  await selected.handleSetRequest(encode(1,control(1),2,params,3,sound).toString('base64'),peer);
  return {ssrc:response[6].readUInt32LE(),stop:()=>selected.handleSetRequest(
    encode(1,control(0)).toString('base64'),peer)};
}

test('Homebridge camera, settings IPC, Mac sync and encrypted loopback video',
  {timeout:240000},async t=>{
  const api=new HomebridgeAPI();
  const registered=once(api,'registerPlatform');
  register(api);
  assert((await registered).includes('DashView'));
  const ui=fork(join('homebridge-ui','server.js'),[],{env:{...process.env,HOMEBRIDGE_STORAGE_PATH:root}});
  t.after(()=>ui.kill());
  await once(ui,'message');
  const call=async path=>{
    ui.send({action:'request',path,requestId:1});
    const [msg]=await once(ui,'message');
    assert(msg.payload.success);
    return msg.payload.data;
  };
  const first=await call('/info');
  assert.equal(first.beforeStart,true);
  assert(Array.isArray(first.hosts));
  assert(!('key' in first));
  assert.match((await call('/pair')).error,/Save settings and restart/);
  assert.match((await call('/key')).error,/Save settings and restart/);
  const logs=[];
  const plugin=new DashView({...console,info:v=>logs.push(v)},{temperatureUnit:'F',diagnostics:true,syncBind:'127.0.0.1',syncPort:48789},api);
  t.after(()=>api.emit('shutdown'));
  const published=once(api,'publishExternalAccessories');
  api.emit('didFinishLaunching');
  const [[accessory]]=await published;
  assert.equal(accessory.category,api.hap.Categories.IP_CAMERA);
  assert.equal(accessory.displayName,'DashView');
  const info=accessory.getService(api.hap.Service.AccessoryInformation);
  assert.equal(info.getCharacteristic(api.hap.Characteristic.Name).value,'DashView');
  assert(!info.testCharacteristic(api.hap.Characteristic.ConfiguredName));
  assert.equal((await call('/info')).connected,true);
  const {key}=await call('/key');
  assert(key.length>=30);
  const push=async (secret,raw)=>{
    const url='http://127.0.0.1:48789/sync/v2';
    const response=await fetch(url+'/challenge',{method:'POST'});
    const challenge=Buffer.from(await response.arrayBuffer());
    const nonce=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',Buffer.from(secret,'base64url'),nonce);
    cipher.setAAD(challenge);
    const body=Buffer.concat([challenge,nonce,cipher.update(raw),cipher.final(),cipher.getAuthTag()]);
    return fetch(url,{method:'POST',body});
  };
  const raw=JSON.stringify({events:[],groceries:['🥦 Broccoli','Oats','Rice','Milk','Tea','Limes','Bread','Pears']});
  assert.equal((await push(randomBytes(32).toString('base64url'),raw)).status,401);
  assert.equal((await push(key,'{}')).status,400);
  assert.equal((await push(key,raw)).status,200);
  const cam=plugin.camera;
  const snapshot=await promisify(cam.handleSnapshotRequest.bind(cam))({width:480,height:270});
  assert.equal(snapshot.readUInt16BE(0),0xffd8);
  const sof=snapshot.indexOf(Buffer.from([255,192]));
  assert.equal(snapshot.readUInt16BE(sof+5),270);
  assert.equal(snapshot.readUInt16BE(sof+7),270);
  const tile=await promisify(cam.handleSnapshotRequest.bind(cam))({width:1280,height:720});
  const header=tile.indexOf(Buffer.from([255,192]));
  assert.equal(tile.readUInt16BE(header+5),1088);
  assert.equal(tile.readUInt16BE(header+7),1088);
  const sock=createSocket('udp4');
  sock.bind(0,'127.0.0.1');
  await once(sock,'listening');
  t.after(()=>sock.close());
  const k=randomBytes(16),s=randomBytes(14);
  const config={profile:ProtectionProfileAes128CmHmacSha1_80,keys:{localMasterKey:k,localMasterSalt:s,
    remoteMasterKey:k,remoteMasterSalt:s}};
  const rtp=new SrtpSession(config),rtcp=new SrtcpSession(config);
  const sessionID='test';
  const response=await promisify(cam.prepareStream.bind(cam))({sessionID,addressVersion:'ipv4',targetAddress:'127.0.0.1',
    audio:{port:9000,srtpCryptoSuite:0,srtp_key:randomBytes(16),srtp_salt:randomBytes(14)},
    video:{port:sock.address().port,srtpCryptoSuite:0,srtp_key:k,srtp_salt:s}});
  // Some controllers use a separate source port for their receiver reports.
  const feedback=createSocket('udp4');
  t.after(()=>feedback.close());
  const report=rtcp.encrypt(Buffer.from([128,201,0,1,0,0,0,1]));
  const viewer=cam.viewers.get(sessionID);
  const received=once(viewer.socket,'message',{signal:AbortSignal.timeout(2000)});
  feedback.send(report,response.video.port,'127.0.0.1');
  await received;
  assert.equal(viewer.feedback,true);
  let lastSeq;
  const stamps=[];
  const reportsSeen=[];
  const converted=[];
  let reports=0,backlog=0,last=performance.now(),peak=0;
  sock.on('message',data=>{
    assert(data.length<=1200);
    const now=performance.now();
    backlog=Math.max(0,backlog-(now-last)*2500)+data.length;
    peak=Math.max(peak,backlog);
    last=now;
    if(data[1]===200){
      const sr=rtcp.decrypt(data);
      assert.equal(sr[1],200);
      assert.equal(sr[29],202);
      assert.equal(sr.readUInt32BE(32),response.video.ssrc);
      assert.equal(sr[36],1); // CNAME
      assert.equal(sr[38+sr[37]],0);
      reportsSeen.push({wall:sr.readBigUInt64BE(8),rtp:sr.readUInt32BE(16)});
      reports++;
      return;
    }
    const pkt=RtpPacket.deSerialize(rtp.decrypt(data));
    assert.equal(pkt.header.ssrc,response.video.ssrc);
    if(lastSeq!==undefined && viewer.edge===1088)
      assert.equal(pkt.header.sequenceNumber,(lastSeq+1)&65535);
    lastSeq=pkt.header.sequenceNumber;
    if(pkt.header.marker) stamps.push(pkt.header.timestamp);
    if(stamps.length===32) sock.emit('enough');
  });
  const stream=promisify(cam.handleStreamRequest.bind(cam));
  const enough=once(sock,'enough',{signal:AbortSignal.timeout(10000)});
  await stream({sessionID,type:'start',video:{width:640,height:360,fps:30,profile:2,max_bit_rate:132,pt:99,mtu:1200,rtcp_interval:.5}});
  assert.equal(viewer.edge,1088);
  await enough;
  // Replay HomeView requests without losing packets or resetting either encoder.
  const queue=viewer.queue;
  for(const [width,height,rate] of [[1280,720,299],[640,360,132],[1280,720,299]]){
    await stream({sessionID,type:'reconfigure',video:{width,height,max_bit_rate:rate,fps:30,rtcp_interval:.5}});
    assert.equal(viewer.edge,1088);
    assert.equal(viewer.queue,queue);
    assert.equal(viewer.scaling,undefined);
    assert.equal(viewer.waiting,false);
    await sleep(80);
  }
  assert.equal(logs.filter(line=>line.includes('stream unchanged')).length,3);
  assert(!logs.some(line=>line.includes('Preparing a full frame')));
  assert.equal(reports,1);
  assert(peak<65536,`Overran a 64 KiB receiver at 20 Mbps (${peak} bytes)`);
  assert.equal((stamps[31]-stamps[1])>>>0,90000);
  // Leave the initial picture's feedback cooldown, then simulate a lost
  // picture. The next startup frame must contain a real H.264 IDR.
  await sleep(650);
  const recovered=new Promise(resolve=>{
    function onframe(data,key){
      if(!key) return;
      cam.worker.off('frame',onframe);
      resolve(data);
    }
    cam.worker.on('frame',onframe);
  });
  const pli=Buffer.from('81ce00020000000100000000','hex');
  pli.writeUInt32BE(response.video.ssrc,8);
  feedback.send(rtcp.encrypt(pli),response.video.port,'127.0.0.1');
  const frame=await Promise.race([recovered,sleep(3000,undefined,{ref:false})]);
  assert(frame,'No IDR after picture loss');
  assert([...payloads(frame,1200)].some(({data})=>(data[0]&31)===28 && (data[1]&31)===5));
  // Simulate a controller that reports a missing packet without PLI.
  // Send during the cooldown to check that one recovery survives it.
  const repair=once(cam.worker,'repair',{signal:AbortSignal.timeout(4000)});
  function onRepair(data,key){
    if(!key) return;
    cam.worker.off('frame',onRepair);
    cam.worker.emit('repair',data);
  }
  cam.worker.on('frame',onRepair);
  for(const highest of [1500,1600,1700]){
    const rr=receiverReport(response.video.ssrc,highest,1);
    feedback.send(rtcp.encrypt(rr),response.video.port,'127.0.0.1');
    await sleep(30);
  }
  const [repaired]=await repair;
  assert([...payloads(repaired,1200)].some(({data})=>(data[0]&31)===28 && (data[1]&31)===5));
  assert.equal(logs.filter(line=>line.includes('confirmed packet loss')).length,1);
  await sleep(250);
  stamps.length=0;
  const originalSend=viewer.send.bind(viewer);
  viewer.send=data=>{if(converted.length<5)converted.push(data);originalSend(data);};
  const smaller=once(sock,'enough',{signal:AbortSignal.timeout(10000)});
  await stream({sessionID,type:'reconfigure',video:{width:320,height:240,fps:15,max_bit_rate:250,rtcp_interval:.5}});
  await smaller;
  const pixels=spawnSync(cam.worker.ffmpeg,['-v','error','-f','h264','-i','pipe:0','-frames:v','1',
    '-pix_fmt','gray','-f','rawvideo','pipe:1'],{input:Buffer.concat(converted)});
  assert.equal(pixels.status,0);
  assert.equal(pixels.stdout.length,240*240);
  assert.equal((stamps[31]-stamps[16])>>>0,90000);
  stamps.length=0;
  const reduced=once(sock,'enough',{signal:AbortSignal.timeout(10000)});
  await stream({sessionID,type:'reconfigure',video:{width:544,height:544,fps:15,max_bit_rate:500,rtcp_interval:.5}});
  await reduced;
  assert.equal((stamps[31]-stamps[16])>>>0,90000);
  await stream({sessionID,type:'stop'});
  await sleep(50);
  assert.equal(viewer.pacing,undefined);
  assert.equal(viewer.queuedBytes,0);
  assert.equal(cam.viewers.size,0);
  const receiver=createSocket('udp4');
  t.after(()=>receiver.close());
  receiver.bind(0,'127.0.0.1');
  await once(receiver,'listening');
  const videoKey=randomBytes(16),salt=randomBytes(14);
  const decryptor=new SrtpSession({...config,keys:{localMasterKey:videoKey,localMasterSalt:salt,
    remoteMasterKey:videoKey,remoteMasterSalt:salt}});
  const session=await openHomeKitStream(accessory,api.hap,receiver,videoKey,salt);
  let frames=0;
  receiver.on('message',data=>{
    if(data[1]===200) return;
    const packet=RtpPacket.deSerialize(decryptor.decrypt(data));
    assert.equal(packet.header.ssrc,session.ssrc);
    if(packet.header.marker && ++frames===31) receiver.emit('video');
  });
  await once(receiver,'video',{signal:AbortSignal.timeout(8000)});
  // A second decoder joining mid-stream must get a full frame even when
  // the first viewer is receiving progressive updates.
  const late=createSocket('udp4');
  t.after(()=>late.close());
  late.bind(0,'127.0.0.1');
  await once(late,'listening');
  const joined=once(late,'enough',{signal:AbortSignal.timeout(8000)});
  let arrivals=0;
  late.on('message',packet=>{if(packet[1]===227 && ++arrivals===32) late.emit('enough');});
  await promisify(cam.prepareStream.bind(cam))({sessionID:'late',addressVersion:'ipv4',targetAddress:'127.0.0.1',
    audio:{port:9000,srtp_key:randomBytes(16),srtp_salt:randomBytes(14)},
    video:{port:late.address().port,srtpCryptoSuite:0,srtp_key:randomBytes(16),srtp_salt:randomBytes(14)}});
  await stream({sessionID:'late',type:'start',video:{width:1280,height:720,fps:30,profile:2,max_bit_rate:2000,pt:99,mtu:1200,rtcp_interval:.5}});
  await joined;
  assert(frames>50);
  await stream({sessionID:'late',type:'stop'});
  await session.stop();
  assert.equal(cam.viewers.size,0);
  await call('/reset');
  assert.equal((await push(key,raw)).status,401);
  assert(reportsSeen.length>=2);
  for(let i=1;i<reportsSeen.length;i++){
    const a=reportsSeen[i-1],b=reportsSeen[i];
    assert(Number(b.wall-a.wall)/2**32>=4.999);
    assert(Math.abs(((b.rtp-a.rtp)>>>0)-90000*Number(b.wall-a.wall)/2**32)<1.2);
  }
  const log=logs.join('\n');
  assert.match(log,/output 240x240/);
  assert.match(log,/Sync HTTP 401/);
  assert.match(log,/Snapshot .*270x270/);
  assert.match(log,/max send gap/);
  assert(!log.includes(key));
  assert(!log.includes(k.toString('base64')));
  assert.doesNotMatch(log,/Broccoli|Pears|127\.0\.0\.1|Tuesday/);
});

test('empty settings, invalid settings and offline lookup allow a clean restart', {timeout:60000}, async t=>{
  // Exercise empty config safely, without opening the normal LAN port.
  const listen=Server.prototype.listen;
  let port=0;
  t.mock.method(Server.prototype,'listen',function(...args){
    if(args[0]===8789){
      args[0]=port;
      args[1]='127.0.0.1';
    }
    return listen.apply(this,args);
  });
  const offline=t.mock.method(globalThis,'fetch',async()=>{throw Error('offline');});
  for(const settings of [{},{syncPort:-1,theme:7,location:'Example City',accent:['#123456'],diagnostics:'yes'}]){
    const api=new HomebridgeAPI();
    const messages=[];
    const plugin=new DashView({...console,info:msg=>messages.push(msg),warn:msg=>messages.push(msg)},settings,api);
    const ready=once(api,'publishExternalAccessories',{signal:AbortSignal.timeout(18000)});
    try {
      api.emit('didFinishLaunching');
      const [[accessory]]=await ready;
      assert.equal(accessory.displayName,'DashView');
      assert(!accessory.getService(api.hap.Service.AccessoryInformation)
        .testCharacteristic(api.hap.Characteristic.ConfiguredName));
      const address=plugin.services.sync.address();
      assert.equal(address.address,'127.0.0.1');
      if(port) assert.equal(port,address.port);
      port=address.port;
      assert(!messages.some(m=>m.includes('host clock')));
    } finally {
      const stopped=plugin.camera.worker && once(plugin.camera.worker,'closed',{signal:AbortSignal.timeout(11000)});
      api.emit('shutdown');
      await stopped;
    }
    assert(!plugin.services.sync.listening);
    assert(!plugin.services.control.listening);
  }
  assert(offline.mock.callCount()>=1);
});
