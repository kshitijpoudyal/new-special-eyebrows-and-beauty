import { app, db, useEmulator } from './firebase-config.js';
import { initializeApp, deleteApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, onSnapshot,
  query, orderBy, limit, runTransaction, serverTimestamp, writeBatch, where,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import {
  getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut,
  onAuthStateChanged, sendPasswordResetEmail, createUserWithEmailAndPassword,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { initAnalytics, showAnalytics, resetAnalytics } from './admin-analytics.js';
import { confirmDialog } from './confirm-dialog.js';
import { initCalendar, showCalendar, renderCalendar } from './admin-calendar.js';
import { initShop, startShop, stopShop } from './admin-shop.js';
import { deviceInfo, deviceExtras, ipInfo, uaSummary, placeOf } from './client-info.js';

const $ = (id) => document.getElementById(id);
const CATS = window.SERVICE_CATEGORIES;

// The super admin sees everything and manages who else can use which section
// (Team tab). Must match isSuper() in firestore.rules.
const SUPER_ADMIN = 'admin@eyebrows.com';
const FEATURES = [
  ['appointments', 'Appointments'],
  ['rewards', 'Rewards'],
  ['services', 'Services & Prices'],
  ['analytics', 'Analytics'],
  ['shop', 'Shop'],
  ['settings', 'Settings'],
  ['kiosk', 'Kiosk'],
];
// Kiosk is for the front-desk tablet's login (kiosk.html), not an admin section.
const NO_TAB = ['kiosk'];

// ---------- helpers ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => { n = Number(n) || 0; return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); };
const round2 = (n) => Math.round(n * 100) / 100;
/** "$40 + $5 tip" for a kiosk payment (amounts in cents). */
const paidLabel = (p) => money((p.amount || 0) / 100) + (p.tip ? ` + ${money(p.tip / 100)} tip` : '');
const paidHow = (p) => (p.method === 'cash' ? 'cash' : 'card');

/** Normalizes a US phone number to 10 digits, or returns null if invalid. */
function normPhone(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}
const fmtPhone = (d) => (d && d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d || '');
const fmtDate = (ts, withTime) => {
  if (!ts?.toDate) return '—';
  const o = { month: 'short', day: 'numeric', year: 'numeric' };
  if (withTime) Object.assign(o, { hour: 'numeric', minute: '2-digit' });
  return ts.toDate().toLocaleString('en-US', o);
};
function slugify(s) {
  return String(s).toLowerCase().trim().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'service';
}

let toastTimer;
// Success messages fade after a few seconds (paused while hovered); errors stay
// until dismissed, since they often tell the owner to follow up by phone.
const TOAST_BASE = 'fixed bottom-6 left-1/2 z-[100] flex items-center gap-2 pl-5 pr-2 py-2 rounded-[1.75rem] text-sm font-semibold ambient-bloom pointer-events-none ';
function hideToast() { clearTimeout(toastTimer); $('toast').classList.remove('show'); }
function armToast() { clearTimeout(toastTimer); if (!$('toast').dataset.sticky) toastTimer = setTimeout(hideToast, 4000); }
function toast(msg, isError = false) {
  const t = $('toast');
  $('toast-msg').textContent = msg;
  t.className = TOAST_BASE + 'show ' + (isError ? 'bg-error-container text-on-error-container' : 'bg-tertiary text-on-tertiary');
  t.setAttribute('role', isError ? 'alert' : 'status');
  if (isError) t.dataset.sticky = '1'; else delete t.dataset.sticky;
  armToast();
}
$('toast-close').addEventListener('click', hideToast);
$('toast').addEventListener('mouseenter', () => clearTimeout(toastTimer));
$('toast').addEventListener('mouseleave', () => { if ($('toast').classList.contains('show')) armToast(); });
function errMsg(e) {
  if (e?.code === 'permission-denied') return 'Permission denied — is this account listed as an admin in firestore.rules?';
  return e?.message || String(e);
}
async function busy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (e) { console.error(e); toast(errMsg(e), true); } finally { btn.disabled = false; }
}

// ---------- boot ----------
if (!db) {
  $('setup-view').hidden = false;
  throw new Error('Firebase not configured');
}
const auth = getAuth(app);
if (useEmulator) connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
initShop({ db, app, auth, useEmulator, toast, errMsg, confirmDialog, busy });

// ---------- state ----------
let members = [];
let services = [];
let rules = { ...window.DEFAULT_REWARDS };
let booking = { ...window.DEFAULT_BOOKING };
let social = [];             // settings/social links as saved (website shows these)
let socialSaved = false;
let hoursSaved = false;        // settings/hours exists (else the website uses DEFAULT_HOURS)
let appointments = [];
let apptFilter = 'pending';
let selectedId = null;
let historyItems = [];
let visitSel = [];            // service ids ticked in "record visit"
let unsubs = [];              // data listeners (restarted when access changes)
let accessUnsubs = [];        // access/team listeners (live for the whole sign-in)
let unsubHistory = null;
let isSuper = false;
let can = {};                 // feature -> true for the signed-in account
let team = [];                // super admin: access docs of all staff
let logins = [];              // super admin: latest sign-in attempts
let loginFilter = 'all';
let currentTab = 'appointments';

// ---------- auth ----------
// Every sign-in attempt and password-reset request is logged to `logins`
// (shown to the super admin in Team → Login activity). Never blocks sign-in.
ipInfo();                                   // start the IP lookup early so it's ready
async function logLogin(kind, email, ok, code = '') {
  try {
    const [ipr, extras] = await Promise.all([ipInfo(), deviceExtras()]);
    await setDoc(doc(collection(db, 'logins')), {
      kind, email: String(email || '').toLowerCase().slice(0, 200), ok, code: String(code || '').slice(0, 100),
      at: serverTimestamp(),
      ...(ipr ? { ip: ipr.ip, geo: ipr.geo || {} } : {}),
      dev: { ...deviceInfo(), ...extras },
    });
  } catch (err) { console.warn('Could not log sign-in attempt:', err); }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').hidden = true;
  const btn = $('login-btn');
  btn.disabled = true; btn.textContent = 'Signing in…';
  const email = $('login-email').value.trim();
  try {
    await signInWithEmailAndPassword(auth, email, $('login-pass').value);
    logLogin('login', email, true);
  } catch (err) {
    logLogin('login', email, false, err.code || err.message);
    $('login-error').textContent = ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email'].includes(err.code)
      ? 'Incorrect email or password.' : errMsg(err);
    $('login-error').hidden = false;
  } finally { btn.disabled = false; btn.textContent = 'Sign in'; }
});
$('forgot-btn').addEventListener('click', async () => {
  const email = $('login-email').value.trim();
  if (!email) { $('login-error').textContent = 'Enter your email above first.'; $('login-error').hidden = false; return; }
  try { await sendPasswordResetEmail(auth, email); toast('Password reset email sent.'); logLogin('reset', email, true); }
  catch (err) { toast(errMsg(err), true); logLogin('reset', email, false, err.code || err.message); }
});
$('signout-btn').addEventListener('click', () => signOut(auth));
$('pass-toggle').addEventListener('click', () => {
  const show = $('login-pass').type === 'password';
  $('login-pass').type = show ? 'text' : 'password';
  $('pass-toggle').setAttribute('aria-pressed', String(show));
  $('pass-toggle').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  $('pass-toggle').querySelector('span').textContent = show ? 'visibility_off' : 'visibility';
});

function stopData() {
  unsubs.forEach((u) => u()); unsubs = [];
  stopShop();
  if (unsubHistory) { unsubHistory(); unsubHistory = null; }
}

onAuthStateChanged(auth, (user) => {
  stopData();
  accessUnsubs.forEach((u) => u()); accessUnsubs = [];
  $('login-view').hidden = !!user;
  $('app-view').hidden = !user;
  members = []; appointments = []; selectedId = null; team = []; logins = []; $('login-list').innerHTML = ''; can = {}; resetAnalytics();
  if (!user) return;
  $('user-email').textContent = user.email;
  // Staff visits to the public site shouldn't count in Analytics (see js/analytics.js).
  try { localStorage.setItem('nsb-staff', '1'); } catch (_) {}
  // Show nothing until we know what this account may see.
  document.querySelectorAll('.tab').forEach((t) => { t.hidden = true; });
  document.querySelectorAll('main > section').forEach((sec) => { sec.hidden = true; });
  const email = String(user.email || '').toLowerCase();
  isSuper = email === SUPER_ADMIN;
  if (isSuper) {
    can = Object.fromEntries(FEATURES.map(([f]) => [f, true]));
    applyAccess();
    accessUnsubs.push(onSnapshot(collection(db, 'access'), (snap) => {
      team = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.id.localeCompare(b.id));
      renderTeam();
    }, (e) => { console.error(e); toast(errMsg(e), true); }));
    accessUnsubs.push(onSnapshot(query(collection(db, 'logins'), orderBy('at', 'desc'), limit(200)), (snap) => {
      logins = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderLogins();
    }, (e) => {
      console.error(e);
      $('login-list').innerHTML = `<p class="text-error text-sm">${e?.code === 'permission-denied'
        ? 'Permission denied: publish the latest firestore.rules (it adds the "logins" rules).' : esc(errMsg(e))}</p>`;
    }));
  } else {
    // Follow this account's access live, so the owner's changes show up right away.
    accessUnsubs.push(onSnapshot(doc(db, 'access', email), (snap) => {
      can = (snap.exists() && snap.data().features) || {};
      applyAccess();
    }, (e) => { console.error(e); can = {}; applyAccess(); toast(errMsg(e), true); }));
  }
});

/** Shows only the tabs this account may use and (re)starts their data listeners. */
function applyAccess() {
  document.querySelectorAll('.tab').forEach((t) => {
    t.hidden = t.dataset.tab === 'team' ? !isSuper : !can[t.dataset.tab];
  });
  stopData();
  members = []; appointments = [];
  startListeners();
  const allowed = FEATURES.map(([f]) => f).filter((f) => can[f] && !NO_TAB.includes(f));
  if (currentTab === 'team' && isSuper) showTab('team');
  else showTab(allowed.includes(currentTab) ? currentTab : allowed[0] || 'none', true);
  renderAppointments(); renderMemberList(); renderDetail();
}

function startListeners() {
  const onErr = (e) => { console.error(e); toast(errMsg(e), true); };
  if (can.shop) unsubs.push(...startShop());
  if (can.rewards) unsubs.push(onSnapshot(query(collection(db, 'members'), orderBy('name')), (snap) => {
    members = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderMemberList(); renderDetail(); renderAppointments();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, 'services'), (snap) => {
    services = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    renderServices(); renderDetail();
  }, onErr));
  if (can.appointments) unsubs.push(onSnapshot(query(collection(db, 'appointments'), orderBy('date')), (snap) => {
    const before = new Map(appointments.map((a) => [a.id, a]));
    appointments = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.startIdx - b.startIdx);
    renderAppointments();
    // Kiosk checkouts happening right now (not on first load).
    if (before.size) appointments.forEach((a) => {
      const old = before.get(a.id);
      if (!old) return;
      if (a.payment?.status === 'paid' && old.payment?.status !== 'paid') toast(a.payment.method === 'cash'
        ? `${a.name} says they paid ${paidLabel(a.payment)} in cash at the kiosk. Please check you have it.`
        : `${a.name} paid ${paidLabel(a.payment)} by card at the kiosk.`);
      else if (a.arrivedAt && !old.arrivedAt) toast(`${a.name} has arrived for ${a.timeLabel}${a.status === 'pending' ? ' (request still pending)' : ''}.`);
      else if (a.checkoutAt && !old.checkoutAt) toast(`${a.name} is ready to pay ${money(a.total)} at the counter.`);
    });
  }, onErr));
  unsubs.push(onSnapshot(doc(db, 'settings', 'booking'), (snap) => {
    booking = { ...window.DEFAULT_BOOKING, ...(snap.exists() ? snap.data() : {}) };
    $('set-capacity').value = booking.capacity;
    $('booking-summary').textContent = `On the website now: up to ${booking.capacity} customer${booking.capacity > 1 ? 's' : ''} at the same time.`;
  }, onErr));
  unsubs.push(onSnapshot(doc(db, 'settings', 'tips'), (snap) => {
    fillTips(window.normalizeTips(snap.exists() ? snap.data() : null));
  }, onErr));
  // Store hours: shown on the website and used for booking times (public doc).
  unsubs.push(onSnapshot(doc(db, 'settings', 'hours'), (snap) => {
    hoursSaved = snap.exists();
    window.applyHours(snap.exists() ? snap.data() : window.DEFAULT_HOURS);
    fillHours();
    renderCalendar();
    if ($('new-appt-dialog').open) renderNaTimes();
  }, onErr));
  // Social media links shown on the website (public doc).
  unsubs.push(onSnapshot(doc(db, 'settings', 'social'), (snap) => {
    socialSaved = snap.exists();
    social = window.normalizeSocial(snap.exists() ? snap.data() : null);
    fillSocial();
  }, onErr));
  // Reviews for the website carousel (admin-managed; visitors read only the visible ones).
  if (can.settings) unsubs.push(onSnapshot(collection(db, 'reviews'), (snap) => {
    reviews = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderReviewsAdmin();
  }, onErr));
  // Admin-only doc (not under /settings, which is public) read by the email script.
  if (can.settings) unsubs.push(onSnapshot(doc(db, 'private', 'notifications'), (snap) => {
    const emails = (snap.exists() && snap.data().ownerEmails) || [];
    $('set-owner-emails').value = emails.join('\n');
    $('notify-summary').textContent = emails.length
      ? `New requests go to ${emails.length} email${emails.length > 1 ? 's' : ''}.`
      : 'Empty: using the emails set in the email script.';
  }, onErr));
  unsubs.push(onSnapshot(doc(db, 'settings', 'rewards'), (snap) => {
    rules = { ...window.DEFAULT_REWARDS, ...(snap.exists() ? snap.data() : {}) };
    fillSettings(); renderDetail();
  }, onErr));
}

// ---------- tabs ----------
function showTab(name, fromAccess) {
  if (name !== 'none' && (name === 'team' ? !isSuper : !can[name])) return;
  if (!fromAccess || name !== 'none') currentTab = name;
  document.querySelectorAll('.tab').forEach((x) => { x.classList.toggle('on', x.dataset.tab === name); x.setAttribute('aria-selected', String(x.dataset.tab === name)); });
  ['appointments', 'rewards', 'services', 'analytics', 'shop', 'settings', 'team', 'none'].forEach((n) => { $('tab-' + n).hidden = n !== name; });
  if (name === 'analytics') showAnalytics();
}
initAnalytics({
  db, toast,
  serviceName: (id) => services.find((s) => s.id === id)?.name || (window.DEFAULT_SERVICES || []).find((s) => s.id === id)?.name || id,
  appointments: () => appointments,
});
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

// =====================================================================
// APPOINTMENTS
// =====================================================================
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const longDate = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }); };
function ago(ts) {
  if (!ts?.toDate) return 'just now';
  const s = (Date.now() - ts.toDate().getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
}
const STATUS_LABEL = { pending: 'Pending', accepted: 'Accepted', rejected: 'Declined', cancelled: 'Cancelled' };

$('appt-filters').addEventListener('click', (e) => {
  const b = e.target.closest('[data-filter]'); if (!b) return;
  apptFilter = b.dataset.filter;
  document.querySelectorAll('#appt-filters [data-filter]').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); });
  renderAppointments();
});
$('appt-search').addEventListener('input', () => renderAppointments());

// List ↔ Calendar
let apptView = (() => { try { return localStorage.getItem('nsb-appt-view') || 'calendar'; } catch (_) { return 'calendar'; } })();
function setApptView(v) {
  apptView = v;
  try { localStorage.setItem('nsb-appt-view', v); } catch (_) {}
  document.querySelectorAll('#appt-view [data-view]').forEach((x) => { x.classList.toggle('on', x.dataset.view === v); x.setAttribute('aria-pressed', String(x.dataset.view === v)); });
  $('appt-list-view').hidden = v !== 'list';
  $('appt-cal-view').hidden = v !== 'calendar';
  if (v === 'calendar') showCalendar();
}
$('appt-view').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) setApptView(b.dataset.view); });
initCalendar({
  appointments: () => appointments,
  open: (id) => openApptDialog(id),
  create: (date, idx) => openNewAppt({ date, idx }),
});
setApptView(apptView);

// Settings: one group at a time (Website · Bookings · Kiosk · Rewards), remembered like the view above.
let settingsGroup = (() => { try { return localStorage.getItem('nsb-settings-group') || 'website'; } catch (_) { return 'website'; } })();
function setSettingsGroup(g) {
  if (!document.querySelector(`[data-settings-group="${g}"]`)) g = 'website';
  settingsGroup = g;
  try { localStorage.setItem('nsb-settings-group', g); } catch (_) {}
  document.querySelectorAll('#settings-view [data-group]').forEach((x) => { x.classList.toggle('on', x.dataset.group === g); x.setAttribute('aria-pressed', String(x.dataset.group === g)); });
  document.querySelectorAll('[data-settings-group]').forEach((panel) => { panel.hidden = panel.dataset.settingsGroup !== g; });
}
$('settings-view').addEventListener('click', (e) => { const b = e.target.closest('[data-group]'); if (b) setSettingsGroup(b.dataset.group); });
setSettingsGroup(settingsGroup);

// Stat cards jump to the matching list
$('appt-stats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-goto-filter]'); if (!b) return;
  setApptView('list');
  document.querySelector(`#appt-filters [data-filter="${b.dataset.gotoFilter}"]`).click();
});

const BASE_TITLE = document.title;
const weekEndKey = () => { const d = new Date(); d.setDate(d.getDate() + 6); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function renderStats(pending) {
  const today = todayKey(), wk = weekEndKey();
  const live = (a) => a.status === 'accepted' || a.status === 'pending';
  const todays = appointments.filter((a) => a.date === today && live(a));
  const nowIdx = Math.floor(((new Date().getHours() * 60 + new Date().getMinutes()) - 540) / 30);
  const next = todays.filter((a) => a.status === 'accepted' && a.startIdx >= nowIdx)[0];
  const week = appointments.filter((a) => a.status === 'accepted' && a.date >= today && a.date <= wk);
  const weekRev = week.reduce((t, a) => t + (Number(a.total) || 0), 0);
  const oldest = pending.reduce((m, a) => (!m || (a.createdAt?.toMillis?.() ?? 0) < (m.createdAt?.toMillis?.() ?? 0) ? a : m), null);
  $('appt-stats').innerHTML = `
    <button type="button" class="stat" data-goto-filter="upcoming">
      <p class="l"><span class="material-symbols-outlined" style="font-size:15px">today</span>Today</p>
      <p class="v">${todays.length}</p>
      <p class="s">${next ? `Next: ${esc(next.timeLabel.split(' – ')[0])} · ${esc(next.name.split(' ')[0])}` : todays.length ? 'No more today' : 'Nothing booked'}</p>
    </button>
    <button type="button" class="stat" data-goto-filter="pending" ${pending.length ? 'style="background:#fff3dc"' : ''}>
      <p class="l"><span class="material-symbols-outlined" style="font-size:15px">hourglass_top</span>Waiting for you</p>
      <p class="v">${pending.length}</p>
      <p class="s">${oldest ? `Oldest ${ago(oldest.createdAt)}` : 'All caught up ✨'}</p>
    </button>
    <button type="button" class="stat" data-goto-filter="upcoming">
      <p class="l"><span class="material-symbols-outlined" style="font-size:15px">date_range</span>Next 7 days</p>
      <p class="v">${week.length}</p>
      <p class="s">confirmed appointment${week.length === 1 ? '' : 's'}</p>
    </button>
    <div class="stat">
      <p class="l"><span class="material-symbols-outlined" style="font-size:15px">payments</span>Expected · 7 days</p>
      <p class="v">${money(weekRev)}</p>
      <p class="s">from confirmed bookings</p>
    </div>`;
}

function renderAppointments() {
  const today = todayKey();
  const pending = appointments.filter((a) => a.status === 'pending');
  $('pending-badge').textContent = pending.length;
  $('pending-badge').hidden = !pending.length;
  document.title = (pending.length ? `(${pending.length}) ` : '') + BASE_TITLE;
  const upcomingCount = appointments.filter((a) => a.status === 'accepted' && a.date >= today).length;
  document.querySelector('[data-cnt="pending"]').textContent = pending.length || '';
  document.querySelector('[data-cnt="upcoming"]').textContent = upcomingCount || '';
  renderStats(pending);
  renderCalendar();
  refreshApptDialog();
  const q = $('appt-search').value.trim().toLowerCase(), qd = q.replace(/\D/g, '');
  const match = (a) => !q || (a.name || '').toLowerCase().includes(q) || (a.email || '').toLowerCase().includes(q)
    || (qd.length >= 3 && String(a.phone || '').replace(/\D/g, '').includes(qd));
  const list = {
    pending: () => pending,
    upcoming: () => appointments.filter((a) => a.status === 'accepted' && a.date >= today),
    past: () => appointments.filter((a) => a.status === 'accepted' && a.date < today).reverse(),
    closed: () => appointments.filter((a) => a.status === 'rejected' || a.status === 'cancelled').reverse(),
  }[apptFilter]().filter(match);
  const empty = { pending: 'No requests waiting — you’re all caught up.', upcoming: 'No upcoming accepted appointments.', past: 'No past appointments yet.', closed: 'No declined or cancelled appointments.' };
  if (!list.length) {
    $('appt-list').innerHTML = `<div class="${card} text-center py-16"><span class="material-symbols-outlined text-primary/40" style="font-size:48px">${q ? 'search_off' : 'event_available'}</span><p class="text-tertiary mt-4">${q ? `No appointments match “${esc(q)}”.` : empty[apptFilter]}</p></div>`;
    return;
  }
  const groups = [];
  list.forEach((a) => { const g = groups.at(-1); if (g && g.date === a.date) g.items.push(a); else groups.push({ date: a.date, items: [a] }); });
  $('appt-list').innerHTML = groups.map((g) => `
    <div>
      <p class="font-serif text-xl text-on-background mb-3">${esc(longDate(g.date))}${g.date === today ? ' <span class="text-secondary text-xs font-sans font-bold uppercase tracking-[0.2em] ml-2">Today</span>' : ''}</p>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">${g.items.map(apptCard).join('')}</div>
    </div>`).join('');
}

function apptCard(a) {
  const digits = normPhone(a.phone);
  const member = digits && members.find((m) => m.id === digits);
  const passed = a.status === 'pending' && a.date < todayKey();
  return `<div class="${card} !p-6" data-appt="${esc(a.id)}">
    <div class="flex items-start justify-between gap-3">
      <div>
        <p class="font-serif text-2xl text-primary leading-tight">${esc(a.timeLabel)}</p>
        <p class="text-xs text-tertiary/70 mt-1">${a.duration || 0} min · requested ${ago(a.createdAt)}${passed ? ' · <span class="text-error font-semibold">date has passed</span>' : ''}</p>
      </div>
      <span class="appt-chip st-${esc(a.status)}">${STATUS_LABEL[a.status] || esc(a.status)}</span>
    </div>
    <div class="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1">
      <p class="font-semibold text-on-background">${esc(a.name)}</p>
      ${member ? `<button class="appt-chip st-pending" data-member="${esc(member.id)}" title="Open rewards member"><span class="material-symbols-outlined" style="font-size:13px">loyalty</span>Rewards · ${member.points || 0} pts</button>`
        : can.rewards && digits ? `<button class="appt-chip st-browsed" data-join="1" title="Sign ${esc(a.name)} up for rewards"><span class="material-symbols-outlined" style="font-size:13px">add</span>Add to rewards</button>` : ''}
      ${a.source === 'staff' ? '<span class="appt-chip st-browsed" title="Booked by staff"><span class="material-symbols-outlined" style="font-size:13px">support_agent</span>Staff</span>' : ''}
      ${a.source === 'kiosk' ? '<span class="appt-chip st-browsed" title="Checked in at the front-desk kiosk"><span class="material-symbols-outlined" style="font-size:13px">tablet</span>Kiosk</span>' : ''}
      ${a.arrivedAt && a.source !== 'kiosk' && a.payment?.status !== 'paid' ? `<span class="appt-chip st-browsed" title="Checked in at the front-desk kiosk"><span class="material-symbols-outlined" style="font-size:13px">how_to_reg</span>Arrived ${esc(a.arrivedAt.toDate ? a.arrivedAt.toDate().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: window.SALON_TZ }) : '')}</span>` : ''}
      ${a.payment?.status === 'paid' ? `<span class="appt-chip st-accepted" title="${paidHow(a.payment) === 'cash' ? 'Paid in cash, confirmed by the customer at the kiosk' : 'Paid by card on the Square Terminal (kiosk checkout)'}"><span class="material-symbols-outlined" style="font-size:13px">${paidHow(a.payment) === 'cash' ? 'payments' : 'credit_card'}</span>Paid ${esc(paidLabel(a.payment))} ${paidHow(a.payment)}</span>`
        : a.checkoutAt && a.status === 'accepted' ? '<span class="appt-chip st-pending" title="Checked out at the kiosk to pay at the counter"><span class="material-symbols-outlined" style="font-size:13px">point_of_sale</span>Ready to pay</span>' : ''}
    </div>
    <div class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <a class="text-tertiary hover:text-primary" href="tel:${esc(a.phone)}"><span class="material-symbols-outlined" style="font-size:16px">call</span> ${esc(digits ? fmtPhone(digits) : a.phone)}</a>
      <a class="text-tertiary hover:text-primary" href="sms:${esc(a.phone)}"><span class="material-symbols-outlined" style="font-size:16px">sms</span> Text</a>
      ${a.email ? `<a class="text-tertiary hover:text-primary break-all" href="mailto:${esc(a.email)}"><span class="material-symbols-outlined" style="font-size:16px">mail</span> ${esc(a.email)}</a>` : ''}
    </div>
    <div class="mt-4 space-y-1">
      ${(a.services || []).map((s) => `<div class="flex justify-between text-sm"><span class="text-tertiary">${esc(s.name)}</span><span class="font-serif font-semibold text-on-background">${money(s.price)}</span></div>`).join('')}
      <div class="flex justify-between text-sm pt-2 mt-2" style="border-top:1px solid rgba(221,191,196,.25)"><span class="font-bold uppercase tracking-wider text-xs text-secondary">Total</span><span class="font-serif font-bold text-primary">${money(a.total)}</span></div>
    </div>
    ${a.notes ? `<p class="mt-3 text-sm text-tertiary italic bg-surface-container-low rounded-xl px-3 py-2">“${esc(a.notes)}”</p>` : ''}
    ${a.reason ? `<p class="mt-3 text-xs text-tertiary">Reason: ${esc(a.reason)}</p>` : ''}
    ${a.status === 'pending' ? `<div class="mt-5 flex flex-wrap gap-3 items-center justify-end">
        ${notifyOption(a)}
        <span class="flex gap-3">
          <button class="btn btn-soft" data-appt-act="reject">Decline</button>
          <button class="btn btn-primary" data-appt-act="accept"><span class="material-symbols-outlined" style="font-size:18px">check</span>Accept</button>
        </span>
      </div>` : ''}
    ${a.status === 'accepted' && a.date >= todayKey() ? `<div class="mt-5 flex flex-wrap gap-3 items-center justify-end">${notifyOption(a)}<button class="btn-text btn-danger" data-appt-act="cancel">Cancel appointment</button></div>` : ''}
  </div>`;
}

// "Email customer" toggle next to Accept / Decline / Cancel (on by default).
function notifyOption(a) {
  if (!a.email) return `<span class="notify-none mr-auto"><span class="material-symbols-outlined" style="font-size:15px">mail_off</span>No email on file</span>`;
  return `<label class="notify-opt mr-auto" title="Send ${esc(a.email)} an email about your decision">
    <input type="checkbox" data-notify checked/> Email customer</label>`;
}

async function onApptClick(e) {
  const mb = e.target.closest('[data-member]');
  if (mb) { $('appt-dialog').close(); $('member-search').value = ''; showTab('rewards'); selectMember(mb.dataset.member); return; }
  if (e.target.closest('[data-join]')) {
    const a = appointments.find((x) => x.id === e.target.closest('[data-appt]').dataset.appt); if (!a) return;
    $('appt-dialog').close();
    openMemberDialog(null, { name: a.name, phone: normPhone(a.phone) || a.phone, email: a.email || '' });
    return;
  }
  const btn = e.target.closest('[data-appt-act]'); if (!btn) return;
  const a = appointments.find((x) => x.id === btn.closest('[data-appt]').dataset.appt); if (!a) return;
  const act = btn.dataset.apptAct;
  const sendEmail = !!a.email && !!btn.closest('[data-appt]').querySelector('[data-notify]')?.checked;
  let reason = '';
  if (act === 'reject' || act === 'cancel') {
    const decline = act === 'reject';
    const r = await confirmDialog({
      title: decline ? 'Decline appointment?' : 'Cancel appointment?',
      message: `${a.name} · ${longDate(a.date)}, ${a.timeLabel}\n` +
        (sendEmail ? `${a.name} will be emailed at ${a.email}.` : `No email will be sent to ${a.name}.`),
      confirmText: decline ? 'Decline' : 'Cancel appointment',
      cancelText: 'Keep it',
      danger: true,
      fields: [{ name: 'reason', label: sendEmail ? 'Reason (included in the email)' : 'Reason (internal note)', type: 'textarea', optional: true, placeholder: 'e.g. Fully booked that afternoon' }],
    });
    if (!r) return;
    reason = r.reason.trim();
  }
  const status = { accept: 'accepted', reject: 'rejected', cancel: 'cancelled' }[act];
  await busy(btn, async () => {
    const b = writeBatch(db);
    // Requests don't block time on the website; accepting one claims it now.
    let claimed = null;
    if (status === 'accepted' && !(a.slotIds || []).length) {
      claimed = await claimSeats(a.date, a.startIdx, a.slotCount || 1);
      if (!claimed) {
        toast(`${a.timeLabel} on ${longDate(a.date)} is already fully booked. Decline this request, or call ${a.name} to pick another time.`, true);
        return;
      }
      claimed.forEach((x) => b.set(doc(db, 'slots', x.id), { date: a.date, idx: x.idx, seat: x.seat, appt: a.id }));
    }
    b.update(doc(db, 'appointments', a.id), {
      status, decidedAt: serverTimestamp(), ...(reason ? { reason } : {}),
      ...(claimed && { slotIds: claimed.map((x) => x.id) }),
    });
    // Declined/cancelled bookings free up their time on the website.
    if (status !== 'accepted') (a.slotIds || []).forEach((id) => b.delete(doc(db, 'slots', id)));
    await b.commit();
    const what = { accepted: 'Accepted', rejected: 'Declined', cancelled: 'Cancelled' }[status];
    if (!sendEmail) { toast(a.email ? `${what} — no email sent.` : `${what}. No email on file — call or text ${a.name}.`); return; }
    const sent = await notifyCustomer(a);
    toast(sent === 'sent' ? `${what} — customer emailed.`
      : sent === 'failed' ? `${what}, but the email failed — please call or text ${a.name}.`
      : `${what}. ${a.email ? 'Email isn’t set up' : 'No email on file'} — call or text ${a.name}.`, sent === 'failed');
  });
}
/** Free seats for count slots from idx on date, or null if any of them is full. */
async function claimSeats(date, idx, count) {
  const snap = await getDocs(query(collection(db, 'slots'), where('date', '==', date)));
  const seats = {};
  snap.docs.forEach((d) => { const x = d.data(); (seats[x.idx] ||= new Set()).add(x.seat); });
  const capacity = Math.max(1, Number(booking.capacity) || 1), out = [];
  for (let j = idx; j < idx + count; j++) {
    let seat = -1;
    for (let k = 0; k < capacity; k++) if (!(seats[j] || new Set()).has(k)) { seat = k; break; }
    if (seat < 0) return null;
    out.push({ id: `${date}_${j}_${seat}`, idx: j, seat });
  }
  return out;
}
$('appt-list').addEventListener('click', onApptClick);
$('appt-dialog-body').addEventListener('click', onApptClick);

// ---------- appointment details (opened from the calendar) ----------
let dialogAppt = null;
function openApptDialog(id) {
  dialogAppt = id;
  refreshApptDialog();
  if (!$('appt-dialog').open) $('appt-dialog').showModal();
}
function refreshApptDialog() {
  if (!dialogAppt) return;
  const a = appointments.find((x) => x.id === dialogAppt);
  if (!a) { if ($('appt-dialog').open) $('appt-dialog').close(); return; }
  $('appt-dialog-body').innerHTML = `<p class="sr-only">${esc(longDate(a.date))}</p>` + apptCard(a)
    .replace('<div class="bg-surface-container-lowest rounded-[2rem] p-6 md:p-8 ambient-bloom !p-6"', '<div class="bg-surface-container-lowest rounded-[2rem] p-6 md:p-8 !pt-7"')
    .replace('<div class="flex items-start justify-between gap-3">', `<p class="text-secondary font-bold text-[10px] uppercase tracking-[0.2em] mb-1 pr-12">${esc(longDate(a.date))}</p><div class="flex items-start justify-between gap-3 pr-12">`);
}
$('appt-dialog-close').addEventListener('click', () => $('appt-dialog').close());
$('appt-dialog').addEventListener('click', (e) => { if (e.target === $('appt-dialog')) $('appt-dialog').close(); });
$('appt-dialog').addEventListener('close', () => { dialogAppt = null; });

// =====================================================================
// NEW APPOINTMENT (phone / walk-in) — saved as accepted and blocks its time
// =====================================================================
let naSel = [];
let naOcc = [];        // bookings per slot on the chosen date
let naCapacity = 1;
const naServices = () => services.filter((s) => s.active !== false);
const naMinutes = () => naSel.reduce((t, id) => t + window.serviceMinutes(services.find((s) => s.id === id)), 0);
const naTotal = () => round2(naSel.reduce((t, id) => t + (Number(services.find((s) => s.id === id)?.price) || 0), 0));

$('new-appt-btn').addEventListener('click', () => openNewAppt({}));
$('na-close').addEventListener('click', () => $('new-appt-dialog').close());
$('na-cancel').addEventListener('click', () => $('new-appt-dialog').close());

function openNewAppt({ date, idx }) {
  naSel = [];
  ['na-name', 'na-phone', 'na-email', 'na-notes'].forEach((id) => { $(id).value = ''; });
  $('na-error').hidden = true; $('na-member').hidden = true;
  $('na-notify-wrap').hidden = true; $('na-notify').checked = true;
  $('na-date').value = date || todayKey();
  $('na-date').min = '';
  renderNaServices();
  $('new-appt-dialog').showModal();
  $('na-name').focus();
  loadNaDay(idx);
}
function renderNaServices() {
  const list = naServices();
  $('na-svcs').innerHTML = list.length ? list.map((s) => `<button type="button" class="schip${naSel.includes(s.id) ? ' on' : ''}" data-id="${esc(s.id)}" aria-pressed="${naSel.includes(s.id)}">${esc(s.name)} · ${money(s.price)} · ${window.serviceMinutes(s)}m</button>`).join('')
    : '<p class="text-tertiary text-sm italic">No services yet. Add them in Services &amp; Prices.</p>';
  const n = naSel.length, mins = naMinutes();
  $('na-sum-cnt').textContent = n ? `${n} service${n > 1 ? 's' : ''}` : 'No services';
  $('na-sum-dur').textContent = `${mins} min`;
  $('na-sum-total').textContent = money(naTotal());
}
$('na-svcs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-id]'); if (!b) return;
  const id = b.dataset.id;
  naSel = naSel.includes(id) ? naSel.filter((x) => x !== id) : [...naSel, id];
  renderNaServices(); renderNaTimes();
});
async function loadNaDay(keepIdx) {
  const date = $('na-date').value;
  naOcc = [];
  renderNaTimes(keepIdx, true);
  if (!date) return;
  try {
    const snap = await getDocs(query(collection(db, 'slots'), where('date', '==', date)));
    if ($('na-date').value !== date) return;
    snap.docs.forEach((d) => { const x = d.data(); naOcc[x.idx] = (naOcc[x.idx] || 0) + 1; });
  } catch (e) { console.error(e); }
  naCapacity = Math.max(1, Number(booking.capacity) || 1);
  renderNaTimes(keepIdx);
}
const naDay = () => ($('na-date').value ? new Date($('na-date').value + 'T00:00') : null);
function naFits(i) {
  const n = window.slotsFor(naMinutes() || 30), d = naDay();
  if (!d) return 'pick a date';
  const r = window.daySlotRange(d);
  if (i < r.first || i + n > r.end) return 'runs past closing';
  for (let j = i; j < i + n; j++) if ((naOcc[j] || 0) >= naCapacity) return 'full';
  return '';
}
function renderNaTimes(keepIdx, loading) {
  const sel = $('na-time'), prev = keepIdx ?? (sel.value === '' ? null : Number(sel.value));
  const d = naDay();
  if (loading) { sel.innerHTML = '<option value="">Checking…</option>'; sel.disabled = true; $('na-avail').textContent = ''; return; }
  sel.disabled = false;
  const closed = d && window.isClosedDay(d);
  if (closed) $('na-avail').innerHTML = `<span class="text-error">The studio is closed on ${window.WEEKDAYS[d.getDay()]}s (see Settings → Store hours).</span>`;
  let firstOk = null;
  const idxs = d ? window.daySlots(d) : [];
  sel.innerHTML = idxs.length ? idxs.map((i) => {
    const why = naFits(i), t = window.slotLabel(i);
    if (!why && firstOk === null) firstOk = i;
    return `<option value="${i}"${why ? ' disabled' : ''}>${t}${why ? ` (${why})` : ''}</option>`;
  }).join('') : '<option value="">Closed</option>';
  const pick = prev !== null && !naFits(prev) ? prev : firstOk;
  if (pick !== null) sel.value = String(pick); else sel.value = '';
  if (!closed) {
    const free = idxs.filter((i) => !naFits(i)).length;
    $('na-avail').textContent = pick === null ? 'No times left on this day for these services.'
      : prev !== null && prev !== pick ? `${window.slotLabel(prev)} is taken for this length — picked the next free time.`
      : `${free} start time${free === 1 ? '' : 's'} available.`;
  }
}
$('na-date').addEventListener('change', () => loadNaDay());
$('na-phone').addEventListener('input', () => {
  const d = normPhone($('na-phone').value), m = d && members.find((x) => x.id === d);
  $('na-member').hidden = !m;
  if (m) {
    $('na-member').textContent = `★ Rewards member · ${m.points || 0} pts`;
    if (!$('na-name').value.trim()) $('na-name').value = m.name;
    if (!$('na-email').value.trim() && m.email) { $('na-email').value = m.email; $('na-email').dispatchEvent(new Event('input')); }
  }
});
$('na-phone').addEventListener('blur', () => { const d = normPhone($('na-phone').value); if (d) $('na-phone').value = fmtPhone(d); });
$('na-email').addEventListener('input', () => { $('na-notify-wrap').hidden = !$('na-email').value.trim(); });

// Existing customers suggested while typing a name, phone or email: everyone who has booked
// (website, admin or kiosk) plus rewards members, one entry per phone number, newest details first.
function knownCustomers() {
  const byPhone = new Map();
  const ms = (t) => t?.toMillis?.() || 0;
  [...appointments].sort((a, b) => ms(b.createdAt) - ms(a.createdAt)).forEach((a) => {
    const phone = normPhone(a.phone);
    if (!phone) return;
    const c = byPhone.get(phone);
    if (c) { c.bookings++; if (!c.email && a.email) c.email = a.email; return; }
    byPhone.set(phone, { phone, name: a.name, email: a.email || '', bookings: 1, last: a.date, member: null });
  });
  members.forEach((m) => {
    const c = byPhone.get(m.id) || { phone: m.id, name: m.name, email: '', bookings: 0, last: '' };
    c.member = m;
    if (!c.email && m.email) c.email = m.email;
    byPhone.set(m.id, c);
  });
  return [...byPhone.values()];
}
const SUGGEST_FIELDS = { 'na-name': 'name', 'na-phone': 'phone', 'na-email': 'email' };
let suggestions = [], suggestAt = -1, suggestBox = null, escClosedSuggest = false;
function closeSuggest() { suggestBox?.remove(); suggestBox = null; suggestions = []; suggestAt = -1; }
function mark(text, q) {
  const i = q ? String(text).toLowerCase().indexOf(q) : -1;
  return i < 0 ? esc(text) : esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length));
}
function showSuggest(input) {
  const field = SUGGEST_FIELDS[input.id];
  const raw = input.value.trim().toLowerCase();
  const q = field === 'phone' ? raw.replace(/\D/g, '') : raw;
  closeSuggest();
  if (q.length < (field === 'phone' ? 3 : 2)) return;
  const hay = (c) => (field === 'phone' ? c.phone : String(c[field] || '').toLowerCase());
  const typedPhone = normPhone($('na-phone').value);
  suggestions = knownCustomers()
    .filter((c) => hay(c).includes(q) && !(field === 'phone' && c.phone === typedPhone && $('na-name').value.trim()))
    .sort((a, b) => (hay(b).startsWith(q) - hay(a).startsWith(q)) || String(b.last).localeCompare(String(a.last)))
    .slice(0, 6);
  if (!suggestions.length) return;
  suggestBox = document.createElement('div');
  suggestBox.className = 'sugg';
  suggestBox.setAttribute('role', 'listbox');
  suggestBox.innerHTML = suggestions.map((c, i) => `
    <button type="button" role="option" data-i="${i}">
      <span class="material-symbols-outlined text-primary/60" style="font-size:20px">person</span>
      <span class="who"><b>${mark(c.name, field === 'name' ? q : '')}</b>
        <span>${field === 'phone' ? mark(c.phone, q) : esc(fmtPhone(c.phone))}${c.email ? ' · ' + mark(c.email, field === 'email' ? q : '') : ''}</span></span>
      <span class="tag">${c.member ? `★ ${c.member.points || 0} pts` : `${c.bookings} booking${c.bookings === 1 ? '' : 's'}`}</span>
    </button>`).join('');
  input.parentElement.appendChild(suggestBox);
}
function pickSuggest(i) {
  const c = suggestions[i];
  if (!c) return;
  $('na-name').value = c.name;
  $('na-phone').value = fmtPhone(c.phone);
  $('na-email').value = c.email || '';
  $('na-phone').dispatchEvent(new Event('input'));   // rewards tag
  $('na-email').dispatchEvent(new Event('input'));   // "Email confirmation" option
  closeSuggest();                                    // (those events re-open the list)
}
function moveSuggest(d) {
  if (!suggestBox) return;
  suggestAt = (suggestAt + d + suggestions.length) % suggestions.length;
  suggestBox.querySelectorAll('button').forEach((b, i) => { b.classList.toggle('on', i === suggestAt); b.setAttribute('aria-selected', String(i === suggestAt)); });
  suggestBox.querySelectorAll('button')[suggestAt]?.scrollIntoView({ block: 'nearest' });
}
Object.keys(SUGGEST_FIELDS).forEach((id) => {
  const input = $(id);
  input.setAttribute('aria-autocomplete', 'list');
  input.addEventListener('input', () => showSuggest(input));
  input.addEventListener('focus', () => { if (input.value.trim()) showSuggest(input); });
  input.addEventListener('blur', () => setTimeout(closeSuggest, 120));
  input.addEventListener('keydown', (e) => {
    if (!suggestBox) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Enter' && suggestAt >= 0) { e.preventDefault(); pickSuggest(suggestAt); }
    else if (e.key === 'Escape') { escClosedSuggest = true; closeSuggest(); }
  });
});
// Escape that closed the list shouldn't also close the dialog (the dialog's own "cancel" comes next).
$('new-appt-dialog').addEventListener('cancel', (e) => { if (escClosedSuggest) e.preventDefault(); escClosedSuggest = false; });
// mousedown, not click, so the pick happens before the input's blur closes the list.
$('new-appt-dialog').addEventListener('mousedown', (e) => {
  const b = e.target.closest('.sugg [data-i]');
  if (b) { e.preventDefault(); pickSuggest(Number(b.dataset.i)); }
});

$('new-appt-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = (t) => { $('na-error').textContent = t; $('na-error').hidden = false; };
  $('na-error').hidden = true;
  const name = $('na-name').value.trim().replace(/\s+/g, ' ');
  const phone = normPhone($('na-phone').value);
  const email = $('na-email').value.trim().toLowerCase();
  const date = $('na-date').value;
  const idx = $('na-time').value === '' ? NaN : Number($('na-time').value);
  if (!name) { $('na-name').focus(); return err('Enter the customer’s name.'); }
  if (!phone) { $('na-phone').focus(); return err('Enter a valid 10-digit phone number.'); }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('na-email').focus(); return err('That email address doesn’t look right.'); }
  if (!naSel.length) return err('Pick at least one service.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { $('na-date').focus(); return err('Pick a date.'); }
  if (!Number.isInteger(idx) || naFits(idx)) { $('na-time').focus(); return err('Pick an available start time.'); }
  const chosen = naSel.map((id) => services.find((s) => s.id === id)).filter(Boolean);
  const minutes = naMinutes(), slotCount = window.slotsFor(minutes);
  const sendEmail = !!email && $('na-notify').checked;
  await busy($('na-save'), async () => {
    // Re-read the day so two staff can't take the same last seat.
    const snap = await getDocs(query(collection(db, 'slots'), where('date', '==', date)));
    const seats = {};
    snap.docs.forEach((d) => { const x = d.data(); (seats[x.idx] ||= new Set()).add(x.seat); });
    const slotIds = [];
    for (let j = idx; j < idx + slotCount; j++) {
      let seat = -1;
      for (let k = 0; k < naCapacity; k++) if (!(seats[j] || new Set()).has(k)) { seat = k; break; }
      if (seat < 0) { naOcc = []; snap.docs.forEach((d) => { const x = d.data(); naOcc[x.idx] = (naOcc[x.idx] || 0) + 1; }); renderNaTimes(idx); throw new Error('That time was just taken. Pick another time.'); }
      slotIds.push({ id: `${date}_${j}_${seat}`, idx: j, seat });
    }
    const ref = doc(collection(db, 'appointments'));
    const b = writeBatch(db);
    b.set(ref, {
      name, phone, email: email || null, notes: $('na-notes').value.trim(),
      services: chosen.map((s) => ({ id: s.id, name: s.name, price: Number(s.price) || 0, duration: window.serviceMinutes(s) })),
      total: naTotal(), duration: minutes, date, startIdx: idx, slotCount,
      timeLabel: window.slotLabel(idx) + ' – ' + window.slotEndLabel(idx + slotCount),
      slotIds: slotIds.map((x) => x.id), status: 'accepted', source: 'staff',
      createdAt: serverTimestamp(), decidedAt: serverTimestamp(), createdBy: auth.currentUser?.email || null,
    });
    slotIds.forEach((x) => b.set(doc(db, 'slots', x.id), { date, idx: x.idx, seat: x.seat, appt: ref.id }));
    await b.commit();
    $('new-appt-dialog').close();
    let msg = `Booked ${name} · ${longDate(date).replace(/, \d{4}$/, '')}, ${window.slotLabel(idx)}.`;
    if (sendEmail) {
      const r = await window.sendBookingEmail('status', ref.id);
      msg += r === 'sent' ? ' Confirmation emailed.' : ' The confirmation email couldn’t be sent.';
    }
    toast(msg);
  });
});

async function notifyCustomer(a) {
  if (!a.email) return 'no-email';
  return window.sendBookingEmail('status', a.id);
}

// =====================================================================
// REWARDS
// =====================================================================
$('member-search').addEventListener('input', renderMemberList);

function renderMemberList() {
  const q = $('member-search').value.trim().toLowerCase();
  const qd = q.replace(/\D/g, '');
  const list = members.filter((m) => !q ||
    (m.name || '').toLowerCase().includes(q) ||
    (qd && m.id.includes(qd)) ||
    (m.email || '').toLowerCase().includes(q));
  $('member-count').textContent = members.length + (members.length === 1 ? ' member' : ' members') +
    (q ? ` · ${list.length} shown` : '');
  $('member-list').innerHTML = list.length ? list.map((m) => `
    <button class="mrow${m.id === selectedId ? ' on' : ''}" data-id="${esc(m.id)}">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="font-semibold text-on-background truncate">${esc(m.name)}</p>
          <p class="text-xs text-tertiary">${esc(fmtPhone(m.id))}</p>
        </div>
        <div class="text-right shrink-0">
          <p class="font-serif font-bold text-primary">${m.points || 0} <span class="text-[10px] font-sans font-bold uppercase tracking-wider text-tertiary/70">pts</span></p>
          ${m.visitRewardsAvailable > 0 ? '<p class="text-[10px] font-bold uppercase tracking-wider text-secondary">Reward ready</p>' : `<p class="text-[10px] text-tertiary/70">${m.visits || 0} visits</p>`}
        </div>
      </div>
    </button>`).join('')
    : `<p class="text-tertiary/60 text-sm italic px-2 py-6 text-center">${members.length ? 'No matching members.' : 'No members yet — tap “New” to sign someone up.'}</p>`;
}
$('member-list').addEventListener('click', (e) => {
  const b = e.target.closest('.mrow'); if (!b) return;
  selectMember(b.dataset.id);
});

function selectMember(id) {
  if (selectedId !== id) visitSel = [];
  selectedId = id;
  historyItems = [];
  if (unsubHistory) unsubHistory();
  unsubHistory = id ? onSnapshot(query(collection(db, 'members', id, 'history'), orderBy('at', 'desc'), limit(25)), (snap) => {
    historyItems = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderHistory();
  }, (e) => console.error(e)) : null;
  renderMemberList(); renderDetail();
  if (id && window.innerWidth < 1024) $('member-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const card = 'bg-surface-container-lowest rounded-[2rem] p-6 md:p-8 ambient-bloom';

function renderDetail() {
  const el = $('member-detail');
  const m = members.find((x) => x.id === selectedId);
  if (!m) {
    el.innerHTML = `<div class="${card} text-center py-16">
      <span class="material-symbols-outlined text-primary/40" style="font-size:48px">loyalty</span>
      <p class="font-serif text-xl text-on-background mt-4">Select a member</p>
      <p class="text-tertiary text-sm mt-2">Search by phone number or name, or sign up a new member.</p></div>`;
    return;
  }
  const N = Math.max(1, Number(rules.visitsForReward) || 10);
  const punches = Math.min(m.punches || 0, N);
  const pts = m.points || 0;
  const rp = Number(rules.redeemPoints) || 100;
  const canRedeem = pts >= rp;
  const activeSvcs = services.filter((s) => s.active !== false);
  // Keep anything typed into "Record a visit" when live data re-renders the panel.
  const keep = $('visit-form')?.dataset.member === m.id
    ? { amount: $('visit-amount').value, note: $('visit-note').value } : null;

  el.innerHTML = `
  <div class="space-y-6">
    <div class="${card}">
      <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div class="min-w-0">
          <span class="text-secondary font-bold tracking-[0.3em] uppercase text-[10px] block mb-1">Rewards member</span>
          <h2 class="font-serif text-3xl text-on-background break-words">${esc(m.name)}</h2>
          <p class="text-tertiary mt-1">${esc(fmtPhone(m.id))}${m.email ? ' · ' + esc(m.email) : ''}</p>
          <p class="text-tertiary/60 text-xs mt-2">Member since ${fmtDate(m.createdAt)} · Last visit ${fmtDate(m.lastVisit)} · ${m.visits || 0} total visits · ${money(m.totalSpent || 0)} spent</p>
        </div>
        <div class="flex gap-4 shrink-0">
          <button class="btn-text" data-act="edit">Edit</button>
          <button class="btn-text btn-danger" data-act="delete">Delete</button>
        </div>
      </div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-6">
      <div class="${card}">
        <div class="flex items-center justify-between mb-4">
          <p class="text-secondary font-bold text-xs uppercase tracking-[0.2em]">Punch card</p>
          <p class="text-xs text-tertiary">${punches} / ${N}</p>
        </div>
        <div class="flex flex-wrap gap-2 mb-4">
          ${Array.from({ length: N }, (_, i) => `<span class="punch${i < punches ? ' on' : ''}"><span class="material-symbols-outlined" style="font-size:16px">check</span></span>`).join('')}
        </div>
        <p class="text-tertiary text-sm">${N - punches} more visit${N - punches === 1 ? '' : 's'} until: <span class="font-semibold text-on-background">${esc(rules.visitRewardText)}</span></p>
        ${m.visitRewardsAvailable > 0 ? `
          <div class="mt-5 bg-secondary-fixed rounded-2xl p-4 flex items-center justify-between gap-3">
            <p class="text-on-secondary-fixed text-sm font-semibold">${m.visitRewardsAvailable} reward${m.visitRewardsAvailable > 1 ? 's' : ''} ready</p>
            <button class="btn btn-primary" data-act="redeem-visit">Redeem</button>
          </div>` : ''}
      </div>
      <div class="${card}">
        <p class="text-secondary font-bold text-xs uppercase tracking-[0.2em] mb-3">Points</p>
        <p class="font-serif text-5xl text-primary font-bold">${pts}</p>
        <p class="text-tertiary text-sm mt-3">${canRedeem
          ? `${rp} points = <span class="font-semibold text-on-background">${money(rules.redeemValue)} off</span>`
          : `${rp - pts} more points until ${money(rules.redeemValue)} off`}</p>
        <div class="mt-5 flex flex-wrap gap-3 items-center">
          <button class="btn btn-gold" data-act="redeem-points" ${canRedeem ? '' : 'disabled'}>Redeem ${rp} pts</button>
          <button class="btn-text" data-act="adjust">Adjust</button>
        </div>
      </div>
    </div>

    <form id="visit-form" data-member="${esc(m.id)}" class="${card}" novalidate>
      <div class="flex items-center gap-3 mb-5"><span class="material-symbols-outlined text-primary">add_task</span><h3 class="font-serif text-xl">Record a visit</h3></div>
      ${activeSvcs.length ? `<p class="e-label mb-2">Services (optional — fills in the total)</p>
      <div id="visit-chips" class="flex flex-wrap gap-2 mb-5">${activeSvcs.map((s) =>
        `<span class="schip${visitSel.includes(s.id) ? ' on' : ''}" data-id="${esc(s.id)}">${esc(s.name)} · ${money(s.price)}</span>`).join('')}</div>` : ''}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-6">
        <div class="e-group"><label class="e-label mb-1" for="visit-amount">Amount spent ($)</label><input id="visit-amount" class="e-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" required/></div>
        <div class="e-group"><label class="e-label mb-1" for="visit-note">Note <span style="opacity:.5;font-weight:400;text-transform:none;letter-spacing:0">(optional)</span></label><input id="visit-note" class="e-input" autocomplete="off"/></div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-4 mt-6">
        <p id="visit-preview" class="text-tertiary text-sm"></p>
        <button class="btn btn-primary" id="visit-btn">Record visit</button>
      </div>
    </form>

    <div class="${card}">
      <p class="text-secondary font-bold text-xs uppercase tracking-[0.2em] mb-4">Recent activity</p>
      <div id="history-list"></div>
    </div>
  </div>`;

  if (keep) { $('visit-amount').value = keep.amount; $('visit-note').value = keep.note; }
  updateVisitPreview();
  renderHistory();
}

function updateVisitPreview() {
  const inp = $('visit-amount'); if (!inp) return;
  const amt = Number(inp.value) || 0;
  const earned = Math.floor(amt * (Number(rules.pointsPerDollar) || 0));
  $('visit-preview').textContent = `+1 punch · +${earned} point${earned === 1 ? '' : 's'}`;
}

function renderHistory() {
  const el = $('history-list'); if (!el) return;
  const label = {
    visit: (h) => `Visit${h.amount ? ' · ' + money(h.amount) : ''}`,
    redeem_points: () => 'Redeemed points',
    redeem_visit: () => 'Redeemed punch-card reward',
    adjust: () => 'Points adjusted',
    signup: () => 'Joined rewards',
    rename: () => 'Name changed',
  };
  el.innerHTML = historyItems.length ? `<div class="space-y-3">${historyItems.map((h) => `
    <div class="flex items-start justify-between gap-4 pb-3" style="border-bottom:1px solid rgba(221,191,196,.2)">
      <div class="min-w-0">
        <p class="text-sm font-semibold text-on-background">${esc((label[h.type] || (() => h.type))(h))}</p>
        ${h.services?.length ? `<p class="text-xs text-tertiary">${esc(h.services.join(', '))}</p>` : ''}
        ${h.note ? `<p class="text-xs text-tertiary italic">${esc(h.note)}</p>` : ''}
        <p class="text-[11px] text-tertiary/60">${fmtDate(h.at, true)}</p>
      </div>
      ${h.pointsDelta ? `<span class="font-serif font-bold shrink-0 ${h.pointsDelta > 0 ? 'text-primary' : 'text-tertiary'}">${h.pointsDelta > 0 ? '+' : ''}${h.pointsDelta} pts</span>` : ''}
    </div>`).join('')}</div>` : '<p class="text-tertiary/60 text-sm italic">No activity yet.</p>';
}

// Delegated events inside the detail panel
$('member-detail').addEventListener('input', (e) => { if (e.target.id === 'visit-amount') updateVisitPreview(); });
$('member-detail').addEventListener('click', async (e) => {
  const chip = e.target.closest('#visit-chips .schip');
  if (chip) {
    const id = chip.dataset.id;
    visitSel = visitSel.includes(id) ? visitSel.filter((x) => x !== id) : [...visitSel, id];
    chip.classList.toggle('on', visitSel.includes(id));
    $('visit-amount').value = visitSel.length
      ? round2(visitSel.reduce((t, sid) => t + (Number(services.find((s) => s.id === sid)?.price) || 0), 0)) : '';
    updateVisitPreview();
    return;
  }
  const btn = e.target.closest('[data-act]'); if (!btn) return;
  const m = members.find((x) => x.id === selectedId); if (!m) return;
  const act = btn.dataset.act;
  if (act === 'edit') openMemberDialog(m);
  if (act === 'delete') {
    if (!await confirmDialog({ title: 'Delete member?', message: `${m.name} and all of their rewards history will be deleted. This can't be undone.`, confirmText: 'Delete', danger: true })) return;
    await busy(btn, async () => { await deleteMember(m.id); selectMember(null); toast('Member deleted.'); });
  }
  if (act === 'redeem-points') {
    if (!await confirmDialog({ title: 'Redeem points?', message: `Redeem ${rules.redeemPoints} points from ${m.name} for ${money(rules.redeemValue)} off.`, confirmText: 'Redeem', icon: 'redeem' })) return;
    await busy(btn, async () => { await redeemPoints(m.id); toast(`Redeemed — ${money(rules.redeemValue)} off.`); });
  }
  if (act === 'redeem-visit') {
    if (!await confirmDialog({ title: 'Redeem reward?', message: `Redeem “${rules.visitRewardText}” for ${m.name}.`, confirmText: 'Redeem', icon: 'redeem' })) return;
    await busy(btn, async () => { await redeemVisitReward(m.id); toast('Punch-card reward redeemed.'); });
  }
  if (act === 'adjust') {
    const r = await confirmDialog({
      title: 'Adjust points',
      message: `Add or remove points for ${m.name}. Use a negative number to remove.`,
      confirmText: 'Update points',
      icon: 'tune',
      fields: [
        { name: 'points', label: 'Points', type: 'number', step: '1', inputmode: 'numeric', placeholder: 'e.g. 25 or -10' },
        { name: 'note', label: 'Reason', optional: true },
      ],
      validate: (v) => (Number.isInteger(Number(v.points)) && Number(v.points) !== 0 && v.points.trim() !== '' ? '' : 'Enter a whole number other than 0.'),
    });
    if (!r) return;
    const delta = Number(r.points);
    const note = r.note.trim();
    await busy(btn, async () => { await adjustPoints(m.id, delta, note); toast('Points updated.'); });
  }
});
$('member-detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'visit-form') return;
  e.preventDefault();
  const amount = round2(Number($('visit-amount').value));
  if (!(amount >= 0) || $('visit-amount').value === '') { toast('Enter the amount spent (0 is fine).', true); return; }
  const note = $('visit-note').value.trim();
  const svcNames = visitSel.map((id) => services.find((s) => s.id === id)?.name).filter(Boolean);
  await busy($('visit-btn'), async () => {
    const r = await recordVisit(selectedId, amount, note, svcNames);
    visitSel = [];
    $('visit-amount').value = ''; $('visit-note').value = '';
    document.querySelectorAll('#visit-chips .schip.on').forEach((c) => c.classList.remove('on'));
    updateVisitPreview();
    toast(r.rewardEarned ? `Reward earned! ${rules.visitRewardText} 🎉` : `Visit recorded · +${r.earned} points`);
  });
});

// ---------- member data operations ----------
const memberRef = (id) => doc(db, 'members', id);
const newHistoryRef = (id) => doc(collection(db, 'members', id, 'history'));

async function recordVisit(id, amount, note, svcNames) {
  const N = Math.max(1, Number(rules.visitsForReward) || 10);
  const earned = Math.floor(amount * (Number(rules.pointsPerDollar) || 0));
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(memberRef(id));
    if (!snap.exists()) throw new Error('Member not found.');
    const m = snap.data();
    let punches = (m.punches || 0) + 1;
    let rewards = m.visitRewardsAvailable || 0;
    const rewardEarned = punches >= N;
    if (rewardEarned) { punches = 0; rewards += 1; }
    tx.update(memberRef(id), {
      visits: (m.visits || 0) + 1,
      punches,
      visitRewardsAvailable: rewards,
      points: (m.points || 0) + earned,
      totalSpent: round2((m.totalSpent || 0) + amount),
      lastVisit: serverTimestamp(),
    });
    tx.set(newHistoryRef(id), { type: 'visit', amount, pointsDelta: earned, services: svcNames, note, at: serverTimestamp() });
    return { earned, rewardEarned };
  });
}

async function redeemPoints(id) {
  const rp = Number(rules.redeemPoints) || 100;
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(memberRef(id));
    const pts = snap.data()?.points || 0;
    if (pts < rp) throw new Error(`Not enough points (needs ${rp}).`);
    tx.update(memberRef(id), { points: pts - rp });
    tx.set(newHistoryRef(id), { type: 'redeem_points', pointsDelta: -rp, amount: Number(rules.redeemValue) || 0, note: `${money(rules.redeemValue)} off`, at: serverTimestamp() });
  });
}

async function redeemVisitReward(id) {
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(memberRef(id));
    const n = snap.data()?.visitRewardsAvailable || 0;
    if (n < 1) throw new Error('No punch-card reward available.');
    tx.update(memberRef(id), { visitRewardsAvailable: n - 1 });
    tx.set(newHistoryRef(id), { type: 'redeem_visit', note: rules.visitRewardText, at: serverTimestamp() });
  });
}

async function adjustPoints(id, delta, note) {
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(memberRef(id));
    const pts = snap.data()?.points || 0;
    tx.update(memberRef(id), { points: Math.max(0, pts + delta) });
    tx.set(newHistoryRef(id), { type: 'adjust', pointsDelta: Math.max(-pts, delta), note, at: serverTimestamp() });
  });
}

async function deleteDocsInChunks(refs) {
  for (let i = 0; i < refs.length; i += 400) {
    const b = writeBatch(db);
    refs.slice(i, i + 400).forEach((r) => b.delete(r));
    await b.commit();
  }
}
async function deleteMember(id) {
  const hist = await getDocs(collection(db, 'members', id, 'history'));
  await deleteDocsInChunks(hist.docs.map((d) => d.ref));
  await deleteDoc(memberRef(id));
}

// ---------- new / edit member dialog ----------
let editingId = null;
$('new-member-btn').addEventListener('click', () => openMemberDialog(null));
$('member-cancel').addEventListener('click', () => $('member-dialog').close());

function openMemberDialog(m, prefill) {
  editingId = m ? m.id : null;
  $('member-dialog-title').textContent = m ? 'Edit member' : 'New rewards member';
  $('member-save').textContent = m ? 'Save' : 'Sign up';
  $('m-name').value = m?.name || '';
  // Pre-fill phone from search box when it looks like a number
  const q = $('member-search').value.replace(/\D/g, '');
  $('m-phone').value = m ? fmtPhone(m.id) : (q.length >= 7 ? q : '');
  $('m-email').value = m?.email || '';
  if (prefill) {
    $('m-name').value = prefill.name || '';
    $('m-phone').value = prefill.phone && prefill.phone.length === 10 ? fmtPhone(prefill.phone) : prefill.phone || '';
    $('m-email').value = prefill.email || '';
  }
  $('member-error').hidden = true;
  $('member-dialog').showModal();
  $('m-name').focus();
}

$('member-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('m-name').value.trim().replace(/\s+/g, ' ');
  const phone = normPhone($('m-phone').value);
  const email = $('m-email').value.trim().toLowerCase();
  const showErr = (t) => { $('member-error').textContent = t; $('member-error').hidden = false; };
  if (!name) return showErr('Please enter a name.');
  if (!phone) return showErr('Please enter a valid 10-digit phone number.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showErr('That email address doesn’t look right.');

  const btn = $('member-save');
  btn.disabled = true;
  try {
    if (!editingId) {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(memberRef(phone));
        if (snap.exists()) throw new Error(`${fmtPhone(phone)} is already a member (${snap.data().name}).`);
        tx.set(memberRef(phone), {
          name, phone, email: email || null,
          visits: 0, punches: 0, visitRewardsAvailable: 0, points: 0, totalSpent: 0,
          createdAt: serverTimestamp(), lastVisit: null,
        });
        tx.set(newHistoryRef(phone), { type: 'signup', at: serverTimestamp() });
      });
      toast(`${name} joined rewards!`);
    } else if (phone === editingId) {
      await updateDoc(memberRef(editingId), { name, email: email || null });
      toast('Member updated.');
    } else {
      await changeMemberPhone(editingId, phone, { name, email: email || null });
      toast('Member updated.');
    }
    $('member-dialog').close();
    $('member-search').value = '';
    selectMember(phone);
  } catch (err) {
    console.error(err); showErr(errMsg(err));
  } finally { btn.disabled = false; }
});

/** Phone number is the document id, so changing it moves the member + history to a new doc. */
async function changeMemberPhone(oldId, newId, fields) {
  const existing = await getDoc(memberRef(newId));
  if (existing.exists()) throw new Error(`${fmtPhone(newId)} already belongs to ${existing.data().name}.`);
  const old = await getDoc(memberRef(oldId));
  const hist = await getDocs(collection(db, 'members', oldId, 'history'));
  const b = writeBatch(db);
  b.set(memberRef(newId), { ...old.data(), ...fields, phone: newId });
  hist.docs.slice(0, 450).forEach((d) => b.set(doc(db, 'members', newId, 'history', d.id), d.data()));
  await b.commit();
  await deleteMember(oldId);
}

// =====================================================================
// SERVICES
// =====================================================================
$('svc-cat').innerHTML = Object.entries(CATS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
const DURATIONS = [15, 30, 45, 60, 75, 90, 120];
const durOptions = (cur) => [...new Set([...DURATIONS, cur])].sort((a, b) => a - b)
  .map((d) => `<option value="${d}"${d === cur ? ' selected' : ''}>${d} min</option>`).join('');
$('svc-dur').innerHTML = durOptions(30);

function renderServices() {
  $('seed-box').hidden = services.length > 0;
  $('svc-list').innerHTML = Object.entries(CATS).map(([cat, label]) => {
    const list = services.filter((s) => s.cat === cat);
    return `<div class="${card}">
      <p class="text-secondary font-bold text-xs uppercase tracking-[0.2em] mb-4">${esc(label)}</p>
      ${list.length ? `<div class="space-y-4">${list.map((s, i) => `
        <div class="svc-row grid grid-cols-12 gap-3 sm:gap-4 items-end pb-4" data-id="${esc(s.id)}" style="border-bottom:1px solid rgba(221,191,196,.2)">
          <div class="e-group col-span-12 sm:col-span-4"><label class="e-label mb-1">Name</label><input class="e-input f-name" value="${esc(s.name)}"/></div>
          <div class="e-group col-span-4 sm:col-span-2"><label class="e-label mb-1">Category</label><select class="e-input f-cat">${Object.entries(CATS).map(([k, v]) => `<option value="${k}"${k === s.cat ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
          <div class="e-group col-span-4 sm:col-span-2"><label class="e-label mb-1">Price ($)</label><input class="e-input f-price" type="number" min="0" step="0.01" inputmode="decimal" value="${esc(s.price)}"/></div>
          <div class="e-group col-span-4 sm:col-span-2"><label class="e-label mb-1">Duration</label><select class="e-input f-dur">${durOptions(window.serviceMinutes(s))}</select></div>
          <div class="col-span-12 sm:col-span-2 flex items-center justify-end gap-1">
            <label class="flex items-center gap-1.5 text-xs text-tertiary mr-auto sm:mr-1 cursor-pointer" title="Show on website"><input type="checkbox" class="f-active rounded text-primary focus:ring-primary/30" ${s.active !== false ? 'checked' : ''}/>Live</label>
            <button class="p-1.5 rounded-full hover:bg-surface-container disabled:opacity-30" data-svc="up" ${i === 0 ? 'disabled' : ''} title="Move up" aria-label="Move ${esc(s.name)} up"><span class="material-symbols-outlined" style="font-size:18px">arrow_upward</span></button>
            <button class="p-1.5 rounded-full hover:bg-surface-container disabled:opacity-30" data-svc="down" ${i === list.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move ${esc(s.name)} down"><span class="material-symbols-outlined" style="font-size:18px">arrow_downward</span></button>
            <button class="p-1.5 rounded-full hover:bg-error-container text-error" data-svc="delete" title="Delete" aria-label="Delete ${esc(s.name)}"><span class="material-symbols-outlined" style="font-size:18px">delete</span></button>
          </div>
          <div class="col-span-12 flex justify-end -mt-1" hidden data-save-wrap>
            <button class="btn btn-primary" data-svc="save">Save changes</button>
          </div>
        </div>`).join('')}</div>`
        : '<p class="text-tertiary/60 text-sm italic">No services in this category.</p>'}
    </div>`;
  }).join('');
}

// Show "Save" when a row is edited
$('svc-list').addEventListener('input', (e) => {
  const row = e.target.closest('.svc-row'); if (!row || e.target.classList.contains('f-active')) return;
  row.querySelector('[data-save-wrap]').hidden = false;
});
$('svc-list').addEventListener('change', async (e) => {
  const row = e.target.closest('.svc-row'); if (!row) return;
  if (e.target.classList.contains('f-active')) {
    try { await updateDoc(doc(db, 'services', row.dataset.id), { active: e.target.checked }); toast(e.target.checked ? 'Shown on website.' : 'Hidden from website.'); }
    catch (err) { toast(errMsg(err), true); }
  } else {
    row.querySelector('[data-save-wrap]').hidden = false;
  }
});
$('svc-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-svc]'); if (!btn) return;
  const row = btn.closest('.svc-row');
  const s = services.find((x) => x.id === row.dataset.id); if (!s) return;
  const act = btn.dataset.svc;
  if (act === 'save') {
    const name = row.querySelector('.f-name').value.trim();
    const price = round2(Number(row.querySelector('.f-price').value));
    const cat = row.querySelector('.f-cat').value;
    if (!name) return toast('Service name can’t be empty.', true);
    if (!(price >= 0) || row.querySelector('.f-price').value === '') return toast('Enter a valid price.', true);
    const patch = { name, price, cat, duration: Number(row.querySelector('.f-dur').value) || 30 };
    if (cat !== s.cat) patch.order = nextOrder(cat);
    await busy(btn, async () => { await updateDoc(doc(db, 'services', s.id), patch); toast(`${name} saved.`); });
  }
  if (act === 'delete') {
    if (!await confirmDialog({ title: 'Delete service?', message: `“${s.name}” will be removed from the menu.`, confirmText: 'Delete', danger: true })) return;
    await busy(btn, async () => { await deleteDoc(doc(db, 'services', s.id)); toast('Service deleted.'); });
  }
  if (act === 'up' || act === 'down') {
    const list = services.filter((x) => x.cat === s.cat);
    const i = list.indexOf(s), j = act === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= list.length) return;
    // Re-number the whole category so orders are always distinct
    [list[i], list[j]] = [list[j], list[i]];
    const base = Math.min(...list.map((x) => x.order ?? 0));
    const b = writeBatch(db);
    list.forEach((x, k) => b.update(doc(db, 'services', x.id), { order: base + k }));
    await busy(btn, () => b.commit());
  }
});

function nextOrder(cat) {
  // Categories are spaced by 1000 so the public site's single sort keeps them grouped.
  const catIdx = Object.keys(CATS).indexOf(cat);
  const inCat = services.filter((s) => s.cat === cat).map((s) => s.order ?? 0);
  return inCat.length ? Math.max(...inCat) + 1 : catIdx * 1000;
}

$('add-svc-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('svc-name').value.trim().replace(/\s+/g, ' ');
  const cat = $('svc-cat').value;
  const priceRaw = $('svc-price').value;
  const price = round2(Number(priceRaw));
  if (!name) return toast('Enter a service name.', true);
  if (priceRaw === '' || !(price >= 0)) return toast('Enter a valid price.', true);
  let id = slugify(name), n = 2;
  while (services.some((s) => s.id === id)) id = `${slugify(name)}-${n++}`;
  await busy(e.submitter || $('add-svc-form').querySelector('button'), async () => {
    await setDoc(doc(db, 'services', id), { name, cat, price, duration: Number($('svc-dur').value) || 30, order: nextOrder(cat), active: true });
    $('svc-name').value = ''; $('svc-price').value = '';
    toast(`${name} added.`);
  });
});

$('seed-btn').addEventListener('click', async (e) => {
  await busy(e.currentTarget, async () => {
    const b = writeBatch(db);
    const counters = {};
    window.DEFAULT_SERVICES.forEach((s) => {
      const base = Object.keys(CATS).indexOf(s.cat) * 1000;
      counters[s.cat] = (counters[s.cat] ?? -1) + 1;
      b.set(doc(db, 'services', s.id), { name: s.name, cat: s.cat, price: s.price, duration: s.duration, order: base + counters[s.cat], active: true });
    });
    const [rs, bs, hs] = await Promise.all(['rewards', 'booking', 'hours'].map((id) => getDoc(doc(db, 'settings', id))));
    if (!rs.exists()) b.set(doc(db, 'settings', 'rewards'), { ...window.DEFAULT_REWARDS });
    if (!bs.exists()) b.set(doc(db, 'settings', 'booking'), { ...window.DEFAULT_BOOKING });
    if (!hs.exists() && can.settings) b.set(doc(db, 'settings', 'hours'), { ...window.normalizeHours(window.DEFAULT_HOURS), updatedAt: serverTimestamp() });
    await b.commit();
    toast('Default services loaded.');
  });
});

// =====================================================================
// SETTINGS
// =====================================================================
function fillSettings() {
  $('set-visits').value = rules.visitsForReward;
  $('set-visit-text').value = rules.visitRewardText;
  $('set-ppd').value = rules.pointsPerDollar;
  $('set-rp').value = rules.redeemPoints;
  $('set-rv').value = rules.redeemValue;
  $('settings-summary').textContent =
    `Every ${rules.visitsForReward} visits → ${rules.visitRewardText}. ${rules.pointsPerDollar} pt per $1; ${rules.redeemPoints} pts = ${money(rules.redeemValue)} off.`;
}
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = {
    visitsForReward: Math.trunc(Number($('set-visits').value)),
    visitRewardText: $('set-visit-text').value.trim(),
    pointsPerDollar: Number($('set-ppd').value),
    redeemPoints: Math.trunc(Number($('set-rp').value)),
    redeemValue: round2(Number($('set-rv').value)),
  };
  if (!(v.visitsForReward >= 1) || !v.visitRewardText || !(v.pointsPerDollar >= 0) || !(v.redeemPoints >= 1) || !(v.redeemValue >= 0)) {
    return toast('Please check the values — all fields are required.', true);
  }
  await busy(e.submitter || $('settings-form').querySelector('[type=submit]'), async () => {
    await setDoc(doc(db, 'settings', 'rewards'), v);
    toast('Reward rules saved.');
  });
});

$('booking-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const capacity = Math.trunc(Number($('set-capacity').value));
  if (!(capacity >= 1 && capacity <= 20)) return toast('Enter a number from 1 to 20.', true);
  await busy(e.submitter || $('booking-form').querySelector('[type=submit]'), async () => {
    await setDoc(doc(db, 'settings', 'booking'), { capacity });
    toast(`Saved — up to ${capacity} customer${capacity > 1 ? 's' : ''} at the same time.`);
  });
});

// ---------- Kiosk tips ----------
// Up to 4 tip percentages for kiosk card checkout, one of them (or none) pre-selected.
const pctLabel = (n) => `${n}%`;
function fillTips(t) {
  const vals = [...t.options, '', '', '', ''].slice(0, 4);
  $('tips-rows').innerHTML = vals.map((v, i) => `
    <div class="rounded-2xl bg-surface-container-low p-4">
      <label class="e-label mb-1 block" for="tip-${i}">Tip ${i + 1}</label>
      <div class="flex items-baseline gap-1"><input id="tip-${i}" class="e-input" type="number" min="1" max="100" step="0.5" inputmode="decimal" value="${v}" placeholder="—"/><span class="text-tertiary">%</span></div>
      <label class="flex items-center gap-2 text-xs text-tertiary mt-3"><input type="radio" name="tip-default" value="${i}" class="text-primary focus:ring-primary" ${v !== '' && v === t.default ? 'checked' : ''}/> Default</label>
    </div>`).join('');
  document.querySelector('[name=tip-default][value=none]').checked = t.default === null;
  $('tip-show-none').checked = t.noTip;
  syncNoTip();
  const buttons = [...(t.noTip ? ['No tip'] : []), ...t.options.map(pctLabel), 'Other'];
  $('tips-summary').textContent = `Kiosk shows: ${buttons.join(' · ')}${t.default !== null ? ` (default ${pctLabel(t.default)})` : ' (no tip selected by default)'}`;
}
/** "No tip selected by default" only makes sense while the No tip button is shown. */
function syncNoTip() {
  const show = $('tip-show-none').checked, none = document.querySelector('[name=tip-default][value=none]');
  $('tip-none-default-wrap').classList.toggle('opacity-40', !show);
  none.disabled = !show;
  if (!show && none.checked) none.checked = false;
}
$('tip-show-none').addEventListener('change', syncNoTip);
$('tips-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = [0, 1, 2, 3].map((i) => $(`tip-${i}`).value.trim());
  const nums = raw.map((v) => (v === '' ? null : Math.round(Number(v) * 10) / 10));
  if (nums.some((n) => n !== null && !(n > 0 && n <= 100))) return toast('Each tip must be a percentage from 1 to 100.', true);
  const options = nums.filter((n) => n !== null);
  if (new Set(options).size !== options.length) return toast('Each tip percentage can only be used once.', true);
  const picked = document.querySelector('[name=tip-default]:checked')?.value;
  const def = picked === undefined || picked === 'none' ? null : nums[Number(picked)];
  if (picked !== undefined && picked !== 'none' && def === null) return toast('The default tip box is empty. Pick another default or fill it in.', true);
  const noTip = $('tip-show-none').checked;
  if (!noTip && !options.length) return toast('Add at least one tip, or show the No tip button.', true);
  if (!noTip && def === null) return toast('Without a No tip button, pick one of the tips as the default.', true);
  const tips = { options: [...options].sort((a, b) => a - b), default: def, noTip };
  await busy(e.submitter || $('tips-form').querySelector('[type=submit]'), async () => {
    await setDoc(doc(db, 'settings', 'tips'), { ...tips, updatedAt: serverTimestamp(), updatedBy: auth.currentUser?.email || null });
    toast('Kiosk tips saved.');
  });
});

// ---------- Reviews (website carousel) ----------
// Visible reviews show on the website in `order`, up to MAX_SHOWN_REVIEWS. Every change saves at once.
let reviews = [];
const MAX_REVIEWS = window.MAX_SHOWN_REVIEWS;
const shownReviews = () => reviews.filter((r) => r.visible).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
const hiddenReviews = () => reviews.filter((r) => !r.visible).sort((a, b) => String(a.name).localeCompare(String(b.name)));
const starRow = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
function reviewRow(r, i, shown, count) {
  return `<div class="rv-row${shown ? '' : ' off'}" data-rv="${esc(r.id)}">
    ${shown ? `<span class="rv-handle material-symbols-outlined" data-drag title="Drag to move" aria-hidden="true">drag_indicator</span><span class="rv-num">${i + 1}</span>` : ''}
    <div class="rv-body">
      <p class="text-sm"><b class="text-on-background">${esc(r.name)}</b> <span class="text-secondary" aria-label="${r.rating} stars">${starRow(r.rating)}</span>${r.label ? ` <span class="text-xs text-tertiary/70 uppercase tracking-wider">· ${esc(r.label)}</span>` : ''}</p>
      <p class="rv-text">${esc(r.text)}</p>
    </div>
    <div class="flex items-center shrink-0">
      ${shown ? `<button type="button" class="rv-icon" data-rv-act="up" aria-label="Move ${esc(r.name)} up" ${i === 0 ? 'disabled' : ''}><span class="material-symbols-outlined" style="font-size:18px">arrow_upward</span></button>
      <button type="button" class="rv-icon" data-rv-act="down" aria-label="Move ${esc(r.name)} down" ${i === count - 1 ? 'disabled' : ''}><span class="material-symbols-outlined" style="font-size:18px">arrow_downward</span></button>` : ''}
      <button type="button" class="rv-icon" data-rv-act="toggle" title="${shown ? 'Hide from the website' : 'Show on the website'}" aria-label="${shown ? 'Hide' : 'Show'} ${esc(r.name)}"><span class="material-symbols-outlined" style="font-size:18px">${shown ? 'visibility_off' : 'visibility'}</span></button>
      <button type="button" class="rv-icon" data-rv-act="edit" aria-label="Edit ${esc(r.name)}"><span class="material-symbols-outlined" style="font-size:18px">edit</span></button>
      <button type="button" class="rv-icon" data-rv-act="delete" aria-label="Delete ${esc(r.name)}"><span class="material-symbols-outlined" style="font-size:18px">delete</span></button>
    </div>
  </div>`;
}
function renderReviewsAdmin() {
  const shown = shownReviews(), hidden = hiddenReviews();
  $('rv-admin').innerHTML = !reviews.length
    ? `<div class="rounded-2xl bg-surface-container-low p-5 text-sm text-tertiary">
        No reviews here yet, so the website shows its 3 built-in reviews.
        <button type="button" id="rv-seed" class="btn btn-soft mt-3">Start with those 3 reviews</button></div>`
    : `<p class="e-label mb-2">On the website · ${shown.length} of ${MAX_REVIEWS}</p>
       <div id="rv-shown">${shown.length ? shown.map((r, i) => reviewRow(r, i, true, shown.length)).join('') : '<p class="text-sm text-tertiary">None shown, so the website shows its 3 built-in reviews.</p>'}</div>
       ${hidden.length ? `<p class="e-label mt-6 mb-2">Not shown · ${hidden.length}</p><div>${hidden.map((r) => reviewRow(r, 0, false, 0)).join('')}</div>` : ''}`;
  $('reviews-summary').textContent = shown.length
    ? `On the website now: ${shown.length} review${shown.length > 1 ? 's' : ''}, starting with ${shown[0].name}${shown[0].name.endsWith('.') ? '' : '.'}`
    : 'On the website now: the 3 built-in reviews.';
}
/** Saves the shown reviews' order (ids in website order). */
async function saveReviewOrder(ids) {
  const b = writeBatch(db);
  ids.forEach((id, i) => b.update(doc(db, 'reviews', id), { order: (i + 1) * 10, updatedAt: serverTimestamp() }));
  await b.commit();
}
async function reviewForm(r) {
  return confirmDialog({
    title: r ? 'Edit review' : 'Add review',
    message: r ? '' : 'Copy it from your Google listing (or wherever it was left). Only use real reviews.',
    confirmText: r ? 'Save' : 'Add review',
    fields: [
      { name: 'name', label: 'Name shown', value: r?.name || '', placeholder: 'e.g. Priya S.' },
      { name: 'rating', label: 'Stars (1–5)', type: 'number', value: String(r?.rating || 5), inputmode: 'numeric', step: '1' },
      { name: 'label', label: 'Label', value: r?.label ?? 'Google review', optional: true, placeholder: 'e.g. Google review, Monthly client' },
      { name: 'text', label: 'Review', type: 'textarea', value: r?.text || '' },
    ],
    validate: (v) => {
      if (!v.name.trim()) return 'Enter the name to show.';
      if (v.name.trim().length > 60) return 'Keep the name under 60 characters.';
      const n = Number(v.rating);
      if (!Number.isInteger(n) || n < 1 || n > 5) return 'Stars must be a whole number from 1 to 5.';
      if (v.label.trim().length > 40) return 'Keep the label under 40 characters.';
      if (!v.text.trim()) return 'Paste the review text.';
      if (v.text.trim().length > 1200) return 'That review is too long (1,200 characters max).';
      return '';
    },
  });
}
const cleanReview = (v) => ({ name: v.name.trim().replace(/\s+/g, ' '), rating: Number(v.rating), label: v.label.trim(), text: v.text.trim().replace(/^[“"]|[”"]$/g, '') });
$('rv-add').addEventListener('click', async () => {
  const v = await reviewForm(null);
  if (!v) return;
  const shown = shownReviews(), visible = shown.length < MAX_REVIEWS;
  await setDoc(doc(collection(db, 'reviews')), {
    ...cleanReview(v), visible, order: ((shown.at(-1)?.order) || 0) + 10,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  });
  toast(visible ? 'Review added to the end of the website list.' : `Review added. ${MAX_REVIEWS} are already shown, so it's hidden for now.`);
});
$('rv-admin').addEventListener('click', async (e) => {
  if (e.target.closest('#rv-seed')) {
    const b = writeBatch(db);
    window.DEFAULT_REVIEWS.forEach((r, i) => b.set(doc(collection(db, 'reviews')), { ...r, visible: true, order: (i + 1) * 10, createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    await b.commit();
    return toast('Added the 3 reviews from the website.');
  }
  const btn = e.target.closest('[data-rv-act]'); if (!btn) return;
  const r = reviews.find((x) => x.id === btn.closest('[data-rv]').dataset.rv); if (!r) return;
  const act = btn.dataset.rvAct;
  const ids = shownReviews().map((x) => x.id);
  if (act === 'up' || act === 'down') {
    const i = ids.indexOf(r.id), j = i + (act === 'up' ? -1 : 1);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    return saveReviewOrder(ids).catch((err) => toast(errMsg(err), true));
  }
  if (act === 'toggle') {
    if (!r.visible && ids.length >= MAX_REVIEWS) return toast(`The website shows up to ${MAX_REVIEWS} reviews. Hide one first.`, true);
    const order = r.visible ? r.order : ((shownReviews().at(-1)?.order) || 0) + 10;   // shown again → at the end
    await updateDoc(doc(db, 'reviews', r.id), { visible: !r.visible, order, updatedAt: serverTimestamp() });
    return toast(r.visible ? `${r.name} is hidden from the website.` : `${r.name} is on the website (last).`);
  }
  if (act === 'edit') {
    const v = await reviewForm(r);
    if (!v) return;
    await updateDoc(doc(db, 'reviews', r.id), { ...cleanReview(v), updatedAt: serverTimestamp() });
    return toast('Review saved.');
  }
  if (act === 'delete') {
    const ok = await confirmDialog({ title: 'Delete review?', message: `${r.name}: “${r.text.slice(0, 120)}${r.text.length > 120 ? '…' : ''}”`, confirmText: 'Delete', danger: true });
    if (!ok) return;
    await deleteDoc(doc(db, 'reviews', r.id));
    toast('Review deleted.');
  }
});
// Drag and drop by the handle (pointer events, so it works with a mouse and on touch screens).
let rvDrag = null;
$('rv-admin').addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('[data-drag]'); if (!handle) return;
  const row = handle.closest('.rv-row');
  e.preventDefault();
  row.setPointerCapture(e.pointerId);
  rvDrag = { row, y: e.clientY, before: shownReviews().map((x) => x.id).join() };
  row.classList.add('dragging');
});
window.addEventListener('pointermove', (e) => {
  if (!rvDrag) return;
  const { row } = rvDrag;
  row.style.transform = `translateY(${e.clientY - rvDrag.y}px)`;
  const prev = row.previousElementSibling, next = row.nextElementSibling;
  // Swap with a neighbour once the pointer passes its middle. The neighbour is what moves in the
  // page: moving the dragged row itself would make the browser drop its pointer capture.
  if (prev && e.clientY < prev.getBoundingClientRect().top + prev.offsetHeight / 2) {
    row.parentNode.insertBefore(prev, row.nextSibling); rvDrag.y -= prev.offsetHeight + 8;
  } else if (next && e.clientY > next.getBoundingClientRect().top + next.offsetHeight / 2) {
    row.parentNode.insertBefore(next, row); rvDrag.y += next.offsetHeight + 8;
  }
  row.style.transform = `translateY(${e.clientY - rvDrag.y}px)`;
});
const endRvDrag = async () => {
  if (!rvDrag) return;
  const { row, before } = rvDrag;
  rvDrag = null;
  row.classList.remove('dragging'); row.style.transform = '';
  const ids = [...$('rv-shown').querySelectorAll('[data-rv]')].map((x) => x.dataset.rv);
  if (ids.join() === before) return;
  try { await saveReviewOrder(ids); toast('Order saved. The website shows them in this order.'); }
  catch (err) { toast(errMsg(err), true); renderReviewsAdmin(); }
};
window.addEventListener('pointerup', endRvDrag);
window.addEventListener('pointercancel', endRvDrag);

// ---------- Store hours ----------
// One row per weekday (Monday first). Saved to settings/hours, which the
// website reads for its "Hours" section and its booking times.
const HOUR_ORDER = [1, 2, 3, 4, 5, 6, 0];
let hoursDirty = false;
function fillHours(force) {
  if (hoursDirty && !force) return;          // don't wipe what someone is typing
  $('hours-rows').innerHTML = HOUR_ORDER.map((w) => {
    const d = window.HOURS.days[w], open = !d.closed;
    return `<div class="hours-row" data-wd="${w}">
      <label class="hours-day"><input type="checkbox" class="hours-open" ${open ? 'checked' : ''} aria-label="Open on ${window.WEEKDAYS[w]}"/><span>${window.WEEKDAYS[w]}</span></label>
      <input type="time" class="e-input hours-from" step="1800" value="${open ? d.open.padStart(5, '0') : '11:00'}" aria-label="${window.WEEKDAYS[w]} opens" ${open ? '' : 'disabled'}/>
      <span class="text-tertiary text-sm">to</span>
      <input type="time" class="e-input hours-to" step="1800" value="${open ? d.close.padStart(5, '0') : '19:00'}" aria-label="${window.WEEKDAYS[w]} closes" ${open ? '' : 'disabled'}/>
      <span class="hours-closed text-tertiary text-sm italic" ${open ? 'hidden' : ''}>Closed</span>
    </div>`;
  }).join('');
  $('hours-summary').textContent = (hoursSaved ? 'On the website now: ' : 'Not saved yet. The website shows these default hours: ')
    + window.hoursSummary().map((g) => `${g.days} ${g.time}`).join(' · ');
}
$('hours-rows').addEventListener('input', () => { hoursDirty = true; });
$('hours-rows').addEventListener('change', (e) => {
  hoursDirty = true;
  const row = e.target.closest('.hours-row');
  if (row && e.target.classList.contains('hours-open')) {
    const on = e.target.checked;
    row.querySelectorAll('input[type=time]').forEach((x) => { x.disabled = !on; });
    row.querySelector('.hours-closed').hidden = on;
  }
});
$('hours-reset').addEventListener('click', () => {
  hoursDirty = false; fillHours(true);
});
$('hours-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const days = Array(7);
  const toMin = (v) => { const [h, m] = v.split(':').map(Number); return h * 60 + m; };
  for (const row of $('hours-rows').querySelectorAll('.hours-row')) {
    const w = Number(row.dataset.wd), name = window.WEEKDAYS[w];
    if (!row.querySelector('.hours-open').checked) { days[w] = { closed: true }; continue; }
    const open = row.querySelector('.hours-from').value, close = row.querySelector('.hours-to').value;
    if (!/^\d{2}:\d{2}$/.test(open) || !/^\d{2}:\d{2}$/.test(close)) return toast(`Enter opening and closing times for ${name}.`, true);
    if (toMin(open) % 30 || toMin(close) % 30) return toast(`${name}: use times on the hour or half hour (bookings are in 30-minute steps).`, true);
    if (toMin(close) - toMin(open) < 30) return toast(`${name}: closing must be at least 30 minutes after opening.`, true);
    days[w] = { open, close };
  }
  if (days.every((d) => d.closed)) return toast('Open at least one day, or customers can’t book.', true);
  await busy(e.submitter || $('hours-form').querySelector('button[type=submit]'), async () => {
    await setDoc(doc(db, 'settings', 'hours'), { days, updatedAt: serverTimestamp(), updatedBy: auth.currentUser?.email || null });
    hoursDirty = false;
    fillHours(true);
    toast('Store hours saved. The website and booking times use them now.');
  });
});

// ---------- Social media ----------
// Up to SOCIAL_MAX links, saved to settings/social and shown as icons in the
// website's Contact section and footer (js/social-links.js has the platforms).
let socialDirty = false;
let socialDraft = [];
function socialRowHtml(l, i, n) {
  const opts = Object.entries(window.SOCIAL_PLATFORMS)
    .map(([k, p]) => `<option value="${k}"${k === l.platform ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  return `<div class="social-row" data-i="${i}">
    <span class="social-ico">${window.socialIcon(l.platform)}</span>
    <select class="e-input social-platform" aria-label="Link ${i + 1} platform">${opts}</select>
    <input type="url" class="e-input social-url" value="${esc(l.url)}" placeholder="https://instagram.com/yourpage" aria-label="Link ${i + 1} address" maxlength="300" inputmode="url" autocomplete="off"/>
    <div class="social-acts">
      <button type="button" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Move link ${i + 1} up" title="Move up"><span class="material-symbols-outlined">arrow_upward</span></button>
      <button type="button" data-act="down" ${i === n - 1 ? 'disabled' : ''} aria-label="Move link ${i + 1} down" title="Move down"><span class="material-symbols-outlined">arrow_downward</span></button>
      <button type="button" data-act="remove" aria-label="Remove link ${i + 1}" title="Remove"><span class="material-symbols-outlined">delete</span></button>
    </div>
  </div>`;
}
function renderSocialRows() {
  const n = socialDraft.length;
  $('social-rows').innerHTML = n ? socialDraft.map((l, i) => socialRowHtml(l, i, n)).join('')
    : '<p class="text-tertiary text-sm italic py-2">No links yet. The website hides the social icons until you add one.</p>';
  $('social-add').disabled = n >= window.SOCIAL_MAX;
  $('social-add').title = n >= window.SOCIAL_MAX ? `You can add up to ${window.SOCIAL_MAX} links.` : '';
}
function fillSocial(force) {
  if (socialDirty && !force) return;           // don't wipe what someone is typing
  socialDraft = social.map((l) => ({ ...l }));
  renderSocialRows();
  $('social-summary').textContent = !socialSaved ? 'Not saved yet. The website shows no social links.'
    : social.length ? `On the website now: ${social.map((l) => window.SOCIAL_PLATFORMS[l.platform].name).join(' · ')}`
    : 'The website shows no social links.';
}
$('social-rows').addEventListener('input', (e) => {
  const row = e.target.closest('.social-row');
  if (!row) return;
  socialDirty = true;
  const l = socialDraft[Number(row.dataset.i)];
  if (e.target.classList.contains('social-url')) {
    l.url = e.target.value.trim();
    // Pasted a link while the platform is still the default guess: pick it for them.
    const g = window.guessSocialPlatform(l.url);
    if (g && g !== 'other' && !l.touched && g !== l.platform) {
      l.platform = g;
      row.querySelector('.social-platform').value = g;
      row.querySelector('.social-ico').innerHTML = window.socialIcon(g);
    }
  }
});
$('social-rows').addEventListener('change', (e) => {
  const row = e.target.closest('.social-row');
  if (!row || !e.target.classList.contains('social-platform')) return;
  socialDirty = true;
  const l = socialDraft[Number(row.dataset.i)];
  l.platform = e.target.value; l.touched = true;
  row.querySelector('.social-ico').innerHTML = window.socialIcon(l.platform);
});
$('social-rows').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const i = Number(b.closest('.social-row').dataset.i), act = b.dataset.act;
  socialDirty = true;
  if (act === 'remove') socialDraft.splice(i, 1);
  else {
    const j = act === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= socialDraft.length) return;
    [socialDraft[i], socialDraft[j]] = [socialDraft[j], socialDraft[i]];
  }
  renderSocialRows();
});
$('social-add').addEventListener('click', () => {
  if (socialDraft.length >= window.SOCIAL_MAX) return toast(`You can add up to ${window.SOCIAL_MAX} links.`, true);
  const used = new Set(socialDraft.map((l) => l.platform));
  const platform = ['instagram', 'facebook', 'tiktok', 'youtube', 'google'].find((k) => !used.has(k)) || 'other';
  socialDirty = true;
  socialDraft.push({ platform, url: '' });
  renderSocialRows();
  $('social-rows').querySelector('.social-row:last-child .social-url')?.focus();
});
$('social-reset').addEventListener('click', () => { socialDirty = false; fillSocial(true); });
$('social-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const links = [];
  for (const [i, l] of socialDraft.entries()) {
    let url = (l.url || '').trim();
    if (!url) continue;                          // empty rows are dropped
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    let ok = false;
    try { const u = new URL(url); ok = /^https?:$/.test(u.protocol) && u.hostname.includes('.'); } catch (err) { /* not a URL */ }
    if (!ok || url.length > 300 || /[\s<>"']/.test(url)) {
      $('social-rows').querySelectorAll('.social-url')[i]?.focus();
      return toast(`Link ${i + 1} doesn’t look like a web address.`, true);
    }
    links.push({ platform: l.platform, url });
  }
  if (links.length > window.SOCIAL_MAX) return toast(`You can add up to ${window.SOCIAL_MAX} links.`, true);
  await busy(e.submitter || $('social-form').querySelector('button[type=submit]'), async () => {
    await setDoc(doc(db, 'settings', 'social'), { links, updatedAt: serverTimestamp(), updatedBy: auth.currentUser?.email || null });
    socialDirty = false;
    fillSocial(true);
    toast(links.length ? 'Social links saved. They’re on the website now.' : 'Social links removed from the website.');
  });
});

$('notify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const list = [...new Set($('set-owner-emails').value.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const bad = list.filter((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
  if (bad.length) return toast(`Not a valid email: ${bad.join(', ')}`, true);
  if (list.length > 10) return toast('Use at most 10 emails.', true);
  await busy(e.submitter || $('notify-form').querySelector('[type=submit]'), async () => {
    await setDoc(doc(db, 'private', 'notifications'), { ownerEmails: list });
    toast(list.length ? `Saved — new requests go to ${list.length} email${list.length > 1 ? 's' : ''}.`
      : 'Saved — using the emails set in the email script.');
  });
});

// =====================================================================
// TEAM & ACCESS (super admin only)
// =====================================================================
$('super-email').textContent = SUPER_ADMIN;
const featureChip = (f, label, on, extra = '') =>
  `<button type="button" class="schip${on ? ' on' : ''}" data-feature="${f}" ${extra}>${on ? '✓ ' : ''}${esc(label)}</button>`;
let addFeatures = { appointments: true, rewards: true };
function renderAddFeatures() {
  $('team-add-features').innerHTML = FEATURES.map(([f, l]) => featureChip(f, l, !!addFeatures[f])).join('');
}
renderAddFeatures();
$('team-add-features').addEventListener('click', (e) => {
  const b = e.target.closest('[data-feature]'); if (!b) return;
  addFeatures[b.dataset.feature] = !addFeatures[b.dataset.feature];
  renderAddFeatures();
});
$('team-add-btn').addEventListener('click', () => {
  $('team-add-form').reset();
  addFeatures = { appointments: true, rewards: true };
  renderAddFeatures();
  $('team-add-dialog').showModal();
  $('team-email').focus();
});
$('team-add-close').addEventListener('click', () => $('team-add-dialog').close());
$('team-add-cancel').addEventListener('click', () => $('team-add-dialog').close());

// ---------- login activity (super admin) ----------
const LOGIN_REASON = {
  'auth/invalid-credential': 'Wrong email or password', 'auth/wrong-password': 'Wrong password',
  'auth/user-not-found': 'No account with this email', 'auth/invalid-email': 'Not a valid email',
  'auth/too-many-requests': 'Too many attempts — temporarily locked', 'auth/user-disabled': 'Account disabled',
  'auth/network-request-failed': 'Network error', 'auth/missing-password': 'No password entered',
};
function renderLogins() {
  const dayAgo = Date.now() - 86400e3;
  const failed24 = logins.filter((l) => l.kind === 'login' && !l.ok && l.at?.toMillis?.() > dayAgo).length;
  const ips24 = new Set(logins.filter((l) => l.kind === 'login' && !l.ok && l.at?.toMillis?.() > dayAgo && l.ip).map((l) => l.ip)).size;
  $('login-summary').innerHTML = `Every sign-in attempt and password-reset request on this page, with the IP address, approximate location and device. Latest 200 shown.` +
    (failed24 ? ` <b class="text-error">${failed24} failed sign-in${failed24 === 1 ? '' : 's'} in the last 24 hours${ips24 > 1 ? ` from ${ips24} IP addresses` : ''}.</b>` : '');
  const list = loginFilter === 'failed' ? logins.filter((l) => !l.ok) : logins;
  if (!list.length) { $('login-list').innerHTML = `<p class="text-tertiary text-sm">${loginFilter === 'failed' ? 'No failed attempts.' : 'No sign-in attempts recorded yet.'}</p>`; return; }
  $('login-list').innerHTML = list.map((l) => {
    const d = l.dev || {}, g = l.geo || {};
    const { browser, os } = uaSummary(d.ua || '');
    const devTxt = `${browser} on ${os}${d.model ? ` (${d.model})` : ''}`;
    const chip = l.kind === 'reset'
      ? `<span class="appt-chip st-pending">Reset${l.ok ? '' : ' failed'}</span>`
      : l.ok ? '<span class="appt-chip st-accepted">Signed in</span>' : '<span class="appt-chip st-failed">Failed</span>';
    const reason = l.ok ? '' : (LOGIN_REASON[l.code] || l.code || '');
    const row = (k, v) => (v || v === 0 ? `<dt>${k}</dt><dd>${esc(v)}</dd>` : '');
    return `<details class="login-row rounded-2xl bg-surface-container-low">
      <summary class="p-3 md:px-4 flex flex-wrap md:flex-nowrap items-center gap-x-3 gap-y-1">
        <span class="w-24 shrink-0">${chip}</span>
        <span class="flex-1 min-w-0">
          <span class="block text-sm font-semibold text-on-background truncate">${esc(l.email || '(no email)')}</span>
          <span class="block text-xs text-tertiary truncate">${[reason, l.ip, placeOf(g), devTxt].filter(Boolean).map(esc).join(' · ')}</span>
        </span>
        <span class="text-xs text-tertiary/80 shrink-0">${fmtDate(l.at, true)}</span>
        <span class="material-symbols-outlined login-caret text-tertiary/50 shrink-0 transition-transform" style="font-size:18px">expand_more</span>
      </summary>
      <dl class="kv px-4 pb-4 pt-1">
        ${row('Result', l.kind === 'reset' ? `Password reset ${l.ok ? 'requested' : 'failed'}` : l.ok ? 'Signed in' : 'Failed')}
        ${row('Reason', reason && l.code && reason !== l.code ? `${reason} (${l.code})` : reason)}
        ${row('IP address', l.ip || 'unknown (lookup blocked)')}
        ${row('Location', placeOf(g) + (g.postal ? ` ${g.postal}` : ''))}
        ${row('Internet provider', [g.isp, g.asn].filter(Boolean).join(' · '))}
        ${g.lat != null ? `<dt>Map</dt><dd><a class="text-primary underline" target="_blank" rel="noopener" href="https://www.google.com/maps?q=${encodeURIComponent(g.lat + ',' + g.lon)}">Approximate area</a></dd>` : ''}
        ${row('Device', devTxt + (d.osv ? `, OS ${d.osv}` : '') + (d.mobile ? ' · mobile' : ''))}
        ${row('Screen', [d.scr, d.dpr && d.dpr !== 1 ? `@${d.dpr}x` : '', d.vw ? `window ${d.vw}` : ''].filter(Boolean).join(' '))}
        ${row('Language', d.lang)}
        ${row('Time zone', d.tz)}
        ${row('Hardware', [d.cores ? `${d.cores} CPU cores` : '', d.mem ? `${d.mem} GB memory` : '', d.touch ? 'touch screen' : ''].filter(Boolean).join(', '))}
        ${row('Connection', d.net)}
        ${row('User agent', d.ua)}
      </dl>
    </details>`;
  }).join('');
}
$('login-filter').addEventListener('click', (e) => {
  const b = e.target.closest('[data-login-filter]'); if (!b) return;
  loginFilter = b.dataset.loginFilter;
  document.querySelectorAll('#login-filter [data-login-filter]').forEach((x) => x.classList.toggle('on', x === b));
  renderLogins();
});
$('login-prune').addEventListener('click', async (e) => {
  if (!await confirmDialog({ title: 'Delete old login entries?', message: 'Login activity older than 90 days will be deleted. This can’t be undone.', confirmText: 'Delete', danger: true })) return;
  await busy(e.currentTarget, async () => {
    const snap = await getDocs(query(collection(db, 'logins'), where('at', '<', new Date(Date.now() - 90 * 86400e3))));
    await deleteDocsInChunks(snap.docs.map((d) => d.ref));
    toast(snap.size ? `Deleted ${snap.size} old entr${snap.size === 1 ? 'y' : 'ies'}.` : 'Nothing older than 90 days.');
  });
});

function renderTeam() {
  if (!team.length) {
    $('team-list').innerHTML = '<p class="text-tertiary text-sm">No other staff accounts yet. Use Add staff to add one.</p>';
    return;
  }
  $('team-list').innerHTML = team.map((m) => {
    const f = m.features || {};
    const none = !FEATURES.some(([k]) => f[k]);
    return `<div class="rounded-2xl bg-surface-container-low p-4 flex flex-col md:flex-row md:items-center gap-3" data-member-email="${esc(m.id)}">
      <div class="md:w-64 shrink-0 min-w-0">
        <p class="font-semibold text-on-background break-all">${esc(m.id)}</p>
        <p class="text-xs ${none ? 'text-error' : 'text-tertiary/70'}">${none ? 'No access (can sign in but sees nothing)' : 'Added ' + fmtDate(m.addedAt)}</p>
      </div>
      <div class="flex flex-wrap gap-2 flex-1">${FEATURES.map(([k, l]) => featureChip(k, l, !!f[k])).join('')}</div>
      <div class="flex gap-2 shrink-0">
        <button type="button" class="btn btn-soft !min-h-0 !py-2" data-team-act="reset" title="Email them a link to set a new password"><span class="material-symbols-outlined" style="font-size:16px">key</span><span class="hidden lg:inline">Reset password</span></button>
        <button type="button" class="btn btn-soft btn-danger !min-h-0 !py-2" data-team-act="remove" title="Remove access" aria-label="Remove access for ${esc(m.id)}"><span class="material-symbols-outlined" style="font-size:16px">person_remove</span></button>
      </div>
    </div>`;
  }).join('');
}

$('team-list').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-member-email]'); if (!row) return;
  const email = row.dataset.memberEmail;
  const m = team.find((x) => x.id === email); if (!m) return;
  const chip = e.target.closest('[data-feature]');
  if (chip) {
    const f = chip.dataset.feature;
    const on = !(m.features || {})[f];
    await busy(chip, async () => {
      await setDoc(doc(db, 'access', email), { features: { [f]: on } }, { merge: true });
      toast(`${FEATURES.find(([k]) => k === f)[1]} ${on ? 'turned on' : 'turned off'} for ${email}.`);
    });
    return;
  }
  const act = e.target.closest('[data-team-act]')?.dataset.teamAct;
  if (act === 'remove') {
    if (!await confirmDialog({ title: 'Remove access?', message: `${email} will no longer see any admin sections. Their login still exists (delete it in Firebase → Authentication if you want).`, confirmText: 'Remove', danger: true, icon: 'person_remove' })) return;
    await busy(e.target.closest('button'), async () => { await deleteDoc(doc(db, 'access', email)); toast(`${email} removed.`); });
  } else if (act === 'reset') {
    await busy(e.target.closest('button'), async () => { await sendPasswordResetEmail(auth, email); toast(`Password reset email sent to ${email}.`); });
  }
});

/** Creates a login without signing the super admin out (uses a second, temporary Firebase app). */
async function createLogin(email, password) {
  const tmp = initializeApp(app.options, 'create-' + Date.now());
  const tmpAuth = getAuth(tmp);
  if (useEmulator) connectAuthEmulator(tmpAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
  try {
    await createUserWithEmailAndPassword(tmpAuth, email, password);
    await signOut(tmpAuth);
    return 'created';
  } catch (err) {
    if (err.code === 'auth/email-already-in-use') return 'exists';
    if (err.code === 'auth/admin-restricted-operation' || err.code === 'auth/operation-not-allowed') {
      throw new Error('Creating logins from here is turned off in Firebase. Create it in Firebase → Authentication → Users, then add it here without a password.');
    }
    if (err.code === 'auth/weak-password') throw new Error('Password must be at least 6 characters.');
    throw err;
  } finally { deleteApp(tmp).catch(() => {}); }
}

$('team-add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('team-email').value.trim().toLowerCase();
  const pass = $('team-pass').value;
  if (!/^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(email)) return toast('Enter a valid email.', true);
  if (email === SUPER_ADMIN) return toast('That’s the super admin account — it already has everything.', true);
  if (pass && pass.length < 6) return toast('Password must be at least 6 characters.', true);
  await busy(e.submitter || $('team-add-form').querySelector('[type=submit]'), async () => {
    let login = '';
    if (pass) login = await createLogin(email, pass);
    await setDoc(doc(db, 'access', email), {
      features: Object.fromEntries(FEATURES.map(([f]) => [f, !!addFeatures[f]])),
      addedAt: serverTimestamp(), addedBy: auth.currentUser.email,
    }, { merge: true });
    $('team-email').value = ''; $('team-pass').value = '';
    $('team-add-dialog').close();
    toast(login === 'created' ? `Login created for ${email}. Share the password with them.`
      : login === 'exists' ? `${email} already had a login (password unchanged). Access saved.`
      : `Access saved for ${email}. They need a login: create one with a password here or in Firebase.`);
  });
});
