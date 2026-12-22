import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCandidates, normalizeCandidate } from './scanner-normalizer.mjs'
import { mergeImportParentProducts } from './scanner-import-grouping.mjs'

test('preserves sparse combinations and zero stock', () => {
  const { normalized } = normalizeCandidate({ title: 'Camisa', external_id: 'P-1', price: 20, variants: [
    { id: '101', color: 'Azul', size: 'P', sku: 'A-1', price: 20, stock: 3, available: true },
    { id: '102', color: 'Preto', size: 'M', sku: 'A.1', price: 25, stock: 0, available: false }
  ] })
  assert.equal(normalized.variant_records.length, 2)
  assert.deepEqual(normalized.variant_records[1].selections, { Cor: 'Preto', Tamanho: 'M' })
  assert.equal(normalized.variant_records[1].stock, 0)
  assert.equal(normalized.variant_records[1].availability, false)
  assert.equal(normalized.variant_records[1].sku, 'A.1')
  assert.deepEqual(mergeImportParentProducts([normalized, normalized]).variant_records, normalized.variant_records)
})
test('same SKU does not merge different source IDs', () => {
  const base = { title: 'Camisa', sku: 'ABC', source: 'test', price: 20 }
  assert.equal(normalizeCandidates([{ ...base, external_id: 'A-1' }, { ...base, external_id: 'A.1' }]).products.length, 2)
})
