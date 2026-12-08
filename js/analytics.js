// ====================================================
// VISITOR ANALYTICS (public site)
// Records each visit as one Firestore doc `visits/{id}`: where the visitor came
// from, which sections they reached, what they clicked, every step of the
// booking form, and any errors. Also the visitor's IP address, approximate
// location / internet provider and device details (js/client-info.js).
// No names, phones or emails are stored here.
// Viewed in admin.html → Analytics. Loaded as a classic script in <head> so it
// also catches errors that happen while the page is loading.
//
// Not tracked: staff (anyone who has signed in to admin.html in this browser),
// automated browsers, and pages opened with ?notrack. Add ?track to force it.
// ====================================================
(function () {
  const qs = new URLSearchParams(location.search);
  const noop = () => {};
  const skip = !qs.has('track') && (
    qs.has('notrack') || navigator.webdriver ||
    (() => { try { return localStorage.getItem('nsb-staff') === '1'; } catch (_) { return false; } })());
  if (skip) { window.track = noop; return; }

  const MAX_EVENTS = 400;          // keeps each visit doc small
  const SESSION_GAP = 30 * 60e3;   // 30 min of inactivity starts a new visit
  const rid = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
  const store = (k, v) => { try { v === undefined ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, JSON.stringify(v)); } catch (_) {} };
  const load = (k) => { try { return JSON.parse(sessionStorage.getItem(k)); } catch (_) { return null; } };
  const clip = (s, n = 80) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

  let vid, count;
  try {
    vid = localStorage.getItem('nsb-vid');
    if (!vid) { vid = rid(16); localStorage.setItem('nsb-vid', vid); }
  } catch (_) { vid = rid(16); }

  const now = Date.now();
  let v = load('nsb-visit');
  if (!v || now - v.last > SESSION_GAP || v.vid !== vid) {
    try { count = (Number(localStorage.getItem('nsb-n')) || 0) + 1; localStorage.setItem('nsb-n', String(count)); } catch (_) { count = 1; }
    const w = window.innerWidth;
    let ref = '';
    try { if (document.referrer) { const u = new URL(document.referrer); if (u.host !== location.host) ref = u.host.replace(/^www\./, ''); } } catch (_) {}
    const utm = ['utm_source', 'utm_medium', 'utm_campaign'].map((k) => qs.get(k)).filter(Boolean).join(' / ');
    const ua = navigator.userAgent;
    v = {
      id: rid(20), vid, n: count, start: now, last: now,
      land: clip(location.pathname + location.hash, 120),
      ref, src: clip(utm, 120),
      device: w < 640 ? 'mobile' : w < 1024 ? 'tablet' : 'desktop', w,
      browser: /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung'
        : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Other',
      os: /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Other',
      events: [],
    };
  }

  // ---------- recording ----------
  const seenErr = {};
  let progress = 0;          // booking-form changes; used to tell rage clicks from normal fast clicks
  function track(e, props) {
    try {
      if (e.startsWith('bk_') && e !== 'bk_blocked') progress++;
      const t = Date.now();
      if (v.events.length >= MAX_EVENTS) return;
      v.events.push(Object.assign({ e, t: t - v.start }, props || {}));
      v.last = t;
      store('nsb-visit', v);
      schedule();
    } catch (_) {}
  }
  window.track = track;

  function trackError(kind, msg, extra) {
    const key = kind + ':' + clip(msg, 200);
    seenErr[key] = (seenErr[key] || 0) + 1;
    if (seenErr[key] > 3) return;                         // don't flood with the same error
    track(kind, Object.assign({ m: clip(msg, 300) }, extra || {}));
  }

  track('view', { p: clip(location.pathname + location.hash, 120) });

  // ---------- IP address, location & device details (once per visit) ----------
  if (!v.dev || !v.ip) {
    import('./client-info.js').then(async (ci) => {
      if (!v.dev) { v.dev = ci.deviceInfo(); Object.assign(v.dev, await ci.deviceExtras()); }
      if (!v.ip) { const r = await ci.ipInfo(); if (r) { v.ip = r.ip; v.geo = r.geo; } }
      store('nsb-visit', v);
      schedule();
    }).catch(() => {});
  }

  // ---------- saving (Firestore) ----------
  let saver = null, timer = null, firstDirty = 0, saving = false, again = false;
  const origError = console.error.bind(console);
  async function getSaver() {
    if (saver) return saver;
    const [{ db }, fs] = await Promise.all([
      import('./firebase-config.js'),
      import('https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js'),
    ]);
    if (!db) return (saver = async () => {});            // Firebase not configured: nothing to save to
    return (saver = (data) => fs.setDoc(fs.doc(db, 'visits', data.id), Object.assign({}, data, { updatedAt: fs.serverTimestamp() })));
  }
  function schedule() {
    if (!firstDirty) firstDirty = Date.now();
    clearTimeout(timer);
    // Save 3 s after the last event, or at least every 10 s while busy.
    timer = setTimeout(flush, Date.now() - firstDirty > 10e3 ? 0 : 3e3);
  }
  async function flush() {
    clearTimeout(timer); timer = null;
    if (!firstDirty) return;
    if (saving) { again = true; return; }
    saving = true; firstDirty = 0;
    try {
      const save = await getSaver();
      const { id, vid, n, start, last, land, ref, src, device, w, browser, os, events, ip, geo, dev } = v;
      await save({ id, vid, n, start, last, land, ref, src, device, w, browser, os, events: events.slice(),
        ...(ip ? { ip, geo: geo || {} } : {}), ...(dev ? { dev } : {}) });
    } catch (err) {
      origError('Analytics save failed:', err);            // not re-tracked, to avoid a loop
    } finally {
      saving = false;
      if (again) { again = false; schedule(); }
    }
  }
  document.addEventListener('visibilitychange', () => {
    track(document.visibilityState === 'hidden' ? 'hide' : 'show');
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);

  // ---------- errors ----------
  window.addEventListener('error', (ev) => {
    const el = ev.target;
    if (el && el !== window && (el.src || el.href)) {      // a script, image or stylesheet failed to load
      trackError('err', 'Failed to load ' + (el.tagName || '').toLowerCase() + ': ' + clip(el.src || el.href, 200), { k: 'resource' });
    } else {
      trackError('err', ev.message || 'Script error', { k: 'js', src: clip((ev.filename || '').split('/').pop(), 60), ln: ev.lineno || 0 });
    }
  }, true);
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    trackError('err', (r && (r.message || r.code)) || String(r), { k: 'promise' });
  });
  const fmtArgs = (args) => args.map((a) => (a instanceof Error ? (a.code ? a.code + ': ' : '') + a.message : typeof a === 'object' ? (() => { try { return JSON.stringify(a); } catch (_) { return String(a); } })() : String(a))).join(' ');
  console.error = function (...args) { trackError('err', fmtArgs(args), { k: 'console' }); return origError(...args); };
  const origWarn = console.warn.bind(console);
  console.warn = function (...args) { trackError('warn', fmtArgs(args)); return origWarn(...args); };

  // ---------- clicks, rage clicks, sections, scroll ----------
  function labelOf(el) {
    return clip(el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.id || el.tagName, 50);
  }
  let lastClick = { el: null, t: 0, n: 0, did: false };
  document.addEventListener('click', (ev) => {
    const el = ev.target.closest('a, button, [onclick], .schip, .cday, .tslot');
    // Rage click: 3+ fast clicks on the same thing usually means it isn't responding.
    const tgt = el || ev.target;
    const t = Date.now();
    // Counts only while each click does nothing we track (a click that moves the
    // booking form on, adds a service, etc. resets it).
    if (lastClick.el === tgt && t - lastClick.t < 700 && !lastClick.did) lastClick.n++; else lastClick = { el: tgt, t, n: 1 };
    lastClick.t = t; lastClick.did = false;
    const before = progress, mine = lastClick;
    setTimeout(() => { if (progress > before) mine.did = true; }, 0);
    if (lastClick.n === 3) track('rage', { l: labelOf(tgt), inBk: !!tgt.closest('#bk-modal') });
    if (!el || el.closest('#bk-modal')) return;          // booking steps are tracked separately
    const href = el.getAttribute('href') || '';
    const k = href.startsWith('tel:') ? 'call' : href.startsWith('sms:') ? 'text' : href.startsWith('mailto:') ? 'email'
      : /maps\.google|google\.com\/maps/.test(href) ? 'map' : href.startsWith('#') ? 'nav'
      : /openModal/.test(el.getAttribute('onclick') || '') ? 'book' : href ? 'link' : 'button';
    track('click', { k, l: labelOf(el), ...(k === 'link' ? { h: clip(href, 100) } : {}) });
  }, true);

  // Clicking "Continue" while it's disabled = the visitor is stuck on that step.
  document.addEventListener('pointerdown', (ev) => {
    const b = ev.target.closest && ev.target.closest('#btn-next');
    if (b && b.disabled && window.bookingBlockReason) track('bk_blocked', window.bookingBlockReason());
  }, true);

  const reached = new Set(v.events.filter((x) => x.e === 'sec').map((x) => x.s));
  const depthHit = new Set(v.events.filter((x) => x.e === 'scroll').map((x) => x.d));
  window.addEventListener('scroll', () => {
    const h = document.documentElement.scrollHeight - innerHeight;
    if (h <= 0) return;
    const pct = (scrollY / h) * 100;
    [25, 50, 75, 100].forEach((d) => { if (pct >= d - 2 && !depthHit.has(d)) { depthHit.add(d); track('scroll', { d }); } });
  }, { passive: true });
  function watchSections() {
    if (!('IntersectionObserver' in window)) return;
    const names = { services: 'Services', about: 'About', contact: 'Contact' };
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const s = en.target.dataset.trackName;
      if (!reached.has(s)) { reached.add(s); track('sec', { s }); }
      io.unobserve(en.target);
    }), { threshold: 0.35 });
    document.querySelectorAll('section, footer').forEach((el, i) => {
      el.dataset.trackName = names[el.id] || el.dataset.track || (el.tagName === 'FOOTER' ? 'Footer' : i === 0 ? 'Hero' : 'Section ' + (i + 1));
      io.observe(el);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchSections); else watchSections();
})();
