'use strict';
// ESC/POS: печать чеков на термопринтере (USB или COM/Bluetooth) и открытие денежного ящика.
const CP862=Object.fromEntries([...'אבגדהוזחטיךכלםמןנסעףפץצקרשת'].map((c,i)=>[c,0x80+i]));
const CP866={};
'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ'.split('').forEach((c,i)=>CP866[c]=0x80+i);
'абвгдежзийклмноп'.split('').forEach((c,i)=>CP866[c]=0xA0+i);
'рстуфхцчшщъыьэюя'.split('').forEach((c,i)=>CP866[c]=0xE0+i);
CP866['Ё']=0xF0;CP866['ё']=0xF1;
const hasHe=s=>/[א-ת]/.test(s),hasRu=s=>/[Ѐ-ӿ]/.test(s);

function encode(text,map){
  const out=[];
  for(const ch of text.replace(/₪/g,'NIS ').replace(/[״“”]/g,'"').replace(/[׳’]/g,"'")){
    const c=ch.codePointAt(0);
    out.push(c<128?c:(map[ch]??63));
  }
  return out;
}
// принтер печатает слева направо: ивритские слова переворачиваем, порядок слов меняем
function visual(s){
  if(!hasHe(s))return s;
  const flip=w=>hasHe(w)?[...w].reverse().join('').replace(/[()]/g,c=>c==='('?')':'('):w;
  return s.split(' ').map(flip).reverse().join(' ');
}
function buildEscPos(lines,{width=48,drawer=false,cut=true}){
  // lines: [{t:'text'|'row'|'sep', a, b, bold, big, center}]
  const all=lines.map(l=>(l.a||'')+(l.b||'')).join('');
  const map=hasHe(all)?CP862:hasRu(all)?CP866:{},page=hasHe(all)?15:hasRu(all)?17:0,rtl=hasHe(all);
  const out=[0x1B,0x40,0x1B,0x74,page];
  const put=a=>out.push(...a);
  for(const l of lines){
    if(l.t==='sep'){put(encode('-'.repeat(width),{}));out.push(10);continue}
    out.push(0x1B,0x45,l.bold?1:0,0x1D,0x21,l.big?0x11:0); // жирный, двойной размер
    const w=l.big?Math.floor(width/2):width;
    let line;
    if(l.t==='row'){
      const a=l.a||'',b=l.b||'',gap=Math.max(1,w-[...a].length-[...b].length);
      line=rtl?b+' '.repeat(gap)+visual(a):a+' '.repeat(gap)+b;
    }else{
      const s=rtl?visual(l.a||''):(l.a||'');
      const pad=l.center?Math.max(0,Math.floor((w-[...s].length)/2)):(rtl?Math.max(0,w-[...s].length):0);
      line=' '.repeat(pad)+s;
    }
    put(encode(line,map));out.push(10);
  }
  out.push(0x1B,0x45,0,0x1D,0x21,0);
  if(drawer)out.push(0x1B,0x70,0,60,120);
  if(cut)out.push(10,10,10,0x1D,0x56,66,3);
  return new Uint8Array(out);
}
function receiptLines(d,copy){
  const S_=S,l=S_.lang,money_=a=>(a<0?'-':'')+Math.abs(a/100).toFixed(2),
    refund=d.type==='refund',patur=d.dealer==='patur',L=[];
  const row=(a,b,o={})=>L.push({t:'row',a,b,...o}),txt=(a,o={})=>L.push({t:'text',a,...o});
  txt(S_.business,{center:true,bold:true,big:true});if(S_.address)txt(S_.address,{center:true});txt(S_.taxId,{center:true});L.push({t:'sep'});
  txt(`${t(refund?(patur?'refundDoc':'creditInvoice'):(patur?'receipt':'taxInvoice'),l)} ${d.number}`,{center:true,bold:true});
  if(copy)txt('*** '+t('copy',l)+' ***',{center:true});
  if(!S_.regNo)txt(t('demo',l),{center:true,bold:true});
  if(refund)txt(`${t('forDoc',l)} ${d.ref}`,{center:true});
  row(t('date',l),new Date(d.time).toLocaleString('he-IL'));row(t('cashier',l),d.cashier);
  if(d.buyer)txt(d.buyer);if(d.buyerId)row(t('taxId',l),d.buyerId);if(d.allocation)row(t('allocation',l),d.allocation);
  L.push({t:'sep'});
  for(const x of d.lines){txt(x.name+(x.exempt&&!patur?' *':''));row(`${Math.abs(x.qty)} x ${money_(x.price)}${x.promo?' ['+x.promo+']':''}`,money_(x.net??Math.round(x.price*x.qty)))}
  L.push({t:'sep'});
  if(d.promo)row(t('promo',l),money_(-d.promo));
  if(d.discount)row(`${t('discount',l)} ${d.discount}`,money_(d.total-(d.subtotal-(d.promo||0))));
  if(!patur){row(t('beforeVat',l),money_(d.total-d.vat));row(`${t('vat',l)} ${d.vatRate}%`,money_(d.vat))}
  row(t('total',l),money_(d.total),{bold:true,big:true});
  if(d.rounding)row(t('rounding',l),money_(d.rounding));
  for(const [m,v] of Object.entries(d.pay))row(t(m==='cash'?'payCash':m==='card'?'payCard':'payBit',l),money_(v));
  if(d.approval)row(t('approval',l),d.approval);if(d.change)row(t('change',l),money_(d.change));
  L.push({t:'sep'});txt(t('thanks',l),{center:true});if(S_.regNo)txt(S_.regNo,{center:true});
  return L;
}

// ---- подключение: WebUSB и WebSerial (Chrome, Edge, Android Chrome) ----
let usb=null,usbOut=null,serial=null;
async function openUsb(dev){
  await dev.open();if(!dev.configuration)await dev.selectConfiguration(1);
  for(const i of dev.configuration.interfaces)for(const a of i.alternates)for(const e of a.endpoints)
    if(e.direction==='out'&&e.type==='bulk'){await dev.claimInterface(i.interfaceNumber);usb=dev;usbOut=e.endpointNumber;return}
  throw new Error('no bulk out endpoint');
}
async function connectPrinter(mode){
  if(mode==='usb'){
    const known=(await navigator.usb.getDevices())[0];
    await openUsb(known||await navigator.usb.requestDevice({filters:[]}));
  }else if(mode==='serial'){
    serial=(await navigator.serial.getPorts())[0]||await navigator.serial.requestPort();
    if(!serial.readable&&!serial.writable)await serial.open({baudRate:9600});
  }
}
async function rawPrint(bytes){
  const mode=S.printerMode;
  if(mode==='usb'){if(!usb)await connectPrinter('usb');await usb.transferOut(usbOut,bytes)}
  else if(mode==='serial'){
    if(!serial)await connectPrinter('serial');
    const w=serial.writable.getWriter();try{await w.write(bytes)}finally{w.releaseLock()}
  }
}
const printerReady=()=>S.printerMode==='usb'||S.printerMode==='serial';
async function printReceipt(d,copy,drawer=false){
  if(!printerReady())return false;
  try{await rawPrint(buildEscPos(receiptLines(d,copy),{width:S.paper==58?32:48,drawer}));return true}
  catch(e){toast('Printer: '+(e.message||e));return false}
}
async function openDrawer(){if(printerReady()){try{await rawPrint(new Uint8Array([0x1B,0x40,0x1B,0x70,0,60,120]))}catch{}}}
if(typeof module!=='undefined')module.exports={encode,visual,buildEscPos,CP862};
