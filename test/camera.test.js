import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter,once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createSocket} from 'node:dgram';
import {randomBytes} from 'node:crypto';
import {promisify} from 'node:util';
import {join,resolve} from 'node:path';
import {fork} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {RtpPacket, SrtpSession, SrtcpSession, ProtectionProfileAes128CmHmacSha1_80} from 'werift-rtp';
import {encode,decode,decodeWithLists,writeUInt16 as u16,writeUInt32 as u32,writeFloat32LE as float}
  from '../node_modules/@homebridge/hap-nodejs/dist/lib/util/tlv.js';
import {REQUIRED_VIDEO_RESOLUTIONS} from '../node_modules/@homebridge/hap-nodejs/dist/lib/camera/videoCodecConfiguration.js';
import {HomebridgeAPI} from '../node_modules/homebridge/dist/api.js';
import register,{DashView} from '../dist/index.js';
import {candidates,select} from '../dist/location.js';
import {payloads,requestsPicture} from '../dist/camera.js';

test('city, region and country disambiguate names',()=>{
  const rows=['Ontario','Quebec'].map(admin1=>({admin1,name:'Waterloo',country:'Canada',
    country_code:'CA',latitude:43,longitude:-80,timezone:'America/Toronto'}));
  assert.equal(select(candidates(rows,'Waterloo'),'Waterloo'),undefined);
  const name='Waterloo, Ontario, Canada';
  assert.equal(select(candidates(rows,name),name).zone,'America/Toronto');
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
  const root=resolve('.local/hb');
  mkdirSync(root,{recursive:true});
  const api=new HomebridgeAPI();
  api.user.setStoragePath(root);
  const registered=once(api,'registerPlatform');
  register(api);
  assert((await registered).includes('DashView'));
  const plugin=new DashView(console,{dateName:true,syncBind:'127.0.0.1',syncPort:48789},api);
  t.after(()=>api.emit('shutdown'));
  const published=once(api,'publishExternalAccessories');
  api.emit('didFinishLaunching');
  const [[accessory]]=await published;
  assert.equal(accessory.category,api.hap.Categories.IP_CAMERA);
  assert.match(accessory.displayName,/^\w+, \w+ \d+$/);
  const uuid=accessory.UUID;
  const label=accessory.getService(api.hap.Service.AccessoryInformation).getCharacteristic(api.hap.Characteristic.Name);
  const today=accessory.displayName;
  label.updateValue(today+' 1A2B');
  await Promise.resolve();
  assert.equal(label.value,today);
  plugin.camera.worker.emit('name','Wednesday, December 30');
  assert.equal(accessory.getService(api.hap.Service.AccessoryInformation)
    .getCharacteristic(api.hap.Characteristic.Name).value,'Wednesday, December 30');
  assert.equal(accessory.UUID,uuid);
  const ui=fork(join('homebridge-ui','server.js'),[],{env:{...process.env,HOMEBRIDGE_STORAGE_PATH:root}});
  t.after(()=>ui.kill());
  await once(ui,'message');
  const call=async path=>{
    ui.send({action:'request',path,requestId:1});
    const [msg]=await once(ui,'message');
    assert(msg.payload.success);
    return msg.payload.data;
  };
  assert.equal((await call('/info')).connected,true);
  const {key}=await call('/key');
  assert(key.length>=30);
  const push=(secret,raw)=>fetch('http://127.0.0.1:48789/sync/apple',
    {method:'POST',headers:{'X-DashView':'1',Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:raw});
  const raw=JSON.stringify({events:[],groceries:['🥦 Broccoli','Oats','Rice','Milk','Tea','Limes','Bread','Pears']});
  assert.equal((await push('wrong',raw)).status,401);
  assert.equal((await push(key,'{}')).status,400);
  assert.equal((await push(key,raw)).status,204);
  const cam=plugin.camera;
  const snapshot=await promisify(cam.handleSnapshotRequest.bind(cam))({width:480,height:270});
  assert.equal(snapshot.readUInt16BE(0),0xffd8);
  const sof=snapshot.indexOf(Buffer.from([255,192]));
  assert.equal(snapshot.readUInt16BE(sof+5),270);
  assert.equal(snapshot.readUInt16BE(sof+7),480);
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
  const stamps=[];
  let reports=0,backlog=0,last=performance.now(),peak=0;
  sock.on('message',data=>{
    assert(data.length<=1200);
    const now=performance.now();
    backlog=Math.max(0,backlog-(now-last)*2500)+data.length;
    peak=Math.max(peak,backlog);
    last=now;
    if(data[1]===200){assert.equal(rtcp.decrypt(data)[1],200);reports++;return;}
    const pkt=RtpPacket.deSerialize(rtp.decrypt(data));
    assert.equal(pkt.header.ssrc,response.video.ssrc);
    if(pkt.header.marker) stamps.push(pkt.header.timestamp);
    if(stamps.length===32) sock.emit('enough');
  });
  const stream=promisify(cam.handleStreamRequest.bind(cam));
  const enough=once(sock,'enough',{signal:AbortSignal.timeout(10000)});
  await stream({sessionID,type:'start',video:{width:1088,height:1088,fps:30,profile:2,max_bit_rate:2000,pt:99,mtu:1200,rtcp_interval:.5}});
  await enough;
  assert(reports>0);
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
  stamps.length=0;
  const smaller=once(sock,'enough',{signal:AbortSignal.timeout(10000)});
  await stream({sessionID,type:'reconfigure',video:{width:320,height:240,fps:15,max_bit_rate:250,rtcp_interval:.5}});
  await smaller;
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
});
