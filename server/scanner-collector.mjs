import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isPublicAddress } from './network-egress-policy.mjs'
import { retryScannerRequest } from './scanner-network-retry.mjs'
export { isPublicAddress } from './network-egress-policy.mjs'
import { gunzipSync } from 'node:zlib'
import { load } from 'cheerio'
import { detectStorefrontPlatform, extractFacilZapRuntime, facilZapProducts, extractFacilZapDetailProduct, parseVestiContext, vestiProducts, isZapFacilCatalogPage } from './scanner-platforms.mjs'
import { collectDirectedSitemap, collectTrayPublic, parseVestiCompanyId, enrichVestiCandidate } from './scanner-platform-collectors.mjs'
import { collectGopage } from './scanner-gopage.mjs'
import { isAlexandreBijouxStorefront, collectAlexandreBijoux } from './scanner-alexandre-bijoux.mjs'
import { collectSharedPhotos, sharedPhotoSourceKind } from './scanner-photo-albums.mjs'
import { collectWhatsAppCatalog, whatsappCatalogPhone } from './scanner-uazapi-catalog.mjs'
import { collectVtexPublic } from './scanner-vtex-public.mjs'

// Produção não possui teto artificial de produtos/páginas. Limites só são usados quando
// explicitamente informados (testes, diagnóstico ou operação controlada).
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const SITEMAP_MAX_RESPONSE_BYTES = 64 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 12000
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0 Safari/537.36'
const MAX_PRODUCT_IMAGES = 40

async function resolvePublicAddress(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true })
  const publicRecord = records.find((record) => isPublicAddress(record.address))
  if (!publicRecord) throw new Error('O domínio informado não aponta para um endereço público permitido.')
  return publicRecord
}

export async function safeRequest(input, options = {}) {
  const url = input instanceof URL ? new URL(input) : new URL(String(input))
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('O scanner aceita somente páginas http ou https.')
  if (url.username || url.password) throw new Error('URL com credenciais não é permitida.')
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('Porta personalizada não é permitida.')

  const resolved = await resolvePublicAddress(url.hostname)
  const requestImpl = url.protocol === 'https:' ? https.request : http.request
  const maxBytes = Number(options.maxBytes || MAX_RESPONSE_BYTES)
  const redirects = Number(options.redirects || 0)
  const method = String(options.method || 'GET').toUpperCase()
  if (!['GET', 'POST'].includes(method)) throw new Error('Método HTTP não permitido pelo scanner.')
  const body = options.body == null ? null : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
  if (body && body.length > 64 * 1024) throw new Error('Corpo da requisição maior que o limite seguro do scanner.')
  if (redirects > 5) throw new Error('A loja redirecionou vezes demais.')

  return new Promise((resolve, reject) => {
    const headers = {
      'user-agent': USER_AGENT,
      accept: options.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.5',
      'accept-encoding': 'identity',
      ...(options.headers && typeof options.headers === 'object' ? options.headers : {}),
    }
    if (body && !headers['content-length']) headers['content-length'] = String(body.length)
    const request = requestImpl({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      servername: url.hostname,
      headers,
      lookup: (_hostname, lookupOptions, callback) => {
        if (lookupOptions?.all) callback(null, [{ address: resolved.address, family: resolved.family }])
        else callback(null, resolved.address, resolved.family)
      },
      timeout: Number(options.timeout || REQUEST_TIMEOUT_MS),
    }, async (response) => {
      const status = Number(response.statusCode || 0)
      if (options.followRedirects !== false && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume()
        try {
          const target = new URL(response.headers.location, url)
          resolve(await safeRequest(target, { ...options, redirects: redirects + 1 }))
        } catch (error) {
          reject(error)
        }
        return
      }

      const chunks = []
      let size = 0
      let finished = false
      response.on('error', reject)
      response.on('aborted', () => {
        const failure = new Error('Resposta interrompida durante a leitura da página.')
        failure.code = 'ECONNRESET'
        reject(failure)
        request.destroy(failure)
      })
      response.on('close', () => {
        if (!finished) {
          const failure = new Error('Resposta interrompida antes de terminar a página.')
          failure.code = 'ECONNRESET'
          reject(failure)
          request.destroy(failure)
        }
      })
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > maxBytes) {
          request.destroy(new Error('Resposta maior que o limite seguro do scanner.'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        finished = true
        let buffer = Buffer.concat(chunks)
        const gzip = String(response.headers['content-encoding'] || '').toLowerCase().includes('gzip') || url.pathname.toLowerCase().endsWith('.gz')
        if (gzip) {
          try {
            buffer = gunzipSync(buffer, { maxOutputLength: Number(options.maxOutputBytes || Math.max(maxBytes, SITEMAP_MAX_RESPONSE_BYTES)) })
          } catch {
            reject(new Error('Não foi possível descompactar o sitemap da loja.'))
            return
          }
        }
        const binaryResponse = options.responseType === 'buffer'
        const body = binaryResponse ? '' : buffer.toString('utf8')
        resolve({
          status,
          ok: status >= 200 && status < 300,
          url: url.toString(),
          contentType: String(response.headers['content-type'] || '').toLowerCase(),
          headers: response.headers,
          body,
          buffer: binaryResponse ? buffer : undefined,
        })
      })
    })
    request.on('timeout', () => request.destroy(new Error('A página demorou demais para responder.')))
    request.on('error', reject)
    if (body) request.write(body)
    request.end()
  })
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

export function extractSitemapLocations(xml) {
  const locations = []
  const pattern = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi
  let match
  while ((match = pattern.exec(String(xml || '')))) {
    const value = decodeXml(match[1].trim())
    if (value) locations.push(value)
  }
  return locations
}

export function detectPlatform(html, sourceUrl = '') {
  return detectStorefrontPlatform(html, sourceUrl)
}

/**
 * Canonical public URL verified on 2026-12-21 by opening the original Vesti
 * sharing link in a regular browser. The merchant's public storefront redirects
 * to the same catalogue, with the exact same company/catalogue identifiers.
 * This is a narrow redirect correction, not a fallback around access controls.
 * Never guess new merchant domains or bypass a 401/403 on the canonical site.
 */
const VERIFIED_VESTI_CATALOG_REDIRECTS = new Map([
  ['v.vesti.mobi/l2m/catalogo/3d65968050c8488', 'atacado.l2mgirls.com'],
])

function canonicalVestiCatalogUrl(input) {
  let url
  try { url = new URL(input) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null
  const key = url.hostname.toLowerCase() + url.pathname.replace(/\/$/, '')
  const host = VERIFIED_VESTI_CATALOG_REDIRECTS.get(key)
  if (!host) return null
  url.hostname = host
  return url.toString()
}

function explicitVestiContext(input) {
  let url
  try { url = new URL(input) } catch { return null }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  const knownCanonical = host === 'atacado.l2mgirls.com' &&
    /^\/l2m\/catalogo\/3d65968050c8488\/?$/.test(url.pathname)
  if (!knownCanonical && host !== 'vesti.co' && host !== 'v.vesti.mobi' &&
      !host.endsWith('.vesti.co') && !host.endsWith('.vesti.mobi')) return null
  return parseVestiContext(url.toString())
}

function catalogAccessError(response, provider, phase) {
  const status = Number(response?.status)
  if (status !== 401 && status !== 403) return null
  let host = ''
  try { host = new URL(response.url).hostname } catch {}
  const source = provider === 'vesti' ? 'O Vesti' : 'A loja de origem'
  const context = phase === 'api' ? 'na API do catálogo' : 'na vitrine'
  const error = new Error(source + ' negou o acesso ' + context + ' (HTTP ' + status +
    (host ? '; ' + host : '') + '). Confira se o catálogo está público e copie o link de compartilhamento atualizado. ' +
    'Se exigir login ou autorização, envie um catálogo PDF autorizado. Nenhum produto foi liberado para publicação.')
  error.code = 'CATALOG_ACCESS_DENIED'
  error.status = status
  return error
}


function facilZapJavascriptRedirect(html, currentUrl) {
  let host = ''
  try { host = new URL(currentUrl).hostname.toLowerCase() } catch { return '' }
  if (host !== 'facilzap.app.br' && !host.endsWith('.facilzap.app.br')) return ''
  const source = String(html || '')
  if (source.length > 4096) return ''
  const match = /(?:window\.)?location(?:\.href)?\s*=\s*['"](https?:\/\/[^'"]+)['"]/i.exec(source)
  if (!match) return ''
  try {
    const target = new URL(match[1])
    return ['http:', 'https:'].includes(target.protocol) ? target.toString() : ''
  } catch { return '' }
}

function asArray(value) {
  return value == null ? [] : Array.isArray(value) ? value : [value]
}

function uniqueStrings(values) {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))]
}

function absoluteUrl(value, baseUrl) {
  try { return value ? new URL(String(value), baseUrl).toString() : '' } catch { return '' }
}

function imagesFrom(value, baseUrl = '') {
  const result = []
  const visited = new Set()
  const add = (raw) => {
    const value = baseUrl ? absoluteUrl(raw, baseUrl) : String(raw || '').trim()
    if (value && !result.includes(value)) result.push(value)
  }
  const visit = (item) => {
    if (item == null || result.length >= MAX_PRODUCT_IMAGES) return
    if (typeof item === 'string') {
      add(item)
      return
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child)
      return
    }
    if (typeof item !== 'object' || visited.has(item)) return
    visited.add(item)
    for (const key of ['url', 'contentUrl', 'thumbnailUrl', 'src', 'imageUrl', 'image_url', 'original', 'large', 'full']) {
      if (typeof item[key] === 'string') add(item[key])
    }
    for (const key of ['image', 'images', 'media', 'gallery', 'thumbnail']) {
      if (item[key] != null) visit(item[key])
    }
  }
  visit(value)
  return uniqueStrings(result).slice(0, MAX_PRODUCT_IMAGES)
}

function bestSrcsetUrl(value, baseUrl) {
  const candidates = String(value || '')
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean)
  if (!candidates.length) return ''
  return absoluteUrl(candidates.at(-1), baseUrl)
}

function pageGalleryImages($, sourceUrl) {
  const result = []
  const seen = new Set()
  const add = (raw) => {
    const value = absoluteUrl(raw, sourceUrl)
    if (!value || seen.has(value)) return
    seen.add(value)
    result.push(value)
  }
  const addNode = (node) => {
    if (result.length >= MAX_PRODUCT_IMAGES) return
    const tag = String(node[0]?.tagName || '').toLowerCase()
    if (tag === 'meta') add(node.attr('content'))
    for (const attribute of ['src', 'data-src', 'data-lazy-src', 'data-original', 'data-image', 'data-image-url', 'data-zoom-image', 'data-large-image', 'data-full', 'data-full-image']) {
      add(node.attr(attribute))
    }
    for (const attribute of ['srcset', 'data-srcset']) add(bestSrcsetUrl(node.attr(attribute), sourceUrl))
    if (tag === 'a') {
      const href = node.attr('href')
      if (/\.(?:avif|webp|jpe?g|png|gif)(?:$|[?#])/i.test(String(href || ''))) add(href)
    }
  }

  $('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[itemprop="image"]').each((_index, element) => addNode($(element)))
  const selectors = [
    '[itemprop="image"]',
    '.product-gallery img', '.product-gallery a',
    '.product-images img', '.product-images a',
    '.product-image img', '.product-image a',
    '.product-media img', '.product-media a',
    '.product-thumbnails img', '.product-thumbnails a',
    '.product-thumbs img', '.product-thumbs a',
    '.produto-imagens img', '.produto-imagens a',
    '.produto-imagem img', '.produto-imagem a',
    '.produto-thumbs img', '.produto-thumbs a',
    '[data-product-gallery] img', '[data-product-gallery] a',
    '[data-product-images] img', '[data-product-images] a',
    '.gallery img', '.gallery a',
    '.swiper-slide img', '.slick-slide img', '.carousel-item img',
    '.item.active img', '.product_main img', '.product-detail img', '.product-page img',
  ]
  $(selectors.join(',')).each((_index, element) => {
    if (result.length < MAX_PRODUCT_IMAGES) addNode($(element))
  })
  return result.slice(0, MAX_PRODUCT_IMAGES)
}

function offerInfo(offers) {
  const list = asArray(offers).filter((item) => item && typeof item === 'object')
  const first = list[0] || {}
  const price = first.price ?? first.lowPrice ?? first.highPrice ?? ''
  return {
    price: price === '' ? null : Number(price),
    price_text: price === '' ? '' : String(price),
    currency: String(first.priceCurrency || ''),
    availability: String(first.availability || ''),
  }
}

function propertiesFromJsonLd(node) {
  const properties = []
  if (node.color) properties.push({ name: 'Cor', value: String(node.color) })
  if (node.size) properties.push({ name: 'Tamanho', value: String(node.size) })
  if (node.material) properties.push({ name: 'Material', value: String(node.material) })
  for (const property of asArray(node.additionalProperty)) {
    if (property?.name && property?.value != null) properties.push({ name: String(property.name), value: String(property.value) })
  }
  return properties
}

function productFromJsonLd(node, sourceUrl) {
  const offer = offerInfo(node.offers)
  const variants = asArray(node.hasVariant).filter(Boolean).map((variant) => ({
    name: String(variant.name || ''),
    sku: String(variant.sku || ''),
    color: String(variant.color || ''),
    size: String(variant.size || ''),
    images: imagesFrom(variant.image, sourceUrl),
    ...offerInfo(variant.offers),
    properties: propertiesFromJsonLd(variant),
  }))
  return {
    source_url: sourceUrl,
    external_id: String(node.productID || node.sku || ''),
    title: String(node.name || '').trim(),
    description: String(node.description || '').trim(),
    sku: String(node.sku || '').trim(),
    category: String(node.category || '').trim(),
    brand: typeof node.brand === 'string' ? node.brand : String(node.brand?.name || ''),
    images: imagesFrom(node.image, sourceUrl),
    variants,
    properties: propertiesFromJsonLd(node),
    ...offer,
    source: 'jsonld',
  }
}

function walkJsonLd(value, products, sourceUrl, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) walkJsonLd(item, products, sourceUrl, seen)
    return
  }
  const types = asArray(value['@type']).map((item) => String(item).toLowerCase())
  if (types.includes('product') || types.includes('productgroup')) {
    const product = productFromJsonLd(value, sourceUrl)
    if (product.title) products.push(product)
    return
  }
  if (Array.isArray(value['@graph'])) walkJsonLd(value['@graph'], products, sourceUrl, seen)
  for (const [key, child] of Object.entries(value)) {
    if (key === '@graph') continue
    if (child && typeof child === 'object') walkJsonLd(child, products, sourceUrl, seen)
  }
}

function selectOptions($) {
  const properties = []
  $('select').each((_index, element) => {
    const select = $(element)
    const label = select.attr('aria-label') || select.attr('name') || select.attr('id') || ''
    const name = String(label).replace(/[-_]/g, ' ').trim()
    if (!name) return
    const values = uniqueStrings(select.find('option').map((_i, option) => $(option).text().trim()).get())
      .filter((value) => !/^(selecione|escolha|select|choose)$/i.test(value))
      .slice(0, 50)
    if (values.length) properties.push({ name, values })
  })
  return properties.slice(0, 10)
}

function tableValue($, labels) {
  const wanted = labels.map((value) => value.toLowerCase())
  let found = ''
  $('tr').each((_index, row) => {
    if (found) return
    const cells = $(row).find('th,td')
    if (cells.length < 2) return
    const label = $(cells[0]).text().trim().toLowerCase().replace(/[:：]$/, '')
    if (wanted.includes(label)) found = $(cells[1]).text().trim()
  })
  return found
}

function inferCurrency(priceText) {
  const value = String(priceText || '')
  if (/R\$/i.test(value)) return 'BRL'
  if (value.includes('£')) return 'GBP'
  if (value.includes('€')) return 'EUR'
  if (value.includes('$')) return 'USD'
  return ''
}


function braavoPrice(value) {
  const raw = String(value ?? '').trim().replace(/\s/g, '').replace(',', '.')
  const number = Number(raw)
  return Number.isFinite(number) && number > 0 ? number : null
}

function braavoGalleryGroups($, sourceUrl) {
  const groups = new Map()
  $('[class*="js-produto-ver-foto-interno-"]').each((_index, element) => {
    const node = $(element)
    const className = String(node.attr('class') || '')
    const match = /(?:^|\s)js-produto-ver-foto-interno-(\d+)-(\d+)(?:\s|$)/.exec(className)
    if (!match) return
    const key = `${match[1]}-${match[2]}`
    const images = []
    const add = (raw) => {
      const value = absoluteUrl(raw, sourceUrl)
      if (value && !images.includes(value)) images.push(value)
    }
    node.find('a.tail-prod-ver-foto-link, a[data-fancybox="galeria-produtos"]').each((_i, anchor) => {
      const item = $(anchor)
      add(item.attr('data-src') || item.attr('href'))
    })
    if (!images.length) {
      node.find('img.tail-prod-ver-foto-imagem, img').each((_i, image) => {
        const item = $(image)
        add(bestSrcsetUrl(item.attr('srcset') || item.attr('data-srcset'), sourceUrl) || item.attr('data-src') || item.attr('src'))
      })
    }
    if (images.length) groups.set(key, { key, className, images: uniqueStrings(images).slice(0, 10) })
  })
  return groups
}

function enrichBraavoProduct($, product, sourceUrl) {
  const colorInputs = $('.js-tail-etapa-variacao-1-input[data-vari-id][data-vari-nome]')
  const galleries = braavoGalleryGroups($, sourceUrl)
  if (!colorInputs.length || !galleries.size) return product

  const colorById = new Map()
  const variants = []
  let productId = ''

  colorInputs.each((_index, element) => {
    const input = $(element)
    const colorId = String(input.attr('data-vari-id') || '').trim()
    const color = String(input.attr('data-vari-nome') || '').trim()
    const sourceProductId = String(input.attr('data-produto-id') || '').trim()
    const photosId = String(input.attr('data-fotos-id') || (sourceProductId && colorId ? `${sourceProductId}-${colorId}` : '')).trim()
    if (!colorId || !color) return
    productId ||= sourceProductId
    const images = galleries.get(photosId)?.images || galleries.get(`${sourceProductId}-${colorId}`)?.images || []
    colorById.set(colorId, { color, images })
    variants.push({
      external_id: `braavo-color-${colorId}`,
      title: color,
      sku: '',
      color,
      size: '',
      images,
      price: braavoPrice(input.attr('data-preco-por')),
      available: Number(input.attr('data-quantidade') || 0) > 0,
      properties: [{ name: 'Cor', value: color }],
    })
  })

  $('.js-tail-etapa-variacao-2-input[data-sku-id][data-vari-id][data-vari-nome]').each((_index, element) => {
    const input = $(element)
    const colorId = String(input.attr('data-vari-id') || '').trim()
    const size = String(input.attr('data-vari-nome') || '').trim()
    const skuId = String(input.attr('data-sku-id') || '').trim()
    const color = colorById.get(colorId)?.color || ''
    if (!color && !size) return
    const quantity = Number(input.attr('data-quantidade') || 0)
    variants.push({
      external_id: skuId || `braavo-sku-${colorId}-${String(input.attr('data-vari2-id') || size)}`,
      title: [color, size].filter(Boolean).join(' / '),
      sku: '',
      color,
      size,
      images: [],
      price: braavoPrice(input.attr('data-preco-por')),
      available: Number.isFinite(quantity) ? quantity > 0 : true,
      stock: Number.isFinite(quantity) ? Math.max(0, quantity) : null,
      properties: [
        color && { name: 'Cor', value: color },
        size && { name: 'Tamanho', value: size },
      ].filter(Boolean),
    })
  })

  let primaryImages = []
  $('[class*="js-produto-ver-foto-interno-"]').each((_index, element) => {
    if (primaryImages.length) return
    const node = $(element)
    const className = String(node.attr('class') || '')
    if (/\bescondido\b/.test(className)) return
    const match = /(?:^|\s)js-produto-ver-foto-interno-(\d+)-(\d+)(?:\s|$)/.exec(className)
    if (!match) return
    primaryImages = galleries.get(`${match[1]}-${match[2]}`)?.images || []
  })
  if (!primaryImages.length) primaryImages = galleries.values().next().value?.images || []

  return {
    ...product,
    external_id: String(product?.external_id || productId || '').trim(),
    images: primaryImages.length ? primaryImages : (Array.isArray(product?.images) ? product.images : []),
    variants: variants.length ? variants : (Array.isArray(product?.variants) ? product.variants : []),
    source: 'braavo-html',
  }
}

export function extractProductsFromHtml(html, sourceUrl) {
  const $ = load(String(html || ''))
  const products = []
  $('script[type="application/ld+json"]').each((_index, element) => {
    const text = $(element).text().trim()
    if (!text) return
    try { walkJsonLd(JSON.parse(text), products, sourceUrl) } catch { /* invalid JSON-LD is ignored */ }
  })
  const galleryImages = pageGalleryImages($, sourceUrl)
  if (products.length) {
    return dedupeCandidates(products.map((product) => enrichBraavoProduct($, {
      ...product,
      images: uniqueStrings([...(product.images || []), ...galleryImages]).slice(0, MAX_PRODUCT_IMAGES),
    }, sourceUrl)))
  }

  const ogType = $('meta[property="og:type"]').attr('content') || ''
  const priceText = $('meta[property="product:price:amount"]').attr('content') ||
    $('[itemprop="price"]').attr('content') || $('[itemprop="price"]').first().text().trim() ||
    $('.product_main .price_color, .product-price, .price, [data-price]').first().text().trim()
  const productSignal = /product/i.test(ogType) || Boolean(priceText) || $('[itemtype*="schema.org/Product"], [data-product-id], [data-product], .product_main, .product-detail, .product-page').length > 0
  if (!productSignal) return []

  const title = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim() || $('title').text().trim()
  if (!title) return []
  const description = $('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content') ||
    $('#product_description').next('p').text().trim() || $('.product-description, .description').first().text().trim() || ''
  const explicitCurrency = $('meta[property="product:price:currency"]').attr('content') || ''
  const numericPrice = Number(String(priceText).replace(/[^0-9,.-]/g, '').replace(/\.(?=\d{3}(?:\D|$))/g, '').replace(',', '.'))
  const breadcrumb = $('.breadcrumb a').map((_index, element) => $(element).text().trim()).get().filter(Boolean)
  const category = $('meta[property="product:category"]').attr('content') || breadcrumb[breadcrumb.length - 1] || tableValue($, ['product type', 'categoria', 'category']) || ''
  const sku = $('[itemprop="sku"]').attr('content') || $('[itemprop="sku"]').first().text().trim() || tableValue($, ['sku', 'referência', 'referencia', 'reference', 'código', 'codigo', 'upc']) || ''
  const availability = $('meta[property="product:availability"]').attr('content') || $('.availability').first().text().trim() || tableValue($, ['availability', 'disponibilidade']) || ''
  return [enrichBraavoProduct($, {
    source_url: sourceUrl,
    external_id: '',
    title,
    description,
    sku,
    category,
    brand: '',
    images: galleryImages,
    variants: [],
    properties: selectOptions($),
    price: Number.isFinite(numericPrice) ? numericPrice : null,
    price_text: String(priceText || ''),
    currency: explicitCurrency || inferCurrency(priceText),
    availability,
    source: 'html',
  }, sourceUrl)]
}

function dedupeCandidates(products) {
  const seen = new Set()
  return products.filter((product) => {
    const key = `${product.source_url}|${product.external_id}|${product.title}`.toLowerCase()
    if (!product.title || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function sameOriginUrl(input, origin) {
  try {
    const url = new URL(input, origin)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) return null
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|msclkid$|ref$|referrer$)/i.test(key)) url.searchParams.delete(key)
    }
    url.searchParams.sort()
    return url.toString()
  } catch {
    return null
  }
}

function productPathScore(input) {
  try {
    const path = new URL(input).pathname.toLowerCase()
    let score = 0
    if (/\/(produto|produtos|product|products|item|p)\//.test(path)) score += 5
    if (/[-/]p(?:[-/.]|$)/.test(path)) score += 2
    if (/sku|produto|product/.test(path)) score += 1
    if (/\/(blog|pages?|contato|contact|politica|policy|collections?|categorias?)\//.test(path)) score -= 3
    return score
  } catch {
    return -10
  }
}

function linksFromHtml(html, baseUrl) {
  const $ = load(String(html || ''))
  const origin = new URL(baseUrl).origin
  const links = []
  $('a[href]').each((_index, element) => {
    const href = $(element).attr('href')
    const absolute = absoluteUrl(href, baseUrl)
    const resolved = absolute ? sameOriginUrl(absolute, origin) : null
    if (resolved) links.push(resolved)
  })
  return uniqueStrings(links)
}


// Braavo exposes category pages under /cat/<id>/<slug> and /c/<slug>.
// "Todos os produtos" is a merchant-managed category, NOT the whole storefront.
function braavoCategoryUrl(input, baseUrl) {
  const absolute = absoluteUrl(input, baseUrl)
  const resolved = absolute && sameOriginUrl(absolute, new URL(baseUrl).origin)
  if (!resolved) return null
  const url = new URL(resolved)
  url.pathname = url.pathname.replace(/\/+$/, '')
  if (!/^\/(?:cat\/\d+\/[^/]+|c\/[^/]+)$/i.test(url.pathname)) return null
  if (/\/(?:blog|noticias|artigos)$/i.test(url.pathname)) return null
  url.search = ''
  url.hash = ''
  return url.toString()
}

function braavoCategoryIdentity(categoryUrl) {
  if (!categoryUrl) return ''
  const path = new URL(categoryUrl).pathname
  // Braavo keeps the category's numeric ID even when the merchant changes
  // the human-readable slug. Treat historical URL aliases as one category.
  const id = /^\/cat\/(\d+)\//i.exec(path)?.[1]
  return id ? 'cat:' + id : 'path:' + path.toLowerCase()
}

function braavoProductUrl(input, baseUrl) {
  const absolute = absoluteUrl(input, baseUrl)
  const resolved = absolute && sameOriginUrl(absolute, new URL(baseUrl).origin)
  if (!resolved) return null
  const url = new URL(resolved)
  url.pathname = url.pathname.replace(/\/+$/, '')
  if (!/^\/p\/[^/]+$/i.test(url.pathname)) return null
  url.search = ''
  url.hash = ''
  return url.toString()
}

// Commercial card classes used by Braavo's tail/ev templates. A variant
// fragment alone is not proof of a listing: SEO content uses those too.
const BRAAVO_CARD = '.tail-listagem-prod-item, .ev-listagem-prod-item, .js-produto-card, .js-tail-paginacao-busca-item, .tail-listagem-prod-link, .ev-listagem-prod-link, .js-tail-paginacao-busca-link'
const BRAAVO_EDITORIAL = '.cont-conteudo, .marcacao, [class*="conteudo-seo"], [class*="seo-content"], p, article, footer, nav'

function braavoPageInfo(html, baseUrl, categoryUrl = null) {
  const $ = load(String(html || ''))
  const categories = new Set()
  const products = new Set()
  const variantLinks = new Set()
  let maxPage = 1
  let paginationSeen = false
  const hasCommercialCards = $(BRAAVO_CARD).length > 0
  $('a[href]').each((_index, element) => {
    const href = $(element).attr('href')
    const category = braavoCategoryUrl(href, baseUrl)
    if (category) {
      categories.add(category)
      if (braavoCategoryIdentity(category) === braavoCategoryIdentity(categoryUrl)) {
        const page = Number(new URL(href, baseUrl).searchParams.get('atual') || 0)
        if (Number.isSafeInteger(page) && page > 0) {
          paginationSeen = true
          maxPage = Math.max(maxPage, page)
        }
      }
    }
    const product = braavoProductUrl(href, baseUrl)
    if (product) {
      const anchor = $(element)
      const inCard = anchor.closest(BRAAVO_CARD).length > 0
      // Older templates expose plain product anchors. Keep that fallback only
      // outside editorial content, and when no known card markup is present.
      // A generic card with its own product image and price is also evidence.
      const pricedImage = anchor.find('img, picture').length > 0 && /R\$\s*\d/.test(anchor.text())
      if (!inCard && (anchor.closest(BRAAVO_EDITORIAL).length || (hasCommercialCards && !pricedImage))) return
      products.add(product)
      // Same model may occupy several cards and even different pages. Keep the
      // original colour fragment for detecting a server that repeats a page.
      const variant = new URL(href, baseUrl)
      variantLinks.add(product + variant.hash + variant.search)
    }
  })
  const emptyCategory = paginationSeen ||
    $('[class*="pag-categorias"], #busca8-filtros-container, [class*="meili-facetas"]').length > 0 ||
    /nenhum(?:a)?\s+(?:produto|peça|resultado)|não\s+(?:encontramos|foram encontrados)\s+(?:produtos|resultados)|sem\s+produtos/i.test($('body').text())
  return { categories: [...categories], products: [...products], signature: [...variantLinks].sort().join('|'), maxPage, emptyCategory }
}

function braavoDetailProduct(html, productUrl) {
  const $ = load(String(html || ''))
  const products = extractProductsFromHtml(html, productUrl)
  const title = $('h1').first().text().replace(/\s+/g, ' ').trim().toLowerCase()
  const matching = products.filter(item => String(item.title || '').replace(/\s+/g, ' ').trim().toLowerCase() === title)
  // A detail URL represents one model. Never silently import recommendation
  // product JSON-LD as if it were the model advertised by this URL.
  const product = products.length === 1 ? products[0] : matching.length === 1 ? matching[0] : null
  if (!product || !String(product.title || '').trim()) return null
  // Traverse text in document order, excluding executable metadata. Joining
  // each element's direct text separately can move "3981" before "Referência"
  // when the value is a sibling text node instead of a nested span.
  const textInOrder = (node) => {
    if (node.type === 'text') return node.data || ''
    if (['script','style','noscript','template'].includes(node.name)) return ''
    return (node.children || []).map(textInOrder).join(' ')
  }
  const productIdentifiers = $('.tail-prod-ver-codigo, .ev-prod-ver-codigo').first().get(0)
  const body = [productIdentifiers, $('body').get(0)].filter(Boolean)
    .map(textInOrder).join(' ').replace(/\s+/g, ' ')
  const code = /\bC[óo]digo\s*[:#]?\s*(\d{1,30})\b/i.exec(body)?.[1] ||
    $('.js-tail-etapa-variacao-1-input[data-produto-id]').first().attr('data-produto-id') || ''
  const reference = [...body.matchAll(/\bRefer[êe]ncia\s*[:#]?\s*([\p{L}\d][\p{L}\d._/-]{0,79})/giu)]
    .map(match => match[1]).find(value => /\d/.test(value)) || ''
  // Preserve the original identifiers separately from the commercial SKU.
  return { ...product, source_url: productUrl, source: 'braavo-html',
    external_id: product.external_id || code, source_code: code, source_reference: reference, sku: product.sku || reference }
}

async function collectBraavo(rootResponse, request, maxProducts, maxPages, sink, onProgress) {
  const origin = new URL(rootResponse.url).origin
  const categoryQueue = []
  const discoveredCategories = new Set()
  const modelUrls = new Set()
  const warnings = []
  let pagesScanned = 1
  let categoriesScanned = 0
  let verifiedDetails = 0

  const incomplete = (message) => {
    if (warnings.length < 10) warnings.push(message)
  }
  const enqueue = (info) => {
    for (const url of info.categories) {
      const identity = braavoCategoryIdentity(url)
      if (discoveredCategories.has(identity)) continue
      discoveredCategories.add(identity)
      categoryQueue.push(url)
    }
    for (const url of info.products) modelUrls.add(url)
  }
  async function read(url, kind) {
    if (pagesScanned >= maxPages) throw new Error('Limite de páginas atingido antes de terminar o catálogo Braavo.')
    pagesScanned += 1
    const response = await request(url, { accept: 'text/html,application/xhtml+xml' })
    if (!response.ok || !String(response.contentType || '').includes('html')) {
      const failure = new Error(`Braavo: falha HTTP ${response.status} ao ler ${kind}.`)
      failure.status = Number(response.status)
      throw failure
    }
    if (new URL(response.url || url).origin !== origin) throw new Error('Braavo: a página redirecionou para outra loja.')
    return response
  }

  enqueue(braavoPageInfo(rootResponse.body, rootResponse.url))
  // A seller may paste a category/product URL. Always inspect the home menu as
  // well; only same-origin, public storefront links are followed.
  if (new URL(rootResponse.url).pathname !== '/') {
    try {
      const home = await read(origin + '/', 'menu principal')
      enqueue(braavoPageInfo(home.body, home.url || origin + '/'))
    } catch (error) { incomplete(error.message) }
  }
  categoryQueue.sort((a, b) => Number(/\/todos-os-produtos$/i.test(b)) - Number(/\/todos-os-produtos$/i.test(a)))
  if (!categoryQueue.length) incomplete('Braavo: o menu público não apresentou categorias de produtos verificáveis.')

  // Complete discovery BEFORE downloading details, so the denominator cannot
  // silently shrink on a failed request or when two categories share models.
  for (let cursor = 0; cursor < categoryQueue.length; cursor += 1) {
    const category = categoryQueue[cursor]
    let canonicalCategory = category
    let lastPage = 1
    const signatures = new Set()
    let categoryComplete = true
    for (let page = 1; page <= lastPage; page += 1) {
      const url = new URL(canonicalCategory)
      if (page > 1) url.searchParams.set('atual', String(page))
      try {
        const currentCategory = braavoCategoryUrl(rootResponse.url, rootResponse.url)
        const currentPage = Number(new URL(rootResponse.url).searchParams.get('atual') || 1)
        const response = braavoCategoryIdentity(currentCategory) === braavoCategoryIdentity(category) && currentPage === page &&
          [...new URL(rootResponse.url).searchParams.keys()].every(key => key === 'atual')
          ? rootResponse : await read(url.toString(), 'categoria/página ' + page)
        const actualUrl = response.url || url.toString()
        const actualCategory = braavoCategoryUrl(actualUrl, actualUrl)
        if (braavoCategoryIdentity(actualCategory) !== braavoCategoryIdentity(category) ||
            Number(new URL(actualUrl).searchParams.get('atual') || 1) !== page) {
          throw new Error('Braavo: categoria ou página solicitada redirecionou para um endereço diferente.')
        }
        canonicalCategory = actualCategory
        const info = braavoPageInfo(response.body, actualUrl, canonicalCategory)
        lastPage = Math.max(lastPage, info.maxPage)
        if (!info.products.length) {
          if (page > 1 || lastPage > 1 || !info.emptyCategory) throw new Error('Braavo: página esperada sem produtos verificáveis.')
        } else if (signatures.has(info.signature)) {
          throw new Error('Braavo: a paginação repetiu os mesmos cartões de produtos.')
        }
        if (info.products.length) signatures.add(info.signature)
        enqueue(info)
      } catch (error) {
        incomplete(`Categoria ${new URL(category).pathname}, página ${page}: ${error.message}`)
        categoryComplete = false
        break
      }
      await onProgress({ progress: Math.min(35, 12 + Math.round(23 * (cursor + 1) / Math.max(1, categoryQueue.length))),
        pagesScanned, candidates: sink.count, platform: 'braavo' })
    }
    if (categoryComplete) categoriesScanned += 1
    if (pagesScanned >= maxPages && cursor + 1 < categoryQueue.length) {
      incomplete('Limite de páginas atingido antes de visitar todas as categorias Braavo.')
      break
    }
  }

  const expectedProducts = modelUrls.size
  if (!expectedProducts) incomplete('Braavo: nenhum modelo foi encontrado no catálogo público.')
  if (expectedProducts > maxProducts) incomplete(`Limite de produtos: foram encontrados ${expectedProducts} modelos; o limite configurado é ${maxProducts}.`)

  // A bounded, concurrent detail stage preserves one canonical model URL and
  // all the colour/size/image data already extracted by the Braavo parser.
  const urls = [...modelUrls].slice(0, maxProducts)
  const missing = new Map()
  async function readDetail(productUrl) {
    const detail = await read(productUrl, 'produto')
    if (braavoProductUrl(detail.url || productUrl, detail.url || productUrl) !== productUrl) {
      throw new Error('Braavo: endereço do produto redirecionou para outro modelo.')
    }
    const product = braavoDetailProduct(detail.body, productUrl)
    if (!product) throw new Error('Braavo: não foi possível interpretar os dados do modelo.')
    verifiedDetails += 1
    return product
  }
  for (let offset = 0; offset < urls.length; offset += 24) {
    if (pagesScanned >= maxPages) {
      incomplete('Limite de páginas atingido antes de verificar todos os modelos.')
      break
    }
    const batches = await mapLimit(urls.slice(offset, offset + 24), 4, async productUrl => {
      try {
        return [await readDetail(productUrl)]
      } catch (error) {
        missing.set(productUrl, error)
        return []
      }
    })
    await sink.push(batches.flat())
    await onProgress({ progress: Math.min(90, 35 + Math.round(55 * Math.min(offset + 24, urls.length) / Math.max(1, urls.length))),
      pagesScanned, candidates: sink.count, platform: 'braavo' })
  }
  // A genuine commercial card may temporarily point to a missing detail.
  // Recheck those URLs once, after the remaining details, without rescanning
  // categories or already captured models. A persistent 404/410 is pending,
  // NOT evidence that the advertised model should vanish from the denominator.
  const retryUrls = [...missing].filter(([, error]) => [404, 410].includes(error.status)).map(([url]) => url)
  for (let offset = 0; offset < retryUrls.length && pagesScanned < maxPages; offset += 24) {
    const recovered = await mapLimit(retryUrls.slice(offset, offset + 24), 4, async productUrl => {
      try {
        const product = await readDetail(productUrl)
        missing.delete(productUrl)
        return [product]
      } catch (error) {
        missing.set(productUrl, error)
        return []
      }
    })
    await sink.push(recovered.flat())
    await onProgress({ progress: 90, pagesScanned, candidates: sink.count, platform: 'braavo' })
  }
  for (const [productUrl, error] of missing) incomplete(`Produto ${new URL(productUrl).pathname}: ${error.message}`)
  await sink.flush()
  if (verifiedDetails !== expectedProducts || sink.count !== expectedProducts) {
    incomplete(`Braavo: ${sink.count} de ${expectedProducts} modelos capturados; ${verifiedDetails} detalhes verificados.`)
  }
  return { candidateCount: sink.count, pagesScanned, expectedProducts,
    categoriesDiscovered: discoveredCategories.size, categoriesScanned,
    complete: warnings.length === 0 && categoriesScanned === discoveredCategories.size && sink.count === expectedProducts,
    warnings }
}

function configuredLimit(value) {
  if (value == null || value === '') return Number.POSITIVE_INFINITY
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : Number.POSITIVE_INFINITY
}

function candidateKey(product) {
  return `${product?.source_url || ''}|${product?.external_id || ''}|${product?.title || ''}`.toLowerCase()
}

function createCandidateSink(options, maxProducts) {
  const collectInMemory = options.collectInMemory !== false
  const onBatch = typeof options.onBatch === 'function' ? options.onBatch : null
  const candidates = []
  const seen = new Set()
  let count = Math.max(0,Math.floor(Number(options.initialCandidatesCount || 0)))
  let chain = Promise.resolve()
  let truncated = false

  const push = (items) => {
    chain = chain.then(async () => {
      const accepted = []
      for (const product of Array.isArray(items) ? items : []) {
        const key = candidateKey(product)
        if (!product?.title || seen.has(key)) continue
        if (count >= maxProducts) { truncated = true; break }
        seen.add(key)
        count += 1
        accepted.push(product)
      }
      if (!accepted.length) return
      if (collectInMemory) candidates.push(...accepted)
      if (onBatch) await onBatch(accepted, { candidateCount: count })
    })
    return chain
  }

  return {
    push,
    flush: () => chain,
    get count() { return count },
    get truncated() { return truncated },
    get candidates() { return candidates },
  }
}

function shopifyProduct(origin, product) {
  const options = asArray(product.options).map((option) => ({ name: String(option.name || ''), values: uniqueStrings(option.values || []) }))
  const variants = asArray(product.variants).map((variant) => ({
    external_id: String(variant.id || ''),
    title: String(variant.title || ''),
    sku: String(variant.sku || ''),
    price: Number(variant.price),
    option1: String(variant.option1 || ''),
    option2: String(variant.option2 || ''),
    option3: String(variant.option3 || ''),
    available: variant.available !== false,
  }))
  return {
    source_url: `${origin}/products/${product.handle}`,
    external_id: String(product.id || ''),
    title: String(product.title || ''),
    description: String(product.body_html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    sku: String(variants[0]?.sku || ''),
    category: String(product.product_type || ''),
    brand: String(product.vendor || ''),
    images: uniqueStrings(asArray(product.images).map((image) => image?.src || '')).slice(0, MAX_PRODUCT_IMAGES),
    variants,
    properties: options,
    price: Number.isFinite(variants[0]?.price) ? variants[0].price : null,
    price_text: variants[0]?.price != null ? String(variants[0].price) : '',
    currency: '',
    availability: '',
    source: 'shopify-products-json',
  }
}

async function collectShopify(rootUrl, request, maxProducts, sink, onProgress) {
  const origin = new URL(rootUrl).origin
  const pageSignatures = new Set()
  let pagesScanned = 0

  for (let page = 1; sink.count < maxProducts; page += 1) {
    const url = `${origin}/products.json?limit=250&page=${page}`
    const response = await request(url, { accept: 'application/json' })
    pagesScanned += 1
    if (!response.ok) break
    let payload
    try { payload = JSON.parse(response.body) } catch { break }
    const products = Array.isArray(payload?.products) ? payload.products : []
    if (!products.length) break

    const signature = `${products[0]?.id || products[0]?.handle || ''}|${products.at(-1)?.id || products.at(-1)?.handle || ''}|${products.length}`
    if (pageSignatures.has(signature)) break
    pageSignatures.add(signature)

    await sink.push(products.map((product) => shopifyProduct(origin, product)))
    if (page % 5 === 0 || products.length < 250 || sink.count >= maxProducts) {
      await onProgress({ progress: Math.min(90, 15 + Math.floor(Math.log2(page + 1) * 8)), pagesScanned, candidates: sink.count })
    }
    if (products.length < 250) break
  }

  await sink.flush()
  return { candidateCount: sink.count, pagesScanned }
}

function wooProduct(origin, product) {
  const minor = Number(product.prices?.currency_minor_unit ?? 2)
  const rawPrice = Number(product.prices?.price)
  const price = Number.isFinite(rawPrice) ? rawPrice / (10 ** minor) : null
  return {
    source_url: String(product.permalink || `${origin}/?p=${product.id}`),
    external_id: String(product.id || ''),
    title: String(product.name || ''),
    description: String(product.description || product.short_description || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    sku: String(product.sku || ''),
    category: String(product.categories?.[0]?.name || ''),
    brand: '',
    images: uniqueStrings(asArray(product.images).map((image) => image?.src || image?.thumbnail || '')).slice(0, MAX_PRODUCT_IMAGES),
    variants: [],
    properties: asArray(product.attributes).map((attribute) => ({ name: String(attribute.name || ''), values: uniqueStrings(attribute.terms?.map((term) => term.name) || []) })),
    price,
    price_text: price == null ? '' : String(price),
    currency: String(product.prices?.currency_code || ''),
    availability: product.is_in_stock ? 'InStock' : 'OutOfStock',
    source: 'woocommerce-store-api',
  }
}

async function collectWooCommerce(rootUrl, request, maxProducts, sink, onProgress) {
  const origin = new URL(rootUrl).origin
  const pageSignatures = new Set()
  let pagesScanned = 0

  for (let page = 1; sink.count < maxProducts; page += 1) {
    const url = `${origin}/wp-json/wc/store/v1/products?per_page=100&page=${page}`
    const response = await request(url, { accept: 'application/json' })
    pagesScanned += 1
    if (!response.ok) break
    let products
    try { products = JSON.parse(response.body) } catch { break }
    if (!Array.isArray(products) || !products.length) break

    const signature = `${products[0]?.id || ''}|${products.at(-1)?.id || ''}|${products.length}`
    if (pageSignatures.has(signature)) break
    pageSignatures.add(signature)

    await sink.push(products.map((product) => wooProduct(origin, product)))
    if (page % 10 === 0 || products.length < 100 || sink.count >= maxProducts) {
      await onProgress({ progress: Math.min(90, 15 + Math.floor(Math.log2(page + 1) * 8)), pagesScanned, candidates: sink.count })
    }
    if (products.length < 100) break
  }

  await sink.flush()
  return { candidateCount: sink.count, pagesScanned }
}

function variantMatchKey(variant) {
  const sku = String(variant?.sku || '').trim().toLowerCase()
  if (sku) return `sku:${sku}`
  const id = String(variant?.external_id || '').trim().toLowerCase()
  if (id) return `id:${id}`
  const title = String(variant?.title || variant?.name || '').trim().toLowerCase()
  const color = String(variant?.color || '').trim().toLowerCase()
  const size = String(variant?.size || '').trim().toLowerCase()
  return `fallback:${title}|${color}|${size}`
}

function mergeDetailIntoCandidate(candidate, detail) {
  if (!detail) return candidate
  const images = uniqueStrings([...(candidate.images || []), ...(detail.images || [])]).slice(0, MAX_PRODUCT_IMAGES)
  const detailVariants = new Map(asArray(detail.variants).map((variant) => [variantMatchKey(variant), variant]))
  const variants = asArray(candidate.variants).map((variant) => {
    const match = detailVariants.get(variantMatchKey(variant))
    if (!match) return variant
    const variantImages = uniqueStrings([
      ...imagesFrom(variant.images || variant.image, candidate.source_url),
      ...imagesFrom(match.images || match.image, detail.source_url || candidate.source_url),
    ]).slice(0, 8)
    return variantImages.length ? { ...variant, images: variantImages } : variant
  })
  return { ...candidate, description: candidate.description || detail.description || '', images, variants }
}

async function collectFacilZap(rootResponse, request, maxProducts, sink, onProgress, options = {}) {
  const runtime = extractFacilZapRuntime(rootResponse.body)
  if (!runtime?.urlCarregarProdutosTemplate) throw new Error('A vitrine FácilZap não expôs o contrato público de paginação esperado.')

  const seenPages = new Set()
  let pagesScanned = Math.max(1,Number(options.resumePagesScanned || 1))
  let page = Math.max(1,Math.floor(Number(options.resumePage || 1)))
  let exhausted = false
  while (sink.count < maxProducts) {
    const category = Number(runtime.categoria || 0) > 0 ? String(runtime.categoria) : 'todas'
    const endpoint = String(runtime.urlCarregarProdutosTemplate)
      .replace('{PAGE}', String(page))
      .replace('{CATEGORY}', category)
    const url = new URL(endpoint, rootResponse.url)
    if (runtime.searchId) url.searchParams.set('search_id', String(runtime.searchId))
    url.searchParams.set('mobile', '0')
    if (runtime.idPerfilCompra) url.searchParams.set('perfil_compra', String(runtime.idPerfilCompra))
    if (runtime.variacoes) url.searchParams.set('variacoes', String(runtime.variacoes))

    const response = await request(url.toString(), {
      method: 'POST',
      accept: 'application/json,text/plain,*/*',
      headers: { 'content-type': 'application/json' },
      body: { pagina_especifica: runtime.paginaEspecifica || '' },
    })
    pagesScanned += 1
    if (!response.ok) throw new Error(`A paginação pública do FácilZap respondeu HTTP ${response.status}.`)

    let payload
    try { payload = JSON.parse(response.body || '{}') } catch { throw new Error('O FácilZap retornou uma página de catálogo em formato inesperado.') }
    const mapped = facilZapProducts(payload, rootResponse.url)
    if (mapped.end) { exhausted = true; break }
    const signature = mapped.products.map((product) => product.external_id || product.source_url || product.title).join('|')
    if (!signature) throw new Error('FácilZap: a página ' + page + ' não contém identificadores reconhecíveis.')
    if (seenPages.has(signature))
      throw new Error('FácilZap: a paginação repetiu a página ' + page + '; a importação completa não pôde ser confirmada.')
    seenPages.add(signature)

    let detailFinished = 0
    let detailReportAt = Date.now()
    const enriched = await mapLimit(mapped.products, 4, async (candidate) => {
      try {
        return await (async () => {
      const detailUrl = String(candidate?.source_url || '').trim()
      if (!detailUrl || detailUrl === rootResponse.url) return candidate
      try {
        const detailResponse = await request(detailUrl, { accept: 'text/html,application/xhtml+xml' })
        pagesScanned += 1
        if (!detailResponse.ok || !detailResponse.contentType.includes('html')) return candidate
        const inlineDetail = extractFacilZapDetailProduct(detailResponse.body, detailResponse.url)
        if (inlineDetail && inlineDetail.external_id &&
            String(inlineDetail.external_id) === String(candidate.external_id)) {
          return mergeDetailIntoCandidate(candidate, inlineDetail)
        }
        const detailProducts = extractProductsFromHtml(detailResponse.body, detailResponse.url)
        const normalizedTitle = String(candidate.title || '').trim().toLowerCase()
        // Never borrow another product's photos if a storefront redirects a
        // product URL to a category/home page with unrelated JSON-LD.
        const sku = String(candidate.sku || '').trim().toLowerCase()
        const detail = (sku && detailProducts.find((product) =>
          String(product.sku || '').trim().toLowerCase() === sku)) ||
          (normalizedTitle && detailProducts.find((product) =>
            String(product.title || '').trim().toLowerCase() === normalizedTitle))
        return detail ? mergeDetailIntoCandidate(candidate, detail) : candidate
      } catch {
        return candidate
      }
        })()
      } finally {
        detailFinished += 1
        // A large FácilZap page may contain hundreds of products. Update
        // the server while reading detail pages, not just after the whole
        // batch, or UI can appear frozen for several minutes.
        if (Date.now() - detailReportAt >= 2500 || detailFinished === mapped.products.length) {
          detailReportAt = Date.now()
          await onProgress({
            progress: Math.min(90, 15 + Math.floor(Math.log2(page + 1) * 8)),
            pagesScanned, candidates: sink.count, platform: 'facilzap',
          })
        }
      }
    })

    // Persist all candidates before advancing the durable page checkpoint.
    // A reset between pages can then resume without re-reading thousands of
    // detail URLs or treating a partial catalog as fully scanned.
    await sink.push(enriched)
    await onProgress({ progress: Math.min(90, 15 + Math.floor(Math.log2(page + 1) * 8)), pagesScanned, candidates: sink.count, platform: 'facilzap' })
    if (typeof options.onPageCheckpoint === 'function') {
      await options.onPageCheckpoint({
        nextPage: page + 1,
        pagesScanned,
        candidates: sink.count,
      })
    }
    page += 1
  }
  await sink.flush()
  return { candidateCount: sink.count, pagesScanned, complete: exhausted, warnings: exhausted ? [] : ['Limite de produtos atingido antes de confirmar a última página do FácilZap.'] }
}

async function collectVesti(rootResponse, request, maxProducts, sink, onProgress) {
  const context = parseVestiContext(rootResponse.url, rootResponse.body)
  if (!context) throw new Error('Não foi possível identificar loja e catálogo Vesti pela URL pública.')
  const companyId = parseVestiCompanyId(rootResponse.body)
  const pageSignatures = new Set()
  let pagesScanned = 1
  let exhausted = false

  for (let page = 1; sink.count < maxProducts; page += 1) {
    const endpoint = new URL(`https://apivesti.vesti.mobi/appmarca/v2/catalogue/${encodeURIComponent(context.catalogId)}/company/${encodeURIComponent(context.schemeUrl)}/`)
    endpoint.searchParams.set('page', String(page))
    endpoint.searchParams.set('perpage', '60')
    endpoint.searchParams.set('with_categories', 'true')
    endpoint.searchParams.set('with_colors', 'true')
    endpoint.searchParams.set('with_product_colors', 'true')
    endpoint.searchParams.set('with_sizes', 'true')
    endpoint.searchParams.set('with_brands', 'true')
    endpoint.searchParams.set('with_prices', 'true')
    endpoint.searchParams.set('with_tags', '1')

    const response = await request(endpoint.toString(), { accept: 'application/json' })
    pagesScanned += 1
    if (!response.ok) throw catalogAccessError(response, 'vesti', 'api') || new Error(`A API pública do Vesti respondeu HTTP ${response.status}.`)
    let payload
    try { payload = JSON.parse(response.body) } catch { throw new Error('O Vesti retornou catálogo em formato inesperado.') }
    // An error envelope or restricted response is not an empty public catalogue.
    if (!Array.isArray(payload?.products)) throw new Error('Vesti: a API não retornou uma lista pública de produtos. Confira se o link está autorizado e atualizado.')
    const listed = payload.products
    const products = vestiProducts(payload, context)
    if (!products.length) {
      if (listed.length) throw new Error('Vesti: a página contém produtos, mas nenhum pôde ser identificado.')
      exhausted = true; break
    }
    const signature = `${products[0]?.external_id || ''}|${products.at(-1)?.external_id || ''}|${products.length}`
    if (pageSignatures.has(signature)) throw new Error('Vesti: a API repetiu uma página de produtos; importação incompleta.')
    pageSignatures.add(signature)

    let enriched = products
    if (companyId) {
      enriched = await mapLimit(products, 6, async (candidate, index) => {
        const raw = listed[index]
        const productId = candidate.external_id || raw?.id
        if (!productId) return candidate
        const detailUrl = new URL(`https://apivesti.vesti.mobi/appmarca/v1/products/company/${encodeURIComponent(companyId)}/product/${encodeURIComponent(productId)}/showcase`)
        detailUrl.searchParams.set('cid', context.catalogId)
        detailUrl.searchParams.set('reseller_id', 'null')
        try {
          const detailResponse = await request(detailUrl.toString(), { accept: 'application/json' })
          pagesScanned += 1
          if (!detailResponse.ok) return candidate
          const detail = JSON.parse(detailResponse.body)
          return enrichVestiCandidate(candidate, detail)
        } catch {
          return candidate
        }
      })
    }

    await sink.push(enriched)
    await onProgress({ progress: Math.min(90, 15 + Math.floor(Math.log2(page + 1) * 8)), pagesScanned, candidates: sink.count, platform: 'vesti' })
    const pageMeta = payload?.meta || {}
    const pageNumber = Number(pageMeta.current_page ?? page)
    if (Number.isInteger(pageNumber) && pageNumber !== page)
      throw new Error('Vesti: a API retornou página ' + pageNumber + ' quando foi solicitada ' + page + '.')
    const totalPages = Number(pageMeta.last_page ?? pageMeta.total_pages)
    const hasMore = Boolean(payload?.links?.next || payload?.next_page_url) ||
      (Number.isInteger(totalPages) && totalPages>page)
    if (!hasMore) { exhausted = !sink.truncated; break }
  }
  await sink.flush()
  return { candidateCount: sink.count, pagesScanned, complete: exhausted, warnings: exhausted ? [] : ['Limite de produtos atingido antes de confirmar todos os produtos do Vesti.'] }
}

async function mapLimit(values, limit, mapper) {
  const result = new Array(values.length)
  let cursor = 0
  async function worker() {
    while (true) {
      const index = cursor++
      if (index >= values.length) return
      result[index] = await mapper(values[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker))
  return result
}

async function collectGeneric(rootResponse, request, maxProducts, maxPages, onProgress, sink) {
  const rootUrl = rootResponse.url
  const origin = new URL(rootUrl).origin
  const queued = new Set()
  const visited = new Set([rootUrl])
  const highQueue = []
  const normalQueue = []

  const enqueue = (input) => {
    const resolved = sameOriginUrl(input, origin)
    if (!resolved || visited.has(resolved) || queued.has(resolved) || visited.size + queued.size >= maxPages) return
    queued.add(resolved)
    if (productPathScore(resolved) > 0) highQueue.push(resolved)
    else normalQueue.push(resolved)
  }
  const nextBatch = () => {
    const batch = []
    while (batch.length < 12 && (highQueue.length || normalQueue.length)) {
      const url = highQueue.length ? highQueue.shift() : normalQueue.shift()
      if (!url) continue
      queued.delete(url)
      batch.push(url)
    }
    return batch
  }

  for (const link of linksFromHtml(rootResponse.body, rootUrl)) enqueue(link)
  await sink.push(extractProductsFromHtml(rootResponse.body, rootUrl))

  const sitemapQueue = [`${origin}/sitemap.xml`]
  const visitedSitemaps = new Set()
  let pagesScanned = 1

  try {
    const robots = await request(`${origin}/robots.txt`, { accept: 'text/plain' })
    pagesScanned += 1
    if (robots.ok) {
      for (const line of robots.body.split(/\r?\n/)) {
        const match = /^\s*sitemap\s*:\s*(\S+)/i.exec(line)
        if (match) sitemapQueue.push(match[1])
      }
    }
  } catch { /* sitemap.xml fallback remains */ }

  while (sitemapQueue.length && visited.size + queued.size < maxPages && sink.count < maxProducts) {
    const sitemapUrl = sitemapQueue.shift()
    if (!sitemapUrl || visitedSitemaps.has(sitemapUrl)) continue
    visitedSitemaps.add(sitemapUrl)
    try {
      const response = await request(sitemapUrl, {
        accept: 'application/xml,text/xml,text/plain,application/gzip',
        maxBytes: SITEMAP_MAX_RESPONSE_BYTES,
        maxOutputBytes: SITEMAP_MAX_RESPONSE_BYTES,
      })
      pagesScanned += 1
      if (!response.ok) continue
      for (const location of extractSitemapLocations(response.body)) {
        const resolved = sameOriginUrl(location, origin)
        if (!resolved) continue
        if (/\.xml(?:\.gz)?(?:\?|$)/i.test(resolved) || /sitemap/i.test(new URL(resolved).pathname)) {
          if (!visitedSitemaps.has(resolved)) sitemapQueue.push(resolved)
        } else {
          enqueue(resolved)
        }
        if (visited.size + queued.size >= maxPages) break
      }
    } catch { /* one broken sitemap must not abort the catalog */ }
  }

  let processed = 0
  while ((highQueue.length || normalQueue.length) && visited.size < maxPages && sink.count < maxProducts) {
    const batch = nextBatch()
    await mapLimit(batch, 4, async (url) => {
      if (visited.has(url) || sink.count >= maxProducts) return
      visited.add(url)
      try {
        const response = await request(url)
        pagesScanned += 1
        if (!response.ok || !response.contentType.includes('html')) return
        await sink.push(extractProductsFromHtml(response.body, response.url))
        if (visited.size + queued.size < maxPages && sink.count < maxProducts) {
          for (const link of linksFromHtml(response.body, response.url)) enqueue(link)
        }
      } catch { /* inaccessible pages are skipped */ }
      finally {
        processed += 1
        if (processed % 25 === 0 || (!highQueue.length && !normalQueue.length) || sink.count >= maxProducts) {
          const discovered = Math.max(1, visited.size + queued.size)
          const progress = Math.min(90, 15 + Math.round((visited.size / discovered) * 75))
          await onProgress({ progress, pagesScanned, candidates: sink.count })
        }
      }
    })
  }

  await sink.flush()
  return { candidateCount: sink.count, pagesScanned }
}

export async function collectCatalog(sourceUrl, options = {}) {
  const request = retryScannerRequest(options.request || safeRequest, {
    maxAttempts: options.requestMaxAttempts || 5,
    sleep: options.retrySleep,
    onRetry: ({ attempt, status, code }) => {
      // Never print storefront URLs, credentialed query strings or tokens.
      console.warn('[scanner] transient catalog request retry:', { attempt, status, code })
    },
  })
  const maxProducts = configuredLimit(options.maxProducts ?? process.env.SCANNER_MAX_PRODUCTS)
  const maxPages = configuredLimit(options.maxPages ?? process.env.SCANNER_MAX_PAGES)
  const onProgress = options.onProgress || (async () => {})
  const sink = createCandidateSink(options, maxProducts)

  await onProgress({ progress: 5, pagesScanned: 0, candidates: 0 })
  if (whatsappCatalogPhone(sourceUrl)) {
    return collectWhatsAppCatalog(sourceUrl, { ...options, request, onProgress })
  }
  // WhatsApp links cannot be crawled as storefront HTML.
  if (new URL(sourceUrl).hostname.toLowerCase() === 'wa.me') {
    throw new Error('Use o link do catálogo https://wa.me/c/55DDDNUMERO; links de conversa não contêm produtos.')
  }
  if (sharedPhotoSourceKind(sourceUrl)) {
    return collectSharedPhotos(sourceUrl, {
      request,
      onImage: options.onImage,
      onBatch: options.onBatch,
      collectInMemory: options.collectInMemory !== false,
      maxProducts,
      onProgress,
    })
  }
  // Identify vendor from the URL the merchant submitted, before redirects.
  // A JS-rendered Alexandre storefront is never a generic HTML crawl.
  const requestedAlexandre = isAlexandreBijouxStorefront(sourceUrl)
  const requestedVesti = explicitVestiContext(sourceUrl)
  const firstUrl = canonicalVestiCatalogUrl(sourceUrl) || sourceUrl
  let rootResponse = await request(firstUrl)
  if (!rootResponse.ok) throw catalogAccessError(rootResponse, requestedVesti ? 'vesti' : '', 'storefront') || new Error(`A loja respondeu HTTP ${rootResponse.status}.`)
  if (!rootResponse.contentType.includes('html')) throw new Error('A URL informada não parece ser uma página de loja.')

  // FácilZap usa um redirect por JavaScript quando a loja possui domínio próprio.
  // Seguimos somente esse formato explícito vindo de facilzap.app.br; a nova URL ainda
  // passa integralmente pelo safeRequest/SSRF antes de ser lida.
  const jsRedirect = facilZapJavascriptRedirect(rootResponse.body, rootResponse.url)
  if (jsRedirect) {
    const redirected = await request(jsRedirect)
    if (!redirected.ok) throw catalogAccessError(redirected, '', 'storefront') || new Error(`O domínio próprio da loja respondeu HTTP ${redirected.status}.`)
    if (!redirected.contentType.includes('html')) throw new Error('O domínio próprio do FácilZap não retornou uma vitrine HTML.')
    rootResponse = redirected
  }

  if (requestedAlexandre && !isAlexandreBijouxStorefront(rootResponse.url)) {
    throw new Error('A vitrine Alexandre Bijoux redirecionou para outro domínio. A captura foi interrompida para evitar importar um catálogo incorreto.')
  }
  // A Vesti share may redirect to a custom domain without engine strings in
  // its HTML. Only recognize it as the same store when both route IDs match.
  if (requestedVesti) {
    const resolvedVesti = parseVestiContext(rootResponse.url)
    if (!resolvedVesti || resolvedVesti.schemeUrl !== requestedVesti.schemeUrl || resolvedVesti.catalogId !== requestedVesti.catalogId) {
      throw new Error('Vesti: o link redirecionou para outro catálogo ou para uma página sem catálogo público. Envie o link de compartilhamento atualizado.')
    }
  }
  const platform = (requestedAlexandre || isAlexandreBijouxStorefront(rootResponse.url))
    ? 'alexandre-bijoux' : requestedVesti ? 'vesti' : detectPlatform(rootResponse.body, rootResponse.url)
  await onProgress({ progress: 10, pagesScanned: 1, candidates: 0, platform })

  if (platform === 'alexandre-bijoux') {
    const result = await collectAlexandreBijoux(rootResponse, request, maxProducts, sink, onProgress)
    return { platform, ...result, candidates: sink.candidates }
  }

  if (platform === 'gopage') {
    try {
      const result = await collectGopage(rootResponse, request, maxProducts, maxPages, sink, onProgress)
      if (result.candidateCount) return {
        platform, pagesScanned: result.pagesScanned, candidateCount: sink.count,
        candidates: sink.candidates, expectedProducts: result.expectedProducts,
        complete: result.complete, warnings: result.warnings,
      }
    } catch (error) {
      // Returning 16 featured items as a complete 288-product catalog is worse
      // than a clear failure. Expose parser/pagination errors instead of
      // silently falling back to a partially crawled homepage.
      if (sink.count>0 || options.strictPlatformAdapters) throw error
    }
  }

  if (platform === 'facilzap') {
    try {
      const result = await collectFacilZap(rootResponse, request, maxProducts, sink, onProgress, options)
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned, candidateCount: sink.count, candidates: sink.candidates, complete: result.complete, warnings: result.warnings }
    } catch (error) {
      if (sink.count > 0 || options.strictPlatformAdapters) throw error
      // Generic discovery remains possible only when the platform adapter
      // extracted nothing. Never treat 1-2 pages as a complete catalog.
    }
  }

  if (platform === 'vesti') {
    try {
      const result = await collectVesti(rootResponse, request, maxProducts, sink, onProgress)
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned, candidateCount: sink.count, candidates: sink.candidates, complete: result.complete, warnings: result.warnings }
      if (parseVestiContext(rootResponse.url, rootResponse.body)) throw new Error('Vesti: nenhum produto público disponível neste catálogo. Confira se o compartilhamento continua ativo.')
    } catch (error) {
      // Never turn an access denial or a failed known catalogue into a generic
      // scan that can show a partial storefront as a successful import.
      if (error?.code === 'CATALOG_ACCESS_DENIED' || sink.count > 0 || options.strictPlatformAdapters || parseVestiContext(rootResponse.url, rootResponse.body)) throw error
      // Older Vesti storefront URLs may lack a discoverable catalogue ID.
      // Only empty adapters can fall back to the generic public crawler.
    }
  }

  if (platform === 'zapfacil' && !isZapFacilCatalogPage(rootResponse.body)) {
    throw new Error('Esta URL do ZapFácil não expõe uma vitrine pública de produtos. Informe o link público da loja/catálogo, não o site da ferramenta.')
  }

  if (platform === 'nuvemshop' || platform === 'lojaintegrada') {
    try {
      const result = await collectDirectedSitemap({
        rootResponse,
        platform,
        request,
        maxProducts,
        maxPages,
        sink,
        onProgress,
        extractSitemapLocations,
        extractProductsFromHtml,
      })
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned, candidateCount: sink.count, candidates: sink.candidates }
    } catch (error) {
      if (options.strictPlatformAdapters) throw error
      // Sites legados sem sitemap de produto continuam pelo crawler genérico.
    }
  }

  if (platform === 'vtex') {
    try {
      const result = await collectVtexPublic({
        rootResponse,request,maxProducts,sink,onProgress,
      })
      if (result.candidateCount) return {
        platform,pagesScanned:result.pagesScanned,candidateCount:sink.count,candidates:sink.candidates,
      }
    } catch(error) {
      if(options.strictPlatformAdapters) throw error
      // Some stores disable legacy search; still inspect publicly visible HTML.
    }
  }

  if (platform === 'tray') {
    try {
      const result = await collectTrayPublic({ rootResponse, request, maxProducts, sink, onProgress })
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned, candidateCount: sink.count, candidates: sink.candidates }
    } catch (error) {
      if (options.strictPlatformAdapters) throw error
      // Algumas lojas Tray restringem a API pública; nesses casos há fallback genérico.
    }
  }

  if (platform === 'braavo') {
    // An identified Braavo storefront may never degrade to a generic partial
    // crawl. The job's completion guard rejects an incomplete directed scan.
    const result = await collectBraavo(rootResponse, request, maxProducts, maxPages, sink, onProgress)
    return { platform, ...result, candidates: sink.candidates }
  }

  if (platform === 'shopify') {
    try {
      const result = await collectShopify(rootResponse.url, request, maxProducts, sink, onProgress)
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned + 1, candidateCount: sink.count, candidates: sink.candidates }
    } catch { /* generic fallback below; already collected batches remain deduplicated */ }
  }

  if (platform === 'woocommerce') {
    try {
      const result = await collectWooCommerce(rootResponse.url, request, maxProducts, sink, onProgress)
      if (result.candidateCount) return { platform, pagesScanned: result.pagesScanned + 1, candidateCount: sink.count, candidates: sink.candidates }
    } catch { /* generic fallback below */ }
  }

  const result = await collectGeneric(rootResponse, request, maxProducts, maxPages, onProgress, sink)
  if (!sink.count) {
    throw new Error(
      'O scanner conseguiu acessar o site, mas não encontrou produtos com dados públicos reconhecíveis. ' +
      'Confira se o link abre uma vitrine com produtos, se exige login ou se carrega o catálogo exclusivamente via JavaScript. ' +
      'Você também pode importar um PDF ou imagens do catálogo.'
    )
  }
  return { platform, pagesScanned: result.pagesScanned, candidateCount: sink.count, candidates: sink.candidates }
}
