import crypto from 'node:crypto'
import sharp from 'sharp'
import { load } from 'cheerio'
import { extractProductsFromHtml, safeRequest } from './scanner-collector.mjs'
import { extractFacilZapDetailProduct } from './scanner-platforms.mjs'

// Importações (FácilZap/scanner) não passavam pela fila de WebP dos uploads manuais.
// Agendar somente após INSERT confirmado; nenhuma falha da fila bloqueia a publicação.
// A fila BullMQ já existente na aplicação processa o ID, não bytes da imagem.
let importVariantQueuePromise
function enqueueImportedMediaVariant(assetId) {
  if (!process.env.REDIS_URL) return // O backfill manual cobre instalações sem Redis.
  if (!importVariantQueuePromise) {
    importVariantQueuePromise = import('./redis-media-jobs.mjs')
      .then(({ createRedisMediaVariantQueue }) => createRedisMediaVariantQueue({
        onError: error => console.warn('[shopvax-import-media] queue:', error?.message || error),
      }))
      .catch(error => {
        importVariantQueuePromise = null
        console.warn('[shopvax-import-media] fila indisponível:', error?.message || error)
        return null
      })
  }
  void importVariantQueuePromise.then(queue => {
    if (!queue) return
    void queue.enqueue(assetId).done.then(ok => {
      if (!ok) console.warn('[shopvax-import-media] variante não enfileirada:', assetId)
    }).catch(error => console.warn('[shopvax-import-media] variante:', error?.message || error))
  })
}

const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_LOCALIZED_ASSETS_PER_PRODUCT = 120
const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])

function cleanUrl(value) {
  return String(value || '').trim().slice(0, 2048)
}

function normalizeText(value) {
  return String(value || '').trim().toLowerCase()
}

export function isLocalShopvaxMedia(value) {
  return /^\/media\/[A-Za-z0-9_-]+(?:[?#].*)?$/.test(String(value || '').trim())
}

function isRemoteHttp(value) {
  try {
    const url = new URL(String(value || ''))
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function mimeType(value) {
  return String(value || '').split(';')[0].trim().toLowerCase()
}

function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return ''
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return 'image/png'
  const head6 = buffer.subarray(0, 6).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buffer.length >= 12 && buffer.subarray(4, 12).toString('ascii').startsWith('ftypavi')) return 'image/avif'
  return ''
}

function originalName(value) {
  try {
    const url = new URL(value)
    const raw = url.pathname.split('/').filter(Boolean).at(-1) || 'imagem-importada'
    return decodeURIComponent(raw).slice(0, 255)
  } catch {
    return 'imagem-importada'
  }
}

function browserHeaders(referer = '') {
  const headers = {
    'accept-language': 'pt-BR,pt;q=0.9,en;q=0.7',
    'cache-control': 'no-cache',
  }
  if (referer && isRemoteHttp(referer)) {
    const clean = cleanUrl(referer)
    headers.referer = clean
    try { headers.origin = new URL(clean).origin } catch {}
  }
  return headers
}

export async function fetchImportImage(url, { request = safeRequest, referer = '' } = {}) {
  const source = cleanUrl(url)
  if (!isRemoteHttp(source)) throw new Error('URL de imagem inválida.')

  const response = await request(source, {
    accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8',
    headers: browserHeaders(referer),
    maxBytes: MAX_REMOTE_IMAGE_BYTES,
    maxOutputBytes: MAX_REMOTE_IMAGE_BYTES,
    responseType: 'buffer',
  })

  if (!response?.ok) {
    const error = new Error(`Imagem respondeu HTTP ${Number(response?.status || 0)}.`)
    error.status = Number(response?.status || 0)
    throw error
  }
  const buffer = Buffer.isBuffer(response.buffer) ? response.buffer : Buffer.from(response.buffer || [])
  if (!buffer.length) throw new Error('A imagem retornou vazia.')
  if (buffer.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('Imagem maior que o limite de importação.')

  const reportedType = mimeType(response.contentType)
  const detectedType = sniffImageMime(buffer)
  const type = ALLOWED_IMAGE_TYPES.has(reportedType) ? reportedType : detectedType
  if (!ALLOWED_IMAGE_TYPES.has(type)) throw new Error('O endereço não retornou uma imagem suportada.')

  return { buffer, mimeType: type }
}

export function isBraavoImageUrl(value) {
  try {
    const url = new URL(String(value || ''))
    return url.protocol === 'https:' &&
      url.hostname.toLowerCase() === 'thumb.braavo.me' &&
      /^\/slave\/(?:0|200|600|1000)\/.+/.test(url.pathname)
  } catch {
    return false
  }
}

function braavoImageUrl(value, width) {
  try {
    const url = new URL(String(value || ''))
    if (!isBraavoImageUrl(url.toString())) return ''
    url.pathname = url.pathname.replace(/^\/slave\/(?:0|200|600|1000)\//, `/slave/${width}/`)
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

async function imagePixels(buffer) {
  try {
    const metadata = await sharp(buffer, { failOn: 'none', limitInputPixels: 100_000_000 }).metadata()
    const width = Number(metadata.width || 0)
    const height = Number(metadata.height || 0)
    return { width, height, pixels: width * height }
  } catch {
    return { width: 0, height: 0, pixels: 0 }
  }
}

// File-serving hosts observed on public FácilZap storefronts. The scanner
// used to invent arquivos.facilzap.app.br for relative product image paths.
// Older URLs must remain accepted to recover existing review records; try
// the product CDN before other documented provider-host aliases on HTTP 404.
const FACILZAP_MEDIA_HOSTS = [
  'assets-cdn.facilzap.app.br',
  'assets.facilzap.app.br',
  'arquivos-cdn.facilzap.app.br',
  'arquivos.facilzap.app.br',
  'arquivos.facilzap.com.br',
]

// Only replace the host. Preserve the exact file path and query parameters.
// The response still must pass image validation before being stored.
function facilZapMediaFallbacks(source) {
  try {
    const url = new URL(source)
    if (url.protocol !== 'https:' || !FACILZAP_MEDIA_HOSTS.includes(url.hostname.toLowerCase())) return []
    return FACILZAP_MEDIA_HOSTS
      .filter(hostname => hostname !== url.hostname.toLowerCase())
      .map(hostname => {
        const alternate = new URL(url)
        alternate.hostname = hostname
        alternate.hash = ''
        return alternate.toString()
      })
  } catch {
    return []
  }
}

export async function fetchBestImportImage(url, { request = safeRequest, referer = '' } = {}) {
  const source = cleanUrl(url)
  if (!isBraavoImageUrl(source)) {
    try {
      const fetched = await fetchImportImage(source, { request, referer })
      return { ...fetched, resolvedUrl: source }
    } catch (firstError) {
      if (firstError?.status !== 404) throw firstError
      const fallbacks = facilZapMediaFallbacks(source)
      if (!fallbacks.length) throw firstError
      for (const alternate of fallbacks) {
        try {
          const fetched = await fetchImportImage(alternate, { request, referer })
          return { ...fetched, resolvedUrl: alternate }
        } catch {
          // Keep trying the other approved provider hostname.
        }
      }
      // Preserve the original 404 classification without leaking signed URLs.
      const failed = new Error('Imagem respondeu HTTP 404 em todos os domínios de arquivos conhecidos da FácilZap.')
      failed.status = 404
      throw failed
    }
  }

  const originalUrl = braavoImageUrl(source, 0) || source
  const candidates = []
  let firstError
  // A missing /slave/0 rendition does not mean the source image is missing.
  // Try the original, then approved higher-resolution renditions, and the
  // exact advertised URL if necessary. Keep SSRF, size and MIME validation.
  for (const candidateUrl of new Set([originalUrl, braavoImageUrl(source, 1000), braavoImageUrl(source, 600), source])) {
    if (!candidateUrl) continue
    // Do not request a low-resolution thumbnail if a usable image is already available.
    if (candidateUrl === source && /\/slave\/200\//.test(new URL(source).pathname) && candidates.length) continue
    try {
      const fetched = await fetchImportImage(candidateUrl, { request, referer })
      const size = await imagePixels(fetched.buffer)
      if (!size.pixels) throw new Error('Imagem Braavo inválida ou ilegível.')
      candidates.push({ fetched, url: candidateUrl, ...size })
      if (size.width >= 1000) break
    } catch (error) {
      firstError ||= error
    }
  }
  if (!candidates.length) throw firstError || new Error('Nenhuma versão válida da imagem Braavo.')

  candidates.sort((a, b) => b.pixels - a.pixels || b.fetched.buffer.length - a.fetched.buffer.length)
  const best = candidates[0]
  return {
    ...best.fetched,
    resolvedUrl: best.url,
    width: best.width,
    height: best.height,
  }
}

async function persistRemoteImage(query, { storeId, url, referer, request }) {
  const source = cleanUrl(url)
  if (isLocalShopvaxMedia(source)) return source
  if (!isRemoteHttp(source)) return ''

  const cached = await query(
    'SELECT id FROM media_assets WHERE store_id=$1 AND source_url=$2 LIMIT 1',
    [storeId, source],
  )
  if (cached.rowCount) return `/media/${cached.rows[0].id}`

  const fetched = await fetchBestImportImage(source, { request, referer })
  const assetId = crypto.randomUUID()
  const inserted = await query(
    `INSERT INTO media_assets (id,store_id,mime_type,original_name,byte_size,data,source_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (store_id,source_url) WHERE source_url IS NOT NULL DO NOTHING
     RETURNING id`,
    [assetId, storeId, fetched.mimeType, originalName(source), fetched.buffer.length, fetched.buffer, source],
  )
  if (inserted.rows[0]?.id) {
    enqueueImportedMediaVariant(inserted.rows[0].id)
    return `/media/${inserted.rows[0].id}`
  }
  // Reuse the asset stored by another concurrent job without an UPDATE lock.
  const existing = await query(
    'SELECT id FROM media_assets WHERE store_id=$1 AND source_url=$2 LIMIT 1',
    [storeId, source],
  )
  if (!existing.rows[0]?.id) throw new Error('Não foi possível confirmar a imagem armazenada.')
  return `/media/${existing.rows[0].id}`
}

function unique(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(cleanUrl).filter(Boolean))]
}

function candidateImages(candidate) {
  return unique([
    ...(Array.isArray(candidate?.images) ? candidate.images : []),
    ...(Array.isArray(candidate?.variants)
      ? candidate.variants.flatMap((variant) => Array.isArray(variant?.images) ? variant.images : [])
      : []),
  ])
}

// Read image addresses actually rendered on the verified product page. This
// avoids guessing CDN paths from the abbreviated FácilZap API filenames.
// Product identity MUST be verified before calling this helper.
function renderedProductImages(html, pageUrl, productIdentityVerified = false) {
  const $ = load(String(html || ''))
  const found = []
  const add = (raw) => {
    if (!raw) return
    try {
      const url = new URL(String(raw).trim(), pageUrl)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return
      url.hash = ''
      const value = url.toString()
      if (!found.includes(value)) found.push(value)
    } catch {}
  }
  const takeSrcset = (value) => {
    const choices = String(value || '').split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean)
    if (choices.length) add(choices.at(-1))
  }
  // Only take a metadata image from a page explicitly identifying as a
  // product, not from a generic home-page redirect displaying the shop logo.
  const pageType = String($('meta[property="og:type"]').attr('content') || '')
  if (productIdentityVerified || /^product(?:\.|$)/i.test(pageType)) {
    add($('meta[property="og:image"]').attr('content'))
    add($('meta[property="og:image:secure_url"]').attr('content'))
  }
  const selectors = [
    '[data-product-gallery] img', '[data-product-images] img',
    '.product-gallery img', '.product-images img', '.product-image img',
    '.product-media img', '.product-thumbnails img', '.product-thumbs img',
    '.produto-imagens img', '.produto-imagem img', '.produto-thumbs img',
    '.fotos-produto img', '.galeria-produto img', '#galeria-produto img',
    '.product-gallery source', '.product-images source',
    '.produto-imagens source', '[data-product-gallery] source',
  ]
  $(selectors.join(',')).each((_index, node) => {
    const $node = $(node)
    for (const key of ['data-full','data-original','data-image-url','data-large-image','data-zoom-image','data-src','src']) {
      add($node.attr(key))
    }
    takeSrcset($node.attr('data-srcset'))
    takeSrcset($node.attr('srcset'))
  })
  return found.slice(0, 40)
}

export async function recoverImportImagesFromSource(sourceUrl, product, { request = safeRequest } = {}) {
  const source = cleanUrl(sourceUrl)
  if (!isRemoteHttp(source)) return []

  const response = await request(source, {
    accept: 'text/html,application/xhtml+xml',
    headers: browserHeaders(source),
    maxBytes: 6 * 1024 * 1024,
  })
  if (!response?.ok || !String(response.contentType || '').includes('html')) return []

  const generic = extractProductsFromHtml(response.body, response.url || source)
  const facilZapDetail = extractFacilZapDetailProduct(response.body, response.url || source)
  const sku = normalizeText(product?.sku)
  const name = normalizeText(product?.name)
  const generatedId = /^fz(\d+)$/i.exec(sku)?.[1] || ''
  const matches = (candidate) => {
    if (!candidate) return false
    const candidateSku = normalizeText(candidate.sku)
    const candidateName = normalizeText(candidate.title)
    const candidateId = normalizeText(candidate.external_id)
    const exactName = Boolean(name && candidateName && candidateName === name)
    // FZ12345 is a synthetic ShopVax SKU built from the FácilZap product ID.
    // The original page can legitimately carry a different merchant SKU.
    // Require both the same immutable FácilZap ID and matching product name,
    // rather than treating an artificial SKU mismatch as a different product.
    if (generatedId && candidateId && candidateId !== generatedId) return false
    if (generatedId && candidateId === generatedId && exactName) return true
    if (sku && candidateSku) return candidateSku === sku
    return exactName
  }
  const verified = [facilZapDetail, ...(Array.isArray(generic) ? generic : [])].filter(matches)
  if (!verified.length) return []

  // Prefer the actual browser/gallery URLs over guessed CDN paths embedded in
  // the paging JSON. Include all matching sources: previously, a matching
  // DadosProduto hid useful images from JSON-LD / HTML galleries.
  return unique([
    ...renderedProductImages(response.body, response.url || source, true),
    ...verified.flatMap(candidateImages),
  ]).slice(0, 80)
}

function mediaFailureReason(error) {
  const message = String(error?.message || '')
  const status = /Imagem respondeu HTTP (\d{3})\b/.exec(message)
  if (status) return 'HTTP ' + status[1] + ' ao baixar a foto'
  if (/maior que o limite|Resposta maior que o limite/i.test(message)) return 'foto acima do limite de 12 MB'
  if (/imagem suportada/i.test(message)) return 'servidor não entregou formato de imagem válido'
  if (/retornou vazia/i.test(message)) return 'resposta de imagem vazia'
  if (/tempo demais|ETIMEDOUT|timeout/i.test(message)) return 'tempo limite no download'
  if (/ENOTFOUND|EAI_AGAIN|domínio informado não aponta/i.test(message)) return 'falha de DNS ou domínio inacessível'
  if (/ECONNRESET|ECONNREFUSED|socket hang up/i.test(message)) return 'conexão recusada ou interrompida'
  if (/imagem armazenada|media_assets|constraint|database|connection/i.test(message)) return 'falha ao gravar mídia no banco'
  return 'falha de rede ou armazenamento'
}
function mediaFailureSummary(url, error) {
  let host = 'servidor de imagens'
  try { host = new URL(url).hostname.slice(0, 100) } catch {}
  return host + ': ' + mediaFailureReason(error)
}

async function localizeUrlList(query, { storeId, urls, sourceUrl, request, maxAssets }) {
  const replacements = new Map()
  const failedUrls = new Set()
  const failures = []
  let localized = 0
  let failed = 0

  for (const candidate of unique(urls).slice(0, Math.max(1, Number(maxAssets) || MAX_LOCALIZED_ASSETS_PER_PRODUCT))) {
    if (isLocalShopvaxMedia(candidate)) {
      replacements.set(candidate, candidate)
      continue
    }
    if (!isRemoteHttp(candidate)) continue
    try {
      const local = await persistRemoteImage(query, { storeId, url: candidate, referer: sourceUrl, request })
      if (local) {
        replacements.set(candidate, local)
        localized += 1
      }
    } catch (error) {
      failedUrls.add(candidate)
      failed += 1
      if (failures.length < 5) failures.push(mediaFailureSummary(candidate, error))
    }
  }

  return { replacements, failedUrls, failures, localized, failed }
}

export async function localizeImportedProductMedia({
  query,
  storeId,
  product,
  sourceUrl = '',
  request = safeRequest,
  maxAssets = MAX_LOCALIZED_ASSETS_PER_PRODUCT,
}) {
  if (typeof query !== 'function') throw new Error('Consulta ao banco não configurada.')
  const mediaType = product?.media_type === 'video' ? 'video' : 'image'
  const baseImages = unique(product?.images)
  const variantGroups = Array.isArray(product?.variant_images) ? product.variant_images : []
  const originalUrls = unique([
    ...(mediaType === 'image' ? [product?.media_url] : []),
    ...baseImages,
    ...variantGroups.flatMap((group) => Array.isArray(group?.images) ? group.images : []),
  ])

  const firstPass = await localizeUrlList(query, {
    storeId,
    urls: originalUrls,
    sourceUrl,
    request,
    maxAssets,
  })

  let recoveredUrls = []
  let recoveryFailure = ''
  const firstPassHasLocal = [...firstPass.replacements.values()].some(isLocalShopvaxMedia)
  if (mediaType === 'image' && !firstPassHasLocal && isRemoteHttp(sourceUrl)) {
    try {
      recoveredUrls = await recoverImportImagesFromSource(sourceUrl, product, { request })
    } catch (error) {
      recoveredUrls = []
      recoveryFailure = mediaFailureSummary(sourceUrl, error)
    }
  }

  const recoveryPass = recoveredUrls.length
    ? await localizeUrlList(query, {
        storeId,
        urls: recoveredUrls,
        sourceUrl,
        request,
        maxAssets: Math.max(1, Number(maxAssets) || MAX_LOCALIZED_ASSETS_PER_PRODUCT),
      })
    : { replacements: new Map(), failedUrls: new Set(), failures: [], localized: 0, failed: 0 }

  const replacements = new Map([...firstPass.replacements, ...recoveryPass.replacements])
  const failedUrls = new Set([...firstPass.failedUrls, ...recoveryPass.failedUrls])
  const replace = (value) => replacements.get(cleanUrl(value)) || cleanUrl(value)

  const mappedBase = unique(baseImages.map(replace))
  const recoveredMapped = unique(recoveredUrls.map(replace))
  const localBase = unique([...mappedBase, ...recoveredMapped].filter(isLocalShopvaxMedia))
  const images = localBase.length
    ? localBase
    : unique([...mappedBase, ...recoveredMapped]).filter((value) => !failedUrls.has(value))

  const variantImages = variantGroups.map((group) => {
    const mapped = unique((Array.isArray(group?.images) ? group.images : []).map(replace))
    const local = mapped.filter(isLocalShopvaxMedia)
    return {
      ...group,
      images: local.length ? local : mapped.filter((value) => !failedUrls.has(value)),
    }
  })

  let mediaUrl = replace(product?.media_url)
  if (mediaType === 'image') {
    const firstLocal = images.find(isLocalShopvaxMedia)
    if (!isLocalShopvaxMedia(mediaUrl) && firstLocal) mediaUrl = firstLocal
    if (failedUrls.has(mediaUrl) && firstLocal) mediaUrl = firstLocal
    if (!mediaUrl) mediaUrl = images[0] || ''
  }

  return {
    mediaUrl,
    images,
    variantImages,
    localized: firstPass.localized + recoveryPass.localized,
    failed: firstPass.failed + recoveryPass.failed,
    recovered: recoveredUrls.length,
    // Expose only hostname and a classified failure, never signed URLs or tokens.
    failureReasons: [...new Set([...firstPass.failures, ...recoveryPass.failures, recoveryFailure].filter(Boolean))].slice(0, 5),
    changed: mediaUrl !== cleanUrl(product?.media_url) ||
      JSON.stringify(images) !== JSON.stringify(baseImages) ||
      JSON.stringify(variantImages) !== JSON.stringify(variantGroups),
  }
}
