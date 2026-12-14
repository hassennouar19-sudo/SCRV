try{const th=localStorage.getItem('scrv_drv_theme');if(th==='dark'||th==='light')document.documentElement.dataset.theme=th}catch(e){}

'use strict';
const $=id=>document.getElementById(id);
const APP_V='2.14.11';         // must match APP_VERSION in server.js
const D=window.DRV_TR;   // driver-i18n.js: fr / en / ar / es
const LANGS={fr:'Français',en:'English',ar:'العربية'},LOC={fr:'fr-DZ',en:'en-GB',ar:'ar-DZ'};
let lang=(()=>{try{const s=localStorage.getItem('scrv_drv_lang');if(LANGS[s])return s}catch(e){}const n=(navigator.language||'fr').slice(0,2);return LANGS[n]?n:'fr'})();
function t(k,v){let s=(D[lang]&&D[lang][k])||D.fr[k]||k;if(v)s=s.replace(/\{(\w+)\}/g,(m,x)=>v[x]!=null?v[x]:m);return s}
const lab=(group,k)=>{const g=(D[lang][group]||D.fr[group]);return (g&&g[k])||D.fr[group][k]||k};
function categoryLabel(raw){
 const n=String(raw||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g,' ').trim();
 const aliases={
  'heavy mechanic':'heavy','mechanic heavy':'heavy','heavy mechanics':'heavy','heavy':'heavy','mecanique lourde':'heavy','mecanicien poids lourds':'heavy','mecanicien lourd':'heavy',
  'car mechanic':'car','mechanic car':'car','auto mechanic':'car','mecanique auto':'car','mecanicien auto':'car',
  'auto electric':'electric','electric auto':'electric','car electrical':'electric','auto electrical':'electric','electrician auto':'electric','electric':'electric','electricite auto':'electric',
  'depannage':'breakdown','breakdown':'breakdown','roadside assistance':'breakdown',
  'piece de rechange':'parts','spare parts':'parts','parts':'parts'
 };
 const key=aliases[n];if(!key)return raw;
 const words={
  fr:{heavy:'Mécanique poids lourds',car:'Mécanique automobile',electric:'Électricité automobile',breakdown:'Dépannage',parts:'Pièces de rechange'},
  en:{heavy:'Heavy mechanic',car:'Car mechanic',electric:'Auto electrician',breakdown:'Roadside assistance',parts:'Spare parts'},
  ar:{heavy:'ميكانيكي آليات ثقيلة',car:'ميكانيكي سيارات',electric:'كهربائي سيارات',breakdown:'إصلاح الأعطال',parts:'قطع الغيار'}
 };
 return (words[lang]||words.fr)[key];
}
const NEXT={assigned:['enroute','nextEnroute'],enroute:['arrived','nextArrived'],arrived:['done','nextDone']};
const STEPS=['assigned','enroute','arrived','done'];
// reasons are saved in French (the admin translates them); "other" = free text
const REASONS=['unreach','helped','notfound','outside','other'];
const RREASONS=['busy','far','equip','other'];      // why he refuses an assigned mission (saved in French)
const waiting=r=>r.status==='assigned'&&!r.acceptedAt;
let meStats=null,offersPrev=null,flashT=null,completionFiles=[];
const reasonFr=k=>D.fr.reasons[k];
const reasonText=txt=>{const k=REASONS.find(x=>D.fr.reasons[x]===txt);return k?lab('reasons',k):txt};
function applyI18n(){
  document.documentElement.lang=lang;document.documentElement.dir=lang==='ar'?'rtl':'ltr';
  document.querySelectorAll('[data-k]').forEach(el=>el.textContent=t(el.dataset.k));
  document.querySelectorAll('[data-kp]').forEach(el=>el.placeholder=t(el.dataset.kp));
  document.querySelectorAll('[data-kt]').forEach(el=>el.title=t(el.dataset.kt));
  document.querySelectorAll('.lng').forEach(s=>s.value=lang);
}
function setLang(l){lang=LANGS[l]?l:'fr';setTimeout(outdatedShow,0);try{localStorage.setItem('scrv_drv_lang',lang)}catch(e){}applyI18n();if(meDrv)netShow();if(data&&!$('main').classList.contains('hide'))try{render();netShow()}catch(e){}if(cur&&!$('mCancel').classList.contains('hide'))openCancel(cur,true);if(bannerList.length)bannerText();alertBtns()}
const isDark=()=>(document.documentElement.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'))==='dark';
function themeBtns(){document.querySelectorAll('.thm').forEach(b=>b.textContent=isDark()?'☀️':'🌙')}
function toggleTheme(){const th=isDark()?'light':'dark';document.documentElement.dataset.theme=th;try{localStorage.setItem('scrv_drv_theme',th)}catch(e){}themeBtns()}
document.querySelectorAll('.lng').forEach(s=>{s.innerHTML=Object.entries(LANGS).map(([k,v])=>`<option value="${k}">${v}</option>`).join('');s.onchange=()=>setLang(s.value)});
document.querySelectorAll('.thm').forEach(b=>b.onclick=toggleTheme);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change',themeBtns);
let tok=null,timer=null,editing=false,known=null,data=null,online=true,meDrv=null,lastUpd=null;
try{tok=localStorage.getItem('scrv_driver')}catch(e){}
function esc(v){const d=document.createElement('div');d.textContent=v==null?'':String(v);return d.innerHTML}
function money(n){return (n||0).toLocaleString(LOC[lang])+' '+t('DA')}
function hm(iso){return new Date(iso).toLocaleTimeString(LOC[lang],{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})}
function ago(iso){const m=Math.max(0,Math.round((Date.now()-Date.parse(iso))/60000));return m<1?t('now'):m<60?t('agoMin',{n:m}):t('agoH',{n:Math.floor(m/60)})}
const dirUrl=l=>'https://www.google.com/maps/dir/?api=1&destination='+encodeURIComponent(l.lat+','+l.lng);
const mapUrl=l=>'https://www.google.com/maps?q='+encodeURIComponent(l.lat+','+l.lng);
const telOf=p=>String(p||'').replace(/[^0-9+]/g,'');

let srvV=null;
function outdatedShow(){const o=$('outdated');o.classList.toggle('hide',!srvV||srvV===APP_V);if(srvV&&srvV!==APP_V)o.textContent='⚠ '+t('outdated',{s:srvV==='?'?t('oldV'):srvV,a:APP_V})}
async function call(method,path,body){
  const r=await fetch('/api/driver'+path,{method,headers:{...(tok?{Authorization:'Bearer '+tok}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  if((r.headers.get('Content-Type')||'').includes('json')){const v=r.headers.get('X-SCRV-Version')||'?';if(v!==srvV){srvV=v;outdatedShow()}}   // pages newer than the running server program
  let j={};try{j=await r.json()}catch(e){}
  if(r.status===401&&tok){logout();throw new Error('session')}
  if(!r.ok)throw new Error(D.fr.err[j.error]?lab('err',j.error):t('serverErr',{e:j.error||r.status}));
  return j;
}
async function login(){
  $('lerr').textContent='';$('go').disabled=true;
  try{const j=await call('POST','/login',{ph:$('ph').value.trim(),pin:$('pin').value});tok=j.token;try{localStorage.setItem('scrv_driver',tok)}catch(e){}$('pin').value='';unlockSound();start()}
  catch(e){$('lerr').textContent=e.message==='Failed to fetch'?t('unreachable'):e.message}
  finally{$('go').disabled=false}
}
function logout(){tok=null;known=null;pendingN(0);try{localStorage.removeItem('scrv_driver')}catch(e){}clearInterval(timer);$('main').classList.add('hide');$('login').classList.remove('hide');instShow()}
function start(){$('login').classList.add('hide');$('main').classList.remove('hide');load();clearInterval(timer);timer=setInterval(()=>{if(!editing&&!modalOpen())load()},5000);instShow();alertBtns()}
const modalOpen=()=>!$('mCancel').classList.contains('hide')||!$('mDone').classList.contains('hide');

async function load(){
  let j;
  try{j=await call('GET','/requests')}
  catch(e){if(e.message!=='session'){online=false;netShow()}return}
  online=true;lastUpd=new Date();meDrv=j.driver;meStats=j.stats||null;netShow();
  data=j.requests;
  try{render()}catch(e){console.error(e);$('mine').innerHTML=`<div class="card err">${esc(t('renderErr'))}</div>`}
}
function netShow(){
  $('net').textContent=t(online?'online':'offline');$('net').classList.toggle('off',!online);
  if(meDrv){const st=meDrv.station;const broadcast=!!meDrv.isBroadcast;$('identityKind').textContent=t(broadcast?'identityBroadcast':'identityIntervenant');const detail=broadcast?(meDrv.categories||[]).map(categoryLabel).join(' · '): (st? t('station')+' '+st.nm : t('noStation'));$('identityDetail').textContent=(detail?detail+' · ':'')+meDrv.nm;$('myst').classList.toggle('hide',!st||broadcast);if(st&&!broadcast)$('myst').textContent='🏁 '+st.nm}
  if(meStats){const n=meStats.initiatives||0,lv=n>=50?3:n>=20?2:n>=5?1:0,b=$('myrec');b.classList.remove('hide');
    b.textContent=['🌱','🥉','🥈','🥇'][lv]+' '+t('rec',{i:n,a:meStats.accepted||0,d:meStats.done||0});b.title=t('recT')+' · '+lab('lvl',lv)}
  $('upd').textContent=lastUpd?t('updated',{h:lastUpd.toLocaleTimeString(LOC[lang],{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})}):'';
  $('upd').textContent+=' · v'+APP_V;
}
function render(){
  offerDecisions();
  const OPEN=['assigned','enroute','arrived'];
  const mine=data.filter(r=>r.mine&&OPEN.includes(r.status)),open=data.filter(r=>!r.mine),past=data.filter(r=>r.mine&&!OPEN.includes(r.status));
  // a mission assigned since the last refresh and waiting for his answer → banner + vibration + sound
  const ask=mine.filter(waiting),fresh=known?ask.filter(r=>!known.has(r.id)):[];
  known=new Set(ask.map(r=>r.id));
  if(fresh.length)alertNew(ask);
  else if(bannerList.length){                       // accepted, refused, given to someone else, cancelled or finished → off the banner
    bannerList=bannerList.filter(b=>ask.some(r=>r.id===b.id));
    if(bannerList.length)bannerText();else $('banner').classList.add('hide');
  }
  pendingN(ask.length);notify(ask);
  $('mine').innerHTML=mine.length?mine.map(r=>card(r,fresh.includes(r))).join(''):`<div class="card mute">${esc(t('noMission'))}</div>`;
  $('openH').classList.toggle('hide',!open.length);$('open').innerHTML=open.map(poolCard).join('');
  $('pastH').classList.toggle('hide',!past.length);$('past').innerHTML=past.map(pastCard).join('');
}
/* ---- decisions on his proposals: accepted → mission in "Mes missions"; refused / given to someone else → a kind message ---- */
function flash(msg){                               // short message in the banner (new-mission alerts keep priority)
  if(bannerList.length)return;
  $('bannerT').textContent=msg;$('banner').classList.remove('hide');clearTimeout(flashT);
  flashT=setTimeout(()=>{if(!bannerList.length)$('banner').classList.add('hide')},8000);
}
function pushNote(title,body,tag){
  if(!('Notification' in window)||Notification.permission!=='granted'||!navigator.serviceWorker)return;
  navigator.serviceWorker.ready.then(reg=>reg.showNotification(title,{body,icon:'/driver-192.png',badge:'/driver-192.png',tag,renotify:true,vibrate:[300,150,300]})).catch(()=>{});
}
function offerDecisions(){
  if(offersPrev){
    offersPrev.forEach((ref,id)=>{
      const x=data.find(y=>y.id===id);
      if(x&&x.mine){flash(t('offerOk',{ref}));beep();try{navigator.vibrate&&navigator.vibrate([300,150,300])}catch(e){}pushNote(t('notifOkT'),t('notifOkX',{ref,f:lab('fault',x.fault)}),'offer-'+id)}
      else if(x&&x.offer==='refused')flash(t('offerNo',{ref}));
      else if(!x)flash(t('offerGone',{ref}));      // given to another intervenant, cancelled or closed
    });
  }
  offersPrev=new Map(data.filter(r=>!r.mine&&r.offer==='pending').map(r=>[r.id,r.ref]));
}
function stationLine(st){
  if(!st)return '';
  return `<div class="l"><span class="i">🏁</span><span>${esc(t('station'))} : <b>${esc(st.nm)}</b>${st.place?' — '+esc(st.place):''}${st.lat!=null?` · <a target="_blank" rel="noopener" href="${esc(mapUrl(st))}">${esc(t('map'))}</a>`:''}${st.ph?` · <a href="tel:${esc(telOf(st.ph))}">${esc(st.ph)}</a>`:''}</span></div>`;
}
function card(r,isNew){
  const loc=r.location;
  const steps=STEPS.map((s,i)=>{const k=STEPS.indexOf(r.status);return `<span class="${i<k?'on':i===k?'now':''}">${esc(lab('st',s))}</span>`}).join('');
  const pay=r.payment?`${esc(lab('pm',r.payment.method))} · ${esc(money(r.payment.amount))} · ${r.payment.status==='paid'?`<b>${esc(t('paid'))}</b>`:`<b style="color:var(--amber)">${esc(t('toCollect'))}</b>`}`:esc(t('included'));
  const next=NEXT[r.status];
  if(waiting(r))return askCard(r,isNew,steps);
  return `<div class="card mine${isNew?' fresh':''}" id="c-${esc(r.id)}">
    <div class="top"><b style="font-size:16px">${esc(r.ref)} · ${esc(lab('fault',r.fault))}</b><span class="tag ${r.status==='assigned'?'w':''}">${esc(lab('st',r.status))}</span></div>
    <div class="steps" aria-label="${esc(t('steps'))}">${steps}</div>
    <div class="info">
      <div class="l"><span class="i">👤</span><span><b>${esc(r.nm)}</b>${r.subscriber?` <span class="tag">${esc(t('subscriber'))}</span>`:''}${r.formula?`<br><span class="mute">${esc(t('formula',{f:lab('form',r.formula)}))}</span>`:''}</span></div>
      <div class="l"><span class="i">🚘</span><span>${esc(r.pl)} · ${esc(lab('veh',r.vt))}</span></div>
      <div class="l"><span class="i">📌</span><span>${loc?esc(t('posClient'))+(loc.acc?' (±'+esc(loc.acc)+' m)':''):`<span class="mute">${esc(t('posNoneCall'))}</span>`}</span></div>
      ${stationLine(r.station)}
      <div class="l"><span class="i">💳</span><span>${pay}</span></div>
      ${r.note?`<div class="l"><span class="i">📝</span><span>${esc(r.note)}</span></div>`:''}
    </div>
    <div class="row"><a class="btn" href="tel:${esc(telOf(r.ph))}">${esc(t('call'))}</a>${loc?`<a class="btn" target="_blank" rel="noopener" href="${esc(dirUrl(loc))}">${esc(t('route'))}</a>`:''}</div>
    ${['assigned','enroute'].includes(r.status)?`<div class="eta"><label for="e${esc(r.id)}" class="mute">${esc(t('eta'))}</label><input class="inp" id="e${esc(r.id)}" type="number" inputmode="numeric" min="0" max="600" value="${r.etaMin==null?'':r.etaMin}" data-a="eta" data-id="${esc(r.id)}"><span class="mute">${esc(t('min'))}</span></div>`:''}
    ${next?`<div class="row"><button class="btn p big" data-a="status" data-v="${next[0]}" data-id="${esc(r.id)}">${esc(t(next[1]))}</button></div>`:''}
    <div class="row">${r.payment&&r.payment.method==='cash'&&r.payment.status!=='paid'?`<button class="btn" data-a="cash" data-id="${esc(r.id)}">${esc(t('cashRecv'))}</button>`:''}
      <button class="btn x" data-a="cancel" data-id="${esc(r.id)}">${esc(t('cancelBtn'))}</button></div>
  </div>`;
}
function askCard(r,isNew,steps){                    // assigned by the dispatcher: accept or refuse first
  const loc=r.location;
  return `<div class="card mine ask${isNew?' fresh':''}" id="c-${esc(r.id)}">
    <div class="top"><b style="font-size:16px">${esc(r.ref)} · ${esc(lab('fault',r.fault))}</b><span class="tag w">${esc(lab('st',r.status))}</span></div>
    <div class="askT">${esc(t('toAccept'))}</div>
    <div class="info">
      <div class="l"><span class="i">👤</span><span><b>${esc(r.nm)}</b>${r.subscriber?` <span class="tag">${esc(t('subscriber'))}</span>`:''}</span></div>
      <div class="l"><span class="i">🚘</span><span>${esc(r.pl)} · ${esc(lab('veh',r.vt))}</span></div>
      <div class="l"><span class="i">📌</span><span>${loc?`<a target="_blank" rel="noopener" href="${esc(mapUrl(loc))}">${esc(t('seePos'))}</a>`:`<span class="mute">${esc(t('posNone'))}</span>`}</span></div>
      ${stationLine(r.station)}
    </div>
    <div class="row"><button class="btn p big" data-a="accept" data-id="${esc(r.id)}">${esc(t('acceptBtn'))}</button></div>
    <div class="row"><button class="btn x" data-a="refuse" data-id="${esc(r.id)}">${esc(t('refuseBtn'))}</button></div>
  </div>`;
}
function poolCard(r){
  // "Take this request" is a proposal: the administrator accepts or refuses it
  const o=r.offer;
  const act=o==='pending'?`<div class="offerw">${esc(t('offerWait'))}</div><div class="row"><button class="btn x" data-a="withdraw" data-id="${esc(r.id)}">${esc(t('offerWithdraw'))}</button></div>`
    :o==='refused'?`<div class="offerr">${esc(t('offerRefused'))}</div>`
    :`<div class="row"><button class="btn p" data-a="claim" data-id="${esc(r.id)}">${esc(t('claim'))}</button></div><div class="hint">${esc(t('offerHint'))}</div>`;
  return `<div class="card"><div class="top"><b>${esc(r.ref)} · ${esc(lab('fault',r.fault))}</b><span class="mute">${esc(ago(r.createdAt))}</span></div>
    <div class="info"><div class="l"><span class="i">🚘</span><span>${esc(lab('veh',r.vt))}</span></div>${stationLine(r.station)}
    <div class="l"><span class="i">📌</span><span>${r.location?`<a target="_blank" rel="noopener" href="${esc(mapUrl(r.location))}">${esc(t('seePos'))}</a>`:`<span class="mute">${esc(t('posNone'))}</span>`}</span></div></div>
    ${act}</div>`;
}
function pastCard(r){
  return `<div class="card small"><span><b>${esc(r.ref)}</b> · ${esc(lab('fault',r.fault))}${r.status==='cancelled'&&r.cancelReason?`<br><span class="mute">${esc(t('reason',{r:reasonText(r.cancelReason)}))}</span>`:''}</span>
    <span style="text-align:end"><span class="tag ${r.status==='cancelled'?'b':''}">${esc(lab('st',r.status))}</span><br><span class="mute">${esc(hm(r.updatedAt||r.createdAt))}</span></span></div>`;
}

/* ---- new mission alert: banner, counter badge, repeated sound until he accepts or refuses ---- */
let actx=null,ring=null,nPend=0;
const soundOk=()=>!!(actx&&actx.state==='running');
function unlockSound(){try{actx=actx||new (window.AudioContext||window.webkitAudioContext)();if(actx.state==='suspended')actx.resume().then(alertBtns,alertBtns)}catch(e){}alertBtns()}
function alertBtns(){                               // the browser only plays sound after a touch; notifications need a permission
  const on=!$('main').classList.contains('hide');
  $('sndBtn').classList.toggle('hide',!on||soundOk());
  $('ntfBtn').classList.toggle('hide',!on||!('Notification' in window)||Notification.permission!=='default');
}
function pendingN(n){
  nPend=n;const b=$('mineN');b.textContent=n;b.classList.toggle('hide',!n);
  document.title=(n?'('+n+') ':'')+'رفيقي Intervenant';
  try{if(navigator.setAppBadge){n?navigator.setAppBadge(n):navigator.clearAppBadge()}}catch(e){}   // number on the installed app icon
  if(n&&!ring){ring=setInterval(()=>{if(!nPend){clearInterval(ring);ring=null;return}beep(3);try{navigator.vibrate&&navigator.vibrate([400,200,400])}catch(e){}},4000)}
  if(!n&&ring){clearInterval(ring);ring=null}
}
const notified=new Set();
function notify(list){                              // phone notification (also when the app is in the background)
  if(!('Notification' in window)||Notification.permission!=='granted'||!navigator.serviceWorker)return;
  list.filter(r=>!notified.has(r.id)).forEach(r=>{notified.add(r.id);
    navigator.serviceWorker.ready.then(reg=>reg.showNotification(t('notifT'),{body:t('notifX',{ref:r.ref,f:lab('fault',r.fault)}),icon:'/driver-192.png',badge:'/driver-192.png',
      tag:'mission-'+r.id,renotify:true,requireInteraction:true,vibrate:[400,200,400]})).catch(()=>{})});
}
$('sndBtn').onclick=()=>{unlockSound();beep(1)};
$('ntfBtn').onclick=async()=>{try{await Notification.requestPermission()}catch(e){}alertBtns();if(data)render()};
function beep(times){try{if(!soundOk())return;[0,0.25,0.5].slice(0,times||2).forEach(t=>{const o=actx.createOscillator(),g=actx.createGain();o.frequency.value=880;o.connect(g);g.connect(actx.destination);
  g.gain.setValueAtTime(0.0001,actx.currentTime+t);g.gain.exponentialRampToValueAtTime(0.3,actx.currentTime+t+0.02);g.gain.exponentialRampToValueAtTime(0.0001,actx.currentTime+t+0.2);o.start(actx.currentTime+t);o.stop(actx.currentTime+t+0.22)})}catch(e){}}
let bannerList=[];
const bannerText=()=>{$('bannerT').textContent=t('newMission',{l:bannerList.map(r=>r.ref+' · '+lab('fault',r.fault)).join(', ')})};
function alertNew(list){
  bannerList=list;bannerText();
  $('banner').classList.remove('hide');
  try{navigator.vibrate&&navigator.vibrate([300,150,300])}catch(e){}
  beep();
}
$('bannerX').onclick=()=>{$('banner').classList.add('hide');bannerList=[]};
document.addEventListener('pointerdown',unlockSound,{once:true});

/* ---- actions ---- */
async function act(id,body){
  let ok=true;try{await call('PATCH','/requests/'+encodeURIComponent(id),body)}catch(e){ok=false;if(e.message!=='session')alert(e.message)}
  editing=false;await load();return ok;
}
let cur=null,sheet='cancel';
function openCancel(r,keep,mode){
  if(mode)sheet=mode;
  const was=keep&&document.querySelector('input[name="why"]:checked'),refuse=sheet==='refuse';
  cur=r;$('mcRef').textContent=r.ref+' · '+lab('fault',r.fault)+' · '+r.nm;
  $('mcT').textContent=t(refuse?'refuseT':'cancelT');$('mcOk').textContent=t(refuse?'refuseOk':'cancelOk');$('mcInfo').classList.toggle('hide',!refuse);
  if(!keep){$('mcErr').textContent='';$('mcOther').value='';$('mcOther').classList.add('hide')}
  $('mcOpts').innerHTML=(refuse?RREASONS:REASONS).map(x=>`<label class="opt"><input type="radio" name="why" value="${x}"${was&&was.value===x?' checked':''}> ${esc(lab(refuse?'rreasons':'reasons',x))}</label>`).join('');
  $('mCancel').classList.remove('hide');
}
function openDone(r){
  cur=r;const cash=r.payment&&r.payment.method==='cash'&&r.payment.status!=='paid';
  $('mdCash').textContent=cash?t('cashWarn',{a:money(r.payment.amount)}):'';
  $('mdErr').textContent='';$('mdFiles').value='';completionFiles=[];$('mdFileList').textContent='';$('mdNote').value='';$('mDone').classList.remove('hide');
}
document.addEventListener('change',e=>{
  if(e.target.name==='why'){const o=e.target.value==='other';$('mcOther').classList.toggle('hide',!o);if(o)$('mcOther').focus()}
  if(e.target.dataset&&e.target.dataset.a==='eta'){const v=e.target.value.trim();act(e.target.dataset.id,{etaMin:v===''?null:parseInt(v,10)})}
});
$('mcBack').onclick=()=>{$('mCancel').classList.add('hide');cur=null};
$('mdBack').onclick=()=>{$('mDone').classList.add('hide');cur=null;completionFiles=[]};
$('mdAddFiles').onclick=()=>$('mdFiles').click();
$('mdFiles').addEventListener('change',()=>{const incoming=[...$('mdFiles').files];for(const f of incoming){if(completionFiles.length>=5)break;if(!completionFiles.some(x=>x.name===f.name&&x.size===f.size&&x.lastModified===f.lastModified))completionFiles.push(f)}$('mdFiles').value='';$('mdFileList').textContent=completionFiles.length? t('proofSelected',{n:completionFiles.length,files:completionFiles.map(f=>f.name).join(', ')}):'';});
$('mcOk').onclick=async()=>{
  const sel=document.querySelector('input[name="why"]:checked');
  if(!sel){$('mcErr').textContent=t('pickReason');return}
  const refuse=sheet==='refuse';
  let reason=D.fr[refuse?'rreasons':'reasons'][sel.value];
  if(sel.value==='other'){reason=$('mcOther').value.trim();if(reason.length<3){$('mcErr').textContent=t('otherShort');return}}
  $('mcOk').disabled=true;const id=cur.id;$('mCancel').classList.add('hide');
  await act(id,refuse?{action:'refuse',reason}:{status:'cancelled',reason});$('mcOk').disabled=false;cur=null;
};
$('mdOk').onclick=async()=>{
  if(!cur)return;const files=completionFiles.slice();
  if(!files.length){$('mdErr').textContent=t('proofRequired');return}
  if(files.length>5||files.some(x=>x.size>6*1024*1024)){$('mdErr').textContent=t('proofLimit');return}
  $('mdOk').disabled=true;$('mdErr').textContent=t('proofSending');
  try{
    const note=$('mdNote').value.trim();
    for(const file of files){const proofUrl='/api/driver/requests/'+encodeURIComponent(cur.id)+'/completion-proof'+(note?'?note='+encodeURIComponent(note):'');const resp=await fetch(proofUrl,{method:'POST',headers:{Authorization:'Bearer '+tok,'Content-Type':file.type},body:file});let j={};try{j=await resp.json()}catch(e){}if(!resp.ok)throw new Error(j.error||resp.status)}
    const id=cur.id;$('mDone').classList.add('hide');completionFiles=[];await act(id,{status:'done'});cur=null;
  }catch(e){$('mdErr').textContent=t('proofFailed',{e:e.message})}
  finally{$('mdOk').disabled=false}
};
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-a]');if(!b)return;const k=b.dataset.id,r=(data||[]).find(x=>x.id===k);
  if(b.dataset.a==='cancel'&&r)return openCancel(r,false,'cancel');
  if(b.dataset.a==='refuse'&&r)return openCancel(r,false,'refuse');
  if(b.dataset.a==='status'&&b.dataset.v==='done'&&r)return openDone(r);
  b.disabled=true;
  if(b.dataset.a==='claim')act(k,{action:'claim'}).then(ok=>{if(ok&&r)flash(t('offerSent',{ref:r.ref}))});
  if(b.dataset.a==='withdraw')act(k,{action:'withdraw'});
  if(b.dataset.a==='accept'){unlockSound();act(k,{action:'accept'}).then(ok=>{const x=(data||[]).find(y=>y.id===k);if(ok&&x&&waiting(x))alert(t('acceptNot'))})}
  if(b.dataset.a==='status')act(k,{status:b.dataset.v});
  if(b.dataset.a==='cash')act(k,{paymentStatus:'paid'});
});
document.addEventListener('focusin',e=>{if(e.target.dataset&&e.target.dataset.a==='eta')editing=true});
document.addEventListener('focusout',e=>{if(e.target.dataset&&e.target.dataset.a==='eta')setTimeout(()=>{if(!document.activeElement||document.activeElement.dataset.a!=='eta')editing=false},0)});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&modalOpen()){$('mCancel').classList.add('hide');$('mDone').classList.add('hide');cur=null}});
$('lform').addEventListener('submit',login);$('out').onclick=logout;

/* ---- install as an app (Android / desktop: browser prompt; iPhone: instructions) ---- */
let instEvt=null;
const standalone=()=>matchMedia('(display-mode: standalone)').matches||navigator.standalone===true;
const isIOS=/iphone|ipad|ipod/i.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
function instShow(){['inst1','inst2'].forEach(i=>$(i).classList.toggle('hide',standalone()||!(instEvt||isIOS)))}
async function installApp(n){
  if(instEvt){instEvt.prompt();try{await instEvt.userChoice}catch(e){}instEvt=null;instShow();return}
  const h=$('instHelp'+n);h.textContent=t('iosHelp');h.classList.toggle('hide');
}
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();instEvt=e;instShow()});
window.addEventListener('appinstalled',()=>{instEvt=null;instShow()});
$('inst1').onclick=()=>installApp(1);$('inst2').onclick=()=>installApp(2);
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js?v=2.14.11',{updateViaCache:'none'}).then(r=>r.update()).catch(()=>{});
applyI18n();themeBtns();instShow();
if(tok)start();
