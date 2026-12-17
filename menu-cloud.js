let menuDb = null, menuRequest = 0;
let activeRestaurantId = null;
let lastMenuSignature = null;
let reloadTimer;
let statusRequest = 0;
function menuMessage(text) { document.getElementById('menu-connection').textContent = text; }
async function refreshOrderingStatus() {
  if (!menuDb || !activeRestaurantId) return;
  const ticket = ++statusRequest;
  try {
    const [{data,error}, config] = await Promise.all([
      menuDb.rpc('get_restaurant_ordering_status', {p_restaurant_id:activeRestaurantId}),
      menuDb.from('restaurants').select('table_count,tax_percent,service_charge_percent,cash_enabled,card_enabled,customer_name_required,customer_phone_required,package_code,ar_dish_limit').eq('id',activeRestaurantId).eq('status','active').single()
    ]);
    if (ticket !== statusRequest) return;
    if (error || typeof data !== 'boolean') throw error || Error('Invalid ordering status');
    if(config.error || !config.data) throw config.error || Error('Settings unavailable');
    window.NOSH_PACKAGE = config.data.package_code;
    window.NOSH_AR_LIMIT = config.data.ar_dish_limit;
    applySettings(config.data);
    setOrderingState(data ? 'allowed' : 'blocked');
  } catch (error) {
    if (ticket === statusRequest) { restaurantSettings=null; setOrderingState('checking'); }
  }
}
function paintMenu() {
  if (!categories().includes(currentCategory)) currentCategory = 'All Items';
  cart = cart.flatMap(c => {
    const latest = resolveSize(menuItems.find(i => i.id === c.id), c.size);
    return latest ? [{ ...latest, quantity: c.quantity }] : [];
  });
  renderCategories(); renderMenu(); updateCartUI(); decorateAdvancedMenu();
  if (!menuItems.some(i => i.available)) document.getElementById('menu-container').textContent = menuReady ? 'No dishes available right now.' : 'Loading menu…';
}
async function loadMenu() {
  if (!menuDb || !activeRestaurantId) return;
  const ticket = ++menuRequest;
  const status = refreshOrderingStatus();
  const {data,error} = await menuDb.from('menu_items').select('*').eq('restaurant_id',activeRestaurantId).order('sort_order').order('id');
  await status;
  if (ticket !== menuRequest) return;
  if (error || !Array.isArray(data)) { menuMessage('Menu unavailable · retrying'); return; }
  if (!navigator.onLine) return;
  menuMessage('Menu connected');
  let used=0;
  const visibleData=data.map(i=>{
    const code=window.NOSH_PACKAGE;
    if(code==='legacy')return i;
    const hasModel=Boolean(i.modelUrl||i.usdzUrl||Object.values(i.sizes||{}).some(s=>s?.usdzUrl||s?.modelUrl));
    if(code==='premium'&&hasModel&&used<Number(window.NOSH_AR_LIMIT)){used++;return i;}
    return {...i,modelUrl:null,usdzUrl:null,sizes:Object.fromEntries(Object.entries(i.sizes||{}).map(([k,s])=>[k,{...s,usdzUrl:null,modelUrl:null}]))};
  });
  const signature = JSON.stringify(visibleData);
  if (menuReady && signature === lastMenuSignature) return;
  menuItems = visibleData.map(i => ({...i,price:Number(i.price)}));
  lastMenuSignature = signature;
  menuReady = true; paintMenu();
}
async function startCloud() {
  try {
    menuDb = window.createNoshClient();
    const slug = window.NOSH_RESTAURANT?.slug;
    if (!slug) { window.NOSH_INVALID_RESTAURANT = true; window.dispatchEvent(new Event('nosh-restaurant-invalid')); return; }
    let {data:restaurant,error} = await menuDb.from('restaurants').select('id,name,slug,logo_url,primary_color,secondary_color,background_color,card_color,text_color,price_color,button_text_color,border_color,muted_text_color').eq('slug',slug).eq('status','active').maybeSingle();
    if(!error&&!restaurant){
      const alias=await menuDb.from('restaurant_slug_registry').select('restaurant_id').eq('slug',slug).maybeSingle();
      if(alias.error)throw alias.error;
      if(alias.data){const resolved=await menuDb.from('restaurants').select('id,name,slug,logo_url,primary_color,secondary_color,background_color,card_color,text_color,price_color,button_text_color,border_color,muted_text_color').eq('id',alias.data.restaurant_id).eq('status','active').maybeSingle();restaurant=resolved.data;error=resolved.error;}
    }
    if(!error&&restaurant&&restaurant.slug!==slug){const url=new URL(location.href);url.searchParams.set('restaurant',restaurant.slug);history.replaceState(history.state,'',url.href);window.NOSH_RESTAURANT={slug:restaurant.slug};}
    if (error) throw error;
    if (!restaurant) { window.NOSH_INVALID_RESTAURANT = true; window.dispatchEvent(new Event('nosh-restaurant-invalid')); return; }
    activeRestaurantId = restaurant.id;
    window.NOSH_ACTIVE_RESTAURANT = restaurant;
    window.dispatchEvent(new Event('nosh-restaurant-resolved'));
    const reload = () => { clearTimeout(reloadTimer); reloadTimer=setTimeout(() => { if(navigator.onLine) loadMenu().catch(e => menuMessage(e.message)); },150); };
    menuDb.channel('public-menu-'+activeRestaurantId).on('postgres_changes',{event:'*',schema:'public',table:'menu_items',filter:'restaurant_id=eq.'+activeRestaurantId},reload).subscribe(status => {
      if (status === 'SUBSCRIBED') { menuMessage('Menu connected'); if(menuReady) reload(); }
      else if (['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(status)) menuMessage('Live menu reconnecting');
    });
    await Promise.all([loadMenu(),loadPublishedDesign()]);
    setInterval(()=>{if(!document.hidden){reload();void loadPublishedDesign();}},15000);
    window.addEventListener('online',reload);
    window.addEventListener('offline',()=>{ ++statusRequest; ++menuRequest; restaurantSettings=null; setOrderingState('checking'); menuMessage('Offline · reconnect before ordering'); });
    document.addEventListener('visibilitychange',()=>{if(!document.hidden) reload();});
  } catch(error) { menuMessage(error.message); setOrderingState('checking'); }
}

async function loadPublishedDesign(){
 try{
 const {data,error}=await menuDb.from('restaurant_published_designs').select('settings').eq('restaurant_id',activeRestaurantId).maybeSingle();
 if(error)return;
 const s=data?.settings||{}, root=document.getElementById('menu-container');
 if(!root)return;
 const layouts=['Grid','List','Luxury','Fast Food','Café','Full Image'];
 let style=document.getElementById('armenu-published-design');
 if(!layouts.includes(s.layout)&&s.layout!=='Original'){style?.remove();window.armenuAdvancedDesign=null;decorateAdvancedMenu();document.getElementById('armenu-design-hero')?.remove();root.removeAttribute('data-design-layout');return;}
 if(!style){style=document.createElement('style');style.id='armenu-published-design';document.head.append(style);}
 const num=(v,min,max,d)=>Number.isFinite(Number(v))?Math.min(max,Math.max(min,Number(v))):d;
 const font=['Inter','Arial','Georgia'].includes(s.font)?s.font:'inherit';
 const weight=['400','500','600','700'].includes(s.weight)?s.weight:'400';
 const layout=s.layout;
 const ratio=['1','1.6'].includes(s.ratio)?s.ratio:null;
 const align=['left','center','right'].includes(s.align)?s.align:'left';
 root.dataset.designLayout=layout;
 const grid=s.arrangement!=='horizontal'&&['Grid','Fast Food'].includes(layout);
 const vertical=s.arrangement==='vertical'||(s.arrangement!=='horizontal'&&(grid||['Luxury','Café','Full Image'].includes(layout))); const color=(k)=>/^#[0-9a-f]{6}$/i.test(s[k]||'')?s[k]:null;const custom=s.palette==='custom';const rule=(k,prop)=>custom&&color(k)?prop+':'+color(k)+'!important;':'';let hero=document.getElementById('armenu-design-hero');if(s.hero==='food'){const img=root.querySelector('[data-dish-card] img');let banner=img?.src;try{const u=new URL(s.bannerurl);if(u.protocol==='https:')banner=u.href;}catch{}if(banner){if(!hero){hero=document.createElement('img');hero.id='armenu-design-hero';hero.alt='Menu highlight';root.before(hero);}hero.src=banner;hero.style.cssText='width:100%;aspect-ratio:2;object-fit:cover;border-radius:12px;margin-bottom:12px';}}else hero?.remove();
 window.armenuAdvancedDesign=s;decorateAdvancedMenu();
 style.textContent=`
 body:has(#menu-container[data-design-layout]){ ${rule('bg','background-color')}${rule('fg','color')} }
 #menu-container[data-design-layout]{${rule('bg','background-color')}${rule('fg','color')}}
 #menu-container[data-design-layout] [data-dish-card]{${rule('cardbg','background-color')}${rule('fg','color')}${rule('outline','border-color')}}
 #menu-container[data-design-layout] [data-dish-card] h3,#menu-container[data-design-layout] [data-dish-card] p{${rule('fg','color')}}
 #menu-container[data-design-layout] [data-dish-price]{${rule('pricecolor','color')}}
 #menu-container[data-design-layout] [data-dish-card] button{${rule('accent','background-color')}${rule('accenttext','color')}}
 #menu-container[data-design-layout] {font-family:${font};${grid?'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:'+num(s.spacing,4,24,12)+'px;':''}}
 #menu-container[data-design-layout] > [data-dish-card]:only-child{grid-column:1/-1}
 #menu-container[data-design-layout] > [data-dish-card]{margin-top:0!important}
 #menu-container[data-design-layout] [data-dish-card] > div:last-child > div:last-child{display:flex;flex-wrap:wrap;gap:6px}
 #menu-container[data-design-layout] [data-dish-card]{margin-bottom:${grid?0:num(s.spacing,4,24,12)}px;padding:${layout==='Luxury'?18:layout==='Fast Food'?8:12}px!important;border-radius:${num(s.radius,0,32,12)}px!important;box-shadow:${s.shadow==='None'?'none':'0 3px 10px #0002'};${vertical?'flex-direction:column!important;':'flex-direction:row!important;'}}
 #menu-container[data-design-layout] [data-dish-card]>div:first-child{${vertical?'width:100%!important;':'width:36%!important;'}${ratio?'aspect-ratio:'+ratio+'!important;':['Full Image','Luxury'].includes(layout)?'aspect-ratio:1.6!important;':layout==='Café'?'aspect-ratio:1.25!important;':''}}
 #menu-container[data-design-layout] [data-dish-card] h3{font-size:${num(s.size,12,22,16)}px!important;font-weight:${weight}!important}
 #menu-container[data-design-layout] [data-dish-card] p{${s.description==='hide'?'display:none!important;':''}}
 body:has(#menu-container[data-design-layout]) #restaurant-brand-name{text-align:${align};}
 body:has(#menu-container[data-design-layout]) #restaurant-brand-icon{align-self:${align==='center'?'center':align==='right'?'flex-end':'flex-start'};}
 body:has(#menu-container[data-design-layout]) #categories-bar button{${s.category==='pill'?'border-radius:999px!important;':''}}
 #menu-container[data-design-layout] [data-dish-card] button{border-radius:${num(s.button,0,30,8)}px!important}
 `;
 }catch(e){console.warn('Design unavailable',e);}
}

function decorateAdvancedMenu(){const s=window.armenuAdvancedDesign||{},bar=document.getElementById('categories-bar'),hero=document.getElementById('armenu-design-hero');document.getElementById('armenu-hero-title')?.remove();if(hero&&s.overlay==='over'&&s.hero==='food'){const title=document.createElement('div');title.id='armenu-hero-title';title.textContent=document.getElementById('restaurant-brand-name')?.textContent||'';title.style.cssText='position:relative;margin:-70px 0 12px;padding:12px;background:linear-gradient(transparent,#000b);color:white;font-weight:700;font-size:20px;pointer-events:none';hero.after(title);}const logo=document.getElementById('restaurant-brand-icon');if(logo){logo.style.margin='';logo.style.alignSelf='';if(s.logopos==='center')logo.style.margin='0 auto';}if(!bar)return;let images={};try{const v=JSON.parse(s.catimages||'{}');if(v&&typeof v==='object'&&!Array.isArray(v))images=v;}catch{}bar.querySelectorAll('[data-design-category-image]').forEach(x=>x.remove());bar.style.display='';bar.style.gridTemplateColumns='';for(const b of bar.querySelectorAll('button')){b.style.display='';b.style.whiteSpace='';b.style.gridColumn='';}if(s.tiles!=='images')return;bar.style.display='grid';bar.style.gridTemplateColumns='repeat(2,minmax(0,1fr))';Array.from(bar.querySelectorAll('button')).forEach((b,i)=>{const cat=categories()[i],item=menuItems.find(x=>x.available&&(cat==='All Items'||x.category===cat));b.style.display='block';b.style.whiteSpace='normal';if(cat==='All Items'){b.style.gridColumn='1/-1';return;}try{const u=new URL(Object.hasOwn(images,cat)?images[cat]:item?.image);if(u.protocol!=='https:')return;const img=document.createElement('img');img.dataset.designCategoryImage='1';img.src=u.href;img.alt='';img.style.cssText='width:100%;height:76px;object-fit:cover;border-radius:8px;margin-bottom:6px';b.prepend(img);}catch{}});}
