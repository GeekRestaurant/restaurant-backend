'use strict';

// Grazia restaurant backend: menu, orders, payment, kitchen and public display.
// ERPNext is the system of record for menu, prices and Sales Orders.
// Order numbers and payment/kitchen statuses are kept in /data/orders.json.

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------- Settings (from the .env file) ----------
const PORT = Number(process.env.PORT || 3001);
const ERP_URL = (process.env.ERPNEXT_URL || 'http://host.docker.internal:8080').replace(/\/+$/, '');
const ERP_KEY = process.env.ERPNEXT_API_KEY || '';
const ERP_SECRET = process.env.ERPNEXT_API_SECRET || '';
const COMPANY = process.env.ERPNEXT_COMPANY || 'GeeThree';
const WAREHOUSE = process.env.ERPNEXT_WAREHOUSE || 'Stores - G3';
const CUSTOMER = process.env.ERPNEXT_CUSTOMER || 'Walk-in Customer';
const PRICE_LIST = process.env.ERPNEXT_PRICE_LIST || 'Standard Selling';
const SUBMIT_ORDERS = process.env.ERPNEXT_SUBMIT_ORDERS !== 'false';
const CASHIER_KEY = process.env.CASHIER_KEY || '';
const KITCHEN_KEY = process.env.KITCHEN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || '/data';
const TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Manila';
const MENU_GROUPS = ['Pizzas', 'Drinks', 'Sides', 'Desserts'];

// ---------- Payment methods and discounts ----------
const PAYMENT_METHODS = ['CASH', 'QRPH', 'CARD'];
const METHOD_ALIASES = new Map([
  ['CASH', 'CASH'],
  ['QR', 'QRPH'], ['QR_PH', 'QRPH'], ['QRPH', 'QRPH'],
  ['CARD', 'CARD'], ['CREDIT', 'CARD'], ['DEBIT', 'CARD'], ['CREDIT_CARD', 'CARD'], ['DEBIT_CARD', 'CARD'],
]);
const VAT_RATE = 0.12;
// Menu prices are treated as VAT-inclusive unless PRICES_INCLUDE_VAT=false.
const PRICES_INCLUDE_VAT = process.env.PRICES_INCLUDE_VAT !== 'false';
const pregnantRate = Number(process.env.PREGNANT_DISCOUNT_RATE || 0.1);
const DISCOUNTS = {
  SENIOR: { label: 'Senior citizen', rate: 0.2, vat_exempt: true },
  PWD: { label: 'Person with disability', rate: 0.2, vat_exempt: true },
  // Store policy, not a legal requirement. Change it with PREGNANT_DISCOUNT_RATE (0.10 = 10%).
  PREGNANT: {
    label: 'Pregnant customer',
    rate: Number.isFinite(pregnantRate) && pregnantRate >= 0 && pregnantRate <= 1 ? pregnantRate : 0.1,
    vat_exempt: false,
  },
};

function money(n) {
  return Math.round(n * 100) / 100;
}

function normalizeMethod(value) {
  const key = String(value).trim().toUpperCase().replace(/[\s-]+/g, '_');
  return METHOD_ALIASES.get(key) || null;
}

function computeDiscount(subtotal, type) {
  if (!Object.prototype.hasOwnProperty.call(DISCOUNTS, type)) return null;
  const rule = DISCOUNTS[type];
  // Senior and PWD: take out the 12% VAT first, then 20% off. Others: a plain percentage.
  const base = rule.vat_exempt && PRICES_INCLUDE_VAT ? subtotal / (1 + VAT_RATE) : subtotal;
  const payable = money(base * (1 - rule.rate));
  return {
    type,
    label: rule.label,
    rate: rule.rate,
    vat_exempt: rule.vat_exempt,
    amount: money(subtotal - payable),
    status: 'PENDING_VERIFICATION',
  };
}

// ---------- Small helpers ----------
function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function sameKey(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function today() {
  return new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

// ---------- ERPNext client ----------
async function erp(pathname, { method = 'GET', params, body } = {}) {
  const url = new URL(ERP_URL + pathname);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `token ${ERP_KEY}:${ERP_SECRET}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!response.ok) {
    const err = new Error(`ERPNext responded ${response.status}`);
    err.status = response.status;
    err.detail = json || text.slice(0, 500);
    throw err;
  }
  return json;
}

// ---------- Menu (cached for 30 seconds) ----------
let menuCache = { at: 0, data: null };

async function loadMenu() {
  if (menuCache.data && Date.now() - menuCache.at < 30000) return menuCache.data;

  const [items, prices] = await Promise.all([
    erp('/api/resource/Item', {
      params: {
        fields: ['name', 'item_name', 'item_group', 'image'],
        filters: [['disabled', '=', 0], ['item_group', 'in', MENU_GROUPS]],
        limit_page_length: 500,
      },
    }),
    erp('/api/resource/Item Price', {
      params: {
        fields: ['item_code', 'price_list_rate'],
        filters: [['price_list', '=', PRICE_LIST]],
        limit_page_length: 1000,
      },
    }),
  ]);

  const priceOf = new Map();
  for (const p of prices.data || []) {
    if (!priceOf.has(p.item_code)) priceOf.set(p.item_code, Number(p.price_list_rate));
  }

  const menu = (items.data || [])
    .filter(i => priceOf.has(i.name))
    .map(i => ({
      id: i.name,
      name: String(i.item_name || i.name).trim(),
      category: i.item_group,
      price: priceOf.get(i.name),
      image: i.image || null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  menuCache = { at: Date.now(), data: menu };
  return menu;
}

// ---------- Order storage (JSON file) ----------
const STORE_FILE = path.join(DATA_DIR, 'orders.json');

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch {
    return { counter: 1000, orders: {} };
  }
}

const store = readStore();

function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STORE_FILE);
}

function log(order, by, action) {
  const at = new Date().toISOString();
  order.history.push({ at, by, action });
  order.updated_at = at;
}

// ---------- Views ----------
function displayColumn(o) {
  if (o.fulfillment_status === 'COMPLETED' || o.fulfillment_status === 'CANCELLED') return null;
  if (o.payment_status === 'PENDING') return 'PAYMENT';
  if (o.payment_status === 'PAID' && o.fulfillment_status === 'READY') return 'READY';
  if (o.payment_status === 'PAID') return 'PREPARING';
  return null;
}

function publicView(o) {
  return {
    order_no: o.order_no,
    service_type: o.service_type || 'DINE_IN',
    payment_status: o.payment_status,
    fulfillment_status: o.fulfillment_status,
    display_column: displayColumn(o),
    items: o.items,
    subtotal: o.subtotal === undefined ? o.total : o.subtotal,
    discount: o.discount
      ? { type: o.discount.type, label: o.discount.label, rate: o.discount.rate, amount: o.discount.amount, status: o.discount.status }
      : null,
    total: o.total,
    payment_method: o.payment ? o.payment.method : o.payment_method_pref || null,
    payment: o.payment
      ? { method: o.payment.method, amount_received: o.payment.amount_received, change: o.payment.change, paid_at: o.payment.paid_at }
      : null,
    created_at: o.created_at,
  };
}

function kitchenView(o) {
  return {
    order_no: o.order_no,
    service_type: o.service_type || 'DINE_IN',
    fulfillment_status: o.fulfillment_status,
    items: o.items.map(i => ({ name: i.name, quantity: i.quantity })),
    created_at: o.created_at,
  };
}

// ---------- Auth ----------
function requireRole(...roles) {
  return (req, res, next) => {
    const key = req.get('X-Staff-Key') || '';
    let role = null;
    if (sameKey(key, CASHIER_KEY)) role = 'cashier';
    else if (sameKey(key, KITCHEN_KEY)) role = 'kitchen';
    if (!role) return fail(res, 401, 'UNAUTHORIZED', 'A valid X-Staff-Key header is required.');
    if (!roles.includes(role)) return fail(res, 403, 'FORBIDDEN', 'This role cannot perform this action.');
    req.role = role;
    req.actor = `${role}:${String(req.get('X-Staff-Name') || 'unknown').slice(0, 40)}`;
    next();
  };
}

function findOrder(req, res) {
  const order = store.orders[String(req.params.order_no).toUpperCase()];
  if (!order) {
    fail(res, 404, 'ORDER_NOT_FOUND', 'No order with that number.');
    return null;
  }
  return order;
}

// ---------- App ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const health = (req, res) => res.json({ status: 'ok' });
app.get('/health', health);
app.get('/api/v1/health', health);

// Menu
const menuHandler = wrap(async (req, res) => {
  res.json({ data: await loadMenu() });
});
app.get('/api/v1/menu', menuHandler);
app.get('/api/menu', menuHandler);

// Create order (kiosk or cashier-assisted)
app.post('/api/v1/orders', wrap(async (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    return fail(res, 400, 'EMPTY_CART', 'Send between 1 and 50 items.');
  }

  const wanted = new Map();
  for (const line of body.items) {
    const id = line && typeof line.id === 'string' ? line.id : '';
    const quantity = line ? Number(line.quantity) : NaN;
    if (!id || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return fail(res, 400, 'INVALID_ITEM', 'Each item needs an id and a whole quantity from 1 to 20.');
    }
    wanted.set(id, (wanted.get(id) || 0) + quantity);
  }

  const menu = await loadMenu();
  const items = [];
  for (const [id, quantity] of wanted) {
    const found = menu.find(m => m.id === id);
    if (!found) return fail(res, 400, 'UNKNOWN_ITEM', `"${id}" is not on the menu.`);
    items.push({
      id,
      name: found.name,
      quantity,
      unit_price: found.price,
      line_total: Math.round(found.price * quantity * 100) / 100,
    });
  }
  const subtotal = money(items.reduce((s, i) => s + i.line_total, 0));
  const paymentMethod = body.payment_method === undefined ? 'CASH' : normalizeMethod(body.payment_method);
  if (!paymentMethod) {
    return fail(res, 400, 'INVALID_PAYMENT_METHOD', 'Payment method must be ' + PAYMENT_METHODS.join(', ') + '.');
  }
  const discountType =
    body.discount_type === undefined || body.discount_type === null || body.discount_type === ''
      ? 'NONE'
      : String(body.discount_type).toUpperCase();
  const discount = discountType === 'NONE' ? null : computeDiscount(subtotal, discountType);
  if (discountType !== 'NONE' && !discount) {
    return fail(res, 400, 'INVALID_DISCOUNT_TYPE', 'Discount type must be NONE, SENIOR, PWD or PREGNANT.');
  }
  const total = money(subtotal - (discount ? discount.amount : 0));
  const source = body.source === 'cashier' ? 'cashier' : 'kiosk';
  const serviceType =
    body.service_type === undefined || body.service_type === null || body.service_type === ''
      ? 'DINE_IN'
      : String(body.service_type).toUpperCase().replace(/[ -]/g, '_');
  if (serviceType !== 'DINE_IN' && serviceType !== 'TAKE_OUT') {
    return fail(res, 400, 'INVALID_SERVICE_TYPE', 'Service type must be DINE_IN or TAKE_OUT.');
  }

  // Reserve the public order number first so two orders never share one.
  store.counter += 1;
  const order_no = `A${store.counter}`;
  saveStore();

  let salesOrder;
  try {
    const result = await erp('/api/resource/Sales Order', {
      method: 'POST',
      body: {
        customer: CUSTOMER,
        company: COMPANY,
        order_type: 'Sales',
        transaction_date: today(),
        delivery_date: today(),
        po_no: order_no,
        selling_price_list: PRICE_LIST,
        set_warehouse: WAREHOUSE,
        items: items.map(i => ({
          item_code: i.id,
          qty: i.quantity,
          rate: i.unit_price,
          warehouse: WAREHOUSE,
          delivery_date: today(),
        })),
        ...(SUBMIT_ORDERS ? { docstatus: 1 } : {}),
      },
    });
    salesOrder = result && result.data && result.data.name;
  } catch (err) {
    console.error('ERPNext rejected the order', order_no, err.status, JSON.stringify(err.detail));
    return fail(res, 502, 'ERP_ORDER_FAILED', 'The order could not be recorded. Please ask the cashier for help.');
  }

  const now = new Date().toISOString();
  const order = {
    order_no,
    source,
    service_type: serviceType,
    payment_status: 'PENDING',
    fulfillment_status: 'RECEIVED',
    items,
    subtotal,
    discount,
    payment_method_pref: paymentMethod,
    total,
    erpnext_sales_order: salesOrder || null,
    payment: null,
    created_at: now,
    updated_at: now,
    history: [{ at: now, by: source, action: 'ORDER_CREATED' }],
  };
  store.orders[order_no] = order;
  saveStore();
  res.status(201).json({ data: publicView(order) });
}));

// List orders (cashier)
app.get('/api/v1/orders', requireRole('cashier'), (req, res) => {
  const { payment_status, fulfillment_status } = req.query;
  const list = Object.values(store.orders)
    .filter(o => !payment_status || o.payment_status === String(payment_status).toUpperCase())
    .filter(o => !fulfillment_status || o.fulfillment_status === String(fulfillment_status).toUpperCase())
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  res.json({ data: list });
});

// One order (public: status only, no private customer data exists)
app.get('/api/v1/orders/:order_no', (req, res) => {
  const order = findOrder(req, res);
  if (order) res.json({ data: publicView(order) });
});

// Record payment (cashier). Becomes PAID only after it is saved successfully.
const payHandler = wrap(async (req, res) => {
  const order = findOrder(req, res);
  if (!order) return;
  if (order.payment_status === 'PAID') return fail(res, 409, 'ALREADY_PAID', 'This order is already paid.');
  if (order.payment_status !== 'PENDING') return fail(res, 409, 'NOT_PAYABLE', 'This order cannot be paid.');

  const body = req.body || {};
  const method = body.method === undefined ? order.payment_method_pref || 'CASH' : normalizeMethod(body.method);
  if (!method) {
    return fail(res, 400, 'INVALID_PAYMENT_METHOD', 'Payment method must be ' + PAYMENT_METHODS.join(', ') + '.');
  }
  const reference =
    body.reference === undefined || body.reference === null ? null : String(body.reference).trim().slice(0, 40) || null;

  // A discount claimed at the kiosk only counts after the cashier has checked the customer's ID.
  const claim = order.discount && order.discount.status === 'PENDING_VERIFICATION' ? order.discount : null;
  const subtotal = order.subtotal === undefined ? order.total : order.subtotal;
  let amountDue = order.total;
  if (claim) {
    if (typeof body.discount_verified !== 'boolean') {
      return fail(res, 409, 'DISCOUNT_VERIFICATION_REQUIRED', 'Check the customer ID, then send discount_verified as true or false.');
    }
    if (!body.discount_verified) amountDue = subtotal;
  }

  const received = body.amount_received === undefined ? amountDue : Number(body.amount_received);
  if (!Number.isFinite(received) || received < amountDue) {
    return fail(res, 400, 'INSUFFICIENT_PAYMENT', `Amount received must be at least ${amountDue}.`);
  }
  if (method !== 'CASH' && money(received) !== money(amountDue)) {
    return fail(res, 400, 'EXACT_AMOUNT_REQUIRED', 'QRPH and card payments must be for the exact amount.');
  }

  const now = new Date().toISOString();
  if (claim) {
    if (body.discount_verified) {
      claim.status = 'VERIFIED';
      const idText = String(body.discount_id_number || '').replace(/[^A-Za-z0-9]/g, '');
      claim.id_last4 = idText ? idText.slice(-4) : null;
    } else {
      claim.status = 'REJECTED';
      order.total = subtotal;
    }
    claim.checked_by = req.actor;
  }
  order.payment = {
    method,
    reference,
    subtotal,
    discount_amount: order.discount && order.discount.status === 'VERIFIED' ? order.discount.amount : 0,
    amount_due: order.total,
    amount_received: received,
    change: money(received - order.total),
    paid_at: now,
    cashier: req.actor,
  };
  order.payment_status = 'PAID';
  log(order, req.actor, 'PAYMENT_RECORDED');
  saveStore();

  // Audit note on the ERPNext Sales Order (best effort: payment already succeeded).
  if (order.erpnext_sales_order) {
    try {
      await erp('/api/resource/Comment', {
        method: 'POST',
        body: {
          comment_type: 'Info',
          reference_doctype: 'Sales Order',
          reference_name: order.erpnext_sales_order,
          content:
            `Order ${order.order_no} paid (${method}) ${order.total} by ${req.actor}` +
            (order.discount
              ? `; discount ${order.discount.type} ${order.discount.status}` +
                (order.discount.status === 'VERIFIED' ? ` -${order.discount.amount}` : '')
              : '') +
            (reference ? `; ref ${reference}` : ''),
        },
      });
    } catch (err) {
      console.error('Could not add payment note in ERPNext', order.order_no, err.status);
    }
  }
  res.json({ data: publicView(order) });
});
app.post('/api/v1/orders/:order_no/payment', requireRole('cashier'), payHandler);
app.patch('/api/v1/orders/:order_no/payment', requireRole('cashier'), payHandler);

// Kitchen steps
function step(name, from, to, roles) {
  const handler = (req, res) => {
    const order = findOrder(req, res);
    if (!order) return;
    if (order.payment_status !== 'PAID') {
      return fail(res, 409, 'NOT_PAID', 'Unpaid orders cannot enter the kitchen.');
    }
    if (order.fulfillment_status !== from) {
      return fail(res, 409, 'WRONG_STATE', `Order is ${order.fulfillment_status}; expected ${from}.`);
    }
    order.fulfillment_status = to;
    log(order, req.actor, name);
    saveStore();
    res.json({ data: publicView(order) });
  };
  const url = `/api/v1/orders/:order_no/${name.toLowerCase()}`;
  app.post(url, requireRole(...roles), handler);
  app.patch(url, requireRole(...roles), handler);
}
step('PREPARING', 'RECEIVED', 'PREPARING', ['kitchen', 'cashier']);
step('READY', 'PREPARING', 'READY', ['kitchen', 'cashier']);
step('COMPLETE', 'READY', 'COMPLETED', ['kitchen', 'cashier']);

// Cancel (cashier)
app.post('/api/v1/orders/:order_no/cancel', requireRole('cashier'), (req, res) => {
  const order = findOrder(req, res);
  if (!order) return;
  if (order.fulfillment_status === 'COMPLETED' || order.fulfillment_status === 'CANCELLED') {
    return fail(res, 409, 'WRONG_STATE', `Order is already ${order.fulfillment_status}.`);
  }
  order.was_paid = order.payment_status === 'PAID';
  order.payment_status = 'CANCELLED';
  order.fulfillment_status = 'CANCELLED';
  log(order, req.actor, 'CANCELLED');
  saveStore();
  res.json({ data: publicView(order) });
});

// Kitchen queue: paid orders only, oldest first, no prices.
app.get('/api/v1/kitchen/orders', requireRole('kitchen', 'cashier'), (req, res) => {
  const list = Object.values(store.orders)
    .filter(o => o.payment_status === 'PAID' && ['RECEIVED', 'PREPARING', 'READY'].includes(o.fulfillment_status))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(kitchenView);
  res.json({ data: list });
});

// Public TV display: order numbers and columns only.
app.get('/api/v1/display/orders', (req, res) => {
  const data = Object.values(store.orders)
    .map(o => ({ order_no: o.order_no, column: displayColumn(o), created_at: o.created_at }))
    .filter(o => o.column)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(({ order_no, column }) => ({ order_no, column }));
  res.json({ data, updated_at: new Date().toISOString() });
});

// ---------- Errors ----------
app.use((req, res) => fail(res, 404, 'NOT_FOUND', 'No such endpoint.'));

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return fail(res, 400, 'BAD_JSON', 'The request body is not valid JSON.');
  }
  console.error('Unexpected error:', err && err.message, err && err.detail ? JSON.stringify(err.detail) : '');
  fail(res, 502, 'UPSTREAM_ERROR', 'The restaurant system could not complete that request.');
});

app.listen(PORT, () => {
  console.log(`Grazia backend listening on port ${PORT} (ERPNext: ${ERP_URL}, company: ${COMPANY})`);
});