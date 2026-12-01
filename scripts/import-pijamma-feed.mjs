// Standalone public Pijamma feed import. Review only: no assumed Black Friday
// membership, inventory quantities, sizes, or promotional prices.
import crypto from 'node:crypto'
import pg from 'pg'
import { load } from 'cheerio'
import { safeRequest } from '../server/scanner-collector.mjs'
import { ensureScannerSchema, processNormalizationJob } from '../server/scanner-hooks.mjs'

const source='https://www.pijamma.com.br/products_google.rss'
const marker='pijamma-feed-v1'
const owner=String(process.env.PIJAMMA_OWNER_EMAIL||'').trim().toLowerCase()
const apply=process.argv.slice(2).includes('--apply')
const log=(stage,data)=>console.log('[pijamma-feed] '+stage+' '+JSON.stringify(data))
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
if(process.argv.slice(2).some(a=>a!=='--apply'))throw Error('Este importador aceita somente --apply (revisão).')
if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)||!process.env.DATABASE_URL)throw Error('Defina PIJAMMA_OWNER_EMAIL e execute no container ShopVax.')
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:10000})
pool.on('error',e=>console.error('[pijamma-feed] pool:',e.message))
function parsePrice(value){
 const m=String(value||'').trim().match(/^(\d+(?:\.\d{1,2})?)\s+BRL$/i)
 return m?Number(m[1]):null
}
function parseFeed(xml){
 if(/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error('XML com declaração externa não aceito.')
 if(!/<\/rss>\s*$/i.test(xml))throw Error('Feed RSS incompleto.')
 const $=load(xml,{xmlMode:true})
 const items=$('rss > channel > item').toArray()
 if(!items.length||items.length>10000)throw Error('Quantidade de itens inválida.')
 const ids=new Set(),urls=new Set(),rows=[]
 for(const item of items){
  const values=k=>$(item).children().toArray().filter(el=>el.name===k).map(el=>$(el).text().trim())
  const val=k=>values(k)[0]||''
  const id=val('id')||val('g:id'),url=val('link')
  if(!/^\d+$/.test(id)||ids.has(id)||urls.has(url)||!/^https:\/\/www\.pijamma\.com\.br\/produto\/[a-z0-9-]+$/i.test(url)||!url.endsWith('-'+id))throw Error('Identidade de produto inválida ou repetida: '+id)
  ids.add(id);urls.add(url)
  const title=val('title')
  const regular=parsePrice(val('g:price'))
  const sale=val('g:sale_price')?parsePrice(val('g:sale_price')):null
  if(regular===null||(val('g:sale_price')&&(sale===null||sale>regular)))throw Error('Preço inválido no item '+id)
  const images=[...new Set([...values('g:image_link'),...values('g:additional_image_link')])]
  if(!title||!images.length||images.some(url=>!/^https:\/\/cdn\.vnda\.com\.br\/pijamma\/[^#\s]+$/i.test(url)))throw Error('Nome ou imagens inválidos no item '+id)
  const availability=val('g:availability')
  if(!['in_stock','out_of_stock','preorder','backorder'].includes(availability))throw Error('Disponibilidade desconhecida no item '+id)
  // The feed lacks size grids; preserve known fields, don't invent attributes.
  rows.push({external_id:id,source_url:url,title,description:val('description'),sku:'PIJ-FEED-'+id,category:val('g:google_product_category'),brand:val('g:brand'),images:images.slice(0,30),variants:[],properties:[],price:sale??regular,currency:'BRL',availability,source:'vnda-rss',feed_regular_price:regular,feed_sale_price:sale,feed_scope:'full_catalog'})
 }
 return rows
}
async function main(){
 const found=await pool.query('SELECT s.id,s.name,s.slug FROM stores s JOIN users u ON u.id=s.owner_id WHERE lower(u.email)=$1',[owner])
 if(found.rowCount!==1||found.rows[0].slug!=='pijamma-store')throw Error('Conta Pijamma incorreta ou ambígua.')
 const store=found.rows[0]
 log('destino',{name:store.name,slug:store.slug,source,mode:apply?'review':'preview'})
 const result=await safeRequest(source,{maxBytes:16*1024*1024,timeout:30000,accept:'application/rss+xml,application/xml,text/xml'})
 if(!result.ok)throw Error('Feed respondeu HTTP '+result.status)
 const rows=parseFeed(result.body)
 const eligible=rows.filter(r=>r.price>0&&r.availability==='in_stock')
 log('feed',{total:rows.length,positive:rows.filter(r=>r.price>0).length,inStock:rows.filter(r=>r.availability==='in_stock').length,eligible:eligible.length,scope:'full_catalog',sizesAvailable:false})
 if(!apply)return
 if(!eligible.length)throw Error('Nenhum item disponível com preço positivo.')
 await ensureScannerSchema()
 const guard=await pool.connect()
 let acquired=false
 const lock='pijamma-feed:'+store.id
 try{
  const l=await guard.query('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok',[lock])
  acquired=l.rows[0]?.ok===true
  if(!acquired)throw Error('Importação já em execução.')
  const previous=await pool.query("SELECT id,status FROM import_jobs WHERE store_id=$1 AND source_host=$2 AND source_url=$3 AND status NOT IN ('failed','cancelled') ORDER BY created_at DESC LIMIT 1",[store.id,marker,source])
  let jobId=previous.rows[0]?.id
  if(previous.rows[0]?.status==='completed'){log('fim',{status:'already_completed',jobId});return}
  if(!jobId){
   jobId=crypto.randomUUID()
   const client=await pool.connect()
   try{
    await client.query('BEGIN')
    // Insert raw candidates and processing job together, preventing generic scanner races.
    await client.query("INSERT INTO import_jobs(id,store_id,source_url,source_host,status,platform,progress,result_count,pages_scanned) VALUES($1,$2,$3,$4,'processing','vnda-rss',95,$5,1)",[jobId,store.id,source,marker,eligible.length])
    const batch=eligible.map(r=>({id:crypto.randomUUID(),source_key:crypto.createHash('sha256').update(r.external_id).digest('hex'),source_url:r.source_url,raw_data:r}))
    for(let i=0;i<batch.length;i+=100)await client.query('INSERT INTO import_candidates(id,job_id,store_id,source_key,source_url,raw_data) SELECT x.id,$1,$2,x.source_key,x.source_url,x.raw_data FROM jsonb_to_recordset($3::jsonb) AS x(id text,source_key text,source_url text,raw_data jsonb)',[jobId,store.id,JSON.stringify(batch.slice(i,i+100))])
    await client.query('COMMIT')
   }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
  }
  const deadline=Date.now()+1800000
  while(Date.now()<deadline){
   const q=await pool.query('SELECT status,error,result_count,normalized_count,selected_count FROM import_jobs WHERE id=$1 AND store_id=$2 AND source_host=$3',[jobId,store.id,marker])
   if(q.rowCount!==1)throw Error('Job não pertence à Pijamma.')
   const j=q.rows[0]
   if(j.status==='review'){
    log('fim',{jobId,status:'review_ready',captured:j.result_count,normalized:j.normalized_count,selected:j.selected_count,note:'Catálogo geral disponível para revisão. Confirme tamanhos e preços promocionais antes de publicar.'})
    return
   }
   if(j.status==='completed'){log('fim',{jobId,status:'already_completed'});return}
   if(j.status!=='processing')throw Error(j.error||'Estado inesperado: '+j.status)
   await processNormalizationJob(jobId)
   await sleep(2500)
  }
  throw Error('Tempo limite; reexecute para retomar.')
 }finally{if(acquired)await guard.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)',[lock]).catch(()=>{});guard.release()}
}
try{await main()}catch(e){console.error('[pijamma-feed] ERRO:',String(e.message||e).slice(0,500));process.exitCode=1}finally{await pool.end()}
