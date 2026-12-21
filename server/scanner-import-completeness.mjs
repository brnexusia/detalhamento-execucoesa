/**
 * Enforce completion only for adapters that report verified pagination state.
 * Legacy generic and non-site collectors remain compatible.
 */
export function requireCompleteCatalog(result, persistedCount) {
  const reported = result?.candidateCount
  if (result?.complete === true && Number.isSafeInteger(reported) && Number.isSafeInteger(persistedCount) && reported !== persistedCount) {
    throw new Error(`A captura do catálogo divergiu do banco: ${reported} produto(s) capturado(s), ${persistedCount} gravado(s). A revisão foi bloqueada; tente novamente.`)
  }
  if (result?.complete !== false) return
  const explanation = Array.isArray(result.warnings)
    ? result.warnings.map(x => String(x).slice(0, 180)).join('; ') : ''
  throw new Error('A captura do catálogo foi parcial e não foi enviada à revisão.' +
    (explanation ? ' ' + explanation : ' Verifique a paginação e tente novamente.'))
}

/** A verified Braavo snapshot can be reviewed explicitly even if incomplete.
 * Never mislabel it as complete, and never allow an empty partial snapshot.
 * Other adapters retain their existing strict completion contract.
 */
export function braavoPartialReviewWarning(result, persistedCount) {
  if (result?.platform !== 'braavo' || !(persistedCount > 0)) return ''
  const expected = Number(result.expectedProducts)
  const reported = Number(result.candidateCount)
  const mismatch = Number.isFinite(reported) && reported !== persistedCount
  if (result.complete !== false && !mismatch) return ''
  const discovered = Number(result.categoriesDiscovered)
  const scanned = Number(result.categoriesScanned)
  const modelSummary = Number.isFinite(expected) && expected > 0
    ? `${persistedCount} de ${expected} modelo(s) identificados foram preservados.`
    : `${persistedCount} modelo(s) foram preservados.`
  const categorySummary = Number.isFinite(discovered) && Number.isFinite(scanned) && scanned !== discovered
    ? ` ${scanned} de ${discovered} categorias verificadas; pode haver outros produtos não identificados.` : ''
  const detail = Array.isArray(result.warnings) ? result.warnings.map(x => String(x).slice(0, 180)).join('; ') : ''
  return ('Captura parcial: ' + modelSummary + categorySummary +
    ' Revise e selecione apenas os produtos que deseja importar. O catálogo de origem não foi confirmado como completo.' +
    (mismatch ? ' A quantidade gravada divergiu da captura.' : '') + (detail ? ' ' + detail : '')).slice(0, 2000)
}

export function isBraavoPartialReview(job) {
  return job?.platform === 'braavo' && String(job.error || '').startsWith('Captura parcial: ')
}
