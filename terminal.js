'use strict';
// Платёжный терминал. Режимы:
//  manual — кассир вводит номер подтверждения с терминала (по умолчанию)
//  http   — касса отправляет сумму на адрес-мост (локальная программа или API провайдера):
//           POST {amount (агорот), currency:"ILS", reference}  →  {approved:true|false, approval:"123456", last4:"1234"}
// Подключение конкретного провайдера (Pelecard, Tranzila, PayPlus, PAX/Verifone по SHVA) требует
// договора и документации провайдера: под них пишется отдельный мост с этим интерфейсом.
async function terminalCharge(amount,reference){
  const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),120000);
  try{
    const r=await fetch(S.termUrl,{method:'POST',signal:ctl.signal,headers:{'Content-Type':'application/json',...(S.termToken?{Authorization:'Bearer '+S.termToken}:{})},body:JSON.stringify({amount,currency:'ILS',reference})});
    if(!r.ok)throw new Error('HTTP '+r.status);
    const d=await r.json();
    return{approved:d.approved===true,approval:String(d.approval||''),last4:String(d.last4||'')};
  }finally{clearTimeout(timer)}
}
