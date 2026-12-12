import renderFeed from './feed.mjs';

const root=document.querySelector('#instalab-root'), panel=document.querySelector('#panel');
const VERSION='instalab-jatos-v1', PROTOCOL='feed30-memory60-balanced-v1';
const events=[], ids=new Set();
let config, participant, session, phase='consent', demographics={}, consentAt, feed=[], plan=[], catalogById=new Map(), cleanup, cursor=0, acknowledged=0, sending=null, timer=null, busy=false, completed=false;
const uuid=()=>crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), x=>x.toString(16).padStart(2,'0')).join('');
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shuffle=a=>{a=[...a];for(let i=a.length-1;i>0;i--){const j=Math.floor(crypto.getRandomValues(new Uint32Array(1))[0]/4294967296*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;};
function reserve(records){
  const old=[], fresh=[];
  for(const kind of ['real','gan','transformer'])for(const gender of ['F','M']){
    const pool=shuffle(records.filter(r=>r.source_type===kind&&r.gender===gender));
    if(pool.length<10)throw Error('Stimoli insufficienti');
    old.push(...pool.slice(0,5));fresh.push(...pool.slice(5,10));
  }
  if(new Set([...old,...fresh].map(r=>r.id)).size!==60)throw Error('Stimoli duplicati');
  return {feed:shuffle(old),plan:shuffle([...old.map(r=>({post_id:r.id,target:'OLD'})),...fresh.map(r=>({post_id:r.id,target:'NEW'}))]).map((t,i)=>({...t,trial_id:'R'+String(i+1).padStart(3,'0') }))};
}
function snapshot(){return {schema_version:1,platform:'JATOS',interface_version:VERSION,protocol_version:PROTOCOL,participant_id:participant,session_id:session,catalog_fingerprint:config.catalog_fingerprint,complete:completed,events:[...events]};}
// Single writer: full, increasing snapshots cannot overwrite newer data with older data.
async function flush(){
  if(sending){await sending;return flush();}
  if(acknowledged===events.length)return;
  const data=snapshot(), count=data.events.length;
  sending=Promise.resolve().then(()=>jatos.submitResultData(JSON.stringify(data))).then(()=>{acknowledged=count;});
  try{await sending;}finally{sending=null;}
  if(acknowledged<events.length)return flush();
}
function checkpoint(){
  if(timer||!consentAt||completed)return;
  timer=setTimeout(()=>{timer=null;flush().catch(()=>{/* retained in memory, next checkpoint or explicit retry */});},3000);
}
function record(type, details={}, post=null, raw={}){
  const event_id=raw.event_id||uuid();if(ids.has(event_id))return;
  ids.add(event_id);
  const meta=post?catalogById.get(post):null;
  const e={...raw,event_id,event_type:type,participant_id:participant,session_id:session,phase,post_id:post,client_ts:raw.client_ts||new Date().toISOString(),recorded_client_ts:new Date().toISOString(),...demographics,
    feed_position:post&&feed.some(r=>r.id===post)?feed.findIndex(r=>r.id===post)+1:'',
    details};
  if(meta)for(const key of ['stimulus_id','filename','source_type','gender','stimulus_type'])e[key]=meta[key];
  events.push(e);checkpoint();return e;
}
function show(html){
  cleanup?.();cleanup=null;root.replaceChildren();root.hidden=true;
  panel.hidden=false;panel.innerHTML=html;window.scrollTo(0,0);
}
function button(label,fn){
  const b=document.createElement('button');b.type='button';b.className='primary';b.textContent=label;b.onclick=fn;panel.append(b);return b;
}
async function boundary(next,final=false){
  if(busy)return;busy=true;
  show('<h1>Salvataggio in corso…</h1><p>Non chiudere la pagina.</p>');
  clearTimeout(timer);timer=null;
  try{
    await flush();
    if(final){
      const end=jatos.endStudyWithoutRedirect||jatos.endStudyAjax;
      await end.call(jatos,true,'InstaLab completed');
    }
    busy=false;next();
  }catch(error){
    busy=false;
    show('<h1>Connessione non confermata</h1><p>Le risposte sono ancora disponibili in questa pagina. Non chiuderla. Riprova il salvataggio.</p>');
    button('Riprova il salvataggio',()=>boundary(next,final));
  }
}
function consent(){
  show('<h1>Faces in the Digital Age</h1><p>Immagina di essere sul tuo social preferito, in un normale momento della giornata. Davanti a te compariranno post con fotografie di volti: esplora il feed in modo spontaneo, come faresti fuori da questo esperimento.</p><p>Scorri, soffermati sui post che attirano la tua attenzione e, quando ti viene naturale, usa Like, Dislike, commenti o salvataggi. Se un post non ti interessa, passa oltre senza interagire. Non esiste un numero di interazioni richiesto.</p><p>Esplora il feed fino in fondo. Se alcuni volti sono passati troppo velocemente, rivedili prima di premere Continua.</p><p>La partecipazione è volontaria. Puoi interrompere in qualsiasi momento chiudendo la pagina.</p><details><summary>Informativa e consenso alla partecipazione</summary><div class="notice">'+esc(config.consent)+'</div></details><details><summary>Informativa sul trattamento dei dati personali (GDPR)</summary><div class="notice">'+esc(config.privacy)+'</div></details><label class="check"><input id="consent" type="checkbox"> Ho almeno 18 anni, ho letto l’informativa e acconsento volontariamente alla partecipazione allo studio.</label><label class="check"><input id="privacy" type="checkbox"> Dichiaro di aver preso visione dell’informativa sul trattamento dei dati personali.</label>');
  const b=button('Accetto e inizio l’esperimento',()=>{consentAt=new Date().toISOString();demographicPage();});b.disabled=true;
  panel.onchange=()=>{b.disabled=!(document.querySelector('#consent').checked&&document.querySelector('#privacy').checked);};
}
function options(obj){return '<option value="">Seleziona una risposta</option>'+Object.entries(obj).map(([v,l])=>'<option value="'+esc(v)+'">'+esc(l)+'</option>').join('');}
function demographicPage(){
  phase='demographics';show('<h1>Prima di iniziare</h1><p>Indica queste informazioni: saranno associate al tuo codice partecipante.</p><form id="demographics"><label>Genere<select required name="gender">'+options(config.gender_options)+'</select></label><label>Età (anni compiuti)<input required type="number" min="18" step="1" name="age"></label><label>Titolo di studio più alto conseguito<select required name="education">'+options(config.education_options)+'</select></label><p class="muted">Indica un titolo già completato, anche se stai ancora studiando.</p><button class="primary" type="submit">Continua</button></form>');
  panel.onchange=null;
  document.querySelector('#demographics').onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.target),age=Number(f.get('age'));
    if(!Number.isInteger(age)||age<18||!Object.hasOwn(config.gender_options,f.get('gender'))||!Object.hasOwn(config.education_options,f.get('education')))return;
    demographics={participant_gender:f.get('gender'),participant_age:age,participant_education:f.get('education')};
    record('demographics_submitted',{...demographics,consent_accepted_at:consentAt,consent_version:'faces-consent-2026-12-02-v1',privacy_notice_acknowledged:true},null,{event_id:'demographics_submitted'});
    boundary(guide);
  };
}
function guide(){
  phase='feed_guide';show('<h1>Prima di aprire il feed</h1><p>Immagina di aprire il tuo social preferito durante una normale pausa. Per qualche minuto, entra in questa esperienza come se stessi usando davvero un social: naviga in modo spontaneo, senza cercare di comportarti in modo diverso perché partecipi a uno studio.</p><h2>Scorri al tuo ritmo</h2><p>Esplora i post con il tuo ritmo abituale. Fermati sui contenuti che ti interessano e passa oltre quando vuoi.</p><h2>Interagisci liberamente</h2><p>Se normalmente metteresti Like o Dislike, commenteresti o salveresti un post, fallo anche qui. Se non lo faresti, scorri senza reagire: tutte le scelte sono valide.</p><h2>Quando hai finito</h2><p>Esplora il feed al tuo ritmo. Il contatore indica i post già visualizzati; se ne manca qualcuno puoi ritrovarlo con il pulsante dedicato. Alla fine premi <strong>Continua</strong>.</p>');
  button('Ho capito — Apri il feed',startFeed);
}
function display(r,id=r.id,i=0){return {id,image_url:r.asset,username:'profilo.'+String(i+1).padStart(2,'0'),avatar_url:'',caption:'',comments:[],location:'',initial_likes:0,minutes_ago:30,verified:false};}
function mount(data,onEvent){
  cleanup?.();panel.hidden=true;root.hidden=false;
  cleanup=renderFeed({parentElement:document,data:{...data,participant_id:participant,session_id:session},onEvent,onRetry:()=>flush().catch(()=>{})});
}
function startFeed(){
  if(phase!=='feed_guide')return;
  phase='feed';({feed,plan}=reserve(config.records));
  record('session_started',{consent_accepted_at:consentAt,consent_version:'faces-consent-2026-12-02-v1',privacy_notice_acknowledged:true,post_order:feed.map(r=>r.id),recognition_plan:plan,catalog_fingerprint:config.catalog_fingerprint,protocol_version:PROTOCOL,feed_tracking_version:1,feed_interface_version:VERSION,impression_version:3,impression_min_ms:300,stimuli:[...feed,...plan.filter(t=>t.target==='NEW').map(t=>catalogById.get(t.post_id))].map(({asset,...r})=>r)},null,{event_id:'session_started'});
  record('recognition_plan_assigned',{recognition_plan:plan,catalog_fingerprint:config.catalog_fingerprint,protocol_version:PROTOCOL},null,{event_id:'recognition_plan_assigned'});
  mount({phase:'feed',posts:feed.map((r,i)=>display(r,r.id,i)),history:[],missing_post_ids:feed.map(r=>r.id),phase1_ready:false},e=>{
    if(phase!=='feed')return;
    if(e.event_type==='begin_recognition'){
      const seen=new Set(events.filter(v=>v.event_type==='post_impression'&&v.details.impression_version===3&&v.details.visible_duration_ms>=300).map(v=>v.post_id));
      if(!feed.every(r=>seen.has(r.id)))return;
      record(e.event_type,e.details,e.post_id,e);
      queueMicrotask(()=>boundary(memoryIntro));
    }else record(e.event_type,e.details,e.post_id,e);
  });
}
function memoryIntro(){
  phase='recognition_intro';
  show('<h1>Hai già visto questo volto?</h1><p>Ora vedrai alcuni volti del feed precedente insieme a volti nuovi. Per ogni fotografia, indica se ricordi di averla vista nella prima parte.</p><p><strong>OLD — Già visto:</strong> il volto era presente nel feed precedente.</p><p><strong>NEW — Nuovo:</strong> il volto non era presente nel feed precedente.</p><p>Scegli OLD o NEW, poi indica quanto sei sicuro/a della risposta: da 1 (per nulla sicuro/a) a 5 (del tutto sicuro/a). Dopo il giudizio di sicurezza passerai automaticamente al volto successivo. Non verrà mostrato se la risposta è corretta.</p>');
  button('Inizia il riconoscimento',()=>{
    if(phase!=='recognition_intro')return;
    phase='recognition';record('recognition_started',{confidence_scale_version:1},null,{event_id:'recognition_started'});showTrial();
  });
}
function showTrial(){
  const t=plan[cursor];if(!t)return;
  mount({phase:'recognition',posts:[display(catalogById.get(t.post_id),t.trial_id)],history:[],confidence_required:true,trial_number:cursor+1,trial_total:plan.length,preload_images:plan.slice(cursor+1,cursor+3).map(v=>catalogById.get(v.post_id).asset)},e=>{
    if(phase!=='recognition'||e.event_type!=='recognition_response'||e.post_id!==t.trial_id||plan[cursor]!==t)return;
    const d=e.details;
    if(!['OLD','NEW'].includes(d.response)||!Number.isInteger(d.confidence)||d.confidence<1||d.confidence>5||!Number.isFinite(d.response_time_ms)||d.response_time_ms<0||!Number.isFinite(d.confidence_response_time_ms)||d.confidence_response_time_ms<0)return;
    record(e.event_type,{...d,target:t.target,correct:d.response===t.target,recognition_delivery_version:'jatos-local-v1'},t.post_id,{...e,trial_id:t.trial_id});
    cursor++;
    // Advance on the next local frame, never on a server round-trip.
    if(cursor<plan.length)requestAnimationFrame(showTrial);
    else{
      record('recognition_completed',{},null,{event_id:'recognition_completed'});
      completed=true;queueMicrotask(()=>boundary(()=>{phase='complete';show('<h1>Prova completata</h1><p>Grazie per la partecipazione. Tutte le risposte sono state salvate sul server.</p>');},true));
    }
  });
}
async function init(){
  try{
    jatos.httpTimeout=10000;jatos.httpRetry=2;
    session=uuid();participant='P_'+uuid().replaceAll('-','');
    const res=await fetch('./catalog.json',{cache:'no-store'});if(!res.ok)throw Error('catalog');
    config=await res.json();catalogById=new Map(config.records.map(r=>[r.id,r]));
    consent();
  }catch(e){show('<h1>Impossibile caricare lo studio</h1><p>Contatta il ricercatore.</p>');}
}
if(window.jatos)jatos.onLoad(init);else show('<h1>Aprire lo studio da JATOS</h1>');
export {reserve};
