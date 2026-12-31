(async function settings(){
  const el=id=>document.getElementById(id);
  const text=(id,value)=>el(id).textContent=value;
  const groups=[...document.querySelectorAll('#dv [data-field]')];
  function appearance(){
    const theme=document.querySelector('[data-bs-theme]')?.dataset.bsTheme;
    const bg=getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g)?.map(Number);
    const dark=theme ? theme==='dark' : bg && bg.length>=3 && bg[3]!==0 ?
      bg.slice(0,3).reduce((a,b)=>a+b)<384 : window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    el('dv').classList.toggle('dark',!!dark);
  }
  appearance();
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change',appearance);
  for(const group of groups) for(const button of group.querySelectorAll('button')){
    button.type='button';
    button.onclick=()=>{
      const input=el(group.dataset.field);
      input.value=button.dataset.value;
      input.oninput();
    };
  }
  for(const details of document.querySelectorAll('#dv details')) details.ontoggle=()=>resize();
  const [existing]=await homebridge.getPluginConfig();
  const config={platform:'DashView',name:'DashView',theme:'auto',finish:'silver',accent:'#B42C2C',
    location:'',homeview:'',diagnostics:false,secondsBar:true,swipeIndicators:true,agenda:'Agenda',groceries:'Groceries',syncPort:8789,...existing};
  delete config.dateName; // Retire the old option on the next settings save.
  const save=()=>homebridge.updatePluginConfig([config]);
  const resize=()=>homebridge.fixScrollHeight();
  let available=false, busy=false, refreshId=0, hosts=[], pairError='';
  function privateIP(value){
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value) &&
      value.split('.').length===4 && value.split('.').every(n=>/^(0|[1-9]\d{0,2})$/.test(n) && Number(n)<256);
  }
  function address(){
    // Prefer the LAN host the browser used, especially for Docker.
    let referrer='';
    try{referrer=new URL(document.referrer).hostname;}catch{}
    let host=[referrer,window.location.hostname].find(name=>
      privateIP(name) || /^[a-z0-9][a-z0-9.-]*\.local$/i.test(name));
    if(!host){
      const choices=[...new Set(hosts.filter(privateIP))];
      host=choices.length===1?choices[0]:'';
    }
    const valid=el('syncPort').validity.valid && config.syncPort;
    el('address').value=host && valid?'http://'+host+':'+config.syncPort:'';
    el('address').placeholder=!valid?'Enter a valid sync port':available?'Use the Homebridge LAN address':'Save plugin to reveal address';
    el('copy').disabled=!el('address').value;
  }
  function controls(){
    el('pair').disabled=busy || !available || !privateIP(el('homeview').value.trim());
    el('finishPair').disabled=busy || !/^\d{4}$/.test(el('pin').value.trim());
    el('cancel').disabled=el('forget').disabled=busy;
  }
  el('pin').oninput=controls;
  function update(){
    const valid=/^#[a-f0-9]{6}$/i.test(el('accent').value) && el('syncPort').validity.valid && el('syncPort').value;
    if(valid){homebridge.enableSaveButton();save();}
    else homebridge.disableSaveButton();
    el('accent').classList.toggle('is-invalid',!/^#[a-f0-9]{6}$/i.test(el('accent').value));
    el('hexError').hidden=!el('accent').classList.contains('is-invalid');
    el('accent').setAttribute('aria-invalid',String(!el('hexError').hidden));
    if(el('hexError').hidden) el('swatch').value=config.accent;
    for(const group of groups) for(const button of group.querySelectorAll('button'))
      button.setAttribute('aria-pressed',String(config[group.dataset.field]===button.dataset.value));
    address();controls();resize();
  }
  for(const field of ['theme','finish','accent','location','homeview','diagnostics','secondsBar','swipeIndicators','agenda','groceries','syncPort']){
    const prop=el(field).type==='checkbox'?'checked':'value';
    el(field)[prop]=config[field];
    el(field).oninput=()=>{
      config[field]=field==='syncPort'?Number(el(field).value):el(field)[prop];
      if(field==='homeview' && available){pairError='';text('pairHelp',pairPrompt());}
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
  el('location').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();el('find').click();}};
  el('find').onclick=async()=>{
    const query=el('location').value.trim();
    el('find').disabled=true;
    el('cities').hidden=true;
    text('cityHelp','Searching…');
    try{
      const {places}=await call('cities',{input:query});
      if(el('location').value.trim()!==query)return;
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
    finally{el('find').disabled=false;}
    resize();
  };

  function pairPrompt(){
    return privateIP(el('homeview').value.trim())?'Request a PIN now. You can save this address after pairing.':
      'Enter the local IPv4 address of your HomeView to request a PIN.';
  }
  function display(info){
    const starting=info.status?.startsWith('Starting');
    const active=!!info.status && !info.beforeStart;
    available=active && !starting;
    const setup=starting?'DashView is starting. Request PIN will become available here automatically.':
      'Save the plugin, restart Homebridge, then reopen these settings to request a PIN. You can enter the IP address now or later.';
    text('notice',starting?'Preparing DashView. First launch can take several minutes.':
      'First setup · Choose your city, save and restart Homebridge. Reopen settings to pair HomeView and get your sync key.');
    el('notice').hidden=available;
    text('pairState',info.pending?'Enter PIN':info.status || 'Waiting for setup');
    el('pairState').classList.toggle('online',!!info.paired && !/offline/i.test(info.status));
    if(!info.pending) el('pin').value='';
    el('confirmPin').hidden=!info.pending;
    el('forget').hidden=!info.paired;
    el('homeview').disabled=!!(info.paired||info.pending);
    el('pair').hidden=!!(info.paired||info.pending);
    if(!available || info.pending || info.paired) pairError='';
    text('pairHelp',!available?setup:info.pending?'Enter the four digits on HomeView within two minutes.':
      info.paired?'Disconnect to pair another HomeView.':pairError || pairPrompt());
    controls();
    if(info.hosts) hosts=info.hosts;
    address();
    el('reveal').disabled=el('reset').disabled=!active;
    if(!active) hideKey();
    const current=active && info.connected && info.received && Date.now()-info.received<300000;
    text('syncBadge',!active?'Waiting for setup':!info.connected?'Offline':current?(info.secure?'Encrypted':'Legacy'):info.received?'Delayed':'Waiting');
    el('syncBadge').classList.toggle('online',!!current && !!info.secure);
    text('syncState',!active?'Save and restart Homebridge to start sync. Reopen settings to show the sync key.':
      !info.connected?'Sync port unavailable. Change the port and restart Homebridge.':
      !el('address').value?'Use your Homebridge LAN address with port '+config.syncPort+'.':
      info.received?'Last sync '+new Date(info.received).toLocaleString()+(info.secure?'':' · Upgrade your Mac app for encrypted sync.'):'Waiting for DashView Sync');
    resize();
  }

  async function refresh(){
    if(busy)return;
    const id=++refreshId;
    try{const info=await call('info');if(id===refreshId)display(info);}
    catch(e){
      if(id!==refreshId)return;
      display({});
      for(const field of ['notice','pairHelp','syncState']) text(field,e.message);
    }
  }

  for(const [id,action] of [['pair','pair'],['finishPair','finish'],['cancel','cancel'],['forget','forget']]){
    el(id).onclick=async()=>{
      if(busy || el(id).disabled)return;
      ++refreshId;
      pairError='';
      busy=true;
      el('homeview').disabled=true;
      controls();
      text('pairHelp','Contacting HomeView…');
      try{
        const info=await call(action,action==='finish'?{pin:el('pin').value.trim()}:
          action==='pair'?{host:el('homeview').value.trim()}:{});
        display(info);
      }catch(e){
        busy=false;
        pairError=e.message;
        await refresh();
        if(available) text('pairHelp',e.message);
      }
      finally{el('pin').value='';busy=false;controls();resize();}
    };
  }
  let hideTimer;
  function hideKey(){clearTimeout(hideTimer);el('key').value='';el('secret').hidden=true;text('reveal','Show sync key');resize();}
  el('reveal').onclick=async()=>{
    if(!el('secret').hidden)return hideKey();
    try{
      el('key').value=(await call('key')).key;
      hideTimer=setTimeout(hideKey,30000);
      el('secret').hidden=false;text('reveal','Hide sync key');resize();
    }catch(e){text('syncState',e.message);}
  };
  let confirmReset=false;
  el('reset').onclick=async()=>{
    if(!confirmReset){
      confirmReset=true;text('reset','Confirm reset');
      setTimeout(()=>{confirmReset=false;text('reset','Reset key & clear data');},6000);
      return;
    }
    confirmReset=false;text('reset','Reset key & clear data');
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
  document.addEventListener('visibilitychange',()=>{if(document.hidden)hideKey();else refresh();});
  await refresh();
  setInterval(()=>{if(!document.hidden)refresh();},15000);
})().catch(()=>{document.getElementById('notice').hidden=false;document.getElementById('notice').textContent='Could not load settings. Reopen the plugin in Homebridge UI.';});
