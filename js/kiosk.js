// Self check-in kiosk (kiosk.html), for a tablet at the front desk.
// Check in: either "I have a booking" (tap your name on today's list → arrived) or
// walk-in: pick services → next available time (or a later one today) → name &
// phone → booked. Available times update live as the website or admin takes them. Bookings are saved like the website's (appointments + public
// slots), but already accepted and marked as coming from the kiosk.
// Check out: today's list of customers → tap your name → total + tip → pay by card on the
// Square Terminal (functions/index.js, simulated in the emulator) or with cash (confirmed on the
// kiosk and recorded straight away for staff to check in admin).
// The lists include online bookings, both accepted and still-pending requests.
//
// The tablet signs in once with a staff login that has the Kiosk section turned
// on (admin → Team). That login can create today's kiosk bookings and read today's
// pending and accepted ones (the lists show first name + last initial, never phones),
// but can't see other days or rewards members.
import { app, db, useEmulator } from './firebase-config.js';
import {
  collection, doc, getDoc, getDocs, updateDoc, onSnapshot, query, where, writeBatch, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import {
  getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut, onAuthStateChanged,
  reauthenticateWithCredential, EmailAuthProvider,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-functions.js';

// Must match isSuper() in firestore.rules and SUPER_ADMIN in js/admin.js.
const SUPER_ADMIN = 'admin@eyebrows.com';

const IDLE_WARN_MS = 90_000;
const IDLE_RESET_MS = 110_000;
const DONE_RESET_MS = 20_000;
const REFRESH_MS = 60_000;
const POLL_MS = 2_000;
const IDLE_STEPS = ['rewards-name', 'checkin', 'arrive', 'services', 'time', 'details', 'failed', 'lookup', 'bill', 'payfail'];
const LIST_STEPS = ['arrive', 'lookup'];            // screens showing today's live list
const TIME_STEPS = ['time', 'details', 'booking'];  // screens that keep today's times live
const CANCEL_MESSAGES = {
  TIMED_OUT: 'The card reader timed out.',
  BUYER_CANCELED: 'The payment was cancelled on the card reader.',
  SELLER_CANCELED: 'The payment was cancelled.',
};
const CAT_ICONS = { threading: 'gesture', tinting: 'palette', treatments: 'spa', other: 'auto_awesome' };

const root = document.getElementById('kiosk');
const overlay = document.getElementById('k-overlay');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => { n = Number(n) || 0; return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); };
const icon = (name, extra = '') => `<span class="material-symbols-outlined ${extra}" aria-hidden="true">${name}</span>`;
/** 10-digit US phone number, or null. */
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}
const fmtPhone = (d) => `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;

const auth = app && getAuth(app);
if (auth && useEmulator) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const fns = app && getFunctions(app);
if (fns && useEmulator) connectFunctionsEmulator(fns, '127.0.0.1', 5001);
const call = (fn, data) => httpsCallable(fns, fn)(data).then((res) => res.data);
/** A callable's own message, or a fallback for network/internal errors. */
const callError = (err, fallback) => (err?.code && !/internal|unavailable|unknown/.test(err.code) && err.message) || fallback;

// ---------- state ----------
let services = window.DEFAULT_SERVICES.slice();
let capacity = window.DEFAULT_BOOKING.capacity;
let occ = [];                 // today's bookings per slot index
let dayLoaded = false;
let step = 'loading';         // loading | setup | denied | welcome | unavailable
                              // check in: checkin (choice) | arrive (today's list) | arrived
                              //   walk-in: services | time | details | booking | done | failed
                              // check out: lookup (today's list) | bill | paying | paid | payfail | counter
let activeCat = null;
let sel = [];                 // chosen service ids
let time = null;              // chosen slot index (0 = 9:00 AM)
let name = '', phone = '';
let notice = '';              // message shown on the current step
let setupEmail = '';          // kept when a sign-in fails
let joinRewards = false;      // walk-in ticked "Join rewards" (functions/index.js → kioskJoinRewards)
let booked = null;
let lastActivity = Date.now();
let idleWarning = false;
let doneTimer = null;
let staffOpen = false, staffError = '';   // hidden staff menu (four-corner tap)
let cashConfirm = false;      // "Pay with cash" confirmation open over the bill
let shopProducts = [];        // merch on sale (admin → Shop → Products), for "Add products" on the bill
let picker = null;            // product picker over the bill: { productId } while choosing an option, {} otherwise
let bill = null;              // checkout: { id, name, timeLabel, items, total, canCard }
let payInfo = null;           // { amount (cents), simulated } once the Terminal has the payment
let paidInfo = null;          // { amount, tip } in cents
let tips = window.normalizeTips(null);   // admin → Settings → Kiosk tips
let tipPct = 0;               // chosen tip % on the bill
let tipOther = false, tipOtherText = '';   // "Other": the customer's own percentage
let payRun = 0;               // bumps to stop an old payment's polling
let guests = null;            // today's pending + accepted bookings, live (null = loading)
let guestsUnsub = null;
let slotsUnsub = null;        // today's taken times, live while picking a time
let arrivedInfo = null;       // { name, timeLabel, pending } after "I have a booking"

const chosen = () => sel.map((id) => services.find((s) => s.id === id)).filter(Boolean);
const total = () => Math.round(chosen().reduce((t, s) => t + (Number(s.price) || 0), 0) * 100) / 100;
const minutes = () => chosen().reduce((t, s) => t + window.serviceMinutes(s), 0);
const needSlots = () => window.slotsFor(minutes());
const today = () => window.salonNow();
const rangeLabel = (i) => window.slotLabel(i) + ' – ' + window.slotEndLabel(i + needSlots());
const categories = () => {
  const cats = Object.keys(window.SERVICE_CATEGORIES).filter((c) => services.some((s) => s.cat === c));
  if (services.some((s) => !window.SERVICE_CATEGORIES[s.cat])) cats.push('other');
  return cats;
};
const catLabel = (c) => window.SERVICE_CATEGORIES[c] || 'More Services';
const inCat = (c) => services.filter((s) => (window.SERVICE_CATEGORIES[s.cat] ? s.cat : 'other') === c);

/** Can a booking of the chosen length start at slot i today? */
function slotFree(i) {
  const now = today(), r = window.daySlotRange(now.date), n = needSlots();
  if (i < r.first || i + n > r.end) return false;
  if (window.slotMinutes(i) <= now.mins) return false;
  for (let j = i; j < i + n; j++) if ((occ[j] || 0) >= capacity) return false;
  return true;
}
const todaysSlots = () => window.daySlots(today().date);

// ---------- data ----------
async function loadMenu() {
  const [svc, hours, booking, tipDoc, merch] = await Promise.all([
    getDocs(collection(db, 'services')).catch(() => null),
    getDoc(doc(db, 'settings', 'hours')).catch(() => null),
    getDoc(doc(db, 'settings', 'booking')).catch(() => null),
    getDoc(doc(db, 'settings', 'tips')).catch(() => null),
    getDocs(query(collection(db, 'products'), where('active', '==', true))).catch(() => null),
  ]);
  const list = svc ? svc.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((s) => s.active !== false)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)) : [];
  if (list.length) services = list;
  if (hours?.exists()) window.applyHours(hours.data());
  capacity = Math.max(1, Number(booking?.exists() ? booking.data().capacity : 0) || window.DEFAULT_BOOKING.capacity);
  tips = window.normalizeTips(tipDoc?.exists() ? tipDoc.data() : null);
  if (merch) shopProducts = merch.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  // admin → Shop → Settings → "Sell products at the kiosk"
  const shopDoc = await getDoc(doc(db, 'settings', 'shop')).catch(() => null);
  if (shopDoc?.exists() && shopDoc.data().kiosk === false) shopProducts = [];
}

/** Taken seats per slot index for a day: { idx: Set(seat) }. */
async function readSeats(dateKey) {
  const snap = await getDocs(query(collection(db, 'slots'), where('date', '==', dateKey)));
  const seats = {};
  snap.docs.forEach((d) => { const s = d.data(); (seats[s.idx] ||= new Set()).add(s.seat); });
  return seats;
}

const slotTaken = () => Object.assign(new Error('That time was just booked.'), { code: 'slot-taken' });

/** Saves an accepted kiosk booking for today and blocks its time. Same shape as the website's. */
async function book() {
  const date = today().key, slotCount = needSlots();
  const seats = await readSeats(date);
  const slotIds = [];
  for (let j = time; j < time + slotCount; j++) {
    const taken = seats[j] || new Set();
    let seat = -1;
    for (let k = 0; k < capacity; k++) if (!taken.has(k)) { seat = k; break; }
    if (seat < 0) throw slotTaken();
    slotIds.push({ id: `${date}_${j}_${seat}`, idx: j, seat });
  }
  const ref = doc(collection(db, 'appointments'));
  const b = writeBatch(db);
  b.set(ref, {
    name, phone, email: null, notes: '',
    services: chosen().map((s) => ({ id: s.id, name: s.name, price: Number(s.price) || 0, duration: window.serviceMinutes(s) })),
    total: total(), duration: minutes(), date, startIdx: time, slotCount, timeLabel: rangeLabel(time),
    slotIds: slotIds.map((x) => x.id), status: 'accepted', source: 'kiosk', createdAt: serverTimestamp(), arrivedAt: serverTimestamp(),
  });
  slotIds.forEach((x) => b.set(doc(db, 'slots', x.id), { date, idx: x.idx, seat: x.seat, appt: ref.id }));
  try {
    await b.commit();
  } catch (err) {
    // Someone took the same seat a moment ago (the slot doc exists now, so the rules refuse it).
    if (err.code === 'permission-denied') {
      const now = await readSeats(date);
      if (slotIds.some((x) => now[x.idx]?.has(x.seat))) throw slotTaken();
    }
    throw err;
  }
  return ref.id;
}

// ---------- flow ----------
function go(next) {
  if (!LIST_STEPS.includes(next) && guestsUnsub) { guestsUnsub(); guestsUnsub = null; }
  if (!TIME_STEPS.includes(next) && slotsUnsub) { slotsUnsub(); slotsUnsub = null; }
  if (next !== 'bill') { cashConfirm = false; picker = null; }
  step = next;
  lastActivity = Date.now();
  idleWarning = false;
  render();
}

function reset() {
  clearTimeout(doneTimer);
  sel = []; time = null; name = ''; phone = ''; notice = ''; booked = null; activeCat = null; joinRewards = false;
  bill = null; payInfo = null; paidInfo = null; payRun++; cashConfirm = false;
  go('welcome');
  loadMenu().then(() => { if (step === 'welcome') render(); });
}

/** Time step, with today's taken times kept live (a booking on the website or in admin shows at once). */
function chooseTimeStep() {
  time = null;
  dayLoaded = false;   // never offer the last customer's view of the day
  go('time');
  slotsUnsub?.();
  slotsUnsub = onSnapshot(query(collection(db, 'slots'), where('date', '==', today().key)), (snap) => {
    occ = [];
    snap.docs.forEach((d) => { const x = d.data(); occ[x.idx] = (occ[x.idx] || 0) + 1; });
    dayLoaded = true;
    if (step === 'time') render();
  }, (err) => {
    console.warn('Could not load today’s times', err);
    dayLoaded = true;
    if (step === 'time') render();
  });
}

async function confirmBooking() {
  const n = name.trim().replace(/\s+/g, ' '), p = normPhone(phone);
  if (!n) { notice = 'Please enter your name.'; return render(); }
  if (!p) { notice = 'Please enter a 10-digit phone number.'; return render(); }
  name = n; phone = p; notice = '';
  go('booking');
  try {
    const id = await book();
    booked = { id, range: rangeLabel(time), soon: window.slotMinutes(time) - today().mins <= 30, rewards: null };
  } catch (err) {
    console.error('Kiosk booking failed', err);
    if (err.code === 'slot-taken') {
      notice = 'Sorry, that time was just taken. Please pick another.';
      await chooseTimeStep();
      return;
    }
    notice = err.code === 'permission-denied'
      ? 'This kiosk isn’t allowed to save bookings. Please ask a staff member.'
      : 'We couldn’t save your booking. Please check the internet connection or ask a staff member.';
    return go('failed');
  }
  if (joinRewards) return joinRewardsFor();
  showBooked();
}

function showBooked() {
  go('done');
  doneTimer = setTimeout(reset, DONE_RESET_MS);
}

/** After booking: create the rewards profile, or ask before renaming an existing one. */
async function joinRewardsFor(updateName) {
  go('booking');
  let r;
  try {
    r = await call('kioskJoinRewards', { apptId: booked.id, ...(updateName !== undefined && { updateName }) });
  } catch (err) {
    console.warn('kioskJoinRewards', err);
    booked.rewards = 'error';
    return showBooked();
  }
  if (r.status === 'name-mismatch') { booked.rewardsInitials = r.initials; return go('rewards-name'); }
  booked.rewards = r.status === 'created' ? 'created' : r.status === 'renamed' ? 'renamed' : 'member';
  showBooked();
}

// ---------- check out ----------
const cents = (n) => Math.round((Number(n) || 0) * 100);
const dollars = (c) => money((c || 0) / 100);

/** What today's booking costs at current prices (the server charges the same). */
function toBill(a) {
  let canCard = true;
  const items = (a.services || []).map((s) => {
    const cur = services.find((x) => x.id === s.id);
    if (!cur || !(Number(cur.price) > 0)) canCard = false;
    return { name: cur?.name || s.name, price: Number(cur ? cur.price : s.price) || 0 };
  });
  const sum = Math.round(items.reduce((t, i) => t + i.price, 0) * 100) / 100;
  return { id: a.id, ref: refNo(a.id), name: a.name, timeLabel: a.timeLabel, items, total: sum, canCard: canCard && items.length > 0, extras: [] };
}

/** Short reference shown on the check-in confirmation and the checkout list. */
const refNo = (id) => String(id).slice(0, 6).toUpperCase();
/** "Priya S." — enough to find yourself on a shared screen. */
const shortName = (n) => { const w = String(n || '').trim().split(/\s+/); return w[0] + (w.length > 1 ? ' ' + w[w.length - 1][0].toUpperCase() + '.' : ''); };
const clock = (ts) => ts?.toDate ? ts.toDate().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: window.SALON_TZ }) : '';

/** Opens a list screen (arrive / lookup) on today's pending and accepted bookings, kept live. */
function openList(next) {
  notice = ''; payRun++;
  if (!guestsUnsub) {
    guests = null;
    guestsUnsub = onSnapshot(
      query(collection(db, 'appointments'), where('date', '==', today().key), where('status', 'in', ['accepted', 'pending'])),
      (snap) => {
        guests = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
          .filter((a) => a.payment?.status !== 'paid')
          .sort((a, b) => a.startIdx - b.startIdx || (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
        if (LIST_STEPS.includes(step)) render();
      },
      (err) => {
        console.error('Today’s list failed', err);
        guests = [];
        notice = 'We couldn’t load today’s list. Please see the front desk.';
        if (LIST_STEPS.includes(step)) render();
      },
    );
  }
  go(next);
}
/** When someone checked in: stamped by "I have a booking", or the moment a kiosk walk-in booked. */
const arrivedAt = (a) => a.arrivedAt || (a.source === 'kiosk' ? a.createdAt : null);

/** "I have a booking": stamp arrival (staff see it in admin) and welcome them. */
function markArrived(id) {
  const a = guests?.find((g) => g.id === id);
  if (!a) return;
  arrivedInfo = { name: a.name, timeLabel: a.timeLabel, pending: a.status === 'pending' };
  go('arrived');
  updateDoc(doc(db, 'appointments', id), { arrivedAt: serverTimestamp() })
    .catch((err) => console.warn('Could not mark arrived', err));
  doneTimer = setTimeout(reset, DONE_RESET_MS);
}

function pickGuest(id) {
  const a = guests?.find((g) => g.id === id);
  if (!a) return;
  bill = toBill(a);
  // Something is always selected: the default, else No tip, else the first tip.
  tipPct = tips.default ?? (tips.noTip ? 0 : tips.options[0] ?? 0); tipOther = false; tipOtherText = '';
  go('bill');
}

/** Tip in cents for a percentage of the services (the server works it out the same way; no tip on merch). */
const tipCents = (pct) => Math.round(cents(bill.total) * pct / 100);
/** Merch added to the bill, in cents. */
const extrasCents = () => (bill?.extras || []).reduce((t, x) => t + cents(x.price) * x.qty, 0);
/** What they pay: services + merch + tip, in cents. */
const dueCents = (tip) => cents(bill.total) + extrasCents() + tip;
/** For the server: [{ productId, variantId, qty }]. */
const extrasForServer = () => (bill?.extras || []).map(({ productId, variantId, qty }) => ({ productId, variantId, qty }));
function addExtra(p, v) {
  const line = bill.extras.find((x) => x.productId === p.id && x.variantId === v.id);
  const max = Math.min(window.SHOP_MAX_QTY, window.variantStock(v) ?? window.SHOP_MAX_QTY);
  if (line) line.qty = Math.min(max, line.qty + 1);
  else bill.extras.push({ productId: p.id, variantId: v.id, name: p.name, variant: v.name || '', price: Number(v.price), qty: 1 });
  picker = null;
  renderOverlay(); render();
}
/** The chosen tip %, or null while "Other" holds something that isn't a valid percentage. */
function chosenTip() {
  if (!tipOther) return tipPct;
  const n = Number(tipOtherText);
  return tipOtherText.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= window.MAX_TIP_PERCENT ? Math.round(n * 10) / 10 : null;
}
/** Updates the tip and total lines while "Other" is typed, without redrawing the keyboard away. */
function refreshTipTotals() {
  const pct = chosenTip(), ok = pct !== null;
  const tip = ok ? tipCents(pct) : 0;
  document.getElementById('k-bill-tip').textContent = ok ? dollars(tip) : '—';
  document.getElementById('k-bill-tip-label').textContent = ok ? `Tip (${pct}%)` : 'Tip';
  document.getElementById('k-bill-total').textContent = dollars(dueCents(tip));
  ['k-pay-card', 'k-pay-cash'].forEach((id) => {
    const pay = document.getElementById(id);
    pay.disabled = !ok;
    pay.querySelector('.k-pay-amt').textContent = dollars(dueCents(tip));
  });
  document.getElementById('k-tip-hint').textContent = ok ? '' : `Enter a percentage from 0 to ${window.MAX_TIP_PERCENT}.`;
}

async function payByCard() {
  const pct = chosenTip();
  if (pct === null) return;
  const run = ++payRun;
  payInfo = null; notice = '';
  go('paying');
  try {
    payInfo = await call('kioskPay', { apptId: bill.id, tipPercent: pct, products: extrasForServer() });
  } catch (err) {
    if (run !== payRun) return;
    console.error('kioskPay failed', err);
    notice = callError(err, 'We couldn’t reach the card reader. Please try again or pay at the counter.');
    return go('payfail');
  }
  if (run !== payRun) return;
  render();
  // Poll until the Terminal finishes, like the momo kiosk.
  while (run === payRun && step === 'paying') {
    await new Promise((res) => setTimeout(res, POLL_MS));
    if (run !== payRun || step !== 'paying') return;
    const st = await call('kioskPayStatus', { apptId: bill.id }).catch((err) => { console.warn('kioskPayStatus', err); return null; });
    if (run !== payRun || step !== 'paying' || !st) continue;
    if (st.status === 'COMPLETED') {
      paidInfo = { amount: st.amount, tip: st.tip || 0, rewards: st.rewards || null };
      go('paid');
      celebrate();
      doneTimer = setTimeout(reset, DONE_RESET_MS);
      return;
    }
    if (st.status === 'CANCELED') {
      notice = CANCEL_MESSAGES[st.cancelReason] || 'The payment didn’t go through.';
      return go('payfail');
    }
  }
}

// ---------- payment complete ----------
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let confettiRaf = 0;

/** Confetti, a little buzz and the amount counting up, once Square confirms the payment. */
function celebrate() {
  navigator.vibrate?.([40, 60, 40]);
  if (reducedMotion()) return;
  launchConfetti();
  const el = document.getElementById('k-paid-amt');
  const end = paidInfo.amount + paidInfo.tip, t0 = performance.now(), ms = 1100;
  (function tick(t) {
    if (!el.isConnected) return;
    const k = Math.min(1, (t - t0) / ms), eased = 1 - Math.pow(1 - k, 3);
    el.textContent = dollars(Math.round(end * eased));
    if (k < 1) requestAnimationFrame(tick);
  })(t0);
}

/** Same confetti as the website's booking confirmation, from the check mark and both bottom corners. */
function launchConfetti() {
  const c = document.getElementById('k-confetti'), w = innerWidth, h = innerHeight, dpr = devicePixelRatio || 1;
  c.width = w * dpr; c.height = h * dpr;
  const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cols = ['#a82a55', '#c9446d', '#e9c176', '#ffdea5', '#7d4c6f', '#ffd9df'];
  const piece = (ox, oy, angle, spread, speed, i) => {
    const a = angle + (Math.random() - 0.5) * spread, v = speed * (0.55 + Math.random() * 0.6);
    return { x: ox, y: oy, vx: Math.cos(a) * v, vy: Math.sin(a) * v, w: 7 + Math.random() * 8, h: 4 + Math.random() * 5,
      c: cols[i % cols.length], rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.35, round: Math.random() < 0.3 };
  };
  const ps = [
    ...Array.from({ length: 120 }, (_, i) => piece(w / 2, h * 0.2, -Math.PI / 2, Math.PI * 2, 12, i)),     // from the check mark
    ...Array.from({ length: 70 }, (_, i) => piece(0, h, -Math.PI / 3.2, 0.7, 26, i)),                    // bottom left
    ...Array.from({ length: 70 }, (_, i) => piece(w, h, -Math.PI + Math.PI / 3.2, 0.7, 26, i)),          // bottom right
  ];
  const t0 = performance.now(), ms = 3200;
  cancelAnimationFrame(confettiRaf);
  (function frame(t) {
    const k = (t - t0) / ms;
    x.clearRect(0, 0, w, h);
    if (k >= 1 || step !== 'paid') return;
    ps.forEach((p) => {
      p.vx *= 0.985; p.vy = p.vy * 0.985 + 0.32; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
      x.save(); x.globalAlpha = Math.min(1, (1 - k) * 2); x.translate(p.x, p.y); x.rotate(p.rot); x.fillStyle = p.c;
      if (p.round) { x.beginPath(); x.arc(0, 0, p.h / 1.4, 0, 7); x.fill(); } else x.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.rot * 2)));
      x.restore();
    });
    confettiRaf = requestAnimationFrame(frame);
  })(t0);
}

async function cancelCardPayment(btn) {
  btn.disabled = true; btn.textContent = 'Cancelling…';
  // The Terminal then reports CANCELED, which ends the polling.
  await call('kioskPayCancel', { apptId: bill.id }).catch((err) => console.warn('kioskPayCancel', err));
}

/** "Pay with cash", after the customer confirms: recorded as paid at once (staff check it in admin). */
async function payByCash() {
  const pct = chosenTip();
  if (pct === null) return;
  cashConfirm = false; payRun++; notice = '';
  go('paying-cash');
  try {
    const r = await call('kioskPayCash', { apptId: bill.id, tipPercent: pct, products: extrasForServer() });
    paidInfo = { amount: r.amount, tip: r.tip || 0, rewards: r.rewards || null, cash: true };
    go('paid');
    celebrate();
    doneTimer = setTimeout(reset, DONE_RESET_MS);
  } catch (err) {
    console.error('kioskPayCash failed', err);
    notice = callError(err, 'We couldn’t record the payment. Please see the front desk.');
    go('payfail');
  }
}

/** Only when the kiosk can't price the bill (a service changed): send them to the front desk. */
async function payAtCounter() {
  // Lets staff know in admin (Ready to pay). The screen says the same either way.
  await updateDoc(doc(db, 'appointments', bill.id), { checkoutAt: serverTimestamp() })
    .catch((err) => console.warn('Could not mark ready to pay', err));
  go('counter');
  doneTimer = setTimeout(reset, DONE_RESET_MS);
}

/** One row on today's lists: short name, tags, services, reference, check-in state and time. */
function guestRow(a, act) {
  const inAt = arrivedAt(a);
  const tags = [
    a.status === 'pending' ? '<span class="k-tag">Request</span>' : '',
    a.checkoutAt ? '<span class="k-tag">Ready to pay</span>' : '',
  ].join(' ');
  return `<button class="k-guest" data-act="${act}" data-id="${esc(a.id)}">
    <span class="k-guest-main">
      <span class="k-guest-name">${esc(shortName(a.name))} ${tags}</span>
      <span class="k-guest-svcs">${esc((a.services || []).map((x) => x.name).join(' · '))}</span>
    </span>
    <span class="k-guest-meta">
      <span class="k-guest-ref">#${refNo(a.id)}</span>
      <span>${inAt ? `Checked in ${clock(inAt)}` : 'Not checked in yet'}</span>
      <span class="k-muted">${esc(a.timeLabel)}</span>
    </span>
    ${icon('chevron_right', 'k-muted')}
  </button>`;
}

// ---------- screens ----------
const topBar = (back, label) => `
  <header class="k-topbar">
    ${back ? `<button class="k-back" data-act="${back}">${icon('chevron_left')} Back</button>` : '<span></span>'}
    <span class="k-topbar-brand">New Special Eyebrows &amp; Beauty</span>
    <span class="k-topbar-step">${label || ''}</span>
  </header>`;

const summary = () => `
  <div class="k-summary">
    ${chosen().map((s) => `<div><span>${esc(s.name)}</span><span>${money(s.price)}</span></div>`).join('')}
    <div class="total"><span>Total · ${minutes()} min</span><span>${money(total())}</span></div>
  </div>`;

const screens = {
  loading: () => `<div class="k-screen k-center"><div class="k-spin dark"></div></div>`,

  unavailable: () => `
    <div class="k-screen k-center">
      <img src="favicon.svg" alt="" class="k-logo">
      <h1 class="k-question">Check-in is unavailable</h1>
      <p class="k-lead k-muted">Please see the front desk. Thank you!</p>
    </div>`,

  setup: () => `
    <div class="k-screen k-center">
      <form class="k-dialog" id="k-setup">
        <img src="favicon.svg" alt="" class="k-logo">
        <h2>Kiosk setup</h2>
        <p class="k-muted">Staff: sign in with the kiosk login to turn this screen into a check-in kiosk. It stays signed in.</p>
        <input class="k-input" name="email" type="email" autocomplete="username" placeholder="Kiosk email" value="${esc(setupEmail)}" required style="font-size:1.2rem;min-height:64px">
        <input class="k-input" name="pass" type="password" autocomplete="current-password" placeholder="Password" required style="font-size:1.2rem;min-height:64px">
        ${notice ? `<div class="k-error">${esc(notice)}</div>` : ''}
        <button class="k-btn primary lg" type="submit">Start kiosk</button>
      </form>
    </div>`,

  denied: () => `
    <div class="k-screen k-center">
      <div class="k-dialog">
        <span class="material-symbols-outlined k-muted" style="font-size:48px" aria-hidden="true">lock</span>
        <h2>No kiosk access</h2>
        <p class="k-muted"><b>${esc(auth.currentUser?.email)}</b> can’t run the kiosk yet. In admin → <b>Team</b>, turn on <b>Kiosk</b> for this login. This screen checks again when you tap below.</p>
        <div class="k-row">
          <button class="k-btn ghost lg" data-act="signout">Use another login</button>
          <button class="k-btn primary lg" data-act="recheck">Check again</button>
        </div>
      </div>
    </div>`,

  welcome: () => `
    <div class="k-welcome">
      <div class="k-welcome-body">
        <span class="k-overline">New Special Eyebrows &amp; Beauty</span>
        <h1>Welcome in.<br><em>How can we help today?</em></h1>
        <div class="k-welcome-actions">
          <button class="k-btn primary xl k-pulse" data-act="checkin">${icon('touch_app')} Touch to check in</button>
          <button class="k-btn light xl" data-act="checkout">${icon('credit_card')} Touch to check out</button>
        </div>
      </div>
    </div>`,

  services: () => {
    const cats = categories();
    if (!cats.includes(activeCat)) activeCat = cats[0];
    return `
    <div class="k-menu">
      <aside class="k-rail">
        <div class="k-rail-brand"><img src="favicon.svg" alt=""><span>New Special<br>Eyebrows &amp; Beauty</span></div>
        ${cats.map((c) => `<button class="k-rail-item${c === activeCat ? ' active' : ''}" data-act="cat" data-id="${c}">${icon(CAT_ICONS[c] || CAT_ICONS.other)}<span>${esc(catLabel(c))}</span></button>`).join('')}
      </aside>
      <main class="k-menu-main">
        <p class="k-overline">Step 1 of 3</p>
        <h1 class="k-menu-title">What are we doing today?</h1>
        <p class="k-muted">Tap every service you’d like. You can pick more than one.</p>
        <div class="k-grid">
          ${inCat(activeCat).map((s) => {
            const on = sel.includes(s.id);
            return `<button class="k-tile${on ? ' on' : ''}" data-act="svc" data-id="${esc(s.id)}" aria-pressed="${on}">
              <span class="k-tile-check">${icon('check')}</span>
              ${icon(CAT_ICONS[s.cat] || CAT_ICONS.other, 'k-tile-icon')}
              <span class="k-tile-name">${esc(s.name)}</span>
              <span class="k-tile-meta"><span class="k-muted">${window.serviceMinutes(s)} min</span><span class="k-tile-price">${money(s.price)}</span></span>
            </button>`;
          }).join('')}
        </div>
      </main>
      <footer class="k-footer k-menu-bar">
        <button class="k-btn ghost" data-act="reset">Start over</button>
        <div class="k-footer-total">
          <span class="k-muted">${sel.length ? `${sel.length} service${sel.length > 1 ? 's' : ''} · ${minutes()} min` : 'No services picked yet'}</span>
          <strong>${money(total())}</strong>
        </div>
        <button class="k-btn primary lg" data-act="to-time" ${sel.length ? '' : 'disabled'}>Choose a time ${icon('arrow_forward')}</button>
      </footer>
    </div>`;
  },

  time: () => {
    const body = (() => {
      if (!dayLoaded) return '<div class="k-center"><div class="k-spin dark"></div><p class="k-muted">Checking today’s times…</p></div>';
      const now = today();
      if (window.isClosedDay(now.date)) return '<div class="k-center"><h2 class="k-question">We’re closed today</h2><p class="k-lead k-muted">Please see the front desk.</p></div>';
      const idxs = todaysSlots(), free = idxs.filter(slotFree);
      if (!free.length) return '<div class="k-center"><h2 class="k-question">No times left today</h2><p class="k-lead k-muted">Please see the front desk and we’ll fit you in if we can.</p></div>';
      const next = free[0], later = idxs.filter((i) => i > next && window.slotMinutes(i) > now.mins);
      const wait = window.slotMinutes(next) - now.mins;
      return `
        ${notice ? `<div class="k-error">${esc(notice)}</div>` : ''}
        <button class="k-next" data-act="time" data-id="${next}">
          ${icon('bolt')}
          <span class="k-grow"><span>Next available${wait <= 30 ? ' · about ' + wait + ' min' : ''}</span><strong>${rangeLabel(next)}</strong></span>
          ${icon('arrow_forward')}
        </button>
        ${later.length ? `<p class="k-slots-label">Or pick a later time today</p>
        <div class="k-slots">${later.map((i) => {
          const ok = slotFree(i);
          return `<button class="k-slot" data-act="time" data-id="${i}" ${ok ? '' : `disabled aria-label="${window.slotLabel(i)} unavailable"`}>${window.slotLabel(i)}</button>`;
        }).join('')}</div>` : ''}`;
    })();
    return `
    <div class="k-screen">
      ${topBar('to-services', 'Step 2 of 3')}
      <div class="k-time k-grow">
        <h1 class="k-question" style="text-align:center">When would you like to start?</h1>
        <p class="k-muted">${minutes()} min · ${esc(chosen().map((s) => s.name).join(', '))}</p>
        ${body}
      </div>
    </div>`;
  },

  details: () => `
    <div class="k-screen">
      ${topBar('to-time', 'Step 3 of 3')}
      <div class="k-center k-grow" style="overflow-y:auto">
        <h1 class="k-question">Who are we seeing?</h1>
        <div class="k-field"><label for="k-name">First name</label>
          <input class="k-input" id="k-name" value="${esc(name)}" maxlength="40" autocomplete="off" autocapitalize="words" placeholder="Your name"></div>
        <div class="k-field"><label for="k-phone">Phone number</label>
          <input class="k-input" id="k-phone" value="${esc(phone)}" type="tel" inputmode="numeric" maxlength="16" autocomplete="off" placeholder="(804) 555-0123"></div>
        <label class="k-join">
          <input type="checkbox" id="k-join" ${joinRewards ? 'checked' : ''}>
          <span>${icon('loyalty')}<b>Join our rewards</b> · earn points and a free visit with your phone number</span>
        </label>
        <p class="k-muted">We only use your number for this visit and, if you join, your rewards.</p>
        <div id="k-notice">${notice ? `<div class="k-error">${esc(notice)}</div>` : ''}</div>
      </div>
      <footer class="k-footer">
        <div class="k-footer-total">
          <span class="k-muted">Today · ${rangeLabel(time)} · ${minutes()} min</span>
          <strong>${money(total())}</strong>
        </div>
        <button class="k-btn primary lg" data-act="confirm" id="k-confirm">${icon('check_circle')} Book it</button>
      </footer>
    </div>`,

  checkin: () => `
    <div class="k-screen">
      ${topBar('reset', 'Check in')}
      <div class="k-center k-grow">
        <h1 class="k-question">Did you book ahead?</h1>
        <div class="k-choice">
          <button class="k-choice-card" data-act="arrive">${icon('event_available')}<strong>I have a booking</strong><span>Booked online or by phone</span></button>
          <button class="k-choice-card" data-act="start">${icon('directions_walk')}<strong>I’m a walk-in</strong><span>Pick your services and a time</span></button>
        </div>
      </div>
    </div>`,

  arrive: () => {
    const list = (guests || []).filter((a) => !arrivedAt(a));
    const rows = list.map((a) => guestRow(a, 'arrived-pick')).join('');
    return `
    <div class="k-screen">
      ${topBar('checkin', 'Check in')}
      <div class="k-time k-grow">
        <h1 class="k-question" style="text-align:center">Tap your name to check in</h1>
        <p class="k-muted">Today’s bookings from our website and the studio.</p>
        ${notice ? `<div class="k-error">${esc(notice)}</div>` : ''}
        ${guests === null ? '<div class="k-spin dark"></div>'
          : rows ? `<div class="k-guests">${rows}</div>`
          : `<p class="k-lead k-muted" style="text-align:center">We can’t find any other bookings for today.</p>
             <button class="k-btn primary lg" data-act="start">${icon('directions_walk')} Check in as a walk-in</button>`}
      </div>
    </div>`;
  },

  arrived: () => `
    <div class="k-screen k-center">
      <svg class="k-check" viewBox="0 0 140 140" aria-hidden="true"><circle cx="70" cy="70" r="66"/><path d="M44 72 l18 18 l36 -38"/></svg>
      <p class="k-overline k-rise d1">You’re checked in</p>
      <h1 class="k-question k-rise d1">Welcome, ${esc(arrivedInfo.name.split(' ')[0])}!</h1>
      <p class="k-when k-rise d2">${esc(arrivedInfo.timeLabel)}</p>
      <p class="k-lead k-rise d3">${arrivedInfo.pending
        ? 'We’ve let the team know you’re here. They’ll confirm your booking in a moment.'
        : 'Please take a seat. We’ll be with you shortly.'}</p>
      <button class="k-btn primary lg k-rise d4" data-act="reset">Done</button>
      <div class="k-return k-rise d4"><span style="animation-duration:${DONE_RESET_MS}ms"></span></div>
    </div>`,

  lookup: () => {
    const rows = (guests || []).map((a) => guestRow(a, 'guest')).join('');
    return `
    <div class="k-screen">
      ${topBar('reset', 'Check out')}
      <div class="k-time k-grow">
        <h1 class="k-question" style="text-align:center">Tap your name to check out</h1>
        <p class="k-muted">Your reference number is on your check-in screen.</p>
        ${notice ? `<div class="k-error">${esc(notice)}</div>` : ''}
        ${guests === null ? '<div class="k-spin dark"></div>'
          : rows ? `<div class="k-guests">${rows}</div>`
          : '<p class="k-lead k-muted" style="text-align:center">No one is waiting to check out right now.<br>Please see the front desk.</p>'}
      </div>
    </div>`;
  },

  bill: () => {
    const pct = chosenTip(), tip = bill.canCard && pct !== null ? tipCents(pct) : 0;
    const tipBtn = (label, sub, on, act, id = '') =>
      `<button class="k-tip${on ? ' on' : ''}" data-act="${act}" ${id !== '' ? `data-id="${id}"` : ''} aria-pressed="${on}"><strong>${label}</strong>${sub ? `<span>${sub}</span>` : ''}</button>`;
    return `
    <div class="k-screen">
      ${topBar('checkout', 'Check out')}
      <div class="k-center k-grow" style="overflow-y:auto;justify-content:flex-start">
        <p class="k-overline">Today · ${esc(bill.timeLabel)} · #${esc(bill.ref)}</p>
        <h1 class="k-question">Thanks for coming in, ${esc(bill.name.split(' ')[0])}!</h1>
        <div class="k-summary">
          ${bill.items.map((i) => `<div><span>${esc(i.name)}</span><span>${money(i.price)}</span></div>`).join('')}
          ${bill.extras.length ? `<p class="k-merch-head">Products</p>${bill.extras.map((x, i) => `<div><span>${x.qty} × ${esc(x.name)}${x.variant ? ` · ${esc(x.variant)}` : ''}</span>
            <span>${money(x.price * x.qty)} <button class="k-merch-x" data-act="merch-remove" data-id="${i}" aria-label="Remove ${esc(x.name)}">${icon('close')}</button></span></div>`).join('')}` : ''}
          ${bill.canCard ? `<div class="sub"><span>Subtotal</span><span>${dollars(cents(bill.total) + extrasCents())}</span></div>
          <div><span id="k-bill-tip-label">${pct !== null ? `Tip (${pct}%)` : 'Tip'}</span><span id="k-bill-tip">${pct !== null ? dollars(tip) : '—'}</span></div>` : ''}
          <div class="total"><span>Total</span><span id="k-bill-total">${dollars(dueCents(tip))}</span></div>
        </div>
        ${bill.canCard && shopProducts.some(window.productInStock) ? `<button class="k-btn ghost" data-act="merch-open">${icon('add_shopping_cart')} Add products</button>` : ''}
        ${bill.canCard ? `
        <div class="k-tips">
          <p class="k-slots-label">Add a tip for your artist${bill.extras.length ? ' (on services)' : ''}</p>
          <div class="k-tip-row">
            ${tips.noTip ? tipBtn('No tip', '', !tipOther && tipPct === 0, 'tip', 0) : ''}
            ${tips.options.map((p) => tipBtn(`${p}%`, dollars(tipCents(p)), !tipOther && tipPct === p, 'tip', p)).join('')}
            ${tipBtn('Other', tipOther ? '' : 'Your %', tipOther, 'tip-other')}
          </div>
          ${tipOther ? `<div class="k-tip-other">
            <input id="k-tip-other" class="k-input" type="text" inputmode="decimal" maxlength="5" autocomplete="off" placeholder="0" value="${esc(tipOtherText)}"><span>%</span>
          </div>` : ''}
          <p id="k-tip-hint" class="k-error-text">${tipOther && pct === null && tipOtherText ? `Enter a percentage from 0 to ${window.MAX_TIP_PERCENT}.` : ''}</p>
        </div>` : '<p class="k-muted">Please pay this one at the front desk.</p>'}
      </div>
      <footer class="k-footer">
        <span class="k-grow"></span>
        ${bill.canCard ? `
        <button class="k-btn ghost lg" data-act="pay-cash-ask" id="k-pay-cash" ${pct === null ? 'disabled' : ''}>${icon('payments')} Pay <span class="k-pay-amt">${dollars(dueCents(tip))}</span> with cash</button>
        <button class="k-btn primary lg" data-act="pay-card" id="k-pay-card" ${pct === null ? 'disabled' : ''}>${icon('credit_card')} Pay <span class="k-pay-amt">${dollars(dueCents(tip))}</span> by card</button>`
        : '<button class="k-btn primary lg" data-act="pay-counter">Pay at the front desk</button>'}
      </footer>
    </div>`;
  },

  paying: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon wait">${icon('credit_card')}</div>
      <h1 class="k-question">${payInfo ? 'Please pay on the card reader' : 'Sending to the card reader…'}</h1>
      <p class="k-lead k-muted">Tap, insert or swipe your card on the reader next to this screen.</p>
      <div class="k-summary"><div class="total" style="margin:0;padding:0;border:0"><span>Total</span><span>${payInfo ? dollars(payInfo.amount + payInfo.tip) : '…'}</span></div></div>
      ${payInfo?.simulated ? `
        <div class="k-sim">
          <p class="k-overline">Simulated card reader · emulator only</p>
          <div class="k-row">
            <button class="k-btn ghost" data-act="sim" data-id="decline">Decline</button>
            <button class="k-btn primary" data-act="sim" data-id="approve">Approve</button>
          </div>
        </div>` : ''}
      ${payInfo ? '<button class="k-btn ghost lg" data-act="pay-cancel">Cancel payment</button>' : '<div class="k-spin dark"></div>'}
    </div>`,

  paid: () => `
    <div class="k-screen k-center">
      <svg class="k-check" viewBox="0 0 140 140" aria-hidden="true"><circle cx="70" cy="70" r="66"/><path d="M44 72 l18 18 l36 -38"/></svg>
      <p class="k-overline k-rise d1">Payment complete</p>
      <h1 class="k-question k-rise d1">Thank you, ${esc(bill.name.split(' ')[0])}!</h1>
      <p class="k-amount k-rise d2" id="k-paid-amt" aria-label="Paid ${dollars(paidInfo.amount + paidInfo.tip)}">${dollars(paidInfo.amount + paidInfo.tip)}</p>
      ${paidInfo.tip ? `<p class="k-thanks-tip k-rise d3">${icon('favorite')} Your ${dollars(paidInfo.tip)} tip goes to your artist. Thank you!</p>` : ''}
      ${paidInfo.rewards ? `<p class="k-thanks-tip k-rise d3">${icon('loyalty')} ${paidInfo.rewards.rewardEarned
        ? `Reward unlocked: ${esc(paidInfo.rewards.rewardText)}!`
        : `+${paidInfo.rewards.earned} points (${paidInfo.rewards.points} total) · ${paidInfo.rewards.punches} of ${paidInfo.rewards.visitsForReward} visits`}</p>` : ''}
      <p class="k-lead k-rise d3">${paidInfo.cash ? 'Paid in cash. ' : ''}You’re all set. We hope to see you again soon.</p>
      <button class="k-btn primary lg k-rise d4" data-act="reset">Done</button>
      <div class="k-return k-rise d4" title="Returns to the start by itself"><span style="animation-duration:${DONE_RESET_MS}ms"></span></div>
    </div>`,

  payfail: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon err">${icon('close')}</div>
      <h1 class="k-question">Payment not completed</h1>
      <p class="k-lead">${esc(notice)} You haven’t been charged.</p>
      <div class="k-row">
        ${bill.canCard
          ? `<button class="k-btn ghost lg" data-act="pay-cash-ask">${icon('payments')} Pay with cash</button>
             <button class="k-btn primary lg" data-act="pay-card">${icon('credit_card')} Pay by card</button>`
          : '<button class="k-btn primary lg" data-act="pay-counter">Pay at the front desk</button>'}
      </div>
    </div>`,

  'paying-cash': () => `
    <div class="k-screen k-center">
      <div class="k-spin dark"></div>
      <h1 class="k-question">Recording your payment…</h1>
    </div>`,

  counter: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon wait">${icon('point_of_sale')}</div>
      <h1 class="k-question">Please pay at the front desk</h1>
      <p class="k-when">${money(bill.total)}</p>
      <p class="k-lead">We’ve let the team know you’re ready. Thank you, ${esc(bill.name.split(' ')[0])}!</p>
      <button class="k-btn primary lg" data-act="reset">Done</button>
    </div>`,

  booking: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon wait">${icon('hourglass_top')}</div>
      <h1 class="k-question">Saving your booking…</h1>
    </div>`,

  done: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon ok">${icon('check')}</div>
      <p class="k-overline">You’re booked</p>
      <h1 class="k-question">Thank you, ${esc(name.split(' ')[0])}!</h1>
      <p class="k-when">${esc(booked.range)}</p>
      <p class="k-lead">${booked.soon ? 'Please take a seat. We’ll be with you shortly.' : 'You’re welcome to wait or come back a few minutes before your time.'}</p>
      ${booked.rewards ? `<p class="k-thanks-tip">${icon('loyalty')} ${{
        created: 'Welcome to rewards! You’ll earn points on every visit.',
        member: 'You’re a rewards member. This visit earns points.',
        renamed: 'Rewards updated with your name. This visit earns points.',
        error: 'We couldn’t add you to rewards. Please ask the front desk.',
      }[booked.rewards]}</p>` : ''}
      ${summary()}
      <p class="k-muted">You’ll pay after your service. Reference #${esc(refNo(booked.id))}</p>
      <button class="k-btn primary lg" data-act="reset">Done</button>
    </div>`,

  'rewards-name': () => `
    <div class="k-screen k-center">
      <div class="k-status-icon wait">${icon('loyalty')}</div>
      <p class="k-overline">You’re booked · one quick question</p>
      <h1 class="k-question">This number already has a rewards account</h1>
      <p class="k-lead">It’s under a different name (<b>${esc(booked.rewardsInitials)}</b>). Should we change it to <b>${esc(name)}</b>?</p>
      <div class="k-row">
        <button class="k-btn ghost lg" data-act="rewards-keep">Keep the existing name</button>
        <button class="k-btn primary lg" data-act="rewards-rename">Update to ${esc(name.split(' ')[0])}</button>
      </div>
      <p class="k-muted">Either way, your visit counts towards that account.</p>
    </div>`,

  failed: () => `
    <div class="k-screen k-center">
      <div class="k-status-icon err">${icon('close')}</div>
      <h1 class="k-question">Booking not saved</h1>
      <p class="k-lead">${esc(notice)}</p>
      <div class="k-row">
        <button class="k-btn ghost lg" data-act="reset">Start over</button>
        <button class="k-btn primary lg" data-act="retry">Try again</button>
      </div>
    </div>`,
};

function render() {
  root.innerHTML = screens[step]();
  renderOverlay();
  if (step === 'details') {
    const el = document.getElementById(name ? 'k-phone' : 'k-name');
    el?.focus();
  }
  if (step === 'setup') root.querySelector(setupEmail ? '[name=pass]' : '[name=email]')?.focus();
}

function renderOverlay() {
  if (picker && step === 'bill') {
    const chosen = picker.productId && shopProducts.find((p) => p.id === picker.productId);
    const inBill = (p, v) => bill.extras.filter((x) => x.productId === p.id && x.variantId === v.id).reduce((t, x) => t + x.qty, 0);
    const room = (p, v) => window.variantInStock(v) && inBill(p, v) < Math.min(window.SHOP_MAX_QTY, window.variantStock(v) ?? window.SHOP_MAX_QTY);
    overlay.innerHTML = `
      <div class="k-overlay">
        <div class="k-dialog k-merch-dialog">
          <h2>${chosen ? esc(chosen.name) : 'Add products'}</h2>
          ${chosen ? `<div class="k-merch-opts">${chosen.variants.map((v) => `<button class="k-tip" data-act="merch-variant" data-id="${esc(v.id)}" ${room(chosen, v) ? '' : 'disabled'}><strong>${esc(v.name || 'Standard')}</strong><span>${window.variantInStock(v) ? money(v.price) : 'Sold out'}</span></button>`).join('')}</div>`
            : `<div class="k-merch-grid">${shopProducts.map((p) => {
              const can = p.variants.some((v) => room(p, v)), img = window.productImage(p);
              return `<button class="k-merch-card" data-act="merch-pick" data-id="${esc(p.id)}" ${can ? '' : 'disabled'}>
                <span class="k-merch-img">${img ? `<img src="${esc(img)}" alt="">` : icon('spa')}</span>
                <b>${esc(p.name)}</b><span>${window.productInStock(p) ? window.productPriceLabel(p) : 'Sold out'}</span></button>`;
            }).join('')}</div>`}
          <button class="k-btn ghost lg" data-act="${chosen ? 'merch-open' : 'merch-close'}">${chosen ? 'Back' : 'Done'}</button>
        </div>
      </div>`;
  } else if (cashConfirm && step === 'bill') {
    const pct = chosenTip(), due = dollars(dueCents(tipCents(pct || 0)));
    overlay.innerHTML = `
      <div class="k-overlay">
        <div class="k-dialog">
          ${icon('payments', 'k-cash-icon')}
          <h2>Paying ${due} in cash</h2>
          <p class="k-muted">Please hand <b>${due}</b>${pct ? ` (including your ${pct}% tip)` : ''} to the front desk, then tap <b>I’ve paid</b>. We’ll mark your visit as paid.</p>
          <div class="k-row">
            <button class="k-btn ghost lg" data-act="pay-cash-back">Back</button>
            <button class="k-btn primary lg" data-act="pay-cash">I’ve paid ${due}</button>
          </div>
        </div>
      </div>`;
  } else if (staffOpen) {
    overlay.innerHTML = `
      <div class="k-overlay">
        <form class="k-dialog" id="k-staff">
          <h2>Staff</h2>
          <p class="k-muted">Kiosk signed in as <b>${esc(auth.currentUser?.email)}</b>.</p>
          <input class="k-input" name="pass" type="password" autocomplete="current-password" placeholder="Password to sign out" style="font-size:1.2rem;min-height:64px">
          ${staffError ? `<div class="k-error">${esc(staffError)}</div>` : ''}
          <div class="k-row">
            <button class="k-btn ghost" type="button" data-act="staff-close">Close</button>
            <button class="k-btn ghost" type="button" data-act="reload">Reload</button>
            <button class="k-btn primary" type="submit">Sign out kiosk</button>
          </div>
        </form>
      </div>`;
  } else if (idleWarning) {
    overlay.innerHTML = `
      <div class="k-overlay">
        <div class="k-dialog">
          <h2>Need more time?</h2>
          <p class="k-muted">Your check-in will be cleared soon.</p>
          <button class="k-btn primary lg" data-act="more-time">Yes, I need more time</button>
        </div>
      </div>`;
  } else {
    overlay.innerHTML = '';
  }
}

// ---------- events ----------
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case 'start': go('services'); break;
    case 'checkin': notice = ''; go('checkin'); break;
    case 'arrive': openList('arrive'); break;
    case 'arrived-pick': markArrived(id); break;
    case 'checkout': openList('lookup'); break;
    case 'guest': pickGuest(id); break;
    case 'pay-card': payByCard(); break;
    case 'tip': tipPct = Number(id); tipOther = false; render(); break;
    case 'tip-other':
      tipOther = true;
      render();
      document.getElementById('k-tip-other')?.focus();
      break;
    case 'pay-counter': payRun++; payAtCounter(); break;
    case 'pay-cash-ask':
      if (step !== 'bill') go('bill');   // from "Payment not completed"
      cashConfirm = true; renderOverlay();
      break;
    case 'pay-cash-back': cashConfirm = false; renderOverlay(); break;
    case 'merch-open': picker = {}; renderOverlay(); break;
    case 'merch-close': picker = null; renderOverlay(); break;
    case 'merch-pick': {
      const p = shopProducts.find((x) => x.id === id);
      if (window.productHasOptions(p)) { picker = { productId: id }; renderOverlay(); }
      else addExtra(p, p.variants[0]);
      break;
    }
    case 'merch-variant': {
      const p = shopProducts.find((x) => x.id === picker.productId);
      addExtra(p, p.variants.find((v) => v.id === id));
      break;
    }
    case 'merch-remove': bill.extras.splice(Number(id), 1); render(); break;
    case 'pay-cash': payByCash(); break;
    case 'pay-cancel': cancelCardPayment(el); break;
    case 'sim':
      el.disabled = true;
      call('kioskPaySimulate', { apptId: bill.id, approve: id !== 'decline' })
        .catch((err) => console.warn('kioskPaySimulate', err));
      break;
    case 'reset': reset(); break;
    case 'cat': activeCat = id; render(); break;
    case 'svc':
      sel = sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id];
      render();
      break;
    case 'to-services': notice = ''; go('services'); break;
    case 'to-time': notice = ''; chooseTimeStep(); break;
    case 'time':
      time = Number(id);
      if (!slotFree(time)) return;
      notice = '';
      go('details');
      break;
    case 'confirm': confirmBooking(); break;
    case 'rewards-rename': joinRewardsFor(true); break;
    case 'rewards-keep': joinRewardsFor(false); break;
    case 'retry': notice = ''; go('details'); break;
    case 'more-time': idleWarning = false; lastActivity = Date.now(); renderOverlay(); break;
    case 'signout': signOut(auth); break;
    case 'recheck': checkAccess(auth.currentUser); break;
    case 'staff-close': staffOpen = false; renderOverlay(); break;
    case 'reload': location.reload(); break;
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'k-join') joinRewards = e.target.checked;
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'k-tip-other') {
    e.target.value = e.target.value.replace(/[^0-9.]/g, '');
    tipOtherText = e.target.value;
    return refreshTipTotals();
  }
  if (e.target.id === 'k-name') name = e.target.value;
  if (e.target.id === 'k-phone') {
    const d = normPhone(e.target.value);
    if (d && !(e.inputType || '').startsWith('delete')) e.target.value = fmtPhone(d);
    phone = e.target.value;
  }
  if (notice && step === 'details') { notice = ''; document.getElementById('k-notice').innerHTML = ''; }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || step !== 'details') return;
  if (e.target.id === 'k-name') document.getElementById('k-phone').focus();
  else if (e.target.id === 'k-phone') confirmBooking();
});

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'k-setup') {
    const btn = f.querySelector('[type=submit]');
    btn.disabled = true; btn.textContent = 'Signing in…';
    setupEmail = f.email.value.trim().toLowerCase();
    try {
      await signInWithEmailAndPassword(auth, setupEmail, f.pass.value);
      notice = '';
    } catch (err) {
      notice = ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email'].includes(err.code)
        ? 'That email and password didn’t work.' : 'Couldn’t sign in. Check the internet connection.';
      render();
    }
  }
  if (f.id === 'k-staff') {
    try {
      await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(auth.currentUser.email, f.pass.value));
      staffOpen = false;
      await signOut(auth);
    } catch (_) {
      staffError = 'That password didn’t work.';
      renderOverlay();
    }
  }
});

// Walk-away protection: warn, then clear the check-in.
const touch = () => {
  lastActivity = Date.now();
  if (idleWarning) { idleWarning = false; renderOverlay(); }
};
window.addEventListener('pointerdown', touch);
window.addEventListener('keydown', touch);
setInterval(() => {
  if (!IDLE_STEPS.includes(step) || staffOpen) return;
  const idle = Date.now() - lastActivity;
  if (idle > IDLE_RESET_MS) reset();
  else if (idle > IDLE_WARN_MS && !idleWarning) { idleWarning = true; renderOverlay(); }
}, 1000);

// Pick up admin changes (services, prices, hours) between customers.
setInterval(() => {
  if (step === 'welcome') loadMenu().catch(() => {});
}, REFRESH_MS);

// Staff menu: tap the four corners in turn (top left, top right, bottom right, bottom left) within 5 s.
let corners = [], cornerAt = 0;
document.querySelectorAll('.k-corner').forEach((c) => c.addEventListener('click', (e) => {
  e.stopPropagation();
  const n = Number(c.dataset.c);
  if (Date.now() - cornerAt > 5000) corners = [];
  cornerAt = Date.now();
  corners = n === corners.length ? [...corners, n] : n === 0 ? [0] : [];
  if (corners.length === 4 && auth?.currentUser) {
    corners = [];
    staffOpen = true; staffError = '';
    renderOverlay();
  }
}));

// ---------- start ----------
async function checkAccess(user) {
  if (!user) { go('setup'); return; }
  const email = String(user.email || '').toLowerCase();
  let ok = email === SUPER_ADMIN;
  if (!ok) {
    const snap = await getDoc(doc(db, 'access', email)).catch(() => null);
    ok = !!(snap?.exists() && snap.data().features?.kiosk);
  }
  if (!ok) { go('denied'); return; }
  reset();
}

if (!db || !auth) {
  go('unavailable');
} else {
  onAuthStateChanged(auth, (user) => { checkAccess(user).catch((err) => { console.error(err); go('unavailable'); }); });
}
