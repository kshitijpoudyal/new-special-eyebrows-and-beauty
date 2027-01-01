// The online shop (shop.html): products from Firestore (admin → Shop → Products), a bag kept in this
// browser, and checkout through Square's payment page (functions/shop.js). Totals in the bag come
// from the server (shopQuote), so discounts, shipping and stock always match what's charged.
import { app, db, useEmulator } from './firebase-config.js';
import { collection, doc, getDoc, getDocs, query, where } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-functions.js';

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (n, cls = '', size = '') => `<span class="material-symbols-outlined ${cls}" ${size ? `style="font-size:${size}"` : ''} aria-hidden="true">${n}</span>`;
const money = window.shopMoney, cents = window.shopCents;
const track = (...a) => { try { window.track?.(...a); } catch (_) {} };
const CART_KEY = 'nsb-cart', CUSTOMER_KEY = 'nsb-shop-customer';
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
};

const fns = app && getFunctions(app);
if (fns && useEmulator) connectFunctionsEmulator(fns, '127.0.0.1', 5001);
const call = (name, data) => httpsCallable(fns, name)(data).then((r) => r.data);
/** The server's own message, or a fallback for network problems. */
const errText = (err, fallback) => (err?.code && !/internal|unavailable|unknown/.test(err.code) && err.message) || fallback;

// ---------- state ----------
let products = [];
let shop = window.normalizeShop(null);
let cat = 'all';
let cart = store.get(CART_KEY, []).filter((l) => l && l.productId && l.variantId && l.qty > 0);
let fulfilment = 'pickup';
let code = '', codeError = '';
let quote = null, quoting = false, quoteKey = '';
let notice = '';
let bagStep = 'bag';            // bag | checkout
let customer = store.get(CUSTOMER_KEY, { name: '', email: '', phone: '', line1: '', line2: '', city: '', state: 'VA', zip: '' });
let pd = null;                  // product dialog: { id, img, variantId, qty }

const productById = (id) => products.find((p) => p.id === id);
const variantOf = (p, vid) => p?.variants?.find((v) => v.id === vid);
const saveCart = () => { store.set(CART_KEY, cart); renderBadge(); };
const cartCount = () => cart.reduce((t, l) => t + l.qty, 0);
/** Lines joined with today's product data (null product = no longer on sale). */
const cartLines = () => cart.map((l) => { const p = productById(l.productId); return { ...l, p, v: variantOf(p, l.variantId) }; });
const localSubtotal = () => cartLines().reduce((t, l) => t + (l.v ? Number(l.v.price) * l.qty : 0), 0);

// ---------- load ----------
async function load() {
  if (!db) { products = []; return render(); }
  try {
    const [snap, s] = await Promise.all([
      getDocs(query(collection(db, 'products'), where('active', '==', true))),
      getDoc(doc(db, 'settings', 'shop')).catch(() => null),
    ]);
    products = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    shop = window.normalizeShop(s?.exists() ? s.data() : null);
  } catch (err) {
    console.warn('Could not load the shop', err);
  }
  if (!shop.pickup) fulfilment = 'ship';
  if (!shop.website) return showClosed();
  render();
}

/** admin → Shop → Settings → "Show the shop on the website" is off. (A paid order still shows.) */
function showClosed() {
  products = []; cart = []; saveCart();
  $('bag-btn').hidden = true; $('cats').hidden = true; $('grid').innerHTML = '';
  $('empty').hidden = false;
  $('empty').innerHTML = `${icon('storefront', 'text-primary/30', '56px')}<p class="font-serif text-2xl text-on-background mt-4">Our online shop is closed right now</p>
    <p class="text-tertiary mt-2">Visit us in the studio to see what we carry. <a href="index.html" class="text-primary font-semibold">Back to the website</a></p>`;
}

// ---------- grid ----------
function render() {
  const cats = [...new Set(products.map((p) => p.category).filter(Boolean))];
  if (cat !== 'all' && !cats.includes(cat)) cat = 'all';
  $('cats').hidden = cats.length < 2;
  $('cats').innerHTML = ['all', ...cats].map((c) => `<button type="button" class="chip${c === cat ? ' on' : ''}" data-cat="${esc(c)}" role="tab" aria-selected="${c === cat}">${c === 'all' ? 'All' : esc(c)}</button>`).join('');
  const list = products.filter((p) => cat === 'all' || p.category === cat);
  $('empty').hidden = !!list.length;
  $('grid').innerHTML = list.map((p) => {
    const inStock = window.productInStock(p), img = window.productImage(p);
    const quick = inStock && !window.productHasOptions(p);
    return `<div class="p-card">
      <div class="relative">
        <button type="button" class="p-img block w-full" data-open="${esc(p.id)}" aria-label="${esc(p.name)}">
          ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : `<span class="ph">${icon('spa')}</span>`}
          ${!inStock ? '<span class="p-badge">Sold out</span>' : p.badge ? `<span class="p-badge p-badge-tag">${esc(p.badge)}</span>` : ''}
        </button>
        ${quick ? `<button type="button" class="p-add" data-count="Added to bag" data-quick="${esc(p.id)}" aria-label="Add ${esc(p.name)} to bag">${icon('add')}</button>` : ''}
      </div>
      <button type="button" data-open="${esc(p.id)}" class="text-left mt-4">
        ${p.category ? `<p class="text-secondary text-[11px] font-bold uppercase tracking-[0.18em] mb-1">${esc(p.category)}</p>` : ''}
        <p class="font-serif text-lg md:text-xl text-on-background leading-snug">${esc(p.name)}</p>
        <p class="text-primary font-bold mt-1">${window.productPriceLabel(p)}</p>
      </button>
    </div>`;
  }).join('');
  renderBadge();
}

function renderBadge(pop) {
  const n = cartCount(), b = $('bag-count');
  b.hidden = !n; b.textContent = n;
  $('bag-btn').setAttribute('aria-label', n ? `Open your bag, ${n} item${n > 1 ? 's' : ''}` : 'Open your bag');
  if (pop) { b.classList.remove('bag-pop'); void b.offsetWidth; b.classList.add('bag-pop'); }
}

// ---------- sheets ----------
function openSheet(bg, el) {
  $(bg).hidden = false; $(el).hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => { $(bg).classList.add('open'); $(el).classList.add('open'); });
}
function closeSheet(bg, el) {
  $(bg).classList.remove('open'); $(el).classList.remove('open');
  setTimeout(() => { $(bg).hidden = true; $(el).hidden = true; if ($('bag').hidden && $('pd').hidden) document.body.style.overflow = ''; }, 260);
}

// ---------- product dialog ----------
function openProduct(id) {
  const p = productById(id); if (!p) return;
  const v = p.variants.find(window.variantInStock) || p.variants[0];
  pd = { id, img: 0, variantId: v.id, qty: 1 };
  renderProduct();
  openSheet('pd-bg', 'pd');
  track('shop_view', { p: p.name });
}
function renderProduct() {
  const p = productById(pd.id), v = variantOf(p, pd.variantId);
  const stock = window.variantStock(v), maxQty = Math.min(window.SHOP_MAX_QTY, stock ?? window.SHOP_MAX_QTY);
  const imgs = p.images || [];
  const inBag = cart.filter((l) => l.productId === p.id && l.variantId === v.id).reduce((t, l) => t + l.qty, 0);
  const canAdd = window.variantInStock(v) && inBag + pd.qty <= maxQty;
  $('pd').innerHTML = `
    <div class="grid md:grid-cols-2">
      <div class="p-6 md:p-8">
        <div class="p-img">${imgs[pd.img] ? `<img src="${esc(imgs[pd.img].url)}" alt="${esc(p.name)}">` : `<span class="ph">${icon('spa')}</span>`}</div>
        ${imgs.length > 1 ? `<div class="flex gap-2 mt-3 overflow-x-auto">${imgs.map((im, i) => `<button type="button" class="thumb${i === pd.img ? ' on' : ''}" data-img="${i}" aria-label="Photo ${i + 1}"><img src="${esc(im.url)}" alt=""></button>`).join('')}</div>` : ''}
      </div>
      <div class="p-6 md:p-10 md:pl-2 flex flex-col">
        <div class="flex items-start justify-between gap-4">
          <div>
            ${p.category ? `<p class="text-secondary text-xs font-bold uppercase tracking-[0.2em] mb-2">${esc(p.category)}</p>` : ''}
            ${p.badge ? `<span class="p-badge p-badge-tag" style="position:static;display:inline-block;margin-bottom:.6rem">${esc(p.badge)}</span>` : ''}
            <h2 id="pd-name" class="font-serif text-3xl md:text-4xl text-on-background leading-tight">${esc(p.name)}</h2>
          </div>
          <button type="button" data-close-pd class="w-10 h-10 shrink-0 flex items-center justify-center rounded-full hover:bg-surface-container" aria-label="Close">${icon('close')}</button>
        </div>
        <p class="text-primary font-bold text-2xl mt-3">${money(v.price)}</p>
        ${p.description ? `<p class="text-tertiary leading-relaxed mt-5 whitespace-pre-line">${esc(p.description)}</p>` : ''}
        ${window.productHasOptions(p) ? `
          <p class="e-label mt-7 mb-3">Choose</p>
          <div class="flex flex-wrap gap-2">${p.variants.map((x) => `<button type="button" class="opt${x.id === v.id ? ' on' : ''}" data-variant="${esc(x.id)}" ${window.variantInStock(x) ? '' : 'disabled'} aria-pressed="${x.id === v.id}">${esc(x.name || 'Standard')}${Number(x.price) !== Number(v.price) ? ` · ${money(x.price)}` : ''}</button>`).join('')}</div>` : ''}
        <p class="text-sm mt-5 ${stock !== null && stock <= 3 && stock > 0 ? 'text-primary font-semibold' : 'text-tertiary'}">
          ${!window.variantInStock(v) ? 'Sold out' : stock === null ? 'In stock' : stock <= 3 ? `Only ${stock} left` : 'In stock'}${inBag ? ` · ${inBag} in your bag` : ''}</p>
        <div class="flex items-center gap-3 mt-auto pt-8">
          <div class="qty" aria-label="Quantity">
            <button type="button" data-pd-qty="-1" aria-label="Fewer" ${pd.qty <= 1 ? 'disabled' : ''}>${icon('remove')}</button>
            <span aria-live="polite">${pd.qty}</span>
            <button type="button" data-pd-qty="1" aria-label="More" ${inBag + pd.qty >= maxQty ? 'disabled' : ''}>${icon('add')}</button>
          </div>
          <button type="button" id="pd-add" data-count="Added to bag" class="gradient-btn flex-1 text-white rounded-full py-4 font-bold uppercase tracking-wide text-sm" ${canAdd ? '' : 'disabled'}>
            ${window.variantInStock(v) ? `Add to bag · ${money(Number(v.price) * pd.qty)}` : 'Sold out'}</button>
        </div>
      </div>
    </div>`;
}

function addToCart(productId, variantId, qty) {
  const p = productById(productId), v = variantOf(p, variantId);
  const max = Math.min(window.SHOP_MAX_QTY, window.variantStock(v) ?? window.SHOP_MAX_QTY);
  const line = cart.find((l) => l.productId === productId && l.variantId === variantId);
  if (line) line.qty = Math.min(max, line.qty + qty); else cart.push({ productId, variantId, qty: Math.min(max, qty) });
  saveCart(); renderBadge(true);
  track('shop_add', { p: p.name, q: qty });
  notice = '';
  openBag();
}

// ---------- bag ----------
function openBag() {
  bagStep = 'bag';
  renderBag();
  openSheet('bag-bg', 'bag');
  requestQuote();
}
let quoteTimer;
function requestQuote() {
  clearTimeout(quoteTimer);
  const items = cart.map(({ productId, variantId, qty }) => ({ productId, variantId, qty }));
  if (!items.length) { quote = null; return renderBag(); }
  quoteKey = JSON.stringify([items, fulfilment, code]);
  quoting = true; renderBag();
  const key = quoteKey;
  quoteTimer = setTimeout(async () => {
    try {
      const q = await call('shopQuote', { items, fulfilment, code });
      if (key !== quoteKey) return;
      quote = q;   // (a rejected code's message stays until they try another)
    } catch (err) {
      if (key !== quoteKey) return;
      if (fixStock(err)) return requestQuote();
      if (code && /code/i.test(err.message || '')) { codeError = err.message; code = ''; return requestQuote(); }
      quote = null; notice = errText(err, 'We couldn’t update your bag. Check your connection and try again.');
    } finally { if (key === quoteKey) { quoting = false; renderBag(); } }
  }, 250);
}
/** Applies the server's stock details to the bag; true if anything changed. */
function fixStock(err) {
  const stock = err?.details?.stock;
  if (!Array.isArray(stock) || !stock.length) return false;
  stock.forEach((s) => {
    let left = s.available;
    cart.filter((l) => l.productId === s.productId && l.variantId === s.variantId).forEach((l) => { l.qty = Math.min(l.qty, Math.max(0, left)); left -= l.qty; });
  });
  cart = cart.filter((l) => l.qty > 0);
  saveCart();
  notice = err.message;
  return true;
}

function totalsHtml(q) {
  const row = (label, value, cls = '') => `<div class="flex justify-between ${cls}"><span>${label}</span><span>${value}</span></div>`;
  const wait = '<span class="spin dark" style="margin:0;width:14px;height:14px"></span>';
  return `<div class="space-y-1.5 text-sm text-tertiary">
    ${row('Subtotal', q ? cents(q.subtotal) : money(localSubtotal()))}
    ${q?.discount ? row(`Code ${esc(q.discount.code)}`, '−' + cents(q.discount.amount), 'text-primary font-semibold') : ''}
    ${fulfilment === 'ship' ? row('Shipping', q ? (q.shipping ? cents(q.shipping) : 'Free') : wait) : row('Pickup at the salon', 'Free')}
    ${row('Total', q && !quoting ? cents(q.total) : wait, 'text-on-background font-bold text-base pt-2 mt-1 border-t border-outline-variant/40')}
  </div>`;
}

function renderBag() {
  const el = $('bag');
  const lines = cartLines();
  const q = quoting ? null : quote;
  const head = (title, back) => `<div class="flex items-center justify-between px-6 pt-6 pb-4">
    <div class="flex items-center gap-2">${back ? `<button type="button" data-bag-step="bag" class="w-9 h-9 -ml-2 flex items-center justify-center rounded-full hover:bg-surface-container" aria-label="Back to bag">${icon('arrow_back')}</button>` : ''}
      <h2 class="font-serif text-2xl text-on-background">${title}</h2></div>
    <button type="button" data-close-bag class="w-10 h-10 flex items-center justify-center rounded-full hover:bg-surface-container" aria-label="Close">${icon('close')}</button></div>`;
  const noticeHtml = notice ? `<p class="mx-6 mb-3 text-sm bg-error-container text-on-error-container rounded-xl px-4 py-3">${esc(notice)}</p>` : '';
  if (!lines.length) {
    el.innerHTML = head('Your bag') + noticeHtml + `<div class="flex-1 flex flex-col items-center justify-center text-center px-8 pb-16">
      ${icon('shopping_bag', 'text-primary/30', '56px')}<p class="font-serif text-2xl mt-4">Your bag is empty</p>
      <button type="button" data-close-bag class="mt-6 text-primary font-bold uppercase tracking-wide text-sm">Keep shopping</button></div>`;
    return;
  }
  const shipNote = fulfilment === 'ship' && shop.freeShippingOver > 0 ? (() => {
    const left = shop.freeShippingOver - (localSubtotal() - (q?.discount ? q.discount.amount / 100 : 0));
    return left > 0 ? `Add ${money(left)} more for free shipping.` : 'You’ve got free shipping.';
  })() : '';
  if (bagStep === 'checkout') {
    const f = (id, label, type = 'text', extra = '') => `<div><label class="e-label" for="c-${id}">${label}</label><input id="c-${id}" class="e-input" type="${type}" value="${esc(customer[id])}" ${extra}></div>`;
    el.innerHTML = head('Checkout', true) + noticeHtml + `<form id="checkout-form" class="flex-1 overflow-y-auto px-6 pb-6 space-y-5" novalidate>
        <p class="text-tertiary text-sm">${fulfilment === 'ship' ? 'We’ll ship to the address below and email your receipt.' : esc(shop.pickupNote)}</p>
        ${f('name', 'Full name', 'text', 'autocomplete="name" required')}
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-5">${f('email', 'Email', 'email', 'autocomplete="email" required')}${f('phone', 'Phone', 'tel', 'autocomplete="tel" inputmode="tel" required')}</div>
        ${fulfilment === 'ship' ? `
          ${f('line1', 'Street address', 'text', 'autocomplete="address-line1" required')}
          ${f('line2', 'Apt, suite (optional)', 'text', 'autocomplete="address-line2"')}
          <div class="grid grid-cols-[1fr_5rem_7rem] gap-4">${f('city', 'City', 'text', 'autocomplete="address-level2" required')}${f('state', 'State', 'text', 'autocomplete="address-level1" maxlength="2" required')}${f('zip', 'ZIP', 'text', 'autocomplete="postal-code" inputmode="numeric" required')}</div>` : ''}
        <div class="rounded-2xl bg-surface-container-low p-4">${totalsHtml(q)}</div>
        <p id="checkout-err" class="text-sm text-error" hidden></p>
      </form>
      <div class="px-6 py-5 bg-surface-container-lowest shadow-[0_-10px_30px_-15px_rgba(0,0,0,.1)]">
        <button type="submit" form="checkout-form" id="pay-btn" class="gradient-btn w-full text-white rounded-full py-4 font-bold uppercase tracking-wide text-sm flex items-center justify-center gap-2" ${q && !quoting ? '' : 'disabled'}>
          ${icon('lock', '', '18px')} Pay ${q ? cents(q.total) : ''} securely</button>
        <p class="text-center text-xs text-tertiary/70 mt-3">You’ll pay on Square’s secure page, then come back here.</p>
      </div>`;
    return;
  }
  el.innerHTML = head(`Your bag <span class="text-tertiary/60 text-lg">(${cartCount()})</span>`) + noticeHtml + `
    <div class="flex-1 overflow-y-auto px-6 pb-4 space-y-4">
      ${lines.map((l, i) => {
        const max = l.v ? Math.min(window.SHOP_MAX_QTY, window.variantStock(l.v) ?? window.SHOP_MAX_QTY) : 0;
        return `<div class="flex gap-4">
          <div class="w-20 h-24 shrink-0 rounded-2xl overflow-hidden bg-surface-container">${l.p && window.productImage(l.p) ? `<img src="${esc(window.productImage(l.p))}" alt="" class="w-full h-full object-cover">` : ''}</div>
          <div class="flex-1 min-w-0">
            <div class="flex justify-between gap-3"><p class="font-semibold text-on-background leading-snug">${l.p ? esc(l.p.name) : 'No longer available'}</p>
              <p class="font-semibold">${l.v ? money(Number(l.v.price) * l.qty) : ''}</p></div>
            ${l.v?.name ? `<p class="text-sm text-tertiary">${esc(l.v.name)}</p>` : ''}
            <div class="flex items-center justify-between mt-2">
              ${l.v ? `<div class="qty" style="transform:scale(.9);transform-origin:left"><button type="button" data-line="${i}" data-step="-1" aria-label="Fewer">${icon('remove', '', '18px')}</button><span>${l.qty}</span><button type="button" data-line="${i}" data-step="1" aria-label="More" ${l.qty >= max ? 'disabled' : ''}>${icon('add', '', '18px')}</button></div>` : '<span></span>'}
              <button type="button" data-line="${i}" data-remove class="text-xs font-bold uppercase tracking-wide text-tertiary/70 hover:text-error">Remove</button>
            </div>
          </div>
        </div>`;
      }).join('')}
    </div>
    <div class="px-6 py-5 bg-surface-container-lowest shadow-[0_-10px_30px_-15px_rgba(0,0,0,.1)] space-y-4">
      <div class="seg2" role="group" aria-label="How you get it">
        <button type="button" data-ful="pickup" class="${fulfilment === 'pickup' ? 'on' : ''}" ${shop.pickup ? '' : 'disabled'}>${icon('storefront', '', '18px')} Pick up · free</button>
        <button type="button" data-ful="ship" class="${fulfilment === 'ship' ? 'on' : ''}" ${shop.shipping ? '' : 'disabled'}>${icon('local_shipping', '', '18px')} Ship${shop.shippingFlat ? ` · ${money(shop.shippingFlat)}` : ''}</button>
      </div>
      ${shipNote ? `<p class="text-xs text-secondary font-semibold -mt-2">${shipNote}</p>` : ''}
      <form id="code-form" class="flex items-end gap-3">
        <div class="flex-1"><label class="e-label" for="code-in">Discount code</label><input id="code-in" class="e-input uppercase" value="${esc(code)}" autocomplete="off" placeholder="Enter code"></div>
        <button type="submit" class="text-primary font-bold uppercase tracking-wide text-sm pb-3">${code ? 'Remove' : 'Apply'}</button>
      </form>
      ${codeError ? `<p class="text-sm text-error -mt-2">${esc(codeError)}</p>` : ''}
      ${totalsHtml(q)}
      <button type="button" data-bag-step="checkout" data-count="Started checkout" class="gradient-btn w-full text-white rounded-full py-4 font-bold uppercase tracking-wide text-sm" ${q && !quoting ? '' : 'disabled'}>Checkout</button>
    </div>`;
}

async function submitCheckout(form) {
  const v = (id) => (form.querySelector(`#c-${id}`)?.value || '').trim();
  ['name', 'email', 'phone', 'line1', 'line2', 'city', 'state', 'zip'].forEach((k) => { if (form.querySelector(`#c-${k}`)) customer[k] = v(k); });
  customer.state = customer.state.toUpperCase();
  store.set(CUSTOMER_KEY, customer);
  const err = $('checkout-err'), btn = $('pay-btn');
  const show = (m) => { err.textContent = m; err.hidden = false; };
  err.hidden = true;
  const digits = customer.phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!customer.name) return show('Please enter your name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return show('Please enter a valid email address.');
  if (digits.length !== 10) return show('Please enter a 10-digit phone number.');
  if (fulfilment === 'ship') {
    if (!customer.line1 || !customer.city) return show('Please enter your street address and city.');
    if (!/^[A-Z]{2}$/.test(customer.state)) return show('Please enter the 2-letter state, e.g. VA.');
    if (!/^\d{5}(-\d{4})?$/.test(customer.zip)) return show('Please enter a 5-digit ZIP code.');
  }
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span>Opening secure checkout…';
  track('shop_checkout', { n: cartCount(), f: fulfilment });
  try {
    const r = await call('shopCheckout', {
      items: cart.map(({ productId, variantId, qty }) => ({ productId, variantId, qty })),
      fulfilment, code,
      customer: { name: customer.name, email: customer.email, phone: digits },
      address: fulfilment === 'ship' ? { line1: customer.line1, line2: customer.line2, city: customer.city, state: customer.state, zip: customer.zip } : null,
      returnUrl: location.origin + location.pathname + (useEmulator ? '?emulator' : ''),
    });
    location.href = r.url;
  } catch (e) {
    if (fixStock(e)) { bagStep = 'bag'; renderBag(); return requestQuote(); }
    renderBag();
    $('checkout-err').textContent = errText(e, 'We couldn’t start the payment. Please try again.');
    $('checkout-err').hidden = false;
  }
}

// ---------- after Square: the order ----------
const params = new URLSearchParams(location.search);
async function showOrder(poll = 0) {
  const id = params.get('order'), token = params.get('t');
  const box = $('order-view');
  box.hidden = false;
  box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 text-center"><span class="spin dark"></span><span class="text-tertiary">Checking your order…</span></div>`;
  let o;
  try { o = await call('shopOrderStatus', { orderId: id, token }); }
  catch (err) { box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 text-center"><p class="font-serif text-2xl">We couldn’t find that order</p><p class="text-tertiary mt-2">If you paid, check your email for the receipt or call us on 804-536-4631.</p></div>`; return; }
  const items = o.items.map((l) => `<div class="flex justify-between gap-4 text-sm"><span class="text-tertiary">${l.qty} × ${esc(l.name)}${l.variant ? ` · ${esc(l.variant)}` : ''}</span><span>${cents(l.price * l.qty)}</span></div>`).join('');
  const summary = `<div class="rounded-2xl bg-surface-container-low p-5 text-left space-y-2 mt-6">${items}
    <div class="border-t border-outline-variant/40 pt-2 mt-2 space-y-1 text-sm">
      ${o.discount ? `<div class="flex justify-between text-primary"><span>Code ${esc(o.discount.code)}</span><span>−${cents(o.discount.amount)}</span></div>` : ''}
      ${o.fulfilment === 'ship' ? `<div class="flex justify-between"><span>Shipping</span><span>${o.shipping ? cents(o.shipping) : 'Free'}</span></div>` : ''}
      <div class="flex justify-between font-bold text-base"><span>Total</span><span>${cents(o.total)}</span></div></div></div>`;
  const paid = ['paid', 'ready', 'shipped', 'completed'].includes(o.status);
  if (paid) {
    cart = []; saveCart(); code = '';

    box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 md:p-10 text-center">
      <div class="w-16 h-16 mx-auto rounded-full bg-[#e3efe8] text-[#2f7d55] grid place-items-center">${icon('check', '', '34px')}</div>
      <p class="text-secondary font-bold tracking-[0.3em] uppercase text-xs mt-5">Order ${esc(o.ref)}</p>
      <h2 class="font-serif text-3xl md:text-4xl mt-2">Thank you, ${esc(o.firstName)}!</h2>
      <p class="text-tertiary mt-3 max-w-md mx-auto">${o.fulfilment === 'ship'
        ? `We’ll ship to ${esc(o.address.line1)}, ${esc(o.address.city)} ${esc(o.address.state)} ${esc(o.address.zip)} and email ${esc(o.email)} when it’s on its way.`
        : `${esc(o.pickupNote)}`}</p>
      ${o.status === 'ready' ? '<p class="mt-3 font-semibold text-primary">Your order is ready to pick up.</p>' : ''}
      ${summary}
    </div>`;
    track('shop_paid', { ref: o.ref, total: o.total });
    return;
  }
  if (o.status === 'cancelled') { box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 text-center"><p class="font-serif text-2xl">Order ${esc(o.ref)} was cancelled</p><p class="text-tertiary mt-2">Questions? Call us on 804-536-4631.</p></div>`; return; }
  if (params.get('sim') && !o.declined) {
    box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 md:p-10 text-center" style="box-shadow:inset 0 0 0 2px rgba(119,90,25,.35)">
      <p class="text-secondary font-bold tracking-[0.3em] uppercase text-xs">Simulated Square checkout · emulator only</p>
      <h2 class="font-serif text-3xl mt-3">Pay ${cents(o.total)}</h2>
      <p class="text-tertiary mt-2">Order ${esc(o.ref)}. In real use this is Square’s secure payment page.</p>
      ${summary}
      <div class="flex justify-center gap-3 mt-6">
        <button type="button" data-sim="decline" class="px-6 py-3 rounded-full font-bold uppercase tracking-wide text-sm text-secondary" style="box-shadow:inset 0 0 0 1.5px rgba(119,90,25,.35)">Decline</button>
        <button type="button" data-sim="approve" class="gradient-btn text-white px-8 py-3 rounded-full font-bold uppercase tracking-wide text-sm">Pay ${cents(o.total)}</button>
      </div></div>`;
    return;
  }
  if (!o.declined && poll < 5) {   // Square may take a moment to confirm
    box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 text-center"><span class="spin dark"></span><span class="text-tertiary">Confirming your payment with Square…</span></div>`;
    return setTimeout(() => showOrder(poll + 1), 2000);
  }
  box.innerHTML = `<div class="rounded-[2rem] bg-surface-container-lowest ambient-bloom p-8 md:p-10 text-center">
    <div class="w-16 h-16 mx-auto rounded-full bg-error-container text-error grid place-items-center">${icon('close', '', '34px')}</div>
    <h2 class="font-serif text-3xl mt-5">${o.declined ? 'Payment didn’t go through' : 'We haven’t received the payment yet'}</h2>
    <p class="text-tertiary mt-2">Order ${esc(o.ref)} isn’t paid. Your bag is still here, so you can try again.</p>
    <div class="flex justify-center gap-3 mt-6">
      ${o.declined ? '' : '<button type="button" data-recheck class="px-6 py-3 rounded-full font-bold uppercase tracking-wide text-sm text-secondary" style="box-shadow:inset 0 0 0 1.5px rgba(119,90,25,.35)">Check again</button>'}
      <button type="button" data-open-bag class="gradient-btn text-white px-8 py-3 rounded-full font-bold uppercase tracking-wide text-sm">Back to my bag</button>
    </div></div>`;
}

// ---------- events ----------
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, [data-open]');
  if (!t) return;
  if (t.dataset.cat) { cat = t.dataset.cat; return render(); }
  if (t.dataset.open) return openProduct(t.dataset.open);
  if (t.dataset.quick) { const p = productById(t.dataset.quick); return addToCart(p.id, p.variants[0].id, 1); }
  if (t.id === 'bag-btn' || t.hasAttribute('data-open-bag')) { notice = ''; return openBag(); }
  if (t.hasAttribute('data-close-bag')) return closeSheet('bag-bg', 'bag');
  if (t.hasAttribute('data-close-pd')) return closeSheet('pd-bg', 'pd');
  if (t.dataset.img) { pd.img = Number(t.dataset.img); return renderProduct(); }
  if (t.dataset.variant) { pd.variantId = t.dataset.variant; pd.qty = 1; return renderProduct(); }
  if (t.dataset.pdQty) { pd.qty = Math.max(1, pd.qty + Number(t.dataset.pdQty)); return renderProduct(); }
  if (t.id === 'pd-add') { closeSheet('pd-bg', 'pd'); return addToCart(pd.id, pd.variantId, pd.qty); }
  if (t.dataset.line !== undefined) {
    const line = cart[Number(t.dataset.line)];
    if (t.hasAttribute('data-remove')) cart.splice(Number(t.dataset.line), 1);
    else line.qty += Number(t.dataset.step);
    cart = cart.filter((l) => l.qty > 0);
    saveCart(); notice = '';
    return requestQuote();
  }
  if (t.dataset.ful) { fulfilment = t.dataset.ful; return requestQuote(); }
  if (t.dataset.bagStep) { bagStep = t.dataset.bagStep; notice = ''; renderBag(); return bagStep === 'checkout' && $('c-name')?.focus(); }
  if (t.dataset.sim) {
    t.disabled = true;
    await call('shopSimulatePay', { orderId: params.get('order'), token: params.get('t'), approve: t.dataset.sim === 'approve' }).catch(() => {});
    params.delete('sim');
    return showOrder();
  }
  if (t.hasAttribute('data-recheck')) return showOrder();
});
$('pd-bg').addEventListener('click', () => closeSheet('pd-bg', 'pd'));
$('bag-bg').addEventListener('click', () => closeSheet('bag-bg', 'bag'));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('pd').hidden) closeSheet('pd-bg', 'pd'); else if (!$('bag').hidden) closeSheet('bag-bg', 'bag');
});
document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'code-form') {
    codeError = '';
    code = code ? '' : $('code-in').value.trim().toUpperCase();   // Apply, or Remove once applied
    return requestQuote();
  }
  if (e.target.id === 'checkout-form') submitCheckout(e.target);
});
// Another tab changed the bag
window.addEventListener('storage', (e) => { if (e.key === CART_KEY) { cart = store.get(CART_KEY, []); renderBadge(); if (!$('bag').hidden) requestQuote(); } });

await load();
if (params.get('order')) showOrder();
