function simplifyNutrientSearchQuery(value) {
  return String(value || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .split(/\b(?:oder|or)\b/i)[0]
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function optionalNutrient(value) {
  if (value === null || value === undefined || (typeof value !== 'number' && (typeof value !== 'string' || !value.trim()))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function productName(product) {
  for (const value of [product.product_name_de, product.product_name, product.generic_name]) {
    const name = typeof value === 'string' ? value : value?.de || value?.main || value?.en;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return '';
}

function normalizeOnlineNutrientProducts(products) {
  const normalized = products.filter(product => product && typeof product === 'object')
    .map((product) => {
      const nutriments = product.nutriments || {};
      return {
        id: String(product.code || ''),
        name: productName(product),
        brand: Array.isArray(product.brands) ? product.brands.join(', ').trim() : String(product.brands || '').trim(),
        kcal: optionalNutrient(nutriments['energy-kcal_100g']),
        protein: optionalNutrient(nutriments.proteins_100g),
        carbs: optionalNutrient(nutriments.carbohydrates_100g),
        fat: optionalNutrient(nutriments.fat_100g),
        saturatedFat: optionalNutrient(nutriments['saturated-fat_100g']),
        fiber: optionalNutrient(nutriments.fiber_100g),
        sugar: optionalNutrient(nutriments.sugars_100g),
        salt: optionalNutrient(nutriments.salt_100g),
        sodium: optionalNutrient(nutriments.sodium_100g)
      };
    })
    .filter(product => product.name);
  const byProduct = new Map();
  const coverage = product => ['kcal', 'protein', 'carbs', 'fat', 'fiber', 'salt', 'sugar', 'saturatedFat']
    .filter(field => product[field] !== null).length;
  for (const product of normalized) {
    const key = JSON.stringify([product.name, product.brand]).toLocaleLowerCase('de');
    const previous = byProduct.get(key);
    if (!previous || coverage(product) > coverage(previous)) byProduct.set(key, product);
  }
  return [...byProduct.values()];
}

export { normalizeOnlineNutrientProducts, simplifyNutrientSearchQuery };
