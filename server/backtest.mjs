// Backtest: spielt Regel-Varianten auf historischen 5-Minuten-Kerzen durch (Portfolio mit gemeinsamen Plätzen).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const DIR=path.dirname(fileURLToPath(import.meta.url));
const BASE=JSON.parse(fs.readFileSync(path.join(DIR,'config.json'),'utf8'));
const DAYS=+process.env.DAYS||60;
const KEY=(process.env.ALPACA_KEY_ID||'').trim(),SEC=(process.env.ALPACA_SECRET||'').trim();
const AH={'APCA-API-KEY-ID':KEY,'APCA-API-SECRET-KEY':SEC};
const HOSTS=['https://data-api.binance.vision','https://api.binance.com','https://api.binance.us'];
const list=v=>String(v||'').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
const isStock=s=>!/USDT$/.test(s);
const BAR=5*60e3;
async function get(url,opt){for(let i=0;i<3;i++){try{const r=await fetch(url,{...opt,signal:AbortSignal.timeout(30000)});if(!r.ok)throw new Error('HTTP '+r.status);return await r.json()}catch(e){if(i===2)throw e;await new Promise(r=>setTimeout(r,2000))}}}
async function crypto(sym){
  const end=Date.now(),start=end-DAYS*86400e3;let out=[],err;
  for(const h of HOSTS){
    try{out=[];let t=start;
      while(t<end){const a=await get(`${h}/api/v3/klines?symbol=${sym}&interval=5m&startTime=${t}&limit=1000`);if(!a.length)break;
        for(const k of a)out.push({t:k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],qv:+k[7]});
        t=a[a.length-1][0]+BAR;if(a.length<1000)break}
      return out.filter(b=>b.t+BAR<=end);
    }catch(e){err=e}
  }
  throw err;
}
async function stock(sym){
  const start=new Date(Date.now()-DAYS*86400e3).toISOString();let out=[],tok='';
  do{const j=await get(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=5Min&start=${start}&limit=10000&feed=iex&adjustment=raw${tok?'&page_token='+tok:''}`,{headers:AH});
    for(const x of j.bars||[])out.push({t:Date.parse(x.t),o:x.o,h:x.h,l:x.l,c:x.c,qv:x.v*(x.vw||x.c)});tok=j.next_page_token||''}while(tok);
  return out;
}
const median=a=>{const s=[...a].sort((x,y)=>x-y),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2};
// Börsenzeit New York 09:30 bis 16:00, inkl. Sommerzeit. Nicht aus Kerzenlücken ableiten: Alpaca liefert auch vorbörsliche Kerzen
const NY_OPEN=9*60+30,NY_LEN=390;
const nyFmt=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
function sinceOpen(t){const p=Object.fromEntries(nyFmt.formatToParts(t).map(x=>[x.type,+x.value]));return p.hour*60+p.minute-NY_OPEN}
function prep(sym,b){
  const st=isStock(sym),reg=x=>x.sinceOpen>=0&&x.sinceOpen<NY_LEN;
  if(st)for(const x of b)x.sinceOpen=sinceOpen(x.t);
  let sum=0;const N=288;
  for(let i=0;i<b.length;i++){
    sum+=b[i].c;if(i>=N){sum-=b[i-N].c;b[i].sma=sum/N}
    if(st){b[i].closed=!reg(b[i]);b[i].lastOfSess=reg(b[i])&&(i===b.length-1||!reg(b[i+1])||b[i+1].t-b[i].t>3600e3)}
    if(i>=51-1&&i>=50){const base=median(b.slice(i-50,i).map(x=>x.qv))||1e-9;b[i].ratio=b[i].qv/base;b[i].move=(b[i].c-b[i].o)/b[i].o*100}
  }
  return b;
}
function run(data,o){
  const c={...BASE,...ALT,...o};const times=[...new Set(Object.values(data).flatMap(b=>b.map(x=>x.t)))].sort((a,b)=>a-b);
  const idx={};for(const s in data){idx[s]=new Map(data[s].map((b,i)=>[b.t,i]))}
  let cash=c.start,pos={},trades=[],peakEq=c.start,dd=0,dayKey='',dayEq=c.start,locked=false;
  const eqNow=()=>cash+Object.values(pos).reduce((a,p)=>a+p.qty*p.last,0);
  const feeOf=s=>(c.noFee?0:isStock(s)&&c.feeStock!==undefined?c.feeStock:c.fee);
  const close=(s,price,why,t)=>{const p=pos[s];const net=p.qty*price*(1-feeOf(s)/100);cash+=net;delete pos[s];trades.push({s,t0:p.time,t1:t,pnl:net-p.cost,why})};
  for(const T of times){
    const now=T+BAR,dk=new Date(now).toISOString().slice(0,10);
    if(dk!==dayKey){dayKey=dk;dayEq=eqNow();locked=false}
    const buys=[];
    for(const s in data){
      const i=idx[s].get(T);if(i===undefined)continue;const b=data[s][i],p=pos[s];
      if(p){
        p.last=b.c;let x=null;const sp=p.entry*(1-c.stop/100),tp=p.entry*(1+c.take/100),tr=p.peak*(1-c.trail/100);
        if(b.l<=sp)x=['Stop-Loss',Math.min(sp,b.o)];
        else if(b.h>=tp)x=['Take-Profit',Math.max(tp,b.o)];
        else if(p.peak>p.entry*(1+c.trail/100)&&b.l<=tr)x=['Trailing-Stop',Math.min(tr,b.o)];
        else if(now-p.time>=c.maxHoldH*3600e3)x=['Zeitlimit',b.c];
        else if(c.eodExit&&isStock(s)&&b.lastOfSess)x=['Börsenschluss',b.c];
        else if(!c.noSellSig&&b.ratio>=c.factor&&b.move<=-c.minMove)x=['Verkaufsdruck',b.c];
        p.peak=Math.max(p.peak,b.h);
        if(x)close(s,x[1],x[0],now);
      }else if(b.ratio>=c.factor&&b.move>=c.minMove){
        if(isStock(s)&&(b.lastOfSess||c.openSkipMin>0&&(b.closed||b.sinceOpen<c.openSkipMin)))continue;
        if(c.trend&&!(b.sma&&b.c>b.sma))continue;
        buys.push({s,b});
      }
    }
    if(!locked&&eqNow()<dayEq*(1-c.dayLoss/100)){locked=true;for(const s of Object.keys(pos))close(s,pos[s].last,'Tageslimit',now)}
    buys.sort((a,b)=>b.b.ratio-a.b.ratio);
    let nc=0;
    for(const {s,b} of buys){
      if(locked||Object.keys(pos).length>=c.maxPos)break;
      if(!isStock(s)){if(c.clusterMax&&nc>=c.clusterMax)continue;nc++}
      const amt=Math.min(eqNow()*c.posPct/100,cash);if(amt<10)continue;
      cash-=amt;pos[s]={qty:amt*(1-feeOf(s)/100)/b.c,entry:b.c,cost:amt,time:now,peak:b.c,last:b.c};
    }
    const e=eqNow();peakEq=Math.max(peakEq,e);dd=Math.max(dd,(peakEq-e)/peakEq*100);
  }
  const mid=times[0]+(times[times.length-1]-times[0])/2,sum=f=>trades.filter(f).reduce((a,t)=>a+t.pnl,0);
  const why={};for(const t of trades){why[t.why]=why[t.why]||[0,0];why[t.why][0]++;why[t.why][1]+=t.pnl}
  return {trades:trades.length,win:trades.length?trades.filter(t=>t.pnl>0).length/trades.length*100:0,pnl:eqNow()-c.start,
    krypto:sum(t=>!isStock(t.s)),aktien:sum(t=>isStock(t.s)),nKrypto:trades.filter(t=>!isStock(t.s)).length,nAktien:trades.filter(t=>isStock(t.s)).length,
    h1:sum(t=>t.t0<mid),h2:sum(t=>t.t0>=mid),maxDD:dd,why};
}
const data={},info={};
for(const s of [...list(BASE.symbols),...(KEY?list(BASE.stocks):[])]){
  try{const b=prep(s,isStock(s)?await stock(s):await crypto(s));data[s]=b;info[s]=b.length;console.log(s,b.length)}catch(e){info[s]='Fehler '+e.message;console.log(s,e.message)}
}
// Vergleichsbasis A bis S: Regeln vor dem 16.12.2026. Sonst enthielte jede Variante schon die neuen Regeln aus config.json
const ALT={minMove:0.4,trend:0,clusterMax:0,openSkipMin:0};
const V={
  'Server-Regeln (config.json)':Object.fromEntries(Object.keys(ALT).map(k=>[k,BASE[k]??ALT[k]])),
  'A Alte Regeln (bis 16.12.2026)':{},
  'B Aktien: erste 15 Min kein Kauf':{openSkipMin:15},
  'C Aktien: erste 30 Min kein Kauf':{openSkipMin:30},
  'D Krypto: max 1 Kauf pro Signalwelle':{clusterMax:1},
  'E B + D':{openSkipMin:15,clusterMax:1},
  'F E + ohne Verkauf bei Verkaufsdruck':{openSkipMin:15,clusterMax:1,noSellSig:true},
  'G E + Volumen-Faktor 5':{openSkipMin:15,clusterMax:1,factor:5},
  'H E + Mindestbewegung 0.8%':{openSkipMin:15,clusterMax:1,minMove:0.8},
  'I E + Stop 2.5 / Take 5 / Trail 2':{openSkipMin:15,clusterMax:1,stop:2.5,take:5,trail:2},
  'J E + Stop 1 / Take 2 / Trail 0.8':{openSkipMin:15,clusterMax:1,stop:1,take:2,trail:0.8},
  'K E + Aktien vor Börsenschluss verkaufen':{openSkipMin:15,clusterMax:1,eodExit:true},
  'L E + Haltedauer 24h':{openSkipMin:15,clusterMax:1,maxHoldH:24},
  'M nur Krypto (D)':{clusterMax:1,stocksOff:true},
  'N A ohne Gebühren (nur zum Vergleich)':{noFee:true},
  'O E + Trendfilter':{openSkipMin:15,clusterMax:1,trend:true},
  'P H + Trendfilter':{openSkipMin:15,clusterMax:1,minMove:0.8,trend:true},
  'Q P + ohne Verkauf bei Verkaufsdruck':{openSkipMin:15,clusterMax:1,minMove:0.8,trend:true,noSellSig:true},
  'R P + Aktien-Gebühr 0.02%':{openSkipMin:15,clusterMax:1,minMove:0.8,trend:true,feeStock:0.02},
  'S H ohne Gebühren (nur zum Vergleich)':{openSkipMin:15,clusterMax:1,minMove:0.8,noFee:true},
};
const res={};
for(const [k,o] of Object.entries(V)){
  const d=o.stocksOff?Object.fromEntries(Object.entries(data).filter(([s])=>!isStock(s))):data;
  res[k]=run(d,o);console.log(k,JSON.stringify(res[k]));
}
// Vergleich: einfach halten
const hold={};for(const s in data){const b=data[s];hold[s]=(b[b.length-1].c/b[0].o-1)*100}
const out={made:Date.now(),days:DAYS,base:BASE,bars:info,hold,res};
fs.mkdirSync(process.env.OUT_DIR||'out',{recursive:true});fs.writeFileSync(path.join(process.env.OUT_DIR||'out','backtest.json'),JSON.stringify(out,null,1));
