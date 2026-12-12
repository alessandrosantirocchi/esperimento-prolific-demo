// Timing is independent of rendering: the same tracker survives component reruns.
const FEED_TRACKING_VERSION = 1;
const FEED_IMPRESSION_VERSION = 3;
const FEED_IMPRESSION_MIN_MS = 300;
const FEED_IMPRESSION_THRESHOLD = 0.6;
const feedEventId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// A shared queue survives component reruns and blocked sessionStorage.
// Only IDs explicitly acknowledged by the server can be removed.
function feedOutbox(session, history) {
  const key = `instalab-outbox:${session}`;
  const queues = globalThis.__instalabOutboxes ||= new Map();
  let queue = queues.get(session);
  if (!queue) {
    let saved = [];
    try {saved = JSON.parse(sessionStorage.getItem(key) || '[]');} catch (_) {}
    queue = {pending: Array.isArray(saved) ? saved.filter(e=>e?.event_id) : [], acknowledged:new Set()};
    queues.set(session, queue);
  }
  for(const event of history) if(event?.event_id) queue.acknowledged.add(event.event_id);
  queue.pending = queue.pending.filter(e => !queue.acknowledged.has(e.event_id));
  const persist = () => {try {
    if(queue.pending.length) sessionStorage.setItem(key, JSON.stringify(queue.pending));
    else sessionStorage.removeItem(key);
  } catch (_) { /* Keep the shared in-memory queue if browser storage is blocked. */ }};
  persist();
  return {
    get pending() {return queue.pending;},
    push(event) {
      if(!queue.acknowledged.has(event.event_id) && !queue.pending.some(e=>e.event_id===event.event_id)) {
        queue.pending.push(event);persist();
      }
    }
  };
}

function feedVisibleBox(image) {
  if (!image.isConnected || image.dataset.decoded !== 'true' || !image.naturalWidth) return null;
  const rect = image.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const viewport = window.visualViewport;
  let left = Math.max(rect.left, viewport?.offsetLeft || 0);
  let top = Math.max(rect.top, viewport?.offsetTop || 0);
  let right = Math.min(rect.right, (viewport?.offsetLeft || 0) + (viewport?.width || innerWidth));
  let bottom = Math.min(rect.bottom, (viewport?.offsetTop || 0) + (viewport?.height || innerHeight));
  if (right <= left || bottom <= top) return null;
  // Include clipping by Streamlit's scrolling container, crossing shadow roots.
  for (let node = image; node; node = node.parentElement || node.getRootNode()?.host) {
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || style.display === 'none') return null;
    const box = node.getBoundingClientRect();
    if (node !== image && /auto|scroll|hidden|clip/.test(style.overflowX)) {
      left = Math.max(left, box.left);right = Math.min(right, box.right);
    }
    if (node !== image && /auto|scroll|hidden|clip/.test(style.overflowY)) {
      top = Math.max(top, box.top);bottom = Math.min(bottom, box.bottom);
    }
  }
  return {width: Math.max(0, right-left), height: Math.max(0, bottom-top),
    imageWidth: rect.width, imageHeight: rect.height,
    viewportWidth: viewport?.width || innerWidth, viewportHeight: viewport?.height || innerHeight};
}

function feedVisibleRatio(image) {
  const box = feedVisibleBox(image);
  return box ? box.width * box.height / (box.imageWidth * box.imageHeight) : 0;
}

function qualifiesFeedImpression(box) {
  return !!box && box.height >= FEED_IMPRESSION_THRESHOLD * Math.min(box.imageHeight, box.viewportHeight)
    && box.width >= FEED_IMPRESSION_THRESHOLD * Math.min(box.imageWidth, box.viewportWidth);
}

// Track consecutive qualifying samples; long unobserved gaps cannot count.
function feedImpressionCandidate(previous, now) {
  return previous && now >= previous.last && now - previous.last <= 250
    ? {start: previous.start, last: now} : {start: now, last: now};
}

function createFeedTracker(history) {
  const active = new Map(), indices = new Map();
  for (const e of history) if (e.event_type === 'feed_view') {
    indices.set(e.post_id, Math.max(indices.get(e.post_id) || 0, e.details?.exposure_index || 0));
  }
  let root, images, eligibilityImages, emit, observer, interval, gateInterval, frame, rendering = false;
  const candidates = new Map();
  const qualified = new Set(history.filter(e => e.event_type === 'post_impression' &&
    e.details?.impression_version === FEED_IMPRESSION_VERSION &&
    e.details?.visible_duration_ms >= FEED_IMPRESSION_MIN_MS).map(e => e.post_id));
  const updateGate = () => {
    if (finalized || rendering) return;
    if (!root?.isConnected || document.hidden || !focused || !document.hasFocus()) {candidates.clear();return;}
    const now = performance.now(), visible = new Set();
    for (const image of eligibilityImages()) {
      const id = image.closest('article[data-post]')?.dataset.post;
      if (!id || qualified.has(id)) continue;
      const box = feedVisibleBox(image);
      if (!qualifiesFeedImpression(box)) continue;
      visible.add(id);
      const candidate = feedImpressionCandidate(candidates.get(id), now);
      candidates.set(id, candidate);
      if (now - candidate.start >= FEED_IMPRESSION_MIN_MS) {
        qualified.add(id);candidates.delete(id);
        emit('post_impression', id, {impression_version:FEED_IMPRESSION_VERSION,
          threshold:FEED_IMPRESSION_THRESHOLD, visibility_basis:'image_or_viewport',
          visible_duration_ms:Math.floor(now-candidate.start), visible_height_px:Math.round(box.height)});
      }
    }
    for (const id of candidates.keys()) if (!visible.has(id)) candidates.delete(id);
  };
  const firstSeen = new Map();
  const scroll = {distance_px:0, active_ms:0, reversals:0, sample_count:0,
                  last_position:null, last_time:null, last_direction:0, target:null};
  let deviceRecorded = history.some(e => e.event_type === 'feed_device');
  let lastScrollReport = 0;
  const scrollTarget = target => {
    if (target === document || target === window || target === document.body ||
        target === document.documentElement) return document.scrollingElement;
    if (target instanceof Element && target.scrollHeight > target.clientHeight + 1) return target;
    return document.scrollingElement;
  };
  const measureScroll = event => {
    if (document.hidden || !document.hasFocus() || !root?.isConnected) return;
    const target = scrollTarget(event.target);
    // Traverse shadow-host boundaries, as Streamlit v2 renders in a shadow root.
    let ancestor = root, belongsToFeed = false;
    while (ancestor) {
      if (ancestor === target) {belongsToFeed = true;break;}
      ancestor = ancestor.parentElement || ancestor.getRootNode()?.host || null;
    }
    if (!target || (!root.contains(target) && !belongsToFeed)) return;
    const pos = target.scrollTop, now = performance.now();
    if (scroll.last_position !== null && scroll.target === target) {
      const delta = pos - scroll.last_position, dt = now-scroll.last_time;
      if (dt > 0 && dt < 1200 && Math.abs(delta) >= 4 && Math.abs(delta) <= 1500) {
        const direction = Math.sign(delta);
        if (scroll.last_direction && direction !== scroll.last_direction) scroll.reversals++;
        scroll.last_direction = direction;
        scroll.distance_px += Math.abs(delta);
        scroll.active_ms += dt;
        scroll.sample_count++;
      }
    } else scroll.last_direction = 0;
    scroll.target = target;scroll.last_position = pos;scroll.last_time = now;
  };
  const reportScroll = () => {
    if (!scroll.sample_count || !emit) return;
    emit('feed_scroll', null, {tracking_version:FEED_TRACKING_VERSION,
      distance_px:Math.round(scroll.distance_px), active_ms:Math.round(scroll.active_ms),
      reversals:scroll.reversals, sample_count:scroll.sample_count,
      speed_px_per_s:scroll.active_ms>0?Math.round(scroll.distance_px/scroll.active_ms*1000*100)/100:0});
  };
  const deviceInfo = () => ({tracking_version:FEED_TRACKING_VERSION,
    device_class: (navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))?'mobile':'desktop',
    viewport_width_px:Math.round(window.visualViewport?.width || innerWidth),
    viewport_height_px:Math.round(window.visualViewport?.height || innerHeight),
    pixel_ratio:Math.round((window.devicePixelRatio || 1)*100)/100,
    touch_capable:navigator.maxTouchPoints>0});

  let focused = document.hasFocus(), attached = false;
  let started = history.some(e => e.event_type === 'feed_tracking_started');
  let finalized = history.some(e => e.event_type === 'feed_tracking_finalized');
  const report = (id, exposure, closed, reason, now = performance.now()) => emit('feed_view', id, {
    tracking_version: FEED_TRACKING_VERSION, exposure_id: exposure.id,
    exposure_index: exposure.index, started_client_ts: exposure.client,
    duration_ms: Math.max(0, Math.round(now-exposure.start)), closed, reason
  });
  const close = (id, reason, now) => {
    const exposure = active.get(id);
    if (!exposure) return;
    active.delete(id);report(id, exposure, true, reason, now);
  };
  const pause = reason => {
    candidates.clear();
    const now = performance.now();
    for (const id of [...active.keys()]) close(id, reason, now);
  };
  const update = () => {
    if (finalized || rendering) return;
    const now = performance.now(), visible = new Set();
    if (root?.isConnected && !document.hidden && focused && document.hasFocus()) {
      for (const image of images()) if (feedVisibleRatio(image) >= 0.75) {
        const id = image.closest('article[data-post]')?.dataset.post;
        if (id) visible.add(id);
      }
    }
    for (const id of [...active.keys()]) if (!visible.has(id)) close(id, 'visibility_or_focus', now);
    for (const id of visible) if (!active.has(id)) {
      const index = (indices.get(id) || 0) + 1;
      indices.set(id, index);
      const exposure = {id: feedEventId(), index, start: now, client: new Date().toISOString()};
      active.set(id, exposure);if (!firstSeen.has(id)) firstSeen.set(id,now);report(id, exposure, false, 'start', now);
    }
  };
  const schedule = () => {if (!frame) frame = requestAnimationFrame(() => {frame = null;update();updateGate();});};
  const blur = () => {focused = false;pause('blur');};
  const focus = () => {focused = true;update();};
  const visibility = () => {if (document.hidden) pause('hidden');else update();};
  const pagehide = () => pause('pagehide');
  const stop = () => {
    clearInterval(interval);clearInterval(gateInterval);cancelAnimationFrame(frame);frame = null;
    observer?.disconnect();
    document.removeEventListener('scroll', schedule, true);
    document.removeEventListener('scroll', measureScroll, true);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('blur', blur);window.removeEventListener('focus', focus);
    window.removeEventListener('pagehide', pagehide);
    window.visualViewport?.removeEventListener('resize', schedule);
    window.visualViewport?.removeEventListener('scroll', schedule);
    attached = false;
  };
  const tracker = {
    connect(nextRoot, getImages, signal, getEligibilityImages = getImages) {
      root = nextRoot;images = getImages;eligibilityImages = getEligibilityImages;emit = signal;
      if (finalized) return;
      if (!started) {started = true;emit('feed_tracking_started', null, {tracking_version: FEED_TRACKING_VERSION});}
      if (!deviceRecorded) {deviceRecorded = true;emit('feed_device',null,deviceInfo());}
      if (!attached) {
        attached = true;focused = document.hasFocus();
        document.addEventListener('scroll', schedule, {capture:true, passive:true});
        document.addEventListener('scroll', measureScroll, {capture:true,passive:true});
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('resize', schedule);
        window.addEventListener('blur', blur);window.addEventListener('focus', focus);
        window.addEventListener('pagehide', pagehide);
        window.visualViewport?.addEventListener('resize', schedule);
        window.visualViewport?.addEventListener('scroll', schedule);
        if (typeof IntersectionObserver !== 'undefined') {
          observer = new IntersectionObserver(schedule, {threshold:[0, 0.75, 1]});
        }
        gateInterval = setInterval(updateGate, 100);
        interval = setInterval(() => {
          update();
          for (const [id, exposure] of active) report(id, exposure, false, 'checkpoint');
          if (scroll.sample_count && performance.now()-lastScrollReport>4000) {reportScroll();lastScrollReport=performance.now();}
          if (!root?.isConnected) {pause('unmount');stop();}
        }, 2000);
      }
    },
    beforeRender() {rendering = true;},
    afterRender() {
      if (finalized) return;
      rendering = false;observer?.disconnect();
      for (const image of images()) observer?.observe(image);
      update();updateGate();
    },
    update,
    interactionLatency(postId) {
      const start = firstSeen.get(postId);
      return start === undefined ? null : Math.max(0,Math.round(performance.now()-start));
    },
    finalize() {
      if (finalized) return;
      update();pause('phase_end');reportScroll();finalized = true;stop();
      emit('feed_tracking_finalized', null, {tracking_version: FEED_TRACKING_VERSION});
    },
    cleanup() {setTimeout(() => {if (!root?.isConnected) {pause('unmount');stop();}}, 0);}
  };
  return tracker;
}

// Social Feed — social feed simulator. Stimuli come from stimuli.csv and images/.
// No real Instagram API, accounts, or external communication.
export default function (component) {
  const { parentElement, data, onEvent, onRetry } = component;
  const root = parentElement.querySelector('#instalab-root');
  if (!root) return;
  const participantId = data?.participant_id || data?.session_id || 'LOCAL_PREVIEW';
  const sessionId = data?.session_id || participantId;
  let sources = data?.image_sources || {};
  if (data?.phase === 'feed') {
    const sessions = window.__instalabFeedAssets ||= new Map();
    const cached = sessions.get(sessionId) || {};
    Object.assign(cached, sources);sessions.set(sessionId, cached);sources = cached;
  }
  const posts = Array.isArray(data?.posts) ? data.posts.map(p=>({...p,image_url:p.image_url || sources[p.image_key] || ''})) : [];
  const stories = Array.isArray(data?.stories) ? data.stories : [];
  const recognition = data?.phase === 'recognition';
  const requiresConfidence = recognition && data?.confidence_required === true;
  root.classList.toggle('feed-mode', !recognition);
  const phaseToken = `${data?.phase || 'feed'}:${recognition ? posts[0]?.id : ''}${requiresConfidence?':confidence-v1':''}`;
  const escape = (v) => String(v ?? '').replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
  const shorten = (n) => new Intl.NumberFormat('it-IT').format(n);
  const ico = (name, filled=false, size=25) => {
    const shapes = {
      home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
      search: '<circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/>',
      compass: '<circle cx="12" cy="12" r="9"/><path d="m15.7 8.3-2.4 5-5 2.4 2.4-5z"/>',
      reels: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 5l4 5M16 5l4 5M10 13l5 3-5 3z"/>',
      message: '<path d="M21 3 3 10l7.5 2.4L13 20l8-17z"/><path d="m10.5 12.4 10.5-9.4"/>',
      heart: '<path d="M20.8 4.6a5.4 5.4 0 0 0-7.7 0L12 5.7l-1.1-1.1a5.4 5.4 0 0 0-7.7 7.7L12 21l8.8-8.7a5.4 5.4 0 0 0 0-7.7z"/>',
      thumb_down: '<path d="M17 3h4v11h-4zM17 13l-5 8h-1a2 2 0 0 1-2-2l1-5H5a2 2 0 0 1-2-2l1-7a2 2 0 0 1 2-2h11z"/>',
      plus: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 7v10M7 12h10"/>',
      menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
      comment: '<path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5 9.4 9.4 0 0 1-4-.9L3 21l1.9-5.5A8.5 8.5 0 1 1 21 11.5z"/>',
      bookmark: '<path d="M5 3.5h14v17L12 16l-7 4.5z"/>',
      more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
      chevron: '<path d="m9 18 6-6-6-6"/>',
      close: '<path d="M18 6 6 18M6 6l12 12"/>',
      check: '<path d="m5 12 4 4L19 6"/>',
      smile: '<circle cx="12" cy="12" r="9"/><path d="M8 14c1 2 7 2 8 0"/><path d="M8 9h.01M16 9h.01"/>',
      grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
      clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      volume: '<path d="M5 10H2v4h3l5 4V6zM14 9a4 4 0 0 1 0 6"/>',
      profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-5 16-5 16 0"/>',
      info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.1"/>',
      arrow: '<path d="M12 19V5m-7 7 7-7 7 7"/>',
    };
    const paint = filled ? 'currentColor' : 'none';
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${paint}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[name] || ''}</svg>`;
  };
  const timeLabel = (m) => m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m/60)} h` : `${Math.floor(m/1440)} g`;
  const history = Array.isArray(data?.history) ? data.history : [];
  const recovered = history;
  const validImpression = e => e.event_type === 'post_impression' && e.details?.impression_version === FEED_IMPRESSION_VERSION && e.details?.visible_duration_ms >= FEED_IMPRESSION_MIN_MS;
  let s = root.__instalab_state;
  const sameState = !!s && s.participantId === participantId && s.sessionId === sessionId && s.phaseToken === phaseToken;
  if (!sameState) {
    s = { participantId, sessionId, phaseToken, tab:'home', overlay:null, overlayPost:null, storyIndex:0, query:'',
          liked:new Set(), disliked:new Set(), saved:new Set(), followed:new Set(), comments:{}, expanded:new Set(),
          events:recovered.slice(), started:Date.now(), seen:new Set(), choice:null, shownAt:null, resetScroll:true,
          choiceRt:null, choiceAt:null, confidence:null, confidenceRt:null, submitted:false };
    for (const e of recovered) {
      if (e.event_type === 'like') s.liked.add(e.post_id);
      if (e.event_type === 'unlike') s.liked.delete(e.post_id);
      if (e.event_type === 'dislike') s.disliked.add(e.post_id);
      if (e.event_type === 'remove_dislike') s.disliked.delete(e.post_id);
      if (e.event_type === 'save') s.saved.add(e.post_id);
      if (e.event_type === 'unsave') s.saved.delete(e.post_id);
      if (e.event_type === 'follow') s.followed.add(e.details?.username);
      if (e.event_type === 'unfollow') s.followed.delete(e.details?.username);
      if (e.event_type === 'comment_submit') {
        (s.comments[e.post_id] ||= []).push({ username:'you', text:e.details?.text || '' });
      }
      if (validImpression(e)) s.seen.add(e.post_id);
    }
    root.__instalab_state = s;
  }
  if (!recognition) {
    for (const e of recovered) if (validImpression(e)) s.seen.add(e.post_id);
    const missing = new Set(data?.missing_post_ids || []);
    if (Array.isArray(data?.missing_post_ids)) for (const p of posts) if (!missing.has(p.id)) s.seen.add(p.id);
  }
  s.disliked ||= new Set();
  s.commentDrafts ||= {};
  s.submitted ||= false;
  if(recognition){
    const pending = recovered.find(e=>e.event_type==='recognition_response' &&
      (e.post_id===posts[0]?.id || e.trial_id===posts[0]?.id));
    if(pending){
      s.choice=pending.details?.response || s.choice;
      s.choiceRt=pending.details?.response_time_ms ?? s.choiceRt;
      s.confidence=pending.details?.confidence ?? null;
      s.confidenceRt=pending.details?.confidence_response_time_ms ?? null;
      s.submitted=true;
    }
  }
  s.transitionPending = !recognition && recovered.some(e=>e.event_type==='begin_recognition');
  if(!recognition)s.tab='home';

  let observer;
  const missingLocal = () => posts.filter(p => !s.seen.has(p.id));
  const progressText = () => `Post visualizzati: ${posts.length-missingLocal().length}/${posts.length}`;
  const syncFeedProgress = () => {
    if (recognition || !root.isConnected) return;
    const remaining = missingLocal().length;
    root.querySelectorAll('.feed-progress').forEach(el => {if(el.textContent !== progressText()) el.textContent = progressText();});
    root.querySelectorAll('.post-seen').forEach(el => {
      const seen = s.seen.has(el.closest('article[data-post]')?.dataset.post);
      const label = seen ? 'Visto' : 'Da vedere';
      if (el.textContent !== label) el.textContent = label;
      el.classList.toggle('is-seen', seen);
    });
    root.querySelectorAll('[data-action="review_unseen"]').forEach(btn => {btn.hidden = !remaining || !!s.transitionPending;});
    const message = root.querySelector('.feed-end-message');
    if(message) {
      const label = s.transitionPending ? 'Salvataggio in corso…' : remaining ? `Mancano ${remaining} post. Puoi ritrovare il prossimo con il pulsante dedicato.` : 'Puoi proseguire.';
      if(message.textContent !== label) message.textContent = label;
    }
    const next = root.querySelector('[data-action="begin_recognition"]');
    if(next) next.disabled = remaining>0 || !!s.transitionPending;
    syncDeliveryStatus();
  };
  // JATOS transport is independent of the renderer.
  const syncDeliveryStatus = () => {};
  let socialActionId = null;
  const firstReactionPosts = new Set(recovered.filter(e => ['like','dislike'].includes(e.event_type)).map(e => e.post_id));
  const socialTypes = new Set(['like','unlike','dislike','remove_dislike','save','unsave','open_comments','expand_comments','comment_submit','share_confirmed']);
  const signal = (type, postId=null, details={}) => {
    if (!recognition && (type === 'like' || type === 'dislike') && postId && !firstReactionPosts.has(postId)) {
      firstReactionPosts.add(postId);
      const latency = tracker?.interactionLatency(postId);
      details = {...details, first_reaction:true, interaction_latency_ms:latency};
    }
    const event = {
      event_id:`${Date.now()}-${Math.random().toString(36).slice(2,11)}`,
      event_type:type, post_id:postId, client_ts:new Date().toISOString(),
      elapsed_ms:Date.now()-s.started, details: socialTypes.has(type) ? {...details, action_id:socialActionId || feedEventId()} : details
    };
    s.events.push(event);
    onEvent(event);
    if (!recognition && validImpression(event)) {s.seen.add(postId);syncFeedProgress();}

  };
  let tracker;
  if (!recognition) {
    const trackers = window.__instalabFeedTrackers ||= new Map();
    tracker = trackers.get(sessionId);
    if (!tracker) {tracker = createFeedTracker(recovered);trackers.set(sessionId, tracker);}
    tracker.connect(root, () => s.overlay ? [...root.querySelectorAll('.overlay .post-photo')] :
      s.tab === 'home' ? [...root.querySelectorAll('.post-photo')] : [], signal,
      () => s.tab === 'home' && !s.overlay ? [...root.querySelectorAll('.post-photo')] : []);
  }
  const postBy = (id) => posts.find(p => p.id === id);
  const profileAvatar = (image, extra='') => image
    ? `<img class="avatar-img ${extra}" alt="" src="${escape(image)}" />`
    : `<span class="avatar-fallback ${extra}">${ico('profile',false,20)}</span>`;
  const navItem = (tab, iconName, label, hideOnCompact=false) =>
    `<button class="nav-entry ${s.tab===tab?'selected':''} ${hideOnCompact?'compact-hide':''}" data-action="nav" data-tab="${tab}" aria-label="${escape(label)}">${ico(iconName, s.tab===tab)}<span>${escape(label)}</span></button>`;
  const imageStatus = id => `<div class="image-load-status" role="status"><span>Caricamento immagine…</span><button data-action="retry_image" data-post="${escape(id)}" hidden>Riprova caricamento</button></div>`;

  const storyList = () => `<div class="stories" aria-label="Storie">
    ${stories.map((a,i)=>`<button class="story" data-action="story" data-index="${i}" title="Apri storia di ${escape(a.username)}">
      <span class="story-ring ${a.own?'own':''}"><span class="story-inside">${profileAvatar(a.image_url)}</span>${a.own?'<b class="story-plus">+</b>':''}</span>
      <span class="story-name">${escape(a.username)}</span>
    </button>`).join('')}
   </div>`;
  const eachComment = c => `<div class="comment-line"><strong>${escape(c.username)}</strong> ${escape(c.text)}</div>`;
  const post = (p) => {
    const isLiked = s.liked.has(p.id), isSaved = s.saved.has(p.id);
    const list = [...(p.comments || []), ...(s.comments[p.id] || [])];
    const shown = s.expanded.has(p.id) ? list : list.slice(-2);
    // Display one source-sheet tile without modifying the original stimulus.
    const region = p.image_region;
    const imageStyle = region ? `position:absolute;max-width:none;width:${region.source_width/region.width*100}%;height:auto;left:${-region.x/region.width*100}%;top:${-region.y/region.height*100}%;` : `object-position:${escape(p.image_position || 'center')};`;
    return `<article class="post" data-post="${escape(p.id)}">
       <header class="post-header">
         <span class="avatar-button">${profileAvatar(p.avatar_url)}</span>
         <div class="post-header-main"><div class="post-name-row"><span class="username-link">${escape(p.username)}</span>${p.verified?'<span class="verified" aria-label="Account verificato">✓</span>':''}<span class="time-dot">·</span><span class="time-small">${timeLabel(Number(p.minutes_ago)||42)}</span></div>${p.location?`<div class="post-location">${escape(p.location)}</div>`:''}</div>
         ${!recognition?`<span class="post-seen ${s.seen.has(p.id)?'is-seen':''}">${s.seen.has(p.id)?'Visto':'Da vedere'}</span>`:''}
         <button class="icon-button options" data-action="post_more" data-post="${escape(p.id)}" aria-label="Opzioni">${ico('more')}</button>
       </header>
       <div class="photo-wrap" data-doublepost="${escape(p.id)}">
          ${p.image_url?`<img class="post-photo" style="${imageStyle}" loading="eager" decoding="async" src="${escape(p.image_url)}" alt="Foto del post di ${escape(p.username)}" />`:'<div class="photo-placeholder">Immagine non disponibile</div>'}
          ${imageStatus(p.id)}
          <div class="burst-heart">${ico('heart',true,105)}</div>
       </div>
       <div class="post-actions">
         <div class="post-actions-left">
           <button class="icon-button ${isLiked?'liked':''}" data-action="like" data-post="${escape(p.id)}" aria-label="${isLiked?'Rimuovi mi piace':'Mi piace'}" aria-pressed="${isLiked}" disabled>${ico('heart',isLiked,28)}</button>
           <button class="icon-button" data-action="open_comments" data-post="${escape(p.id)}" aria-label="Commenta">${ico('comment',false,27)}</button>
           <button class="icon-button" data-action="dislike" data-post="${escape(p.id)}" aria-label="${s.disliked.has(p.id)?'Rimuovi dislike':'Dislike'}" aria-pressed="${s.disliked.has(p.id)}" disabled>${ico('thumb_down',false,27)}</button>
         </div>
         <button class="icon-button ${isSaved?'saved':''}" data-action="save" data-post="${escape(p.id)}" aria-label="${isSaved?'Rimuovi dai salvati':'Salva'}" aria-pressed="${isSaved}">${ico('bookmark',isSaved,27)}</button>
       </div>
       <div class="post-body">
         ${p.caption?`<div class="caption-line">${escape(p.caption)}</div>`:''}
         ${list.length>2&&!s.expanded.has(p.id)?`<button class="muted-link" data-action="expand" data-post="${escape(p.id)}">Visualizza tutti i ${list.length} commenti</button>`:''}
         <div class="comments-preview">${shown.map(eachComment).join('')}</div>
         <form class="comment-form" data-comment-post="${escape(p.id)}"><input type="text" maxlength="280" placeholder="Aggiungi un commento..." aria-label="Scrivi un commento" autocomplete="off" value="${escape(s.commentDrafts[p.id] || '')}" /><button type="submit" class="submit-comment">Pubblica</button></form>
       </div>
     </article>`;
  };
  const recognitionCard = (p) => {
    const r = p.image_region;
    const style = r ? `position:absolute;max-width:none;width:${r.source_width/r.width*100}%;height:auto;left:${-r.x/r.width*100}%;top:${-r.y/r.height*100}%;` : `object-position:${escape(p.image_position || 'center')};`;
    return `<div class="feed-area recognition-area"><main class="timeline">
      <header class="recognition-heading"><h1>Hai già visto questo volto?</h1></header>
      <article class="post recognition-post" data-post="${escape(p.id)}">
        <div class="photo-wrap"><img class="post-photo recognition-photo" style="${style}" decoding="async" fetchpriority="high" src="${escape(p.image_url)}" alt="Volto da riconoscere" />${imageStatus(p.id)}</div>
        <div class="recognition-actions">${['OLD','NEW'].map(choice=>`<button data-action="recognition_response" data-post="${escape(p.id)}" data-choice="${choice}" aria-pressed="${s.choice===choice}" disabled><strong>${choice}</strong><span>${choice==='OLD'?'Già visto':'Nuovo'}</span></button>`).join('')}</div>
        ${requiresConfidence?`<fieldset class="recognition-confidence"><legend>Quanto sei sicuro/a della risposta?</legend>
          <div class="confidence-options">${['Per nulla sicuro/a','Poco sicuro/a','Moderatamente sicuro/a','Molto sicuro/a','Del tutto sicuro/a'].map((label,index)=>{
            const value=index+1;
            return `<button type="button" data-action="recognition_confidence" data-confidence-value="${value}" aria-label="${value} — ${label}" aria-pressed="${s.confidence===value}" disabled>${value}</button>`;
          }).join('')}</div><div class="confidence-anchors" aria-hidden="true"><span>1 · Per nulla sicuro/a</span><span>5 · Del tutto sicuro/a</span></div>
        </fieldset>`:''}
        <p class="recognition-status" role="status" aria-live="polite" ${s.submitted?'':'hidden'}>${s.submitted?'Salvataggio in corso…':''}</p><button type="button" class="delivery-retry" data-action="retry_delivery" hidden>Riprova il salvataggio</button>
      </article></main></div>`;
  };
  const home = () => `<div class="feed-area"><main class="timeline">${data?.phase==='feed'?`<div class="feed-progress-bar"><span class="feed-progress" aria-live="polite">${progressText()}</span><button class="review-unseen progress-review" data-action="review_unseen" ${missingLocal().length?'':'hidden'}>Vai al prossimo</button></div>`:''}<div class="post-list">${posts.map(post).join('')}</div><div class="end-feed"><div class="end-check">${ico('check')}</div><strong>Hai raggiunto la fine del feed</strong>${data?.phase==='feed'?`<span class="feed-progress" aria-live="polite">${progressText()}</span><span class="feed-end-message"></span><button class="review-unseen" data-action="review_unseen" ${missingLocal().length?'':'hidden'}>Mostra il prossimo post da visualizzare</button><button class="phase-next" data-action="begin_recognition" disabled>Continua</button><button type="button" class="delivery-retry" data-action="retry_delivery" hidden>Riprova il salvataggio</button>`:'<span>Fine dell’anteprima del feed.</span>'}</div></main></div>`;
  const explore = (savedOnly=false) => `<section class="other-page"><header class="other-header"><h2>${savedOnly?'Elementi salvati':'Esplora'}</h2><p>${savedOnly?'I post che hai salvato':'Scopri i post della simulazione'}</p></header><div class="explore-grid">${posts.filter(p=>!savedOnly||s.saved.has(p.id)).map(p=>`<button class="explore-tile" data-action="open_post" data-post="${escape(p.id)}"><img src="${escape(p.image_url)}" alt=""/><span>${ico('heart',true,18)} ${shorten(Number(p.initial_likes)||0)}</span></button>`).join('')||'<div class="empty-state">Non hai ancora salvato nessun post.</div>'}</div></section>`;
  const search = () => `<section class="other-page"><header class="other-header"><h2>Cerca</h2><p>Cerca profili e post dimostrativi</p></header><div class="search-box">${ico('search')}<input autofocus class="search-input" type="search" placeholder="Cerca" value="${escape(s.query)}" aria-label="Cerca nel feed" /></div><div class="search-results">${posts.filter(p=>p.username.toLowerCase().includes(s.query.toLowerCase())||p.caption.toLowerCase().includes(s.query.toLowerCase())).map(p=>`<button class="search-result" data-action="open_post" data-post="${escape(p.id)}">${profileAvatar(p.avatar_url)}<span><strong>${escape(p.username)}</strong><small>${escape(p.location)}</small></span>${ico('chevron',false,18)}</button>`).join('')}</div></section>`;
  const profile = () => `<section class="other-page profile-page"><div class="profile-header"><span class="large-avatar">${ico('profile',false,48)}</span><div><div class="profile-username">you.research <span class="demo-tag">Account demo</span></div><div class="profile-stats"><span><strong>0</strong> post</span><span><strong>0</strong> follower</span><span><strong>${s.followed.size}</strong> seguiti</span></div><p>Profilo di simulazione per studi di ricerca.</p></div></div><div class="profile-tabs"><button class="active">${ico('grid',false,17)} Post</button><button data-action="nav" data-tab="saved">${ico('bookmark',false,17)} Elementi salvati</button></div><div class="empty-state">I post del feed sono esempi, non appartengono a questo profilo.</div></section>`;
  const misc = (tab) => `<section class="other-page"><header class="other-header"><h2>${({reels:'Reels',messages:'Messaggi',notifications:'Notifiche',create:'Crea'})[tab]||tab}</h2><p>Funzionalità dimostrativa</p></header><div class="empty-panel">${ico(tab==='messages'?'message':tab==='notifications'?'heart':tab==='reels'?'reels':'plus',false,45)}<h3>${tab==='messages'?'I tuoi messaggi':tab==='notifications'?'Le tue notifiche':'Area dimostrativa'}</h3><p>Questa sezione può essere personalizzata per un futuro scenario sperimentale.</p><button data-action="nav" data-tab="home">Torna al feed</button></div></section>`;
  const storyModal = () => {
    const item = stories[s.storyIndex];
    if (!item) return '';
    return `<div class="overlay story-overlay" data-close-overlay="true"><button class="overlay-close" data-action="close" aria-label="Chiudi">${ico('close',false,28)}</button><div class="story-view" role="dialog" aria-label="Storia"><div class="story-progress"><span></span></div><div class="story-view-header">${profileAvatar(item.image_url)}<strong>${escape(item.username)}</strong><span>ora</span></div>${item.image_url?`<img src="${escape(item.image_url)}" alt="Storia demo"/>`:''}<div class="story-caption">Un momento da condividere ✨</div><button class="story-next" data-action="next_story" aria-label="Storia successiva">${ico('chevron',false,30)}</button></div></div>`;
  };
  const modal = () => {
    if (!s.overlay) return '';
    if (s.overlay==='story') return storyModal();
    if (s.overlay==='post') {
      const p=postBy(s.overlayPost);if(!p) return '';
      return `<div class="overlay" data-close-overlay="true"><div class="post-modal" role="dialog" aria-label="Post"><button class="modal-close" data-action="close">${ico('close')}</button>${post(p)}</div></div>`;
    }
    const p=postBy(s.overlayPost);
    const title={post_more:'Opzioni del post',more:'Informazioni'}[s.overlay]||'Informazioni';
    return `<div class="overlay" data-close-overlay="true"><div class="simple-modal" role="dialog" aria-label="${title}"><h3>${title}</h3>
      ${s.overlay==='post_more' ? `<button class="modal-option" data-action="save" data-post="${escape(s.overlayPost)}">${ico('bookmark',false,20)} Salva / Rimuovi dai salvati</button>` : '<p>Social Feed è un prototipo per esperimenti sulla percezione dei contenuti social. Nessun collegamento reale con Instagram.</p>'}
       <button class="cancel" data-action="close">Annulla</button></div></div>`;
  };

  const wireImages = () => {
    root.querySelectorAll('.post-photo').forEach(image=>{
      const card=image.closest('.post');
      const wrapper=image.closest('.photo-wrap');
      const status=wrapper.querySelector('.image-load-status');
      const controls=card.querySelectorAll('[data-action="like"],[data-action="dislike"],[data-action="recognition_response"]');
      const updateRecognitionControls=()=>{
        if(!recognition)return;
        const ready=image.dataset.decoded==='true' && s.shownAt!==null && !s.submitted;
        controls.forEach(button=>{button.disabled=!ready;});
        card.querySelectorAll('[data-confidence-value]').forEach(button=>{button.disabled=!ready || !s.choice;});
      };
      const failed=()=>{
        if(!root.contains(image))return;
        image.dataset.decoded='';
        status.hidden=false;
        status.querySelector('span').textContent='Immagine non caricata. Riprova prima di proseguire.';
        status.querySelector('button').hidden=false;
        controls.forEach(button=>{button.disabled=true;});
        if(recognition)s.shownAt=null;
        updateRecognitionControls();
        tracker?.update();
      };
      const decoded=()=>{
        if(!root.contains(image) || !image.naturalWidth)return;
        image.dataset.decoded='true';
        status.hidden=true;
        controls.forEach(button=>{button.disabled=recognition && (s.submitted || s.shownAt===null);});
        updateRecognitionControls();
        if(observer){observer.unobserve(wrapper);observer.observe(wrapper);}
        tracker?.update();
        if(recognition)window.requestAnimationFrame(()=>window.requestAnimationFrame(()=>{
          if(!root.contains(image))return;
          if(s.shownAt===null){s.shownAt=performance.now();s.shownAtClient=new Date().toISOString();}
          updateRecognitionControls();
        }));
      };
      const loaded=()=>{
        if(image.dataset.decoded==='true'){decoded();return;}
        const promise=image.__decodePromise ||= image.decode ? image.decode() : Promise.resolve();
        if(image.__observedDecode===promise)return;
        image.__observedDecode=promise;
        promise.then(()=>{
          if(image.__decodePromise!==promise)return;
          image.__decodePromise=null;image.__decodeRetries=0;
          image.__notifyDecoded?.();
        }).catch(()=>{
          if(image.__decodePromise!==promise)return;
          image.__decodePromise=null;
          if(!root.contains(image))return;
          // Moving an unfinished image during a rerender can abort decode(),
          // even though its valid bytes have already loaded. Retry that decode
          // against the current DOM instead of caching a rejected promise.
          if(image.complete && image.naturalWidth && (image.__decodeRetries || 0)<2){
            image.__decodeRetries=(image.__decodeRetries || 0)+1;
            requestAnimationFrame(()=>image.__onLoaded?.());
          }else image.__notifyFailed?.();
        });
      };
      // Pending callbacks must address the current card after a DOM rerender.
      image.__notifyDecoded=decoded;image.__notifyFailed=failed;image.__onLoaded=loaded;
      image.onload=loaded;
      image.onerror=()=>{image.__decodePromise=null;image.__notifyFailed?.();};
      if(image.complete){if(image.naturalWidth)loaded();else failed();}
    });
  };

  const render = () => {
    const active = root.getRootNode().activeElement;
    const commentFocus = active?.matches('.comment-form input') && root.contains(active) ? {
      post:active.closest('form').dataset.commentPost, start:active.selectionStart, end:active.selectionEnd,
      inOverlay:!!active.closest('.overlay')
    } : null;
    tracker?.beforeRender();
    const resetScroll=s.resetScroll;
    const y=resetScroll?0:window.scrollY;
    s.resetScroll=false;
    const body = recognition ? recognitionCard(posts[0]) : s.tab==='home'?home():s.tab==='explore'?explore():s.tab==='saved'?explore(true):s.tab==='search'?search():s.tab==='profile'?profile():misc(s.tab);
    // Retain decoded <img> nodes through both local and server-driven rerenders.
    const previousImages=new Map();
    root.querySelectorAll('.post-photo').forEach(image=>{
      const id=image.closest('.post')?.dataset.post;
      if(!previousImages.has(id))previousImages.set(id,[]);
      previousImages.get(id).push(image);
    });
    const template=document.createElement('template');
    template.innerHTML=`<div class="instalab-shell"><div class="page-content">${body}</div>${modal()}</div>`;
    template.content.querySelectorAll('.post-photo').forEach(image=>{
      const candidates=previousImages.get(image.closest('.post')?.dataset.post) || [];
      const index=candidates.findIndex(previous=>previous.getAttribute('src')===image.getAttribute('src') && previous.getAttribute('style')===image.getAttribute('style') && previous.className===image.className);
      if(index>=0)image.replaceWith(candidates.splice(index,1)[0]);
    });
    root.replaceChildren(template.content);
    window.requestAnimationFrame(()=>{
      if(!root.isConnected)return;
      window.scrollTo({top:y,behavior:'instant'});
      if(recognition && resetScroll)root.querySelector('.recognition-heading')?.scrollIntoView({block:'start',behavior:'instant'});
      if(commentFocus){
        const inputs=root.querySelectorAll(`form[data-comment-post="${CSS.escape(commentFocus.post)}"] input`);
        const input=[...inputs].find(e=>!!e.closest('.overlay')===commentFocus.inOverlay);
        if(input){input.focus({preventScroll:true});input.setSelectionRange(commentFocus.start,commentFocus.end);}
      }
      tracker?.afterRender();
    });
    // Like/comment/modal renders replace the photo nodes: observe the new nodes.
    if(observer) {
      observer.disconnect();
      if(s.tab==='home' && !s.overlay) root.querySelectorAll('.post .photo-wrap').forEach(el=>observer.observe(el));
    }
    wireImages();
    syncFeedProgress();
  };

  const submitRecognition = () => {
    if(!recognition || s.submitted || !s.choice || s.choiceRt===null)return;
    if(requiresConfidence && (!Number.isInteger(s.confidence) || s.confidence<1 || s.confidence>5))return;
    const details={response:s.choice,response_time_ms:s.choiceRt,displayed_client_ts:s.shownAtClient};
    if(requiresConfidence)Object.assign(details,{confidence:s.confidence,
      confidence_response_time_ms:s.confidenceRt,confidence_scale_version:1});
    s.submitted=true;
    signal('recognition_response',posts[0].id,details);
    render();
  };

  const perform = (btn) => {
    socialActionId = feedEventId();
    const action=btn.dataset.action;
    const id=btn.dataset.post||null;
    if(btn.disabled)return;
    if(action==='retry_delivery') {onRetry();return;}
    if(action==='retry_image') {
      const image=btn.closest('.photo-wrap').querySelector('.post-photo');
      const source=postBy(id)?.image_url;
      if(image && source){
        image.dataset.decoded='';image.__decodePromise=null;image.__decodeRetries=0;
        const status=image.closest('.photo-wrap').querySelector('.image-load-status');
        status.querySelector('span').textContent='Caricamento immagine…';btn.hidden=true;
        image.removeAttribute('src');image.src=source;
        wireImages();
      }
      return;
    }
    if (recognition) {
      if(s.submitted || s.shownAt===null || btn.disabled)return;
      if(action==='recognition_confidence'){
        if(!requiresConfidence || !s.choice || s.choiceAt===null)return;
        const value=Number(btn.dataset.confidenceValue);
        if(!Number.isInteger(value) || value<1 || value>5)return;
        s.confidence=value;
        s.confidenceRt=Math.max(0,Math.round(performance.now()-s.choiceAt));
        submitRecognition();return;
      }
      if(action!=='recognition_response')return;
      if(s.choice===btn.dataset.choice)return;
      s.choice=btn.dataset.choice;s.choiceAt=performance.now();
      s.choiceRt=Math.max(0,Math.round(s.choiceAt-s.shownAt));
      s.confidence=null;s.confidenceRt=null;
      if(requiresConfidence)render();else submitRecognition();
      return;
    }
    if(s.transitionPending)return;
    if(action==='begin_recognition') {
      if(!missingLocal().length){s.transitionPending=true;tracker?.finalize();signal('begin_recognition');syncFeedProgress();}
      return;
    }
    if(action==='review_unseen') {
      const missingId=missingLocal()[0]?.id;
      const target=missingId && root.querySelector(`article[data-post="${CSS.escape(missingId)}"] .photo-wrap`);
      if(target){
        signal('review_unseen',missingId,{method:'next_missing_post'});
        target.scrollIntoView({block:'center',behavior:'instant'});
        if(observer){observer.unobserve(target);observer.observe(target);}
      }
      return;
    }
    if(action==='nav') { s.tab=btn.dataset.tab; s.overlay=null; signal('navigate',null,{page:s.tab}); window.scrollTo(0,0); }
    else if(action==='like') {
      if(s.disliked.delete(id))signal('remove_dislike',id);
      if(s.liked.has(id)){s.liked.delete(id);signal('unlike',id);} else{s.liked.add(id);signal('like',id,{method:'button'});}
    }
    else if(action==='dislike') {
      if(s.liked.delete(id))signal('unlike',id);
      if(s.disliked.has(id)){s.disliked.delete(id);signal('remove_dislike',id);}else{s.disliked.add(id);signal('dislike',id);}
    }
    else if(action==='save') {
      if(s.saved.has(id)){s.saved.delete(id);signal('unsave',id);}else{s.saved.add(id);signal('save',id);}
      if(s.overlay==='post_more')s.overlay=null;
    }
    else if(action==='expand'){ s.expanded.add(id); signal('expand_comments',id); }
    else if(action==='open_comments') { const input=root.querySelector(`form[data-comment-post="${CSS.escape(id)}"] input`);if(input){input.focus();input.scrollIntoView({block:'center',behavior:'smooth'});}signal('open_comments',id);return; }
    else if(action==='follow') { const u=btn.dataset.user;if(s.followed.has(u)){s.followed.delete(u);signal('unfollow',null,{username:u});}else{s.followed.add(u);signal('follow',null,{username:u});} }
    else if(action==='profile') { signal('open_profile',null,{username:btn.dataset.user}); s.tab='profile';window.scrollTo(0,0); }
    else if(action==='story'){s.storyIndex=Number(btn.dataset.index)||0;s.overlay='story';signal('story_open',null,{username:stories[s.storyIndex]?.username});}
    else if(action==='next_story'){s.storyIndex=(s.storyIndex+1)%stories.length;signal('story_open',null,{username:stories[s.storyIndex]?.username});}
    else if(action==='post_more'||action==='more'){s.overlay=action;s.overlayPost=id;if(id)signal('open_'+action,id);}
    else if(action==='open_post'){s.overlay='post';s.overlayPost=id;signal('open_post',id);}
    else if(action==='close'){s.overlay=null;}
    else if(action==='more'){s.overlay='more';}
    render();
  };
  root.onclick = (e) => {
    const btn=e.target.closest('button[data-action]');
    if(btn&&root.contains(btn)){e.preventDefault();perform(btn);return;}
    if(e.target.matches('[data-close-overlay]')){s.overlay=null;render();}
  };
  root.onsubmit = (e) => {
    const form=e.target.closest('form[data-comment-post]'); if(!form)return;
    e.preventDefault();
    if(!recognition && s.transitionPending)return;
    const id=form.dataset.commentPost, input=form.querySelector('input');
    const value=(input?.value||'').trim(); if(!value)return;
    socialActionId = feedEventId();
    (s.comments[id] ||= []).push({username:'you.research',text:value});
    delete s.commentDrafts[id];
    signal('comment_submit',id,{text:value,length:value.length});
    render();
  };
  root.oninput = (e) => {
    const commentForm=e.target.closest('form[data-comment-post]');
    if(commentForm && e.target.matches('input'))s.commentDrafts[commentForm.dataset.commentPost]=e.target.value;
    if(e.target.matches('.search-input')) {
      const pos=e.target.selectionStart;
      s.query=e.target.value;
      const holder=root.querySelector('.search-results');
      if(holder)holder.innerHTML=posts.filter(p=>p.username.toLowerCase().includes(s.query.toLowerCase())||p.caption.toLowerCase().includes(s.query.toLowerCase())).map(p=>`<button class="search-result" data-action="open_post" data-post="${escape(p.id)}">${profileAvatar(p.avatar_url)}<span><strong>${escape(p.username)}</strong><small>${escape(p.location)}</small></span>${ico('chevron',false,18)}</button>`).join('');
    }
  };
  root.ondblclick = (e) => {
    if(recognition)return;
    const p=e.target.closest('[data-doublepost]');if(!p)return;
    if(p.querySelector('.post-photo')?.dataset.decoded!=='true')return;
    const id=p.dataset.doublepost;
    socialActionId = feedEventId();
    if(s.disliked.delete(id))signal('remove_dislike',id);
    if(!s.liked.has(id)){s.liked.add(id);signal('like',id,{method:'double_click'});}
    const heart=p.querySelector('.burst-heart');if(heart){heart.classList.remove('animate');void heart.offsetWidth;heart.classList.add('animate');}
    // Update icon and count after the heart burst animation.
    window.setTimeout(()=>{if(root.isConnected)render();},300);
  };
  // A feed acknowledgement only updates indicators; preserve the scroll DOM.
  // A fresh mount or phase change still renders the complete interface.
  const existingPosts = [...root.querySelectorAll('.post-list article[data-post]')];
  const canKeepFeed = sameState && !recognition && s.tab==='home' && existingPosts.length===posts.length
    && posts.every((p,i)=>existingPosts[i]?.dataset.post===p.id)
    && !!root.querySelector('.feed-progress-bar');
  if(canKeepFeed) {syncFeedProgress();tracker?.afterRender();}
  else render();
  const preloads=root.__imagePreloads ||= new Map();
  for(const source of data?.preload_images || []){
    if(!source || preloads.has(source))continue;
    const image=new Image();image.decoding='async';image.src=source;
    if(image.decode)image.decode().catch(()=>{});
    preloads.set(source,image);
    if(preloads.size>4)preloads.delete(preloads.keys().next().value);
  }
  return () => {
    if(observer)observer.disconnect();tracker?.cleanup();
    root.onclick=null;root.onsubmit=null;root.oninput=null;root.ondblclick=null;
  };
}
