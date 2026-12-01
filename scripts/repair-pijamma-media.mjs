// Repair only photos of the original Pijamma feed job. Preview is read-only.
import crypto from 'node:crypto'
import pg from 'pg'
import sharp from 'sharp'
import { fetchBestImportImage } from '../server/import-media-localizer.mjs'

const JOB='2adc27ef-7931-4a92-bd40-60fdeb5d6e1e'
const OWNER='pijammastore100@gmail.com'
const SOURCE='https://www.pijamma.com.br/products_google.rss'
const apply=process.argv.slice(2).includes('--apply')
if(process.argv.slice(2).some(a=>a!=='--apply'))throw Error('Use sem argumentos para diagnosticar, ou --apply para recuperar fotos.')
if(!process.env.DATABASE_URL)throw Error('Execute no container da ShopVax.')
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:5,connectionTimeoutMillis:10000})
const log=(stage,value)=>console.log('[pijamma-fotos] '+stage+' '+JSON.stringify(value))
const array=v=>Array.isArray(v)?v:[]
const unique=v=>[...new Set(v.filter(x=>typeof x==='string'&&x.trim()))]
function originalUrls(raw){
  return unique(array(raw?.images)).filter(v=>{
    try{const u=new URL(v);return u.protocol==='https:'&&u.hostname==='cdn.vnda.com.br'&&!u.username&&!u.password&&!u.port&&u.pathname.startsWith('/pijamma/')}catch{return false}
  }).slice(0,30)
}
function localId(url){return /^\/media\/([A-Za-z0-9_-]+)$/.exec(String(url||''))?.[1]||''}
function mediaUrls(data){return unique([data?.media_url,...array(data?.images)])}
function badMedia(data,valid,originals){
  if(data?.media_type==='video')return false
  const urls=mediaUrls(data)
  if(!urls.length)return true
  // Don't replace unrelated external/manual photographs.
  if(urls.some(u=>!localId(u)&&!originals.includes(u)))return false
  return !urls.some(u=>valid.has(localId(u))) || !valid.has(localId(data?.media_url))
}
async function assetsFor(q,storeId,urls){
 const ids=unique(urls.map(localId))
 if(!ids.length)return new Set()
 const r=await q('SELECT id FROM media_assets WHERE store_id=$1 AND id=ANY($2::text[]) AND mime_type LIKE \'image/%\' AND byte_size>0 AND octet_length(data)>0',[storeId,ids])
 return new Set(r.rows.map(x=>x.id))
}
async function fetchVerified(url){
 const f=await fetchBestImportImage(url)
 const m=await sharp(f.buffer,{failOn:'error',limitInputPixels:100000000}).metadata()
 if(!(m.width>0&&m.height>0))throw Error('Arquivo sem dimensões válidas.')
 const mime={jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',heif:'image/avif',avif:'image/avif'}[m.format]
 if(!mime)throw Error('Formato de imagem não suportado.')
 return {...f,mimeType:mime,width:m.width,height:m.height}
}
async function persist(storeId,url){
 const cached=await pool.query("SELECT id FROM media_assets WHERE store_id=$1 AND source_url=$2 AND mime_type LIKE 'image/%' AND byte_size>0 AND octet_length(data)>0",[storeId,url])
 if(cached.rowCount)return '/media/'+cached.rows[0].id
 const f=await fetchVerified(url)
 const id=crypto.randomUUID()
 const file=new URL(url).pathname.split('/').at(-1).slice(0,255)
 const result=await pool.query("INSERT INTO media_assets(id,store_id,mime_type,original_name,byte_size,data,source_url) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(store_id,source_url) WHERE source_url IS NOT NULL DO NOTHING RETURNING id",[id,storeId,f.mimeType,file,f.buffer.length,f.buffer,url])
 if(result.rowCount)return '/media/'+result.rows[0].id
 const existing=await pool.query("SELECT id FROM media_assets WHERE store_id=$1 AND source_url=$2 AND mime_type LIKE 'image/%' AND byte_size>0 AND octet_length(data)>0",[storeId,url])
 if(!existing.rowCount)throw Error('Já existe mídia inválida para a URL; não sobrescrita automaticamente.')
 return '/media/'+existing.rows[0].id
}
async function main(){
 const d=await pool.query("SELECT s.id AS store_id,s.name,s.slug,j.id AS job_id,j.status,j.target_catalog_id,j.published_count,j.selected_count,j.skipped_no_image_count,j.error FROM stores s JOIN users u ON u.id=s.owner_id JOIN import_jobs j ON j.store_id=s.id WHERE lower(u.email)=$1 AND s.slug='pijamma-store' AND j.id=$2 AND j.source_host='pijamma-feed-v1' AND j.source_url=$3",[OWNER,JOB,SOURCE])
 if(d.rowCount!==1)throw Error('Conta/importação original não encontrada.')
 const dest=d.rows[0],storeId=dest.store_id
 log('destino',{name:dest.name,slug:dest.slug,job:JOB,status:dest.status,published:dest.published_count,selected:dest.selected_count,skipped:dest.skipped_no_image_count,error:dest.error,mode:apply?'repair':'preview'})
 if(!['review','completed'].includes(dest.status))throw Error('Importação fora de revisão/concluída; não modificar.')
 const rows=(await pool.query("SELECT n.id AS row_id,n.selected,n.publish_result,n.published_product_id,n.updated_at::text AS revision,COALESCE(n.review_data,n.normalized_data) AS review,c.raw_data AS raw,p.id AS product_id,p.sku,p.media_url,p.media_type,p.images,p.updated_at::text AS product_revision,cp.media_override,cp.visible,cp.updated_at::text AS catalog_revision FROM import_normalized_products n JOIN import_candidates c ON c.id=n.source_candidate_id AND c.job_id=n.job_id AND c.store_id=n.store_id LEFT JOIN products p ON p.id=n.published_product_id AND p.store_id=n.store_id LEFT JOIN catalog_products cp ON cp.product_id=p.id AND cp.catalog_id=$3 WHERE n.job_id=$1 AND n.store_id=$2 ORDER BY n.id",[JOB,storeId,dest.target_catalog_id])).rows
 const q=pool.query.bind(pool)
 const refs=rows.flatMap(r=>[...mediaUrls(r),...mediaUrls(r.review),...mediaUrls(r.media_override)])
 const valid=await assetsFor(q,storeId,refs)
 const tasks=[]
 let noSource=0,unmapped=0,protectedMedia=0
 const seen=new Set()
 for(const row of rows){
   const raw=row.raw||{}, urls=originalUrls(raw), sku='PIJ-FEED-'+String(raw.external_id||'')
   if(!urls.length||!/^PIJ-FEED-\d+$/.test(sku)||String(row.review?.sku||'').toLowerCase()!==sku.toLowerCase()){noSource++;continue}
   if(dest.status==='completed'){
     if(!row.product_id||String(row.sku||'').toLowerCase()!==sku.toLowerCase()||seen.has(row.product_id)){unmapped++;continue}
     seen.add(row.product_id)
     const productBad=badMedia(row,valid,urls)
     const hasOverride=!!row.media_override&&(mediaUrls(row.media_override).length>0)
     const overrideBad=hasOverride&&badMedia(row.media_override,valid,urls)
     // A missing override is not itself a defect: storefront falls back to product media.
     const activeCatalogBad=row.visible===true&&overrideBad
     if(productBad||activeCatalogBad)tasks.push({row,urls,productBad,catalogBad:activeCatalogBad})
     else protectedMedia++
   }else if((row.selected||row.publish_result==='skipped_no_image')&&badMedia(row.review,valid,urls))tasks.push({row,urls,reviewBad:true})
 }
 log('diagnostico',{rows:rows.length,withSource:rows.length-noSource,missingSource:noSource,unmapped,alreadyGoodOrProtected:protectedMedia,repairable:tasks.length,validLocalAssets:valid.size,missingProductMedia:tasks.filter(t=>t.productBad).length,brokenCatalogOverride:tasks.filter(t=>t.catalogBad).length,reviewToLocalize:tasks.filter(t=>t.reviewBad).length})
 if(!apply){
   const samples=unique((tasks.length?tasks:rows.map(row=>({urls:originalUrls(row.raw)}))).flatMap(t=>t.urls)).slice(0,3)
   for(const url of samples){try{const f=await fetchVerified(url);log('amostra',{status:'ok',mime:f.mimeType,bytes:f.buffer.length,width:f.width,height:f.height})}catch(e){log('amostra',{status:'error',error:String(e.message).slice(0,300)})}}
   return
 }
 if(!tasks.length)return
 const guard=await pool.connect()
 let locked=false
 const key='pijamma-photos:'+JOB
 try{
   locked=(await guard.query('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok',[key])).rows[0].ok===true
   if(!locked)throw Error('Recuperação já está em execução.')
   let repaired=0,failed=0,photos=0,conflicts=0
   // Run at most three products in parallel; no retries against a denied CDN.
   const queue=[...tasks]
   async function worker(){
     while(queue.length){
       const t=queue.shift(),row=t.row
       try{
         const current=await pool.query('SELECT status FROM import_jobs WHERE id=$1 AND store_id=$2',[JOB,storeId])
         if(current.rows[0]?.status!==dest.status)throw Error('Status da importação mudou; interrompa e revise.')
         const recovered=[]
         for(const url of t.urls){try{recovered.push(await persist(storeId,url))}catch(e){log('foto_falhou',{sku:row.review.sku,error:String(e.message).slice(0,200)})}}
         const imgs=unique(recovered)
         if(!imgs.length){failed++;continue}
         const verified=await assetsFor(q,storeId,imgs)
         const good=imgs.filter(u=>verified.has(localId(u)))
         if(!good.length){failed++;continue}
         const client=await pool.connect()
         try{
           await client.query('BEGIN')
           await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',['scanner-publish-job:'+JOB])
           const j=await client.query('SELECT status FROM import_jobs WHERE id=$1 AND store_id=$2 FOR UPDATE',[JOB,storeId])
           if(j.rows[0]?.status!==dest.status)throw Error('Status da importação mudou.')
           if(t.reviewBad){
             const review={...row.review,media_url:good[0],media_type:'image',images:good}
             const r=await client.query("UPDATE import_normalized_products SET review_data=$1::jsonb,warnings=warnings-'missing_image',updated_at=now(),review_updated_at=now() WHERE id=$2 AND job_id=$3 AND store_id=$4 AND updated_at::text=$5",[JSON.stringify(review),row.row_id,JOB,storeId,row.revision])
             if(r.rowCount!==1)throw Error('Revisão mudou durante a recuperação.')
           }else{
             const p=await client.query('SELECT id FROM products WHERE id=$1 AND store_id=$2 AND sku=$3 AND updated_at::text=$4 FOR UPDATE',[row.product_id,storeId,row.sku,row.product_revision])
             if(p.rowCount!==1)throw Error('Produto alterado durante a recuperação.')
             if(t.productBad){
               const existing=mediaUrls(row).filter(u=>valid.has(localId(u)))
               const merged=unique([...existing,...good]).slice(0,40)
               await client.query("UPDATE products SET media_url=$1,media_type='image',images=$2::jsonb,updated_at=now() WHERE id=$3 AND store_id=$4",[merged[0],JSON.stringify(merged),row.product_id,storeId])
             }
             if(t.catalogBad){
               const merged=unique([...mediaUrls(row.media_override).filter(u=>valid.has(localId(u))),...good]).slice(0,40)
               const override={...row.media_override,media_url:merged[0],media_type:'image',images:merged}
               const c=await client.query('UPDATE catalog_products cp SET media_override=$1::jsonb,updated_at=now() FROM catalogs cat WHERE cp.catalog_id=$2 AND cp.product_id=$3 AND cp.visible=true AND cp.updated_at::text=$4 AND cat.id=cp.catalog_id AND cat.store_id=$5',[JSON.stringify(override),dest.target_catalog_id,row.product_id,row.catalog_revision,storeId])
               if(c.rowCount!==1)throw Error('Catálogo alterado durante a recuperação.')
             }
           }
           await client.query('COMMIT')
           repaired++;photos+=good.length
           log('produto_ok',{sku:row.review.sku,photos:good.length,done:repaired+failed+conflicts,total:tasks.length})
         }catch(e){await client.query('ROLLBACK').catch(()=>{});conflicts++;log('conflito',{sku:row.review.sku,error:String(e.message).slice(0,200)})}finally{client.release()}
       }catch(e){failed++;log('produto_falhou',{sku:row.review.sku,error:String(e.message).slice(0,200)})}
     }
   }
   await Promise.all(Array.from({length:Math.min(3,tasks.length)},worker))
   log('fim',{repaired,failed,conflicts,photos,reviewOnly:dest.status==='review',note:'Nenhum produto criado, excluído ou republicado. Preços, descrições, SKUs, variações e seleção preservados.'})
   if(failed||conflicts)process.exitCode=1
 }finally{if(locked)await guard.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)',[key]).catch(()=>{});guard.release()}
}
try{await main()}catch(e){console.error('[pijamma-fotos] ERRO:',String(e.message).slice(0,500));process.exitCode=1}finally{await pool.end()}
