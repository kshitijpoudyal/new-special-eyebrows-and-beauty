// Shared by the kiosk payments (index.js) and the online shop (shop.js): Firebase Admin, Square
// configuration and API calls, and small helpers.
import { randomUUID } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';

initializeApp();
export const db = getFirestore();
export const SQUARE_ACCESS_TOKEN = defineSecret('SQUARE_ACCESS_TOKEN');

// Must match isSuper() in firestore.rules and SUPER_ADMIN in js/admin.js.
export const SUPER_ADMIN = 'admin@eyebrows.com';
export const SALON_TZ = 'America/New_York';
const SQUARE_VERSION = '2026-09-16';
export const SIMULATE = process.env.FUNCTIONS_EMULATOR === 'true' || process.env.SQUARE_SIMULATE === 'true';
export const opts = { secrets: [SQUARE_ACCESS_TOKEN], cors: true };

/** The studio's date as 'YYYY-MM-DD'. */
export function salonToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: SALON_TZ });
}

/** Signed-in staff email with this section turned on (admin → Team), or null. The super admin has every section. */
export async function staffWith(auth, feature) {
  const email = String(auth?.token?.email || '').toLowerCase();
  if (!email) return null;
  if (email === SUPER_ADMIN) return email;
  const access = await db.doc(`access/${email}`).get();
  return access.exists && access.get(`features.${feature}`) === true ? email : null;
}

/** Square settings. The Terminal device is only needed for kiosk card payments. */
export function squareConfig({ terminal = true } = {}) {
  const config = {
    accessToken: SQUARE_ACCESS_TOKEN.value(),
    environment: process.env.SQUARE_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
    locationId: process.env.SQUARE_LOCATION_ID,
    deviceId: process.env.SQUARE_TERMINAL_DEVICE_ID,
  };
  const missing = ['accessToken', 'locationId', ...(terminal ? ['deviceId'] : [])].filter((k) => !config[k]);
  if (missing.length) {
    logger.error('Square is not configured', { missing });
    throw new HttpsError('failed-precondition', 'Card payments aren’t set up yet.');
  }
  return config;
}

export async function squareFetch(config, path, { method = 'GET', body } = {}) {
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

/** Cancels a Square order that was never paid, so it doesn't sit open in Square. */
export async function cancelUnpaidOrder(config, orderId) {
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
export function phoneDigits(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  return d.length === 10 ? d : null;
}
