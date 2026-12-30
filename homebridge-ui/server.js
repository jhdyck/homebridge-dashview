import {HomebridgePluginUiServer} from '@homebridge/plugin-ui-utils';
import {request} from 'node:http';
import {join} from 'node:path';
import {networkInterfaces} from 'node:os';
import {lookup} from '../dist/location.js';

class Settings extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/cities',async ({input})=>{
      try { return {places:await lookup(input)}; }
      catch { return {error:'City search unavailable. Check your internet connection.'}; }
    });
    for (const action of ['info','pair','finish','cancel','forget','key','reset']){
      this.onRequest('/'+action,data=>this.call(action,data));
    }
    this.ready();
  }

  call(action,data) {
    return new Promise(resolve=>{
      const socketPath=join(this.homebridgeStoragePath,'dashview','settings.sock');
      const req=request({socketPath,method:'POST',path:'/'+action},res=>{
        let body='';
        res.on('data',part=>body+=part);
        res.on('end',()=>{
          try{
            const reply=JSON.parse(body);
            if(action==='info'){
              reply.hosts=Object.values(networkInterfaces()).flat()
                .filter(i=>i.family==='IPv4' && !i.internal).map(i=>i.address);
            }
            resolve(reply);
          }catch{resolve({error:'Unable to read DashView status.'});}
        });
      });
      req.setTimeout(26000,()=>req.destroy());
      req.on('error',()=>resolve({error:'Save settings and restart Homebridge to enable pairing and sync.'}));
      req.end(JSON.stringify(data||{}));
    });
  }
}
new Settings();
