'use strict';
// Сканер штрихкодов камерой. Порт системы из pos_israel_v10.py:
// кадр 1280x720 → несколько вариантов обработки (контраст, резкость, инверсия, зум по центру, уменьшение)
// → код принимается, когда он распознан 2 раза подряд, и не чаще раза в 3 секунды.
// Декодер: встроенный BarcodeDetector телефона (если есть) + ZXing (работает везде, в том числе на iPhone).
const Cam=(()=>{
  const CONFIRM_NEED=2, CONFIRM_WINDOW=2500, REPEAT_BLOCK=3000, MAX_W=1600;
  // область поиска = рамка на экране (10%..90% по ширине, 18%..82% по высоте), берётся в полном разрешении
  const ROI={x:.1,y:.18,w:.8,h:.64};
  function visibleRoi(v){
    const bw=v.clientWidth,bh=v.clientHeight,vw=v.videoWidth,vh=v.videoHeight;
    if(!bw||!bh||!vw||!vh)return ROI;
    const sc=Math.max(bw/vw,bh/vh),fw=Math.min(1,bw/sc/vw),fh=Math.min(1,bh/sc/vh),x=(1-fw)/2,y=(1-fh)/2;
    return{x:x+fw*.06,y:y+fh*.1,w:fw*.88,h:fh*.8}; // рамка на экране: отступ 6% и 10%
  }
  let reader=null, native=null, ready=false;
  const Z=()=>globalThis.ZXing;

  async function init(){
    if(ready)return;
    const z=Z();
    if(!z)throw new Error('zxing.js not loaded');
    const hints=new Map();
    hints.set(z.DecodeHintType.POSSIBLE_FORMATS,[z.BarcodeFormat.EAN_13,z.BarcodeFormat.EAN_8,z.BarcodeFormat.UPC_A,z.BarcodeFormat.UPC_E,z.BarcodeFormat.CODE_128,z.BarcodeFormat.CODE_39,z.BarcodeFormat.ITF]);
    hints.set(z.DecodeHintType.TRY_HARDER,true);
    reader=new z.MultiFormatReader();reader.setHints(hints);
    try{
      if('BarcodeDetector' in globalThis){
        const want=['ean_13','ean_8','upc_a','upc_e','code_128','code_39','itf'];
        const have=await BarcodeDetector.getSupportedFormats();
        const formats=want.filter(f=>have.includes(f));
        if(formats.length>=4)native=new BarcodeDetector({formats});
      }
    }catch{native=null}
    ready=true;
  }

  function validEan(s){
    if(!/^\d+$/.test(s)||![8,12,13].includes(s.length))return false;
    let sum=0;for(let i=0;i<s.length-1;i++)sum+=(+s[s.length-2-i])*(i%2===0?3:1);
    return (10-sum%10)%10===+s[s.length-1];
  }
  // ---- обработка яркости (аналог CLAHE / резкость / инверсия из Python) ----
  function toLuma(rgba,n){const l=new Uint8ClampedArray(n);for(let i=0,j=0;i<n;i++,j+=4)l[i]=(rgba[j]*77+rgba[j+1]*150+rgba[j+2]*29)>>8;return l}
  function stretch(l){ // растяжение контраста по 1–99% гистограммы
    const h=new Uint32Array(256);for(let i=0;i<l.length;i++)h[l[i]]++;
    const a=l.length*.01,b=l.length*.99;let acc=0,lo=0,hi=255;
    for(let i=0;i<256;i++){acc+=h[i];if(acc>=a){lo=i;break}}
    acc=0;for(let i=0;i<256;i++){acc+=h[i];if(acc>=b){hi=i;break}}
    if(hi-lo<20){lo=Math.max(0,lo-10);hi=Math.min(255,hi+10)}
    const k=255/(hi-lo||1),o=new Uint8ClampedArray(l.length);
    for(let i=0;i<l.length;i++)o[i]=(l[i]-lo)*k;
    return o;
  }
  function sharpen(l,w,h){ // ядро [-1 -1 -1; -1 9 -1; -1 -1 -1] как в Python
    const o=new Uint8ClampedArray(l.length);
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
      const i=y*w+x;
      o[i]=10*l[i]-(l[i-1]+l[i+1]+l[i-w]+l[i+w]+l[i-w-1]+l[i-w+1]+l[i+w-1]+l[i+w+1]);
    }
    return o;
  }
  function tryBitmap(l,w,h,{invert=false,global=false}={}){
    const z=Z();let src=new z.RGBLuminanceSource(l,w,h);
    if(invert)src=src.invert();
    const bin=global?new z.GlobalHistogramBinarizer(src):new z.HybridBinarizer(src);
    try{return reader.decodeWithState(new z.BinaryBitmap(bin)).getText()}catch{return null}
  }
  // варианты: порядок как в Python — сначала усиление контраста, потом остальные
  const VARIANTS=[
    (f)=>tryBitmap(f.raw,f.w,f.h),
    (f)=>tryBitmap(f.contrast(),f.w,f.h),
    (f)=>tryBitmap(f.sharp(),f.w,f.h),
    (f)=>tryBitmap(f.raw,f.w,f.h,{global:true}),
    (f)=>tryBitmap(f.contrast(),f.w,f.h,{invert:true}),
    (f)=>{const c=f.zoom();return c?tryBitmap(c.l,c.w,c.h):null},
    (f)=>{const c=f.small();return c?tryBitmap(c.l,c.w,c.h):null}
  ];
  // frame: ленивые варианты одного кадра
  function makeFrame(l,w,h,zoomFn,smallFn){
    let c,s,zz,sm,zDone=false,smDone=false;
    return{raw:l,w,h,
      contrast(){return c||(c=stretch(l))},
      sharp(){return s||(s=sharpen(this.contrast(),w,h))},
      zoom(){if(!zDone){zDone=true;zz=zoomFn?zoomFn():null}return zz},
      small(){if(!smDone){smDone=true;sm=smallFn?smallFn():null}return sm}};
  }
  // для тестов и для кадров с камеры: пробует варианты по очереди, возвращает текст или null
  function decodeFrame(frame,from=0,count=VARIANTS.length){
    for(let k=0;k<count;k++){
      const r=VARIANTS[(from+k)%VARIANTS.length](frame);
      if(r)return r;
    }
    return null;
  }

  async function start(videoEl,{onCode,onStatus=()=>{}}){
    let video=videoEl;
    await init();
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

    const cv=document.createElement('canvas'),ctx=cv.getContext('2d',{willReadFrequently:true});
    const cz=document.createElement('canvas'),zctx=cz.getContext('2d',{willReadFrequently:true});
    let stopped=false,tick=0,cand={code:'',n:0,t:0},lastCode='',lastTime=0,seen='';

    function handle(code){
      const now=Date.now();
      if(code===cand.code&&now-cand.t<CONFIRM_WINDOW)cand.n++;else cand={code,n:1,t:now};
      cand.t=now;
      if(code!==seen){seen=code;onStatus(`${code} (${cand.n}/${CONFIRM_NEED})`)}
      if((cand.n>=CONFIRM_NEED||validEan(code))&&!(code===lastCode&&now-lastTime<REPEAT_BLOCK)){
        lastCode=code;lastTime=now;cand={code:'',n:0,t:0};
        onCode(code);
      }
    }
    async function detect(){
      const vw=video.videoWidth,vh=video.videoHeight;
      if(!vw||!vh)return null;
      if(native){
        try{const r=await native.detect(video);if(r.length&&r[0].rawValue)return r[0].rawValue}catch{}
      }
      const R=visibleRoi(video),sx=Math.round(vw*R.x),sy=Math.round(vh*R.y),sw=Math.round(vw*R.w),sh=Math.round(vh*R.h);
      const sc=Math.min(1,MAX_W/sw),w=Math.round(sw*sc),h=Math.round(sh*sc);
      if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
      ctx.drawImage(video,sx,sy,sw,sh,0,0,w,h);
      const l=toLuma(ctx.getImageData(0,0,w,h).data,w*h);
      const frame=makeFrame(l,w,h,
        ()=>{ // зум по центру (70% кадра, увеличение ×1.5), как crop+resize в Python
          const zw=Math.round(w*.7),zh=Math.round(h*.7),ow=Math.round(zw*1.5),oh=Math.round(zh*1.5);
          cz.width=ow;cz.height=oh;
          zctx.drawImage(cv,Math.round((w-zw)/2),Math.round((h-zh)/2),zw,zh,0,0,ow,oh);
          return{l:toLuma(zctx.getImageData(0,0,ow,oh).data,ow*oh),w:ow,h:oh};
        },
        ()=>{ // уменьшение до 640 (как small в Python)
          const sw=640,sh=Math.round(h*640/w);
          cz.width=sw;cz.height=sh;zctx.drawImage(cv,0,0,w,h,0,0,sw,sh);
          return{l:toLuma(zctx.getImageData(0,0,sw,sh).data,sw*sh),w:sw,h:sh};
        });
      // каждый кадр: исходный + 2 варианта по кругу, чтобы интерфейс не тормозил
      let r=VARIANTS[0](frame);
      if(!r){const n=VARIANTS.length-1;r=decodeFrame(frame,1+(tick*2)%n,2)}
      tick++;
      return r;
    }
    (async function loop(){
      while(!stopped){
        const t0=performance.now();
        try{const code=await detect();if(code&&!stopped)handle(code)}catch{}
        await new Promise(ok=>setTimeout(ok,Math.max(8,45-(performance.now()-t0))));
      }
    })();
    onStatus(`${video.videoWidth}×${video.videoHeight} · ${native?'native':'zxing'}`);
    return{
      caps,
      attach(v){video=v;v.setAttribute('playsinline','');v.muted=true;v.srcObject=stream;v.play().catch(()=>{})},
      engine:native?'native':'zxing',
      async stop(){stopped=true;try{stream.getTracks().forEach(t=>t.stop())}catch{};video.srcObject=null},
      async torch(on){await track.applyConstraints({advanced:[{torch:on}]})},
      async zoom(z){await track.applyConstraints({advanced:[{zoom:z}]})},
      async focus(){ // тап по картинке: один раз навести резкость, затем снова непрерывный автофокус
        try{await track.applyConstraints({advanced:[{focusMode:'single-shot'}]});setTimeout(()=>track.applyConstraints({advanced:[{focusMode:'continuous'}]}).catch(()=>{}),1500)}catch{}
      }
    };
  }
  return{start,init,decodeFrame,makeFrame,toLuma,validEan,VARIANTS};
})();
if(typeof module!=='undefined')module.exports=Cam;
