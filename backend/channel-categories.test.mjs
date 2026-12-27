import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LIVE_CATEGORIES, categoryKeyForChannel } from './channel-categories.mjs';

test('categorías TV: cada canal del catálogo cae en una categoría conocida', () => {
  const rows = JSON.parse(fs.readFileSync(new URL('../data/channels.json', import.meta.url), 'utf8'));
  const keys = new Set(LIVE_CATEGORIES.map(category => category.key));
  assert.ok(rows.length > 900);
  const counts = Object.create(null);
  for (const row of rows) {
    const key = categoryKeyForChannel(row.name);
    assert.ok(keys.has(key), row.name + ' → ' + key);
    counts[key] = (counts[key] || 0) + 1;
  }
  assert.ok(counts.deportes > 100, 'deportes');
  assert.ok(counts.peliculas > 100, 'películas');
  assert.ok(counts.abiertos > 100, 'abiertos');
  assert.ok(counts.otros < 60, 'los canales sin categoría deben ser pocos');
});

test('categorías TV: marcas conocidas van a su categoría', () => {
  const cases = {
    'ECDF': 'deportes',
    'ECDF FHD': 'deportes',
    'Fox Sports 1 MX': 'deportes',
    'NBA PASS 01': 'deportes',
    'CNN Español': 'noticias',
    'Todo Noticias HD': 'noticias',
    'HBO HD': 'peliculas',
    'CINEMA VIP 05 HD': 'peliculas',
    'Starz Encore Action': 'peliculas',
    'TNT SERIES HD': 'series',
    'Comedy Central HD': 'series',
    'Cartoon Network HD': 'infantil',
    'Discovery Kids HD': 'infantil',
    'Discovery Turbo HD': 'documentales',
    'Nat Geo Wild HD': 'documentales',
    'MTV 90s': 'musica',
    'Bandamax HD': 'musica',
    'ALF 24/7 HD': '24_7',
    'FRIENDS 24/7 HD': '24_7',
    'EWTN HD': 'religion',
    'Caracol FHD': 'abiertos',
    'Telemundo East HD': 'abiertos',
    'CANAL 2 NIC HD': 'abiertos'
  };
  for (const [name, expected] of Object.entries(cases)) {
    assert.equal(categoryKeyForChannel(name), expected, name);
  }
});
