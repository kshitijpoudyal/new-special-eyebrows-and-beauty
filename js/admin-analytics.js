// =====================================================================
// ANALYTICS TAB (admin.html) — reads the `visits` docs written by js/analytics.js
// =====================================================================
import {
  collection, query, where, orderBy, limit, getDocs, writeBatch, doc,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { confirmDialog } from './confirm-dialog.js';
import { placeOf } from './client-info.js';

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => { n = Number(n) || 0; return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); };
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0) + '%';
const MAX_DOCS = 2000;
const STUCK_MS = 2 * 60e3;   // this long on one booking step (while the tab is visible) counts as stuck
const STEP = { 1: 'Services', 2: 'Date & time', 3: 'Your details', 4: 'Review', 5: 'Done' };
const stepName = (s) => `step ${s} (${STEP[s] || '?'})`;

let ctx;                       // { db, toast, serviceName(id), appointments() }
let days = 7, visits = [], loadedFor = null, loading = false;
let attFilter = 'all';
let visitFilter = null;        // { label, test(v) }
let shown = 50;

export function initAnalytics(c) {
  ctx = c;
  $('an-range').addEventListener('click', (e) => {
    const b = e.target.closest('[data-range]'); if (!b) return;
    days = Number(b.dataset.range);
    document.querySelectorAll('#an-range [data-range]').forEach((x) => x.classList.toggle('on', x === b));
    load(true);
  });
  $('an-refresh').addEventListener('click', () => load(true));
  $('an-att-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-att]'); if (!b) return;
    attFilter = b.dataset.att;
    document.querySelectorAll('#an-att-filter [data-att]').forEach((x) => x.classList.toggle('on', x === b));
    renderAttempts();
  });
  $('an-visit-filter-clear').addEventListener('click', () => { visitFilter = null; shown = 50; renderVisits(); });
  $('visit-close').addEventListener('click', () => $('visit-dialog').close());
  $('visit-dialog').addEventListener('click', (e) => { if (e.target === $('visit-dialog')) $('visit-dialog').close(); });
  $('an-prune').addEventListener('click', prune);
  // Any element with data-visit opens that visit's path; data-filter-key filters the visit list.
  $('tab-analytics').addEventListener('click', (e) => {
    const v = e.target.closest('[data-visit]');
    if (v) return openVisit(v.dataset.visit);
    const f = e.target.closest('[data-filter-key]');
    if (f) { const fl = filters[f.dataset.filterKey]; if (fl) { visitFilter = fl; shown = 50; renderVisits(); $('an-visits-card').scrollIntoView({ behavior: 'smooth', block: 'start' }); } }
    if (e.target.closest('#an-more')) { shown += 50; renderVisits(); }
  });
}

/** Called when the Analytics tab is shown. Loads once per range unless forced. */
export function showAnalytics(force) { load(force); }
export function resetAnalytics() { visits = []; loadedFor = null; }

async function load(force) {
  if (loading || (!force && loadedFor === days)) return;
  loading = true;
  $('an-status').textContent = 'Loading…';
  try {
    const since = days === 1 ? new Date().setHours(0, 0, 0, 0) : Date.now() - days * 86400e3;
    const snap = await getDocs(query(collection(ctx.db, 'visits'), where('start', '>=', since), orderBy('start', 'desc'), limit(MAX_DOCS)));
    visits = snap.docs.map((d) => summarize({ ...d.data(), id: d.id }));
    loadedFor = days;
    $('an-status').textContent = visits.length
      ? `${visits.length}${visits.length >= MAX_DOCS ? '+ (latest ' + MAX_DOCS + ' shown)' : ''} visits · updated ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
      : 'No visits recorded in this period yet. Visits appear here a few seconds after someone opens the website.';
    $('an-body').hidden = !visits.length;
    if (visits.length) render();
  } catch (e) {
    console.error(e);
    $('an-status').textContent = e?.code === 'permission-denied'
      ? 'Permission denied: publish the latest firestore.rules (it adds the "visits" rules).'
      : 'Could not load analytics: ' + (e?.message || e);
  } finally { loading = false; }
}

// ---------- per-visit summary ----------
function sourceOf(v) {
  if (v.src) return v.src.split(' / ')[0];
  const r = v.ref || '';
  if (!r) return 'Direct / typed';
  if (/google\./.test(r)) return 'Google';
  if (/facebook\.|fb\.me/.test(r)) return 'Facebook';
  if (/instagram\./.test(r)) return 'Instagram';
  if (/bing\./.test(r)) return 'Bing';
  if (/yelp\./.test(r)) return 'Yelp';
  if (/t\.co$|twitter\.|x\.com/.test(r)) return 'X / Twitter';
  return r;
}

function summarize(v) {
  const ev = (v.events || []).slice().sort((a, b) => a.t - b.t);
  const s = {
    ...v, ev, source: sourceOf(v), opened: false, maxStep: 0, submitted: false, ok: null, fails: [], errors: [], warns: [],
    blocked: [], rage: [], full: [], stuckSteps: [], closedAt: null, sections: [], clicks: [], email: null,
  };
  let step = 0, enteredAt = 0, hiddenSince = null, hiddenMs = 0;
  const leave = (t) => {
    if (!step || step >= 5) return;
    const spent = t - enteredAt - hiddenMs;
    if (spent >= STUCK_MS) s.stuckSteps.push({ s: step, ms: spent });
  };
  const enter = (n, t) => { leave(t); step = n; enteredAt = t; hiddenMs = 0; s.maxStep = Math.max(s.maxStep, n); };
  for (const e of ev) {
    switch (e.e) {
      case 'hide': hiddenSince = e.t; break;
      case 'show': if (hiddenSince != null) { hiddenMs += e.t - hiddenSince; hiddenSince = null; } break;
      case 'bk_open': s.opened = true; s.closedAt = null; enter(1, e.t); break;
      case 'bk_step': case 'bk_back': enter(e.s, e.t); break;
      case 'bk_close': leave(e.t); s.closedAt = e.s; step = 0; break;
      case 'bk_submit': s.submitted = true; break;
      case 'bk_ok': s.ok = e; enter(5, e.t); break;
      case 'bk_fail': s.fails.push(e); break;
      case 'bk_email': s.email = e.r; break;
      case 'bk_blocked': s.blocked.push(e); break;
      case 'bk_full': s.full.push(e); break;
      case 'rage': s.rage.push(e); break;
      case 'err': s.errors.push(e); break;
      case 'warn': s.warns.push(e); break;
      case 'sec': s.sections.push(e.s); break;
      case 'click': s.clicks.push(e); break;
    }
  }
  if (step && hiddenSince == null) leave(ev.length ? ev[ev.length - 1].t : 0);
  s.lastStep = s.closedAt || step || s.maxStep;
  s.outcome = s.ok ? 'booked' : s.fails.length ? 'failed' : s.opened ? 'abandoned' : 'browsed';
  s.duration = (v.last || v.start) - v.start;
  return s;
}

// ---------- rendering ----------
const filters = {};      // key -> { label, test }
let fkey = 0;
function addFilter(label, test) { const k = 'f' + (++fkey); filters[k] = { label, test }; return k; }

function render() {
  Object.keys(filters).forEach((k) => delete filters[k]);
  renderKpis(); renderFunnel(); renderStuck(); renderErrors(); renderAttempts(); renderBreakdowns(); renderVisits();
}

function kpi(label, value, sub, icon, fkeyAttr) {
  return `<${fkeyAttr ? `button data-filter-key="${fkeyAttr}"` : 'div'} class="bg-surface-container-lowest rounded-[1.5rem] p-5 ambient-bloom text-left${fkeyAttr ? ' hover:bg-surface-container-low transition-colors' : ''}">
    <p class="text-[10px] font-bold uppercase tracking-[0.15em] text-tertiary/80 flex items-center gap-1"><span class="material-symbols-outlined" style="font-size:15px">${icon}</span>${esc(label)}</p>
    <p class="font-serif text-3xl text-on-background mt-2">${value}</p>
    <p class="text-xs text-tertiary/70 mt-1">${sub}</p></${fkeyAttr ? 'button' : 'div'}>`;
}

function renderKpis() {
  const n = visits.length;
  const people = new Set(visits.map((v) => v.vid)).size;
  const opened = visits.filter((v) => v.opened).length;
  const booked = visits.filter((v) => v.ok).length;
  const failed = visits.filter((v) => v.fails.length).length;
  const withErr = visits.filter((v) => v.errors.length).length;
  const since = days === 1 ? new Date().setHours(0, 0, 0, 0) : Date.now() - days * 86400e3;
  const received = (ctx.appointments() || []).filter((a) => a.createdAt?.toMillis?.() >= since).length;
  $('an-kpis').innerHTML = [
    kpi('Visits', n, `${people} different visitor${people === 1 ? '' : 's'}`, 'visibility'),
    kpi('Opened booking', opened, `${pct(opened, n)} of visits`, 'touch_app', addFilter('Opened booking', (v) => v.opened)),
    kpi('Booked', booked, `${pct(booked, n)} of visits · ${received} request${received === 1 ? '' : 's'} received`, 'event_available', addFilter('Booked', (v) => v.ok)),
    kpi('Gave up', visits.filter((v) => v.outcome === 'abandoned').length, 'opened booking, didn’t send', 'logout', addFilter('Gave up on booking', (v) => v.outcome === 'abandoned')),
    kpi('Failed attempts', failed, failed ? '<span class="an-bad">booking didn’t go through</span>' : 'none', 'error', addFilter('Failed attempts', (v) => v.fails.length)),
    kpi('Visits with errors', withErr, withErr ? `<span class="an-bad">${pct(withErr, n)} of visits</span>` : 'none', 'bug_report', addFilter('Visits with errors', (v) => v.errors.length)),
  ].join('');
}

function renderFunnel() {
  const n = visits.length;
  const rows = [
    ['Visited the website', n],
    ['Opened booking', visits.filter((v) => v.opened).length],
    ['Chose services', visits.filter((v) => v.maxStep >= 2).length],
    ['Picked date & time', visits.filter((v) => v.maxStep >= 3).length],
    ['Entered their details', visits.filter((v) => v.maxStep >= 4).length],
    ['Sent the request', visits.filter((v) => v.submitted).length],
    ['Booking saved', visits.filter((v) => v.ok).length],
  ];
  $('an-funnel').innerHTML = rows.map(([label, c], i) => {
    const drop = i ? rows[i - 1][1] - c : 0;
    return `<div>
      <div class="flex justify-between items-baseline text-sm mb-1.5">
        <span class="text-on-background font-medium">${esc(label)}</span>
        <span><b class="font-serif text-lg">${c}</b> <span class="text-tertiary/70 text-xs">${i ? pct(c, rows[i - 1][1]) + ' of previous' : ''}</span>${drop > 0 && i > 1 ? ` <span class="an-bad text-xs font-semibold ml-1">−${drop}</span>` : ''}</span>
      </div>
      <div class="an-bar"><span style="width:${n ? Math.max(c ? 2 : 0, (c / n) * 100) : 0}%"></span></div>
    </div>`;
  }).join('');
}

function issueRows(map, empty) {
  const rows = [...map.values()].sort((a, b) => b.visits.size - a.visits.size);
  if (!rows.length) return `<p class="text-tertiary text-sm px-3">${empty}</p>`;
  return rows.map((r) => `<button class="an-row" data-filter-key="${addFilter(r.label, (v) => r.visits.has(v.id))}">
      <span class="material-symbols-outlined ${r.cls || 'an-warn'}" style="font-size:20px">${r.icon}</span>
      <span class="flex-1 min-w-0"><span class="block text-sm text-on-background ${r.mono ? 'font-mono text-xs break-all' : ''}">${esc(r.label)}</span>${r.sub ? `<span class="block text-xs text-tertiary/70">${r.sub}</span>` : ''}</span>
      <span class="font-serif text-lg text-on-background shrink-0">${r.visits.size}</span>
    </button>`).join('');
}

function renderStuck() {
  const m = new Map();
  const add = (key, v, o) => { if (!m.has(key)) m.set(key, { ...o, visits: new Set() }); m.get(key).visits.add(v.id); };
  for (const v of visits) {
    v.blocked.forEach((b) => add('blk' + b.s + b.why, v, { label: `Tapped “Continue” on ${stepName(b.s)} but couldn’t: ${b.why || 'not complete'}`, icon: 'block' }));
    v.full.forEach(() => add('full', v, { label: 'Picked a day with no times left', icon: 'event_busy' }));
    v.fails.forEach((f) => add('fail' + f.r, v, f.r === 'slot-taken'
      ? { label: 'Their time was taken by someone else while booking', icon: 'schedule', sub: 'They were asked to pick another time' }
      : { label: 'Booking failed to send', icon: 'error', cls: 'an-bad', sub: esc(f.m || f.r) }));
    v.stuckSteps.forEach((x) => add('slow' + x.s, v, { label: `Spent over 2 minutes on ${stepName(x.s)}`, icon: 'hourglass_top' }));
    if (v.outcome === 'abandoned') add('quit' + v.lastStep, v, { label: `Closed booking on ${stepName(v.lastStep || 1)} without sending`, icon: 'logout' });
    v.rage.forEach((r) => add('rage' + r.l, v, { label: `Tapped “${r.l}” over and over (not responding?)`, icon: 'ads_click', sub: r.inBk ? 'Inside the booking form' : '' }));
  }
  $('an-stuck').innerHTML = issueRows(m, 'Nothing to report — no one got stuck.');
}

function renderErrors() {
  const m = new Map();
  for (const v of visits) {
    [...v.errors, ...v.warns].forEach((e) => {
      const key = e.e + e.m;
      if (!m.has(key)) m.set(key, { label: e.m, mono: true, icon: e.e === 'err' ? 'error' : 'warning', cls: e.e === 'err' ? 'an-bad' : 'an-warn', visits: new Set(), last: 0, k: e.k, src: e.src, ln: e.ln });
      const r = m.get(key); r.visits.add(v.id); r.last = Math.max(r.last, v.start + e.t);
    });
  }
  m.forEach((r) => { r.sub = `${r.icon === 'error' ? 'Error' : 'Warning'}${r.src ? ` in ${esc(r.src)}${r.ln ? ':' + r.ln : ''}` : ''} · last seen ${esc(when(r.last))}`; });
  $('an-errors').innerHTML = issueRows(m, 'No errors recorded. 🎉');
}

function outcomeChip(v) {
  const label = { booked: 'Booked', failed: 'Failed', abandoned: 'Gave up', browsed: 'Browsed' }[v.outcome];
  return `<span class="appt-chip st-${v.outcome}">${label}</span>`;
}
const when = (ms) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const dur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's'; };

function attemptDetail(v) {
  const sub = [...v.ev].reverse().find((e) => e.e === 'bk_submit');
  const svcs = (() => { const on = new Set(); v.ev.forEach((e) => { if (e.e === 'bk_svc') e.on ? on.add(e.id) : on.delete(e.id); }); return [...on].map(ctx.serviceName); })();
  if (v.outcome === 'booked') return `${esc(svcs.join(', ') || (sub ? sub.n + ' services' : ''))} · <b>${money(v.ok.total)}</b>${sub ? ` · for ${esc(sub.d)} ${esc(sub.tm)}` : ''}`;
  if (v.outcome === 'failed') return `<span class="an-bad">${esc(v.fails.map((f) => f.r === 'slot-taken' ? 'Time was just taken' : (f.m || f.r)).join(' · '))}</span>`;
  return `Left on ${esc(stepName(v.lastStep || 1))}${svcs.length ? ' · picked ' + esc(svcs.join(', ')) : ''}`;
}

function renderAttempts() {
  const list = visits.filter((v) => v.opened && (attFilter === 'all' || v.outcome === attFilter));
  $('an-attempts').innerHTML = list.length ? list.slice(0, 200).map((v) => `
    <button class="an-row" data-visit="${esc(v.id)}">
      <span class="w-28 shrink-0 text-xs text-tertiary">${esc(when(v.start))}</span>
      <span class="w-20 shrink-0">${outcomeChip(v)}</span>
      <span class="flex-1 min-w-0 text-sm text-on-background truncate">${attemptDetail(v)}</span>
      <span class="hidden md:block w-48 shrink-0 text-xs text-tertiary/70 truncate" title="${esc(v.ip || '')}">${esc(v.source)} · ${esc(v.device)}${v.geo?.city ? ` · ${esc(v.geo.city)}` : ''}</span>
      <span class="material-symbols-outlined text-tertiary/50 shrink-0" style="font-size:18px">chevron_right</span>
    </button>`).join('') : '<p class="text-tertiary text-sm px-3">None in this period.</p>';
}

function bars(el, entries, total, fk) {
  const rows = entries.sort((a, b) => b[1] - a[1]).slice(0, 8);
  $(el).innerHTML = rows.length ? rows.map(([k, c]) => `
    <${fk ? `button data-filter-key="${fk(k)}" class="block w-full text-left hover:opacity-80"` : 'div'}>
      <div class="flex justify-between text-sm mb-1"><span class="truncate pr-2">${esc(k)}</span><span class="text-tertiary shrink-0">${c} <span class="text-xs opacity-70">${pct(c, total)}</span></span></div>
      <div class="an-bar"><span style="width:${(c / (total || 1)) * 100}%"></span></div>
    </${fk ? 'button' : 'div'}>`).join('') : '<p class="text-tertiary text-sm">No data.</p>';
}
function countBy(fn) { const m = {}; visits.forEach((v) => [].concat(fn(v)).forEach((k) => { if (k) m[k] = (m[k] || 0) + 1; })); return Object.entries(m); }

function renderBreakdowns() {
  const n = visits.length;
  bars('an-sources', countBy((v) => v.source), n, (k) => addFilter('From ' + k, (v) => v.source === k));
  bars('an-sections', countBy((v) => [...new Set(v.sections)]), n, (k) => addFilter('Reached ' + k, (v) => v.sections.includes(k)));
  const clickLabel = (c) => ({ call: '📞 Call: ', text: '💬 Text: ', map: '📍 Map: ', book: '📅 ', nav: '↘ Menu: ', email: '✉️ ', link: '🔗 ' }[c.k] || '') + c.l;
  bars('an-clicks', countBy((v) => [...new Set(v.clicks.map(clickLabel))]), n, (k) => addFilter('Clicked ' + k, (v) => v.clicks.some((c) => clickLabel(c) === k)));
  bars('an-devices', countBy((v) => `${v.device[0].toUpperCase() + v.device.slice(1)} · ${v.os || ''} ${v.browser || ''}`.trim()), n, (k) => addFilter(k, (v) => `${v.device[0].toUpperCase() + v.device.slice(1)} · ${v.os || ''} ${v.browser || ''}`.trim() === k));
  bars('an-landing', countBy((v) => v.land || '/'), n);
  const hours = Array(24).fill(0);
  visits.forEach((v) => { hours[new Date(v.start).getHours()]++; });
  const max = Math.max(1, ...hours);
  $('an-hours').innerHTML = `<div class="flex items-end gap-[3px] h-28">${hours.map((c, h) => `<div class="flex-1 rounded-t bg-primary/70" style="height:${Math.max(c ? 4 : 1, (c / max) * 100)}%;${c ? '' : 'opacity:.25'}" title="${h % 12 || 12}${h < 12 ? 'am' : 'pm'}: ${c} visit${c === 1 ? '' : 's'}"></div>`).join('')}</div>
    <div class="flex justify-between text-[10px] text-tertiary/70 mt-1"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>`;
}

function pathSummary(v) {
  const parts = [];
  const seen = new Set();
  for (const e of v.ev) {
    let p = null;
    if (e.e === 'sec' && e.s !== 'Hero') p = e.s;
    else if (e.e === 'bk_open') p = 'Booking';
    else if (e.e === 'click' && ['call', 'text', 'map'].includes(e.k)) p = { call: 'Called', text: 'Texted', map: 'Map' }[e.k];
    if (p && !seen.has(p)) { seen.add(p); parts.push(p); }
  }
  if (v.opened) parts.push(v.ok ? '✓ Booked' : v.fails.length ? '✗ Failed' : `left on step ${v.lastStep || 1}`);
  return parts.join(' → ') || 'Only saw the top of the page';
}

function renderVisits() {
  const list = visitFilter ? visits.filter(visitFilter.test) : visits;
  $('an-visit-filter').hidden = !visitFilter;
  if (visitFilter) $('an-visit-filter-label').textContent = `${visitFilter.label} (${list.length})`;
  $('an-visits').innerHTML = list.slice(0, shown).map((v) => `
    <button class="an-row" data-visit="${esc(v.id)}">
      <span class="w-28 shrink-0 text-xs text-tertiary">${esc(when(v.start))}<span class="block opacity-70">${dur(v.duration)}${v.n > 1 ? ` · visit #${v.n}` : ''}</span></span>
      <span class="w-20 shrink-0">${outcomeChip(v)}</span>
      <span class="flex-1 min-w-0 text-sm text-on-background truncate">${esc(pathSummary(v))}</span>
      ${v.errors.length ? `<span class="material-symbols-outlined an-bad shrink-0" style="font-size:18px" title="${v.errors.length} error(s)">bug_report</span>` : ''}
      <span class="hidden md:block w-48 shrink-0 text-xs text-tertiary/70 truncate" title="${esc(v.ip || '')}">${esc(v.source)} · ${esc(v.device)}${v.geo?.city ? ` · ${esc(v.geo.city)}` : ''}</span>
      <span class="material-symbols-outlined text-tertiary/50 shrink-0" style="font-size:18px">chevron_right</span>
    </button>`).join('') + (list.length > shown ? `<button id="an-more" class="btn btn-soft mt-3 mx-3">Show more (${list.length - shown} left)</button>` : '')
    || '<p class="text-tertiary text-sm px-3">No visits.</p>';
}

// ---------- one visit's path ----------
function describe(e) {
  const q = (s) => `“${esc(s)}”`;
  switch (e.e) {
    case 'view': return ['login', `Opened the page ${esc(e.p || '/')}`];
    case 'sec': return ['south', `Scrolled to ${esc(e.s)}`];
    case 'scroll': return ['swipe_down', `Scrolled ${e.d}% down the page`, 'opacity-60'];
    case 'click': return [{ call: 'call', text: 'sms', map: 'map', book: 'touch_app', nav: 'menu', email: 'mail' }[e.k] || 'ads_click',
      { call: 'Tapped the phone number', text: 'Tapped Text', map: 'Opened the map', nav: 'Menu link' }[e.k] ? `${{ call: 'Tapped the phone number', text: 'Tapped Text', map: 'Opened the map', nav: 'Menu link' }[e.k]} ${q(e.l)}` : `Clicked ${q(e.l)}${e.h ? ` <span class="opacity-60">(${esc(e.h)})</span>` : ''}`];
    case 'rage': return ['ads_click', `Tapped ${q(e.l)} over and over — maybe it wasn’t responding`, 'an-warn'];
    case 'hide': return ['visibility_off', 'Switched away from the page', 'opacity-60'];
    case 'show': return ['visibility', 'Came back to the page', 'opacity-60'];
    case 'bk_open': return ['event', `<b>Opened booking</b>${e.from ? ` from ${q(e.from)}` : ''}${e.svc ? ` with ${esc(ctx.serviceName(e.svc))}` : ''}`];
    case 'bk_svc': return [e.on ? 'add_circle' : 'remove_circle', `${e.on ? 'Added' : 'Removed'} ${esc(ctx.serviceName(e.id))}`];
    case 'bk_step': return ['arrow_forward', `<b>Continued to ${esc(stepName(e.s))}</b>`];
    case 'bk_back': return ['arrow_back', `Went back to ${esc(stepName(e.s))}`];
    case 'bk_date': return ['calendar_month', `Picked ${esc(e.d)}`];
    case 'bk_time': return ['schedule', `Picked ${esc(e.tm)}`];
    case 'bk_full': return ['event_busy', `No times left on ${esc(e.d)}`, 'an-warn'];
    case 'bk_blocked': return ['block', `Tapped Continue on ${esc(stepName(e.s))} but couldn’t: ${esc(e.why || 'not complete')}`, 'an-warn'];
    case 'bk_close': return ['close', e.s >= 5 ? 'Closed the confirmation' : `<b>Closed booking on ${esc(stepName(e.s))}</b>`, e.s >= 5 ? '' : 'an-warn'];
    case 'bk_submit': return ['send', `<b>Sent booking request</b> · ${e.n} service${e.n === 1 ? '' : 's'}, ${money(e.total)}, ${esc(e.d)} ${esc(e.tm)}`];
    case 'bk_ok': return ['check_circle', `<b>Booking saved</b> (${money(e.total)})`, 'an-good'];
    case 'bk_fail': return ['error', `<b>Booking failed:</b> ${e.r === 'slot-taken' ? 'that time was just taken' : esc(e.m || e.r)}`, 'an-bad'];
    case 'bk_email': return ['mail', `Emails: ${esc({ sent: 'sent', unconfigured: 'not set up', failed: 'failed to send', 'no-email': 'no email' }[e.r] || e.r)}`, e.r === 'failed' ? 'an-bad' : 'opacity-60'];
    case 'bk_cal': return ['calendar_add_on', `Added the appointment to ${e.t === 'google' ? 'Google Calendar' : 'their calendar (.ics)'}`, 'an-good'];
    case 'err': return ['error', `<b>Error:</b> <span class="font-mono text-xs break-all">${esc(e.m)}</span>${e.src ? ` <span class="opacity-60 text-xs">${esc(e.src)}:${e.ln}</span>` : ''}`, 'an-bad'];
    case 'warn': return ['warning', `Warning: <span class="font-mono text-xs break-all">${esc(e.m)}</span>`, 'an-warn'];
    default: return ['circle', esc(e.e)];
  }
}

function openVisit(id) {
  const v = visits.find((x) => x.id === id); if (!v) return;
  const t = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  $('visit-meta').innerHTML = [
    esc(new Date(v.start).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })),
    `from <b>${esc(v.source)}</b>${v.ref && v.source !== v.ref ? ` (${esc(v.ref)})` : ''}`,
    `${esc(v.device)} · ${esc(v.os || '')} · ${esc(v.browser || '')} · ${v.w}px wide`,
    v.n > 1 ? `returning visitor (visit #${v.n})` : 'first visit',
    `${dur(v.duration)} on site`,
  ].join(' · ') + `<br>${outcomeChip(v)}` + visitorDetails(v);
  $('visit-body').innerHTML = v.ev.map((e) => {
    const [icon, text, cls] = describe(e);
    return `<div class="an-tl ${cls || ''}"><span class="tm">+${t(e.t)}</span><span class="material-symbols-outlined" style="font-size:18px">${icon}</span><span>${text}</span></div>`;
  }).join('') + (v.ev.length >= 400 ? '<p class="text-xs text-tertiary mt-2">Long visit: only the first 400 steps were recorded.</p>' : '');
  $('visit-dialog').showModal();
}

// IP, location and device block in the visit dialog (fields from js/client-info.js).
function visitorDetails(v) {
  const d = v.dev || {}, g = v.geo || {};
  const row = (k, val) => (val ? `<dt>${k}</dt><dd>${esc(val)}</dd>` : '');
  const rows = [
    row('IP address', v.ip),
    row('Location', placeOf(g) + (g.postal ? ` ${g.postal}` : '')),
    row('Internet provider', [g.isp, g.asn].filter(Boolean).join(' · ')),
    g.lat != null ? `<dt>Map</dt><dd><a class="text-primary underline" target="_blank" rel="noopener" href="https://www.google.com/maps?q=${encodeURIComponent(g.lat + ',' + g.lon)}">Approximate area</a></dd>` : '',
    row('Device', [d.model, d.plat, d.osv ? `OS ${d.osv}` : '', d.mobile ? 'mobile' : ''].filter(Boolean).join(' · ')),
    row('Screen', [d.scr, d.dpr && d.dpr !== 1 ? `@${d.dpr}x` : '', d.vw ? `window ${d.vw}` : ''].filter(Boolean).join(' ')),
    row('Language', d.lang),
    row('Time zone', d.tz),
    row('Hardware', [d.cores ? `${d.cores} CPU cores` : '', d.mem ? `${d.mem} GB memory` : '', d.touch ? 'touch screen' : ''].filter(Boolean).join(', ')),
    row('Connection', d.net),
    row('Dark mode', d.dark ? 'on' : ''),
    row('User agent', d.ua),
  ].join('');
  return rows ? `<details class="mt-3"><summary class="cursor-pointer text-primary font-semibold">Visitor details</summary><dl class="kv mt-2">${rows}</dl></details>` : '';
}

// ---------- housekeeping ----------
async function prune() {
  if (!await confirmDialog({ title: 'Delete old visits?', message: 'All recorded visits older than 90 days will be deleted. This can’t be undone.', confirmText: 'Delete', danger: true })) return;
  const cutoff = Date.now() - 90 * 86400e3;
  let total = 0;
  try {
    for (;;) {
      const snap = await getDocs(query(collection(ctx.db, 'visits'), where('start', '<', cutoff), limit(400)));
      if (snap.empty) break;
      const b = writeBatch(ctx.db);
      snap.docs.forEach((d) => b.delete(doc(ctx.db, 'visits', d.id)));
      await b.commit();
      total += snap.size;
    }
    ctx.toast(total ? `Deleted ${total} old visit${total === 1 ? '' : 's'}.` : 'Nothing older than 90 days.');
  } catch (e) { console.error(e); ctx.toast(e?.message || String(e), true); }
}
