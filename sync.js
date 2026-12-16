'use strict';
// Синхронизация с облаком. Работает поверх app.js (его функции вызываются во время работы, не при загрузке).
const DAY=86400000, GRACE_DAYS=7, LOCAL_KEYS=['scanner','paper','printerMode','drawer','autoPrint','termMode','termUrl','termToken'];
let syncing=false, syncInfo={state:'off',text:''};

const getDevice=()=>read('meta','device');
const saveDevice=d=>write('meta',d,'device');
async function cloudCall(server,path,body,token){
  const r=await fetch(server.replace(/\/+$/,'')+path,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  return{status:r.status,data:await r.json().catch(()=>({}))};
}
// Google Таблица: тот же обмен, но запрос идёт на веб-приложение Apps Script (text/plain, чтобы не было предварительного CORS-запроса)
async function callApi(d,path,body){
  if(d.kind==='sheets'){
    const r=await fetch(d.server,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify({action:path.replace('/api/',''),key:d.token,...body})});
    const data=await r.json().catch(()=>({}));
    return{status:data.code||r.status,data};
  }
  return cloudCall(d.server,path,body,d.token);
}
async function cloudConnectSheets(url,key,mode,deviceName){
  const d={server:url,kind:'sheets',token:key};
  const {status,data}=await callApi(d,'/api/join',{device:deviceName});
  if(status!==200)throw new Error(data.error==='auth'?t('badKey'):(data.error||('HTTP '+status)));
  await saveDevice({...d,reg:data.reg,store:data.store||'Google Sheets',seq:0,paidUntil:data.paid_until,email:''});
  await write('meta',1000,'counter');
  if(mode==='register')await enqueueAll();else{await enqueueAll(false,false);if(S)S.updated=0}
}
function syncLabel(){
  const el=$('#sync');if(!el)return;
  el.textContent={off:'',ok:'● '+t('cloudOk'),busy:'● …',offline:'● '+t('cloudOffline'),expired:'● '+t('cloudExpired'),auth:'● '+t('cloudAuth')}[syncInfo.state]||'';
  el.style.color={ok:'#86efac',offline:'#fcd34d',expired:'#fca5a5',auth:'#fca5a5'}[syncInfo.state]||'#fff';
  el.classList.toggle('hide',syncInfo.state==='off');
}
// добавить всё локальное в очередь отправки
async function enqueueAll(settingsToo=true,productsToo=true){
  const tx=db.transaction(['outbox','products','sales'],'readwrite'),ob=tx.objectStore('outbox');
  if(settingsToo)ob.put({key:'settings:main',kind:'settings',id:'main',t:Date.now()});
  if(productsToo)for(const p of await req(tx.objectStore('products').getAll()))ob.put({key:'product:'+p.id,kind:'product',id:p.id,t:Date.now()});
  for(const s of await req(tx.objectStore('sales').getAll()))ob.put({key:'sale:'+s.number,kind:'sale',id:String(s.number),t:Date.now()});
  await done(tx);
}
async function cloudConnect(server,mode,email,password,storeName,deviceName){
  const body=mode==='register'?{email,password,name:storeName,device:deviceName}:{email,password,device:deviceName};
  const {status,data}=await cloudCall(server,'/api/'+(mode==='register'?'register':'login'),body);
  if(status!==200)throw new Error(data.error||('HTTP '+status));
  const counter=1000;
  await saveDevice({server,token:data.token,reg:data.reg,store:data.store,seq:0,paidUntil:data.paid_until,email});
  await write('meta',counter,'counter'); // у каждой кассы своя серия номеров: R-1001, R-1002…
  if(mode==='register')await enqueueAll();else{await enqueueAll(false,false);if(S)S.updated=0}
}
async function cloudDisconnect(){await remove('meta','device');await remove('outbox',undefined).catch(()=>{});const tx=db.transaction('outbox','readwrite');tx.objectStore('outbox').clear();await done(tx);syncInfo={state:'off',text:''};syncLabel()}

function localSettingsOnly(){const o={};for(const k of LOCAL_KEYS)if(k in S)o[k]=S[k];return o}
async function readDoc(o){
  if(o.kind==='product')return read('products',o.id);
  if(o.kind==='sale')return(await read('sales',o.id))||(await read('sales',Number(o.id)));
  const s={...S};for(const k of LOCAL_KEYS)delete s[k];return s;
}
async function applyRemote(c){
  if(c.kind==='settings'){
    if(c.updated<=(S?.updated||0))return false;
    const merged={...c.data,...(S?localSettingsOnly():{})};
    S=merged;await putRawSettings(S);return true;
  }
  const store=c.kind==='product'?'products':'sales',key=c.kind==='product'?c.id:(c.data.number);
  const local=await read(store,key);
  if(local&&(local.updated||0)>=c.updated)return false;
  const tx=db.transaction(store,'readwrite');tx.objectStore(store).put(c.data);await done(tx);return true;
}
async function syncNow(){
  if(syncing||!db)return;const d=await getDevice();if(!d?.token)return;
  if(!navigator.onLine){syncInfo.state='offline';return syncLabel()}
  syncing=true;syncInfo.state='busy';syncLabel();
  try{
    for(let round=0;round<30;round++){
      const batch=(await read('outbox')).slice(0,200),changes=[];
      for(const o of batch){const doc=await readDoc(o);if(doc)changes.push({kind:o.kind,id:o.id,updated:doc.updated||o.t,data:doc})}
      const {status,data}=await callApi(d,'/api/sync',{since:d.seq,changes});
      if(status===402){d.paidUntil=data.paid_until;await saveDevice(d);syncInfo.state='expired';break}
      if(status===401){syncInfo.state='auth';break}
      if(status!==200)throw new Error('HTTP '+status);
      let changed=false;
      // Google отдаёт порцию поменьше; повторять, пока не заберём всё
      for(const c of data.changes)changed=(await applyRemote(c))||changed;
      // удалить из очереди только то, что не менялось за время отправки
      const tx=db.transaction('outbox','readwrite'),ob=tx.objectStore('outbox');
      for(const o of batch){const cur=await req(ob.get(o.key));if(cur&&cur.t===o.t)ob.delete(o.key)}
      await done(tx);
      d.seq=data.seq;d.paidUntil=data.paid_until;if(data.store)d.store=data.store;if(data.reg)d.reg=data.reg;await saveDevice(d);
      if(changed){products=await loadProducts();if(user&&S)user=S.users.find(u=>u.id===user.id)||null;uiRefresh()}
      if(!data.more&&!(await read('outbox')).length){syncInfo.state='ok';break}
    }
  }catch(e){syncInfo.state='offline';syncInfo.text=String(e.message||e)}
  finally{syncing=false;syncLabel()}
}
// после просрочки подписки продажи работают ещё 7 дней, потом блокируются
async function salesBlocked(){const d=await getDevice();return !!(d?.token&&d.paidUntil&&Date.now()>d.paidUntil+GRACE_DAYS*DAY)}
function uiRefresh(){
  if(!user){if(!S)return;return}
  if(!$('#modal').classList.contains('hide'))return;
  if(view==='sale'&&$('#grid'))drawProducts();else if(view==='products'&&document.activeElement.tagName!=='INPUT')productsView();else if(view==='history')historyView();
}
function startSync(){
  syncNow();setInterval(syncNow,15000);
  window.addEventListener('online',syncNow);
}
