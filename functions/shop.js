// Online shop (shop.html) and merch sold at the kiosk.
//
// Prices, stock, discount codes and shipping are always worked out here from Firestore, never taken
// from the browser. Checkout creates an `orders` doc ("awaiting_payment") and a Square payment link:
// the customer pays on Square's own page and comes back to shop.html, which asks shopOrderStatus to
// confirm the payment with Square. Only then is the order marked paid, stock taken off and the
// discount code counted. Staff run orders from admin → Shop.
// In the emulator (or with SQUARE_SIMULATE=true) no Square calls are made: shop.html shows a
// simulated payment page instead.
import { randomBytes, randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { db, SIMULATE, opts, salonToday, staffWith, squareConfig, squareFetch, cancelUnpaidOrder, phoneDigits } from './lib.js';

// Same as window.DEFAULT_SHOP in js/shop-common.js, used until admin saves settings/shop.
const DEFAULT_SHOP = { website: true, kiosk: true, pickup: true, shipping: true, shippingFlat: 6, freeShippingOver: 50 };
const MAX_QTY = 20;
const MAX_LINES = 30;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
// Where Square may send customers back to after paying. Override with SHOP_ORIGINS in functions/.env.
const ORIGINS = (process.env.SHOP_ORIGINS
  || 'https://www.newspecialeyebrows.com,https://newspecialeyebrows.com,https://new-special-eyebrows.web.app,https://new-special-eyebrows.firebaseapp.com')
  .split(',').map((s) => s.trim()).filter(Boolean);

export async function shopSettings() {
  const snap = await db.doc('settings/shop').get();
  return { ...DEFAULT_SHOP, ...(snap.exists ? snap.data() : {}) };
}

/** The cart from the browser: [{ productId, variantId, qty }], checked for shape only. */
function cartItems(items) {
  if (!Array.isArray(items) || !items.length) throw new HttpsError('invalid-argument', 'Your bag is empty.');
  if (items.length > MAX_LINES) throw new HttpsError('invalid-argument', 'Too many items in one order.');
  return items.map((i) => {
    const qty = Number(i?.qty);
    if (!ID.test(String(i?.productId)) || !ID.test(String(i?.variantId)) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      throw new HttpsError('invalid-argument', 'Something in your bag isn’t right. Please refresh the page.');
    }
    return { productId: String(i.productId), variantId: String(i.variantId), qty };
  });
}

/** The discount for a code on a subtotal (cents): { code, amount } or an error to show. */
async function discountFor(code, subtotal) {
  if (!code) return null;
  const id = String(code).trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,30}$/.test(id)) throw new HttpsError('not-found', 'That code isn’t valid.');
  const snap = await db.doc(`discounts/${id}`).get();
  const d = snap.data();
  if (!d || d.active === false) throw new HttpsError('not-found', 'That code isn’t valid.');
  if (d.expires && d.expires < salonToday()) throw new HttpsError('failed-precondition', 'That code has expired.');
  if (d.maxUses && (d.uses || 0) >= d.maxUses) throw new HttpsError('failed-precondition', 'That code has been used up.');
  const min = Math.round((Number(d.minSubtotal) || 0) * 100);
  if (subtotal < min) throw new HttpsError('failed-precondition', `That code needs a subtotal of $${(min / 100).toFixed(2).replace(/\.00$/, '')} or more.`);
  const amount = d.type === 'amount'
    ? Math.min(subtotal, Math.round(Number(d.value) * 100))
    : Math.round(subtotal * Math.min(100, Number(d.value)) / 100);
  return { code: id, amount };
}

/**
 * Prices a cart from Firestore. Returns { lines, subtotal, discount, shipping, total } (cents), where
 * lines are { productId, variantId, name, variant, price, qty }. Throws if anything is unavailable
 * or there isn't enough stock (details: { stock: [{ productId, variantId, available }] }).
 * `fulfilment` is 'pickup' | 'ship' for online orders, or 'instore' for the kiosk (no shipping, no codes).
 */
export async function priceCart(rawItems, { code = '', fulfilment = 'instore', settings = null } = {}) {
  const items = cartItems(rawItems);
  const ids = [...new Set(items.map((i) => i.productId))];
  const snaps = await db.getAll(...ids.map((id) => db.doc(`products/${id}`)));
  const products = Object.fromEntries(snaps.map((s) => [s.id, s.exists ? s.data() : null]));
  const want = {};   // total qty per variant (the same variant may appear twice)
  items.forEach((i) => { const k = `${i.productId}/${i.variantId}`; want[k] = (want[k] || 0) + i.qty; });
  const short = [];
  const lines = items.map((i) => {
    const p = products[i.productId];
    const v = p?.active !== false && (p?.variants || []).find((x) => x.id === i.variantId);
    if (!p || p.active === false || !v) throw new HttpsError('failed-precondition', 'Something in your bag is no longer available. Please remove it.', { stock: [{ ...i, available: 0 }] });
    const price = Math.round(Number(v.price) * 100);
    if (!(price > 0)) throw new HttpsError('failed-precondition', `${p.name} can’t be bought online right now.`);
    const tracked = Number.isInteger(v.stock);
    if (tracked && want[`${i.productId}/${i.variantId}`] > v.stock) short.push({ ...i, available: Math.max(0, v.stock) });
    return { productId: i.productId, variantId: i.variantId, name: p.name, variant: v.name || '', price, qty: i.qty };
  });
  if (short.length) throw new HttpsError('failed-precondition', 'Some items don’t have enough stock. We’ve updated your bag.', { stock: short });
  const subtotal = lines.reduce((t, l) => t + l.price * l.qty, 0);
  let discount = null, shipping = 0;
  if (fulfilment !== 'instore') {
    const s = settings || await shopSettings();
    if (s.website === false) throw new HttpsError('failed-precondition', 'The online shop is closed right now. Please visit us in the studio.');
    if (fulfilment === 'ship' && !s.shipping) throw new HttpsError('failed-precondition', 'We’re not shipping orders right now. Please choose pickup.');
    if (fulfilment === 'pickup' && !s.pickup) throw new HttpsError('failed-precondition', 'Pickup isn’t available right now. Please choose shipping.');
    discount = await discountFor(code, subtotal);
    const free = Number(s.freeShippingOver) > 0 && subtotal - (discount?.amount || 0) >= Math.round(Number(s.freeShippingOver) * 100);
    shipping = fulfilment === 'ship' && !free ? Math.round((Number(s.shippingFlat) || 0) * 100) : 0;
  }
  return { lines, subtotal, discount, shipping, total: subtotal - (discount?.amount || 0) + shipping };
}

/**
 * Reads the stock of each line's product inside a transaction (reads must come before writes) and
 * returns a function that takes the quantities off (negative qty puts them back), logging each change
 * in products/{id}/log as `log` = { reason, order, by }. Untracked variants (no stock number) are left alone.
 */
export async function readStock(tx, lines, log = null) {
  const ids = [...new Set(lines.map((l) => l.productId))];
  const refs = ids.map((id) => db.doc(`products/${id}`));
  const snaps = await Promise.all(refs.map((r) => tx.get(r)));
  return () => snaps.forEach((snap, k) => {
    if (!snap.exists) return;
    const variants = (snap.get('variants') || []).map((v) => {
      const sold = lines.filter((l) => l.productId === snap.id && l.variantId === v.id).reduce((t, l) => t + l.qty, 0);
      return sold && Number.isInteger(v.stock) ? { ...v, stock: v.stock - sold } : v;
    });
    tx.update(refs[k], { variants, updatedAt: FieldValue.serverTimestamp() });
    if (log) lines.filter((l) => l.productId === snap.id).forEach((l) => tx.set(refs[k].collection('log').doc(), {
      variantId: l.variantId, variant: l.variant || '', change: -l.qty, reason: log.reason, order: log.order || '', by: log.by || '',
      at: FieldValue.serverTimestamp(),
    }));
  });
}

/** Short reference shown to customers and staff, e.g. "NS-4K7Q2". */
export const orderRef = () => 'NS-' + randomBytes(4).toString('base64').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 5).padEnd(5, 'X');

/** Records the merch sold with a kiosk payment as a completed in-store order (inside finalizePaid's transaction). */
export function recordKioskSale(tx, { appt, apptId, lines, method, ref }) {
  const subtotal = lines.reduce((t, l) => t + l.price * l.qty, 0);
  tx.set(db.collection('orders').doc(), {
    ref, status: 'completed', source: 'kiosk', fulfilment: 'instore',
    customer: { name: appt.name, phone: phoneDigits(appt.phone) || appt.phone || '', email: appt.email || '' },
    items: lines, subtotal, discount: null, shipping: 0, total: subtotal, appt: apptId,
    payment: { status: 'paid', method }, createdAt: FieldValue.serverTimestamp(), paidAt: FieldValue.serverTimestamp(),
    history: [{ status: 'completed', at: new Date().toISOString(), by: 'kiosk' }],
  });
}

/** Cart totals for shop.html, including a discount code check. */
export const shopQuote = onCall(opts, async (req) => {
  const fulfilment = req.data?.fulfilment === 'ship' ? 'ship' : 'pickup';
  const q = await priceCart(req.data?.items, { code: req.data?.code || '', fulfilment });
  return q;
});

function customerFrom(data, fulfilment) {
  const c = data?.customer || {};
  const name = String(c.name || '').trim().replace(/\s+/g, ' ');
  const email = String(c.email || '').trim().toLowerCase();
  const phone = phoneDigits(c.phone);
  if (!name || name.length > 80) throw new HttpsError('invalid-argument', 'Please enter your name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new HttpsError('invalid-argument', 'Please enter a valid email address.');
  if (!phone) throw new HttpsError('invalid-argument', 'Please enter a 10-digit phone number.');
  let address = null;
  if (fulfilment === 'ship') {
    const a = data?.address || {};
    address = {
      line1: String(a.line1 || '').trim(), line2: String(a.line2 || '').trim(),
      city: String(a.city || '').trim(), state: String(a.state || '').trim().toUpperCase(), zip: String(a.zip || '').trim(),
    };
    if (!address.line1 || address.line1.length > 120 || address.line2.length > 120) throw new HttpsError('invalid-argument', 'Please enter your street address.');
    if (!address.city || address.city.length > 60) throw new HttpsError('invalid-argument', 'Please enter your city.');
    if (!/^[A-Z]{2}$/.test(address.state)) throw new HttpsError('invalid-argument', 'Please enter the 2-letter state, e.g. VA.');
    if (!/^\d{5}(-\d{4})?$/.test(address.zip)) throw new HttpsError('invalid-argument', 'Please enter a 5-digit ZIP code.');
  }
  return { customer: { name, email, phone }, address };
}

/** shop.html's address, if it's one Square may send customers back to. */
function returnUrlFrom(v) {
  let u;
  try { u = new URL(String(v)); } catch { throw new HttpsError('invalid-argument', 'Invalid return address.'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (!(ORIGINS.includes(u.origin) || (local && (SIMULATE || process.env.FUNCTIONS_EMULATOR === 'true')))) {
    throw new HttpsError('invalid-argument', 'Checkout isn’t available from this address.');
  }
  // Local testing (shop.html?emulator) must come back to the emulator too.
  return { base: `${u.origin}${u.pathname}`, extra: local && u.searchParams.has('emulator') ? '&emulator' : '' };
}

/**
 * Starts an online order: prices the cart, saves the order (awaiting payment) and returns the
 * Square payment page to send the customer to: { orderId, url }.
 */
export const shopCheckout = onCall(opts, async (req) => {
  const fulfilment = req.data?.fulfilment === 'ship' ? 'ship' : 'pickup';
  const { customer, address } = customerFrom(req.data, fulfilment);
  const back = returnUrlFrom(req.data?.returnUrl);
  const q = await priceCart(req.data?.items, { code: req.data?.code || '', fulfilment });
  const ref = db.collection('orders').doc();
  const token = randomBytes(18).toString('base64url');
  const returnTo = `${back.base}?order=${ref.id}&t=${token}${back.extra}`;
  const order = {
    ref: orderRef(), status: 'awaiting_payment', source: 'online', fulfilment, customer, address,
    items: q.lines, subtotal: q.subtotal, discount: q.discount, shipping: q.shipping, total: q.total,
    token, createdAt: FieldValue.serverTimestamp(), history: [{ status: 'awaiting_payment', at: new Date().toISOString(), by: 'customer' }],
  };
  if (q.total === 0) {   // a 100% code: nothing to pay
    await ref.set({ ...order, payment: { status: 'pending', method: 'none' } });
    await finalizeOrderPaid(ref, null);
    return { orderId: ref.id, url: returnTo };
  }
  if (SIMULATE) {
    await ref.set({ ...order, payment: { status: 'pending', method: 'card', simulated: true } });
    return { orderId: ref.id, url: `${returnTo}&sim=1` };
  }
  const config = squareConfig({ terminal: false });
  let link;
  try {
    ({ payment_link: link } = await squareFetch(config, '/v2/online-checkout/payment-links', {
      method: 'POST',
      body: {
        idempotency_key: randomUUID(),
        order: {
          location_id: config.locationId,
          reference_id: ref.id,
          source: { name: 'New Special Eyebrows Shop' },
          line_items: q.lines.map((l) => ({
            name: l.variant ? `${l.name} – ${l.variant}` : l.name,
            quantity: String(l.qty),
            base_price_money: { amount: l.price, currency: 'USD' },
          })),
          ...(q.discount && { discounts: [{ name: `Code ${q.discount.code}`, amount_money: { amount: q.discount.amount, currency: 'USD' }, scope: 'ORDER' }] }),
          ...(q.shipping && { service_charges: [{ name: 'Shipping', amount_money: { amount: q.shipping, currency: 'USD' }, calculation_phase: 'SUBTOTAL_PHASE', taxable: false }] }),
        },
        checkout_options: { redirect_url: returnTo, ask_for_shipping_address: false },
        pre_populated_data: { buyer_email: customer.email, buyer_phone_number: `+1${customer.phone}` },
      },
    }));
  } catch (err) {
    throw new HttpsError('unavailable', 'We couldn’t start the payment. Please try again in a moment.');
  }
  await ref.set({ ...order, payment: { status: 'pending', method: 'card', squareOrderId: link.order_id, linkId: link.id } });
  logger.info('Shop checkout started', { order: ref.id, total: q.total, fulfilment });
  return { orderId: ref.id, url: link.url };
});

/** Marks an online order paid once: takes the stock off and counts the discount code. */
async function finalizeOrderPaid(ref, paymentId) {
  await db.runTransaction(async (tx) => {
    const o = (await tx.get(ref)).data();
    if (o.status !== 'awaiting_payment') return;
    const discountRef = o.discount?.code && db.doc(`discounts/${o.discount.code}`);
    const discount = discountRef && (await tx.get(discountRef));
    const takeStock = await readStock(tx, o.items, { reason: 'online', order: o.ref, by: 'website' });
    takeStock();
    if (discount?.exists) tx.update(discountRef, { uses: (discount.get('uses') || 0) + 1 });
    tx.update(ref, {
      status: 'paid', paidAt: FieldValue.serverTimestamp(),
      'payment.status': 'paid', 'payment.paymentId': paymentId || null,
      history: FieldValue.arrayUnion({ status: 'paid', at: new Date().toISOString(), by: 'square' }),
    });
  });
  logger.info('Shop order paid', { order: ref.id });
}

/** What the customer may see about their order. */
function orderView(id, o, settings) {
  return {
    id, ref: o.ref, status: o.status, fulfilment: o.fulfilment, firstName: String(o.customer?.name || '').split(' ')[0],
    email: o.customer?.email || '', items: o.items, subtotal: o.subtotal, discount: o.discount, shipping: o.shipping, total: o.total,
    address: o.address || null, pickupNote: settings.pickupNote || '', declined: o.payment?.status === 'declined',
  };
}

/** The order after the customer comes back from Square, checking with Square if it's still unpaid. */
export const shopOrderStatus = onCall(opts, async (req) => {
  const id = String(req.data?.orderId || '');
  if (!ID.test(id)) throw new HttpsError('invalid-argument', 'Invalid order.');
  const ref = db.doc(`orders/${id}`);
  let o = (await ref.get()).data();
  const staff = await staffWith(req.auth, 'shop');
  if (!o || (!staff && req.data?.token !== o.token)) throw new HttpsError('not-found', 'We couldn’t find that order.');
  if (o.status === 'awaiting_payment' && o.payment?.squareOrderId && !o.payment.simulated) {
    const config = squareConfig({ terminal: false });
    try {
      const { order } = await squareFetch(config, `/v2/orders/${o.payment.squareOrderId}`);
      const paid = order.state === 'COMPLETED' || ((order.tenders || []).length > 0 && (order.net_amount_due_money?.amount ?? 1) === 0);
      if (paid) {
        await finalizeOrderPaid(ref, order.tenders?.[0]?.payment_id || order.tenders?.[0]?.id);
        o = (await ref.get()).data();
      }
    } catch (err) {
      logger.warn('Could not check shop payment', { order: id, message: err.message });
    }
  }
  return orderView(id, o, await shopSettings());
});

/** Emulator only: the simulated payment page's Pay / Decline buttons. */
export const shopSimulatePay = onCall(opts, async (req) => {
  if (!SIMULATE) throw new HttpsError('permission-denied', 'Only available in simulation.');
  const id = String(req.data?.orderId || '');
  const ref = ID.test(id) && db.doc(`orders/${id}`);
  const o = ref && (await ref.get()).data();
  if (!o || req.data?.token !== o.token) throw new HttpsError('not-found', 'We couldn’t find that order.');
  if (o.status !== 'awaiting_payment') return { ok: true };
  if (req.data?.approve) await finalizeOrderPaid(ref, `sim_${randomUUID()}`);
  else await ref.update({ 'payment.status': 'declined' });
  return { ok: true };
});

/**
 * Admin → Shop → Products → Inventory → "Mark sold": a sale in the studio (not through the website
 * or kiosk). Takes the stock off, logs it, and saves a completed in-store order so sales add up.
 * data = { productId, variantId, qty, method: 'cash' | 'card', note }. Returns { ref }.
 */
export const shopRecordSale = onCall(opts, async (req) => {
  const staff = await staffWith(req.auth, 'shop');
  if (!staff) throw new HttpsError('permission-denied', 'You don’t have Shop access.');
  const method = req.data?.method === 'card' ? 'card' : 'cash';
  // Priced like any sale; a variant without enough stock can still be sold (the count is just corrected).
  const items = cartItems([{ productId: req.data?.productId, variantId: req.data?.variantId, qty: req.data?.qty }]);
  const snap = await db.doc(`products/${items[0].productId}`).get();
  const p = snap.data(), v = p?.variants?.find((x) => x.id === items[0].variantId);
  if (!p || !v) throw new HttpsError('not-found', 'That product no longer exists.');
  const lines = [{ ...items[0], name: p.name, variant: v.name || '', price: Math.round(Number(v.price) * 100) }];
  const ref = db.collection('orders').doc(), code = orderRef();
  await db.runTransaction(async (tx) => {
    const takeStock = await readStock(tx, lines, { reason: 'sold', order: code, by: staff });
    takeStock();
    const subtotal = lines[0].price * lines[0].qty;
    tx.set(ref, {
      ref: code, status: 'completed', source: 'instore', fulfilment: 'instore',
      customer: { name: 'In-store sale', phone: '', email: '' }, staffNote: String(req.data?.note || '').slice(0, 300),
      items: lines, subtotal, discount: null, shipping: 0, total: subtotal,
      payment: { status: 'paid', method }, createdAt: FieldValue.serverTimestamp(), paidAt: FieldValue.serverTimestamp(),
      history: [{ status: 'completed', at: new Date().toISOString(), by: staff }],
    });
  });
  logger.info('In-store sale recorded', { order: ref.id, product: p.name, qty: lines[0].qty, method });
  return { ref: code };
});

/** Admin: cancels an order and, when it was paid, puts the stock back (refunds are done in Square). */
export const shopCancelOrder = onCall(opts, async (req) => {
  const staff = await staffWith(req.auth, 'shop');
  if (!staff) throw new HttpsError('permission-denied', 'You don’t have Shop access.');
  const id = String(req.data?.orderId || '');
  if (!ID.test(id)) throw new HttpsError('invalid-argument', 'Invalid order.');
  const ref = db.doc(`orders/${id}`);
  const restock = req.data?.restock !== false;
  let squareOrderId = null;
  await db.runTransaction(async (tx) => {
    const o = (await tx.get(ref)).data();
    if (!o || o.status === 'cancelled') return;
    const wasPaid = !['awaiting_payment'].includes(o.status);
    const lines = (o.items || []).map((l) => ({ ...l, qty: -l.qty }));   // negative = put back
    const putBack = wasPaid && restock ? await readStock(tx, lines, { reason: 'cancelled', order: o.ref, by: staff }) : null;
    putBack?.();
    if (!wasPaid) squareOrderId = o.payment?.squareOrderId || null;
    tx.update(ref, {
      status: 'cancelled', cancelledAt: FieldValue.serverTimestamp(), restocked: !!putBack,
      history: FieldValue.arrayUnion({ status: 'cancelled', at: new Date().toISOString(), by: staff, note: String(req.data?.note || '').slice(0, 300) }),
    });
  });
  if (squareOrderId && !SIMULATE) await cancelUnpaidOrder(squareConfig({ terminal: false }), squareOrderId);
  return { ok: true };
});
