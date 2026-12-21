import pg from 'pg'
import { load } from 'cheerio'
import { collectCatalog, safeRequest } from '../server/scanner-collector.mjs'
import { processImportJob, processNormalizationJob } from '../server/scanner-hooks.mjs'
import { publishJob } from '../server/scanner-publish-hooks.mjs'
import { fetchBestImportImage, fetchImportImage } from '../server/import-media-localizer.mjs'
import { importPublishGroupHash } from '../server/scanner-import-grouping.mjs'
import { prepareReview } from '../server/scanner-review.mjs'
import assert from 'node:assert/strict'
const base='http://127.0.0.1:3000'
const origin='https://www.swmoda.com.br/'
const db=new pg.Pool({connectionString:process.env.DATABASE_URL})
const report=(label,value)=>console.log('SW_DIAG_'+label,JSON.stringify(value))
const links=new Map(), failures=[]
let scan
async function trace(url,opts){
  const result=await safeRequest(url,opts)
  if(!result.ok){failures.push({url:new URL(url).pathname,status:result.status});return result}
  if(!String(result.contentType).includes('html'))return result
  const $=load(result.body)
  $('a[href]').each((_,el)=>{
    try{
      const u=new URL($(el).attr('href'),result.url)
      if(u.origin!==new URL(origin).origin||!/^\/p\/[^/]+\/?$/i.test(u.pathname))return
      const key=u.pathname.replace(/\/$/,'')
      if(!links.has(key))links.set(key,new Map())
      if(!links.get(key).has(result.url)){
        links.get(key).set(result.url,{href:$(el).attr('href'),text:$(el).text().trim().replace(/\s+/g,' ').slice(0,140),inCard:$(el).closest('li').length>0})
      }
    }catch{}
  })
  return result
}
const cookieResponse=await fetch(base+'/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Isolated diagnostic',email:'sw-diag-'+Date.now()+'@example.test',password:'scanner1234',storeName:'Diagnostic test only',whatsapp:'5511999999999',planCode:'bronze'})})
assert.equal(cookieResponse.status,201)
const cookie=cookieResponse.headers.get('set-cookie').split(';')[0]
async function createJob(){
 const res=await fetch(base+'/api/admin/imports',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({url:origin})})
 assert.equal(res.status,201)
 return (await res.json()).job.id
}
const storage=async id=>(await db.query(`SELECT j.status,j.progress,j.result_count,j.normalized_count,j.selected_count,j.warning_count,j.duplicate_count,j.error,(SELECT count(*)::int FROM import_candidates c WHERE c.job_id=j.id) AS raw_rows,(SELECT count(*)::int FROM import_normalized_products n WHERE n.job_id=j.id) AS review_rows FROM import_jobs j WHERE j.id=$1`,[id])).rows[0]
try {
 const realJob=await createJob()
 await processImportJob(realJob,async (url,opts)=>{
   scan=await collectCatalog(url,{...opts,request:trace,collectInMemory:true,strictPlatformAdapters:true})
   report('COLLECT',{platform:scan.platform,expected:scan.expectedProducts,candidates:scan.candidateCount,complete:scan.complete,categories:scan.categoriesScanned,discovered:scan.categoriesDiscovered,pages:scan.pagesScanned,warnings:scan.warnings})
   return scan
 })
 report('ACTUAL_DB',await storage(realJob))
 const detailFailures=failures.filter(x=>x.url.startsWith('/p/'))
 for(const error of detailFailures){
   const occurrences=[...(links.get(error.url)||new Map()).entries()].map(([url,v])=>({page:new URL(url).pathname+new URL(url).search,...v}))
   const second=await safeRequest(new URL(error.url,origin).toString())
   report('FAILED_DETAIL',{...error,secondStatus:second.status,occurrences})
 }
 // Counterfactual solely in the throwaway database: use the snapshot after
 // logging the actual failure; do NOT weaken the production completion gate.
 if(!scan?.candidates?.length){report('NO_SNAPSHOT',true);throw new Error('Nenhum candidato para diagnóstico adicional')}
 const testJob=await createJob()
 await processImportJob(testJob,async ()=>({...scan,complete:true}))
 await processNormalizationJob(testJob)
 report('COUNTERFACTUAL_DB',await storage(testJob))
 const rows=(await db.query('SELECT n.id,n.selected,n.warnings,n.normalized_data AS data,j.store_id FROM import_normalized_products n JOIN import_jobs j ON j.id=n.job_id WHERE n.job_id=$1 ORDER BY n.id',[testJob])).rows
 const warningTypes={}
 for(const row of rows)for(const w of row.warnings)warningTypes[w]=(warningTypes[w]||0)+1
 const ready=rows.filter(r=>r.selected)
 const skuCounts=new Map()
 for(const r of rows){const sku=String(r.data.sku||'').toLowerCase().trim();if(sku)skuCounts.set(sku,(skuCounts.get(sku)||0)+1)}
 report('REVIEW',{total:rows.length,selected:ready.length,publishable:rows.filter(r=>prepareReview(r.data).publishable).length,warningTypes,notSelected:rows.filter(r=>!r.selected).map(r=>({name:r.data.name,sku:r.data.sku,warnings:r.warnings})),uniquePublishGroups:new Set(ready.map(r=>importPublishGroupHash(r.data,{sourcePlatform:'braavo'}))).size,duplicateSkuGroups:[...skuCounts.values()].filter(n=>n>1).length,withImage:rows.filter(r=>r.data.images?.length).length,withVariations:rows.filter(r=>r.data.variations?.length).length})
 const queue=[...rows]
 const mediaResults=[]
 const images=r=>[...new Set([r.data.media_url,...(r.data.images||[]),...(r.data.variant_images||[]).flatMap(v=>v.images||[])].filter(x=>/^https?:\/\//.test(x||'')))]
 // Probe the actual publisher's cover downloader for each model, bounded to
 // three distinct candidate images on failure; avoid downloading entire galleries.
 const workers=Array.from({length:4},async()=>{
  while(queue.length){
   const r=queue.shift()
   const list=images(r)
   const history=[]
   let ok=false,recoveredAlternate=false
   for(const u of list.slice(0,3)){
     try {const f=await fetchBestImportImage(u,{referer:r.data.source_url});history.push({ok:true,bytes:f.buffer.length});ok=true;break}
     catch(e){
       history.push({ok:false,status:e.status||null,error:String(e.message).slice(0,100)})
       // Check whether a working original listing URL is rejected because
       // fetchBestImportImage starts with Braavo /slave/0 unconditionally.
       if(e.status===404&&/thumb\.braavo\.me\/slave\/(?:200|600|1000)\//.test(u)){
         try{const f=await fetchImportImage(u,{referer:r.data.source_url});recoveredAlternate=true;history.push({alternateOriginalWorks:true,bytes:f.buffer.length})}catch{}
       }
     }
   }
   mediaResults.push({sku:r.data.sku,name:r.data.name,selected:r.selected,totalImages:list.length,success:ok,alternateOriginalWorks:recoveredAlternate,history})
  }
 })
 await Promise.all(workers)
 report('MEDIA',{tested:mediaResults.length,downloadable:mediaResults.filter(x=>x.success).length,firstFailed:mediaResults.filter(x=>x.history[0]?.ok===false).length,allProbedFailed:mediaResults.filter(x=>!x.success),alternateOriginalWorks:mediaResults.filter(x=>x.alternateOriginalWorks),selectedDownloadable:mediaResults.filter(x=>x.selected&&x.success).length})
 // Actual publication only in the isolated DB, using two small galleries
 // with confirmed cover availability. No production account or catalog.
 const sample=ready.filter(r=>mediaResults.some(m=>m.sku===r.data.sku&&m.success)).sort((a,b)=>images(a).length-images(b).length).slice(0,2)
 if(sample.length){
  const storeId=sample[0].store_id
  await db.query('UPDATE import_normalized_products SET selected=(id=ANY($2::text[])) WHERE job_id=$1',[testJob,sample.map(x=>x.id)])
  await db.query('UPDATE import_jobs SET selected_count=$2 WHERE id=$1',[testJob,sample.length])
  const catResp=await fetch(base+'/api/admin/catalogs',{headers:{Cookie:cookie}})
  assert.equal(catResp.status,200)
  const cat=(await catResp.json()).catalogs.find(c=>c.isDefault)
  assert.ok(cat,'isolated default catalog must be initialized by the API')
  const res={statusCode:200,payload:null,status(x){this.statusCode=x;return this},json(x){this.payload=x;return this}}
  await publishJob({params:{jobId:testJob},body:{catalogId:cat.id},__publishWorkerStore:{store_id:storeId}},res)
  report('SAMPLE_PUBLISH',{sample:sample.map(x=>({sku:x.data.sku,name:x.data.name,sourceImages:images(x).length})),status:res.statusCode,body:res.payload,products:(await db.query('SELECT count(*)::int AS n FROM products WHERE store_id=$1',[storeId])).rows[0].n})
 }
} finally {await db.end()}
