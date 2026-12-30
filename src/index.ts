import type {API, Logging, PlatformConfig, PlatformAccessory} from 'homebridge';
import {join} from 'node:path';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {Camera, resolutions} from './camera.js';
import {setup} from './setup.js';
import {Worker} from './worker.js';
import {Services} from './services.js';
import {lookup,select,type Place} from './location.js';

const plugin='homebridge-dashview';
const platform='DashView';

export default function register(api:API) {
  api.registerPlatform(plugin,platform,DashView);
}

function title(value:unknown,fallback:string){
  return typeof value==='string' && value.trim()? Array.from(value.trim()).slice(0,40).join(''):fallback;
}

export class DashView {
  private camera:Camera;
  private root:string;
  private services?:Services;
  private accessory:PlatformAccessory;
  private abort=new AbortController();
  private watchdog?:NodeJS.Timeout;
  private retry?:NodeJS.Timeout;
  private locationRetry?:NodeJS.Timeout;
  private published=false;
  private city:string;

  constructor(private log:Logging, private config:PlatformConfig,private api:API) {
    const hap=api.hap;
    this.root=join(api.user.storagePath(),'dashview');
    this.config=config??{} as PlatformConfig;
    this.city=typeof this.config.location==='string'?this.config.location.trim():'';
    this.accessory=new api.platformAccessory('DashView',hap.uuid.generate(plugin+':camera'),hap.Categories.IP_CAMERA);
    this.accessory.getService(hap.Service.AccessoryInformation)!
      .setCharacteristic(hap.Characteristic.Manufacturer,'DashView')
      .setCharacteristic(hap.Characteristic.Model,'HomeView Dashboard')
      .setCharacteristic(hap.Characteristic.SerialNumber,'DashView-1')
      .setCharacteristic(hap.Characteristic.FirmwareRevision,'1.1.2');
    this.camera=new Camera(id=>controller.forceStopStreamingSession(id),log,this.config.diagnostics===true);
    const controller=new hap.CameraController({
      cameraStreamCount:2,delegate:this.camera,
      streamingOptions:{
        supportedCryptoSuites:[hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video:{codec:{
          profiles:[hap.H264Profile.BASELINE,hap.H264Profile.MAIN,hap.H264Profile.HIGH],
          levels:[hap.H264Level.LEVEL3_1,hap.H264Level.LEVEL3_2,hap.H264Level.LEVEL4_0]
        },resolutions},
        // Negotiate the same silent camera as the original direct-copy setup.
        audio:{twoWayAudio:false,codecs:[{
          type:hap.AudioStreamingCodecType.AAC_ELD,samplerate:hap.AudioStreamingSamplerate.KHZ_16
        }]}
      }
    });
    this.accessory.configureController(controller);
    api.on('didFinishLaunching',()=>void this.start());
    api.on('shutdown',()=>this.shutdown());
  }

  private diagnostic(message:string) {
    if(this.config.diagnostics===true) this.log.info(message);
  }

  private rename(name:string) {
    if(this.config.dateName!==true || !name || this.abort.signal.aborted) return;
    const {Service,Characteristic}=this.api.hap;
    if(typeof this.accessory.updateDisplayName==='function') this.accessory.updateDisplayName(name);
    else this.accessory.displayName=name;
    const info=this.accessory.getService(Service.AccessoryInformation)!;
    info.updateCharacteristic(Characteristic.Name,name);
    // Name is read-only. ConfiguredName also supports event notifications.
    // The Home database can still retain its own controller-assigned alias.
    info.getCharacteristic(Characteristic.ConfiguredName).updateValue(name);
    this.diagnostic('Date applied to camera Name and Configured Name. Apple Home can retain a saved label.');
  }

  private async location():Promise<Place|undefined>{
    if(!this.city) return;
    const cache=join(this.root,'location.json');
    try {
      const saved=JSON.parse(await readFile(cache,'utf8'));
      if(saved.input===this.city && typeof saved.place?.zone==='string' &&
         Number.isFinite(saved.place.lat) && Number.isFinite(saved.place.lon)){
        new Intl.DateTimeFormat('en',{timeZone:saved.place.zone});
        return saved.place;
      }
    } catch { /* first launch */ }
    try {
      const place=select(await lookup(this.city,this.abort.signal),this.city);
      if(place){
        await writeFile(cache,JSON.stringify({input:this.city,place}),{mode:0o600});
        return place;
      }
    } catch { /* retry below */ }
    if(!this.abort.signal.aborted) this.log.warn('City not resolved. Check Location in DashView settings. Retrying in 5 minutes.');
  }

  private async resolveAgain(worker:Worker){
    if(this.abort.signal.aborted || this.camera.worker!==worker) return;
    const place=await this.location();
    if(this.abort.signal.aborted || this.camera.worker!==worker) return;
    if(place) await worker.request('location',place).catch(()=>{});
    else this.locationRetry=setTimeout(()=>void this.resolveAgain(worker),300000);
  }

  private async start(){
    try{
      await mkdir(this.root,{recursive:true,mode:0o700});
      if(this.abort.signal.aborted) return;
      const c=this.config;
      const port=Number.isInteger(c.syncPort) && c.syncPort>=1024 && c.syncPort<=65535 ? c.syncPort:8789;
      this.services??=new Services(this.root,port,()=>this.camera.worker,msg=>this.log.warn(msg),c.syncBind==='127.0.0.1'?'127.0.0.1':'0.0.0.0',
        msg=>this.diagnostic(msg));
      const [python,place]=await Promise.all([setup(this.root,msg=>this.log.info(msg),this.abort.signal),this.location()]);
      if(this.abort.signal.aborted) return;
      this.diagnostic(`DashView 1.1.2, ${process.platform}/${process.arch}, Node ${process.version}, ${place?'location':'host'} clock, ${c.dateName===true?'date label':'centred date'}.`);
      const worker=new Worker(python,{
        root:this.root,...place,diagnostics:c.diagnostics===true,theme:['dark','light'].includes(c.theme)?c.theme:'auto',
        finish:['starlight','rosePink','spaceGrey'].includes(c.finish)?c.finish:'silver',
        accent:typeof c.accent==='string' && /^#[a-fA-F0-9]{6}$/.test(c.accent)?c.accent:'#B42C2C',
        secondsBar:c.secondsBar!==false,swipeIndicators:c.swipeIndicators!==false,
        agenda:title(c.agenda,'Agenda'),groceries:title(c.groceries,'Groceries'),dateName:c.dateName===true
      });
      this.camera.attach(worker);
      this.watchdog=setTimeout(()=>worker.close(),60000);
      worker.on('name',name=>this.rename(name));
      worker.on('diagnostic',message=>this.diagnostic(message));
      worker.once('ready',()=>{
        clearTimeout(this.watchdog);
        if(this.abort.signal.aborted) return;
        if(!this.published){
          // Homebridge can append a unique discovery suffix on first publish.
          // Preserve that network name and restore only the accessory label.
          if(c.dateName===true){
            const {Service,Characteristic}=this.api.hap;
            const label=this.accessory.getService(Service.AccessoryInformation)!.getCharacteristic(Characteristic.Name);
            const date=this.accessory.displayName;
            label.once('change',({newValue})=>{
              if(typeof newValue==='string' && newValue.startsWith(date+' ') && /^[0-9A-F]{4}$/.test(newValue.slice(date.length+1)))
                queueMicrotask(()=>{ if(label.value===newValue) label.updateValue(date); });
            });
          }
          this.api.publishExternalAccessories(plugin,[this.accessory]);
          this.published=true;
          this.log.info('Camera ready. Add the nearby camera in Apple Home with your Homebridge pairing code.');
        }
        if(!place && this.city) void this.resolveAgain(worker);
      });
      worker.once('closed',()=>{
        clearTimeout(this.watchdog);
        clearTimeout(this.locationRetry);
        if(!this.abort.signal.aborted){
          this.log.error('Renderer stopped. Restarting in 10 seconds.');
          this.retry=setTimeout(()=>void this.start(),10000);
        }
      });
    } catch (e){
      if(!this.abort.signal.aborted){
        // Child process errors can contain paths, proxy settings or credentials.
        const code=(e as NodeJS.ErrnoException).code;
        const safe=typeof code==='string' && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : 'check storage, platform support and internet access';
        this.log.error(`Setup failed (${safe}). Retrying in 2 minutes.`);
        this.retry=setTimeout(()=>void this.start(),120000);
      }
    }
  }

  private shutdown(){
    this.abort.abort();
    clearTimeout(this.watchdog);
    clearTimeout(this.retry);
    clearTimeout(this.locationRetry);
    this.services?.close();
    this.camera.close();
    this.camera.worker?.close();
  }
}
