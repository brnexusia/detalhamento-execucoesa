import test from 'node:test'
import assert from 'node:assert/strict'
import { collectCatalog } from './scanner-collector.mjs'
import { normalizeCandidates } from './scanner-normalizer.mjs'
import { requireCompleteCatalog } from './scanner-import-completeness.mjs'

const root='https://braavo-completa.example'
const listing='/cat/42/todos-os-produtos'
const sale='/cat/39/sale'
const upper='/c/partesdecima'
const lower='/c/partedebaixo'
const dresses='/cat/5/vestidos'
const jumpsuits='/c/macacao'
const accessories='/cat/23/acessorios'
const empty='/cat/50/blusa-morcego'
const nested='/cat/17/blusa-manga-3-4'
const oldNested='/cat/17/blusas'
const pathOf=i=>i===44?'/p/blusaluizadecotev':'/p/modelo-'+i
const a=(href,label='Produto')=>'<a href="'+href+'">'+label+'</a>'
const range=(first,last)=>Array.from({length:last-first+1},(_,i)=>first+i)
const cards=(ids,colors=1)=>ids.flatMap(i=>range(1,colors).map(color=>a(pathOf(i)+'#v'+color))).join('')
const pages=(cat,values)=>values.map(page=>a(cat+'?atual='+page,String(page))).join('')
const nav=[listing,sale,upper,lower,dresses,jumpsuits,accessories,empty,'/c/blog','/pag/2/duvidas'].map(p=>a(p)).join('')
const html=(body)=>'<html><body><img src="https://static1.braavo.com.br/logo.png">'+body+'</body></html>'
const fixtures=new Map()
fixtures.set('/',html('<img src="https://thumb.braavo.me/logo.png">'+nav+cards([1],2)+a('https://other.example/cat/99/other')))
fixtures.set(listing,html(nav+cards(range(1,18),3)+pages(listing,[1,2])))
fixtures.set(listing+'?atual=2',html(nav+cards(range(19,37),3)+pages(listing,[1,2,3])))
fixtures.set(listing+'?atual=3',html(nav+cards(range(34,43),4)+pages(listing,[2,3])))
fixtures.set(sale,html(nav+cards(range(44,65),2)+a(oldNested+'?ordem=menor-preco')+a(nested)+pages(sale,[1])))
fixtures.set(upper,html(nav+cards([...range(1,10),...range(68,75)])+pages(upper,[1])))
fixtures.set(lower,html(nav+cards([1,5,66,67])+pages(lower,[1])))
fixtures.set(dresses,html(nav+cards([12,76])))
fixtures.set(jumpsuits,html(nav+cards([20,77])))
fixtures.set(accessories,html(nav+cards([78,79],3)))
fixtures.set(empty,html(nav+'<div>Nenhum produto encontrado.</div>'))
fixtures.set(nested,html(nav+cards([68,69,70])))
for(const id of range(1,79)){
  const name=id===44?'Blusa Luiza Decote V':'Modelo '+id
  // Distinct model URL, same supplier SKU: do not collapse it in normalization.
  const sku=id===79?'REF-78':id===44?'3981':'REF-'+id
  const body='<script type="application/ld+json">'+JSON.stringify({
    '@context':'https://schema.org','@type':'Product',name,sku,
    description:'Descrição '+name,category:'Moda',image:['https://thumb.braavo.me/'+id+'.jpg'],
    offers:{'@type':'Offer',price:'39.90',priceCurrency:'BRL'},
    hasVariant:[{name:'Azul P',color:'Azul',size:'P',image:['https://thumb.braavo.me/'+id+'-azul.jpg']},{name:'Preta M',color:'Preta',size:'M',image:['https://thumb.braavo.me/'+id+'-preta.jpg']}],
  })+'</script>'
  fixtures.set(pathOf(id),html(body+'<h1>'+name+'</h1><div class="tail-prod-ver-codigo"><div><span>Código</span><span>'+(id===44?'360':id)+'</span></div><div><span>Referência</span>'+sku+'</div></div>'))
}
function requestFixture(overrides=new Map(), visited=[]){
  return async input=>{
    const url=new URL(String(input));const path=url.pathname+url.search
    visited.push(path)
    assert.equal(url.origin,root,'never leave the source origin')
    if(path===oldNested)return{status:200,ok:true,url:root+nested,contentType:'text/html',headers:{},body:fixtures.get(nested)}
    const body=overrides.has(path)?overrides.get(path):fixtures.get(path)
    if(typeof body==='number'||body===undefined)return{status:body||404,ok:false,url:url.toString(),contentType:'text/html',headers:{},body:''}
    return{status:200,ok:true,url:url.toString(),contentType:'text/html',headers:{},body}
  }
}
const scan=(request,options={})=>collectCatalog(root+'/',{request,requestMaxAttempts:1,...options})
test('SW-shaped catalog: discover 79 models rather than the 43 in Todos os produtos',async()=>{
  const visited=[];const result=await scan(requestFixture(new Map(),visited))
  assert.equal(result.platform,'braavo')
  assert.equal(result.expectedProducts,79)
  assert.equal(result.candidateCount,79)
  assert.equal(result.complete,true)
  assert.equal(result.categoriesDiscovered,9)
  assert.equal(result.categoriesScanned,9)
  assert.deepEqual(result.warnings,[])
  assert.equal(new Set(result.candidates.map(p=>p.source_url)).size,79)
  assert.equal(visited.filter(p=>p.startsWith('/p/')).length,79,'each model is downloaded only once')
  assert.ok(visited.includes(listing+'?atual=3'),'pagination grows as more pages are discovered')
  assert.ok(visited.includes(oldNested),'discover new category links on deeper pages')
  assert.ok(!visited.includes(nested),'old and new slug aliases with the same ID are counted only once')
  assert.ok(!visited.includes('/c/blog'),'editorial routes are not product categories')
  const luiza=result.candidates.find(p=>p.source_url.endsWith('/p/blusaluizadecotev'))
  assert.equal(luiza.title,'Blusa Luiza Decote V')
  assert.equal(luiza.source_code,'360')
  assert.equal(luiza.source_reference,'3981')
  assert.equal(luiza.sku,'3981')
  assert.equal(luiza.variants.length,2)
  assert.equal(normalizeCandidates(result.candidates).products.length,79,'same commercial SKU is not a reason to lose distinct Braavo models')
  assert.doesNotThrow(()=>requireCompleteCatalog(result))
})
test('category-scoped URL still discovers the rest of the storefront',async()=>{
  const visited=[];const result=await collectCatalog(root+sale,{request:requestFixture(new Map(),visited),requestMaxAttempts:1})
  assert.equal(result.platform,'braavo');assert.equal(result.candidateCount,79);assert.equal(result.complete,true);assert.ok(visited.includes('/'))
})
test('streaming preserves all unique models without retaining candidates in memory',async()=>{
  const batches=[];const result=await scan(requestFixture(),{collectInMemory:false,onBatch:async rows=>batches.push(...rows)})
  assert.equal(result.complete,true);assert.equal(result.candidateCount,79);assert.equal(batches.length,79);assert.deepEqual(result.candidates,[])
})
for(const [label,overrides,options,expectedWarning] of [
  ['category unavailable',new Map([[sale,503]]),{},/Categoria.*HTTP 503/],
  ['expected detail unavailable',new Map([[pathOf(44),404]]),{},/Produto.*HTTP 404/],
  ['detail cannot be parsed',new Map([[pathOf(44),html('Temporariamente indisponível')]]),{},/interpretar/],
  ['repeated category page',new Map([[listing+'?atual=2',fixtures.get(listing)]]),{},/repetiu/],
  ['empty expected page',new Map([[listing+'?atual=2',html(nav)]]),{},/sem produtos/],
  ['explicit product cap',new Map(),{maxProducts:43},/Limite de produtos/],
  ['explicit page cap',new Map(),{maxPages:3},/Limite de páginas/],
]){
  test('incomplete Braavo scan blocks review: '+label,async()=>{
    const visited=[];const result=await scan(requestFixture(overrides,visited),options)
    assert.equal(result.platform,'braavo')
    assert.equal(result.complete,false)
    assert.match(result.warnings.join(' '),expectedWarning)
    assert.throws(()=>requireCompleteCatalog(result),/captura do catálogo foi parcial/)
    assert.ok(!visited.includes('/sitemap.xml'),'never fall back to generic after partial Braavo discovery')
  })
}
test('transient detail failure is retried before completion',async()=>{
  let attempts=0;const request=requestFixture()
  const result=await collectCatalog(root+'/',{request:async input=>{
    if(String(input).endsWith(pathOf(44)) && ++attempts===1)return{status:503,ok:false,url:String(input),contentType:'text/html',headers:{},body:''}
    return request(input)
  },requestMaxAttempts:2,retrySleep:async()=>{}})
  assert.equal(attempts,2);assert.equal(result.complete,true);assert.equal(result.candidateCount,79)
})

test('a redirect to a different category ID is not accepted as a verified page',async()=>{
  const request=requestFixture()
  const result=await scan(async input=>{
    if(String(input)===root+oldNested)return{status:200,ok:true,url:root+upper,contentType:'text/html',headers:{},body:fixtures.get(upper)}
    return request(input)
  })
  assert.equal(result.complete,false)
  assert.match(result.warnings.join(' '),/redirecionou/)
  assert.throws(()=>requireCompleteCatalog(result))
})

test('editorial product links are not commercial cards, even with a variant fragment',async()=>{
  const visited=[]
  const stale='/p/descontinuado'
  const articleOnly='/p/artigo-sem-vitrine'
  const section=html(nav+
    '<ul class="tail-listagem-prod-lista">'+range(44,65).map(i=>'<li class="tail-listagem-prod-item"><a class="tail-listagem-prod-link" href="'+pathOf(i)+'#v1">Modelo '+i+'</a></li>').join('')+'</ul>'+
    '<ul><li><div class="cont-box cont-conteudo marcacao"><p>'+a(stale+'#v1007','Peça antiga')+
    a(articleOnly,'Outro texto')+a(pathOf(44)+'#v99','Modelo ativo também citado')+'</p></div></li></ul>'+
    a(oldNested+'?ordem=menor-preco')+a(nested)+pages(sale,[1]))
  const result=await scan(requestFixture(new Map([[sale,section]]),visited))
  assert.equal(result.complete,true)
  assert.equal(result.expectedProducts,79)
  assert.equal(result.candidateCount,79)
  assert.ok(!visited.includes(stale))
  assert.ok(!visited.includes(articleOnly))
})
test('editorial-only links do not make an empty category appear stocked',async()=>{
  const visited=[]
  const result=await scan(requestFixture(new Map([[empty,html(nav+'<div>Nenhum produto encontrado.</div><div class="cont-conteudo"><p>'+a('/p/antigo#v2')+'</p></div>')]]),visited))
  assert.equal(result.complete,true)
  assert.equal(result.expectedProducts,79)
  assert.ok(!visited.includes('/p/antigo'))
})
test('active commercial model with a persistent 404 remains pending, never counted as complete',async()=>{
  const visited=[]
  const batches=[]
  const result=await scan(requestFixture(new Map([[pathOf(44),404]]),visited),{collectInMemory:false,onBatch:async rows=>batches.push(...rows)})
  assert.equal(result.complete,false)
  assert.equal(result.expectedProducts,79)
  assert.equal(result.candidateCount,78)
  assert.equal(batches.length,78)
  assert.equal(visited.filter(p=>p===pathOf(44)).length,2)
  assert.equal(visited.filter(p=>p===pathOf(45)).length,1)
})
test('a transient 404 is recovered by retrying only that model',async()=>{
  const visited=[]
  const request=requestFixture(new Map(),visited)
  let attempts=0
  const result=await scan(async input=>{
    if(String(input).endsWith(pathOf(44)) && ++attempts===1)return{ok:false,status:404,url:String(input),contentType:'text/html',headers:{},body:''}
    return request(input)
  })
  assert.equal(attempts,2)
  assert.equal(result.complete,true)
  assert.equal(result.expectedProducts,79)
  assert.equal(result.candidateCount,79)
  assert.equal(visited.filter(p=>p===pathOf(45)).length,1)
})
