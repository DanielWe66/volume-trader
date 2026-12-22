// Volumen-Trader, Server-Variante. Gleiche Regeln wie die Web-App. Nur Papierhandel:
// internes virtuelles Konto, Aktien-Orders zusätzlich ans Alpaca-PAPER-Konto (fest verdrahtet).
import fs from 'node:fs';
import path from 'node:path';
import {execSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const DIR=path.dirname(fileURLToPath(import.meta.url));
const C=JSON.parse(fs.readFileSync(path.join(DIR,'config.json'),'utf8'));
// Regeln aus der App: nur bekannte Felder, Zahlen in festen Grenzen
const LIM={factor:[1.2,50],minMove:[0,20],posPct:[1,25],maxPos:[1,10],stop:[0.2,20],take:[0.2,50],trail:[0.2,20],maxHoldH:[0.25,168],dayLoss:[0.5,20],fee:[0,2],trend:[0,1],clusterMax:[0,10],openSkipMin:[0,120]};
function sanitize(n){
  const o={};
  for(const [k,[lo,hi]] of Object.entries(LIM)){const v=+n[k];if(Number.isFinite(v))o[k]=Math.min(hi,Math.max(lo,v))}
  if(['1m','3m','5m','15m','1h'].includes(n.interval))o.interval=n.interval;
  for(const k of ['symbols','stocks'])if(typeof n[k]==='string'){const l=n[k].split(',').map(x=>x.trim().toUpperCase()).filter(x=>/^[A-Z0-9.]{1,12}$/.test(x)).slice(0,20);
    o[k]=(k==='symbols'?l.filter(x=>x.endsWith('USDT')):l.filter(x=>!x.endsWith('USDT'))).join(',')}
  o.mode=['run','pause','stop'].includes(n.mode)?n.mode:'run';
  return o;
}
Object.assign(C,{trend:1,clusterMax:1,openSkipMin:15},sanitize(C));
let cfgAt=0,forcePush=false;
async function reloadCfg(){
  if(!process.env.GITHUB_REPOSITORY||Date.now()-cfgAt<55e3)return;
  cfgAt=Date.now();
  try{
    const tok=process.env.GH_TOKEN;
    const r=tok?await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/contents/server/config.json?ref=main`,{headers:{Authorization:'Bearer '+tok,Accept:'application/vnd.github.raw+json'},signal:AbortSignal.timeout(10000)})
      :await fetch(`https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY}/main/server/config.json?t=${Date.now()}`,{signal:AbortSignal.timeout(10000)});
    if(!r.ok)return;
    const n=sanitize(await r.json()),ch=Object.keys(n).filter(k=>n[k]!==C[k]);
    if(ch.length){Object.assign(C,n);
      const o=ch.filter(k=>k!=='mode');
      if(o.length)log('Regeln aktualisiert: '+o.map(k=>k+'='+n[k]).join(', '));
      if(ch.includes('mode')){log({run:'Handel fortgesetzt',pause:'Pause: keine neuen Käufe, offene Positionen laufen aus',stop:'Stopp: alle Positionen werden verkauft, keine neuen Käufe'}[n.mode]);forcePush=true}}
  }catch(e){}
}
const STATE_DIR=process.env.STATE_DIR||path.join(DIR,'..','state');
const FILE=path.join(STATE_DIR,'state.json');
const RUN_MS=(+process.env.RUN_MINUTES||55)*60e3;
const POLL_MS=(+process.env.POLL_SECONDS||C.pollS)*1000;
const PUSH_MS=(+process.env.PUSH_MINUTES||10)*60e3;
const KEY=(process.env.ALPACA_KEY_ID||'').trim(),SEC=(process.env.ALPACA_SECRET||'').trim();
const hasKeys=!!(KEY&&SEC);
const AH={'APCA-API-KEY-ID':KEY,'APCA-API-SECRET-KEY':SEC};
const PAPER='https://paper-api.alpaca.markets';
const HOSTS=['https://data-api.binance.vision','https://api.binance.com','https://api.binance.us'];
const MIN={'1m':1,'3m':3,'5m':5,'15m':15,'1h':60};

const list=v=>String(v||'').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
const isStock=s=>!/USDT$/.test(s);
const syms=()=>[...list(C.symbols),...(hasKeys?list(C.stocks):[])];
const today=()=>new Date().toISOString().slice(0,10);
const f=(n,d=2)=>Number(n).toFixed(d);

function fresh(){return {cash:C.start,pos:{},trades:[],log:[],eq:[[Date.now(),C.start]],day:{d:today(),eq:C.start,locked:false},seen:{}}}
// Neues Konto nur ohne vorhandene Datei. Ein unlesbarer Stand bricht ab, statt das Konto zu überschreiben
let S;
if(fs.existsSync(FILE)){S=JSON.parse(fs.readFileSync(FILE,'utf8'));if(typeof S.cash!=='number')throw new Error('Kontostand unlesbar: '+FILE)}
else S=fresh();
let LAST=S.last||{},MK={};
function log(m,c=''){console.log(new Date().toISOString(),m);S.log.unshift({t:Date.now(),m,c});S.log=S.log.slice(0,300)}

async function get(url,opt){const r=await fetch(url,{...opt,signal:AbortSignal.timeout(15000)});if(!r.ok)throw new Error('HTTP '+r.status);return r.json()}
async function cryptoBars(sym,limit){
  let err;
  for(const h of HOSTS){
    try{const a=await get(`${h}/api/v3/klines?symbol=${sym}&interval=${C.interval}&limit=${limit}`);
      return a.map(k=>({t:k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],qv:+k[7],ct:k[6]}))}catch(e){err=e}
  }
  throw err;
}
async function stockBars(sym,limit){
  const m=MIN[C.interval]||5,tf=m===60?'1Hour':m+'Min';
  const start=new Date(Date.now()-Math.max(4,limit*m/390*1.6+4)*86400e3).toISOString();
  const j=await get(`https://data.alpaca.markets/v2/stocks/${sym}/bars?timeframe=${tf}&start=${start}&limit=10000&feed=iex&adjustment=raw`,{headers:AH});
  let b=(j.bars||[]).map(x=>{const t=Date.parse(x.t);return {t,o:x.o,h:x.h,l:x.l,c:x.c,qv:x.v*(x.vw||x.c),ct:t+m*60e3-1}});
  if(!b.length)throw new Error('keine Kursdaten');
  b=b.slice(-limit);const l=b[b.length-1];
  if(l.ct<Date.now())b.push({...l,t:l.ct+1,o:l.c,h:l.c,l:l.c,qv:0});
  return b;
}
const bars=(sym,limit)=>isStock(sym)?stockBars(sym,limit):cryptoBars(sym,limit);
const median=a=>{const s=[...a].sort((x,y)=>x-y),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2};
function signalAt(k,i){
  if(i<51)return null;
  const base=median(k.slice(i-50,i).map(x=>x.qv))||1e-9;
  const ratio=k[i].qv/base,move=(k[i].c-k[i].o)/k[i].o*100;
  let sig=null;
  if(ratio>=C.factor&&move>=C.minMove)sig='buy';
  else if(ratio>=C.factor&&move<=-C.minMove)sig='sell';
  return {ratio,move,sig,t:k[i].t};
}
// Börsenzeit New York 09:30 bis 16:00, inkl. Sommerzeit. Nicht aus Kerzenlücken ableiten: Alpaca liefert auch vorbörsliche Kerzen
const NY_OPEN=9*60+30,NY_CLOSE=16*60;
const nyFmt=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
function nyMinute(t){const p=Object.fromEntries(nyFmt.formatToParts(t).map(x=>[x.type,+x.value]));return p.hour*60+p.minute}
// Kaufsperren: Trendfilter (Kurs über Schnitt der letzten 288 Kerzen) und Aktien kurz nach Börsenöffnung
function blocked(sym,k,i){
  if(isStock(sym)&&C.openSkipMin>0){const m=nyMinute(k[i].t)-NY_OPEN;
    if(m<0||m+(MIN[C.interval]||5)>=NY_CLOSE-NY_OPEN)return 'ausserhalb der Börsenzeit';
    if(m<C.openSkipMin)return `erste ${C.openSkipMin} Min nach Börsenöffnung`}
  if(C.trend){const N=288;if(i+1<N)return 'Trendfilter: zu wenig Daten';
    let sum=0;for(let j=i-N+1;j<=i;j++)sum+=k[j].c;
    if(!(k[i].c>sum/N))return 'Trendfilter: Kurs unter Durchschnitt'}
  return null;
}
function exitCheck(p,pos,now){
  pos.peak=Math.max(pos.peak,p);
  if(p<=pos.entry*(1-C.stop/100))return 'Stop-Loss';
  if(p>=pos.entry*(1+C.take/100))return 'Take-Profit';
  if(pos.peak>pos.entry*(1+C.trail/100)&&p<=pos.peak*(1-C.trail/100))return 'Trailing-Stop';
  if(now-pos.time>=C.maxHoldH*3600e3)return 'Zeitlimit';
  return null;
}
const equity=()=>{let e=S.cash;for(const [s,p] of Object.entries(S.pos))e+=p.qty*(LAST[s]??p.last??p.entry);return e};
async function alpacaOrder(sym,side,notional){
  if(!hasKeys||!isStock(sym))return;
  try{
    const r=side==='buy'
      ?await fetch(`${PAPER}/v2/orders`,{method:'POST',headers:{...AH,'Content-Type':'application/json'},body:JSON.stringify({symbol:sym,notional:notional.toFixed(2),side:'buy',type:'market',time_in_force:'day'})})
      :await fetch(`${PAPER}/v2/positions/${sym}`,{method:'DELETE',headers:AH});
    if(!r.ok){let m='';try{m=(await r.json()).message||''}catch(e){}throw new Error('HTTP '+r.status+' '+m)}
    log(`Alpaca-Demokonto: ${side==='buy'?'Kauforder':'Verkaufsorder'} ${sym} übermittelt`,'up');
  }catch(e){log(`Alpaca-Order ${sym} fehlgeschlagen: ${e.message||e}`,'dn')}
}
async function openPos(sym,price,why){
  const amt=Math.min(equity()*C.posPct/100,S.cash);
  if(amt<10){log(`${sym}: Kaufsignal, aber zu wenig Cash`);return}
  const qty=(amt-amt*C.fee/100)/price;
  S.cash-=amt;S.pos[sym]={qty,entry:price,cost:amt,time:Date.now(),peak:price,last:price};
  log(`KAUF ${sym} ${f(qty,6)} @ ${f(price,4)} (${why})`,'up');
  await alpacaOrder(sym,'buy',amt);
}
async function closePos(sym,price,why){
  const p=S.pos[sym];if(!p)return;
  const gross=p.qty*price,net=gross-gross*C.fee/100,pnl=net-p.cost;
  S.cash+=net;delete S.pos[sym];
  S.trades.unshift({sym,entry:p.entry,exit:price,pnl,pct:pnl/p.cost*100,why,t0:p.time,t1:Date.now()});
  S.trades=S.trades.slice(0,200);
  log(`VERKAUF ${sym} @ ${f(price,4)} (${why}) Ergebnis ${pnl>=0?'+':''}${f(pnl)}`,pnl>=0?'up':'dn');
  await alpacaOrder(sym,'sell',0);
}
async function tick(){
  const now=Date.now();let errs=[];
  if(S.day.d!==today()){S.day={d:today(),eq:equity(),locked:false};log('Neuer Handelstag, Verlustlimit zurückgesetzt')}
  await reloadCfg();
  const buys=[];
  for(const sym of new Set([...syms(),...Object.keys(S.pos)])){
    try{
      const k=await bars(sym,300);
      const price=k[k.length-1].c;LAST[sym]=price;
      const s=signalAt(k,k.length-2);MK[sym]={price,...(s||{})};
      if(isStock(sym)&&now-k[k.length-2].ct>15*60e3){MK[sym].closed=true;continue}
      const p=S.pos[sym];
      if(p){p.last=price;const x=C.mode==='stop'?'Manuell gestoppt':exitCheck(price,p,now);if(x){await closePos(sym,price,x);forcePush=true}}
      if(s&&s.sig&&S.seen[sym]!==s.t){
        S.seen[sym]=s.t;
        log(`${sym}: Volumen ${f(s.ratio,1)}x, Kerze ${s.move>=0?'+':''}${f(s.move)}% → ${s.sig==='buy'?'Kaufsignal':'Verkaufssignal'}`);
        if(s.sig==='buy'&&C.mode==='run'&&syms().includes(sym)&&!S.pos[sym]&&!S.day.locked){
          const why=blocked(sym,k,k.length-2);
          if(why)log(`${sym}: kein Kauf (${why})`);else buys.push({sym,price,ratio:s.ratio});
        }
        else if(s.sig==='sell'&&S.pos[sym])await closePos(sym,price,'Verkaufsdruck mit hohem Volumen');
      }
    }catch(e){errs.push(sym+': '+(e.message||e));MK[sym]={err:String(e.message||e)}}
  }
  buys.sort((a,b)=>b.ratio-a.ratio);let nc=0;
  for(const b of buys){
    if(Object.keys(S.pos).length>=C.maxPos){log(`${b.sym}: kein Kauf (alle Plätze belegt)`);continue}
    if(!isStock(b.sym)){if(C.clusterMax&&nc>=C.clusterMax){log(`${b.sym}: kein Kauf (schon ${C.clusterMax} Krypto-Kauf in dieser Signalwelle)`);continue}nc++}
    await openPos(b.sym,b.price,`Volumen ${f(b.ratio,1)}x`);
  }
  if(!S.day.locked&&equity()<S.day.eq*(1-C.dayLoss/100)){
    S.day.locked=true;for(const s of Object.keys(S.pos))await closePos(s,LAST[s],'Tages-Verlustlimit');
    log('Tages-Verlustlimit erreicht. Keine neuen Käufe bis morgen.','dn');
  }
  const last=S.eq[S.eq.length-1];
  if(!last||now-last[0]>=5*60e3)S.eq.push([now,equity()]);
  if(S.eq.length>3000)S.eq=S.eq.filter((_,i)=>i%2===0);
  S.errors=errs;
  if(errs.length)console.log('Fehler:',errs.join(' | '));
}
function save(){
  S.updated=Date.now();S.last=LAST;S.mk=MK;S.cfg=C;S.equity=equity();S.alpaca=hasKeys;S.mode=C.mode;S.diag=DIAG;
  fs.mkdirSync(STATE_DIR,{recursive:true});fs.writeFileSync(FILE,JSON.stringify(S));
}
function push(){
  if(process.env.NO_PUSH)return;
  try{execSync('git add -A && (git commit -q --amend -m "Bot-Stand" || git commit -q -m "Bot-Stand") && git push -q -f origin HEAD:bot-state',{cwd:STATE_DIR,stdio:'inherit'})}
  catch(e){console.log('Push fehlgeschlagen:',e.message)}
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const t0=Date.now();let lastPush=0,stop=false;
process.on('SIGTERM',()=>{stop=true});process.on('SIGINT',()=>{stop=true});
let DIAG=null;
if(hasKeys){
  DIAG={idLen:KEY.length,idStartsPK:KEY.startsWith('PK'),secLen:SEC.length,swapped:SEC.startsWith('PK')};
  try{const r=await fetch(`${PAPER}/v2/account`,{headers:AH});DIAG.account=r.status}catch(e){DIAG.account=String(e.message)}
  console.log('Alpaca-Prüfung',JSON.stringify(DIAG));
}
console.log(`Start. Märkte: ${syms().join(', ')}. Alpaca-Demokonto: ${hasKeys?'ja':'nein (nur Krypto)'}`);
while(!stop&&Date.now()-t0<RUN_MS){
  try{await tick()}catch(e){console.log('Tick-Fehler:',e.message)}
  save();
  if(forcePush||Date.now()-lastPush>=PUSH_MS){push();lastPush=Date.now();forcePush=false}
  await sleep(POLL_MS);
}
save();push();console.log('Ende. Kontowert',f(equity()));
