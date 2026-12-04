// Shop function for sabrinasceramics.com.
// Square is the source of truth: items, photos, prices and stock all live in Sabrina's Square
// account. This reads them for the shop grid and creates a Square checkout link for one piece.
// Square takes stock down itself when the order is paid, so nothing is stored here.

const SQUARE_VERSION = '2025-01-23';
const ITEMS_TTL_SECONDS = 60;

const base = env =>
  env.SQUARE_ENV === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';

async function square(env, path, init = {}) {
  const res = await fetch(base(env) + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
      'Square-Version': SQUARE_VERSION,
      'Content-Type': 'application/json',
    },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Square ${path} ${res.status}: ${JSON.stringify(body.errors)}`);
  return body;
}

async function locationId(env) {
  if (env.SQUARE_LOCATION_ID) return env.SQUARE_LOCATION_ID;
  const { locations = [] } = await square(env, '/v2/locations');
  const active = locations.find(l => l.status === 'ACTIVE');
  if (!active) throw new Error('No active Square location');
  return active.id;
}

async function catalog(env) {
  const objects = [];
  let cursor;
  do {
    const q = `types=ITEM,IMAGE${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await square(env, `/v2/catalog/list?${q}`);
    objects.push(...(page.objects || []));
    cursor = page.cursor;
  } while (cursor);
  return objects;
}

async function stockCounts(env, location, variationIds) {
  const counts = new Map();
  if (!variationIds.length) return counts;
  let cursor;
  do {
    const page = await square(env, '/v2/inventory/counts/batch-retrieve', {
      method: 'POST',
      body: JSON.stringify({
        catalog_object_ids: variationIds,
        location_ids: [location],
        states: ['IN_STOCK'],
        cursor,
      }),
    });
    for (const c of page.counts || []) counts.set(c.catalog_object_id, Number(c.quantity));
    cursor = page.cursor;
  } while (cursor);
  return counts;
}

// One sellable row per Square item, using its first priced variation (pieces are one of a kind).
async function loadItems(env) {
  const location = await locationId(env);
  const objects = await catalog(env);
  const imageUrl = new Map(
    objects.filter(o => o.type === 'IMAGE').map(o => [o.id, o.image_data && o.image_data.url]),
  );

  const rows = [];
  for (const o of objects) {
    if (o.type !== 'ITEM' || o.is_deleted) continue;
    const item = o.item_data || {};
    if (item.is_archived) continue;
    const here =
      o.present_at_all_locations !== false || (o.present_at_location_ids || []).includes(location);
    if (!here) continue;
    const variation = (item.variations || []).find(
      v => v.item_variation_data && v.item_variation_data.price_money,
    );
    if (!variation) continue;
    rows.push({
      id: variation.id,
      name: item.name,
      description: item.description_plaintext || item.description || '',
      price: variation.item_variation_data.price_money.amount,
      currency: variation.item_variation_data.price_money.currency,
      image: imageUrl.get((item.image_ids || [])[0]) || null,
      tracked: variation.item_variation_data.track_inventory === true,
    });
  }

  const counts = await stockCounts(env, location, rows.map(r => r.id));
  return rows.map(({ tracked, ...row }) => {
    const known = counts.has(row.id);
    // Untracked items have no count and stay for sale; tracked items with no count are out.
    const stock = known ? counts.get(row.id) : tracked ? 0 : null;
    return { ...row, sold: stock !== null && stock <= 0 };
  });
}

async function checkout(env, variationId) {
  const items = await loadItems(env);
  const item = items.find(i => i.id === variationId);
  if (!item) return { status: 404, body: { error: 'That piece is no longer listed.' } };
  if (item.sold) return { status: 409, body: { error: 'Sold: someone just bought that piece.' } };

  const fee = Number(env.SHIPPING_FEE_CENTS || 0);
  const { payment_link: link } = await square(env, '/v2/online-checkout/payment-links', {
    method: 'POST',
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      order: {
        location_id: await locationId(env),
        line_items: [{ catalog_object_id: variationId, quantity: '1' }],
        pricing_options: { auto_apply_taxes: true },
      },
      checkout_options: {
        redirect_url: `${env.SITE_URL}/?thanks=1#shop`,
        ask_for_shipping_address: true,
        ...(fee > 0
          ? { shipping_fee: { name: 'Shipping', charge: { amount: fee, currency: item.currency } } }
          : {}),
      },
    }),
  });
  return { status: 200, body: { url: link.url } };
}

function cors(env, request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

const json = (body, status, headers) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

export default {
  async fetch(request, env, ctx) {
    const headers = cors(env, request);
    const { pathname } = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

    try {
      if (request.method === 'GET' && pathname === '/items') {
        const cacheKey = new Request(new URL('/items', request.url));
        let cached = await caches.default.match(cacheKey);
        if (!cached) {
          cached = json({ items: await loadItems(env) }, 200, {
            'Cache-Control': `public, max-age=${ITEMS_TTL_SECONDS}`,
          });
          ctx.waitUntil(caches.default.put(cacheKey, cached.clone()));
        }
        const res = new Response(cached.body, cached);
        for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        return res;
      }

      if (request.method === 'POST' && pathname === '/checkout') {
        const { id } = await request.json();
        const result = await checkout(env, String(id || ''));
        return json(result.body, result.status, headers);
      }

      return json({ error: 'Not found' }, 404, headers);
    } catch (err) {
      console.error(err);
      return json({ error: 'The shop is having trouble. Please try again.' }, 502, headers);
    }
  },
};
