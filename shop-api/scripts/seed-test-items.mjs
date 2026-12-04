// Creates three clearly-labelled test pieces in Square, each with a stock of one.
// Usage: SQUARE_ACCESS_TOKEN=... SQUARE_ENV=sandbox node scripts/seed-test-items.mjs
// Pass `remove` as the first argument to delete every item whose name starts with "TEST ".

const base =
  process.env.SQUARE_ENV === 'sandbox'
    ? 'https://connect.squareupsandbox.com'
    : 'https://connect.squareup.com';

async function square(path, body) {
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
      'Square-Version': '2025-01-23',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(json.errors)}`);
  return json;
}

const PIECES = [
  { key: 'mug', name: 'TEST Cobalt mug', description: 'Test piece. Deep blue glaze over speckled stoneware.', cents: 100 },
  { key: 'bowl', name: 'TEST Serving bowl', description: 'Test piece. Honey glaze that pools darker in the center.', cents: 200 },
  { key: 'vase', name: 'TEST Bud vase', description: 'Test piece. Soft celadon green, sized for a few stems.', cents: 300 },
];

const { locations } = await square('/v2/locations');
const location = locations.find(l => l.status === 'ACTIVE');
console.log(`Location: ${location.name} (${process.env.SQUARE_ENV || 'production'})`);

if (process.argv[2] === 'remove') {
  const { items = [] } = await square('/v2/catalog/search-catalog-items', { text_filter: 'TEST' });
  const ids = items.filter(i => i.item_data.name.startsWith('TEST ')).map(i => i.id);
  if (ids.length) await square('/v2/catalog/batch-delete', { object_ids: ids });
  console.log(`Removed ${ids.length} test items`);
  process.exit(0);
}

const upsert = await square('/v2/catalog/batch-upsert', {
  idempotency_key: crypto.randomUUID(),
  batches: [
    {
      objects: PIECES.map(p => ({
        type: 'ITEM',
        id: `#${p.key}`,
        item_data: {
          name: p.name,
          description: p.description,
          variations: [
            {
              type: 'ITEM_VARIATION',
              id: `#${p.key}-v`,
              item_variation_data: {
                item_id: `#${p.key}`,
                name: 'Regular',
                pricing_type: 'FIXED_PRICING',
                price_money: { amount: p.cents, currency: location.currency || 'USD' },
                track_inventory: true,
              },
            },
          ],
        },
      })),
    },
  ],
});

const variationIds = upsert.id_mappings
  .filter(m => m.client_object_id.endsWith('-v'))
  .map(m => m.object_id);

await square('/v2/inventory/changes/batch-create', {
  idempotency_key: crypto.randomUUID(),
  changes: variationIds.map(id => ({
    type: 'PHYSICAL_COUNT',
    physical_count: {
      catalog_object_id: id,
      state: 'IN_STOCK',
      location_id: location.id,
      quantity: '1',
      occurred_at: new Date().toISOString(),
    },
  })),
});

console.log(`Created ${variationIds.length} test items, stock 1 each`);
