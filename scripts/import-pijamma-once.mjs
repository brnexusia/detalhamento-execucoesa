// Pijamma: standalone review/publish job, using the same pipeline as Mama.
// Never invoked automatically at startup. No source or destination passwords.
import crypto from 'node:crypto'
import pg from 'pg'
import { ensureCatalogSchema } from '../server/catalog-features-hooks.mjs'
import { ensureScannerSchema, processImportJob, processNormalizationJob } from '../server/scanner-hooks.mjs'
import { collectCatalog } from '../server/scanner-collector.mjs'
import { prepareReview } from '../server/scanner-review.mjs'
import { canonicalImportProductUrl } from '../server/scanner-import-grouping.mjs'
import { publishJob } from '../server/scanner-publish-hooks.mjs'

const args=process.argv.slice(2)
const apply=args.includes('--apply')
const publish=args.includes('--publish-importable')
const countArg=args.find(a=>a.startsWith('--expected-products='))
const expected=countArg?Number(countArg.split('=')[1]):null
const owner=String(process.env.PIJAMMA_OWNER_EMAIL||'').trim().toLowerCase()
const source='https://www.pijamma.com.br/black-friday-70-off'
const marker='pijamma-once-v1'
const log=(stage,value)=>console.log('[pijamma] '+stage+' '+JSON.stringify(value))
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
if(args.some(a=>!['--apply','--publish-importable'].includes(a)&&!a.startsWith('--expected-products=')))throw Error('Argumento desconhecido.')
if(countArg&&(!Number.isSafeInteger(expected)||expected<1||expected>10000))throw Error('Quantidade esperada inválida.')
if(publish&&(!apply||expected===null))throw Error('Publicação exige --apply --publish-importable --expected-products=N (total conferido na fonte).')
if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner))throw Error('Defina PIJAMMA_OWNER_EMAIL.')
if(!process.env.DATABASE_URL)throw Error('Execute no container ShopVax com DATABASE_URL.')
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:10000})
pool.on('error',e=>console.error('[pijamma] pool:',e.message))

function identity(raw){
  const canonical=canonicalImportProductUrl(raw)
  if(!canonical)return ''
  const u=new URL(canonical)
  if(u.protocol!=='https:'||!['pijamma.com.br','www.pijamma.com.br'].includes(u.hostname)||u.username||u.password)return ''
  u.hostname='www.pijamma.com.br'
  if(u.pathname==='/'||u.pathname.replace(/\/+$/,'')==='/black-friday-70-off')return ''
  return u.toString()
}
function assess(row){
  const raw=row.candidate||{}
  const data=row.review_data||row.normalized_data||{}
  const url=identity(data.source_url||raw.source_url)
  const issues=[]
  if(!url)issues.push('origem_sem_identidade')
  if(!data.name||!Number.isFinite(Number(data.price))||Number(data.price)<=0)issues.push('nome_ou_preco_ausente')
  if(!data.images?.length&&!data.media_url)issues.push('foto_ausente')
  if(data.currency&&String(data.currency).toUpperCase()!=='BRL')issues.push('moeda_nao_confirmada')
  const prices=new Set((Array.isArray(raw.variants)?raw.variants:[]).map(v=>Number(v?.price)).filter(v=>Number.isFinite(v)&&v>0))
  if(prices.size>1)issues.push('precos_distintos_por_variacao')
  const sku=String(data.sku||'').trim()||(url?'PIJ-'+crypto.createHash('sha256').update(url).digest('hex').slice(0,24).toUpperCase():'')
  const review=prepareReview({...data,source_url:url,sku})
  if(!review.publishable||!review.data.images.length)issues.push('revisao_invalida')
  return {url,sku,issues,review}
}
async function destination(){
  const r=await pool.query('SELECT s.id,s.name,s.slug,s.plan_tier FROM stores s JOIN users u ON u.id=s.owner_id WHERE lower(u.email)=$1',[owner])
  const matches=r.rows.filter(s=>/pijam+ma|pijama/i.test(String(s.name)+' '+String(s.slug)))
  if(r.rowCount!==1||matches.length!==1)throw Error('Conta Pijamma ausente ou ambígua. Nada importado.')
  const store=matches[0]
  const c=await pool.query('SELECT id,name FROM catalogs WHERE store_id=$1 AND is_default=true AND active=true',[store.id])
  const p=await pool.query('SELECT product_limit FROM platform_plans WHERE code=$1 AND active=true',[store.plan_tier])
  if(c.rowCount!==1||p.rowCount!==1)throw Error('Catálogo padrão ou plano ausente/ambíguo.')
  return {store,catalog:c.rows[0],limit:p.rows[0].product_limit}
}
async function readJob(storeId,jobId){
  const q=await pool.query('SELECT * FROM import_jobs WHERE id=$1 AND store_id=$2 AND source_host=$3 AND source_url=$4',[jobId,storeId,marker,source])
  if(q.rowCount!==1)throw Error('Job não pertence à Pijamma.')
  return q.rows[0]
}
async function collect(url,opts={}){
  if(url!==source)throw Error('Fonte não permitida.')
  const result=await collectCatalog(url,{...opts,maxProducts:10000,maxPages:1000,strictPlatformAdapters:true,onProgress:async p=>{await opts.onProgress?.(p);log('coleta',{progress:p.progress,pages:p.pagesScanned,candidates:p.candidates})}})
  if(result.complete===false||Number(result.skipped||0)>0)throw Error('Captura parcial.')
  if(Number(result.candidateCount||result.candidates?.length||0)<=0)throw Error('Nenhum produto identificado.')
  return result
}
async function stage(storeId,jobId){
  const deadline=Date.now()+3600000
  while(Date.now()<deadline){
    let job=await readJob(storeId,jobId)
    if(['review','completed'].includes(job.status))return job
    if(['failed','cancelled'].includes(job.status))throw Error('Job '+jobId+': '+(job.error||job.status))
    if(job.status==='queued'){
      const r=await processImportJob(jobId,collect)
      if(r?.status==='failed')throw Error(r.error||'Falha na coleta.')
    }else if(job.status==='processing'){
      const r=await processNormalizationJob(jobId)
      if(r?.status==='failed')throw Error(r.error||'Falha na normalização.')
    }else if(job.status!=='scanning')throw Error('Estado inesperado.')
    job=await readJob(storeId,jobId)
    log('job',{id:jobId,status:job.status,progress:job.progress,products:job.result_count})
    if(['review','completed'].includes(job.status))return job
    await sleep(5000)
  }
  throw Error('Tempo limite: reexecute para retomar o job.')
}
async function inspect(storeId,jobId){
  const q=await pool.query('SELECT n.id,n.normalized_data,n.review_data,n.selected,c.raw_data AS candidate FROM import_normalized_products n JOIN import_candidates c ON c.id=n.source_candidate_id AND c.store_id=n.store_id AND c.job_id=n.job_id WHERE n.job_id=$1 AND n.store_id=$2 ORDER BY n.id',[jobId,storeId])
  const products=q.rows.map(row=>({...assess(row),id:row.id,edited:!!row.review_data,selected:row.selected,storedSku:String(row.review_data?.sku||'').trim()}))
  const unique=new Set(products.map(p=>p.url).filter(Boolean))
  const skuUrls=new Map()
  for(const p of products){if(!p.sku||!p.url)continue;const k=p.sku.toLowerCase();if(!skuUrls.has(k))skuUrls.set(k,new Set());skuUrls.get(k).add(p.url)}
  const raw=await pool.query('SELECT source_url FROM import_candidates WHERE job_id=$1 AND store_id=$2',[jobId,storeId])
  const sourceUrls=new Set(raw.rows.map(r=>identity(r.source_url)).filter(Boolean))
  const missingSources=[...sourceUrls].filter(url=>!unique.has(url)).length
  const unexpectedSources=[...unique].filter(url=>!sourceUrls.has(url)).length
  const byUrl=new Map()
  for(const p of products){if(!p.url)continue;if(!byUrl.has(p.url))byUrl.set(p.url,new Set());byUrl.get(p.url).add(Number(p.review.data.price))}
  const priceConflicts=[...byUrl.values()].filter(s=>s.size>1).length
  return {products,count:unique.size,sourceCount:sourceUrls.size,missingSources,unexpectedSources,priceConflicts,invalid:products.filter(p=>p.issues.length).length,conflicts:[...skuUrls.values()].filter(s=>s.size>1).length}
}
async function select(storeId,jobId,report,limit){
  if(!report.count||report.count!==expected||report.invalid||report.conflicts||report.priceConflicts||report.missingSources||report.unexpectedSources||report.sourceCount!==expected)throw Error('Publicação bloqueada: quantidade divergente, dados incompletos ou SKUs conflitantes.')
  if(report.products.some(p=>p.edited&&(!p.selected||!p.storedSku)))throw Error('Revisões manuais requerem conferência; não serão sobrescritas.')
  const skus=[...new Set(report.products.map(p=>p.sku.toLowerCase()))]
  const existing=await pool.query('SELECT count(*)::int AS n FROM products WHERE store_id=$1 AND lower(btrim(sku))=ANY($2::text[])',[storeId,skus])
  if(Number(existing.rows[0].n)>0)throw Error('Há SKUs existentes. Revise para não alterar preços ou fotos existentes.')
  const current=await pool.query('SELECT count(*)::int AS n FROM products WHERE store_id=$1',[storeId])
  if(limit!==null&&Number(current.rows[0].n)+report.count>Number(limit))throw Error('Limite do plano excedido.')
  const client=await pool.connect()
  try{
    await client.query('BEGIN')
    const locked=await client.query("SELECT id FROM import_jobs WHERE id=$1 AND store_id=$2 AND status='review' FOR UPDATE",[jobId,storeId])
    if(locked.rowCount!==1)throw Error('Job não está em revisão.')
    for(const p of report.products){
      if(p.edited)continue
      const q=await client.query('UPDATE import_normalized_products SET review_data=$1,warnings=$2,confidence=$3,selected=true,review_updated_at=now(),updated_at=now() WHERE id=$4 AND job_id=$5 AND store_id=$6 AND review_data IS NULL',[JSON.stringify(p.review.data),JSON.stringify(p.review.warnings),p.review.confidence,p.id,jobId,storeId])
      if(q.rowCount!==1)throw Error('Revisão concorrente detectada.')
    }
    await client.query("UPDATE import_jobs SET selected_count=(SELECT count(*)::int FROM import_normalized_products WHERE job_id=$1 AND store_id=$2 AND selected=true),review_changed_count=(SELECT count(*)::int FROM import_normalized_products WHERE job_id=$1 AND store_id=$2 AND review_data IS NOT NULL),updated_at=now() WHERE id=$1 AND store_id=$2",[jobId,storeId])
    await client.query('COMMIT')
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
}
async function main(){
  const {store,catalog,limit}=await destination()
  log('destino',{name:store.name,slug:store.slug,catalog:catalog.name,source,mode:!apply?'preview':publish?'publish':'review'})
  if(!apply){
    const result=await collect(source,{collectInMemory:true})
    const urls=new Set((result.candidates||[]).map(c=>identity(c.source_url)).filter(Boolean))
    log('previa',{platform:result.platform,candidates:result.candidateCount,uniqueProductUrls:urls.size,complete:result.complete??'não comprovado',pages:result.pagesScanned})
    log('fim',{status:'preview_only',note:'Nenhum produto criado. Compare o total com a origem.'})
    return
  }
  await ensureScannerSchema()
  await ensureCatalogSchema()
  const guard=await pool.connect()
  const lock='pijamma-once:'+store.id
  let acquired=false
  try{
    const q=await guard.query('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok',[lock])
    acquired=q.rows[0]?.ok===true
    if(!acquired)throw Error('Já existe uma importação Pijamma em andamento.')
    const prior=await pool.query('SELECT id,status FROM import_jobs WHERE store_id=$1 AND source_host=$2 AND source_url=$3 ORDER BY created_at DESC LIMIT 1',[store.id,marker,source])
    let jobId=prior.rows[0]?.id
    if(!jobId||['failed','cancelled'].includes(prior.rows[0].status)){
      jobId=crypto.randomUUID()
      await pool.query("INSERT INTO import_jobs(id,store_id,source_url,source_host,status) VALUES($1,$2,$3,$4,'queued')",[jobId,store.id,source,marker])
    }
    const job=await stage(store.id,jobId)
    if(job.status==='completed'){log('fim',{status:'already_completed',jobId,created:job.published_count,skipped:job.skipped_existing_count});return}
    const report=await inspect(store.id,jobId)
    log('revisao',{jobId,rows:report.products.length,uniqueProducts:report.count,invalid:report.invalid,skuConflicts:report.conflicts,priceConflicts:report.priceConflicts,sourceCount:report.sourceCount,missingSources:report.missingSources,unexpectedSources:report.unexpectedSources,expected,issues:report.products.filter(p=>p.issues.length).slice(0,20).map(p=>({id:p.id,issues:p.issues}))})
    if(!publish){log('fim',{status:'review_ready',jobId,note:'Confira os dados no scanner antes de publicar.'});return}
    await select(store.id,jobId,report,limit)
    const res={statusCode:200,payload:null,status(v){this.statusCode=v;return this},json(v){this.payload=v;return this}}
    await publishJob({params:{jobId},body:{mode:'grouped',catalogId:catalog.id},__publishWorkerStore:{store_id:store.id},__publishWorkerProgress:async p=>log('publicacao',p)},res)
    if(res.statusCode>=400||res.payload?.job?.status!=='completed')throw Error(res.payload?.error||'Publicação não confirmada.')
    log('fim',{status:'completed',jobId,result:res.payload.result})
  }finally{if(acquired)await guard.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)',[lock]).catch(()=>{});guard.release()}
}
try{await main()}catch(e){console.error('[pijamma] ERRO:',String(e.message||e).slice(0,600));process.exitCode=1}
finally{await pool.end()}
