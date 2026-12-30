(async function settings(){
  const el=id=>document.getElementById(id);
  const text=(id,value)=>el(id).textContent=value;
  const [existing]=await homebridge.getPluginConfig();
  const config={platform:'DashView',name:'DashView',theme:'auto',finish:'silver',accent:'#B42C2C',
    location:'',homeview:'',dateName:false,agenda:'Agenda',groceries:'Groceries',syncPort:8789,...existing};
  const save=()=>homebridge.updatePluginConfig([config]);
  const resize=()=>homebridge.fixScrollHeight();
  let host='HOMEBRIDGE-IP', available=false, busy=false;
  function address(){el('address').value='http://'+host+':'+config.syncPort;}
  function update(){
    const valid=/^#[a-f0-9]{6}$/i.test(el('accent').value) && el('syncPort').validity.valid && el('syncPort').value;
    if(valid){homebridge.enableSaveButton();save();}
    else homebridge.disableSaveButton();
    el('accent').classList.toggle('is-invalid',!/^#[a-f0-9]{6}$/i.test(el('accent').value));
    el('swatch').value=config.accent;
    address();
  }
  for(const field of ['theme','finish','accent','location','homeview','dateName','agenda','groceries','syncPort']){
    const prop=field==='dateName'?'checked':'value';
    el(field)[prop]=config[field];
    el(field).oninput=()=>{
      config[field]=field==='syncPort'?Number(el(field).value):el(field)[prop];
      if(field==='location'){el('cities').hidden=true;text('cityHelp','Choose Find city to verify your location.');}
      update();
    };
  }
  el('swatch').oninput=()=>{el('accent').value=el('swatch').value.toUpperCase();el('accent').oninput();};
  update();
  async function call(action,payload={}){
    const response=await homebridge.request('/'+action,payload);
    if(response.error) throw Error(response.error);
    return response;
  }
  el('find').onclick=async()=>{
    el('cities').hidden=true;
    text('cityHelp','Searching…');
    try{
      const {places}=await call('cities',{input:el('location').value.trim()});
      if(!places.length) throw Error('No match. Try just your city name.');
      el('cities').replaceChildren(new Option('Choose your city',''),...places.map(p=>new Option(p.location,p.location)));
      el('cities').onchange=()=>{
        if(!el('cities').value)return;
        el('location').value=config.location=el('cities').value;
        text('cityHelp',places[el('cities').selectedIndex-1].zone);
        el('cities').hidden=true;
        update();resize();
      };
      if(places.length===1){el('cities').selectedIndex=1;el('cities').onchange();}
      else {el('cities').hidden=false;text('cityHelp','Select a match below the search field.');}
    }catch(e){text('cityHelp',e.message);}
    resize();
  };

  function display(info){
    available=!!info.status && !info.status.startsWith('Starting');
    text('notice',available?'':'Save settings and restart Homebridge. First launch can take several minutes.');
    el('notice').hidden=available;
    text('pairState',info.pending?'Enter PIN':info.status);
    el('confirmPin').hidden=!info.pending;
    el('forget').hidden=!info.paired;
    el('homeview').disabled=!!(info.paired||info.pending);
    el('pair').hidden=!!(info.paired||info.pending);
    el('pair').disabled=!available;
    if(info.hosts){
      let hostname='';
      try {hostname=new URL(document.referrer).hostname;}catch{}
      if(!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname) && !hostname.endsWith('.local'))
        hostname=info.hosts[0];
      host=hostname||host;
      address();
      text('syncState',!info.connected?'Sync port unavailable. Change the port and restart Homebridge.':
        info.received?'Last sync '+new Date(info.received).toLocaleString():'Waiting for DashView Sync');
    }
    resize();
  }

  async function refresh(){
    if(busy)return;
    try{const info=await call('info');if(!busy)display(info);}
    catch(e){text('notice',e.message);el('notice').hidden=false;el('pair').disabled=true;}
    resize();
  }

  for(const [id,action] of [['pair','pair'],['finishPair','finish'],['cancel','cancel'],['forget','forget']]){
    el(id).onclick=async()=>{
      if(busy)return;
      busy=true;
      text('pairHelp','Contacting HomeView…');
      try{
        const info=await call(action,{host:el('homeview').value.trim(),pin:el('pin').value.trim()});
        display(info);
        text('pairHelp',info.pending?'Enter the four digits on HomeView within two minutes.':info.paired?'HomeView paired.':'Use the local IPv4 address of your HomeView.');
      }catch(e){text('pairHelp',e.message);}
      finally{el('pin').value='';busy=false;resize();}
    };
  }
  function hideKey(){el('key').value='';el('secret').hidden=true;text('reveal','Show Sync Key');resize();}
  el('reveal').onclick=async()=>{
    if(!el('secret').hidden)return hideKey();
    try{
      el('key').value=(await call('key')).key;
      el('secret').hidden=false;text('reveal','Hide Sync Key');resize();
    }catch(e){text('syncState',e.message);}
  };
  let confirmReset=false;
  el('reset').onclick=async()=>{
    if(!confirmReset){
      confirmReset=true;text('reset','Confirm reset');
      setTimeout(()=>{confirmReset=false;text('reset','Reset Key & Clear Data');},6000);
      return;
    }
    confirmReset=false;text('reset','Reset Key & Clear Data');
    try{await call('reset');hideKey();text('syncState','Key reset. Enter the new key in DashView Sync.');}
    catch(e){text('syncState',e.message);}
  };
  for(const [button,id] of [['copy','address'],['copyKey','key']]){
    el(button).onclick=async()=>{
      el(id).select();
      try{await navigator.clipboard.writeText(el(id).value);}
      catch{if(!document.execCommand('copy'))return text('syncState','Copy the selected text manually.');}
      text(button,'Copied');setTimeout(()=>text(button,'Copy'),1800);
    };
  }
  await refresh();
  setInterval(refresh,10000);
})().catch(()=>{document.getElementById('notice').textContent='Could not load settings. Reopen the plugin in Homebridge UI.';});
