'use strict';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// деньги везде целыми агорами, чтобы не было ошибок округления
const money=a=>(a<0?'-':'')+'₪'+(Math.abs(a)/100).toFixed(2);
const agorot=v=>Math.round(parseFloat(String(v).replace(',','.'))*100);

let lang='he', S=null, user=null, view='sale', products=[], cart=[], discount=0, held=null, cat='', camera=null;
const t=(k,l=lang)=>(WORDS[k]||[k,k,k])[LANGS.indexOf(l)];

// ---------- база данных (IndexedDB) ----------
let db;
function openDb(){
  return new Promise((ok,no)=>{
    const r=indexedDB.open('kassa',2);
    r.onupgradeneeded=()=>{
      const d=r.result,has=n=>d.objectStoreNames.contains(n);
      if(!has('meta'))d.createObjectStore('meta');
      if(!has('products'))d.createObjectStore('products',{keyPath:'id'});
      if(!has('sales'))d.createObjectStore('sales',{keyPath:'number'});
      if(!has('outbox'))d.createObjectStore('outbox',{keyPath:'key'});
    };
    r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);
  });
}
const req=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
const done=tx=>new Promise((ok,no)=>{tx.oncomplete=ok;tx.onerror=tx.onabort=()=>no(tx.error)});
const read=(s,k)=>req(db.transaction(s).objectStore(s)[k?'get':'getAll'](...(k?[k]:[])));
// products и settings попадают в очередь отправки в облако той же транзакцией
async function write(store,value,key){
  const sync=store==='products'||(store==='meta'&&key==='settings');
  const tx=db.transaction(sync?[store,'outbox']:store,'readwrite'),now=Date.now();
  if(store==='products')value.updated=now;
  if(sync)tx.objectStore('outbox').put(store==='products'?{key:'product:'+value.id,kind:'product',id:value.id,t:now}:{key:'settings:main',kind:'settings',id:'main',t:now});
  tx.objectStore(store).put(value,store==='meta'&&key==='settings'?'settings':key);
  await done(tx);
}
async function remove(store,key){if(key===undefined)return;const tx=db.transaction(store,'readwrite');tx.objectStore(store).delete(key);await done(tx)}
async function putRawSettings(v){const tx=db.transaction('meta','readwrite');tx.objectStore('meta').put(v,'settings');await done(tx)}
const saveSettings=()=>{S.updated=Date.now();return write('meta',S,'settings')};
const loadProducts=async()=>(await read('products')).filter(p=>!p.deleted);

// Номер документа, сам документ и остатки пишутся одной транзакцией: всё или ничего
async function commit(doc,stockChange){
  const tx=db.transaction(['meta','sales','products','outbox'],'readwrite');
  const meta=tx.objectStore('meta'),sales=tx.objectStore('sales'),prods=tx.objectStore('products'),ob=tx.objectStore('outbox'),now=Date.now();
  const n=((await req(meta.get('counter')))||1000)+1,reg=(await req(meta.get('device')))?.reg;
  doc.number=reg?`${reg}-${n}`:n;doc.updated=now;
  if(doc.ref){
    const orig=await req(sales.get(doc.ref));
    for(const l of doc.lines){
      const o=orig.lines[l.index];
      if((o.refunded||0)-l.qty>o.qty+1e-9){tx.abort();throw new Error('refunded')}
      o.refunded=(o.refunded||0)-l.qty;
    }
    orig.updated=now;sales.put(orig);ob.put({key:'sale:'+orig.number,kind:'sale',id:String(orig.number),t:now});
  }
  meta.put(n,'counter');sales.add(doc);ob.put({key:'sale:'+doc.number,kind:'sale',id:String(doc.number),t:now});
  for(const [id,q] of stockChange){
    const p=await req(prods.get(id));
    if(doc.type==='sale'&&p&&p.stock!=null&&p.stock+q<-1e-9){tx.abort();throw new Error(`${t('noStock')}: ${p.name} (${t('stockLeft')}: ${p.stock})`)}
    if(p&&p.stock!=null){p.stock=Math.round((p.stock+q)*1000)/1000;p.updated=now;prods.put(p);ob.put({key:'product:'+p.id,kind:'product',id:p.id,t:now})}
  }
  await done(tx);
  products=await loadProducts();
  return doc;
}

async function hash(pin,salt){
  const d=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(salt+pin));
  return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
const uid=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,8);

// ---------- общее ----------
let toastT;
function toast(text,ms=3500){const el=$('#toast');el.textContent=text;el.classList.remove('hide');clearTimeout(toastT);toastT=setTimeout(()=>el.classList.add('hide'),ms)}
function modal(html){$('#box').innerHTML=html;$('#modal').classList.remove('hide');$$('#box [data-close]').forEach(b=>b.onclick=closeModal)}
async function closeModal(){
  if(camera){const c=camera;camera=null;try{await c.stop();c.clear()}catch{}}
  $('#modal').classList.add('hide');$('#box').innerHTML='';
}
function setLang(l){lang=l;document.documentElement.lang=l;document.documentElement.dir=l==='he'?'rtl':'ltr'}
const field=(id,label,value='',attr='')=>`<label>${esc(label)}<input id="${id}" value="${esc(value)}" ${attr}></label>`;
const select=(id,label,value,options)=>`<label>${esc(label)}<select id="${id}">${options.map(([v,n])=>`<option value="${v}" ${v==value?'selected':''}>${esc(n)}</option>`).join('')}</select></label>`;
function download(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
function pickFile(accept,fn){const i=document.createElement('input');i.type='file';i.accept=accept;i.onchange=async()=>{if(i.files[0])fn(await i.files[0].text())};i.click()}

// ---------- первая настройка и вход ----------
function setupScreen(){
  $('#app').innerHTML=`<main><div class="panel narrow"><h2>${t('setup')}</h2>
  ${select('lang',t('language'),lang,[['he','עברית'],['ru','Русский'],['en','English']])}
  ${field('business',t('business'))}${field('address',t('address'))}${field('taxId',t('taxId'),'','inputmode="numeric"')}
  ${select('dealer',t('dealer'),'morsheh',[['morsheh',t('morsheh')],['patur',t('patur')]])}
  ${field('uname',t('userName'))}${field('pin',t('pin'),'','type="password" inputmode="numeric" maxlength="8"')}
  <button class="primary" id="go">${t('start')}</button>
  <hr style="border:0;border-top:1px solid var(--line)"><h3>${t('joinStore')}</h3>
  ${select('jm',t('cloudKind'),'sheets',[['sheets',t('kindSheets')],['server',t('kindServer')]])}${field('js','URL','https://script.google.com/macros/s/…/exec','dir="ltr"')}<div id="jeBox" class="hide">${field('je','Email','','type="email" dir="ltr"')}</div>${field('jp',t('password')+' / '+t('sheetKey'),'','type="password"')}
  <button id="join">${t('joinStore')}</button></div></main>`;
  $('#jm').onchange=()=>{const sh=$('#jm').value==='sheets';$('#jeBox').classList.toggle('hide',sh);$('#js').value=sh?'https://script.google.com/macros/s/…/exec':(location.protocol.startsWith('http')?location.origin:'https://')};
  $('#join').onclick=async()=>{
    try{if($('#jm').value==='sheets')await cloudConnectSheets($('#js').value.trim(),$('#jp').value.trim(),'login',navigator.platform||'Kassa');
      else await cloudConnect($('#js').value.trim(),'login',$('#je').value.trim(),$('#jp').value,'',navigator.platform||'Kassa');
      for(let i=0;i<5&&!S;i++){await syncNow();S=(await read('meta','settings'))||null}
      if(!S){toast('Sync failed');return}
      setLang(S.lang);products=await loadProducts();render()}catch(e){toast(String(e.message||e))}
  };
  $('#lang').onchange=e=>{setLang(e.target.value);setupScreen()};
  $('#go').onclick=async()=>{
    const v=id=>$('#'+id).value.trim();
    if(!v('business')||!v('taxId')||!v('uname'))return toast(t('fill'));
    if(!/^\d{4,8}$/.test(v('pin')))return toast(t('pinTaken'));
    const salt=uid();
    S={business:v('business'),address:v('address'),taxId:v('taxId'),dealer:v('dealer'),vat:18,lang,scanner:'both',paper:80,regNo:'',salt,
       users:[{id:uid(),name:v('uname'),admin:true,pin:await hash(v('pin'),salt)}]};
    await saveSettings();user=S.users[0];render();
  };
}
function loginScreen(){
  $('#app').innerHTML=`<main><form class="panel narrow" id="f"><h2>${esc(S.business)}</h2>
  ${field('pin',t('pin'),'','type="password" inputmode="numeric" maxlength="8" autofocus')}<button class="primary">${t('enter')}</button></form></main>`;
  let fails=0;
  $('#f').onsubmit=async e=>{
    e.preventDefault();
    const h=await hash($('#pin').value,S.salt),u=S.users.find(u=>u.pin===h);
    if(u){user=u;view='sale';return render()}
    toast(t('badPin'));$('#pin').value='';
    if(++fails>=5){const b=$('#f button');b.disabled=true;setTimeout(()=>{b.disabled=false;fails=0},30000)}
  };
}
function render(){
  if(!S||!user||view!=='sale')stopInlineCam();
  if(!S)return setupScreen();
  if(!user)return loginScreen();
  const tabs=user.admin?['sale','history','products','promos','report','settings']:['sale','history'];
  $('#app').innerHTML=`<header><b>${esc(S.business)} · ${esc(user.name)}</b>${tabs.map(v=>`<button data-v="${v}" class="${v===view?'on':''}">${t(v)}</button>`).join('')}<button id="sync" class="hide"></button><button id="out">${t('logout')}</button></header><main></main>`;
  $$('[data-v]').forEach(b=>b.onclick=()=>{view=b.dataset.v;render()});
  $('#sync').onclick=syncNow;syncLabel();
  $('#out').onclick=()=>{user=null;cart=[];held=null;discount=0;render()};
  ({sale:saleView,history:historyView,products:productsView,promos:promosView,report:reportView,settings:settingsView})[view]();
}

// ---------- продажа ----------
const today=()=>day(Date.now());
const activePromo=id=>(S.promos||[]).find(p=>p.productId===id&&p.on!==false&&p.from<=today()&&today()<=p.to);
function promoText(p){return p.type==='bogo'?`${p.buy}+${p.free}`:p.type==='percent'?`−${p.percent}%`:`${p.n} / ${money(p.amount)}`}
// сумма строки после акции (агороты) и название акции
function lineNet(l){
  const full=Math.round(l.price*l.qty),p=activePromo(l.id);
  if(!p)return{net:full};
  let net=full;
  if(p.type==='percent')net=Math.round(full*(100-p.percent)/100);
  else if(!l.weighed&&p.type==='bogo'){const g=Math.floor(l.qty/(p.buy+p.free));net=Math.round(l.price*(l.qty-g*p.free))}
  else if(!l.weighed&&p.type==='bundle'){const g=Math.floor(l.qty/p.n);net=g*p.amount+Math.round(l.price*(l.qty-g*p.n))}
  return net<full?{net,promo:promoText(p)}:{net:full};
}
function totals(){
  let all=0,taxable=0,gross=0;
  for(const l of cart){const {net}=lineNet(l);gross+=Math.round(l.price*l.qty);all+=net;if(!l.exempt)taxable+=net}
  const k=1-discount/100,total=Math.round(all*k);
  const vat=S.dealer==='patur'?0:Math.round(Math.round(taxable*k)*S.vat/(100+S.vat));
  return{subtotal:gross,promo:gross-all,total,vat};
}
function saleView(){
  $('main').innerHTML=`<div class="sale"><div>
    <div class="row"><form class="grow" id="sf"><input id="q" placeholder="${t('search')}" autocomplete="off"></form>
    ${S.scanner!=='hw'?`<button class="primary" id="camBtn">📷 ${t('camera')}</button>`:''}${user.admin?`<button id="addScan" title="${t('scanAdd')}">🌐🔎</button>`:''}</div>
    <div id="camPanel" class="hide" style="position:relative;background:#000;border-radius:12px;overflow:hidden;flex-shrink:0;height:clamp(130px,26vh,210px);transition:outline .1s"><video id="camv2" playsinline muted autoplay style="width:100%;height:100%;object-fit:cover;display:block"></video>
      <div style="position:absolute;inset:10% 6%;border:2px solid #00e5a0;border-radius:10px;pointer-events:none"></div>
      <div id="camst2" dir="ltr" style="position:absolute;bottom:4px;inset-inline:8px;font:11px ui-monospace,monospace;color:#fff;text-shadow:0 0 3px #000;pointer-events:none"></div>
      <div style="position:absolute;top:6px;inset-inline-end:6px;display:flex;gap:6px"><button id="torch2" class="hide" style="min-height:36px;padding:4px 10px">💡</button><button id="zoom2" class="hide" style="min-height:36px;padding:4px 10px">🔍</button></div></div>
    <div class="chips" id="chips"></div><div class="grid" id="grid"></div></div>
    <div class="cart" id="cart"></div></div>`;
  $('#q').oninput=drawProducts;
  $('#sf').onsubmit=e=>{
    e.preventDefault();const q=$('#q').value.trim();if(!q)return;
    const found=matching();
    if(products.some(p=>p.barcode===q)||!found.length)scanned(q);else if(found.length===1)addToCart(found[0]);else return;
    $('#q').value='';drawProducts();
  };
  if($('#camBtn'))$('#camBtn').onclick=()=>camCtl?stopInlineCam():startInlineCam();
  if(camCtl){$('#camPanel').classList.remove('hide');camCtl.attach($('#camv2'));bindCamButtons()}
  camBtnLabel();
  if($('#addScan'))$('#addScan').onclick=()=>addByScan(true);
  drawProducts();drawCart();
}
function matching(){
  const q=($('#q')?.value||'').trim().toLowerCase();
  return products.filter(p=>(!cat||p.category===cat)&&(!q||p.name.toLowerCase().includes(q)||p.barcode.includes(q)));
}
const hue=c=>[...(c||'x')].reduce((a,ch)=>(a*31+ch.charCodeAt(0))%360,7);
function drawProducts(){
  const cats=[...new Set(products.map(p=>p.category).filter(Boolean))].sort();
  $('#chips').innerHTML=['',...cats].map(c=>`<button class="${c===cat?'on':''}" data-c="${esc(c)}">${esc(c||t('all'))}</button>`).join('');
  $$('[data-c]').forEach(b=>b.onclick=()=>{cat=b.dataset.c;drawProducts()});
  $('#grid').innerHTML=matching().slice(0,200).map(p=>`<button class="prod" data-p="${p.id}" style="--h:${hue(p.category)}${p.stock!=null&&p.stock<=0?';opacity:.45':''}"><span>${esc(p.name)}</span><b>${money(p.price)}${p.weighed?' / kg':''}</b>${p.stock!=null&&p.stock<=0?`<small class="danger">${t('noStock')}</small>`:''}</button>`).join('');
  $$('[data-p]').forEach(b=>b.onclick=()=>addToCart(products.find(p=>p.id===b.dataset.p)));
}
// товар с остатком 0 (или больше, чем есть) продать нельзя; stock=null значит «без учёта остатка»
const inCart=id=>cart.reduce((a,l)=>a+(l.id===id?l.qty:0),0);
function canAdd(p,qty){
  const cur=products.find(x=>x.id===p.id)||p;
  if(cur.stock==null)return true;
  if(inCart(p.id)+qty>cur.stock+1e-9){toast(`${t('noStock')}: ${cur.name} (${t('stockLeft')}: ${Math.max(0,cur.stock)})`);return false}
  return true;
}
function addToCart(p){
  if(p.weighed){
    modal(`<h3>${esc(p.name)}</h3><form id="wf">${field('kg',t('weight'),'','inputmode="decimal" autofocus')}<div class="row"><button class="primary grow">${t('add')}</button><button type="button" data-close>${t('cancel')}</button></div></form>`);
    $('#wf').onsubmit=e=>{e.preventDefault();const kg=Math.round(parseFloat($('#kg').value.replace(',','.'))*1000)/1000;if(kg>0&&kg<1000){if(!canAdd(p,kg))return;cart.push({...p,qty:kg});closeModal();drawCart()}};
    return;
  }
  if(!canAdd(p,1))return;
  const line=cart.find(l=>l.id===p.id&&l.price===p.price);
  if(line)line.qty++;else cart.push({...p,qty:1});
  drawCart();
}
function drawCart(){
  const {total,vat}=totals();
  $('#cart').innerHTML=`<div class="lines">${cart.map((l,i)=>`<div class="line"><div class="n">${esc(l.name)}<small>${money(l.price)} × ${l.qty}${lineNet(l).promo?` · <b style="color:#0d9488">🏷 ${lineNet(l).promo}</b>`:''}</small></div>
    ${l.weighed?'':`<button data-q="${i}" data-d="-1">−</button><button data-q="${i}" data-d="1">+</button>`}<strong>${money(lineNet(l).net)}</strong><button class="danger" data-rm="${i}">✕</button></div>`).join('')||`<p style="color:var(--dim)">${t('emptyCart')}</p>`}</div>
    <div class="row">${user.admin?`<label class="grow">${t('discount')}<input id="disc" type="number" min="0" max="100" value="${discount}"></label>`:''}
    <button id="clear">${t('clear')}</button><button id="hold">${held&&!cart.length?t('resume'):t('hold')}</button></div>
    <div class="total"><span>${t('total')}${S.dealer==='patur'?'':` <small>(${t('vat')} ${money(vat)})</small>`}</span><b>${money(total)}</b></div>
    <div class="row">${[['cash','payCash'],['card','payCard'],['bit','payBit']].map(([m,k])=>`<button class="primary pay grow" data-pay="${m}" ${cart.length&&total>0?'':'disabled'} style="min-width:90px">${t(k)}</button>`).join('')}</div>`;
  $$('[data-q]').forEach(b=>b.onclick=()=>{const l=cart[b.dataset.q];if(+b.dataset.d>0&&!canAdd(l,1))return;l.qty+=+b.dataset.d;if(l.qty<=0)cart.splice(b.dataset.q,1);drawCart()});
  $$('[data-rm]').forEach(b=>b.onclick=()=>{cart.splice(b.dataset.rm,1);drawCart()});
  if($('#disc'))$('#disc').onchange=e=>{discount=Math.min(100,Math.max(0,+e.target.value||0));drawCart()};
  $('#clear').onclick=()=>{cart=[];discount=0;drawCart()};
  $('#hold').onclick=()=>{if(cart.length){held={cart,discount};cart=[];discount=0}else if(held){({cart,discount}=held);held=null}drawCart()};
  $$('[data-pay]').forEach(b=>b.onclick=()=>payDialog(b.dataset.pay));
}
function payDialog(method){
  const {total,vat,subtotal,promo}=totals(),cash=method==='cash';
  salesBlocked().then(b=>{if(b){closeModal();toast(t('blocked'))}});
  const rounded=Math.round(total/10)*10; // наличные округляются до 10 агорот
  modal(`<h2>${t(cash?'payCash':method==='card'?'payCard':'payBit')} · ${money(cash?rounded:total)}</h2>
    ${!cash&&S.termMode==='http'&&method==='card'?`<button class="primary pay" id="charge">${t('charge')}</button>`:''}${cash?`${field('got',t('received'),(rounded/100).toFixed(2),'inputmode="decimal"')}<div class="row">${[20,50,100,200].map(n=>`<button class="grow" data-n="${n}">₪${n}</button>`).join('')}</div><h3 id="ch"></h3>`:field('appr',t('approval'))}
    ${field('bname',t('buyerName'))}${field('bid',t('buyerId'),'','inputmode="numeric"')}<div id="allocBox" class="hide">${field('alloc',t('allocation'),'','inputmode="numeric"')}</div>
    <div class="row"><button class="primary grow pay" id="ok">${t('confirm')}</button><button data-close>${t('cancel')}</button></div>`);
  const needAlloc=()=>S.dealer!=='patur'&&$('#bid').value.trim()&&total-vat>500000;
  $('#bid').oninput=()=>$('#allocBox').classList.toggle('hide',!needAlloc());
  const show=()=>{const g=agorot($('#got').value)||0;$('#ch').textContent=g>=rounded?`${t('change')}: ${money(g-rounded)}`:`${t('restCard')}: ${money(total-g)}`};
  if(cash){$('#got').oninput=show;$$('[data-n]').forEach(b=>b.onclick=()=>{$('#got').value=b.dataset.n;show()});show()}
  if($('#charge'))$('#charge').onclick=async()=>{
    $('#charge').disabled=true;toast(t('waitTerminal'));
    try{const r=await terminalCharge(total,'kassa-'+Date.now());
      if(r.approved){$('#appr').value=r.approval;toast(t('approved'));$('#charge').classList.add('hide')}else{toast(t('declined'));$('#charge').disabled=false}
    }catch(e){toast(t('terminalFail')+': '+(e.message||e));$('#charge').disabled=false}
  };
  $('#ok').onclick=async()=>{
    let pay={},rounding=0,change=0;
    if(cash){
      const g=agorot($('#got').value);
      if(!(g>0))return toast(t('fill'));
      if(g>=rounded){pay={cash:rounded};rounding=rounded-total;change=g-rounded}else pay={cash:g,card:total-g};
    }else pay={[method]:total};
    if(needAlloc()&&!$('#alloc').value.trim())return toast(t('needAlloc'));
    $('#ok').disabled=true; // защита от двойного нажатия
    const doc={type:'sale',time:Date.now(),cashier:user.name,dealer:S.dealer,vatRate:S.vat,discount,subtotal,promo,total,vat,pay,rounding,change,
      approval:$('#appr')?.value.trim()||'',buyer:$('#bname').value.trim(),buyerId:$('#bid').value.trim(),allocation:needAlloc()?$('#alloc').value.trim():'',
      lines:cart.map(l=>{const n=lineNet(l);return{id:l.id,name:l.name,price:l.price,qty:l.qty,exempt:l.exempt,weighed:l.weighed,net:n.net,promo:n.promo||''}})};
    try{
      await commit(doc,cart.map(l=>[l.id,-l.qty]));
      cart=[];discount=0;render();showReceipt(doc,false);syncNow();
      if(printerReady()&&S.autoPrint)printReceipt(doc,false,!!pay.cash&&S.drawer);else if(pay.cash&&S.drawer)openDrawer();
    }catch(e){$('#ok').disabled=false;toast(String(e.message||e))}
  };
}

// ---------- сканер ----------
function scanned(code){
  const p=products.find(p=>p.barcode===code);
  if(p){addToCart(p);beep();return}
  beep();toast(`${t('unknown')}: ${code}`); // поиск в интернете — отдельной кнопкой директора
}
let audio;
function beep(){try{audio=audio||new AudioContext();const o=audio.createOscillator(),g=audio.createGain();g.gain.value=.08;o.frequency.value=1200;o.connect(g).connect(audio.destination);o.start();o.stop(audio.currentTime+.08)}catch{}}
// Камера: только штрихкоды товаров (EAN/UPC/Code128), встроенный распознаватель телефона, автофокус и вспышка
// ---------- постоянная камера на экране продажи: поднёс товар → сразу в чеке ----------
let camCtl=null,camBusy=false;
function camBtnLabel(){const b=$('#camBtn');if(b)b.textContent=(camCtl?'■ ':'📷 ')+t('camera')}
function flashCam(){const p=$('#camPanel');if(!p)return;p.style.outline='5px solid #00e5a0';setTimeout(()=>{p.style.outline=''},220)}
function inlineScan(code){
  if(!$('#modal').classList.contains('hide'))return; // идёт диалог (вес, оплата): не добавляем
  const p=products.find(x=>x.barcode===code);
  beep();flashCam();
  if(!p){toast(`${t('unknown')}: ${code}`);return}
  addToCart(p);
  if(!p.weighed)toast(p.name,1500);
}
function bindCamButtons(){
  const c=camCtl&&camCtl.caps||{};
  if(c.torch){let on=false;$('#torch2').classList.remove('hide');$('#torch2').onclick=async()=>{on=!on;try{await camCtl.torch(on)}catch{}}}
  if(c.zoom&&c.zoom.max>1){
    const steps=[1,2,3].filter(z=>z<=c.zoom.max);let i=steps.includes(2)?1:0;
    $('#zoom2').classList.remove('hide');$('#zoom2').textContent=`🔍 ${steps[i]}×`;
    $('#zoom2').onclick=async()=>{i=(i+1)%steps.length;try{await camCtl.zoom(steps[i]);$('#zoom2').textContent=`🔍 ${steps[i]}×`}catch{}};
  }
  $('#camv2').onclick=()=>camCtl&&camCtl.focus();
}
async function startInlineCam(){
  if(camCtl||camBusy)return;
  if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia){toast(t('camHttps'),8000);return}
  const panel=$('#camPanel');if(!panel)return;
  camBusy=true;panel.classList.remove('hide');
  try{
    camCtl=await Cam.start($('#camv2'),{onCode:inlineScan,onStatus:m=>{const e=$('#camst2');if(e)e.textContent=m}});
  }catch(e){camCtl=null;panel.classList.add('hide');toast(camErr(e),8000);camBusy=false;camBtnLabel();return}
  camBusy=false;
  bindCamButtons();
  const c=camCtl.caps||{};if(c.zoom&&c.zoom.max>=2)camCtl.zoom(2).catch(()=>{});
  camBtnLabel();
}
function stopInlineCam(){
  if(camCtl){try{camCtl.stop()}catch{}camCtl=null}
  const p=$('#camPanel');if(p)p.classList.add('hide');camBtnLabel();
}
const camErr=e=>{
  const m=String(e&&e.name||'')+' '+String(e&&e.message||e);
  if(!window.isSecureContext||!navigator.mediaDevices)return t('camHttps');
  if(/NotAllowed|Permission|denied/i.test(m))return t('camDenied');
  if(/NotReadable|TrackStart|in use|busy/i.test(m))return t('camBusy');
  if(/NotFound|no camera|Devices/i.test(m))return t('camNone');
  return t('camFail')+': '+m.trim().slice(0,140);
};
// Камера (система сканирования из Python-версии, см. cam.js).
// onCode: если задан, камера возвращает код туда (кнопка директора); иначе товар кладётся в корзину
async function openCamera(onCode){
  stopInlineCam();
  if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia){toast(t('camHttps'),8000);return}
  modal(`<div id="camw" style="position:relative;background:#000;border-radius:12px;overflow:hidden;min-height:200px"><video id="camv" playsinline muted autoplay style="width:100%;height:100%;display:block;object-fit:cover"></video>
    <div style="position:absolute;inset:10% 6%;border:2px solid #00e5a0;border-radius:10px;box-shadow:0 0 0 999px #0005;pointer-events:none"></div></div>
    <div style="font-size:12px;color:var(--dim);text-align:center">${t('camHint')}</div>
    <div id="camst" dir="ltr" style="font:12px ui-monospace,monospace;color:var(--dim);min-height:18px;text-align:center">…</div>
    <div class="row"><button id="torch" class="hide grow">💡</button><button id="zoom" class="hide grow">🔍 1×</button><button id="manual" class="grow">123</button><button data-close class="grow">${t('close')}</button></div>`);
  const st=m=>{const e=$('#camst');if(e)e.textContent=m};
  const onScan=code=>{
    const p=products.find(p=>p.barcode===code);
    if(onCode){beep();closeModal().then(()=>onCode(code));return}
    beep();
    if(!p){toast(`${t('unknown')}: ${code}`);return} // камера остаётся открытой
    if(!p.weighed){addToCart(p);toast(p.name)}else closeModal().then(()=>scanned(code));
  };
  let ctl;
  try{
    ctl=await Cam.start($('#camv'),{onCode:onScan,onStatus:st});
  }catch(e){closeModal();toast(camErr(e),8000);return}
  if(!$('#camv')){ctl.stop();return} // окно успели закрыть
  camera={stop:()=>ctl.stop(),clear(){}};
  const v=$('#camv'),wrap=$('#camw');
  if(v.videoWidth&&v.videoHeight){ // окно по пропорциям картинки, чтобы рамка совпадала с зоной поиска
    wrap.style.aspectRatio=`${v.videoWidth}/${v.videoHeight}`;wrap.style.width=`min(100%,${(62*v.videoWidth/v.videoHeight).toFixed(1)}vh)`;wrap.style.margin='0 auto';wrap.style.minHeight='0';
  }
  v.onclick=()=>ctl.focus();
  const c=ctl.caps||{};
  if(c.torch){let on=false;$('#torch').classList.remove('hide');$('#torch').onclick=async()=>{on=!on;try{await ctl.torch(on)}catch{}}}
  if(c.zoom&&c.zoom.max>1){
    const steps=[1,2,3].filter(z=>z<=c.zoom.max);let i=steps.includes(2)?1:0;
    $('#zoom').classList.remove('hide');$('#zoom').textContent=`🔍 ${steps[i]}×`;
    ctl.zoom(steps[i]).catch(()=>{}); // по умолчанию 2×: телефон не фокусируется ближе ~10 см, так можно держать дальше
    $('#zoom').onclick=async()=>{i=(i+1)%steps.length;try{await ctl.zoom(steps[i]);$('#zoom').textContent=`🔍 ${steps[i]}×`}catch{}};
  }
  $('#manual').onclick=async()=>{
    await closeModal();
    modal(`<form id="mf">${field('mcode',t('barcode'),'','inputmode="numeric" autofocus')}<div class="row"><button class="primary grow">${t('confirm')}</button><button type="button" data-close>${t('cancel')}</button></div></form>`);
    $('#mf').onsubmit=e=>{e.preventDefault();const c=$('#mcode').value.trim();closeModal().then(()=>{if(!c)return;onCode?onCode(c):scanned(c)})};
  };
}

// ---------- поиск товара в интернете (порт api_search_barcode из Python), только по кнопке директора ----------
async function fetchJson(url,ms=9000){
  const ctl=new AbortController(),tm=setTimeout(()=>ctl.abort(),ms);
  try{const r=await fetch(url,{signal:ctl.signal});return r.ok?await r.json():null}catch{return null}finally{clearTimeout(tm)}
}
async function searchBarcode(code,onStatus=()=>{}){
  const results=[],seen=new Set(),prices=[],q=encodeURIComponent(code);
  const add=(p,fields,source)=>{
    const brand=(p.brands||'').split(',')[0].trim(),quantity=(p.quantity||'').trim();
    let price=parseFloat(p.price??p.price_amount);if(!(price>0))price=null;else prices.push(price);
    for(const f of fields){const n=(p[f]||'').trim();if(n&&!seen.has(n)){seen.add(n);results.push({name:n,brand,quantity,source,price})}}
  };
  onStatus('Open Food Facts…');
  const [w,il]=await Promise.all([
    fetchJson(`https://world.openfoodfacts.org/api/v2/product/${q}?fields=product_name,product_name_he,product_name_en,product_name_ru,brands,quantity,price`),
    fetchJson(`https://il.openfoodfacts.org/api/v2/product/${q}?fields=product_name,product_name_he,brands,quantity,price`)
  ]);
  if(w&&w.status===1)add(w.product||{},['product_name_he','product_name_ru','product_name_en','product_name'],'Open Food Facts');
  if(il&&il.status===1)add(il.product||{},['product_name_he','product_name'],'IL Food Facts');
  if(!results.length){
    onStatus('UPC Item DB…');
    const u=await fetchJson(`https://api.upcitemdb.com/prod/trial/lookup?upc=${q}`);
    for(const it of (u?.items||[]).slice(0,3)){const n=(it.title||'').trim();if(n&&!seen.has(n)){seen.add(n);results.push({name:n,brand:(it.brand||'').trim(),quantity:'',source:'UPC DB',price:null})}}
  }
  return{results,avg:prices.length?prices.reduce((a,b)=>a+b,0)/prices.length:null};
}
// короткий поиск: первое найденное название (кнопка 🔎 в карточке товара)
async function lookupBarcode(code){
  const {results}=await searchBarcode(code);
  return results[0]?{name:results[0].name}:null;
}
// Кнопка директора: скан (или ввод) → поиск в интернете → выбор названия и цены → товар сохраняется
async function internetAdd(code,toCart){
  modal(`<h3>🌐 ${esc(code)}</h3><div id="ist" style="color:var(--dim)">${t('lookupBusy')}</div>`);
  const {results,avg}=await searchBarcode(code,m=>{const e=$('#ist');if(e)e.textContent=m});
  if(!$('#ist'))return; // окно закрыли
  const existing=products.find(p=>p.barcode===code);
  if(!results.length){await closeModal();toast(t('lookupNone'));productDialog(existing||{barcode:code},()=>render());return}
  const first=results[0].price||avg;
  modal(`<h2>🌐 ${t('inetFound')}</h2><div style="color:var(--dim)">${esc(code)} — ${t('inetPick')}</div>
    ${avg!=null?`<div style="color:#b45309;font-weight:700">⭐ ${t('avgPrice')}: ${money(Math.round(avg*100))}</div>`:''}
    <div style="max-height:34vh;overflow:auto;display:flex;flex-direction:column;gap:6px">${results.map((r,i)=>`<label style="flex-direction:row;align-items:flex-start;gap:8px;border:1px solid var(--line);border-radius:10px;padding:8px;color:var(--fg)"><input type="radio" name="ir" value="${i}" ${i?'':'checked'} style="width:auto;min-height:0;margin-top:3px"><span style="flex:1"><b>${esc(r.name)}</b><small style="display:block;color:var(--dim)">${esc([r.brand,r.quantity].filter(Boolean).join(' · '))}</small></span><small style="color:var(--a)">${esc(r.source)}</small></label>`).join('')}</div>
    ${field('iprice',t('price'),first?first.toFixed(2):'','inputmode="decimal"')}
    ${toCart?field('iqty',t('qty'),'1','inputmode="numeric"'):''}
    <div class="row"><button class="primary grow" id="ok">${toCart?t('add'):t('save')}</button><button id="iman">${t('manual')}</button><button data-close>${t('cancel')}</button></div>`);
  $('#iman').onclick=async()=>{await closeModal();productDialog(existing||{barcode:code},()=>render())};
  $('#ok').onclick=async()=>{
    const r=results[+(document.querySelector('input[name=ir]:checked')?.value||0)],price=agorot($('#iprice').value);
    if(!(price>=0))return toast(t('fill'));
    const qty=Math.max(1,parseInt($('#iqty')?.value)||1);
    const p={...(existing||{}),id:existing?.id||uid(),name:r.name,price,barcode:code,category:existing?.category||'',stock:existing?existing.stock:null,weighed:!!existing?.weighed,exempt:!!existing?.exempt};
    await write('products',p);products=await loadProducts();await closeModal();
    if(toCart){const cur=products.find(x=>x.id===p.id);if(cur){addToCart(cur);if(qty>1){const l=cart.find(x=>x.id===cur.id&&x.price===cur.price);if(l&&canAdd(cur,qty-1)){l.qty+=qty-1}}drawCart();drawProducts()}}
    else render();
  };
}
// аппаратный сканер работает как клавиатура: быстро печатает цифры и жмёт Enter
let buffer='',lastKey=0;
document.addEventListener('keydown',e=>{
  if(!user||view!=='sale'||S.scanner==='cam'||!$('#modal').classList.contains('hide'))return;
  if(/^(INPUT|SELECT)$/.test(document.activeElement.tagName))return;
  if(Date.now()-lastKey>100)buffer='';
  lastKey=Date.now();
  if(e.key==='Enter'){if(buffer.length>=4){e.preventDefault();scanned(buffer)}buffer=''}
  else if(e.key.length===1)buffer+=e.key;
});

// ---------- чеки ----------
function receiptHtml(d,copy){
  const l=S.lang,refund=d.type==='refund',patur=d.dealer==='patur';
  const title=t(refund?(patur?'refundDoc':'creditInvoice'):(patur?'receipt':'taxInvoice'),l);
  const r=(a,b,c='')=>`<div class="r ${c}"><span>${esc(a)}</span><span dir="ltr">${esc(b)}</span></div>`;
  return `<div class="receipt" dir="${l==='he'?'rtl':'ltr'}"><h2>${esc(S.business)}</h2><div class="c">${esc(S.address)}<br>${esc(S.taxId)}</div><hr>
  <div class="c"><b>${title} ${d.number}</b>${copy?`<br>*** ${t('copy',l)} ***`:''}${S.regNo?'':`<br><b>${t('demo',l)}</b>`}</div>
  ${refund?`<div class="c">${t('forDoc',l)} ${d.ref}</div>`:''}
  ${r(t('date',l),new Date(d.time).toLocaleString('he-IL'))}${r(t('cashier',l),d.cashier)}
  ${d.buyer?`<div>${esc(d.buyer)}</div>`:''}${d.buyerId?r(t('taxId',l),d.buyerId):''}${d.allocation?r(t('allocation',l),d.allocation):''}<hr>
  ${d.lines.map(x=>`<div>${esc(x.name)}${x.exempt&&!patur?' *':''}</div>${r(`${Math.abs(x.qty)} × ${money(x.price)}${x.promo?' 🏷 '+x.promo:''}`,money(x.net??Math.round(x.price*x.qty)))}`).join('')}<hr>
  ${d.promo?r(t('promo',l),money(-d.promo)):''}${d.discount?r(`${t('discount',l)} ${d.discount}`,money(d.total-(d.subtotal-(d.promo||0)))):''}
  ${patur?'':r(t('beforeVat',l),money(d.total-d.vat))+r(`${t('vat',l)} ${d.vatRate}%`,money(d.vat))}
  ${r(t('total',l),money(d.total),'big')}${d.rounding?r(t('rounding',l),money(d.rounding)):''}
  ${Object.entries(d.pay).map(([m,v])=>r(t(m==='cash'?'payCash':m==='card'?'payCard':'payBit',l),money(v))).join('')}
  ${d.approval?r(t('approval',l),d.approval):''}${d.change?r(t('change',l),money(d.change)):''}
  <hr><div class="c">${t('thanks',l)}${S.regNo?`<br>${esc(S.regNo)}`:''}</div></div>`;
}
function showReceipt(d,copy){
  modal(`${receiptHtml(d,copy)}<div class="row"><button class="primary grow" id="pr">${t('print')}</button><button data-close>${t('close')}</button></div>`);
  $('#pr').onclick=async()=>{if(printerReady()){copy=true;return void await printReceipt(d,copy)}$('#print').innerHTML=receiptHtml(d,copy);$('#print').className='w'+S.paper;window.print();copy=true};
}
const payNames=d=>Object.keys(d.pay).map(m=>t(m==='cash'?'payCash':m==='card'?'payCard':'payBit')).join(' + ');
async function historyView(){
  const docs=(await read('sales')).reverse();
  $('main').innerHTML=`<table><tr><th>${t('number')}</th><th>${t('date')}</th><th>${t('total')}</th><th>${t('method')}</th><th></th></tr>
  ${docs.slice(0,300).map(d=>`<tr><td>${d.number}${d.type==='refund'?` <span class="danger">${t('refund')}</span>`:''}</td><td>${new Date(d.time).toLocaleString('he-IL')}</td><td dir="ltr">${money(d.total)}</td><td>${payNames(d)}</td>
  <td><button data-o="${d.number}">${t('open')}</button> ${user.admin&&d.type==='sale'&&d.lines.some(l=>l.qty-(l.refunded||0)>1e-9)?`<button class="danger" data-r="${d.number}">${t('refund')}</button>`:''}</td></tr>`).join('')}</table>`;
  $$('[data-o]').forEach(b=>b.onclick=()=>showReceipt(docs.find(d=>d.number==b.dataset.o),true));
  $$('[data-r]').forEach(b=>b.onclick=()=>refundDialog(docs.find(d=>d.number==b.dataset.r)));
}
function refundDialog(o){
  const left=l=>Math.round((l.qty-(l.refunded||0))*1000)/1000;
  modal(`<h2>${t('refund')} · ${o.number}</h2>${o.lines.map((l,i)=>left(l)>0?field('r'+i,`${l.name} (${t('qty')} ≤ ${left(l)})`,left(l),'type="number" min="0" step="any"'):'').join('')}
  ${select('how',t('method'),o.pay.card?'card':o.pay.bit?'bit':'cash',[['cash',t('payCash')],['card',t('payCard')],['bit',t('payBit')]])}
  <div class="row"><button class="primary grow" id="ok">${t('confirm')}</button><button data-close>${t('cancel')}</button></div>`);
  $('#ok').onclick=async()=>{
    const lines=[];let all=true,sub=0,taxable=0;
    o.lines.forEach((l,i)=>{
      const max=left(l);if(max<=0)return;
      const q=Math.min(max,Math.max(0,+$('#r'+i).value||0));
      if(q<max)all=false;
      if(q>0){const part=Math.round((l.net??Math.round(l.price*l.qty))*q/l.qty);lines.push({...l,qty:-q,index:i,refunded:undefined,net:-part});sub+=part;if(!l.exempt)taxable+=part}
    });
    if(!lines.length)return;
    const k=1-o.discount/100,before=(await read('sales')).filter(d=>d.ref===o.number);
    const remain=o.total+before.reduce((a,d)=>a+d.total,0),vatRemain=o.vat+before.reduce((a,d)=>a+d.vat,0);
    // при возврате всего остатка берём точные суммы, чтобы не разойтись на агору
    const total=all?remain:Math.min(remain,Math.round(sub*k));
    const vat=o.dealer==='patur'?0:all?vatRemain:Math.min(vatRemain,Math.round(Math.round(taxable*k)*o.vatRate/(100+o.vatRate)));
    const how=$('#how').value,paid=how==='cash'?Math.round(total/10)*10:total;
    const doc={type:'refund',ref:o.number,time:Date.now(),cashier:user.name,dealer:o.dealer,vatRate:o.vatRate,discount:o.discount,
      subtotal:-sub,total:-total,vat:-vat,pay:{[how]:-paid},rounding:total-paid,change:0,approval:'',buyer:o.buyer,buyerId:o.buyerId,allocation:'',lines};
    $('#ok').disabled=true;
    try{await commit(doc,lines.map(l=>[l.id,-l.qty]));render();showReceipt(doc,false)}catch(e){toast(String(e.message||e));closeModal()}
  };
}

// ---------- товары ----------
function productDialog(p,after){
  modal(`<h2>${p.id?t('edit'):t('newProduct')}</h2>${field('pn',t('name'),p.name)}${field('pp',t('price'),p.price?(p.price/100).toFixed(2):'','inputmode="decimal"')}
  <div class="row" style="align-items:flex-end"><div class="grow">${field('pb',t('barcode'),p.barcode,'inputmode="numeric"')}</div><button type="button" id="pscan">📷</button></div>${field('pc',t('category'),p.category)}${field('ps',t('stock'),p.stock??'','inputmode="decimal"')}
  <div class="row"><button type="button" id="plook" class="grow">🔎 ${t('lookup')}</button><button type="button" id="pgoogle" class="grow">🌐 ${t('googleBtn')}</button></div>
  <div class="row"><input type="checkbox" id="pw" style="width:auto" ${p.weighed?'checked':''}> ${t('weighed')}</div>
  <div class="row"><input type="checkbox" id="pe" style="width:auto" ${p.exempt?'checked':''}> ${t('exempt')}</div>
  <div class="row"><button class="primary grow" id="ok">${t('save')}</button>${p.id?`<button class="danger" id="rm">${t('del')}</button>`:''}<button data-close>${t('cancel')}</button></div>`);
  $('#plook').onclick=async()=>{
    const code=$('#pb').value.trim();if(!code)return toast(t('barcode'));
    $('#plook').disabled=true;toast(t('lookupBusy'),8000);
    const r=await lookupBarcode(code);
    if($('#plook'))$('#plook').disabled=false;
    if(!$('#pn'))return;
    if(r){if(!$('#pn').value.trim()||confirm(r.name+' ?'))$('#pn').value=r.name;toast(`${t('lookupFound')}: ${r.name}`)}else toast(t('lookupNone'));
  };
  $('#pgoogle').onclick=()=>{const c=$('#pb').value.trim()||$('#pn').value.trim();if(c)window.open('https://www.google.com/search?q='+encodeURIComponent(c),'_blank','noopener')};
  $('#pscan').onclick=()=>{
    const draft={...p,name:$('#pn').value.trim(),price:agorot($('#pp').value)||p.price,category:$('#pc').value.trim(),weighed:$('#pw').checked,exempt:$('#pe').checked};
    openCamera(code=>productDialog({...draft,barcode:code},after));
  };
  $('#ok').onclick=async()=>{
    const name=$('#pn').value.trim(),price=agorot($('#pp').value),barcode=$('#pb').value.trim(),stock=$('#ps').value.trim();
    if(!name||!(price>=0)||products.some(x=>barcode&&x.barcode===barcode&&x.id!==p.id))return toast(t('fill')+' / '+t('barcode'));
    await write('products',{id:p.id||uid(),name,price,barcode,category:$('#pc').value.trim(),stock:stock===''?null:Number(stock.replace(',','.'))||0,weighed:$('#pw').checked,exempt:$('#pe').checked});
    products=await loadProducts();await closeModal();after();
  };
  if($('#rm'))$('#rm').onclick=async()=>{await write('products',{...p,deleted:true});products=await loadProducts();await closeModal();after()};
}
const csvCell=v=>{let s=String(v??'');if(typeof v==='string'&&/^[=+\-@]/.test(s))s="'"+s;return /[",\n;]/.test(s)?`"${s.replace(/"/g,'""')}"`:s};
const csv=rows=>'﻿'+rows.map(r=>r.map(csvCell).join(',')).join('\r\n');
function parseCsv(text){
  text=text.replace(/^﻿/,'');const first=text.split('\n')[0],sep=first.split(';').length>first.split(',').length?';':',';
  const rows=[[]];let cell='',quoted=false;
  for(let i=0;i<text.length;i++){const c=text[i];
    if(quoted){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++}else quoted=false}else cell+=c}
    else if(c==='"')quoted=true;else if(c===sep){rows.at(-1).push(cell);cell=''}
    else if(c==='\n'){rows.at(-1).push(cell);cell='';rows.push([])}else if(c!=='\r')cell+=c}
  rows.at(-1).push(cell);return rows.filter(r=>r.join('').trim());
}
async function importProducts(text){
  let n=0;
  for(const [barcode,name,price,category='',stock='',weighed='',exempt=''] of parseCsv(text).slice(1)){
    const pr=agorot(price);if(!name?.trim()||!(pr>=0))continue;
    const old=barcode.trim()&&products.find(p=>p.barcode===barcode.trim());
    const p={id:old?old.id:uid(),barcode:barcode.trim(),name:name.trim(),price:pr,category:category.trim(),stock:stock.trim()===''?null:Number(stock)||0,weighed:weighed.trim()==='1',exempt:exempt.trim()==='1'};
    await write('products',p);if(!old)products.push(p);n++;
  }
  products=await loadProducts();toast(`${t('imported')}: ${n}`);render();
}
function addByScan(toCart){openCamera(code=>internetAdd(code,toCart))}
function productsView(){
  $('main').innerHTML=`<div class="row" style="margin-bottom:10px"><button class="primary" id="new">+ ${t('newProduct')}</button><button id="scanAdd">📷 ${t('scanAdd')}</button><button id="imp">${t('importCsv')}</button><button id="exp">${t('exportCsv')}</button><input class="grow" id="pq" placeholder="${t('search')}"></div>
  <table><thead><tr><th>${t('name')}</th><th>${t('barcode')}</th><th>${t('price')}</th><th>${t('stock')}</th><th></th></tr></thead><tbody></tbody></table>`;
  const draw=()=>{const q=$('#pq').value.toLowerCase();
    $('tbody').innerHTML=products.filter(p=>p.name.toLowerCase().includes(q)||p.barcode.includes(q)).slice(0,300).map(p=>`<tr><td>${esc(p.name)}</td><td>${esc(p.barcode)}</td><td dir="ltr">${money(p.price)}</td><td class="${p.stock!==null&&p.stock<=3?'danger':''}">${p.stock??'—'}</td><td><button data-e="${p.id}">${t('edit')}</button></td></tr>`).join('');
    $$('[data-e]').forEach(b=>b.onclick=()=>productDialog(products.find(p=>p.id===b.dataset.e),render))};
  $('#pq').oninput=draw;draw();
  $('#new').onclick=()=>productDialog({},render);
  $('#scanAdd').onclick=()=>addByScan(false);
  $('#imp').onclick=()=>pickFile('.csv,text/csv',importProducts);
  $('#exp').onclick=()=>download('products.csv',csv([['barcode','name','price','category','stock','weighed','vat_exempt'],...products.map(p=>[p.barcode,p.name,(p.price/100).toFixed(2),p.category,p.stock??'',p.weighed?1:0,p.exempt?1:0])]),'text/csv');
}

// ---------- отчёты ----------
const day=ms=>{const d=new Date(ms);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
function summary(docs){
  const s={count:0,gross:0,refunds:0,net:0,vat:0,cash:0,card:0,bit:0,rounding:0};
  for(const d of docs){
    if(d.type==='sale'){s.count++;s.gross+=d.total}else s.refunds+=d.total;
    s.net+=d.total;s.vat+=d.vat;s.rounding+=d.rounding;
    for(const [m,v] of Object.entries(d.pay))s[m]+=v;
  }
  return s;
}
async function reportView(from=day(Date.now()),to=from){
  const docs=(await read('sales')).filter(d=>day(d.time)>=from&&day(d.time)<=to),s=summary(docs);
  const box=(k,v)=>`<div class="panel"><small>${t(k)}</small><b dir="ltr">${v}</b></div>`;
  $('main').innerHTML=`<div class="row" style="margin-bottom:12px"><label>${t('from')}<input type="date" id="from" value="${from}"></label><label>${t('to')}<input type="date" id="to" value="${to}"></label><button id="exp">${t('exportCsv')}</button></div>
  <div class="stats">${box('salesCount',s.count)}${box('gross',money(s.gross))}${box('refunds',money(s.refunds))}${box('net',money(s.net))}${box('vat',money(s.vat))}${box('cashDrawer',money(s.cash))}${box('payCard',money(s.card))}${box('payBit',money(s.bit))}${box('rounding',money(s.rounding))}</div>`;
  $('#from').onchange=$('#to').onchange=()=>reportView($('#from').value,$('#to').value);
  $('#exp').onclick=()=>download(`report_${from}_${to}.csv`,csv([['number','type','date','cashier','total','vat','cash','card','bit','ref','buyer_id','allocation'],
    ...docs.map(d=>[d.number,d.type,new Date(d.time).toISOString(),d.cashier,d.total/100,d.vat/100,(d.pay.cash||0)/100,(d.pay.card||0)/100,(d.pay.bit||0)/100,d.ref||'',d.buyerId,d.allocation])]),'text/csv');
}

// ---------- настройки ----------
function settingsView(){
  $('main').innerHTML=`<div class="narrow"><div class="panel">
  ${field('business',t('business'),S.business)}${field('address',t('address'),S.address)}${field('taxId',t('taxId'),S.taxId)}
  ${select('dealer',t('dealer'),S.dealer,[['morsheh',t('morsheh')],['patur',t('patur')]])}${field('vat',t('vatRate'),S.vat,'type="number"')}
  ${select('scanner',t('scanner'),S.scanner,[['hw',t('scanHw')],['cam',t('scanCam')],['both',t('scanBoth')]])}
  ${select('paper',t('paper'),S.paper,[[80,'80 mm'],[58,'58 mm']])}${select('lang',t('language'),S.lang,[['he','עברית'],['ru','Русский'],['en','English']])}
  ${field('regNo',t('regNo'),S.regNo)}<button class="primary" id="save">${t('save')}</button></div>
  <div class="panel"><h3>${t('users')}</h3>${S.users.map(u=>`<div class="row"><span class="grow">${esc(u.name)}${u.admin?' · '+t('admin'):''}</span>${u.id!==user.id?`<button class="danger" data-u="${u.id}">${t('del')}</button>`:''}</div>`).join('')}
  ${field('uname',t('userName'))}${field('upin',t('pin'),'','type="password" inputmode="numeric" maxlength="8"')}
  <div class="row"><input type="checkbox" id="uadm" style="width:auto"> ${t('admin')}</div><button id="addU">${t('add')}</button></div>
  <div class="panel"><h3>${t('printer')}</h3>
  ${select('printerMode',t('printer'),S.printerMode||'browser',[['browser',t('prBrowser')],['usb','USB (ESC/POS)'],['serial','COM / Bluetooth (ESC/POS)']])}
  <div class="row"><input type="checkbox" id="autoPrint" style="width:auto" ${S.autoPrint?'checked':''}> ${t('autoPrint')}</div>
  <div class="row"><input type="checkbox" id="drawer" style="width:auto" ${S.drawer?'checked':''}> ${t('drawer')}</div>
  <div class="row"><button id="prConnect">${t('connect')}</button><button id="prTest">${t('testPrint')}</button></div></div>
  <div class="panel"><h3>${t('terminal')}</h3>
  ${select('termMode',t('terminal'),S.termMode||'manual',[['manual',t('termManual')],['http',t('termHttp')]])}
  ${field('termUrl','URL',S.termUrl||'','dir="ltr" placeholder="http://localhost:9000/charge"')}${field('termToken','Token',S.termToken||'','dir="ltr"')}</div>
  <div class="panel" id="cloud"></div>
  <div class="panel"><button id="bk">${t('backup')}</button><button id="rs" class="danger">${t('restore')}</button></div></div>`;
  $('#save').onclick=async()=>{
    for(const k of ['business','address','taxId','dealer','scanner','lang','regNo','printerMode','termMode','termUrl','termToken'])S[k]=$('#'+k).value.trim();
    S.autoPrint=$('#autoPrint').checked;S.drawer=$('#drawer').checked;
    S.vat=Math.min(100,Math.max(0,+$('#vat').value||0));S.paper=+$('#paper').value;
    await saveSettings();setLang(S.lang);render();toast(t('saved'));
  };
  $('#prConnect').onclick=async()=>{S.printerMode=$('#printerMode').value;try{await connectPrinter(S.printerMode);toast(t('saved'))}catch(e){toast(String(e.message||e))}};
  $('#prTest').onclick=async()=>{S.printerMode=$('#printerMode').value;const d={type:'sale',number:'TEST',time:Date.now(),cashier:user.name,dealer:S.dealer,vatRate:S.vat,discount:0,subtotal:1180,total:1180,vat:180,pay:{cash:1180},rounding:0,change:0,approval:'',buyer:'',buyerId:'',allocation:'',lines:[{name:S.lang==='he'?'מוצר בדיקה':'Test item',price:1180,qty:1}]};
    if(printerReady()){await printReceipt(d,false,S.drawer)}else showReceipt(d,false)};
  cloudPanel();
  $('#addU').onclick=async()=>{
    const name=$('#uname').value.trim(),pin=$('#upin').value,h=await hash(pin,S.salt);
    if(!name)return toast(t('fill'));
    if(!/^\d{4,8}$/.test(pin)||S.users.some(u=>u.pin===h))return toast(t('pinTaken'));
    S.users.push({id:uid(),name,admin:$('#uadm').checked,pin:h});await saveSettings();render();
  };
  $$('[data-u]').forEach(b=>b.onclick=async()=>{S.users=S.users.filter(u=>u.id!==b.dataset.u);await saveSettings();render()});
  $('#bk').onclick=async()=>download(`kassa-backup-${day(Date.now())}.json`,JSON.stringify({app:'kassa',settings:S,counter:await read('meta','counter'),products:await read('products'),sales:await read('sales')}),'application/json');
  $('#rs').onclick=()=>pickFile('.json',async text=>{
    let d;try{d=JSON.parse(text)}catch{}
    if(d?.app!=='kassa'||!d.settings?.users?.length||!Array.isArray(d.products)||!Array.isArray(d.sales))return toast('✕');
    if(!confirm(t('restoreAsk')))return;
    const current=(await read('meta','counter'))||0;
    const tx=db.transaction(['meta','products','sales'],'readwrite');
    for(const s of ['products','sales'])tx.objectStore(s).clear();
    d.products.forEach(p=>tx.objectStore('products').put(p));d.sales.forEach(x=>tx.objectStore('sales').put(x));
    tx.objectStore('meta').put(d.settings,'settings');tx.objectStore('meta').put(Math.max(current,d.counter||0),'counter'); // номера не повторяются
    await done(tx);location.reload();
  });
}

(async()=>{
  try{
    db=await openDb();S=(await read('meta','settings'))||null;products=await loadProducts();
    if(S)setLang(S.lang);
    navigator.storage?.persist?.(); // просим браузер не удалять данные
    render();startSync();
  }catch(e){$('#app').textContent='Database error: '+e}
  if('serviceWorker' in navigator&&location.protocol.startsWith('http'))navigator.serviceWorker.register('sw.js');
})();

async function cloudPanel(){
  const box=$('#cloud');if(!box)return;const d=await getDevice();
  if(d?.token){
    const left=Math.ceil((d.paidUntil-Date.now())/DAY);
    box.innerHTML=`<h3>${t('cloud')}</h3><div>${esc(d.store)} · ${t('register')} ${d.reg}</div>${d.kind==='sheets'?`<div>Google Sheets</div>`:`<div class="${left<0?'danger':''}">${t('paidUntil')}: ${new Date(d.paidUntil).toLocaleDateString('he-IL')} (${left}${t('days')})</div>`}
    <div class="row"><button id="syncNow">${t('syncNow')}</button>${d.kind==='sheets'?'':`<a href="${esc(d.server)}/owner" target="_blank"><button>${t('ownerPage')}</button></a>`}<button class="danger" id="discon">${t('disconnect')}</button></div>`;
    $('#syncNow').onclick=async()=>{await syncNow();cloudPanel()};
    $('#discon').onclick=async()=>{if(confirm(t('disconAsk'))){await cloudDisconnect();cloudPanel()}};
    return;
  }
  box.innerHTML=`<h3>${t('cloud')}</h3>${select('cm',t('cloudKind'),'sheets',[['sheets',t('kindSheets')],['server',t('kindServer')]])}${field('cs','URL',location.protocol.startsWith('http')?location.origin:'https://','dir="ltr"')}<div id="ceBox">${field('ce','Email','','type="email" dir="ltr"')}</div>${field('cp',t('password')+' / '+t('sheetKey'),'','type="password"')}${field('cn',t('business'),S.business)}
    <div class="row"><button class="primary grow" id="cReg">${t('createStore')}</button><button class="grow" id="cJoin">${t('joinStore')}</button></div><small>${t('trialInfo')}</small>`;
  const kind=()=>{$('#cs').value=$('#cm').value==='sheets'?'https://script.google.com/macros/s/…/exec':(location.protocol.startsWith('http')?location.origin:'https://');$('#ceBox').classList.toggle('hide',$('#cm').value==='sheets')};
  $('#cm').onchange=kind;kind();
  const go=mode=>async()=>{
    try{if($('#cm').value==='sheets')await cloudConnectSheets($('#cs').value.trim(),$('#cp').value.trim(),mode,navigator.platform||'Kassa');
      else await cloudConnect($('#cs').value.trim(),mode,$('#ce').value.trim(),$('#cp').value,$('#cn').value.trim(),navigator.platform||'Kassa');
      await syncNow();S=(await read('meta','settings'))||S;cloudPanel();toast(t('saved'))}
    catch(e){toast(String(e.message||e))}
  };
  $('#cReg').onclick=go('register');$('#cJoin').onclick=go('login');
}

// ---------- акции ----------
function promosView(){
  const list=S.promos||[],name=id=>products.find(p=>p.id===id)?.name||'?';
  $('main').innerHTML=`<div class="row" style="margin-bottom:10px"><button class="primary" id="np">+ ${t('newPromo')}</button></div>
  <table><tr><th>${t('products')}</th><th>${t('promo')}</th><th>${t('from')} – ${t('to')}</th><th></th></tr>
  ${list.map(p=>`<tr><td>${esc(name(p.productId))}</td><td><b>${promoText(p)}</b></td><td>${p.from} → ${p.to}${activePromo(p.productId)===p?' · ✅':''}</td><td><button data-pe="${p.id}">${t('edit')}</button></td></tr>`).join('')||`<tr><td colspan="4" style="color:var(--dim)">${t('noPromos')}</td></tr>`}</table>`;
  $('#np').onclick=()=>promoDialog({});
  $$('[data-pe]').forEach(b=>b.onclick=()=>promoDialog(list.find(p=>p.id===b.dataset.pe)));
}
function promoDialog(p){
  const sorted=[...products].sort((a,b)=>a.name.localeCompare(b.name));
  modal(`<h2>${p.id?t('edit'):t('newPromo')}</h2>
  <label>${t('search')}<input id="pq" placeholder="${t('search')}"></label>
  ${select('ppid',t('products'),p.productId||sorted[0]?.id,sorted.map(x=>[x.id,x.name]))}
  ${select('ptype',t('promoType'),p.type||'bogo',[['bogo',t('promoBogo')],['percent',t('promoPercent')],['bundle',t('promoBundle')]])}
  <div id="pf"></div>${field('pfrom',t('from'),p.from||today(),'type="date"')}${field('pto',t('to'),p.to||today(),'type="date"')}
  <div class="row"><button class="primary grow" id="ok">${t('save')}</button>${p.id?`<button class="danger" id="rm">${t('del')}</button>`:''}<button data-close>${t('cancel')}</button></div>`);
  const fields=()=>{const ty=$('#ptype').value;
    $('#pf').innerHTML=ty==='bogo'?field('pbuy',t('promoBuy'),p.buy||1,'type="number" min="1"')+field('pfree',t('promoFree'),p.free||1,'type="number" min="1"')
      :ty==='percent'?field('ppc','%',p.percent||10,'type="number" min="1" max="99"'):field('pn',t('promoN'),p.n||2,'type="number" min="2"')+field('pa',t('promoAmount'),p.amount?(p.amount/100).toFixed(2):'','inputmode="decimal"')};
  $('#ptype').onchange=fields;fields();
  $('#pq').oninput=()=>{const q=$('#pq').value.toLowerCase(),f=sorted.find(x=>x.name.toLowerCase().includes(q)||x.barcode.includes(q));if(f)$('#ppid').value=f.id};
  $('#ok').onclick=async()=>{
    const ty=$('#ptype').value,np={id:p.id||uid(),productId:$('#ppid').value,type:ty,from:$('#pfrom').value,to:$('#pto').value,on:true};
    if(!np.productId||!np.from||!np.to||np.to<np.from)return toast(t('fill'));
    if(ty==='bogo'){np.buy=Math.max(1,+$('#pbuy').value|0);np.free=Math.max(1,+$('#pfree').value|0)}
    else if(ty==='percent'){np.percent=Math.min(99,Math.max(1,+$('#ppc').value|0))}
    else{np.n=Math.max(2,+$('#pn').value|0);np.amount=agorot($('#pa').value);if(!(np.amount>0))return toast(t('fill'))}
    S.promos=[...(S.promos||[]).filter(x=>x.id!==np.id),np];await saveSettings();await closeModal();render();syncNow();
  };
  if($('#rm'))$('#rm').onclick=async()=>{S.promos=(S.promos||[]).filter(x=>x.id!==p.id);await saveSettings();await closeModal();render();syncNow()};
}
