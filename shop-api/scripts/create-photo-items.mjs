// Creates one Square item per single-piece photo, with the photo attached and a stock of one.
// Usage: SQUARE_ACCESS_TOKEN=... [SQUARE_ENV=sandbox] node scripts/create-photo-items.mjs <photo-dir>
// Skips any item whose name already exists, so it is safe to run twice.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const base =
  process.env.SQUARE_ENV === 'sandbox'
    ? 'https://connect.squareupsandbox.com'
    : 'https://connect.squareup.com';
const auth = {
  Authorization: `Bearer ${process.env.SQUARE_ACCESS_TOKEN}`,
  'Square-Version': '2025-01-23',
};

async function square(pathname, body) {
  const res = await fetch(base + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${pathname} ${res.status}: ${JSON.stringify(json.errors)}`);
  return json;
}

// Prices are stand-ins until Sabrina sets her own.
const PIECES = [
  {
    photo: 'p0022.jpg',
    name: 'Bronze wall pocket',
    description: 'A hanging wall vase in a dark bronze glaze, shaped to hold dried stems or greenery.',
    cents: 4800,
  },
  {
    photo: 'p0040.jpg',
    name: 'Rose trellis vase',
    description: 'A wide vase with hand-built clay roses and a raised trellis pattern under a soft oatmeal glaze.',
    cents: 6800,
  },
  {
    photo: 'p0021.jpg',
    name: 'Holly cake stand',
    description: 'A ruffled pedestal stand in creamy white with a sprig of hand-sculpted holly on the rim.',
    cents: 7200,
  },
];

const photoDir = process.argv[2];
const { locations } = await square('/v2/locations');
const location = locations.find(l => l.status === 'ACTIVE');
console.log(`Location: ${location.name} (${process.env.SQUARE_ENV || 'production'})`);

for (const piece of PIECES) {
  const found = await square('/v2/catalog/search-catalog-items', { text_filter: piece.name });
  if ((found.items || []).some(i => i.item_data.name === piece.name)) {
    console.log(`exists, skipped: ${piece.name}`);
    continue;
  }

  const upsert = await square('/v2/catalog/object', {
    idempotency_key: crypto.randomUUID(),
    object: {
      type: 'ITEM',
      id: '#item',
      item_data: {
        name: piece.name,
        description: piece.description,
        variations: [
          {
            type: 'ITEM_VARIATION',
            id: '#variation',
            item_variation_data: {
              item_id: '#item',
              name: 'Regular',
              pricing_type: 'FIXED_PRICING',
              price_money: { amount: piece.cents, currency: location.currency },
              track_inventory: true,
            },
          },
        ],
      },
    },
  });
  const itemId = upsert.catalog_object.id;
  const variationId = upsert.catalog_object.item_data.variations[0].id;

  await square('/v2/inventory/changes/batch-create', {
    idempotency_key: crypto.randomUUID(),
    changes: [
      {
        type: 'PHYSICAL_COUNT',
        physical_count: {
          catalog_object_id: variationId,
          state: 'IN_STOCK',
          location_id: location.id,
          quantity: '1',
          occurred_at: new Date().toISOString(),
        },
      },
    ],
  });

  const form = new FormData();
  form.append(
    'request',
    new Blob(
      [
        JSON.stringify({
          idempotency_key: crypto.randomUUID(),
          object_id: itemId,
          is_primary: true,
          image: { type: 'IMAGE', id: '#image', image_data: { name: piece.name, caption: piece.name } },
        }),
      ],
      { type: 'application/json' },
    ),
  );
  form.append(
    'image_file',
    new Blob([await readFile(path.join(photoDir, piece.photo))], { type: 'image/jpeg' }),
    piece.photo,
  );
  const img = await fetch(base + '/v2/catalog/images', { method: 'POST', headers: auth, body: form });
  const imgJson = await img.json();
  if (!img.ok) throw new Error(`image ${piece.name} ${img.status}: ${JSON.stringify(imgJson.errors)}`);

  console.log(`created: ${piece.name} (stock 1, photo attached)`);
}
