import assert from 'node:assert/strict'
import { processImportJob } from './scanner-hooks.mjs'
import { collectCatalog } from './scanner-collector.mjs'

const base = process.env.BASE_URL || 'http://127.0.0.1:3000'

async function register(label) {
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `Collector ${label}`,
      email: `collector-${label}-${Date.now()}-${Math.random()}@example.test`,
      password: 'scanner1234',
      storeName: `Loja Collector ${label}`,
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
  body: JSON.stringify({ url: 'https://catalogo.fixture.example/' }),
})
assert.equal(response.status, 201)
let payload = await response.json()
const jobId = payload.job.id
assert.equal(payload.job.status, 'queued')

const fakeCollector = async (_sourceUrl, options = {}) => {
  await options.onProgress?.({ progress: 25, pagesScanned: 2, candidates: 0, platform: 'fixture' })
  await options.onProgress?.({ progress: 80, pagesScanned: 5, candidates: 2, platform: 'fixture' })
  return {
    platform: 'fixture',
    pagesScanned: 5,
    candidates: [
      {
        source_url: 'https://catalogo.fixture.example/produto/camisa',
        external_id: '101',
        title: 'Camisa Linho',
        description: 'Camisa ampla em linho.',
        sku: 'CL-01',
        category: 'Camisas',
        brand: 'Fixture',
        images: ['https://catalogo.fixture.example/camisa.jpg'],
        variants: [{ sku: 'CL-01-P', size: 'P', color: 'Preto', price: 42 }],
        properties: [{ name: 'Tamanho', values: ['P', 'M', 'G'] }],
        price: 42,
        price_text: '42.00',
        currency: 'BRL',
        availability: 'InStock',
        source: 'fixture',
      },
      {
        source_url: 'https://catalogo.fixture.example/produto/bolsa',
        external_id: '102',
        title: 'Bolsa Siena',
        description: 'Bolsa estruturada.',
        sku: 'BS-02',
        category: 'Bolsas',
        brand: 'Fixture',
        images: ['https://catalogo.fixture.example/bolsa.jpg'],
        variants: [],
        properties: [{ name: 'Cor', values: ['Preto', 'Caramelo'] }],
        price: 48.9,
        price_text: '48.90',
        currency: 'BRL',
        availability: 'InStock',
        source: 'fixture',
      },
    ],
  }
}

const processed = await processImportJob(jobId, fakeCollector)
assert.ok(processed)
assert.equal(processed.status, 'processing')
assert.equal(processed.progress, 95, 'A coleta termina em 95%; a revisão normalizada é que chega a 100%')
assert.equal(processed.result_count, 2)
assert.equal(processed.platform, 'fixture')
assert.equal(processed.pages_scanned, 5)

response = await api(`/api/admin/imports/${jobId}/candidates?limit=10`, cookieA)
assert.equal(response.status, 200)
payload = await response.json()
assert.equal(payload.candidates.length, 2)
assert.equal(payload.candidates[0].raw_data.title, 'Camisa Linho')
assert.deepEqual(payload.candidates[1].raw_data.properties[0].values, ['Preto', 'Caramelo'])

response = await api('/api/admin/imports', cookieA)
payload = await response.json()
const storedJob = payload.jobs.find((job) => job.id === jobId)
assert.equal(storedJob.status, 'processing')
assert.equal(storedJob.result_count, 2)
assert.equal(storedJob.platform, 'fixture')

const cookieB = await register('b')
response = await api(`/api/admin/imports/${jobId}/candidates?limit=10`, cookieB)
assert.equal(response.status, 404, 'outra loja não pode ler candidatos do job')

// A structured adapter returning "complete" cannot silently lose a streamed row.
response = await api('/api/admin/imports', cookieA, {
  method: 'POST',
  body: JSON.stringify({ url: 'https://catalogo.fixture.example/mismatch' }),
})
assert.equal(response.status, 201)
const mismatchJobId = (await response.json()).job.id
const mismatch = await processImportJob(mismatchJobId, async (_url, options) => {
  await options.onBatch([{ title: 'Produto capturado', source_url: 'https://catalogo.fixture.example/p/1', external_id: '1', price: 10 }])
  return { platform: 'vesti', complete: true, candidateCount: 2, candidates: [], pagesScanned: 2 }
})
assert.equal(mismatch.status, 'failed')
assert.match(mismatch.error, /2 produto\(s\) capturado\(s\), 1 gravado\(s\)/)
assert.equal(mismatch.normalized_count, 0)
assert.equal(mismatch.selected_count, 0)

// A public catalogue losing access after its first page must not become reviewable.
const forbiddenUrl = 'https://v.vesti.mobi/fixture/catalogo/forbidden-test'
response = await api('/api/admin/imports', cookieA, {
  method: 'POST',
  body: JSON.stringify({ url: forbiddenUrl }),
})
assert.equal(response.status, 201)
const deniedJobId = (await response.json()).job.id
const deniedJob = await processImportJob(deniedJobId, (url, options) => collectCatalog(url, {
  ...options,
  request: async input => {
    const target = new URL(input)
    if (target.toString() === forbiddenUrl) return {ok:true,status:200,url:input,contentType:'text/html',body:'<html>Public catalogue</html>'}
    assert.equal(target.hostname,'apivesti.vesti.mobi')
    if (target.searchParams.get('page') === '1') return {
      ok:true,status:200,url:input,contentType:'application/json',
      body:JSON.stringify({products:[{id:'one',name:'Peça pública',price:20}],meta:{current_page:1,last_page:2}}),
    }
    return {ok:false,status:403,url:input,contentType:'text/html',body:'Forbidden'}
  },
}))
assert.equal(deniedJob.status, 'failed')
assert.match(deniedJob.error, /Vesti negou o acesso na API do catálogo \(HTTP 403/)
assert.equal(deniedJob.result_count, 0, 'A parte capturada não pode virar uma importação completa')
assert.equal(deniedJob.normalized_count, 0)
assert.equal(deniedJob.selected_count, 0)

console.log('[scanner module 2] collection persistence, count integrity and 403 isolation: ok')
