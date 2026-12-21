import assert from 'node:assert/strict'
import { processImportJob, processNormalizationJob } from './scanner-hooks.mjs'

const base = process.env.BASE_URL || 'http://127.0.0.1:3000'

async function register(label) {
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `Review ${label}`,
      email: `review-${label}-${Date.now()}-${Math.random()}@example.test`,
      password: 'scanner1234',
      storeName: `Loja Review ${label}`,
      whatsapp: '5511999999999', planCode: 'bronze',
    }),
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return cookie
}

async function api(path, cookie, options = {}) {
  return fetch(`${base}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(options.headers || {}) },
  })
}

const cookieA = await register('a')
let response = await api('/api/admin/imports', cookieA, {
  method: 'POST',
  body: JSON.stringify({ url: 'https://review.fixture.example/' }),
})
assert.equal(response.status, 201)
let payload = await response.json()
const jobId = payload.job.id

const fakeCollector = async () => ({
  platform: 'shopify',
  pagesScanned: 2,
  candidates: [
    {
      source_url: 'https://review.fixture.example/products/camisa',
      external_id: 'r-1',
      source_code: '360',
      source_reference: '3981',
      title: 'Camisa Linho',
      description: 'Camisa leve em linho.',
      sku: 'CL-01',
      category: 'Camisas',
      images: ['https://cdn.fixture.example/camisa.jpg'],
      properties: [{ name: 'Cor', values: ['Preto', 'Caramelo'] }],
      variants: [],
      price: 42,
      currency: 'BRL',
      source: 'fixture',
    },
    {
      source_url: 'https://review.fixture.example/products/bolsa',
      external_id: 'r-2',
      title: 'Bolsa Siena',
      description: '',
      sku: '',
      category: '',
      images: [],
      properties: [{ name: 'Color', values: ['Preto', 'Caramelo'] }],
      variants: [],
      price: null,
      currency: 'BRL',
      source: 'fixture',
    },
  ],
})

const collected = await processImportJob(jobId, fakeCollector)
assert.equal(collected.status, 'processing')
const normalized = await processNormalizationJob(jobId)
assert.equal(normalized.status, 'review')
assert.equal(normalized.normalized_count, 2)
assert.equal(normalized.selected_count, 1, 'somente produto sem alerta inicia selecionado')

response = await api(`/api/admin/imports/${jobId}/review?limit=10`, cookieA)
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.products.length, 2)
assert.equal(payload.summary.total_count, 2)
assert.equal(payload.summary.ready_count, 1)
assert.equal(payload.summary.warning_count, 1)
assert.equal(payload.summary.selected_count, 1)

const camisa = payload.products.find((item) => item.data.sku === 'CL-01')
const bolsa = payload.products.find((item) => item.data.name === 'Bolsa Siena')
assert.ok(camisa)
assert.ok(bolsa)
assert.equal(camisa.selected, true)
assert.equal(bolsa.selected, false)
assert.ok(bolsa.warnings.includes('missing_price'))

for (const query of ['360', '3981', 'r-1']) {
  const searchResponse = await api(`/api/admin/imports/${jobId}/review?limit=10&q=${query}`, cookieA)
  assert.equal(searchResponse.status, 200)
  const found = await searchResponse.json()
  assert.equal(found.pagination.total, 1, 'Pesquisa deve achar código/referência/ID original')
  assert.equal(found.products[0].id, camisa.id)
}


response = await api(`/api/admin/imports/${jobId}/review/${bolsa.id}`, cookieA, {
  method: 'PATCH',
  body: JSON.stringify({ selected: true }),
})
assert.equal(response.status, 400, 'produto sem preço não pode ser selecionado')

response = await api(`/api/admin/imports/${jobId}/review/${bolsa.id}`, cookieA, {
  method: 'PATCH',
  body: JSON.stringify({
    data: {
      name: 'Bolsa Siena Premium',
      description: 'Bolsa estruturada com alça regulável.',
      sku: 'BS-02',
      category: 'Bolsas',
      price: 48.9,
      currency: 'BRL',
      images: ['https://cdn.fixture.example/bolsa.jpg'],
      variations: [{ name: 'Color', options: ['Preto', 'Caramelo'] }],
    },
    selected: true,
  }),
})
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.product.edited, true)
assert.equal(payload.product.selected, true)
assert.equal(payload.product.data.name, 'Bolsa Siena Premium')
assert.equal(payload.product.data.price, 48.9)
assert.deepEqual(payload.product.data.variations, [{ name: 'Cor', options: ['Preto', 'Caramelo'] }])
assert.deepEqual(payload.product.warnings, [])
assert.equal(payload.summary.warning_count, 0)
assert.equal(payload.summary.selected_count, 2)
assert.equal(payload.summary.review_changed_count, 1)

response = await api(`/api/admin/imports/${jobId}/review?filter=all&q=Premium&limit=10`, cookieA)
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.pagination.total, 1)
assert.equal(payload.products[0].data.sku, 'BS-02')

response = await api(`/api/admin/imports/${jobId}/review/${camisa.id}`, cookieA, {
  method: 'PATCH',
  body: JSON.stringify({ selected: false }),
})
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.summary.selected_count, 1)
assert.equal(payload.product.edited, false, 'Marcar ou desmarcar não deve criar uma revisão manual')
assert.equal(payload.product.review_updated_at, camisa.review_updated_at)
assert.deepEqual(payload.product.data, camisa.data, 'Seleção preserva todos os dados normalizados')
assert.deepEqual(payload.product.warnings, camisa.warnings)
assert.equal(payload.product.confidence, camisa.confidence)
assert.equal(payload.summary.review_changed_count, 1, 'Somente o produto editado manualmente conta como revisão')

response = await api(`/api/admin/imports/${jobId}/review/${camisa.id}`, cookieA, {
  method: 'PATCH', body: JSON.stringify({ selected: true }),
})
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.product.edited, false)
assert.deepEqual(payload.product.data, camisa.data)
assert.equal(payload.summary.selected_count, 2)

// A previously edited product must also retain the actual edit and its timestamp.
const beforeToggle = (await (await api(`/api/admin/imports/${jobId}/review?limit=10`, cookieA)).json()).products.find(item => item.id === bolsa.id)
for (const selected of [false, true]) {
  response = await api(`/api/admin/imports/${jobId}/review/${bolsa.id}`, cookieA, {
    method: 'PATCH', body: JSON.stringify({ selected }),
  })
  assert.equal(response.status, 200)
  payload = await response.json()
  assert.equal(payload.product.selected, selected)
  assert.equal(payload.product.edited, true)
  assert.equal(payload.product.review_updated_at, beforeToggle.review_updated_at)
  assert.deepEqual(payload.product.data, beforeToggle.data)
  assert.deepEqual(payload.product.warnings, beforeToggle.warnings)
  assert.equal(payload.product.confidence, beforeToggle.confidence)
}

response = await api(`/api/admin/imports/${jobId}/review-selection`, cookieA, {
  method: 'PATCH',
  body: JSON.stringify({ action: 'ready' }),
})
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.summary.selected_count, 2, 'selecionar sem alertas inclui os dois após correção')

response = await api(`/api/admin/imports/${jobId}/review?filter=selected&limit=10`, cookieA)
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.pagination.total, 2)
assert.ok(payload.products.every((item) => item.selected))

response = await api('/api/admin/bootstrap', cookieA)
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.products.length, 0, 'Módulo 4 não pode publicar produtos no catálogo')

const cookieB = await register('b')
response = await api(`/api/admin/imports/${jobId}/review?limit=10`, cookieB)
assert.equal(response.status, 404, 'outra loja não pode abrir a revisão')
response = await api(`/api/admin/imports/${jobId}/review/${bolsa.id}`, cookieB, {
  method: 'PATCH',
  body: JSON.stringify({ selected: false }),
})
assert.equal(response.status, 404, 'outra loja não pode editar a revisão')

console.log('[scanner module 4] review persistence: ok')

// Partial Braavo imports preserve the streamed snapshot and require an
// explicit seller selection, even for rows without product-level warnings.
async function newImport(cookie, suffix) {
  const response = await api('/api/admin/imports', cookie, {
    method: 'POST', body: JSON.stringify({url:'https://'+suffix+'.fixture.example/'}),
  })
  assert.equal(response.status,201)
  return (await response.json()).job.id
}
const partialId=await newImport(cookieA,'braavo-partial')
const partialRows=(await fakeCollector()).candidates
const partialCollected=await processImportJob(partialId,async (_url,options)=>{
  await options.onBatch(partialRows)
  await options.onProgress({progress:90,pagesScanned:5,candidates:2,platform:'braavo'})
  return {platform:'braavo',complete:false,candidateCount:2,expectedProducts:3,
    categoriesDiscovered:2,categoriesScanned:2,pagesScanned:5,warnings:['Produto /p/pendente: HTTP 404']}
})
assert.equal(partialCollected.status,'processing')
assert.equal(partialCollected.result_count,2)
assert.match(partialCollected.scan_warning,/Captura parcial: 2 de 3/)
const partialNormalized=await processNormalizationJob(partialId)
assert.equal(partialNormalized.status,'review')
assert.equal(partialNormalized.normalized_count,2)
assert.equal(partialNormalized.selected_count,0)
assert.match(partialNormalized.scan_warning,/HTTP 404/)
let partialApi=await api('/api/admin/imports/'+partialId+'/review',cookieA)
assert.equal(partialApi.status,200)
let partialPayload=await partialApi.json()
assert.equal(partialPayload.products.length,2)
assert.equal(partialPayload.summary.selected_count,0)
assert.equal(partialPayload.job.scan_warning,partialNormalized.scan_warning)
const rawPayload=await (await api('/api/admin/imports/'+partialId+'/candidates',cookieA)).json()
assert.equal(rawPayload.candidates.length,2)
assert.equal(rawPayload.job.result_count,2)
assert.equal((await api('/api/admin/imports/'+partialId+'/review',cookieB)).status,404)
partialApi=await api('/api/admin/imports/'+partialId+'/review-selection',cookieA,{
  method:'PATCH',body:JSON.stringify({action:'ready'}),
})
assert.equal(partialApi.status,200)
partialPayload=await partialApi.json()
assert.equal(partialPayload.summary.selected_count,1)
assert.match(partialPayload.job.scan_warning,/Captura parcial/)

// A different adapter's incomplete scan is still rejected, and its counters
// reflect the actual stored rows instead of the old progress estimate.
const strictId=await newImport(cookieA,'strict-partial')
const strictFailed=await processImportJob(strictId,async (_url,options)=>{
  await options.onBatch(partialRows)
  await options.onProgress({progress:90,pagesScanned:5,candidates:2,platform:'gopage'})
  return {platform:'gopage',complete:false,candidateCount:2,warnings:['página indisponível']}
})
assert.equal(strictFailed.status,'failed')
assert.equal(strictFailed.result_count,0)
assert.equal((await (await api('/api/admin/imports/'+strictId+'/candidates',cookieA)).json()).candidates.length,0)
const emptyId=await newImport(cookieA,'braavo-empty')
const emptyFailed=await processImportJob(emptyId,async()=>({platform:'braavo',complete:false,candidateCount:0,expectedProducts:3,warnings:['Sem detalhes válidos']}))
assert.equal(emptyFailed.status,'failed')
assert.equal(emptyFailed.result_count,0)
const unexpectedId=await newImport(cookieA,'braavo-interrupted')
const unexpected=await processImportJob(unexpectedId,async (_url,options)=>{
  await options.onBatch(partialRows)
  await options.onProgress({progress:90,pagesScanned:5,candidates:2,platform:'braavo'})
  throw new Error('Unexpected interruption')
})
assert.equal(unexpected.status,'failed')
assert.equal(unexpected.result_count,2)
assert.equal((await (await api('/api/admin/imports/'+unexpectedId+'/candidates',cookieA)).json()).candidates.length,2)
assert.equal((await api('/api/admin/imports/'+unexpectedId+'/review',cookieA)).status,409)
console.log('[scanner module 4] partial Braavo preservation, explicit selection, strict and tenant guards: ok')
