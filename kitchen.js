const STATUSES = ['Received','Preparing','Ready','Served','Cancelled'];
const NEXT_STATUS={Received:['Preparing','Cancelled'],Preparing:['Ready','Cancelled'],Ready:['Served','Cancelled'],Served:[],Cancelled:[]};
const allowedNext=status=>Object.hasOwn(NEXT_STATUS,status)?NEXT_STATUS[status]:[];
const statusUpdates=new Map();
let db, channel, orders=[], generation=0, request=0, signedIn=false;
let kitchenRestaurantId = null;
let kitchenView = 'active';
let historyOrders = [];
let renderedOrderKey=null, liveRefreshTimer=null;
function scheduleLiveRefresh(){clearTimeout(liveRefreshTimer);const epoch=generation;liveRefreshTimer=setTimeout(()=>{if(epoch===generation)refreshOrders().catch(e=>message(e.message));},100);}
function renderKitchenIfChanged(){if(kitchenView==='tables')return;const key=JSON.stringify([kitchenView,kitchenView==='history'?historyOrders:orders]);if(key!==renderedOrderKey){renderKitchen();renderedOrderKey=key;}}
const el=id=>document.getElementById(id);
function finishKitchenStartup(){document.documentElement.removeAttribute('data-kitchen-startup');}
const kitchenDisplayModes=['restaurant','light','dark'];let kitchenDisplay='dark';try{const saved=localStorage.getItem('nosh-kitchen-display-v2');if(kitchenDisplayModes.includes(saved))kitchenDisplay=saved}catch{}function applyKitchenDisplay(){document.body.dataset.display=kitchenDisplay;el('display-mode').value=kitchenDisplay;}el('display-mode').onchange=()=>{kitchenDisplay=el('display-mode').value;applyKitchenDisplay();try{localStorage.setItem('nosh-kitchen-display-v2',kitchenDisplay)}catch{}};applyKitchenDisplay();
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>Number(v||0).toLocaleString('en-PK',{minimumFractionDigits:2,maximumFractionDigits:2});
function renderBill(o){
  const fields=['subtotal','tax_percent','tax_amount','service_charge_percent','service_charge_amount'];
  const complete=fields.every(k=>o[k]!=null && Number.isFinite(Number(o[k])));
  const row=(label,value)=>`<div class="flex justify-between gap-2 text-sm"><span>${esc(label)}</span><span>Rs. ${money(value)}</span></div>`;
  return `<div class="border-t border-slate-700 pt-3 space-y-1">${complete ? row('Subtotal',o.subtotal)+(Number(o.tax_percent)||Number(o.tax_amount)?row('Tax ('+Number(o.tax_percent)+'%)',o.tax_amount):'')+(Number(o.service_charge_percent)||Number(o.service_charge_amount)?row('Service charge ('+Number(o.service_charge_percent)+'%)',o.service_charge_amount):'') : '<p class="text-xs text-slate-400">Original billing breakdown unavailable</p>'}<div class="flex justify-between gap-2 font-bold text-amber-400"><span>Grand total</span><span>Rs. ${money(o.total)}</span></div></div>`;
}
function message(text){el('connection').textContent=text;}
let audioContext, soundEnabled=false, beepTimer=null, pendingKnown=false;
let tones=new Set();
const volumeKey='armenu.kitchen.volume';
let alertVolume=100;
try{
  const saved=localStorage.getItem(volumeKey);
  if(saved!==null && /^(100|[0-9]{1,2})$/.test(saved))alertVolume=Number(saved);
}catch{}
const volumeControl=document.createElement('label');
volumeControl.className='flex items-center gap-2 text-sm';
volumeControl.innerHTML='Volume <input type="range" min="0" max="100" style="width:8rem;accent-color:#f59e0b"> <output></output>';
el('sound-test').after(volumeControl);
const slider=volumeControl.querySelector('input');
const volumeText=volumeControl.querySelector('output');
slider.value=String(alertVolume);
volumeText.textContent=alertVolume+'%';
slider.oninput=()=>{
  alertVolume=Number(slider.value);
  volumeText.textContent=alertVolume+'%';
  try{localStorage.setItem(volumeKey,String(alertVolume));}catch{}
  if(!alertVolume)stopAlarm();
  syncAlarm();
};
function stopTones(){for(const tone of tones){try{tone.stop();}catch{}} tones.clear();}
function stopAlarm(){clearInterval(beepTimer);beepTimer=null;stopTones();}
function beep(){
  if(!alertVolume)return;
  stopTones();
  if(paused || !signedIn || !soundEnabled || audioContext?.state!=='running')return;
  const now=audioContext.currentTime;
  for(const offset of [0,0.25]){
    const tone=audioContext.createOscillator(), gain=audioContext.createGain();
    tone.type='sine';tone.frequency.value=880;
    gain.gain.setValueAtTime(0.001,now+offset);
    gain.gain.exponentialRampToValueAtTime(0.95*alertVolume/100,now+offset+0.025);
    gain.gain.exponentialRampToValueAtTime(0.001,now+offset+0.19);
    tone.connect(gain);gain.connect(audioContext.destination);tones.add(tone);
    tone.onended=()=>{tones.delete(tone);tone.disconnect();gain.disconnect();};
    tone.start(now+offset);tone.stop(now+offset+0.2);
  }
}
let waiterCalls=[], waiterSeq=0;
const waiterPanel=document.createElement('section');
waiterPanel.hidden=true;
el('sound-panel').before(waiterPanel);
async function loadWaiters(){
  if(!signedIn||!kitchenRestaurantId||paused)return;
  const seq=++waiterSeq,epoch=generation,rid=kitchenRestaurantId;
  try{
    const {data,error}=await db.from('waiter_calls').select('table_number,called_at').eq('restaurant_id',rid).eq('done',false).order('called_at');
    if(epoch!==generation||seq!==waiterSeq)return;
    if(error)throw error;
    waiterCalls=data;
    waiterPanel.replaceChildren();
    waiterPanel.hidden=!data.length;
    for(const call of data){
      const row=document.createElement('div'),btn=document.createElement('button');
      row.className='flex items-center justify-between gap-3 p-3 rounded-xl bg-amber-400 text-slate-950 font-bold mb-2';
      row.textContent='🔔 Waiter requested · Table '+call.table_number+' · '+new Date(call.called_at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
      btn.textContent='Done';btn.className='rounded-lg bg-slate-950 text-white px-4 py-3';
      btn.onclick=async()=>{
        if(paused||epoch!==generation)return;
        btn.disabled=true;
        try{
          const result=await db.from('waiter_calls').update({done:true}).eq('restaurant_id',rid).eq('table_number',call.table_number).eq('called_at',call.called_at).select('done');
          if(result.error)throw result.error;
        }catch{if(epoch===generation)message('Could not confirm waiter call. Please retry.');}
        finally{btn.disabled=false;if(epoch===generation)void loadWaiters();}
      };
      row.append(btn);waiterPanel.append(row);
    }
    syncAlarm();
  }catch{if(epoch===generation&&seq===waiterSeq)message('Waiter alerts unavailable. Retrying…');}
}
function syncAlarm(){
  const count=orders.filter(o=>o.status==='Received').length;
  el('sound-panel').hidden=!signedIn;
  el('pending-count').textContent='Pending orders: '+(pendingKnown?count:'checking…');
  el('sound-toggle').textContent=soundEnabled?'Mute Sound':'Enable Sound';
  el('sound-status').textContent=!alertVolume?'Volume at 0% · raise volume to hear alerts.':!soundEnabled?'Sound off · enable after opening this page.':audioContext?.state!=='running'?'Audio paused by browser · mute and enable again.':!pendingKnown?'Sound enabled · checking orders…':waiterCalls.length?'Sound enabled · waiter requested':count?'Sound enabled · awaiting acceptance':'Sound enabled · waiting for new orders';
  if(paused || !signedIn || !soundEnabled || !alertVolume || (!count && !waiterCalls.length) || audioContext?.state!=='running'){stopAlarm();return;}
  if(beepTimer===null){beep();beepTimer=setInterval(beep,2000);}
}
async function enableSound(){
  if(paused||!signedIn)return false;
  const epoch=generation;
  try{
    if(!audioContext){const Audio=window.AudioContext||window.webkitAudioContext;if(!Audio)throw Error('Audio not supported');audioContext=new Audio();audioContext.onstatechange=syncAlarm;}
    await audioContext.resume();
    if(epoch!==generation||!signedIn)return false;
    if(audioContext.state!=='running')throw Error('Browser blocked audio');
    soundEnabled=true;syncAlarm();return true;
  }catch(error){soundEnabled=false;syncAlarm();el('sound-status').textContent=error.message;return false;}
}
el('sound-toggle').onclick=async()=>{if(soundEnabled){soundEnabled=false;syncAlarm();}else await enableSound();};
el('sound-test').onclick=async()=>{const active=beepTimer!==null;if(await enableSound() && (active || beepTimer===null))beep();};
function switchKitchenView(view){
  if(!['active','history','tables'].includes(view)|| (view==='tables'&&(!tableEnabled||!signedIn)))return;
  const changed=kitchenView!==view;
  kitchenView=view;
  for(const [id,mode] of [['tab-active','active'],['tab-history','history'],['tab-tables','tables']]){
    const button=el(id);if(!button)continue;
    button.setAttribute('aria-selected',String(view===mode));
    button.classList.toggle('bg-amber-500',view===mode);
    button.classList.toggle('text-black',view===mode);
  }
  el('table-panel').hidden=view!=='tables';
  el('kitchen-list').hidden=view==='tables';
  el('kitchen-stats').hidden=view==='tables';
  el('archive-finished').classList.toggle('hidden',view!=='active');
  if(view==='tables'){updateControls();if(changed)void loadTables();return;}
  renderKitchenIfChanged();updateControls();
  if(changed)refreshOrders().catch(e=>message(e.message));
}
function renderKitchen(){
  if(kitchenView==='history'){
    el('kitchen-stats').textContent='Archived order history: '+historyOrders.length+' orders · read-only';
    el('kitchen-list').innerHTML=historyOrders.length?historyOrders.map(o=>`
      <div class="kds-ticket rounded-2xl border border-slate-700 bg-slate-900 p-4 space-y-3" data-status="${esc(o.status)}">
        <div class="flex justify-between gap-3"><div><span class="text-xs text-amber-400">${esc(o.id)}</span><h3 class="text-lg font-bold">Table ${esc(String(o.table).padStart(2,'0'))}</h3></div><b class="kds-status" data-status="${esc(o.status)}">${esc(o.status)}</b></div>
        <div class="text-xs text-slate-400"><p>Customer: ${esc(String(o.name??'').trim()||'Guest')} (${esc(o.phone||'N/A')})</p><p>Payment: ${esc(o.payment)} at Counter</p><p>${esc(new Date(o.createdAt).toLocaleString())}</p></div>
        <div class="bg-slate-950 p-3 rounded-xl space-y-1">${(Array.isArray(o.items)?o.items:[]).filter(i=>i && typeof i==='object').map(i=>`<div class="flex justify-between gap-2 text-sm"><span>${esc(i.quantity)} × ${esc(i.title)}</span><span>Rs. ${money(Number(i.price)*Number(i.quantity))}</span></div>`).join('')}</div>
        ${renderBill(o)}<div class="text-xs text-slate-400">Archived · read-only</div>
      </div>`).join(''):'<p class="col-span-full text-slate-400 py-12 text-center">No archived orders found.</p>';
    return;
  }
  const active=orders.filter(o=>!['Served','Cancelled'].includes(o.status));
  const total=orders.filter(o=>o.status!=='Cancelled').reduce((n,o)=>n+Number(o.total),0);
  el('kitchen-stats').textContent='Unarchived orders: '+orders.length+' | Active: '+active.length+' | Order value: Rs. '+money(total)+' (not verified payments)';
  el('kitchen-list').innerHTML=orders.length?orders.map(o=>`
    <div class="kds-ticket rounded-2xl border border-slate-700 bg-slate-900 p-4 space-y-3" data-status="${esc(o.status)}">
      <div class="flex justify-between gap-3"><div><span class="text-xs text-amber-400">${esc(o.id)}</span><h3 class="text-lg font-bold">Table ${esc(String(o.table).padStart(2,'0'))}</h3></div><b class="kds-status" data-status="${esc(o.status)}">${esc(o.status)}</b></div>
      <div class="text-xs text-slate-400"><p>Customer: ${esc(String(o.name??'').trim()||'Guest')} (${esc(o.phone||'N/A')})</p><p>Payment: ${esc(o.payment)} at Counter</p><p>${esc(new Date(o.createdAt).toLocaleString())}</p></div>
      <div class="bg-slate-950 p-3 rounded-xl space-y-1">${(Array.isArray(o.items)?o.items:[]).filter(i=>i && typeof i === "object").map(i=>`<div class="flex justify-between gap-2 text-sm"><span>${esc(i.quantity)} × ${esc(i.title)}</span><span>Rs. ${money(Number(i.price)*Number(i.quantity))}</span></div>`).join('')}</div>
      ${renderBill(o)}<div class="flex justify-end items-center">
      <select aria-label="Order status" data-order="${esc(o.id)}" class="admin-input text-xs !w-auto">${[o.status,...allowedNext(o.status)].map(s=>`<option ${s===o.status?'selected':''}>${esc(s)}</option>`).join('')}</select></div>
    </div>`).join(''):'<p class="col-span-full text-slate-400 py-12 text-center">No unarchived orders. Waiting for customers…</p>';
}
async function refreshOrders(recovery=false){
  if(!signedIn || !kitchenRestaurantId || (paused && recovery!==true))return false;
  if(!navigator.onLine){pauseKitchen();return false;}
  const epoch=generation, ticket=++request;
  const view=kitchenView, restaurantId=kitchenRestaurantId;
  const query=archived=>db.from('orders').select('*').eq('restaurant_id',restaurantId).eq('archived',archived).order('createdAt',{ascending:false}).abortSignal(AbortSignal.timeout(8000));
  const [active,history]=await Promise.all([query(false),view==='history'?query(true):Promise.resolve(null)]);
  if(epoch!==generation || ticket!==request || view!==kitchenView)return;
  if(active.error){pauseKitchen();return false;}
  orders=(active.data||[]).map(row=>{
    const saving=statusUpdates.get(row.id);
    return saving && row.status===saving.expected ? {...row,status:saving.status} : row;
  });pendingKnown=true;syncAlarm();
  if(view==='history'){
    if(epoch!==generation || ticket!==request || view!==kitchenView)return;
    if(history.error){pauseKitchen();return false;}
    historyOrders=history.data||[];
  }
  renderKitchenIfChanged();updateControls();return true;
}
async function changeOrderStatus(id,status){
  if(paused||!navigator.onLine||!signedIn||!kitchenRestaurantId||kitchenView!=='active'||statusUpdates.has(id))return;
  const order=orders.find(o=>o.id===id);
  if(!order||order.archived||!allowedNext(order.status).includes(status)){renderKitchen();updateControls();return;}
  const expected=order.status, restaurantId=kitchenRestaurantId, epoch=generation;
  statusUpdates.set(id,{expected,status});
  order.status=status;
  syncAlarm();
  renderedOrderKey=null;
  let saved=false;
  try{
    renderKitchenIfChanged();updateControls();
    const {data,error}=await db.from('orders').update({status}).eq('id',id).eq('restaurant_id',restaurantId).eq('status',expected).eq('archived',false).select('id').abortSignal(AbortSignal.timeout(8000));
    if(epoch!==generation)return;
    saved=!error && !!data?.length;
    if(!saved)message('Status not confirmed. Refreshing… '+(error?.message||'Order may have changed.'));
  }catch(error){
    if(epoch===generation)message('Status confirmation unavailable. Refreshing…');
  }finally{
    if(epoch===generation){
      statusUpdates.delete(id);
      // Discard reads started before this write settled.
      ++request;
      const current=orders.find(o=>o.id===id);
      if(!saved && current?.status===status)current.status=expected;
      syncAlarm();renderKitchenIfChanged();updateControls();
      scheduleLiveRefresh();
    }
  }
}
async function clearOrders(){
  if(paused||!navigator.onLine||!signedIn || !kitchenRestaurantId || kitchenView!=='active')return;
  if(!confirm('Archive all Served and Cancelled orders? They stay in the database.'))return;
  const {error}=await db.from('orders').update({archived:true}).eq('restaurant_id',kitchenRestaurantId).in('status',['Served','Cancelled']).eq('archived',false);
  if(error)message('Archive failed: '+error.message);
  await refreshOrders();
}
el('tab-active').addEventListener('click',()=>switchKitchenView('active'));
el('tab-history').addEventListener('click',()=>switchKitchenView('history'));
el('kitchen-list').addEventListener('change',async event=>{
  if(!event.target.matches('select[data-order]'))return;
  event.target.disabled=true;
  try{await changeOrderStatus(event.target.dataset.order,event.target.value);}
  catch(error){message(error.message);await refreshOrders();}
  finally{event.target.disabled=paused||!signedIn;}
});
let currentKitchenUser=null;
let paused=false, recovering=false, networkEpoch=0;
function updateControls(){
  if(el('table-grid')&&!el('table-panel').hidden)renderTables();
  el('archive-finished').disabled=paused||!signedIn;
  el('kitchen-list').querySelectorAll('select').forEach(x=>x.disabled=paused||!signedIn||statusUpdates.has(x.dataset.order));
  el('sound-test').disabled=paused||!signedIn;
  el('sound-toggle').disabled=paused||!signedIn;
}
function pauseKitchen(){
  if(!signedIn)return;
  if(!paused){paused=true;networkEpoch++;request++;}
  stopAlarm();updateControls();
  message('Offline or connection interrupted · last loaded orders are read-only · reconnecting automatically…');
}
async function recoverKitchen(){
  if(!signedIn||recovering||!navigator.onLine)return;
  recovering=true;
  const epoch=generation, net=networkEpoch;
  try{
    if(!await checkKitchenAccess()||epoch!==generation||net!==networkEpoch||!navigator.onLine)return;
    if(paused){
      const ok=await refreshOrders(true);
      if(!ok||epoch!==generation||net!==networkEpoch||!navigator.onLine)return;
      if(!await checkKitchenAccess()||epoch!==generation||net!==networkEpoch||!navigator.onLine)return;
      paused=false;updateControls();syncAlarm();message('Connection restored · orders synchronized');
    }
  }finally{recovering=false;}
}
let brandingChecked=0, brandingBusy=null;
function clearKitchenBranding(){
  document.body.classList.remove('restaurant-themed');
  for(const key of ['primary','secondary','bg','card','text','price','button'])document.body.style.removeProperty('--restaurant-'+key);
  brandingChecked=0;brandingBusy=null;
  el('kitchen-name').textContent='Live Kitchen Display System';
  const logo=el('kitchen-logo');logo.hidden=true;logo.removeAttribute('src');
  document.title='Live Kitchen Display System (KDS)';
}
async function refreshKitchenBranding(){
  if(!signedIn||!kitchenRestaurantId||brandingBusy||Date.now()-brandingChecked<15000)return;
  const epoch=generation,rid=kitchenRestaurantId,ticket={};brandingBusy=ticket;
  try{
    const {data,error}=await db.from('restaurants').select('name,logo_url,primary_color,secondary_color,background_color,card_color,text_color,price_color,button_text_color').eq('id',rid).maybeSingle().abortSignal(AbortSignal.timeout(8000));
    if(epoch!==generation||rid!==kitchenRestaurantId||error||!data)return;
    const palette={primary:'primary_color',secondary:'secondary_color',bg:'background_color',card:'card_color',text:'text_color',price:'price_color',button:'button_text_color'};
    for(const [key,field] of Object.entries(palette)){
      const value=data[field];if(/^#[0-9a-f]{6}$/i.test(value||''))document.body.style.setProperty('--restaurant-'+key,value);
      else document.body.style.removeProperty('--restaurant-'+key);
    }
    document.body.classList.add('restaurant-themed');
    const name=data.name||'Restaurant';el('kitchen-name').textContent=name;
    document.title=name+' | Kitchen';
    const logo=el('kitchen-logo');let url='';
    try{const u=new URL(data.logo_url);if(u.protocol==='https:')url=u.href;}catch{}
    if(url){if(logo.getAttribute('src')!==url){logo.hidden=true;logo.onload=()=>{if(epoch===generation&&logo.getAttribute('src')===url)logo.hidden=false;};logo.onerror=()=>{logo.hidden=true;};logo.src=url;}}
    else{logo.hidden=true;logo.removeAttribute('src');}
    brandingChecked=Date.now();finishKitchenStartup();
  }catch{}finally{if(brandingBusy===ticket)brandingBusy=null;}
}
let accessCheck=null, forcedReason='', revoking=false;
async function revokeKitchen(reason){
  if(revoking)return;
  revoking=true;forcedReason=reason;
  await sessionChanged(null);
  const button=el('login').querySelector('button[type=submit]');button.disabled=true;
  try{
    const {error}=await db.auth.signOut({scope:'local'});
    if(error)throw error;
  }catch(e){message(reason+' Sign out could not finish; reconnect and reload.');return;}
  finally{revoking=false;button.disabled=false;}
  message(reason);
}
async function checkKitchenAccess(){
  if(!signedIn||revoking)return false;
  if(!navigator.onLine){pauseKitchen();return false;}
  const epoch=generation, user=currentKitchenUser, restaurant=kitchenRestaurantId;
  if(accessCheck?.epoch===epoch)return accessCheck.promise;
  const promise=(async()=>{
    try{
      const {data,error}=await db.from('kitchen_staff').select('restaurant_id,is_active').eq('user_id',user).maybeSingle().abortSignal(AbortSignal.timeout(8000));
      if(epoch!==generation)return false;
      if(error)throw error;
      if(!data||data.is_active!==true||data.restaurant_id!==restaurant){await revokeKitchen('Kitchen access disabled or changed. Contact your administrator.');return false;}
      void refreshKitchenBranding();
      return true;
    }catch(e){if(epoch===generation)pauseKitchen();return false;}
  })();
  accessCheck={epoch,promise};
  try{return await promise;}finally{if(accessCheck?.promise===promise)accessCheck=null;}
}
async function sessionChanged(session){
  if(session && revoking)return;
  if(session && signedIn && currentKitchenUser===session.user.id)return;
  currentKitchenUser=session?.user.id||null;
  const epoch=++generation;
  clearTimeout(liveRefreshTimer);renderedOrderKey=null;statusUpdates.clear();
  clearKitchenBranding();
  resetTables();
  signedIn=false;paused=false;networkEpoch++;updateControls();
  waiterCalls=[];waiterPanel.hidden=true;waiterPanel.replaceChildren();soundEnabled=false;pendingKnown=false;stopAlarm();syncAlarm();
  kitchenRestaurantId = null;
  if(channel){db.removeChannel(channel);channel=null;}
  orders=[];historyOrders=[];el('kitchen-list').replaceChildren();el('kitchen-stats').textContent='';
  el('login').classList.toggle('hidden',!!session);
  el('logout').classList.toggle('hidden',!session);
  if(!session){message(forcedReason||'Sign in with an authorized kitchen account.');finishKitchenStartup();return;}
  const {data,error}=await db.from('kitchen_staff').select('user_id, restaurant_id, is_active').eq('user_id',session.user.id).maybeSingle();
  if(epoch!==generation)return;
  if(error){message('Connection unavailable · retrying account verification…');setTimeout(()=>{if(epoch===generation)sessionChanged(session).catch(e=>message(e.message));},5000);return;}
  if(!data){await revokeKitchen('Kitchen access could not be verified. Contact your administrator.');return;}
  if(data.is_active!==true){await revokeKitchen('Kitchen account disabled. Contact your administrator.');return;}
  if(!data.restaurant_id){await revokeKitchen('No restaurant assigned to this kitchen account.');return;}
  kitchenRestaurantId=data.restaurant_id;
  signedIn=true;void loadWaiters();updateControls();void refreshKitchenBranding();void loadTables();syncAlarm();message('Connecting live orders…');
  channel=db.channel('kitchen-orders').on('postgres_changes',
    {event:'*',schema:'public',table:'orders',filter:'restaurant_id=eq.'+kitchenRestaurantId},()=>{if(epoch===generation)scheduleLiveRefresh();})
    .on('postgres_changes',{event:'*',schema:'public',table:'waiter_calls',filter:'restaurant_id=eq.'+kitchenRestaurantId},()=>{if(epoch===generation)void loadWaiters();})
    .subscribe(status=>{
      if(epoch!==generation)return;
      if(status==='SUBSCRIBED'){void loadWaiters();if(paused){recoverKitchen().catch(()=>pauseKitchen());return;}message('Live connected · auto refresh backup every 15 seconds');refreshOrders().catch(()=>pauseKitchen());}
      else if(['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(status))
        message('Live connection interrupted · retrying with 15-second refresh backup');
    });
  await refreshOrders();
}
el('login').addEventListener('submit',async event=>{
  event.preventDefault();
  const button=event.target.querySelector('button[type=submit]');button.disabled=true;
  try{
    forcedReason='';
    const identifier=el('email').value.trim();
    const username=identifier.toLowerCase();
    if(!identifier.includes('@')&&!/^[a-z0-9_]{3,30}$/.test(username))throw Error('Enter a valid username or email.');
    const email=identifier.includes('@')?identifier:username+'@kitchen.nosh-webar.invalid';
    const {error}=await db.auth.signInWithPassword({email,password:el('password').value});
    if(error)throw error;
    el('password').value='';el('password').type='password';el('toggle-password').textContent='Show';el('toggle-password').setAttribute('aria-pressed','false');
  }catch(error){message('Sign in failed: '+error.message);}
  finally{button.disabled=false;}
});
el('toggle-password').onclick=()=>{const field=el('password');const show=field.type==='password';field.type=show?'text':'password';el('toggle-password').textContent=show?'Hide':'Show';el('toggle-password').setAttribute('aria-pressed',String(show));};
el('logout').onclick=async()=>{
  const {error}=await db.auth.signOut();
  if(error)message('Sign out failed: '+error.message);
};

let tableEnabled=false, tableBusy=false, tableTicket=0, tableRows=[], tablePins=new Map();
function resetTables(){
 ++tableTicket;tableEnabled=false;tableBusy=false;tableRows=[];tablePins.clear();
 if(!el('tab-tables'))return;
 if(kitchenView==='tables')switchKitchenView('active');el('tab-tables').hidden=true;el('tab-tables').setAttribute('aria-selected','false');el('table-panel').hidden=true;el('table-grid').replaceChildren();el('table-status').textContent='';
}
function renderTables(){
 if(!el('table-grid'))return;
 const grid=el('table-grid');grid.replaceChildren();
 const blocked=paused||!signedIn||!navigator.onLine||tableBusy;
 for(const t of tableRows){
 const card=document.createElement('div');card.className='rounded-xl border border-slate-700 bg-slate-950 p-3 space-y-2';
 const heading=document.createElement('h3');heading.className='font-bold';heading.textContent='Table '+String(t.table_number).padStart(2,'0');card.append(heading);
 const status=document.createElement('p');status.className='text-sm text-slate-300';status.textContent=t.session_id?(t.expires_at?'Open until '+new Date(t.expires_at).toLocaleTimeString():'Open until closed'):'Available';card.append(status);
 const pin=document.createElement('p');pin.className='text-xl font-bold text-amber-400';pin.textContent=t.session_id?(tablePins.get(t.session_id)||'PIN not retained'):'—';card.append(pin);
 for(const action of t.session_id?['regenerate','close']:['open']){
 const button=document.createElement('button');button.type='button';button.className='bg-slate-700 rounded-lg px-3 py-2 mr-2 text-sm';button.textContent=({open:'Open table',close:'Close table',regenerate:'Regenerate PIN'})[action];button.disabled=blocked;button.onclick=()=>changeTable(t,action);card.append(button);
 }grid.append(card);
 }
 el('table-refresh').disabled=blocked;
}
async function loadTables(){
 if(!el('tab-tables')||!signedIn||paused||!navigator.onLine||tableBusy)return;
 const epoch=generation,ticket=++tableTicket,rid=kitchenRestaurantId;
 try{
 const {data,error}=await db.rpc('kitchen_table_management',{p_restaurant_id:rid,p_action:'list'}).abortSignal(AbortSignal.timeout(8000));
 if(epoch!==generation||ticket!==tableTicket)return;
 if(error)throw error;
 if(!data?.enabled){resetTables();return;}
 tableEnabled=true;tableRows=Array.isArray(data.tables)?data.tables:[];
 const ids=new Set(tableRows.map(t=>t.session_id));for(const id of tablePins.keys())if(!ids.has(id))tablePins.delete(id);
 el('tab-tables').hidden=false;
 el('table-status').textContent=tableRows.filter(t=>t.session_id).length+' open / '+tableRows.length+' tables';
 renderTables();
 }catch(e){if(epoch===generation&&ticket===tableTicket){resetTables();}}
}
async function changeTable(t,action){
 if(!tableEnabled||tableBusy||paused||!signedIn||!navigator.onLine)return;
 if(action!=='open'&&!confirm(action==='close'?'Close this table session?':'Replace PIN and invalidate the previous session?'))return;
 const epoch=generation,rid=kitchenRestaurantId;tableBusy=true;++tableTicket;renderTables();
 try{
 const {data,error}=await db.rpc('kitchen_table_management',{p_restaurant_id:rid,p_action:action,p_table:t.table_number,p_session_id:t.session_id||null}).abortSignal(AbortSignal.timeout(8000));
 if(epoch!==generation)return;if(error)throw error;
 if(data?.pin&&data?.session_id)tablePins.set(data.session_id,data.pin);
 }catch(e){if(epoch===generation)alert('Table action failed or response lost. Refresh before retrying: '+e.message);}
 finally{if(epoch===generation){tableBusy=false;await loadTables();}}
}
if(el('tab-tables')){
 el('tab-tables').onclick=()=>switchKitchenView('tables');
 el('table-refresh').onclick=()=>void loadTables();
 setInterval(()=>void loadTables(),15000);
}

try{
  db=window.createNoshClient(true);
  db.auth.onAuthStateChange((event,session)=>{
    if(['INITIAL_SESSION','SIGNED_IN','SIGNED_OUT'].includes(event))
      setTimeout(()=>sessionChanged(session).catch(e=>message(e.message)),0);
  });
  setInterval(()=>recoverKitchen().catch(()=>pauseKitchen()),5000);
  setInterval(()=>void loadWaiters(),15000);
  setInterval(()=>refreshOrders().catch(e=>message(e.message)),15000);
  window.addEventListener('online',()=>recoverKitchen().catch(()=>pauseKitchen()));
  window.addEventListener('offline',()=>{networkEpoch++;pauseKitchen();});
  document.addEventListener('visibilitychange',async()=>{if(!document.hidden){await recoverKitchen();if(!paused)await refreshOrders();}});
}catch(error){message(error.message);}