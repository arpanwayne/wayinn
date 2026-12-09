// Rate Guard: searches stay in the hotel's city, and a check never saves another hotel's prices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import serpapi, { withCity, inCity } from '../src/lib/rateguard/providers/serpapi.js';

const fake = (body, seen) => async (url) => { seen?.push(new URL(url)); return { ok: true, status: 200, json: async () => body }; };

test('search adds the city once', () => {
  assert.equal(withCity('Hotel Platinum Inn', 'Ludhiana'), 'Hotel Platinum Inn, Ludhiana');
  assert.equal(withCity('Hotel Platinum Inn ludhiana', 'Ludhiana'), 'Hotel Platinum Inn ludhiana');
  assert.equal(withCity('Hotel Platinum Inn', null), 'Hotel Platinum Inn');
  assert.equal(inCity('Paldi, Ahmedabad, Gujarat', 'Ludhiana'), false);
  assert.equal(inCity('Chandigarh Rd, Ludhiana, Punjab', 'Ludhiana'), true);
  assert.equal(inCity(null, 'Ludhiana'), null);
});

test('search results in another city are flagged', async () => {
  process.env.SERPAPI_KEY = 'k';
  const seen = [];
  const out = await serpapi.search('Hotel Platinum InN', { checkIn: '2026-12-20', checkOut: '2026-12-21', city: 'Ludhiana' },
    fake({ property_token: 'AHM', name: 'Platinum inn', address: 'Bhatta, Paldi, Ahmedabad, Gujarat 380007, India' }, seen));
  assert.equal(seen[0].searchParams.get('q'), 'Hotel Platinum InN, Ludhiana');
  assert.equal(out[0].in_city, false);
});

test('a check that comes back with a hotel in another city fails instead of saving prices', async () => {
  process.env.SERPAPI_KEY = 'k';
  const body = { name: 'Platinum inn', address: 'Paldi, Ahmedabad, Gujarat', prices: [{ source: 'Agoda', rate_per_night: { extracted_lowest: 1500 } }] };
  await assert.rejects(
    serpapi.fetchOffers({ token: 'T', name: 'Hotel Platinum InN', city: 'Ludhiana', checkIn: '2026-12-20', checkOut: '2026-12-21' }, fake(body)),
    /different hotel/);
  const ok = await serpapi.fetchOffers({ token: 'T', name: 'Hotel Platinum InN', city: 'Ludhiana', checkIn: '2026-12-20', checkOut: '2026-12-21' },
    fake({ ...body, address: 'Chandigarh Road, Ludhiana, Punjab' }));
  assert.equal(ok.offers.length, 1);
  assert.equal(ok.offers[0].ota_name, 'Agoda');
});
