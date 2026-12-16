'use strict';
// Сканер штрихкодов камерой — порт системы из pos_israel_v10.py.
// Тот же движок (ZBar) и тот же конвейер обработки кадра (см. pipeline.js):
// CLAHE → equalizeHist → резкость → адаптивный порог → инверсия → зум по центру → уменьшение.
// Подтверждение: один и тот же код в 2 кадрах подряд (как CONFIRM_NEED=2), повтор того же кода не чаще раза в 3 с.
// Исключение: EAN/UPC с верной контрольной цифрой принимается сразу (ZBar уже проверил её), чтобы работало быстро.
// Распознавание идёт в Web Worker, интерфейс кассы не тормозит.
const Cam=(()=>{
  const CONFIRM_NEED=2, REPEAT_BLOCK=3000, MAX_W=1280;

  function validEan(s){
    if(!/^\d+$/.test(s)||![8,12,13].includes(s.length))return false;
    let sum=0;for(let i=0;i<s.length-1;i++)sum+=(+s[s.length-2-i])*(i%2===0?3:1);
    return (10-sum%10)%10===+s[s.length-1];
  }
  // область поиска = то, что видно в зелёной рамке (учитывает обрезку object-fit: cover)
  const ROI={x:.1,y:.18,w:.8,h:.64};
  function visibleRoi(v){
    const bw=v.clientWidth,bh=v.clientHeight,vw=v.videoWidth,vh=v.videoHeight;
    if(!bw||!bh||!vw||!vh)return ROI;
    const sc=Math.max(bw/vw,bh/vh),fw=Math.min(1,bw/sc/vw),fh=Math.min(1,bh/sc/vh),x=(1-fw)/2,y=(1-fh)/2;
    return{x:x+fw*.06,y:y+fh*.1,w:fw*.88,h:fh*.8}; // рамка на экране: отступ 6% и 10%
  }
  const loadScript=src=>new Promise((ok,no)=>{const s=document.createElement('script');s.src=src;s.onload=ok;s.onerror=()=>no(new Error('load '+src));document.head.appendChild(s)});

  // декодер: воркер, а если воркер недоступен — тот же код в основном потоке
  async function makeDecoder(){
    try{
      const w=new Worker('scan-worker.js');
      let id=0;const pending=new Map();
      w.onmessage=e=>{const f=pending.get(e.data.id);if(f){pending.delete(e.data.id);f(e.data.r)}};
      w.onerror=()=>{for(const f of pending.values())f(null);pending.clear()};
      return{
        kind:'worker',
        decode:(gray,width,height)=>new Promise(ok=>{const i=++id;pending.set(i,ok);w.postMessage({id:i,gray:gray.buffer,w:width,h:height},[gray.buffer])}),
        close(){try{w.terminate()}catch{}}
      };
    }catch{
      if(!globalThis.zbarWasm)await loadScript('zbar.js');
      if(!globalThis.ScanPipeline)await loadScript('pipeline.js');
      return{kind:'main',decode:(gray,width,height)=>ScanPipeline.decodeAll(gray,width,height),close(){}};
    }
  }

  async function start(videoEl,{onCode,onStatus=()=>{}}){
    let video=videoEl;
    const attempts=[
      {video:{facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}},audio:false},
      {video:{facingMode:'environment'},audio:false},
      {video:true,audio:false}
    ];
    let stream=null,err=null;
    for(const c of attempts){
      try{stream=await navigator.mediaDevices.getUserMedia(c);err=null;break}
      catch(e){err=e;if(/NotAllowed|Permission|Security/i.test(String(e&&e.name)))break}
    }
    if(!stream)throw err||new Error('no camera');
    video.setAttribute('playsinline','');video.muted=true;video.srcObject=stream;
    await video.play();
    const track=stream.getVideoTracks()[0],caps=(track.getCapabilities&&track.getCapabilities())||{};
    try{if(caps.focusMode&&caps.focusMode.includes('continuous'))await track.applyConstraints({advanced:[{focusMode:'continuous'}]})}catch{}

    const dec=await makeDecoder();
    const cv=document.createElement('canvas'),ctx=cv.getContext('2d',{willReadFrequently:true});
    let stopped=false,confirmCode='',confirmCount=0,lastCode='',lastTime=0,shown='';

    function handle(r){
      const now=Date.now();
      if(!r){if(confirmCount>0)confirmCount--;return} // как в Python: нет кода в кадре — счётчик уменьшается
      const code=r.code;
      if(code===confirmCode)confirmCount++;else{confirmCode=code;confirmCount=1}
      const key=code+confirmCount;if(key!==shown){shown=key;onStatus(`${code} · ${r.type} · ${r.method} (${Math.min(confirmCount,CONFIRM_NEED)}/${CONFIRM_NEED})`)}
      const already=code===lastCode&&now-lastTime<REPEAT_BLOCK;
      if((confirmCount>=CONFIRM_NEED||validEan(code))&&!already){
        lastCode=code;lastTime=now;confirmCount=0;
        onCode(code);
      }
    }
    async function grab(){
      const vw=video.videoWidth,vh=video.videoHeight;
      if(!vw||!vh||video.readyState<2)return null;
      const R=visibleRoi(video),sx=Math.round(vw*R.x),sy=Math.round(vh*R.y),sw=Math.round(vw*R.w),sh=Math.round(vh*R.h);
      const sc=Math.min(1,MAX_W/sw),w=Math.round(sw*sc),h=Math.round(sh*sc);
      if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
      ctx.drawImage(video,sx,sy,sw,sh,0,0,w,h);
      const d=ctx.getImageData(0,0,w,h).data,gray=new Uint8Array(w*h);
      for(let i=0,j=0;i<gray.length;i++,j+=4)gray[i]=(d[j]*77+d[j+1]*150+d[j+2]*29)>>8; // BGR2GRAY
      return{gray,w,h};
    }
    (async function loop(){
      while(!stopped){
        const t0=performance.now();
        try{
          const f=await grab();
          if(f){const r=await dec.decode(f.gray,f.w,f.h);if(!stopped)handle(r)}
        }catch{}
        await new Promise(ok=>setTimeout(ok,Math.max(5,25-(performance.now()-t0))));
      }
    })();
    onStatus(`${video.videoWidth}×${video.videoHeight} · zbar (${dec.kind})`);
    return{
      caps,
      engine:'zbar',
      attach(v){video=v;v.setAttribute('playsinline','');v.muted=true;v.srcObject=stream;v.play().catch(()=>{})},
      async stop(){stopped=true;dec.close();try{stream.getTracks().forEach(t=>t.stop())}catch{};video.srcObject=null},
      async torch(on){await track.applyConstraints({advanced:[{torch:on}]})},
      async zoom(z){await track.applyConstraints({advanced:[{zoom:z}]})},
      async focus(){ // тап по картинке: один раз навести резкость, затем снова непрерывный автофокус
        try{await track.applyConstraints({advanced:[{focusMode:'single-shot'}]});setTimeout(()=>track.applyConstraints({advanced:[{focusMode:'continuous'}]}).catch(()=>{}),1500)}catch{}
      }
    };
  }
  return{start,validEan};
})();
if(typeof module!=='undefined')module.exports=Cam;
