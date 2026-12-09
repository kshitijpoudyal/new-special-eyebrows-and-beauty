// Admin → Shop: orders from the website and kiosk, products (photos in Firebase Storage, options
// with their own price and stock), discount codes and pickup/shipping settings.
// Orders are created and marked paid by the server (functions/shop.js); here staff move them along
// (ready / shipped / picked up) or cancel them (through the server, so stock can go back).
import {
  collection, doc, setDoc, updateDoc, deleteDoc, onSnapshot, writeBatch, serverTimestamp, arrayUnion,
  runTransaction, query, orderBy, limit,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { getStorage, connectStorageEmulator, ref as sref, uploadBytes, getDownloadURL, deleteObject } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-storage.js';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-functions.js';

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (n, size = 18) => `<span class="material-symbols-outlined" style="font-size:${size}px" aria-hidden="true">${n}</span>`;
const money = window.shopMoney, cents = window.shopCents;
const fmtPhone = (d) => (/^\d{10}$/.test(d) ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d || '');
const when = (ts) => {
  const d = ts?.toDate ? ts.toDate() : null;
  return d ? d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: window.SALON_TZ }) : '';
};

let ctx = null, storage = null, call = null;
let orders = [], products = [], discounts = [], shop = window.normalizeShop(null);
let view = (() => { try { return localStorage.getItem('nsb-shop-view') || 'orders'; } catch (_) { return 'orders'; } })();
let filter = 'todo';
let seenPaid = null;    // order ids already paid, to pop a toast for new ones

const STATUS = {
  awaiting_payment: 'Awaiting payment', paid: 'Paid · to prepare', ready: 'Ready for pickup',
  shipped: 'Shipped', completed: 'Completed', cancelled: 'Cancelled',
};
const FILTERS = [
  ['todo', 'To prepare', (o) => o.status === 'paid'],
  ['out', 'Ready & shipped', (o) => o.status === 'ready' || o.status === 'shipped'],
  ['done', 'Completed', (o) => o.status === 'completed'],
  ['awaiting', 'Awaiting payment', (o) => o.status === 'awaiting_payment'],
  ['cancelled', 'Cancelled', (o) => o.status === 'cancelled'],
];

/** Wires the Shop tab once. ctx = { db, app, auth, useEmulator, toast, confirmDialog, busy, errMsg } */
export function initShop(c) {
  ctx = c;
  storage = getStorage(c.app);
  if (c.useEmulator) connectStorageEmulator(storage, '127.0.0.1', 9199);
  const fns = getFunctions(c.app);
  if (c.useEmulator) connectFunctionsEmulator(fns, '127.0.0.1', 5001);
  call = (name, data) => httpsCallable(fns, name)(data).then((r) => r.data);
  wire();
  setView(view);
}

/** Starts the live listeners for a Shop-enabled login; returns the unsubscribe functions. */
export function startShop() {
  const { db, toast } = ctx;
  const onErr = (e) => { console.error(e); toast(ctx.errMsg(e), true); };
  seenPaid = null;
  return [
    onSnapshot(collection(db, 'orders'), (snap) => {
      orders = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      const paid = new Set(orders.filter((o) => o.status !== 'awaiting_payment' && o.source === 'online').map((o) => o.id));
      if (seenPaid) orders.filter((o) => paid.has(o.id) && !seenPaid.has(o.id) && o.status === 'paid')
        .forEach((o) => toast(`New order ${o.ref} from ${o.customer?.name}: ${cents(o.total)} · ${o.fulfilment === 'ship' ? 'ship' : 'pickup'}.`));
      seenPaid = paid;
      renderOrders();
    }, onErr),
    onSnapshot(collection(db, 'products'), (snap) => {
      products = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      renderProducts();
      if ($('inv-dialog').open) renderInventory();
    }, onErr),
    onSnapshot(collection(db, 'discounts'), (snap) => {
      discounts = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.id.localeCompare(b.id));
      renderDiscounts();
    }, onErr),
    onSnapshot(doc(db, 'settings', 'shop'), (snap) => {
      shop = window.normalizeShop(snap.exists() ? snap.data() : null);
      fillShopSettings();
    }, onErr),
  ];
}

export function stopShop() { orders = []; products = []; discounts = []; seenPaid = null; $('shop-badge').hidden = true; }

function setView(v) {
  if (!document.querySelector(`[data-shop-panel="${v}"]`)) v = 'orders';
  view = v;
  try { localStorage.setItem('nsb-shop-view', v); } catch (_) {}
  document.querySelectorAll('#shop-view [data-shop-view]').forEach((b) => { b.classList.toggle('on', b.dataset.shopView === v); b.setAttribute('aria-pressed', String(b.dataset.shopView === v)); });
  document.querySelectorAll('[data-shop-panel]').forEach((p) => { p.hidden = p.dataset.shopPanel !== v; });
}

// ---------- orders ----------
function renderOrders() {
  const todo = orders.filter((o) => o.status === 'paid').length;
  $('shop-badge').hidden = !todo; $('shop-badge').textContent = todo;
  $('order-filters').innerHTML = FILTERS.map(([k, l, f]) => {
    const n = orders.filter(f).length;
    return `<button type="button" class="schip${k === filter ? ' on' : ''}" data-order-filter="${k}" aria-pressed="${k === filter}">${l}${n ? ` · ${n}` : ''}</button>`;
  }).join('');
  const q = $('order-search').value.trim().toLowerCase(), qd = q.replace(/\D/g, '');
  const match = (o) => !q || [o.ref, o.customer?.name, o.customer?.email].some((x) => String(x || '').toLowerCase().includes(q))
    || (qd.length >= 3 && String(o.customer?.phone || '').includes(qd));
  const list = orders.filter(FILTERS.find(([k]) => k === filter)[2]).filter(match);
  $('order-list').innerHTML = list.length ? list.map(orderCard).join('')
    : `<p class="text-tertiary text-sm lg:col-span-2">${q ? 'No orders match.' : {
      todo: 'No paid orders waiting to be prepared.', out: 'Nothing ready or on its way.', done: 'No completed orders yet.',
      awaiting: 'No unpaid checkouts.', cancelled: 'No cancelled orders.' }[filter]}</p>`;
}

function orderCard(o) {
  const c = o.customer || {}, a = o.address;
  const acts = [];
  if (o.status === 'paid') acts.push(o.fulfilment === 'ship'
    ? `<button type="button" class="btn btn-primary" data-order-act="ship">${icon('local_shipping')}Mark shipped</button>`
    : `<button type="button" class="btn btn-primary" data-order-act="ready">${icon('inventory')}Ready for pickup</button>`);
  if (o.status === 'ready') acts.push(`<button type="button" class="btn btn-primary" data-order-act="complete">${icon('done_all')}Picked up</button>`);
  if (o.status === 'shipped') acts.push(`<button type="button" class="btn btn-primary" data-order-act="complete">${icon('done_all')}Delivered</button>`);
  if (o.status === 'awaiting_payment' && o.source === 'online') acts.push(`<button type="button" class="btn btn-soft" data-order-act="check">${icon('sync')}Check payment</button>`);
  if (!['cancelled', 'completed'].includes(o.status)) acts.push(`<button type="button" class="btn-text btn-danger" data-order-act="cancel">Cancel order</button>`);
  return `<div class="bg-surface-container-lowest rounded-[2rem] p-6 ambient-bloom" data-order="${esc(o.id)}">
    <div class="flex items-start justify-between gap-3">
      <div>
        <p class="font-serif text-2xl text-primary leading-tight">${esc(o.ref)}</p>
        <p class="text-xs text-tertiary/70 mt-1">${when(o.createdAt)} · ${o.source === 'kiosk' ? 'Sold at the kiosk' : o.source === 'instore' ? 'Sold in the studio' : o.fulfilment === 'ship' ? 'Ship' : 'Pickup'}${o.payment?.method === 'cash' ? ' · cash' : ''}</p>
      </div>
      <span class="ord-chip ord-${esc(o.status)}">${STATUS[o.status] || esc(o.status)}</span>
    </div>
    <p class="font-semibold mt-4">${esc(c.name)}</p>
    <div class="flex flex-wrap gap-x-4 gap-y-1 text-sm mt-1">
      ${c.phone ? `<a class="text-tertiary hover:text-primary" href="tel:${esc(c.phone)}">${icon('call', 16)} ${esc(fmtPhone(c.phone))}</a><a class="text-tertiary hover:text-primary" href="sms:${esc(c.phone)}">${icon('sms', 16)} Text</a>` : ''}
      ${c.email ? `<a class="text-tertiary hover:text-primary break-all" href="mailto:${esc(c.email)}?subject=${encodeURIComponent('Your order ' + o.ref)}">${icon('mail', 16)} ${esc(c.email)}</a>` : ''}
    </div>
    ${a ? `<p class="text-sm text-tertiary mt-2">${icon('home_pin', 16)} ${esc(a.line1)}${a.line2 ? ', ' + esc(a.line2) : ''}, ${esc(a.city)}, ${esc(a.state)} ${esc(a.zip)}</p>` : ''}
    ${o.tracking ? `<p class="text-sm text-tertiary mt-1">${icon('package_2', 16)} Tracking: <b>${esc(o.tracking)}</b></p>` : ''}
    <div class="mt-4 space-y-1">
      ${(o.items || []).map((l) => `<div class="flex justify-between text-sm"><span class="text-tertiary">${l.qty} × ${esc(l.name)}${l.variant ? ` · ${esc(l.variant)}` : ''}</span><span class="font-serif font-semibold">${cents(l.price * l.qty)}</span></div>`).join('')}
      ${o.discount ? `<div class="flex justify-between text-sm text-primary"><span>Code ${esc(o.discount.code)}</span><span>−${cents(o.discount.amount)}</span></div>` : ''}
      ${o.shipping ? `<div class="flex justify-between text-sm"><span class="text-tertiary">Shipping</span><span>${cents(o.shipping)}</span></div>` : ''}
      <div class="flex justify-between pt-2 mt-1 border-t border-outline-variant/30"><span class="text-xs font-bold uppercase tracking-widest text-secondary">Total</span><span class="font-serif font-bold text-primary">${cents(o.total)}</span></div>
    </div>
    ${o.restocked ? '<p class="text-xs text-tertiary mt-2">Stock was put back.</p>' : ''}
    ${acts.length ? `<div class="mt-5 flex flex-wrap gap-3 items-center justify-end">${acts.join('')}</div>` : ''}
  </div>`;
}

async function orderAction(o, act, btn) {
  const { db, toast, confirmDialog, busy } = ctx;
  const step = (status, extra = {}) => updateDoc(doc(db, 'orders', o.id), {
    status, ...extra, updatedAt: serverTimestamp(),
    history: arrayUnion({ status, at: new Date().toISOString(), by: ctx.auth.currentUser?.email || '' }),
  });
  if (act === 'ready') return busy(btn, async () => { await step('ready'); toast(`${o.ref} is ready. ${o.customer?.phone ? 'Text or call' : 'Let'} ${o.customer?.name} know.`); });
  if (act === 'complete') return busy(btn, async () => { await step('completed'); toast(`${o.ref} completed.`); });
  if (act === 'ship') {
    const r = await confirmDialog({ title: `Ship ${o.ref}`, message: `${o.customer?.name}\n${o.address?.line1}, ${o.address?.city} ${o.address?.state} ${o.address?.zip}`,
      confirmText: 'Mark shipped', fields: [{ name: 'tracking', label: 'Tracking number', optional: true, placeholder: 'e.g. 9400 1000 0000 0000 0000 00' }] });
    if (!r) return;
    return busy(btn, async () => { await step('shipped', r.tracking.trim() ? { tracking: r.tracking.trim().slice(0, 60) } : {}); toast(`${o.ref} marked shipped.`); });
  }
  if (act === 'check') return busy(btn, async () => {
    const v = await call('shopOrderStatus', { orderId: o.id });
    toast(v.status === 'awaiting_payment' ? `Square hasn’t received a payment for ${o.ref}.` : `${o.ref} is paid.`);
  });
  if (act === 'cancel') {
    const paid = o.status !== 'awaiting_payment';
    const r = await confirmDialog({
      title: `Cancel ${o.ref}?`, danger: true, confirmText: 'Cancel order', cancelText: 'Keep it',
      message: paid ? 'The items go back into stock. Refund the payment in your Square Dashboard.' : 'It was never paid.',
      fields: [{ name: 'note', label: 'Reason (internal note)', type: 'textarea', optional: true }],
    });
    if (!r) return;
    return busy(btn, async () => { await call('shopCancelOrder', { orderId: o.id, note: r.note }); toast(`${o.ref} cancelled${paid ? ', stock put back' : ''}.`); });
  }
}

// ---------- products ----------
function renderProducts() {
  const onSale = products.filter((p) => p.active).length;
  $('product-summary').textContent = products.length
    ? `${onSale} of ${products.length} product${products.length > 1 ? 's' : ''} on sale. The shop shows them in this order.`
    : '';
  $('pf-cats').innerHTML = [...new Set(products.map((p) => p.category).filter(Boolean))].map((c) => `<option value="${esc(c)}">`).join('');
  $('product-list').innerHTML = products.length ? products.map((p, i) => {
    const stock = window.productStockTotal(p), img = window.productImage(p);
    const low = stock !== null && stock <= 3;
    return `<div class="sp-row" data-product="${esc(p.id)}">
      <div class="sp-thumb">${img ? `<img src="${esc(img)}" alt="">` : icon('image', 26)}</div>
      <div class="flex-1 min-w-0">
        <p class="font-semibold text-on-background truncate">${esc(p.name)} ${p.badge ? `<span class="ord-chip ord-paid ml-1">${esc(p.badge)}</span>` : ''} ${p.active ? '' : '<span class="ord-chip ord-awaiting_payment ml-1">Hidden</span>'}</p>
        <p class="text-xs text-tertiary">${esc(p.category || 'No category')} · ${window.productPriceLabel(p)}${window.productHasOptions(p) ? ` · ${p.variants.length} options` : ''}</p>
        <p class="text-xs mt-0.5 ${low ? 'text-error font-semibold' : 'text-tertiary/80'}">${stock === null ? 'Stock not tracked' : stock <= 0 ? 'Sold out' : `${stock} in stock${low ? ' · running low' : ''}`}</p>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" class="rv-icon" data-product-act="up" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>${icon('arrow_upward')}</button>
        <button type="button" class="rv-icon" data-product-act="down" aria-label="Move down" ${i === products.length - 1 ? 'disabled' : ''}>${icon('arrow_downward')}</button>
        <button type="button" class="rv-icon" data-product-act="inventory" title="Inventory: add, remove, mark sold" aria-label="Inventory for ${esc(p.name)}">${icon('inventory')}</button>
        <button type="button" class="rv-icon" data-product-act="toggle" title="${p.active ? 'Take off sale' : 'Put on sale'}" aria-label="${p.active ? 'Hide' : 'Show'} ${esc(p.name)}">${icon(p.active ? 'visibility_off' : 'visibility')}</button>
        <button type="button" class="rv-icon" data-product-act="edit" aria-label="Edit ${esc(p.name)}">${icon('edit')}</button>
        <button type="button" class="rv-icon" data-product-act="delete" aria-label="Delete ${esc(p.name)}">${icon('delete')}</button>
      </div>
    </div>`;
  }).join('') : `<div class="rounded-2xl bg-surface-container-low p-6 text-sm text-tertiary">No products yet. Use <b>Add product</b> to put your first item in the shop,
      or start with ${window.EXAMPLE_PRODUCTS.length} examples (earrings, rings and a bracelet, some made in Nepal) to edit or delete later.
      <div class="mt-3"><button type="button" id="product-examples" class="btn btn-soft">${icon('auto_awesome')}Start with example products</button></div></div>`;
}

/** Adds the example products (js/shop-common.js), on sale, with their drawings as photos. */
async function addExamples(btn) {
  const { db, toast } = ctx;
  await ctx.busy(btn, async () => {
    const b = writeBatch(db);
    window.EXAMPLE_PRODUCTS.forEach((x, i) => b.set(doc(collection(db, 'products')), {
      name: x.name, category: x.category, badge: x.badge, description: x.description, active: true, order: (i + 1) * 10,
      images: [{ url: `images/shop/${x.image}`, path: null }],
      variants: x.variants.map((v, k) => ({ id: x.variants.length === 1 ? 'default' : `v${k + 1}`, ...v })),
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await b.commit();
    toast(`Added ${window.EXAMPLE_PRODUCTS.length} example products. Edit them to match your shelf.`);
  });
}

// Product dialog state: images already uploaded or queued as files.
let pf = null;   // { id, isNew, images: [{ url, path } | { file, preview }], removed: [path], variants: [...] }
const newVariantId = () => Math.random().toString(36).slice(2, 10);

function openProductDialog(p) {
  const { db } = ctx;
  pf = {
    id: p?.id || doc(collection(db, 'products')).id, isNew: !p,
    images: (p?.images || []).map((x) => ({ ...x })), removed: [],
    variants: (p?.variants?.length ? p.variants : [{ id: 'default', name: '', price: '', stock: null }]).map((v) => ({ ...v })),
  };
  $('pf-title').textContent = p ? 'Edit product' : 'Add product';
  $('pf-name').value = p?.name || '';
  $('pf-cat').value = p?.category || '';
  $('pf-badge').value = p?.badge || '';
  $('pf-desc').value = p?.description || '';
  $('pf-active').checked = p ? !!p.active : true;
  $('pf-error').hidden = true;
  renderPhotos(); renderVariants();
  $('product-dialog').showModal();
  $('pf-name').focus();
}
function renderPhotos() {
  $('pf-photos').innerHTML = pf.images.map((im, i) => `<div class="pf-photo">
      <img src="${esc(im.url || im.preview)}" alt="">${i === 0 ? '<span class="first">Main</span>' : ''}
      <div class="pf-ph-acts">
        <button type="button" data-photo-act="first" data-i="${i}" aria-label="Make main photo" ${i === 0 ? 'style="visibility:hidden"' : ''}>${icon('star', 16)}</button>
        <button type="button" data-photo-act="remove" data-i="${i}" aria-label="Remove photo">${icon('close', 16)}</button>
      </div></div>`).join('')
    + (pf.images.length < 8 ? `<label class="pf-upload">${icon('add_photo_alternate', 26)}Add photos<input type="file" id="pf-file" accept="image/*" multiple hidden></label>` : '');
}
function renderVariants() {
  const single = pf.variants.length === 1;
  $('pf-variants').innerHTML = pf.variants.map((v, i) => `<div class="pf-var" data-var="${i}">
    <div class="e-group"><label class="e-label mb-1">${single ? 'Option name (optional)' : 'Option name'}</label><input class="e-input" data-f="name" value="${esc(v.name)}" maxlength="40" placeholder="${single ? 'e.g. leave empty' : 'e.g. Dark brown'}"></div>
    <div class="e-group"><label class="e-label mb-1">Price ($)</label><input class="e-input" data-f="price" type="number" min="0" step="0.01" value="${esc(v.price)}"></div>
    <div class="e-group"><label class="e-label mb-1">Stock</label><input class="e-input" data-f="stock" type="number" min="0" step="1" value="${v.stock ?? ''}" placeholder="—"></div>
    <button type="button" class="rv-icon" data-var-remove="${i}" aria-label="Remove option" ${single ? 'disabled' : ''}>${icon('delete')}</button>
  </div>`).join('');
}
function readVariants() {
  document.querySelectorAll('#pf-variants [data-var]').forEach((row) => {
    const v = pf.variants[Number(row.dataset.var)];
    v.name = row.querySelector('[data-f=name]').value.trim();
    v.price = row.querySelector('[data-f=price]').value;
    const s = row.querySelector('[data-f=stock]').value.trim();
    v.stock = s === '' ? null : Number(s);
  });
}
/** Shrinks a photo to at most 1400px (JPEG) before upload, so the shop loads quickly. */
function shrink(file) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1400 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? res(b) : rej(new Error('Could not read that photo.'))), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('That file isn’t a photo we can use.')); };
    img.src = url;
  });
}
async function saveProduct(btn) {
  const { db, toast } = ctx;
  readVariants();
  const err = (m) => { $('pf-error').textContent = m; $('pf-error').hidden = false; };
  $('pf-error').hidden = true;
  const name = $('pf-name').value.trim();
  if (!name) return err('Enter the product name.');
  if (pf.variants.length > 1 && pf.variants.some((v) => !v.name)) return err('Give every option a name, e.g. a shade or size.');
  if (new Set(pf.variants.map((v) => v.name.toLowerCase())).size !== pf.variants.length) return err('Option names must be different.');
  for (const v of pf.variants) {
    if (!(Number(v.price) > 0)) return err('Every option needs a price above $0.');
    if (v.stock !== null && !(Number.isInteger(v.stock) && v.stock >= 0)) return err('Stock must be a whole number (or empty to not track it).');
  }
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const images = [];
    for (const im of pf.images) {
      if (im.url) { images.push({ url: im.url, path: im.path || null }); continue; }   // path null = a picture on the site itself (examples)
      const path = `products/${pf.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      await uploadBytes(sref(storage, path), await shrink(im.file), { contentType: 'image/jpeg' });
      images.push({ url: await getDownloadURL(sref(storage, path)), path });
    }
    const data = {
      name, category: $('pf-cat').value.trim(), badge: $('pf-badge').value.trim(), description: $('pf-desc').value.trim(), active: $('pf-active').checked,
      images, variants: pf.variants.map((v) => ({ id: v.id || newVariantId(), name: v.name, price: Math.round(Number(v.price) * 100) / 100, stock: v.stock })),
      updatedAt: serverTimestamp(),
    };
    if (pf.isNew) await setDoc(doc(db, 'products', pf.id), { ...data, order: (products.at(-1)?.order || 0) + 10, createdAt: serverTimestamp() });
    else await updateDoc(doc(db, 'products', pf.id), data);
    await Promise.all(pf.removed.map((p) => deleteObject(sref(storage, p)).catch(() => {})));
    $('product-dialog').close();
    toast(pf.isNew ? `${name} added${data.active ? ' to the shop' : ' (hidden)'}.` : `${name} saved.`);
  } catch (e) {
    console.error(e); err(ctx.errMsg(e));
  } finally { btn.disabled = false; btn.textContent = 'Save product'; }
}

async function productAction(p, act) {
  const { db, toast, confirmDialog } = ctx;
  if (act === 'up' || act === 'down') {
    const ids = products.map((x) => x.id), i = ids.indexOf(p.id), j = i + (act === 'up' ? -1 : 1);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const b = writeBatch(db);
    ids.forEach((id, k) => b.update(doc(db, 'products', id), { order: (k + 1) * 10 }));
    return b.commit().catch((e) => toast(ctx.errMsg(e), true));
  }
  if (act === 'toggle') {
    await updateDoc(doc(db, 'products', p.id), { active: !p.active, updatedAt: serverTimestamp() });
    return toast(p.active ? `${p.name} is off sale.` : `${p.name} is on sale.`);
  }
  if (act === 'edit') return openProductDialog(p);
  if (act === 'inventory') return openInventory(p);
  if (act === 'delete') {
    const ok = await confirmDialog({ title: `Delete ${p.name}?`, message: 'It comes off the shop straight away. Past orders keep their details.', confirmText: 'Delete', danger: true });
    if (!ok) return;
    await deleteDoc(doc(db, 'products', p.id));
    await Promise.all((p.images || []).filter((im) => im.path).map((im) => deleteObject(sref(storage, im.path)).catch(() => {})));
    toast(`${p.name} deleted.`);
  }
}

// ---------- inventory (works on a phone: admin.html on Android or iPhone) ----------
let inv = null;   // { id, qty: { variantId: n }, method: 'cash' | 'card', unsub }
function openInventory(p) {
  inv?.unsub?.();
  inv = { id: p.id, qty: {}, method: 'cash' };
  inv.unsub = onSnapshot(query(collection(ctx.db, 'products', p.id, 'log'), orderBy('at', 'desc'), limit(12)), (snap) => {
    const label = { received: 'Added', removed: 'Removed', sold: 'Sold in studio', set: 'Counted', online: 'Sold online', kiosk: 'Sold at kiosk', cancelled: 'Put back (cancelled)' };
    $('inv-log').innerHTML = snap.docs.length ? snap.docs.map((d) => {
      const x = d.data();
      return `<div class="flex justify-between gap-3"><span class="text-tertiary">${label[x.reason] || esc(x.reason)} ${x.reason === 'set' ? `→ ${x.to}` : `${x.change > 0 ? '+' : ''}${x.change}`}${x.variant ? ` · ${esc(x.variant)}` : ''}${x.order ? ` · ${esc(x.order)}` : ''}${x.note ? ` · <i>${esc(x.note)}</i>` : ''}</span>
        <span class="text-tertiary/60 text-xs whitespace-nowrap">${when(x.at)}${x.by ? ` · ${esc(String(x.by).split('@')[0])}` : ''}</span></div>`;
    }).join('') : '<p class="text-tertiary/70">No changes yet.</p>';
  }, (e) => console.warn(e));
  renderInventory();
  $('inv-dialog').showModal();
}
function renderInventory() {
  const p = products.find((x) => x.id === inv?.id);
  if (!p) { $('inv-dialog').close(); return; }
  $('inv-title').textContent = p.name;
  $('inv-body').innerHTML = `
    <div class="seg" role="group" aria-label="How was a sale paid">
      <button type="button" data-inv-method="cash" class="${inv.method === 'cash' ? 'on' : ''}">${icon('payments')}Sold for cash</button>
      <button type="button" data-inv-method="card" class="${inv.method === 'card' ? 'on' : ''}">${icon('credit_card')}Sold by card</button>
    </div>
    ${p.variants.map((v) => {
      const stock = window.variantStock(v), q = inv.qty[v.id] || 1;
      return `<div class="inv-card" data-inv-var="${esc(v.id)}">
        <div class="flex items-end justify-between gap-3 mb-3">
          <div><p class="font-semibold">${esc(v.name || p.name)}</p><p class="text-xs text-tertiary">${money(v.price)} each</p></div>
          <div class="text-right">${stock === null ? '<p class="text-sm text-tertiary">Not tracked</p>' : `<p class="inv-count ${stock <= 0 ? 'text-error' : ''}">${stock}</p><p class="text-xs text-tertiary">in stock</p>`}</div>
        </div>
        <div class="flex items-center gap-3 mb-3">
          <span class="text-xs font-bold uppercase tracking-widest text-tertiary">Qty</span>
          <div class="inv-qty"><button type="button" data-inv-step="-1" aria-label="Less">${icon('remove')}</button>
            <input type="number" min="1" max="999" inputmode="numeric" value="${q}" data-inv-qty aria-label="Quantity"><button type="button" data-inv-step="1" aria-label="More">${icon('add')}</button></div>
        </div>
        <div class="inv-acts">
          <button type="button" class="btn btn-soft" data-inv-act="received">${icon('add_box')}Add to stock</button>
          <button type="button" class="btn btn-soft" data-inv-act="removed" ${stock === null ? 'disabled' : ''}>${icon('indeterminate_check_box')}Remove</button>
          <button type="button" class="btn btn-primary" data-inv-act="sold">${icon('point_of_sale')}Mark sold</button>
          <button type="button" class="btn btn-soft" data-inv-act="set">${icon('fact_check')}${stock === null ? 'Start counting' : 'Set count'}</button>
        </div>
      </div>`;
    }).join('')}`;
}
/** Adds/removes/sets stock for one option, logging the change, in one transaction. */
async function changeStock(p, v, reason, n, note = '') {
  const { db } = ctx;
  const ref = doc(db, 'products', p.id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const variants = (snap.data()?.variants || []).map((x) => ({ ...x }));
    const cur = variants.find((x) => x.id === v.id);
    if (!cur) throw new Error('That option no longer exists.');
    const before = Number.isInteger(cur.stock) ? cur.stock : 0;
    cur.stock = reason === 'set' ? n : Math.max(0, before + (reason === 'received' ? n : -n));
    tx.update(ref, { variants, updatedAt: serverTimestamp() });
    tx.set(doc(collection(db, 'products', p.id, 'log')), {
      variantId: v.id, variant: v.name || '', change: cur.stock - before, ...(reason === 'set' && { to: n }),
      reason, note, by: ctx.auth.currentUser?.email || '', at: serverTimestamp(),
    });
  });
}
async function inventoryAction(btn) {
  const { toast, confirmDialog } = ctx;
  const p = products.find((x) => x.id === inv.id), card = btn.closest('[data-inv-var]');
  const v = p?.variants.find((x) => x.id === card.dataset.invVar); if (!v) return;
  const n = Math.max(1, Math.min(999, Math.round(Number(card.querySelector('[data-inv-qty]').value) || 1)));
  const what = `${n} × ${v.name ? `${p.name} · ${v.name}` : p.name}`;
  const act = btn.dataset.invAct;
  await ctx.busy(btn, async () => {
    if (act === 'received') { await changeStock(p, v, 'received', n); toast(`Added ${what} to stock.`); }
    if (act === 'removed') {
      const r = await confirmDialog({ title: `Remove ${what}?`, message: 'For damaged, lost or personal-use items (not sales).', confirmText: 'Remove', fields: [{ name: 'note', label: 'Why (optional)', optional: true, placeholder: 'e.g. damaged' }] });
      if (!r) return;
      await changeStock(p, v, 'removed', n, r.note.trim().slice(0, 200)); toast(`Removed ${what}.`);
    }
    if (act === 'sold') {
      const r = await call('shopRecordSale', { productId: p.id, variantId: v.id, qty: n, method: inv.method });
      toast(`Sold ${what} (${inv.method}) · ${money(Number(v.price) * n)}. Saved as order ${r.ref}.`);
    }
    if (act === 'set') {
      const r = await confirmDialog({ title: `Count · ${v.name || p.name}`, message: 'How many are on the shelf now?', confirmText: 'Save count',
        fields: [{ name: 'count', label: 'In stock', type: 'number', value: String(window.variantStock(v) ?? ''), inputmode: 'numeric', step: '1' }],
        validate: (x) => (/^\d+$/.test(x.count.trim()) ? '' : 'Use a whole number, 0 or more.') });
      if (!r) return;
      await changeStock(p, v, 'set', Number(r.count)); toast(`${v.name || p.name}: ${r.count} in stock.`);
    }
    inv.qty[v.id] = 1;
  });
}

// ---------- discounts ----------
function renderDiscounts() {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: window.SALON_TZ });
  $('discount-list').innerHTML = discounts.length ? discounts.map((d) => {
    const expired = d.expires && d.expires < today, usedUp = d.maxUses && (d.uses || 0) >= d.maxUses;
    const off = d.type === 'amount' ? `${money(d.value)} off` : `${d.value}% off`;
    const state = d.active === false ? 'Off' : expired ? 'Expired' : usedUp ? 'Used up' : 'Active';
    return `<div class="sp-row" data-discount="${esc(d.id)}">
      <div class="sp-thumb" style="color:#a82a55">${icon('sell', 24)}</div>
      <div class="flex-1 min-w-0">
        <p class="font-semibold tracking-wider">${esc(d.id)} <span class="ord-chip ${state === 'Active' ? 'ord-completed' : 'ord-awaiting_payment'} ml-1">${state}</span></p>
        <p class="text-xs text-tertiary">${off}${d.minSubtotal ? ` · on ${money(d.minSubtotal)}+` : ''}${d.expires ? ` · until ${esc(d.expires)}` : ''} · used ${d.uses || 0}${d.maxUses ? ` of ${d.maxUses}` : ''}</p>
      </div>
      <button type="button" class="rv-icon" data-discount-act="toggle" aria-label="${d.active === false ? 'Turn on' : 'Turn off'} ${esc(d.id)}">${icon(d.active === false ? 'toggle_off' : 'toggle_on', 26)}</button>
      <button type="button" class="rv-icon" data-discount-act="delete" aria-label="Delete ${esc(d.id)}">${icon('delete')}</button>
    </div>`;
  }).join('') : '<div class="rounded-2xl bg-surface-container-low p-6 text-sm text-tertiary">No codes yet.</div>';
}
async function addDiscount() {
  const { db, toast, confirmDialog } = ctx;
  const r = await confirmDialog({
    title: 'Add discount code', confirmText: 'Add code',
    fields: [
      { name: 'code', label: 'Code', placeholder: 'e.g. WELCOME10' },
      { name: 'percent', label: 'Percent off (%)', type: 'number', optional: true, step: '1', inputmode: 'numeric' },
      { name: 'amount', label: 'Or dollars off ($)', type: 'number', optional: true, step: '0.01' },
      { name: 'min', label: 'Minimum subtotal ($)', type: 'number', optional: true, step: '0.01' },
      { name: 'expires', label: 'Last day (YYYY-MM-DD)', optional: true, placeholder: 'e.g. 2026-12-31' },
      { name: 'maxUses', label: 'Use limit (orders)', type: 'number', optional: true, step: '1' },
    ],
    validate: (v) => {
      const code = v.code.trim().toUpperCase();
      if (!/^[A-Z0-9_-]{2,30}$/.test(code)) return 'Codes are 2–30 letters, numbers, - or _.';
      if (discounts.some((d) => d.id === code)) return 'That code already exists.';
      const p = v.percent.trim(), a = v.amount.trim();
      if (!!p === !!a) return 'Fill in either percent off or dollars off.';
      if (p && !(Number(p) > 0 && Number(p) <= 100)) return 'Percent off must be 1–100.';
      if (a && !(Number(a) > 0)) return 'Dollars off must be more than $0.';
      if (v.expires.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(v.expires.trim())) return 'Write the last day as YYYY-MM-DD.';
      if (v.maxUses.trim() && !(Number.isInteger(Number(v.maxUses)) && Number(v.maxUses) > 0)) return 'Use limit must be a whole number.';
      return '';
    },
  });
  if (!r) return;
  const code = r.code.trim().toUpperCase();
  await setDoc(doc(db, 'discounts', code), {
    type: r.percent.trim() ? 'percent' : 'amount', value: Number(r.percent.trim() || r.amount.trim()),
    minSubtotal: Number(r.min) || 0, expires: r.expires.trim() || null, maxUses: Number(r.maxUses) || null,
    uses: 0, active: true, createdAt: serverTimestamp(),
  });
  toast(`Code ${code} added.`);
}

// ---------- shop settings ----------
function fillShopSettings() {
  $('ss-website').checked = shop.website; $('ss-kiosk').checked = shop.kiosk;
  $('ss-pickup').checked = shop.pickup; $('ss-shipping').checked = shop.shipping;
  $('ss-flat').value = shop.shippingFlat; $('ss-free').value = shop.freeShippingOver; $('ss-note').value = shop.pickupNote;
  $('shop-settings-summary').textContent = !shop.website ? `The shop is hidden on the website${shop.kiosk ? '; products can still be sold at the kiosk' : ' and the kiosk'}.` : `On the website now: ${[shop.pickup && 'pickup (free)', shop.shipping && `shipping ${money(shop.shippingFlat)}${shop.freeShippingOver ? `, free from ${money(shop.freeShippingOver)}` : ''}`].filter(Boolean).join(' · ')}.`;
}

// ---------- events ----------
function wire() {
  const { toast } = ctx;
  $('shop-view').addEventListener('click', (e) => { const b = e.target.closest('[data-shop-view]'); if (b) setView(b.dataset.shopView); });
  $('order-filters').addEventListener('click', (e) => { const b = e.target.closest('[data-order-filter]'); if (b) { filter = b.dataset.orderFilter; renderOrders(); } });
  $('order-search').addEventListener('input', renderOrders);
  $('order-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-order-act]'); if (!b) return;
    const o = orders.find((x) => x.id === b.closest('[data-order]').dataset.order);
    if (o) orderAction(o, b.dataset.orderAct, b).catch((err) => toast(ctx.errMsg(err), true));
  });
  $('product-add').addEventListener('click', () => openProductDialog(null));
  $('product-list').addEventListener('click', (e) => { const b = e.target.closest('#product-examples'); if (b) addExamples(b); });
  $('product-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-product-act]'); if (!b) return;
    const p = products.find((x) => x.id === b.closest('[data-product]').dataset.product);
    if (p) productAction(p, b.dataset.productAct).catch((err) => toast(ctx.errMsg(err), true));
  });
  $('pf-close').addEventListener('click', () => $('product-dialog').close());
  $('pf-cancel').addEventListener('click', () => $('product-dialog').close());
  $('pf-add-variant').addEventListener('click', () => { readVariants(); pf.variants.push({ id: newVariantId(), name: '', price: pf.variants.at(-1)?.price || '', stock: null }); renderVariants(); });
  $('pf-variants').addEventListener('click', (e) => { const b = e.target.closest('[data-var-remove]'); if (!b) return; readVariants(); pf.variants.splice(Number(b.dataset.varRemove), 1); renderVariants(); });
  $('pf-photos').addEventListener('change', (e) => {
    if (e.target.id !== 'pf-file') return;
    [...e.target.files].slice(0, 8 - pf.images.length).forEach((file) => pf.images.push({ file, preview: URL.createObjectURL(file) }));
    renderPhotos();
  });
  $('pf-photos').addEventListener('click', (e) => {
    const b = e.target.closest('[data-photo-act]'); if (!b) return;
    const i = Number(b.dataset.i);
    if (b.dataset.photoAct === 'first') pf.images.unshift(...pf.images.splice(i, 1));
    else { const [im] = pf.images.splice(i, 1); if (im.path) pf.removed.push(im.path); }
    renderPhotos();
  });
  $('product-form').addEventListener('submit', (e) => { e.preventDefault(); saveProduct($('pf-save')); });
  $('inv-close').addEventListener('click', () => $('inv-dialog').close());
  $('inv-dialog').addEventListener('close', () => { inv?.unsub?.(); inv = null; });
  $('inv-body').addEventListener('click', (e) => {
    const m = e.target.closest('[data-inv-method]');
    if (m) { inv.method = m.dataset.invMethod; return renderInventory(); }
    const st = e.target.closest('[data-inv-step]');
    if (st) {
      const card = st.closest('[data-inv-var]'), input = card.querySelector('[data-inv-qty]');
      input.value = Math.max(1, Math.min(999, (Number(input.value) || 1) + Number(st.dataset.invStep)));
      inv.qty[card.dataset.invVar] = Number(input.value);
      return;
    }
    const b = e.target.closest('[data-inv-act]');
    if (b) inventoryAction(b).catch((err) => toast(ctx.errMsg(err), true));
  });
  $('inv-body').addEventListener('input', (e) => { if (e.target.matches('[data-inv-qty]')) inv.qty[e.target.closest('[data-inv-var]').dataset.invVar] = Number(e.target.value) || 1; });
  $('discount-add').addEventListener('click', () => addDiscount().catch((err) => toast(ctx.errMsg(err), true)));
  $('discount-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-discount-act]'); if (!b) return;
    const d = discounts.find((x) => x.id === b.closest('[data-discount]').dataset.discount); if (!d) return;
    try {
      if (b.dataset.discountAct === 'toggle') { await updateDoc(doc(ctx.db, 'discounts', d.id), { active: d.active === false }); toast(`${d.id} turned ${d.active === false ? 'on' : 'off'}.`); }
      else if (await ctx.confirmDialog({ title: `Delete ${d.id}?`, confirmText: 'Delete', danger: true })) { await deleteDoc(doc(ctx.db, 'discounts', d.id)); toast(`${d.id} deleted.`); }
    } catch (err) { toast(ctx.errMsg(err), true); }
  });
  $('shop-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = { website: $('ss-website').checked, kiosk: $('ss-kiosk').checked, pickup: $('ss-pickup').checked, shipping: $('ss-shipping').checked, shippingFlat: Number($('ss-flat').value) || 0, freeShippingOver: Number($('ss-free').value) || 0, pickupNote: $('ss-note').value.trim() };
    if (!s.pickup && !s.shipping) return toast('Turn on pickup, shipping or both.', true);
    if (s.shippingFlat < 0 || s.freeShippingOver < 0) return toast('Amounts can’t be negative.', true);
    await ctx.busy(e.submitter || $('shop-settings-form').querySelector('[type=submit]'), async () => {
      await setDoc(doc(ctx.db, 'settings', 'shop'), { ...s, updatedAt: serverTimestamp(), updatedBy: ctx.auth.currentUser?.email || null });
      toast('Shop settings saved.');
    });
  });
}
