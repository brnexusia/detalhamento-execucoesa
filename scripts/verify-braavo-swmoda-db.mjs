import assert from 'node:assert/strict'
import pg from 'pg'
import { collectCatalog } from '../server/scanner-collector.mjs'
import { processImportJob, processNormalizationJob } from '../server/scanner-hooks.mjs'
import { publishJob } from '../server/scanner-publish-hooks.mjs'

if(process.env.NODE_ENV!=='test'||process.env.SCANNER_WORKER_DISABLED!=='1')throw new Error('Run only in the isolated test environment')
const database=new URL(process.env.DATABASE_URL)
assert.ok(['127.0.0.1','localhost'].includes(database.hostname)&&database.pathname.endsWith('_test'),'isolated test DB required')
const db=new pg.Pool({connectionString:process.env.DATABASE_URL})
const base=process.env.BASE_URL||'http://127.0.0.1:3000'
const url='https://www.swmoda.com.br/'
const register=await fetch(base+'/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Scanner Live Test',email:'braavo-live-'+Date.now()+'@example.test',password:'scanner1234',storeName:'Temporary Scanner Live Test',whatsapp:'5511999999999',planCode:'bronze'})})
assert.equal(register.status,201)
const cookie=register.headers.get('set-cookie').split(';')[0]
const api=(path,options={})=>fetch(base+path,{...options,headers:{'Content-Type':'application/json',Cookie:cookie,...options.headers}})
try {
 const created=await api('/api/admin/imports',{method:'POST',body:JSON.stringify({url})})
 assert.equal(created.status,201)
 const jobId=(await created.json()).job.id
 let scan
 const collected=await processImportJob(jobId,async(input,options)=>{
   scan=await collectCatalog(input,{...options,strictPlatformAdapters:true})
   console.log('SW_FIXED_SCAN',JSON.stringify({platform:scan.platform,complete:scan.complete,expected:scan.expectedProducts,captured:scan.candidateCount,categories:scan.categoriesScanned,discovered:scan.categoriesDiscovered,warnings:scan.warnings}))
   return scan
 })
 assert.equal(scan.platform,'braavo')
 assert.equal(scan.complete,true,'live catalog must not be silently treated as complete')
 assert.equal(collected.status,'processing')
 assert.equal(collected.result_count,scan.expectedProducts)
 const normalized=await processNormalizationJob(jobId)
 assert.equal(normalized.status,'review')
 assert.equal(normalized.scan_warning,'')
 assert.equal(normalized.normalized_count,scan.expectedProducts)
 assert.equal(normalized.selected_count,scan.expectedProducts)
 const state=(await db.query('SELECT store_id,(SELECT count(*)::int FROM import_candidates WHERE job_id=j.id) AS raw_rows,(SELECT count(*)::int FROM import_normalized_products WHERE job_id=j.id) AS review_rows FROM import_jobs j WHERE j.id=$1',[jobId])).rows[0]
 assert.equal(state.raw_rows,scan.expectedProducts)
 assert.equal(state.review_rows,scan.expectedProducts)
 console.log('SW_FIXED_REVIEW',JSON.stringify({raw:state.raw_rows,review:state.review_rows,selected:normalized.selected_count}))
 const catalogResponse=await api('/api/admin/catalogs')
 assert.equal(catalogResponse.status,200)
 const cat=(await catalogResponse.json()).catalogs.find(c=>c.isDefault)
 assert.ok(cat)
 const res={statusCode:200,payload:null,status(x){this.statusCode=x;return this},json(x){this.payload=x;return this}}
 await publishJob({params:{jobId},body:{catalogId:cat.id},__publishWorkerStore:{store_id:state.store_id}},res)
 const products=(await db.query('SELECT count(*)::int AS n FROM products WHERE store_id=$1',[state.store_id])).rows[0].n
 console.log('SW_FIXED_PUBLICATION',JSON.stringify({status:res.statusCode,result:res.payload?.result,products}))
 assert.equal(res.statusCode,200)
 assert.equal(res.payload.result.skipped_no_image,0)
 assert.equal(res.payload.result.created,scan.expectedProducts)
 assert.equal(products,scan.expectedProducts)
}finally{await db.end()}
