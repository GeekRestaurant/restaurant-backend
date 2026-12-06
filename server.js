require('dotenv').config();

const express = require('express');
const cors = require('cors');

const app = express();

app.use(
  cors({
    origin: 'http://localhost:5173',
  })
);

app.use(express.json());

const ERP_URL = process.env.ERPNEXT_URL;
const API_KEY = process.env.ERPNEXT_API_KEY;
const API_SECRET = process.env.ERPNEXT_API_SECRET;

async function erpGet(resource, params = {}) {
  const url = new URL(`${ERP_URL}/api/resource/${resource}`);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(
      key,
      typeof value === 'string'
        ? value
        : JSON.stringify(value)
    );
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `token ${API_KEY}:${API_SECRET}`,
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`ERPNext returned HTTP ${response.status}`);
  }

  const result = await response.json();
  return result.data || [];
}

// MENU ENDPOINT
app.get('/api/menu', async (req, res) => {
  try {
    const items = await erpGet('Item', {
      fields: [
        'item_code',
        'item_name',
        'item_group',
        'disabled',
        'image',
      ],
      filters: [
        ['disabled', '=', 0],
        [
          'item_group',
          'in',
          ['Pizzas', 'Drinks', 'Sides', 'Desserts'],
        ],
      ],
      limit_page_length: 100,
    });

    const prices = await erpGet('Item Price', {
      fields: [
        'item_code',
        'price_list',
        'price_list_rate',
      ],
      filters: [
        ['price_list', '=', 'Standard Selling'],
      ],
      limit_page_length: 100,
    });

    const priceByCode = new Map();

    prices.forEach((price) => {
      priceByCode.set(
        price.item_code,
        Number(price.price_list_rate)
      );
    });

    const menu = items
      .filter((item) => priceByCode.has(item.item_code))
      .map((item) => ({
        id: item.item_code,
        name: item.item_name.trim(),
        category: item.item_group,
        price: priceByCode.get(item.item_code),
        image: item.image || null,
      }));

    res.json({ data: menu });
  } catch (error) {
    console.error('Menu request failed:', error.message);

    res.status(502).json({
      error: 'Could not retrieve menu.',
    });
  }
});

// IMAGE CHECK ENDPOINT
app.get('/api/item-image/:itemCode', async (req, res) => {
  try {
    const itemCode = req.params.itemCode;

    const item = await erpGet(
      `Item/${encodeURIComponent(itemCode)}`
    );

    res.json({
      item_code: item.item_code,
      item_name: item.item_name,
      image: item.image || null,
    });
  } catch (error) {
    console.error(
      'Item image check failed:',
      error.message
    );

    res.status(502).json({
      error: 'Could not retrieve item image.',
    });
  }
});

// ORDER CREATION ENDPOINT (NEW)
app.post('/api/orders', async (req, res) => {
  try {
    const { items, customer = 'Walk-in Customer' } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    const salesOrderItems = items.map((item) => ({
      item_code: item.item_code || item.id,
      qty: item.qty || item.quantity || 1,
      rate: item.rate || item.price,
      warehouse: process.env.ERPNEXT_WAREHOUSE || 'Stores - G3',
    }));

    const payload = {
      docstatus: 1, // Submitted status in ERPNext
      customer: customer,
      company: process.env.ERPNEXT_COMPANY || 'Grazia',
      delivery_date: new Date().toISOString().split('T')[0],
      items: salesOrderItems,
    };

    const response = await fetch(`${ERP_URL}/api/resource/Sales Order`, {
      method: 'POST',
      headers: {
        Authorization: `token ${API_KEY}:${API_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('ERPNext Order Creation Error:', data);
      return res.status(response.status).json({ error: data.exception || 'Failed to create sales order in ERPNext.' });
    }

    res.status(200).json({
      success: true,
      message: 'Order placed successfully!',
      order_id: data.data.name,
      details: data.data,
    });
  } catch (error) {
    console.error('Order creation failed:', error.message);
    res.status(500).json({
      error: 'Internal server error while creating order.',
    });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
  });
});

const port = Number(process.env.PORT) || 3001;

app.listen(port, () => {
  console.log(
    `Restaurant backend running at http://localhost:${port}`
  );
});