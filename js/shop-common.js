// Shop helpers shared by shop.html, admin.html (Shop tab) and kiosk.html (merch on the bill).
//
// Firestore products/{id} = {
//   name, description, category, active (on sale), order,
//   images: [{ url, path }],                  // Firebase Storage: products/{id}/…
//   variants: [{ id, name, price, stock }],   // one with name '' for a product without options;
// }                                           // stock: whole number, or null = not tracked
// Prices are re-checked on the server (functions/shop.js) at checkout.

// Until admin → Shop → Settings is saved (settings/shop). Same as DEFAULT_SHOP in functions/shop.js.
window.DEFAULT_SHOP = {
  website: true,            // shop.html and the Shop links on the website
  kiosk: true,              // "Add products" on the kiosk bill
  pickup: true,
  shipping: true,
  shippingFlat: 6,          // $ per order
  freeShippingOver: 50,     // $ after discounts; 0 = never free
  pickupNote: 'Pick up at the salon during opening hours. We’ll let you know when your order is ready.',
};
window.normalizeShop = (s) => {
  const d = window.DEFAULT_SHOP, v = { ...d, ...(s || {}) };
  return {
    website: v.website !== false, kiosk: v.kiosk !== false,
    pickup: v.pickup !== false, shipping: v.shipping !== false,
    shippingFlat: Math.max(0, Number(v.shippingFlat) || 0),
    freeShippingOver: Math.max(0, Number(v.freeShippingOver) || 0),
    pickupNote: String(v.pickupNote || ''),
  };
};

window.SHOP_MAX_QTY = 20;

/** Whole-dollar or 2-decimal price, e.g. $12 or $12.50. */
window.shopMoney = (n) => { n = Math.round((Number(n) || 0) * 100) / 100; return '$' + (Number.isInteger(n) ? n : n.toFixed(2)); };
/** Same for cents. */
window.shopCents = (c) => window.shopMoney((c || 0) / 100);

/** null = not tracked (always available). */
window.variantStock = (v) => (Number.isInteger(v?.stock) ? v.stock : null);
window.variantInStock = (v) => window.variantStock(v) === null || window.variantStock(v) > 0;
window.productInStock = (p) => (p?.variants || []).some(window.variantInStock);
/** A product with a single unnamed variant has no options to choose. */
window.productHasOptions = (p) => (p?.variants || []).length > 1 || !!(p?.variants?.[0]?.name);
/** { min, max } price over the variants still on sale (all variants if none are). */
window.productPriceRange = (p) => {
  const vs = (p?.variants || []).filter(window.variantInStock);
  const prices = (vs.length ? vs : p?.variants || []).map((v) => Number(v.price) || 0);
  return { min: Math.min(...prices), max: Math.max(...prices) };
};
window.productPriceLabel = (p) => {
  const { min, max } = window.productPriceRange(p);
  return min === max ? window.shopMoney(min) : 'From ' + window.shopMoney(min);
};
/** Units in stock across variants, or null if none of them is tracked. */
window.productStockTotal = (p) => {
  const tracked = (p?.variants || []).map(window.variantStock).filter((n) => n !== null);
  return tracked.length ? tracked.reduce((t, n) => t + n, 0) : null;
};
window.productImage = (p) => p?.images?.[0]?.url || '';

// Example products for a new shop (admin → Shop → Products → "Start with example products").
// Pictures are drawings in images/shop/; replace them with real photos, and edit prices, stock and
// wording to match what's on the shelf.
window.EXAMPLE_PRODUCTS = [
  { name: 'Filigree Jhumka Earrings', category: 'Earrings', badge: 'Made in Nepal', image: 'filigree-jhumka.svg',
    description: 'Bell-shaped jhumkas with fine filigree and beaded trim, handmade by artisans in Patan, Nepal. Light enough for every day.',
    variants: [{ name: 'Silver', price: 45, stock: 3 }, { name: 'Gold-plated', price: 52, stock: 2 }] },
  { name: 'Turquoise Silver Ring', category: 'Rings', badge: 'Made in Nepal', image: 'turquoise-ring.svg',
    description: 'A turquoise stone in a beaded silver setting, handmade in Kathmandu. Each stone has its own markings.',
    variants: [{ name: 'Size 6', price: 38, stock: 2 }, { name: 'Size 7', price: 38, stock: 3 }, { name: 'Size 8', price: 38, stock: 1 }] },
  { name: 'Gold Hoop Earrings', category: 'Earrings', badge: 'Bestseller', image: 'gold-hoops.svg',
    description: 'Polished everyday hoops with a secure hinged clasp.',
    variants: [{ name: 'Small', price: 24, stock: 6 }, { name: 'Medium', price: 28, stock: 4 }, { name: 'Large', price: 32, stock: 2 }] },
  { name: 'Coral & Silver Ring', category: 'Rings', badge: 'Made in Nepal', image: 'coral-ring.svg',
    description: 'A round coral stone framed in silver dots, made by silversmiths in Nepal.',
    variants: [{ name: 'Size 6', price: 42, stock: 1 }, { name: 'Size 7', price: 42, stock: 2 }] },
  { name: 'Pearl Stud Earrings', category: 'Earrings', badge: '', image: 'pearl-studs.svg',
    description: 'Freshwater pearl studs on gold-tone posts. A gift that suits everyone.',
    variants: [{ name: '', price: 22, stock: 8 }] },
  { name: 'Stacking Band Set', category: 'Rings', badge: 'New', image: 'stacking-rings.svg',
    description: 'Three slim bands in gold, silver and rose tones to wear together or apart.',
    variants: [{ name: 'Size 6', price: 16, stock: null }, { name: 'Size 7', price: 16, stock: null }, { name: 'Size 8', price: 16, stock: null }] },
  { name: 'Moonstone Drop Earrings', category: 'Earrings', badge: '', image: 'moonstone-drops.svg',
    description: 'Teardrop moonstones on silver hooks that catch the light.',
    variants: [{ name: '', price: 34, stock: 4 }] },
  { name: 'Rudraksha Mala Bracelet', category: 'Bracelets', badge: 'Made in Nepal', image: 'rudraksha-mala.svg',
    description: 'Rudraksha seed beads on a stretch cord with a silk tassel, strung in Nepal.',
    variants: [{ name: '', price: 24, stock: 10 }] },
];
