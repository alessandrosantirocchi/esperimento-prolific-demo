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
