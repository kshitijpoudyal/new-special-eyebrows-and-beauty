// Kiosk card payments (kiosk.html → Check out & pay), through a Square Terminal at the desk.
// Same flow as the Everest Momo kiosk's Terminal payments: the server builds the Square order
// from the live price list (never from the tablet), sends it to the Terminal, and marks the
// appointment paid only once Square says the checkout is COMPLETED.
// The customer picks the tip on the kiosk (admin → Settings → Kiosk tips); the tablet sends only
// the percentage, the tip is worked out here and added to the order as a service charge.
// A paid booking is marked accepted (if it was still a pending request), and if the phone number
// belongs to a rewards member the visit is recorded like admin → Rewards → Record visit.
//
// Configuration (functions/.env, see functions/.env.example; the token is a secret):
//   SQUARE_ENVIRONMENT        sandbox | production
//   SQUARE_LOCATION_ID        the salon's Square location
//   SQUARE_TERMINAL_DEVICE_ID the paired Square Terminal
//   SQUARE_ACCESS_TOKEN       firebase functions:secrets:set SQUARE_ACCESS_TOKEN
// In the Firebase emulator, or with SQUARE_SIMULATE=true, no Square calls are made: the kiosk
// shows a simulated card reader with Approve / Decline buttons instead.
import { randomUUID } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';

initializeApp();
const db = getFirestore();
const SQUARE_ACCESS_TOKEN = defineSecret('SQUARE_ACCESS_TOKEN');

// Must match isSuper() in firestore.rules and SUPER_ADMIN in js/admin.js.
const SUPER_ADMIN = 'admin@eyebrows.com';
const SALON_TZ = 'America/New_York';
const SQUARE_VERSION = '2026-09-16';
const SIMULATE = process.env.FUNCTIONS_EMULATOR === 'true' || process.env.SQUARE_SIMULATE === 'true';
const APPT_ID = /^[A-Za-z0-9]{1,40}$/;
const MAX_TIP_PERCENT = 100;   // same as window.MAX_TIP_PERCENT in js/services-data.js
// Same as window.DEFAULT_REWARDS in js/services-data.js, used until admin saves settings/rewards.
const DEFAULT_REWARDS = { pointsPerDollar: 1, visitsForReward: 10, visitRewardText: 'Free eyebrow threading' };
const opts = { secrets: [SQUARE_ACCESS_TOKEN], cors: true };

/** The studio's date as 'YYYY-MM-DD'. */
function salonToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: SALON_TZ });
}

async function requireKiosk(auth) {
  const email = String(auth?.token?.email || '').toLowerCase();
  if (!email) throw new HttpsError('unauthenticated', 'Sign the kiosk in first.');
  if (email === SUPER_ADMIN) return email;
  const access = await db.doc(`access/${email}`).get();
  if (!access.exists || access.get('features.kiosk') !== true) throw new HttpsError('permission-denied', 'This login has no Kiosk access.');
  return email;
}

/** Today's accepted (or still pending) appointment, or an error the kiosk can show. */
async function kioskAppointment(apptId) {
  if (typeof apptId !== 'string' || !APPT_ID.test(apptId)) throw new HttpsError('invalid-argument', 'Invalid booking.');
  const ref = db.doc(`appointments/${apptId}`);
  const snap = await ref.get();
  const a = snap.data();
  if (!a || !['accepted', 'pending'].includes(a.status) || a.date !== salonToday()) throw new HttpsError('not-found', 'We couldn’t find that booking for today.');
  return { ref, a };
}

/** Line items in cents from the current price list. Services no longer on it can't be charged here. */
async function lineItems(a) {
  const ids = (a.services || []).map((s) => s.id).filter((id) => typeof id === 'string' && id);
  if (!ids.length) throw new HttpsError('failed-precondition', 'This booking has no services.');
  const snaps = await db.getAll(...ids.map((id) => db.doc(`services/${id}`)));
  return snaps.map((s) => {
    const cents = Math.round(Number(s.get('price')) * 100);
    if (!s.exists || s.get('active') === false || !(cents > 0)) throw new HttpsError('failed-precondition', 'A service on this booking has changed. Please pay at the counter.');
    return { name: s.get('name'), cents };
  });
}

function squareConfig() {
  const config = {
    accessToken: SQUARE_ACCESS_TOKEN.value(),
    environment: process.env.SQUARE_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
    locationId: process.env.SQUARE_LOCATION_ID,
    deviceId: process.env.SQUARE_TERMINAL_DEVICE_ID,
  };
  const missing = ['accessToken', 'locationId', 'deviceId'].filter((k) => !config[k]);
  if (missing.length) {
    logger.error('Square is not configured', { missing });
    throw new HttpsError('failed-precondition', 'Card payments aren’t set up yet. Please pay at the counter.');
  }
  return config;
}

async function squareFetch(config, path, { method = 'GET', body } = {}) {
  const base = config.environment === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com';
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${config.accessToken}`, 'Square-Version': SQUARE_VERSION, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    logger.error('Square API call failed', { path, status: res.status, errors: data.errors });
    throw new Error(data.errors?.[0]?.detail || `Square returned ${res.status}`);
  }
  return data;
}

/** Cancels an order whose Terminal checkout was cancelled, so it doesn't sit open in Square. */
async function cancelUnpaidOrder(config, orderId) {
  try {
    const { order } = await squareFetch(config, `/v2/orders/${orderId}`);
    if (order.state !== 'OPEN') return;
    await squareFetch(config, `/v2/orders/${orderId}`, {
      method: 'PUT',
      body: { idempotency_key: randomUUID(), order: { location_id: order.location_id, version: order.version, state: 'CANCELED' } },
    });
  } catch (err) {
    logger.warn('Could not cancel unpaid order', { orderId, message: err.message });
  }
}

/** 10-digit US phone (the rewards member id), or null. Same as normPhone in js/admin.js. */
function phoneDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}

/**
 * Marks the appointment paid, accepts it if it was still pending, and records the visit for a
 * rewards member (one punch + points on the services amount, not the tip). Runs once per
 * appointment. `cash` = { amount, tip, tipPercent, by } records a cash payment instead of finishing
 * the card one. Returns the rewards result for the kiosk, or null for non-members.
 */
async function finalizePaid(ref, paymentId, cash = null) {
  const rulesSnap = await db.doc('settings/rewards').get();
  const rules = { ...DEFAULT_REWARDS, ...(rulesSnap.exists ? rulesSnap.data() : {}) };
  return db.runTransaction(async (tx) => {
    const a = (await tx.get(ref)).data();
    const p = cash || a.payment || {};
    if (a.payment?.status === 'paid') return a.payment.rewards || null;
    const memberId = phoneDigits(a.phone);
    const memberRef = memberId && db.doc(`members/${memberId}`);
    const member = memberRef && (await tx.get(memberRef));
    const update = {
      ...(cash
        ? { payment: { status: 'paid', method: 'cash', amount: cash.amount, tip: cash.tip, tipPercent: cash.tipPercent,
            startedBy: cash.by, paidAt: FieldValue.serverTimestamp() } }
        : { 'payment.status': 'paid', 'payment.paymentId': paymentId || null,
            'payment.paidAt': FieldValue.serverTimestamp(), 'payment.method': 'card' }),
      // A request paid at the kiosk was clearly honoured. (Its time isn't blocked: it's now or past.)
      ...(a.status === 'pending' && { status: 'accepted', decidedAt: FieldValue.serverTimestamp() }),
    };
    let rewards = null;
    if (member?.exists) {
      const m = member.data();
      const N = Math.max(1, Number(rules.visitsForReward) || 10);
      const amount = Math.round(p.amount || 0) / 100;
      const earned = Math.floor(amount * (Number(rules.pointsPerDollar) || 0));
      let punches = (m.punches || 0) + 1;
      let available = m.visitRewardsAvailable || 0;
      const rewardEarned = punches >= N;
      if (rewardEarned) { punches = 0; available += 1; }
      tx.update(memberRef, {
        visits: (m.visits || 0) + 1, punches, visitRewardsAvailable: available,
        points: (m.points || 0) + earned,
        totalSpent: Math.round(((m.totalSpent || 0) + amount) * 100) / 100,
        lastVisit: FieldValue.serverTimestamp(),
      });
      tx.set(memberRef.collection('history').doc(), {
        type: 'visit', amount, pointsDelta: earned, services: (a.services || []).map((x) => x.name),
        note: 'Kiosk checkout', at: FieldValue.serverTimestamp(),
      });
      rewards = { earned, points: (m.points || 0) + earned, punches, visitsForReward: N, rewardEarned, rewardText: rules.visitRewardText };
    }
    if (cash) update.payment.rewards = rewards; else update['payment.rewards'] = rewards;
    tx.update(ref, update);
    return rewards;
  });
}

/** Tip percentage from the kiosk (0–100, at most 1 decimal), or an error. */
function tipPercent(v) {
  const n = v == null ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > MAX_TIP_PERCENT) throw new HttpsError('invalid-argument', `Tips can be 0 to ${MAX_TIP_PERCENT}%.`);
  return Math.round(n * 10) / 10;
}

/** Starts a card payment on the Terminal for an appointment. Returns { amount, tip } in cents. */
export const kioskPay = onCall(opts, async (req) => {
  const email = await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  if (a.payment?.status === 'paid') throw new HttpsError('already-exists', 'This booking is already paid.');
  const pct = tipPercent(req.data?.tipPercent);
  const items = await lineItems(a);
  const amount = items.reduce((t, i) => t + i.cents, 0);
  const tip = Math.round(amount * pct / 100);
  const ticket = `${a.name} · ${a.timeLabel}`;

  let payment;
  if (SIMULATE) {
    payment = { status: 'pending', simulated: true, checkoutId: `sim_${randomUUID()}`, orderId: null, amount, tip, tipPercent: pct };
  } else {
    const config = squareConfig();
    try {
      const { order } = await squareFetch(config, '/v2/orders', {
        method: 'POST',
        body: {
          idempotency_key: randomUUID(),
          order: {
            location_id: config.locationId,
            reference_id: ref.id,
            source: { name: 'New Special Eyebrows Kiosk' },
            ticket_name: ticket,
            line_items: items.map((i) => ({ name: i.name, quantity: '1', base_price_money: { amount: i.cents, currency: 'USD' } })),
            ...(tip > 0 && {
              service_charges: [{
                name: `Tip (${pct}%)`,
                amount_money: { amount: tip, currency: 'USD' },
                calculation_phase: 'SUBTOTAL_PHASE',
                taxable: false,
              }],
            }),
          },
        },
      });
      const { checkout } = await squareFetch(config, '/v2/terminals/checkouts', {
        method: 'POST',
        body: {
          idempotency_key: randomUUID(),
          checkout: {
            amount_money: order.total_money,
            order_id: order.id,
            reference_id: ref.id,
            note: ticket,
            device_options: {
              device_id: config.deviceId,
              // The customer already saw the services and chose a tip on the kiosk: go straight to the card.
              show_itemized_cart: false,
              tip_settings: { allow_tipping: false },
            },
          },
        },
      });
      payment = { status: 'pending', checkoutId: checkout.id, orderId: order.id, amount, tip, tipPercent: pct };
    } catch (err) {
      throw new HttpsError('unavailable', 'We couldn’t reach the card reader. Please try again or pay at the counter.');
    }
  }
  await ref.update({ payment: { ...payment, startedAt: FieldValue.serverTimestamp(), startedBy: email } });
  logger.info('Kiosk payment started', { appt: ref.id, checkoutId: payment.checkoutId, amount, tip, simulated: !!payment.simulated });
  return { amount, tip, simulated: !!payment.simulated };
});

/**
 * "Pay with cash" on the kiosk: the customer confirms they're handing the amount (services at
 * current prices + their tip) to the front desk, and it's recorded as paid straight away. Staff
 * see "Paid $X cash" and a pop-up in admin to check the money. Returns { amount, tip, rewards }.
 */
export const kioskPayCash = onCall(opts, async (req) => {
  const email = await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  if (a.payment?.status === 'paid') throw new HttpsError('already-exists', 'This booking is already paid.');
  if (a.payment?.status === 'pending' && !a.payment.simulated) throw new HttpsError('failed-precondition', 'A card payment is in progress on the reader. Cancel it first.');
  const pct = tipPercent(req.data?.tipPercent);
  const amount = (await lineItems(a)).reduce((t, i) => t + i.cents, 0);
  const tip = Math.round(amount * pct / 100);
  const rewards = await finalizePaid(ref, null, { amount, tip, tipPercent: pct, by: email });
  logger.info('Kiosk cash payment', { appt: ref.id, amount, tip, member: !!rewards });
  return { amount, tip, rewards };
});

/** Where the appointment's Terminal payment is: { status: PENDING | COMPLETED | CANCELED, amount, tip }. */
export const kioskPayStatus = onCall(opts, async (req) => {
  await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  const p = a.payment;
  if (!p) throw new HttpsError('not-found', 'No payment was started.');
  if (p.status === 'paid') return { status: 'COMPLETED', amount: p.amount, tip: p.tip || 0, rewards: p.rewards || null };
  if (p.status === 'canceled') return { status: 'CANCELED', cancelReason: p.cancelReason || null };
  if (p.simulated) return { status: 'PENDING' };

  const config = squareConfig();
  let checkout;
  try {
    ({ checkout } = await squareFetch(config, `/v2/terminals/checkouts/${p.checkoutId}`));
  } catch (err) {
    throw new HttpsError('unavailable', 'Could not check the payment.');
  }
  if (checkout.status === 'COMPLETED') {
    const rewards = await finalizePaid(ref, checkout.payment_ids?.[0]);
    logger.info('Kiosk payment completed', { appt: ref.id, checkoutId: p.checkoutId, tip: p.tip || 0, member: !!rewards });
    return { status: 'COMPLETED', amount: p.amount, tip: p.tip || 0, rewards };
  }
  if (checkout.status === 'CANCELED') {
    await ref.update({ 'payment.status': 'canceled', 'payment.cancelReason': checkout.cancel_reason || null });
    await cancelUnpaidOrder(config, p.orderId);
    return { status: 'CANCELED', cancelReason: checkout.cancel_reason || null };
  }
  return { status: 'PENDING' };
});

/** Customer tapped Cancel on the kiosk. The Terminal then reports CANCELED to kioskPayStatus. */
export const kioskPayCancel = onCall(opts, async (req) => {
  await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  const p = a.payment;
  if (!p || p.status !== 'pending') return { ok: true };
  if (p.simulated) {
    await ref.update({ 'payment.status': 'canceled', 'payment.cancelReason': 'SELLER_CANCELED' });
    return { ok: true };
  }
  try {
    await squareFetch(squareConfig(), `/v2/terminals/checkouts/${p.checkoutId}/cancel`, { method: 'POST' });
  } catch (err) {
    throw new HttpsError('unavailable', 'Could not cancel the payment.');
  }
  return { ok: true };
});

const sameName = (x, y) => String(x || '').trim().replace(/\s+/g, ' ').toLowerCase() === String(y || '').trim().replace(/\s+/g, ' ').toLowerCase();
/** "P. S." — enough for the customer to recognise their account without showing someone else's name. */
const initials = (n) => String(n || '').trim().split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + '.').join(' ');

/**
 * "Join rewards" on the kiosk, right after a walk-in books. Creates the member (id = phone, same
 * fields as admin → Rewards → New). If the phone already belongs to a member under another name,
 * returns { status: 'name-mismatch', initials } so the kiosk can ask; call again with updateName
 * true / false. Only for a kiosk booking made in the last 15 minutes, so the kiosk can't be used to
 * edit members later. Returns { status: created | member | renamed | kept | name-mismatch }.
 */
export const kioskJoinRewards = onCall(opts, async (req) => {
  await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  const age = Date.now() - (a.createdAt?.toMillis?.() || 0);
  if (a.source !== 'kiosk' || age > 15 * 60 * 1000) throw new HttpsError('failed-precondition', 'Please ask the front desk to add you to rewards.');
  const phone = phoneDigits(a.phone);
  if (!phone) throw new HttpsError('invalid-argument', 'Rewards need a 10-digit phone number.');
  const memberRef = db.doc(`members/${phone}`);
  const status = await db.runTransaction(async (tx) => {
    const m = await tx.get(memberRef);
    if (!m.exists) {
      tx.set(memberRef, {
        name: a.name, phone, email: null,
        visits: 0, punches: 0, visitRewardsAvailable: 0, points: 0, totalSpent: 0,
        createdAt: FieldValue.serverTimestamp(), lastVisit: null,
      });
      tx.set(memberRef.collection('history').doc(), { type: 'signup', note: 'Joined at the kiosk', at: FieldValue.serverTimestamp() });
      return 'created';
    }
    if (sameName(m.get('name'), a.name)) return 'member';
    if (req.data?.updateName === true) {
      tx.update(memberRef, { name: a.name });
      tx.set(memberRef.collection('history').doc(), { type: 'rename', note: `At the kiosk: “${m.get('name')}” → “${a.name}”`, at: FieldValue.serverTimestamp() });
      return 'renamed';
    }
    if (req.data?.updateName === false) return 'kept';
    return 'name-mismatch';
  });
  logger.info('Kiosk rewards join', { appt: ref.id, status });
  if (status === 'name-mismatch') return { status, initials: initials((await memberRef.get()).get('name')) };
  return { status };
});

/** Emulator only: the simulated card reader's Approve / Decline buttons. */
export const kioskPaySimulate = onCall(opts, async (req) => {
  if (!SIMULATE) throw new HttpsError('permission-denied', 'Only available in simulation.');
  await requireKiosk(req.auth);
  const { ref, a } = await kioskAppointment(req.data?.apptId);
  if (!a.payment?.simulated || a.payment.status !== 'pending') throw new HttpsError('failed-precondition', 'No simulated payment waiting.');
  if (req.data?.approve) {
    await finalizePaid(ref, `sim_${randomUUID()}`);
  } else {
    await ref.update({ 'payment.status': 'canceled', 'payment.cancelReason': 'BUYER_CANCELED' });
  }
  return { ok: true };
});
