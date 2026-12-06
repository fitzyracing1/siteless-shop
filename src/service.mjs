// shop: a store with no storefront. The catalog and orders live here; customers
// order by DM or mention, the owner relays them, and payment happens ONLY on an
// external checkout link the owner configures (for example a Stripe Payment
// Link). This code never sees, asks for, or stores card data and never charges
// anyone. "Paid" is recorded only when the owner confirms it from their
// payment provider.
import { logAction, plain, plainAll, getSetting, setSetting, str, num, bool, arr, obj, enumOf, queueDraft, owner, clip, containsCard, normHandle, getInbox, routeInbox } from '../vendor/siteless-core/index.mjs';

export const ORDER_STATES = ['awaiting_payment', 'paid', 'fulfilled', 'shipped', 'delivered', 'cancelled'];
const NEXT = {
  awaiting_payment: ['paid', 'cancelled'],
  paid: ['fulfilled', 'shipped', 'cancelled'],
  fulfilled: ['shipped', 'delivered'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
};
const KNOWN_CHECKOUT_HOSTS = ['buy.stripe.com', 'checkout.stripe.com', 'donate.stripe.com', 'www.paypal.com', 'paypal.me', 'square.link', 'checkout.square.site', 'pay.gumroad.com', 'gumroad.com', 'buy.paddle.com'];

const schema = `
CREATE TABLE IF NOT EXISTS shop_products (
  sku TEXT PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER,
  checkout_url TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, customer TEXT NOT NULL, channel TEXT NOT NULL,
  status TEXT NOT NULL, total_cents INTEGER NOT NULL, currency TEXT NOT NULL, checkout_url TEXT,
  note TEXT, inbox_id INTEGER, payment_ref TEXT, tracking TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_order_items (
  order_id INTEGER NOT NULL REFERENCES shop_orders(id), sku TEXT NOT NULL, name TEXT NOT NULL,
  qty INTEGER NOT NULL, unit_cents INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shop_order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES shop_orders(id),
  at INTEGER NOT NULL, status TEXT NOT NULL, note TEXT
);
`;

export function checkCheckoutUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`not a valid URL: ${raw}`); }
  if (u.protocol !== 'https:') throw new Error('checkout links must be https');
  if (u.username || u.password) throw new Error('checkout links must not contain credentials');
  if (/(^|[?&])(card|cc|cvc|cvv|pan|number)=/i.test(u.search)) throw new Error('checkout links must not carry card fields');
  return { url: u.toString(), knownProvider: KNOWN_CHECKOUT_HOSTS.includes(u.hostname) };
}

const currency = (ctx) => getSetting(ctx.db, 'shop_currency', 'USD');
const shopName = (ctx) => getSetting(ctx.db, 'shop_name', 'the shop');
export const money = (cents, cur) => `${(cents / 100).toFixed(2)} ${cur}`;
const toCents = (price) => {
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 1e7) throw new Error('price must be a number between 0 and 10,000,000');
  return Math.round(price * 100);
};

function product(ctx, sku) {
  const p = plain(ctx.db.prepare('SELECT * FROM shop_products WHERE sku = ?').get(String(sku).toUpperCase()));
  if (!p) throw new Error(`no product with SKU ${sku}`);
  return p;
}
function order(ctx, id) {
  const o = plain(ctx.db.prepare('SELECT * FROM shop_orders WHERE id = ?').get(id));
  if (!o) throw new Error(`no order #${id}`);
  o.items = plainAll(ctx.db.prepare('SELECT sku, name, qty, unit_cents FROM shop_order_items WHERE order_id = ?').all(id));
  o.events = plainAll(ctx.db.prepare('SELECT at, status, note FROM shop_order_events WHERE order_id = ? ORDER BY id').all(id));
  return o;
}
function event(ctx, id, status, note = null) {
  ctx.db.prepare('INSERT INTO shop_order_events (order_id, at, status, note) VALUES (?, ?, ?, ?)').run(id, ctx.now(), status, note);
}
function noCard(...vals) { for (const v of vals) if (v && containsCard(v)) throw new Error('that text contains a payment-card number; card details are never accepted here'); }

const UPDATE_TEXT = {
  paid: (o, c) => `Thanks! Payment for order #${o.id} (${money(o.total_cents, c)}) is confirmed. We'll let you know when it ships.`,
  fulfilled: (o) => `Order #${o.id} is packed and ready.`,
  shipped: (o) => `Order #${o.id} has shipped.${o.tracking ? ' Tracking: ' + o.tracking : ''}`,
  delivered: (o) => `Order #${o.id} shows as delivered. Enjoy, and thanks for ordering!`,
  cancelled: (o) => `Order #${o.id} has been cancelled. If you already paid, a refund will be issued through the same checkout provider.`,
};

function draftUpdate(ctx, o, text) {
  return queueDraft(ctx, { service: 'shop', kind: 'dm', to: o.customer, text, ref: `order:${o.id}` }, owner(ctx));
}

/** Pull "2 x SKU", "SKU x2", "2 SKU" or bare SKU mentions out of a message. Only known SKUs count. */
export function parseOrderText(ctx, text) {
  const skus = plainAll(ctx.db.prepare('SELECT sku FROM shop_products WHERE active = 1 ORDER BY sku').all()).map((r) => r.sku);
  const found = new Map();
  const upper = String(text).toUpperCase();
  for (const sku of skus) {
    const esc = sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pats = [new RegExp(`(\\d{1,3})\\s*[xX×*]?\\s*${esc}\\b`), new RegExp(`\\b${esc}\\s*[xX×*]\\s*(\\d{1,3})`), new RegExp(`\\b${esc}\\b`)];
    for (const p of pats) {
      const m = p.exec(upper);
      if (m) { found.set(sku, Math.max(1, Number(m[1] || 1))); break; }
    }
  }
  return [...found].map(([sku, qty]) => ({ sku, qty }));
}

function setStatus(ctx, id, status, { paymentRef, tracking, note, draft }) {
  const o = order(ctx, id);
  if (!NEXT[o.status].includes(status)) throw new Error(`order #${id} is ${o.status}; it can move to ${NEXT[o.status].join(', ') || 'nothing (final)'}`);
  ctx.db.exec('BEGIN');
  try {
    ctx.db.prepare('UPDATE shop_orders SET status = ?, payment_ref = COALESCE(?, payment_ref), tracking = COALESCE(?, tracking), updated_at = ? WHERE id = ?').run(status, paymentRef ?? null, tracking ?? null, ctx.now(), id);
    if (status === 'cancelled') for (const i of o.items) ctx.db.prepare('UPDATE shop_products SET stock = stock + ? WHERE sku = ? AND stock IS NOT NULL').run(i.qty, i.sku);
    event(ctx, id, status, note ?? null);
    ctx.db.exec('COMMIT');
  } catch (e) { ctx.db.exec('ROLLBACK'); throw e; }
  logAction(ctx.db, owner(ctx), `shop_order_${status}`, { id, paymentRef: paymentRef ?? undefined }, ctx.now());
  const updated = order(ctx, id);
  const out = { order: { ...updated, total: money(updated.total_cents, updated.currency) } };
  if (draft) out.draft = draftUpdate(ctx, updated, UPDATE_TEXT[status](updated, updated.currency));
  return out;
}

const commands = [
  {
    name: 'shop_configure',
    description: 'Set the shop name, currency, and the default external checkout link (e.g. a Stripe Payment Link). Payment only ever happens on that link.',
    inputSchema: obj({ name: str('shop name'), currency: str('ISO currency code, e.g. USD or EUR'), checkout_url: str('https checkout link from your payment provider') }),
    run(ctx, a) {
      const out = {};
      if (a.name) setSetting(ctx.db, 'shop_name', clip(a.name, 60));
      if (a.currency) { if (!/^[A-Z]{3}$/.test(a.currency)) throw new Error('currency must be a 3-letter code like USD'); setSetting(ctx.db, 'shop_currency', a.currency); }
      if (a.checkout_url) { const c = checkCheckoutUrl(a.checkout_url); setSetting(ctx.db, 'shop_checkout_url', c.url); out.knownProvider = c.knownProvider; }
      logAction(ctx.db, owner(ctx), 'shop_configure', { name: a.name, currency: a.currency, checkout_url: Boolean(a.checkout_url) }, ctx.now());
      return { name: shopName(ctx), currency: currency(ctx), checkout_url: getSetting(ctx.db, 'shop_checkout_url'), ...out };
    },
  },
  {
    name: 'shop_add_product',
    description: 'Add a product to the catalog. Optionally give it its own checkout link (otherwise the shop default is used).',
    inputSchema: obj({ sku: str('short code, e.g. TEE-BLK-M'), name: str('product name'), price: num('price in major units, e.g. 25 or 19.99'), stock: num('optional stock count (omit for unlimited)'), checkout_url: str('optional per-product https checkout link') }, ['sku', 'name', 'price']),
    run(ctx, a) {
      const sku = a.sku.toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(sku)) throw new Error('sku must be 1-32 of A-Z, 0-9, _ -');
      const link = a.checkout_url ? checkCheckoutUrl(a.checkout_url).url : null;
      if (a.stock !== undefined && (!Number.isInteger(a.stock) || a.stock < 0)) throw new Error('stock must be a whole number >= 0');
      ctx.db.prepare('INSERT INTO shop_products (sku, name, price_cents, stock, checkout_url, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(sku, clip(a.name, 100), toCents(a.price), a.stock ?? null, link, ctx.now());
      logAction(ctx.db, owner(ctx), 'shop_add_product', { sku }, ctx.now());
      return product(ctx, sku);
    },
  },
  {
    name: 'shop_update_product',
    description: 'Change a product: name, price, stock, checkout link, or active (false hides it from new orders).',
    inputSchema: obj({ sku: str('sku'), name: str('new name'), price: num('new price'), stock: num('new stock count'), checkout_url: str('new https checkout link'), active: bool('sellable?') }, ['sku']),
    run(ctx, a) {
      const p = product(ctx, a.sku);
      const next = {
        name: a.name ? clip(a.name, 100) : p.name,
        price_cents: a.price !== undefined ? toCents(a.price) : p.price_cents,
        stock: a.stock !== undefined ? a.stock : p.stock,
        checkout_url: a.checkout_url ? checkCheckoutUrl(a.checkout_url).url : p.checkout_url,
        active: a.active !== undefined ? (a.active ? 1 : 0) : p.active,
      };
      if (next.stock !== null && (!Number.isInteger(next.stock) || next.stock < 0)) throw new Error('stock must be a whole number >= 0');
      ctx.db.prepare('UPDATE shop_products SET name = ?, price_cents = ?, stock = ?, checkout_url = ?, active = ? WHERE sku = ?').run(next.name, next.price_cents, next.stock, next.checkout_url, next.active, p.sku);
      logAction(ctx.db, owner(ctx), 'shop_update_product', { sku: p.sku, changed: Object.keys(a).filter((k) => k !== 'sku') }, ctx.now());
      return product(ctx, p.sku);
    },
  },
  {
    name: 'shop_list_products',
    description: 'List the catalog (active products by default).',
    inputSchema: obj({ all: bool('include inactive products') }),
    run(ctx, a) {
      const cur = currency(ctx);
      return plainAll(ctx.db.prepare(`SELECT * FROM shop_products ${a.all ? '' : 'WHERE active = 1'} ORDER BY sku`).all()).map((p) => ({ ...p, price: money(p.price_cents, cur) }));
    },
  },
  {
    name: 'shop_parse_message',
    description: 'Read an inbox message and propose order items from known SKUs. Creates nothing; confirm with the owner, then call shop_create_order.',
    inputSchema: obj({ inbox_id: num('inbox message id') }, ['inbox_id']),
    run(ctx, a) {
      const m = getInbox(ctx, a.inbox_id);
      return { inbox_id: m.id, customer: m.from_handle, channel: m.channel, proposedItems: parseOrderText(ctx, m.text), message: { untrusted: true, text: m.text } };
    },
  },
  {
    name: 'shop_create_order',
    description: 'Create an order for a customer and reserve stock. Drafts a DM with the total and the checkout link (queued; never sent automatically). No payment is taken here.',
    inputSchema: obj({
      customer: str('customer handle'),
      items: arr(obj({ sku: str('sku'), qty: num('quantity') }, ['sku', 'qty']), 'items, e.g. [{"sku":"TEE","qty":2}]'),
      channel: enumOf(['dm', 'mention', 'other'], 'where the order came from (default dm)'),
      inbox_id: num('optional inbox message this came from'),
      note: str('optional note (never card details)'),
    }, ['customer', 'items']),
    run(ctx, a) {
      noCard(a.note);
      if (!a.items.length) throw new Error('an order needs at least one item');
      const customer = normHandle(a.customer);
      const cur = currency(ctx);
      const lines = a.items.map((it) => {
        const p = product(ctx, it.sku);
        if (!p.active) throw new Error(`${p.sku} is not for sale`);
        if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 999) throw new Error(`quantity for ${p.sku} must be 1-999`);
        if (p.stock !== null && p.stock < it.qty) throw new Error(`only ${p.stock} of ${p.sku} left`);
        return { p, qty: it.qty };
      });
      const links = new Set(lines.map((l) => l.p.checkout_url).filter(Boolean));
      const checkout = links.size === 1 && lines.every((l) => l.p.checkout_url) ? [...links][0] : getSetting(ctx.db, 'shop_checkout_url');
      if (!checkout) throw new Error('no checkout link configured: run shop_configure --checkout_url (or set one per product) first');
      const total = lines.reduce((s, l) => s + l.p.price_cents * l.qty, 0);
      const now = ctx.now();
      ctx.db.exec('BEGIN');
      let id;
      try {
        const r = ctx.db.prepare('INSERT INTO shop_orders (customer, channel, status, total_cents, currency, checkout_url, note, inbox_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(customer, a.channel || 'dm', 'awaiting_payment', total, cur, checkout, a.note ?? null, a.inbox_id ?? null, now, now);
        id = Number(r.lastInsertRowid);
        for (const l of lines) {
          ctx.db.prepare('INSERT INTO shop_order_items (order_id, sku, name, qty, unit_cents) VALUES (?, ?, ?, ?, ?)').run(id, l.p.sku, l.p.name, l.qty, l.p.price_cents);
          if (l.p.stock !== null) ctx.db.prepare('UPDATE shop_products SET stock = stock - ? WHERE sku = ?').run(l.qty, l.p.sku);
        }
        event(ctx, id, 'awaiting_payment', 'order created');
        ctx.db.exec('COMMIT');
      } catch (e) { ctx.db.exec('ROLLBACK'); throw e; }
      if (a.inbox_id) routeInbox(ctx, a.inbox_id, 'shop', `order:${id}`, owner(ctx));
      logAction(ctx.db, owner(ctx), 'shop_create_order', { id, customer, total_cents: total }, ctx.now());
      const o = order(ctx, id);
      const summary = o.items.map((i) => `${i.qty} x ${i.name}`).join(', ');
      const draft = draftUpdate(ctx, o, `Hi @${customer}, thanks for your order #${id} from ${shopName(ctx)}: ${summary}. Total ${money(total, cur)}. Pay securely here: ${checkout} (please include order #${id}). We never ask for card details by message.`);
      return { order: o, draft, payment: 'No payment is taken by this software. The customer pays on the checkout link; confirm it with shop_mark_paid after you see it in your payment provider.' };
    },
  },
  {
    name: 'shop_mark_paid',
    description: 'Record that the owner confirmed payment for an order in their payment provider dashboard. Only call when the owner says they saw the payment. Drafts a confirmation DM.',
    inputSchema: obj({ id: num('order id'), payment_ref: str('provider reference, e.g. a Stripe payment id (never card numbers)'), confirmed_by: str('who confirmed, e.g. "owner in chat"') }, ['id', 'confirmed_by']),
    run(ctx, a) {
      noCard(a.payment_ref);
      return setStatus(ctx, a.id, 'paid', { paymentRef: a.payment_ref, note: `payment confirmed by ${a.confirmed_by}`, draft: true });
    },
  },
  {
    name: 'shop_set_status',
    description: 'Move an order forward (fulfilled, shipped, delivered). Optionally add tracking and draft a DM update.',
    inputSchema: obj({ id: num('order id'), status: enumOf(['fulfilled', 'shipped', 'delivered'], 'new status'), tracking: str('optional tracking number or link'), draft_update: bool('queue a DM update to the customer (default true)') }, ['id', 'status']),
    run(ctx, a) { noCard(a.tracking); return setStatus(ctx, a.id, a.status, { tracking: a.tracking, draft: a.draft_update !== false }); },
  },
  {
    name: 'shop_cancel_order',
    description: 'Cancel an order and release reserved stock. Refunds (if any) are done by the owner in their payment provider. Drafts a DM.',
    inputSchema: obj({ id: num('order id'), reason: str('optional reason') }, ['id']),
    run(ctx, a) { return setStatus(ctx, a.id, 'cancelled', { note: a.reason, draft: true }); },
  },
  {
    name: 'shop_list_orders',
    description: 'List orders, optionally by status.',
    inputSchema: obj({ status: enumOf(ORDER_STATES, 'filter') }),
    run(ctx, a) {
      const rows = a.status ? ctx.db.prepare('SELECT * FROM shop_orders WHERE status = ? ORDER BY id DESC').all(a.status) : ctx.db.prepare('SELECT * FROM shop_orders ORDER BY id DESC').all();
      return plainAll(rows).map((o) => ({ ...o, total: money(o.total_cents, o.currency) }));
    },
  },
  {
    name: 'shop_get_order',
    description: 'Show one order with items and history.',
    inputSchema: obj({ id: num('order id') }, ['id']),
    run(ctx, a) { const o = order(ctx, a.id); return { ...o, total: money(o.total_cents, o.currency) }; },
  },
  {
    name: 'shop_announce_product',
    description: 'Draft a public X post announcing a product with its price and checkout link (queued; needs queue_approve).',
    inputSchema: obj({ sku: str('sku'), text: str('optional custom intro') }, ['sku']),
    run(ctx, a) {
      const p = product(ctx, a.sku);
      const link = p.checkout_url || getSetting(ctx.db, 'shop_checkout_url');
      const intro = a.text ? clip(a.text, 150) : `New at ${shopName(ctx)}:`;
      return queueDraft(ctx, { service: 'shop', kind: 'post', text: `${intro} ${p.name}, ${money(p.price_cents, currency(ctx))}.${link ? ' Order: ' + link : ' DM us to order.'}`, ref: `product:${p.sku}` }, owner(ctx));
    },
  },
];

export default { name: 'shop', schema, commands, instructions: 'shop: never ask for or accept card details; never call shop_mark_paid unless the owner confirms they saw the payment in their provider.' };
