import test from 'node:test'
import assert from 'node:assert/strict'
import { requireCompleteCatalog, braavoPartialReviewWarning, isBraavoPartialReview } from './scanner-import-completeness.mjs'

test('completed structured imports are accepted for review', () => {
  assert.doesNotThrow(() => requireCompleteCatalog({ platform: 'gopage', complete: true, candidateCount: 293 }))
})
test('legacy generic importers keep their existing behavior', () => {
  assert.doesNotThrow(() => requireCompleteCatalog({ platform: 'generic', candidateCount: 12 }))
})
test('incomplete structured catalog raises an actionable and non-sensitive error', () => {
  assert.throws(
    () => requireCompleteCatalog({
      platform: 'gopage', complete: false,
      warnings: ['A página 3 foi interrompida', 'Faltam 20 produtos'],
    }),
    /captura do catálogo foi parcial.*página 3.*Faltam 20 produtos/
  )
})

test('Braavo partial review warning distinguishes persisted models and unverified categories',()=>{
  const result={platform:'braavo',complete:false,candidateCount:72,expectedProducts:73,categoriesScanned:23,categoriesDiscovered:24,warnings:['Produto /p/antigo: HTTP 404']}
  const warning=braavoPartialReviewWarning(result,72)
  assert.match(warning,/Captura parcial: 72 de 73/)
  assert.match(warning,/23 de 24 categorias/)
  assert.match(warning,/HTTP 404/)
  assert.equal(isBraavoPartialReview({platform:'braavo',error:warning}),true)
  assert.equal(braavoPartialReviewWarning(result,0),'')
  assert.equal(braavoPartialReviewWarning({...result,platform:'gopage'},72),'')
  assert.equal(braavoPartialReviewWarning({...result,complete:true,candidateCount:73},73),'')
  assert.match(braavoPartialReviewWarning({...result,complete:true,candidateCount:73},72),/divergiu/)
  assert.throws(()=>requireCompleteCatalog(result))
})


test('verified complete imports cannot silently lose products during persistence', () => {
  assert.doesNotThrow(() => requireCompleteCatalog({platform:'vesti',complete:true,candidateCount:72},72))
  assert.throws(() => requireCompleteCatalog({platform:'vesti',complete:true,candidateCount:72},43),/72 produto\(s\) capturado\(s\), 43 gravado\(s\)/)
  assert.doesNotThrow(() => requireCompleteCatalog({platform:'generic',candidateCount:72},43))
})
