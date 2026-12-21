import assert from 'node:assert/strict'
import pg from 'pg'
import crypto from 'node:crypto'
import sharp from 'sharp'
import { processImportJob, processNormalizationJob } from './scanner-hooks.mjs'

const { Pool } = pg
const base = process.env.BASE_URL || 'http://127.0.0.1:3000'
const db = new Pool({ connectionString: process.env.DATABASE_URL })
// CI can set an explicit catalog size for repeatable wholesale-load tests.
const TOTAL = Math.max(1, Math.min(50_000, Number(process.env.SCANNER_SCALE_TOTAL || 50_000)))
const SOURCE = 'https://catalogo-50k.fixture.example/'

async function register() {
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Escala 50k',
      email: `scanner-50k-${Date.now()}-${Math.random()}@example.test`,
      password: 'scanner1234',
      storeName: `Loja 50k ${Date.now()}`,
      whatsapp: '5511999999999', planCode: 'bronze',
    }),
  })
  assert.equal(response.status, 201)
  const body = await response.json()
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return { cookie, storeSlug: body.storeSlug }
}

async function api(path, cookie, options = {}) {
  return fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(options.headers || {}) },
  })
}

const startedAt = Date.now()
try {
  const account = await register()
  let response = await api('/api/admin/imports', account.cookie, {
    method: 'POST',
    body: JSON.stringify({ url: SOURCE }),
  })
  assert.equal(response.status, 201)
  let payload = await response.json()
  const jobId = payload.job.id
  // The publish gate correctly excludes products without locally stored media.
  // Seed one real fixture image once; sharing it does not share product identities.
  const store = await db.query('SELECT id FROM stores WHERE slug=$1 LIMIT 1', [account.storeSlug])
  assert.equal(store.rowCount, 1)
  const mediaId = crypto.randomUUID()
  const bytes = await sharp({create:{width:30,height:30,channels:3,background:'#d8bbbb'}}).png().toBuffer()
  await db.query('INSERT INTO media_assets(id,store_id,mime_type,original_name,byte_size,data) VALUES($1,$2,$3,$4,$5,$6)', [mediaId,store.rows[0].id,'image/png','scale-fixture.png',bytes.length,bytes])
  const photo = '/media/' + mediaId

  const scaleCollector = async (_url, options = {}) => {
    let count = 0
    let pages = 0
    while (count < TOTAL) {
      const size = Math.min(500, TOTAL - count)
      const batch = Array.from({ length: size }, (_, offset) => {
        const index = count + offset + 1
        return {
          source_url: `${SOURCE}produto/${index}`,
          external_id: `EXT-${index}`,
          title: `Produto Escala ${index}`,
          description: '',
          sku: `SCALE-${String(index).padStart(5, '0')}`,
          category: index % 2 ? 'Categoria A' : 'Categoria B',
          brand: '',
          images: [photo],
          variants: [],
          properties: [],
          price: 10 + (index % 1000) / 100,
          price_text: '',
          currency: 'BRL',
          availability: 'InStock',
          source: 'scale-fixture',
        }
      })
      count += size
      pages += 1
      await options.onBatch?.(batch, { candidateCount: count })
      if (pages % 10 === 0) await options.onProgress?.({ progress: Math.min(95, Math.floor((count / TOTAL) * 95)), pagesScanned: pages, candidates: count, platform: 'scale-fixture' })
    }
    return { platform: 'scale-fixture', pagesScanned: pages, candidateCount: count, candidates: [] }
  }

  const collected = await processImportJob(jobId, scaleCollector)
  assert.equal(collected.status, 'processing')
  assert.equal(collected.result_count, TOTAL, 'a coleta não pode truncar produtos em lotes')

  const normalized = await processNormalizationJob(jobId)
  assert.equal(normalized.status, 'review')
  assert.equal(normalized.normalized_count, TOTAL, 'normalização precisa processar todos os lotes')
  assert.equal(normalized.selected_count, TOTAL)
  assert.equal(normalized.duplicate_count, 0)

  const catalogResponse = await api('/api/admin/catalogs',account.cookie)
  assert.equal(catalogResponse.status,200)
  const catalogId = (await catalogResponse.json()).catalogs.find(c=>c.isDefault)?.id
  assert.ok(catalogId)
  response = await api(`/api/admin/imports/${jobId}/publish`, account.cookie, { method: 'POST', body: JSON.stringify({catalogId}) })
  payload = await response.json()
  assert.equal(response.status, 200, JSON.stringify(payload))
  assert.equal(payload.job.status, 'completed')
  assert.equal(payload.result.created, TOTAL, 'publicação em massa precisa criar todos os 50 mil produtos')
  assert.equal(payload.result.skipped_existing, 0)

  assert.equal(payload.result.skipped_no_image, 0)
  const productCount = await db.query('SELECT count(*)::int AS count, count(DISTINCT sku)::int AS unique_skus, count(*) FILTER (WHERE media_url=$2)::int AS local_photos FROM products WHERE store_id=$1', [store.rows[0].id, photo])
  assert.equal(Number(productCount.rows[0].count), TOTAL)
  assert.equal(productCount.rows[0].unique_skus, TOTAL)
  assert.equal(productCount.rows[0].local_photos, TOTAL)

  response = await api(`/api/admin/imports/${jobId}/publish`, account.cookie, { method: 'POST', body: JSON.stringify({catalogId}) })
  assert.equal(response.status, 200)
  payload = await response.json()
  assert.equal(payload.idempotent, true)
  assert.equal(payload.result.created, TOTAL)

  console.log(JSON.stringify({ products: TOTAL, elapsedMs: Date.now() - startedAt }, null, 2))
  console.log(`[scanner scale] ${TOTAL} itens, pipeline completo: ok`)
} finally {
  await db.end()
}
