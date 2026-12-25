import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeOnlineNutrientProducts, simplifyNutrientSearchQuery } from '../online-nutrient-search.js';

describe('Online-Nährwertsuche', () => {
  it('entfernt Rezeptqualifizierer vor der Volltextsuche', () => {
    assert.equal(simplifyNutrientSearchQuery('Weizenmehl (Typ 405 oder 550)'), 'Weizenmehl');
  });

  it('wandelt Suchtreffer in das Dashboard-Format um und behält passende Treffer', () => {
    const products = normalizeOnlineNutrientProducts([
      {
        code: '4306188420804',
        product_name_de: 'Weizenmehl Type 405',
        brands: ['Jeden Tag'],
        nutriments: { 'energy-kcal_100g': 344, proteins_100g: 10, carbohydrates_100g: 72, fat_100g: 1 }
      },
      {
        code: '4018905311233',
        product_name: 'Weizenmehl Type 405',
        brands: ['Jeden Tag'],
        nutriments: { 'energy-kcal_100g': 344 }
      },
      { code: 'missing-name', brands: ['No Name'] }
    ]);

    assert.deepEqual(products, [{
      id: '4306188420804',
      name: 'Weizenmehl Type 405',
      brand: 'Jeden Tag',
      kcal: 344,
      protein: 10,
      carbs: 72,
      fat: 1,
      saturatedFat: null,
      fiber: null,
      sugar: null,
      salt: null,
      sodium: null
    }]);
  });

  it('übernimmt zusätzliche Nährwerte und kennzeichnet fehlende Angaben als unbekannt', () => {
    const [product] = normalizeOnlineNutrientProducts([{
      product_name: 'Haferdrink',
      nutriments: {
        'energy-kcal_100g': 46, proteins_100g: 1, carbohydrates_100g: 6.7, fat_100g: 1.5,
        fiber_100g: 0.8, sugars_100g: 3.2, 'saturated-fat_100g': 0.2, salt_100g: 0.1
      }
    }]);
    assert.equal(product.fiber, 0.8);
    assert.equal(product.sugar, 3.2);
    assert.equal(product.saturatedFat, 0.2);
    assert.equal(product.salt, 0.1);
    assert.equal(product.sodium, null);
  });
});

it('unterscheidet fehlende Makros von echten Nullwerten und wählt den vollständigeren doppelten Treffer', () => {
  const [sparse, full] = normalizeOnlineNutrientProducts([
    { product_name: 'Salz', nutriments: { proteins_100g: 0 } },
    { product_name: 'Wasser', nutriments: {} },
    { product_name: 'Wasser', nutriments: { proteins_100g: 0, salt_100g: 0.01 } }
  ]);
  assert.equal(sparse.kcal, null);
  assert.equal(sparse.protein, 0);
  assert.equal(full.salt, 0.01);
});

it('liest deutsche Produktnamen aus mehrsprachigen Suchtreffern', () => {
  const [product] = normalizeOnlineNutrientProducts([{ product_name: { de: 'Kichererbsen', en: 'Chickpeas' } }]);
  assert.equal(product.name, 'Kichererbsen');
});
