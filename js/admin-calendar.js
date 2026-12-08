// =====================================================================
// APPOINTMENTS → CALENDAR VIEW (admin.html)
// Month / week / day views of the bookings already loaded by js/admin.js.
// Clicking a booking opens its details; clicking an empty time starts a new
// appointment there.
// =====================================================================

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const SLOTS = () => window.SLOT_LABELS;
const ampm = (idx) => `${shortTime(idx)}${OPEN_MIN + idx * 30 < 720 ? 'a' : 'p'}`;   // "10a", "2:30p"                 // 30-min start times, index 0 = 9:00 AM
const ROWS = () => SLOTS().length + 1;                   // + the last half hour before closing
const OPEN_MIN = 9 * 60;
const shortTime = (idx) => {                             // 0 → "9", 1 → "9:30", 6 → "12"
  const m = OPEN_MIN + idx * 30, h = Math.floor(m / 60), h12 = h > 12 ? h - 12 : h;
  return m % 60 ? `${h12}:30` : `${h12}`;
};

let ctx;                    // { appointments(), open(id), create(dateKey, idx) }
let mode = 'week';
let cursor = new Date();    // any date inside the period shown
let showClosed = false;
let firstShow = true;

export function initCalendar(c) {
  ctx = c;
  $('cal-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]'); if (!b) return;
    setMode(b.dataset.mode);
  });
  $('cal-prev').addEventListener('click', () => step(-1));
  $('cal-next').addEventListener('click', () => step(1));
  $('cal-today').addEventListener('click', () => { cursor = new Date(); renderCalendar(); });
  $('cal-show-closed').addEventListener('change', (e) => { showClosed = e.target.checked; renderCalendar(); });
  $('appt-cal').addEventListener('click', (e) => {
    const ev = e.target.closest('[data-ev]');
    if (ev) return ctx.open(ev.dataset.ev);
    const slot = e.target.closest('[data-slot]');
    if (slot) return ctx.create(slot.dataset.day, Number(slot.dataset.slot));
    const day = e.target.closest('[data-goto]');
    if (day) { cursor = fromKey(day.dataset.goto); setMode('day'); }
  });
  // Keep the "now" line moving.
  setInterval(() => { if (!$('appt-cal-view').hidden && mode !== 'month') renderCalendar(); }, 60e3);
}

export function showCalendar() {
  if (firstShow) { firstShow = false; if (window.innerWidth < 768) mode = 'day'; syncMode(); }
  renderCalendar();
}

function setMode(m) { mode = m; syncMode(); renderCalendar(); }
function syncMode() {
  document.querySelectorAll('#cal-mode [data-mode]').forEach((x) => {
    x.classList.toggle('on', x.dataset.mode === mode); x.setAttribute('aria-pressed', String(x.dataset.mode === mode));
  });
}
function step(dir) {
  if (mode === 'month') cursor = new Date(cursor.getFullYear(), cursor.getMonth() + dir, 1);
  else if (mode === 'week') cursor = addDays(cursor, 7 * dir);
  else { cursor = addDays(cursor, dir); if (cursor.getDay() === 0) cursor = addDays(cursor, dir); }  // skip Sundays
  renderCalendar();
}

/** Colour class for a booking. */
function kind(a, today) {
  if (a.status === 'pending') return 'ev-pending';
  if (a.status === 'accepted') return a.date < today ? 'ev-done' : 'ev-accepted';
  return 'ev-closed';
}
function visible(a) { return showClosed || a.status === 'pending' || a.status === 'accepted'; }
function byDay() {
  const m = {};
  ctx.appointments().filter(visible).forEach((a) => (m[a.date] ||= []).push(a));
  Object.values(m).forEach((l) => l.sort((a, b) => a.startIdx - b.startIdx));
  return m;
}

export function renderCalendar() {
  if (!ctx || $('appt-cal-view').hidden) return;
  if (mode === 'month') renderMonth(); else renderTimeline(mode === 'week');
}

// ---------- Month ----------
function renderMonth() {
  const y = cursor.getFullYear(), mo = cursor.getMonth();
  $('cal-title').textContent = cursor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const today = keyOf(new Date()), days = byDay();
  const start = addDays(new Date(y, mo, 1), -new Date(y, mo, 1).getDay());
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = addDays(start, i);
    if (i >= 35 && d.getMonth() !== mo) break;            // drop an all-next-month last row
    const k = keyOf(d), list = days[k] || [];
    const pend = list.filter((a) => a.status === 'pending').length;
    const MAX = 3;
    cells.push(`<div class="mcell${d.getMonth() !== mo ? ' out' : ''}${k === today ? ' today' : ''}${d.getDay() === 0 ? ' closed' : ''}">
      <button type="button" class="flex items-center justify-between w-full" data-goto="${k}" aria-label="${esc(d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }))}: ${list.length} appointment${list.length === 1 ? '' : 's'}${pend ? `, ${pend} pending` : ''}">
        <span class="dn">${d.getDate()}</span>
        ${list.length ? `<span class="text-[10px] font-bold text-tertiary/70 pr-1">${list.length}</span>` : ''}
      </button>
      ${list.slice(0, MAX).map((a) => `<button type="button" class="mev ${kind(a, today)}" data-ev="${esc(a.id)}" title="${esc(a.timeLabel)} · ${esc(a.name)}"><span class="t"><b>${esc(ampm(a.startIdx))}</b> ${esc(a.name)}</span></button>`).join('')}
      ${list.length > MAX ? `<button type="button" class="mmore" data-goto="${k}">+${list.length - MAX} more</button>` : ''}
    </div>`);
  }
  const heads = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((w) => `<div class="mhead">${w}</div>`).join('');
  $('appt-cal').innerHTML = `<div class="mgrid">${heads}${cells.join('')}</div>`;
}

// ---------- Week / Day ----------
/** Places overlapping bookings side by side. Returns [{a, lane, lanes}]. */
function layout(list) {
  const out = []; let cluster = [], clusterEnd = -1;
  const flush = () => {
    const ends = [];
    cluster.forEach((a) => {
      let lane = ends.findIndex((e) => e <= a.startIdx);
      if (lane < 0) { lane = ends.length; ends.push(0); }
      ends[lane] = a.startIdx + (a.slotCount || 1);
      out.push({ a, lane });
    });
    out.slice(-cluster.length).forEach((o) => { o.lanes = ends.length; });
    cluster = [];
  };
  list.forEach((a) => {
    if (cluster.length && a.startIdx >= clusterEnd) flush();
    cluster.push(a);
    clusterEnd = Math.max(clusterEnd, a.startIdx + (a.slotCount || 1));
  });
  if (cluster.length) flush();
  return out;
}

function renderTimeline(week) {
  const H = week ? 46 : 56;                                // px per 30 minutes
  const rows = ROWS();
  const today = keyOf(new Date()), days = byDay();
  let dates;
  if (week) {
    const mon = addDays(cursor, -((cursor.getDay() + 6) % 7));   // weeks start Monday (closed Sundays)
    dates = Array.from({ length: 6 }, (_, i) => addDays(mon, i));
    const a = dates[0], b = dates[5];
    $('cal-title').textContent = a.getMonth() === b.getMonth()
      ? `${a.toLocaleDateString('en-US', { month: 'short' })} ${a.getDate()} – ${b.getDate()}, ${b.getFullYear()}`
      : `${a.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${b.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${b.getFullYear()}`;
  } else {
    dates = [cursor];
    $('cal-title').textContent = cursor.toLocaleDateString('en-US', window.innerWidth < 640
      ? { weekday: 'short', month: 'short', day: 'numeric' }
      : { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }

  const times = Array.from({ length: rows }, (_, i) => i % 2 ? '' :
    `<span style="top:${i * H}px">${shortTime(i)} ${OPEN_MIN + i * 30 < 720 ? 'AM' : 'PM'}</span>`).join('');
  const heads = dates.map((d) => {
    const k = keyOf(d), list = days[k] || [];
    const pend = list.filter((a) => a.status === 'pending').length;
    const booked = list.filter((a) => a.status === 'accepted' || a.status === 'pending').reduce((t, a) => t + (Number(a.total) || 0), 0);
    const tag = week ? 'button' : 'div';
    return `<${tag} ${week ? `type="button" data-goto="${k}" aria-label="Open ${esc(d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }))}"` : ''} class="tl-head${k === today ? ' today' : ''}">
      <span class="wd block">${d.toLocaleDateString('en-US', { weekday: week ? 'short' : 'long' })}</span>
      <span class="d">${d.getDate()}</span>
      <span class="c block">${list.length ? `${list.length} booked${pend ? ` · ${pend} pending` : ''}${!week && booked ? ` · $${booked}` : ''}` : 'Free'}</span>
    </${tag}>`;
  }).join('');

  const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes();
  const cols = dates.map((d) => {
    const k = keyOf(d);
    if (d.getDay() === 0) return `<div class="tl-col" style="height:${rows * H}px"><div class="tl-closed">Closed</div></div>`;
    const slots = Array.from({ length: rows - 1 }, (_, i) =>
      `<button type="button" class="tl-slot${i % 2 ? '' : ' hr'}" style="top:${i * H}px;height:${H}px" data-day="${k}" data-slot="${i}" aria-label="Add appointment ${esc(SLOTS()[i])}, ${esc(d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }))}"></button>`).join('');
    const evs = layout(days[k] || []).map(({ a, lane, lanes }) => {
      const n = Math.max(1, Math.min(a.slotCount || 1, rows - a.startIdx));
      const top = a.startIdx * H + 2, h = n * H - 4;
      const w = 100 / lanes;
      const svcs = (a.services || []).map((s) => s.name).join(', ');
      const roomy = h >= 2 * H - 4;
      return `<button type="button" class="tl-ev ${kind(a, today)}" data-ev="${esc(a.id)}"
        style="top:${top}px;height:${h}px;left:calc(${lane * w}% + 3px);width:calc(${w}% - 6px)"
        aria-label="${esc(a.timeLabel)}, ${esc(a.name)}, ${esc(svcs)}, ${esc(a.status)}">
        <span class="tm block">${esc(a.timeLabel)}</span>
        <span class="nm block">${esc(a.name)}${a.status === 'pending' ? ' <span class="font-normal opacity-80">· pending</span>' : ''}</span>
        ${roomy || !week ? `<span class="sv block">${esc(svcs)}${!week && a.total ? ` · $${esc(a.total)}` : ''}</span>` : ''}
        ${!week && roomy && a.notes ? `<span class="sv block italic">“${esc(a.notes)}”</span>` : ''}
      </button>`;
    }).join('');
    const nowLine = k === today && nowMin >= OPEN_MIN && nowMin <= OPEN_MIN + rows * 30
      ? `<div class="tl-now" style="top:${(nowMin - OPEN_MIN) / 30 * H}px" aria-hidden="true"></div>` : '';
    return `<div class="tl-col" style="height:${rows * H}px">${slots}${evs}${nowLine}</div>`;
  }).join('');

  const tpl = week ? `3.75rem repeat(6, minmax(7.5rem, 1fr))` : `3.75rem minmax(0, 1fr)`;
  $('appt-cal').innerHTML = `<div class="tl-wrap"><div class="tl" style="grid-template-columns:${tpl}">
    <div class="tl-head" aria-hidden="true"></div>${heads}
    <div class="tl-times" style="height:${rows * H}px">${times}</div>${cols}
  </div></div>`;
}
