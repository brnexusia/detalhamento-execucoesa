import assert from 'node:assert/strict'
import pg from 'pg'
import sharp from 'sharp'

const { Pool } = pg
const base = process.env.BASE_URL || 'http://127.0.0.1:3000'
const db = new Pool({ connectionString: process.env.DATABASE_URL })

async function waitForServer() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { const response = await fetch(`${base}/health`); if (response.ok) return } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('Servidor não ficou pronto.')
}

async function register() {
  const response = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Teste Catálogos', email: `catalog-${Date.now()}-${Math.random()}@example.test`, password: 'scanner1234', storeName: `Loja Catálogo ${Date.now()}`, whatsapp: '5511999999999', planCode: 'bronze' }),
  })
  assert.equal(response.status, 201)
  const body = await response.json()
  return { cookie: response.headers.get('set-cookie')?.split(';')[0], storeSlug: body.storeSlug }
}

async function admin(path, cookie, options = {}) {
  return fetch(`${base}${path}`, { ...options, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(options.headers || {}) } })
}

try {
  await waitForServer()
  const account = await register()
  // Nenhuma conta recém-criada pode exibir o número administrativo como vendedora.
  let publicResponse = await fetch(`${base}/api/public/store/${account.storeSlug}`, {
    headers: { 'User-Agent':'Mozilla/5.0 ShopvaxSellerNone', 'X-Forwarded-For':'203.0.113.212' },
  })
  assert.equal(publicResponse.status, 200)
  const withoutSeller = await publicResponse.json()
  assert.equal(withoutSeller.seller.phone, '', 'Sem vendedora o WhatsApp administrativo não é exibido')
  assert.notEqual(withoutSeller.seller.phone, withoutSeller.store.whatsapp)

  const seller = await admin('/api/admin/sellers', account.cookie, {
    method: 'POST',
    body: JSON.stringify({ name: 'Vendedora Catálogo', phone: '5511987700456', isActive: true }),
  })
  assert.equal(seller.status, 201, 'Para criar pedido a loja deve ter vendedora ativa')
  const sellerData = (await seller.json()).seller
  publicResponse = await fetch(`${base}/api/public/store/${account.storeSlug}`, {
    headers: { 'User-Agent':'Mozilla/5.0 ShopvaxSellerAssigned', 'X-Forwarded-For':'203.0.113.213' },
  })
  assert.equal(publicResponse.status,200)
  const withSeller = await publicResponse.json()
  assert.equal(withSeller.seller.phone,'5511987700456', 'URL geral atribui vendedora ativa')
  assert.equal(withSeller.seller.id,sellerData.id)
  assert.notEqual(withSeller.seller.phone,withSeller.store.whatsapp)

  publicResponse = await fetch(`${base}/api/public/store/${account.storeSlug}/vendedora-inativa`, {
    headers: { 'User-Agent':'Mozilla/5.0 ShopvaxSellerReassigned', 'X-Forwarded-For':'203.0.113.214' },
  })
  assert.equal(publicResponse.status,200)
  assert.equal((await publicResponse.json()).seller.id,sellerData.id, 'Link inválido deve redistribuir para vendedora ativa')
  const sourceImage = await sharp({
    create: { width: 1200, height: 600, channels: 3, background: '#d8d1c4' },
  }).jpeg({ quality: 90 }).toBuffer()
  const form = new FormData()
  form.append('file', new Blob([sourceImage], { type: 'image/jpeg' }), 'catalogo.jpg')
  let response = await fetch(`${base}/api/admin/upload`, {
    method: 'POST',
    headers: { Cookie: account.cookie },
    body: form,
  })
  assert.equal(response.status, 201)
  const uploaded = await response.json()
  assert.equal(uploaded.type, 'image')
  assert.equal(uploaded.variants, undefined, 'upload normal não deve gerar versões redimensionadas')

  response = await fetch(`${base}${uploaded.url}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/jpeg')
  const originalMeta = await sharp(Buffer.from(await response.arrayBuffer())).metadata()
  assert.equal(originalMeta.width, 1200)
  assert.equal(originalMeta.height, 600)

  response = await admin('/api/admin/products', account.cookie, {
    method: 'POST', body: JSON.stringify({ sku: 'CAT-001', name: 'Produto Multi', description: 'Teste', price: 100, category: 'Teste', mediaUrl: uploaded.url, mediaType: 'image', pack: '', variations: [], active: true }),
  })
  assert.equal(response.status, 201)
  const product = (await response.json()).product

  response = await admin('/api/admin/catalogs', account.cookie)
  assert.equal(response.status, 200)
  let list = await response.json()
  assert.equal(list.catalogs.length, 1)
  assert.equal(list.catalogs[0].isDefault, true)

  response = await admin('/api/admin/catalogs', account.cookie, {
    method: 'POST', body: JSON.stringify({ name: 'Varejo Especial', kind: 'varejo', minimumOrder: 100 }),
  })
  assert.equal(response.status, 201)
  const catalog = (await response.json()).catalog

  response = await admin(`/api/admin/catalogs/${catalog.id}`, account.cookie, {
    method: 'PATCH', body: JSON.stringify({ items: [{ productId: product.id, priceOverride: 55, visible: true }] }),
  })
  assert.equal(response.status, 200)

  response = await fetch(`${base}/api/public/store/${account.storeSlug}?catalog=${catalog.slug}&limit=500`, { headers: { 'User-Agent': 'Mozilla/5.0 BusinessCatalogTest', 'X-Forwarded-For': '203.0.113.73' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.match(response.headers.get('x-robots-tag') || '', /noindex/)
  const page = await response.json()
  assert.equal(page.activeCatalog.slug, catalog.slug)
  assert.equal(page.store.minimumOrder, 100)
  assert.equal(page.products.find((item) => item.id === product.id).price, 55)
  assert.equal(page.page.limit, 24, 'proteção de paginação deve continuar ativa')

  response = await admin(`/api/admin/catalogs/${catalog.id}/pdf`, account.cookie, { method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/pdf')
  assert.match(response.headers.get('content-disposition') || '', /shopvax\.pdf/i)
  const pdfBuffer = Buffer.from(await response.arrayBuffer())
  assert.equal(pdfBuffer.subarray(0, 4).toString('ascii'), '%PDF')
  assert.ok(pdfBuffer.length > 1500, 'PDF deve conter layout e produto')

  response = await admin('/api/admin/products/pdf', account.cookie, { method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/pdf')
  assert.match(response.headers.get('content-disposition') || '', /shopvax\.pdf/i)
  const productsPdfBuffer = Buffer.from(await response.arrayBuffer())
  assert.equal(productsPdfBuffer.subarray(0, 4).toString('ascii'), '%PDF')
  assert.ok(productsPdfBuffer.length > 1500, 'PDF direto de produtos deve conter o catálogo')

  response = await fetch(`${base}/api/business/orders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ storeSlug: account.storeSlug, catalogSlug: catalog.slug, items: [{ productId: product.id, quantity: 2, selections: {} }] }),
  })
  assert.equal(response.status, 201, 'pedido deve usar mínimo do catálogo')
  const order = await response.json()
  const dbOrder = (await db.query('SELECT total,catalog_id,items FROM orders WHERE id=$1', [order.orderId])).rows[0]
  assert.equal(Number(dbOrder.total), 110)
  assert.equal(dbOrder.catalog_id, catalog.id)
  assert.equal(dbOrder.items[0].description, 'Teste')
  assert.equal(dbOrder.items[0].imageUrl, 'https://shopvax.com.br' + uploaded.url)
  const orderText = new URL(order.whatsappUrl).searchParams.get('text')
  assert.doesNotMatch(orderText, /ID:|Descrição:|Foto:/)
  assert.match(orderText, /Valor unitário:/)
  assert.match(orderText, /Total do item:/)

  response = await admin(`/api/admin/catalogs/${catalog.id}`, account.cookie, {
    method: 'PATCH', body: JSON.stringify({ items: [{ productId: product.id, priceOverride: 55, visible: false }] }),
  })
  assert.equal(response.status, 200)
  response = await fetch(`${base}/api/public/store/${account.storeSlug}?catalog=${catalog.slug}`, { headers: { 'User-Agent': 'Mozilla/5.0 BusinessCatalogTest2', 'X-Forwarded-For': '203.0.113.74' } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).products.some((item) => item.id === product.id), false, 'visibilidade deve ser independente por catálogo')

  response = await fetch(`${base}/api/public/store/${account.storeSlug}`, { headers: { 'User-Agent': 'Mozilla/5.0 BusinessCatalogDefault', 'X-Forwarded-For': '203.0.113.75' } })
  assert.equal(response.status, 200)
  const defaultPage = await response.json()
  assert.equal(defaultPage.products.find((item) => item.id === product.id).price, 100, 'catálogo principal preserva preço base')

  response = await admin('/api/admin/products', account.cookie, {
    method: 'POST', body: JSON.stringify({ sku: 'CAT-002', name: 'Produto Lote', description: 'Teste', price: 80, category: 'Teste', mediaUrl: '', mediaType: 'image', pack: '', variations: [], active: true }),
  })
  assert.equal(response.status, 201)
  const secondProduct = (await response.json()).product

  const sortedHeaders = { 'User-Agent': 'Mozilla/5.0 BusinessCatalogSort', 'X-Forwarded-For': '203.0.113.76' }
  response = await fetch(`${base}/api/public/store/${account.storeSlug}?sort=price_asc&limit=1`, { headers: sortedHeaders })
  assert.equal(response.status, 200)
  const lowPricePage = await response.json()
  // Rotas públicas podem entregar simultaneamente cookie de visitante e vendedora.
  // O cursor é vinculado à identidade do visitante: preserve ambos nas próximas páginas.
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean)
  const visitorCookie = setCookies.map(value => String(value).split(';')[0]).filter(Boolean).join('; ')
  assert.match(visitorCookie, /atacado_public=/, 'Cursor precisa preservar o cookie real do visitante')
  assert.equal(lowPricePage.products[0].id, secondProduct.id, 'menor preço deve vir primeiro')
  assert.ok(lowPricePage.page.nextCursor)
  response = await fetch(`${base}/api/public/store/${account.storeSlug}?sort=price_asc&limit=1&cursor=${encodeURIComponent(lowPricePage.page.nextCursor)}`, { headers: { ...sortedHeaders, cookie: visitorCookie } })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).products[0].id, product.id, 'cursor deve seguir preço ascendente')
  response = await fetch(`${base}/api/public/store/${account.storeSlug}?sort=price_desc&limit=1`, { headers: sortedHeaders })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).products[0].id, product.id, 'maior preço deve vir primeiro')
  response = await fetch(`${base}/api/public/store/${account.storeSlug}?sort=price_desc&limit=1&cursor=${encodeURIComponent(lowPricePage.page.nextCursor)}`, { headers: { ...sortedHeaders, cookie: visitorCookie } })
  assert.equal(response.status, 400, 'cursor de outra ordenação deve ser rejeitado')

  // Alex's reported regression: a selection must transfer every product,
  // with independent catalog membership and no duplicate stock records.
  response = await admin('/api/admin/catalogs', account.cookie, {
    method:'POST', body:JSON.stringify({name:'Transferência de teste',kind:'varejo'}),
  })
  assert.equal(response.status,201)
  const transferTarget=(await response.json()).catalog
  const ids=[product.id,secondProduct.id]
  const transferPath='/api/admin/catalogs/'+transferTarget.id+'/transfer-members'
  const sourceId=defaultPage.activeCatalog.id
  response=await admin(transferPath,account.cookie,{method:'POST',body:JSON.stringify({ids,sourceCatalogId:sourceId,move:false})})
  assert.equal(response.status,200)
  assert.equal((await response.json()).changed,ids.length)
  const membership=await db.query('SELECT product_id,visible FROM catalog_products WHERE catalog_id=$1 AND product_id=ANY($2::text[])',[transferTarget.id,ids])
  assert.equal(membership.rowCount,ids.length)
  assert.ok(membership.rows.every(row=>row.visible))
  response=await admin(transferPath,account.cookie,{method:'POST',body:JSON.stringify({ids:[...ids,'foreign-product-invalid'],sourceCatalogId:sourceId,move:false})})
  assert.equal(response.status,409,'um item inválido não pode causar transferência parcial')
  response=await admin(transferPath,account.cookie,{method:'POST',body:JSON.stringify({ids,sourceCatalogId:sourceId,move:true})})
  assert.equal(response.status,400,'o catálogo geral não pode ser esvaziado pela transferência')
  response=await admin('/api/admin/catalogs/'+catalog.id+'/transfer-members',account.cookie,{method:'POST',body:JSON.stringify({ids,sourceCatalogId:transferTarget.id,move:true})})
  assert.equal(response.status,200)
  assert.equal((await response.json()).changed,ids.length)
  const moved=await db.query('SELECT product_id,visible FROM catalog_products WHERE catalog_id=$1 AND product_id=ANY($2::text[])',[transferTarget.id,ids])
  assert.equal(moved.rowCount,ids.length)
  assert.ok(moved.rows.every(row=>row.visible===false))
  const stockRows=await db.query('SELECT id,price FROM products WHERE id=ANY($1::text[])',[ids])
  assert.equal(stockRows.rowCount,ids.length)
  assert.equal(Number(stockRows.rows.find(row=>row.id===product.id).price),100)
  assert.equal(Number(stockRows.rows.find(row=>row.id===secondProduct.id).price),80)

  response = await admin('/api/admin/products/bulk-delete', account.cookie, {
    method: 'POST',
    body: JSON.stringify({ ids: [product.id, secondProduct.id, 'produto-de-outra-loja-inexistente'] }),
  })
  assert.equal(response.status, 200)
  const bulkDelete = await response.json()
  assert.equal(bulkDelete.deleted, 2)
  assert.deepEqual(new Set(bulkDelete.ids), new Set([product.id, secondProduct.id]))

  response = await admin('/api/admin/bootstrap', account.cookie)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).products.length, 0, 'exclusão em massa deve remover somente os produtos da própria loja')

  console.log('[business module 3] catalogs + pdf + bulk product delete: ok')
} finally { await db.end() }
