import { canonicalVariationName, decodeHtmlEntities } from './scanner-normalizer.mjs'

function text(value, max) {
  return decodeHtmlEntities(value).replace(/\s+/g, ' ').trim().slice(0, max)
}

function multiline(value, max) {
  return decodeHtmlEntities(value).replace(/\r\n/g, '\n').trim().slice(0, max)
}

function money(value) {
  if (value === '' || value == null) return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return null
  return Math.round(number * 100) / 100
}

function safeMediaUrl(value) {
  const raw = String(value ?? '').trim().slice(0, 1000)
  if (!raw) return ''
  if (/^\/media\/[a-zA-Z0-9-]+$/.test(raw)) return raw
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

function unique(values, maxItems, maxLength) {
  const result = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const item = text(value, maxLength)
    if (!item) continue
    const key = item.toLocaleLowerCase('pt-BR')
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item)
    if (result.length >= maxItems) break
  }
  return result
}

export function sanitizeReviewVariations(value) {
  const groups = []
  const seen = new Set()
  for (const raw of Array.isArray(value) ? value : []) {
    const name = canonicalVariationName(raw?.name)
    const options = unique(raw?.options, 30, 60)
    if (!name || !options.length) continue
    const key = name.toLocaleLowerCase('pt-BR')
    if (seen.has(key)) {
      const existing = groups.find((group) => group.name.toLocaleLowerCase('pt-BR') === key)
      if (existing) existing.options = unique([...existing.options, ...options], 30, 60)
      continue
    }
    seen.add(key)
    groups.push({ name: text(name, 40), options })
    if (groups.length >= 5) break
  }
  return groups
}

function sanitizeVariantImages(value) {
  const result = []
  for (const raw of Array.isArray(value) ? value : []) {
    const images = []
    const seen = new Set()
    for (const item of Array.isArray(raw?.images) ? raw.images : []) {
      const url = safeMediaUrl(item)
      if (!url || seen.has(url)) continue
      seen.add(url)
      images.push(url)
      if (images.length >= 10) break
    }
    if (!images.length) continue
    const selections = {}
    if (raw?.selections && typeof raw.selections === 'object') {
      for (const [name, option] of Object.entries(raw.selections)) {
        const canonical = canonicalVariationName(name)
        const clean = text(option, 60)
        if (canonical && clean) selections[canonical] = clean
      }
    }
    result.push({ selections, images })
    if (result.length >= 80) break
  }
  return result
}

function sanitizeVariantRecords(value) {
  const number = v => v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)
  return (Array.isArray(value) ? value : []).filter(v => v && typeof v === 'object').map(v => ({
    source_variant_id: String(v.source_variant_id ?? '').trim() || null,
    selections: Object.fromEntries(Object.entries(v.selections || {}).filter(([k,x]) => typeof x === 'string' && k && x)),
    sku: String(v.sku ?? '').trim() || null,
    price: number(v.price),
    stock: number(v.stock),
    availability: typeof v.availability === 'boolean' || typeof v.availability === 'string' ? v.availability : null,
    images: (Array.isArray(v.images) ? v.images : []).map(safeMediaUrl).filter(Boolean),
  }))
}

export function sanitizeReviewData(value) {
  const input = value && typeof value === 'object' ? value : {}
  const images = []
  const seenImages = new Set()
  for (const raw of Array.isArray(input.images) ? input.images : []) {
    const url = safeMediaUrl(raw)
    if (!url || seenImages.has(url)) continue
    seenImages.add(url)
    images.push(url)
    if (images.length >= 40) break
  }

  let mediaUrl = safeMediaUrl(input.media_url)
  if (!mediaUrl && images.length) mediaUrl = images[0]
  if (mediaUrl && !images.includes(mediaUrl) && input.media_type !== 'video') images.unshift(mediaUrl)

  return {
    name: text(input.name, 180),
    description: multiline(input.description, 2000),
    sku: text(input.sku, 80),
    category: text(input.category, 80),
    brand: text(input.brand, 100),
    price: money(input.price),
    currency: text(input.currency, 10).toUpperCase(),
    images,
    variant_images: sanitizeVariantImages(input.variant_images),
    source_product_id: String(input.source_product_id ?? '').trim() || null,
    variant_records: sanitizeVariantRecords(input.variant_records),
    media_url: mediaUrl,
    media_type: input.media_type === 'video' ? 'video' : 'image',
    pack: text(input.pack, 160),
    variations: sanitizeReviewVariations(input.variations),
    availability: text(input.availability, 100),
    source_url: safeMediaUrl(input.source_url),
    source: text(input.source, 80),
  }
}

export function reviewWarnings(data) {
  const warnings = []
  if (!data.name) warnings.push('missing_name')
  if (data.price == null) warnings.push('missing_price')
  return warnings
}

function completenessIssues(data) {
  const issues = [...reviewWarnings(data)]
  if (!data.images.length && !data.media_url) issues.push('missing_image')
  if (!data.sku) issues.push('missing_sku')
  if (!data.category) issues.push('missing_category')
  if (!data.description) issues.push('missing_description')
  return issues
}

export function reviewConfidence(issues) {
  const weights = {
    missing_name: 0.45,
    missing_price: 0.25,
    missing_image: 0.12,
    missing_description: 0.07,
    missing_category: 0.06,
    missing_sku: 0.05,
  }
  const penalty = (Array.isArray(issues) ? issues : []).reduce((sum, issue) => sum + (weights[issue] || 0.03), 0)
  return Math.max(0, Math.min(1, Math.round((1 - penalty) * 100) / 100))
}

export function reviewIsPublishable(data) {
  if (String(data?.source || '').toLowerCase() === 'pdf' &&
      /^Acessório para identificar\b/i.test(String(data?.name || '').trim())) return false
  return Boolean(data?.name && Number(data?.price) > 0)
}

export function prepareReview(value) {
  const data = sanitizeReviewData(value)
  const warnings = reviewWarnings(data)
  const issues = completenessIssues(data)
  return { data, warnings, confidence: reviewConfidence(issues), publishable: reviewIsPublishable(data) }
}
