// Default service menu (duration in minutes). Used as a fallback on the public site when Firebase
// isn't configured or can't be reached, and by admin.html → "Seed default services".
window.DEFAULT_SERVICES = [
  {id:'eyebrows',    name:'Eyebrows',    cat:'threading',  price:12, duration:15},
  {id:'upper-lip',   name:'Upper Lip',   cat:'threading',  price:8,  duration:15},
  {id:'lower-lip',   name:'Lower Lip',   cat:'threading',  price:8,  duration:15},
  {id:'chin',        name:'Chin',        cat:'threading',  price:8,  duration:15},
  {id:'neck',        name:'Neck',        cat:'threading',  price:10, duration:15},
  {id:'full-face',   name:'Full Face',   cat:'threading',  price:36, duration:30},
  {id:'brow-tint',   name:'Brow Tint',   cat:'tinting',    price:20, duration:30},
  {id:'luxe-facial', name:'Luxe Facial', cat:'treatments', price:60, duration:60},
  {id:'basic-henna', name:'Basic Henna', cat:'treatments', price:10, duration:30},
];

/** Length of a service in minutes. Services saved before lengths existed have no
 *  `duration`, so fall back to the default menu's length for the same id, then 30. */
window.serviceMinutes = (s) => {
  const d = Number(s && s.duration);
  if (d > 0) return d;
  const def = s && window.DEFAULT_SERVICES.find((x) => x.id === s.id);
  return (def && def.duration) || 30;
};

window.SERVICE_CATEGORIES = {
  threading:  'Threading',
  tinting:    'Tinting & Color',
  treatments: 'Treatments',
};

// "Voices of the Atelier" on the website: real Google reviews (Dec 2026). Used until reviews are
// managed in admin → Settings → Website → Reviews (Firestore `reviews`), and to start that list.
window.DEFAULT_REVIEWS = [
  { name: 'Remoundah G.', rating: 5, label: '2+ years', text: 'I’ve been coming here for over 2 years and wouldn’t trust anyone else with my brows. I’ve tried many places before, but no one does them as perfectly as she does. She’s incredibly talented, professional, and so kind.' },
  { name: 'Arianna P.', rating: 5, label: 'Monthly client', text: 'I love this place and Priya so much! I come here every month and always get compliments on my eyebrows. If you’re considering coming here, do not hesitate. 100/10' },
  { name: 'Asmita N.', rating: 5, label: 'Google review', text: 'Priya did such a great job on my eyebrows! She was so gentle and really understood the shape I wanted. I loved how they turned out. Definitely recommend her!' },
];
window.MAX_SHOWN_REVIEWS = 10;   // the website carousel shows at most this many

window.DEFAULT_REWARDS = {
  pointsPerDollar: 1,      // points earned per $1 spent
  redeemPoints:    100,    // points needed to redeem
  redeemValue:     10,     // $ off when points are redeemed
  visitsForReward: 10,     // punch-card size
  visitRewardText: 'Free eyebrow threading',
};

window.DEFAULT_BOOKING = {
  capacity: 1,             // customers that can be booked at the same time
};

// Tip choices at kiosk checkout (admin → Settings → Kiosk tips, saved in settings/tips).
// Up to 4 percentages; `default` is pre-selected (null = "No tip"). `noTip` shows the "No tip"
// button. Customers can also pick "Other" and type any percentage up to MAX_TIP_PERCENT.
window.DEFAULT_TIPS = { options: [5, 10, 15, 20], default: 5, noTip: true };
window.MAX_TIP_PERCENT = 100;
/** Cleans a saved tips doc: up to 4 distinct percentages (0–100, ascending), default one of them or null, noTip on/off. */
window.normalizeTips = (t) => {
  const src = t && Array.isArray(t.options) ? t.options : window.DEFAULT_TIPS.options;
  const options = [...new Set(src.map(Number).filter((n) => n > 0 && n <= window.MAX_TIP_PERCENT).map((n) => Math.round(n * 10) / 10))]
    .sort((a, b) => a - b).slice(0, 4);
  const def = t && 'default' in t ? t.default : window.DEFAULT_TIPS.default;
  return { options, default: options.includes(Number(def)) ? Number(def) : null, noTip: !(t && t.noTip === false) };
};

// ---------------------------------------------------------------------
// STORE HOURS
// One source of truth for the hours shown on the website, the booking time
// slots and the admin calendar. Edited in admin.html → Settings → Store hours
// and saved in Firestore at settings/hours as
//   { days: [ {closed:true} | {open:'11:00', close:'19:00'} ...7, Sunday first ] }
// These defaults (from the salon's Google Maps listing, Dec 2026) are used
// until that doc exists or when Firebase can't be reached.
// ---------------------------------------------------------------------
window.DEFAULT_HOURS = {
  days: [
    { closed: true },                       // Sunday
    { open: '11:00', close: '19:00' },      // Monday
    { open: '11:00', close: '19:00' },      // Tuesday
    { open: '11:00', close: '19:00' },      // Wednesday
    { open: '11:00', close: '19:00' },      // Thursday
    { open: '11:00', close: '19:00' },      // Friday
    { open: '11:00', close: '19:00' },      // Saturday
  ],
};
window.WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Booking calendar: 30-minute slots. Slot index 0 is always 9:00 AM (bookings
// already saved use that numbering), so earlier times have negative indexes.
// A booking must start at or after opening and end by closing.
window.SLOT_MINUTES = 30;
window.SLOT_ORIGIN = 9 * 60;
const hoursToMin_ = (v) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '')); return m ? +m[1] * 60 + +m[2] : NaN; };
const fmtMin_ = (mins) => {
  const h = Math.floor(mins / 60) % 24, m = mins % 60, h12 = h % 12 || 12;
  return h12 + ':' + String(m).padStart(2, '0') + ' ' + (h >= 12 ? 'PM' : 'AM');
};
window.fmtMinutes = fmtMin_;
/** Cleans a saved hours doc; anything missing or broken falls back to closed. */
window.normalizeHours = (h) => {
  const src = h && Array.isArray(h.days) && h.days.length === 7 ? h.days : window.DEFAULT_HOURS.days;
  return {
    days: src.map((d) => {
      const o = hoursToMin_(d && d.open), c = hoursToMin_(d && d.close);
      return !d || d.closed || !(o >= 0) || !(c > o) || c > 24 * 60 ? { closed: true } : { open: d.open, close: d.close };
    }),
  };
};
window.HOURS = window.normalizeHours(window.DEFAULT_HOURS);
/** Replace the hours (e.g. once loaded from Firebase) and tell the page. */
window.applyHours = (h) => {
  window.HOURS = window.normalizeHours(h);
  window.dispatchEvent(new Event('hours-change'));
};
/** {closed, open, close} in minutes after midnight for a Date or weekday number (0 = Sunday). */
window.dayHours = (d) => {
  const x = window.HOURS.days[typeof d === 'number' ? d : d.getDay()];
  return x.closed ? { closed: true } : { closed: false, open: hoursToMin_(x.open), close: hoursToMin_(x.close) };
};
window.isClosedDay = (d) => window.dayHours(d).closed;
/** Bookable slot indexes for a day: first start .. end (exclusive, = closing). */
window.daySlotRange = (d) => {
  const h = window.dayHours(d);
  if (h.closed) return { first: 0, end: 0 };
  return { first: Math.ceil((h.open - window.SLOT_ORIGIN) / 30), end: Math.floor((h.close - window.SLOT_ORIGIN) / 30) };
};
/** Every start index of a day (a booking starting there still needs to end by closing). */
window.daySlots = (d) => { const r = window.daySlotRange(d), a = []; for (let i = r.first; i < r.end; i++) a.push(i); return a; };
/** Earliest opening / latest closing across the week, as slot indexes (for calendars). */
window.weekSlotRange = () => {
  let first = Infinity, end = -Infinity;
  for (let w = 0; w < 7; w++) { if (window.isClosedDay(w)) continue; const r = window.daySlotRange(w); first = Math.min(first, r.first); end = Math.max(end, r.end); }
  return first === Infinity ? { first: 0, end: 20 } : { first, end };
};
window.slotMinutes = (idx) => window.SLOT_ORIGIN + idx * 30;
/** "11:30 AM" for a slot index. */
window.slotLabel = (idx) => fmtMin_(window.slotMinutes(idx));
/** Label for the end of a booking: index of the first slot after it. */
window.slotEndLabel = (endIdx) => fmtMin_(window.slotMinutes(endIdx));
/** Hours grouped for display: [{ days: 'Mon – Sat', time: '11:00 AM – 7:00 PM' }, { days: 'Sunday', time: 'Closed' }]. */
window.hoursSummary = () => {
  const order = [1, 2, 3, 4, 5, 6, 0];          // Monday first
  const text = (w) => { const h = window.dayHours(w); return h.closed ? 'Closed' : fmtMin_(h.open) + ' – ' + fmtMin_(h.close); };
  const short = (w) => window.WEEKDAYS[w].slice(0, 3);
  const out = [];
  order.forEach((w) => {
    const t = text(w), last = out[out.length - 1];
    if (last && last.time === t) last.to = w; else out.push({ from: w, to: w, time: t });
  });
  return out.map((g) => ({
    days: g.from === g.to ? window.WEEKDAYS[g.from] : order.indexOf(g.to) - order.indexOf(g.from) === 1 ? short(g.from) + ' & ' + short(g.to) : short(g.from) + ' – ' + short(g.to),
    time: g.time,
  }));
};
/** The studio's own date and time (Richmond, VA), whatever the visitor's time zone:
 *  { key: 'YYYY-MM-DD', date: Date at local midnight of that day, mins: minutes after midnight }. */
window.SALON_TZ = 'America/New_York';
window.salonNow = () => {
  const now = new Date();
  try {
    const p = {};
    new Intl.DateTimeFormat('en-US', { timeZone: window.SALON_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now).forEach((x) => { p[x.type] = x.value; });
    return { key: `${p.year}-${p.month}-${p.day}`, date: new Date(+p.year, +p.month - 1, +p.day), mins: (+p.hour % 24) * 60 + +p.minute };
  } catch (_) {
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    return { key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, date: d, mins: now.getHours() * 60 + now.getMinutes() };
  }
};
/** Number of 30-min slots needed for a total duration in minutes (min 1). */
window.slotsFor = (minutes) => Math.max(1, Math.ceil((Number(minutes) || 0) / 30));
