import assert from 'node:assert/strict'
import { load } from 'cheerio'
import { collectCatalog, safeRequest } from '../server/scanner-collector.mjs'
import { normalizeCandidates } from '../server/scanner-normalizer.mjs'
import { requireCompleteCatalog } from '../server/scanner-import-completeness.mjs'

// Read-only live regression: independently audit the two sections of the
// actual incident. Catalog contents can change, so verify the current visible
// model URLs, not a hard-coded number from one day.
const origin='https://www.swmoda.com.br'
async function visibleModels(path){
  const result=await safeRequest(origin+path)
  assert.ok(result.ok,'source listing must be available: '+path)
  const $=load(result.body)
  return new Set($('a.tail-listagem-prod-link[href], a.ev-listagem-prod-link[href], .js-produto-card a[href], .tail-listagem-prod-item a[href], .ev-listagem-prod-item a[href]').toArray().map(node=>{
    try {
      const url=new URL($(node).attr('href'),result.url)
      if(url.origin!==origin||!/^\/p\/[^/]+\/?$/i.test(url.pathname))return ''
      return url.pathname.replace(/\/+$/,'')
    }catch{return ''}
  }).filter(Boolean))
}
const primary=await visibleModels('/cat/42/todos-os-produtos')
const sale=await visibleModels('/cat/39/sale')
const saleOnly=[...sale].filter(path=>!primary.has(path))
assert.ok(primary.size>0&&sale.size>0,'the two source sections must be readable')
const result=await collectCatalog(origin+'/',{strictPlatformAdapters:true})
console.log('BRAAVO_LIVE_DISCOVERY',JSON.stringify({
  platform:result.platform,complete:result.complete,expected:result.expectedProducts,captured:result.candidateCount,
  categories:result.categoriesDiscovered,verifiedCategories:result.categoriesScanned,pages:result.pagesScanned,warnings:result.warnings,
  primaryFirstPage:primary.size,sale:sale.size,saleOutsidePrimaryFirstPage:saleOnly.length,
}))
assert.equal(result.platform,'braavo')
requireCompleteCatalog(result)
assert.equal(result.candidateCount,result.expectedProducts)
assert.ok(result.categoriesScanned>1)
const captured=new Set(result.candidates.map(x=>new URL(x.source_url).pathname.replace(/\/+$/,'')))
for(const path of [...primary,...sale])assert.ok(captured.has(path),'missing visible model: '+path)
const normalized=normalizeCandidates(result.candidates)
assert.equal(normalized.products.length,result.candidateCount,'normalization must preserve all distinct model identities')
const luiza=result.candidates.find(x=>x.source_url.endsWith('/p/blusaluizadecotev'))
if(sale.has('/p/blusaluizadecotev')){
  assert.ok(luiza,'the exact incident product must be collected')
  assert.equal(luiza.source_code,'360','source product code')
  assert.ok(luiza.source_reference==='3981'||luiza.sku==='3981','source commercial reference')
  assert.ok(luiza.images.length>0);assert.ok(luiza.variants.length>0)
}
const skuCounts=new Map()
for(const item of result.candidates){const sku=String(item.sku||'').trim().toLowerCase();if(sku)skuCounts.set(sku,(skuCounts.get(sku)||0)+1)}
console.log('BRAAVO_LIVE_VALIDATED',JSON.stringify({models:captured.size,normalized:normalized.products.length,
  withImage:result.candidates.filter(x=>x.images?.length).length,withVariations:result.candidates.filter(x=>x.variants?.length).length,
  duplicateSkuGroups:[...skuCounts.values()].filter(n=>n>1).length,luiza:luiza?{code:luiza.source_code,reference:luiza.source_reference,sku:luiza.sku,variants:luiza.variants.length}:null}))
