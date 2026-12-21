import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Edit3,
  FileText,
  Images,
  MessageCircle,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { confirmAction } from './ui-dialogs'
import { api, type ImportJob, type ImportScannerState, type ImportReviewData, type ImportReviewProduct, type ImportReviewSummary } from './api'
import './scanner-module1.css'

function statusLabel(status: ImportJob['status']) {
  if (status === 'queued') return 'Aguardando scanner'
  if (status === 'scanning') return 'Escaneando'
  if (status === 'processing') return 'Organizando produtos'
  if (status === 'review') return 'Pronto para revisão'
  if (status === 'completed') return 'Concluído'
  if (status === 'failed') return 'Falhou'
  return status === 'cancelled' ? 'Cancelado' : status
}

function platformLabel(value: string) {
  if (!value || value === 'generic') return 'Site próprio'
  if (value === 'shopify') return 'Shopify'
  if (value === 'woocommerce') return 'WooCommerce'
  if (value === 'nuvemshop') return 'Nuvemshop'
  if (value === 'lojaintegrada') return 'Loja Integrada'
  if (value === 'tray') return 'Tray'
  if (value === 'alexandre-bijoux') return 'Alexandre Bijoux'
  if (value === 'pdf') return 'Catálogo PDF'
  if (value === 'google-photos') return 'Google Fotos'
  if (value === 'image-link') return 'Link de imagem'
  if (value === 'whatsapp') return 'WhatsApp Business'
  return value
}

function jobDetails(job: ImportJob) {
  if (job.status === 'completed' && job.platform === 'alexandre-bijoux') {
    return `Alexandre Bijoux · ${job.published_count ?? 0} cadastrado(s) de ${job.selected_count} selecionado(s)`
  }
  if (job.status === 'completed' && job.platform === 'pdf') {
    return `Catálogo PDF · ${job.published_count ?? 0} produto(s) cadastrado(s) de ${job.selected_count} selecionado(s)`
  }
  if (job.status === 'review') {
    const alerts = job.warning_count ? ` · ${job.warning_count} para conferir` : ''
    const duplicates = job.duplicate_count ? ` · ${job.duplicate_count} duplicado(s) removido(s)` : ''
    return `${platformLabel(job.platform)} · ${job.normalized_count} encontrado(s)${alerts}${duplicates}`
  }
  return `${job.platform ? `${platformLabel(job.platform)} · ` : ''}${job.result_count} produto(s) · ${job.pages_scanned} ${job.platform === 'facilzap' ? 'consultas' : 'página(s)'}`
}

const warningLabels: Record<string, string> = {
  missing_name: 'Sem nome',
  missing_price: 'Sem preço',
  missing_image: 'Sem imagem',
  uncertain_category: 'Tipo da peça precisa ser confirmado',
  manual_review: 'Conferir no PDF original',
  missing_sku: 'Sem SKU',
  missing_category: 'Sem categoria',
  missing_description: 'Sem descrição',
}

function cloneReviewData(data: ImportReviewData): ImportReviewData {
  return {
    ...data,
    images: [...(data.images || [])],
    variations: (data.variations || []).map((group) => ({ name: group.name, options: [...group.options] })),
  }
}

function formatReviewPrice(data: ImportReviewData) {
  if (data.price == null || !Number.isFinite(Number(data.price))) return 'Preço não encontrado'
  const currency = typeof data.currency === 'string' && /^[A-Z]{3}$/i.test(data.currency) ? data.currency : 'BRL'
  return Number(data.price).toLocaleString('pt-BR', { style: 'currency', currency })
}

function validReviewProduct(product: ImportReviewProduct | undefined) {
  return !!product && typeof product.id === 'string' && typeof product.selected === 'boolean' &&
    !!product.data && typeof product.data.name === 'string' && Array.isArray(product.warnings) &&
    product.warnings.every(warning => typeof warning === 'string')
}

export default function ScannerModule1() {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [pollCount, setPollCount] = useState(0)
  const [visible, setVisible] = useState(document.visibilityState === 'visible')
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'scan' | 'review'>('scan')
  const [url, setUrl] = useState('')
  const [activeCatalogId,setActiveCatalogId] = useState('')
  const [sourceMode, setSourceMode] = useState<'site' | 'pdf' | 'album' | 'whatsapp'>('site')
  const [pdfFile, setPdfFile] = useState<File | null>(null)
  const [uploadVersion, setUploadVersion] = useState(0)
  const [jobs, setJobs] = useState<ImportJob[]>([])
  const [scannerState, setScannerState] = useState<ImportScannerState | null>(null)
  const [busy, setBusy] = useState(false)
  const [pdfTransferPercent, setPdfTransferPercent] = useState(0)
  const [loadingJobs, setLoadingJobs] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const [discardingId, setDiscardingId] = useState<string | null>(null)

  const jobsRequestSequence = useRef(0)
  const reviewRequestSequence = useRef(0)
  const activeReviewJobId = useRef<string | null>(null)
  const [reviewJob, setReviewJob] = useState<ImportJob | null>(null)
  const [reviewProducts, setReviewProducts] = useState<ImportReviewProduct[]>([])
  const [reviewSummary, setReviewSummary] = useState<ImportReviewSummary | null>(null)
  const [reviewFilter, setReviewFilter] = useState<'all' | 'alerts' | 'selected'>('all')
  const [reviewQuery, setReviewQuery] = useState('')
  const [reviewPagination, setReviewPagination] = useState({ limit: 40, offset: 0, total: 0 })
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [selectionBusy, setSelectionBusy] = useState(false)
  const pendingReviewIds = useRef(new Set<string>())
  const reviewSelectionQueue = useRef<Promise<void>>(Promise.resolve())
  const reviewNeedsRefresh = useRef(false)
  const [pendingReviewSelections, setPendingReviewSelections] = useState<Record<string, boolean>>({})
  const [loadedReviewKey, setLoadedReviewKey] = useState('')
  const [photoOcrBusy,setPhotoOcrBusy] = useState(false)
  const [photoOcrProgress,setPhotoOcrProgress] = useState(0)
  const [photoOcrResult,setPhotoOcrResult] = useState('')
  const [recoveringId, setRecoveringId] = useState<string | null>(null)
  const [availableCatalogs,setAvailableCatalogs] = useState<Array<{id:string;name:string;lockedByPlan?:boolean}>>([])
  const [recoveryDestinations,setRecoveryDestinations] = useState<Record<string,string>>({})

  const [editing, setEditing] = useState<ImportReviewProduct | null>(null)
  const [draft, setDraft] = useState<ImportReviewData | null>(null)
  const [editorSelected, setEditorSelected] = useState(false)
  const [editorBusy, setEditorBusy] = useState(false)
  const [editorError, setEditorError] = useState('')
  const pendingReviewCount = Object.keys(pendingReviewSelections).length
  const reviewMutationBusy = pendingReviewCount > 0 || selectionBusy || photoOcrBusy || editorBusy
  const reviewViewKey = JSON.stringify([reviewJob?.id, reviewFilter, reviewQuery])
  const reviewSelectionDisabled = reviewLoading || loadedReviewKey !== reviewViewKey || selectionBusy || photoOcrBusy || editorBusy
  const reviewActionsDisabled = reviewSelectionDisabled || pendingReviewCount > 0

  useEffect(() => {
    // React owns these stable portal targets, including on initial navigation.
    const sync = () => setSlot(document.querySelector<HTMLElement>('.svx-products__top-actions > .scanner-entry-slot'))
    sync()
    window.addEventListener('shopvax:products-ready', sync)
    return () => window.removeEventListener('shopvax:products-ready', sync)
  }, [])
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])
  useEffect(() => {
    const onCatalog = (event: Event) => setActiveCatalogId(
      (event as CustomEvent<{id:string}>).detail?.id || '')
    window.addEventListener('shopvax:active-catalog',onCatalog)
    return () => window.removeEventListener('shopvax:active-catalog',onCatalog)
  }, [])
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('shopvax:scanner-visibility', { detail: { open, mode, reviewBusy: reviewMutationBusy } }))
  }, [open, mode, reviewMutationBusy])

  // The publication button uses the same confirmed job totals as the scanner.
  useEffect(() => {
    if (reviewJob) setJobs(current => current.map(job => job.id === reviewJob.id ? reviewJob : job))
  }, [reviewJob])
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('shopvax:scanner-jobs-changed', { detail: { jobs } }))
  }, [jobs])

  useEffect(() => {
    if (!open) return
    void api.catalogs()
      .then(response => setAvailableCatalogs(response.catalogs.filter(c => !c.lockedByPlan)))
      .catch(err => setError(err instanceof Error ? err.message : 'Não foi possível carregar os catálogos.'))
  }, [open])

  const loadJobs = async (quiet = false) => {
    const sequence = ++jobsRequestSequence.current
    if (!quiet) setLoadingJobs(true)
    try {
      const result = await api.listImportJobs()
      // A slower earlier poll must never overwrite a newer result. This also
      // prevents a healthy progress bar from visually moving backwards.
      if (sequence !== jobsRequestSequence.current) return
      setJobs(result.jobs)
      setScannerState(result.scanner || null)
    } catch (err) {
      if (!quiet && sequence === jobsRequestSequence.current) {
        setError(err instanceof Error ? err.message : 'Não foi possível carregar as importações.')
      }
    } finally {
      if (!quiet) setLoadingJobs(false)
    }
  }

  const loadReview = async (
    jobId: string,
    options: { offset?: number; filter?: 'all' | 'alerts' | 'selected'; q?: string; preserveError?: boolean } = {},
  ) => {
    // A previous catalog or search response must never overwrite the active
    // catalog's title, totals, rows or pagination.
    if (activeReviewJobId.current !== jobId || pendingReviewIds.current.size) return
    const requestSequence = ++reviewRequestSequence.current
    const filter = options.filter ?? reviewFilter
    const q = options.q ?? reviewQuery
    setReviewLoading(true)
    if (!options.preserveError) setReviewError('')
    try {
      const result = await api.reviewImportProducts(jobId, {
        limit: reviewPagination.limit,
        offset: options.offset ?? reviewPagination.offset,
        filter,
        q,
      })
      if (requestSequence !== reviewRequestSequence.current || activeReviewJobId.current !== jobId) return
      if (result?.job?.id !== jobId) throw new Error('O servidor retornou uma importação diferente da solicitada.')
      if (!Array.isArray(result.products) || !result.products.every(validReviewProduct) || !result.summary || !result.pagination) {
        throw new Error('O servidor retornou dados de revisão incompletos.')
      }
      if (!Number.isInteger(result.summary.total_count) || !Number.isInteger(result.summary.selected_count) ||
          result.summary.selected_count < 0 || result.summary.selected_count > result.summary.total_count ||
          result.summary.total_count < result.pagination.total) {
        throw new Error('Os totais da revisão estão inconsistentes. Atualize a importação antes de publicar.')
      }
      setReviewJob(result.job)
      setReviewProducts(result.products)
      setReviewSummary(result.summary)
      setReviewPagination(result.pagination)
      setLoadedReviewKey(JSON.stringify([jobId, filter, q]))
    } catch (err) {
      if (requestSequence === reviewRequestSequence.current && activeReviewJobId.current === jobId) {
        setReviewError(err instanceof Error ? err.message : 'Não foi possível carregar a revisão.')
      }
    } finally {
      if (requestSequence === reviewRequestSequence.current && activeReviewJobId.current === jobId) setReviewLoading(false)
    }
  }

  useEffect(() => {
    if (!open || mode !== 'scan' || !visible || !jobs.some((job) => ['queued', 'scanning', 'processing'].includes(job.status))) return
    // Frequent progress updates while the modal is visible; no idle polling.
    const delay = 1_800
    const timer = window.setTimeout(() => {
      void loadJobs(true)
      setPollCount((current) => current + 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [open, mode, jobs, pollCount, visible])

  useEffect(() => {
    if (!open || mode !== 'review' || !reviewJob) return
    const timer = window.setTimeout(() => {
      void loadReview(reviewJob.id, { offset: 0, filter: reviewFilter, q: reviewQuery })
    }, 250)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewFilter, reviewQuery])

  const show = () => {
    if (pendingReviewIds.current.size) return
    setLoadedReviewKey('')
    activeReviewJobId.current = null
    reviewRequestSequence.current += 1
    setReviewSummary(null)
    setReviewProducts([])
    setPollCount(0)
    setOpen(true)
    setMode('scan')
    setError('')
    setSuccess('')
    setReviewJob(null)
    setEditing(null)
    void loadJobs()
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setPdfTransferPercent(0)
    setError('')
    setSuccess('')
    try {
      if (sourceMode === 'site') {
        let submittedHost=''
        try { submittedHost=new URL(url.trim()).hostname.toLowerCase() } catch { /* API validates malformed URLs */ }
        if (submittedHost === 'alexandrebijoux.com.br' || submittedHost === 'www.alexandrebijoux.com.br') {
          setUrl('https://bijouxalexandre.com.br')
          throw new Error('O endereço estava invertido: alexandrebijoux.com.br. Corrigi o campo para bijouxalexandre.com.br. Confira e clique em Escanear loja novamente.')
        }
      }
      if (sourceMode === 'pdf' && (!pdfFile || pdfFile.size > 100 * 1024 * 1024)) {
        throw new Error('Selecione um PDF válido de até 100 MB.')
      }
      const result = sourceMode === 'pdf'
        ? await api.uploadPdfCatalog(pdfFile!, (sent, total) => setPdfTransferPercent(Math.round(sent / total * 100)))
        : await api.createImportJob(url,activeCatalogId)
      setSuccess(result.duplicated
        ? 'Essa loja já está sendo processada.'
        : sourceMode === 'pdf'
          ? 'PDF recebido. Vamos identificar os produtos para sua revisão.'
          : sourceMode === 'album'
            ? 'Fotos recebidas. O sistema tentará reconhecer nome, preço e quantidade nas etiquetas; confira os dados antes de publicar.'
            : sourceMode === 'whatsapp'
              ? 'Consulta do catálogo WhatsApp iniciada. Você poderá revisar todos os itens retornados.'
              : 'Scanner iniciado. Você pode acompanhar o progresso abaixo.')
      setUrl('')
      setPdfFile(null)
      setUploadVersion((value) => value + 1)
      await loadJobs()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível iniciar o scanner.')
    } finally {
      setBusy(false)
    }
  }

  const discardImport = async (job: ImportJob) => {
    const label = job.status === 'completed'
      ? 'Isso apaga somente o histórico e os dados temporários da importação. Produtos já publicados continuam no catálogo.'
      : 'Isso apaga esta importação e todos os dados temporários coletados. Essa ação não pode ser desfeita.'
    if (!(await confirmAction(`Descartar importação de ${job.source_host}?\n\n${label}`))) return
    setDiscardingId(job.id)
    setError('')
    setSuccess('')
    try {
      await api.discardImportJob(job.id)
      if (reviewJob?.id === job.id) backToImports()
      else await loadJobs()
      setSuccess('Importação descartada e dados temporários removidos.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível descartar a importação.')
    } finally {
      setDiscardingId(null)
    }
  }

  const repairImportDestination = async (job: ImportJob) => {
    const catalogId = recoveryDestinations[job.id] || ''
    const catalog = availableCatalogs.find(item => item.id === catalogId)
    if (!catalog) { setError('Escolha o catálogo que deve receber esta importação.'); return }
    const confirmed = await confirmAction(
      `Associar a importação de ${job.source_host} (${new Date(job.created_at).toLocaleString('pt-BR')}) ao catálogo "${catalog.name}"?\n\n` +
      'Os produtos já importados serão aproveitados, preservando os preços por catálogo e sem excluir os demais. Confira se é a importação correta.',
      'Corrigir destino da importação',
      'Confirmar associação',
    )
    if (!confirmed) return
    setRecoveringId(job.id)
    setError('')
    try {
      const result = await api.assignImportCatalog(job.id,catalogId)
      setSuccess(result.idempotent
        ? 'Esta importação já estava vinculada ao catálogo escolhido.'
        : `Destino corrigido: ${result.assigned} produto(s) vinculado(s) a "${catalog.name}".`)
      await loadJobs()
      window.dispatchEvent(new Event('shopvax:catalog-changed'))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível corrigir o catálogo.')
    } finally { setRecoveringId(null) }
  }

  const recoverLegacyPdf = async (job: ImportJob) => {
    const missing = Math.max(0, job.selected_count - (job.published_count || 0) - (job.skipped_existing_count || 0))
    if (!await confirmAction(
      `Recuperar as ${missing} ocorrências agrupadas no PDF ${job.source_host}?\\n\\n` +
      'Os produtos atuais serão preservados. Só serão criados registros adicionais; categorias ainda como Geral serão ajustadas.',
    )) return
    setRecoveringId(job.id)
    setError('')
    setSuccess('')
    try {
      const result = await api.recoverLegacyPdfImport(job.id)
      setSuccess(`Catálogo corrigido: ${result.recovered} peça(s) recuperada(s), ${result.recategorized} categoria(s) corrigida(s). Total: ${result.total_published}.`)
      window.dispatchEvent(new Event('shopvax:catalog-changed'))
      await loadJobs()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível recuperar as peças do PDF.')
    } finally {
      setRecoveringId(null)
    }
  }

  const recoverAlexandre = async (job: ImportJob) => {
    setRecoveringId(job.id)
    setError('')
    setSuccess('')
    try {
      const { preview } = await api.previewAlexandreRecovery(job.id)
      if (!preview.recoverable) {
        setSuccess(`Catálogo já está associado corretamente: ${preview.selected} produtos.`)
        return
      }
      if (!await confirmAction(
        `A importação de Alexandre Bijoux publicou ${preview.preserved} registros, mas contém ${preview.selected} peças distintas.\\n\\n` +
        `Deseja recuperar ${preview.missing} peças? Os ${preview.preserved} produtos existentes e seus IDs serão preservados.\\n\\n` +
        'A operação será transacional e interrompida se houver fotos sem armazenamento interno ou limite do plano.',
      )) return
      const result=await api.recoverAlexandreImport(job.id,preview.missing)
      setSuccess(`Alexandre corrigido: ${result.recovered} peças recuperadas. Total vinculado: ${result.total_published} produtos.`)
      window.dispatchEvent(new Event('shopvax:catalog-changed'))
      await loadJobs()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível recuperar os produtos do Alexandre.')
    } finally {
      setRecoveringId(null)
    }
  }

  const openReview = async (job: ImportJob) => {
    if (pendingReviewIds.current.size) return
    setLoadedReviewKey('')
    activeReviewJobId.current = job.id
    reviewRequestSequence.current += 1
    setReviewProducts([])
    setReviewSummary(null)
    setReviewError('')
    setPhotoOcrResult('')
    setReviewLoading(true)
    setMode('review')
    setReviewJob(job)
    setReviewFilter('all')
    setReviewQuery('')
    setReviewPagination((current) => ({ ...current, offset: 0, total: job.normalized_count }))
    await loadReview(job.id, { offset: 0, filter: 'all', q: '' })
  }

  const closeScanner = () => {
    if (pendingReviewIds.current.size || selectionBusy || photoOcrBusy || editorBusy) return
    activeReviewJobId.current = null
    reviewRequestSequence.current += 1
    setLoadedReviewKey('')
    setOpen(false)
  }

  const backToImports = () => {
    if (pendingReviewIds.current.size || selectionBusy || photoOcrBusy || editorBusy) return
    setLoadedReviewKey('')
    activeReviewJobId.current = null
    reviewRequestSequence.current += 1
    setReviewLoading(false)
    setMode('scan')
    setReviewJob(null)
    setReviewProducts([])
    setReviewSummary(null)
    setEditing(null)
    void loadJobs()
  }

  const toggleProduct = (product: ImportReviewProduct) => {
    if (!reviewJob || reviewSelectionDisabled || activeReviewJobId.current !== reviewJob.id || pendingReviewIds.current.has(product.id)) return
    const jobId = reviewJob.id
    const selected = !product.selected
    if (!pendingReviewIds.current.size) {
      setReviewError('')
      reviewNeedsRefresh.current = false
    }
    pendingReviewIds.current.add(product.id)
    // Show the intended selection immediately; the last confirmed data stays intact on error.
    setPendingReviewSelections(current => ({ ...current, [product.id]: selected }))
    const save = async () => {
      try {
        if (activeReviewJobId.current !== jobId) return
        const result = await api.updateImportReviewProduct(jobId, product.id, { selected })
        if (activeReviewJobId.current !== jobId) return
        if (result?.job?.id !== jobId || !validReviewProduct(result.product) || result.product.id !== product.id || result.product.selected !== selected ||
            !result.summary || !Number.isInteger(result.summary.total_count) ||
            !Number.isInteger(result.summary.selected_count) || result.summary.selected_count < 0 ||
            result.summary.selected_count > result.summary.total_count) {
          throw new Error('O servidor não confirmou a seleção deste produto.')
        }
        setReviewProducts(current => current.map(item => item.id === product.id ? result.product : item))
        setReviewSummary(result.summary)
        setReviewJob(result.job)
      } catch (err) {
        if (activeReviewJobId.current === jobId) {
          reviewNeedsRefresh.current = true
          setReviewError(product.data.name + ': ' + (err instanceof Error ? err.message : 'Não foi possível alterar a seleção.'))
        }
      } finally {
        pendingReviewIds.current.delete(product.id)
        setPendingReviewSelections(current => {
          const next = { ...current }
          delete next[product.id]
          return next
        })
        // Refresh the filtered list only after all pending selections are confirmed; no stale GET can overwrite them.
        if (!pendingReviewIds.current.size && activeReviewJobId.current === jobId && (reviewFilter === 'selected' || reviewNeedsRefresh.current)) {
          reviewNeedsRefresh.current = false
          await loadReview(jobId, { offset: reviewFilter === 'selected' ? 0 : reviewPagination.offset, preserveError: true })
        }
      }
    }
    // Distinct products may be clicked rapidly, but writes and summary updates are processed in order.
    reviewSelectionQueue.current = reviewSelectionQueue.current.then(save, save)
  }

  const reprocessPhotoLabels = async () => {
    if (!reviewJob || reviewActionsDisabled || pendingReviewIds.current.size) return
    const jobId=reviewJob.id
    setPhotoOcrBusy(true)
    setPhotoOcrProgress(0)
    setPhotoOcrResult('')
    setReviewError('')
    let processed=0,updated=0,cursor='',done=false
    try {
      for(let page=0;page<5000;page++){
        if(activeReviewJobId.current!==jobId)break
        const result=await api.reprocessImportPhotoLabels(jobId,cursor,3)
        processed+=result.processed
        updated+=result.updated
        setPhotoOcrProgress(processed)
        if(result.done){done=true;break}
        if(result.next_cursor===cursor)throw new Error('Não foi possível avançar na reanálise. Atualize a página.')
        cursor=result.next_cursor
      }
      if(done && activeReviewJobId.current===jobId){
        await loadReview(jobId,{offset:0,filter:reviewFilter,q:reviewQuery})
        await loadJobs(true)
        setPhotoOcrResult(
          'Reanálise concluída: '+updated+' produto(s) com dados atualizados. '+
          'Confira os nomes, preços e quantidades antes de selecionar para publicação.',
        )
      }
    } catch (error) {
      if(activeReviewJobId.current===jobId)
        setReviewError(error instanceof Error?error.message:'Não foi possível reanalisar as etiquetas.')
    } finally { setPhotoOcrBusy(false) }
  }

  const bulkSelection = async (action: 'ready' | 'none') => {
    if (!reviewJob || reviewActionsDisabled || pendingReviewIds.current.size) return
    setSelectionBusy(true)
    setReviewError('')
    try {
      const result = await api.updateImportReviewSelection(reviewJob.id, action)
      setReviewSummary(result.summary)
      setReviewJob(result.job)
      await loadReview(reviewJob.id, { offset: reviewPagination.offset })
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : 'Não foi possível alterar a seleção.')
    } finally {
      setSelectionBusy(false)
    }
  }

  const startEdit = (product: ImportReviewProduct) => {
    if (reviewActionsDisabled || pendingReviewIds.current.size) return
    setEditing(product)
    setDraft(cloneReviewData(product.data))
    setEditorSelected(product.selected)
    setEditorError('')
  }

  const saveEdit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!reviewJob || !editing || !draft) return
    setEditorBusy(true)
    setEditorError('')
    try {
      const result = await api.updateImportReviewProduct(reviewJob.id, editing.id, { data: draft, selected: editorSelected })
      setReviewSummary(result.summary)
      setReviewJob(result.job)
      setEditing(null)
      setDraft(null)
      await loadReview(reviewJob.id, { offset: reviewPagination.offset })
    } catch (err) {
      setEditorError(err instanceof Error ? err.message : 'Não foi possível salvar a revisão.')
    } finally {
      setEditorBusy(false)
    }
  }

  const updateDraft = <K extends keyof ImportReviewData>(key: K, value: ImportReviewData[K]) => {
    setDraft((current) => current ? { ...current, [key]: value } : current)
  }

  const updateVariation = (index: number, field: 'name' | 'options', value: string) => {
    if (!draft) return
    const variations = draft.variations.map((group, groupIndex) => {
      if (groupIndex !== index) return group
      return field === 'name'
        ? { ...group, name: value }
        : { ...group, options: value.split(',').map((option) => option.trim()).filter(Boolean) }
    })
    updateDraft('variations', variations)
  }

  const addVariation = () => {
    if (!draft || draft.variations.length >= 5) return
    updateDraft('variations', [...draft.variations, { name: '', options: [] }])
  }

  const removeVariation = (index: number) => {
    if (!draft) return
    updateDraft('variations', draft.variations.filter((_group, groupIndex) => groupIndex !== index))
  }

  const reviewStart = reviewPagination.total ? reviewPagination.offset + 1 : 0
  const reviewEnd = Math.min(reviewPagination.offset + reviewPagination.limit, reviewPagination.total)

  return <>
    {slot && createPortal(
      <button type="button" className="scanner-entry-button" aria-label="Importar catálogo" title="Importar de outra loja, PDF ou fotos" onClick={show}><FileText size={17} /> Importar de outra loja</button>,
      slot,
    )}

    {open && createPortal(
      <div className="scanner-modal-layer" role="dialog" aria-modal="true" aria-labelledby="scanner-title">
        <button type="button" className="scanner-modal-backdrop" aria-label="Fechar" disabled={reviewMutationBusy} onClick={closeScanner} />

        {mode === 'scan' ? <section className="scanner-modal">
          <header>
            <div><span>Migração de catálogo</span><h2 id="scanner-title">Importar catálogo</h2></div>
            <button type="button" onClick={closeScanner}><X size={20} /></button>
          </header>
          <form onSubmit={submit}>
            <div className="scanner-source-tabs" role="group" aria-label="Origem do catálogo">
              <button type="button" aria-pressed={sourceMode === 'site'} className={sourceMode === 'site' ? 'is-active' : ''} onClick={() => setSourceMode('site')}><Search size={16}/> Link de loja</button>
              <button type="button" aria-pressed={sourceMode === 'whatsapp'} className={sourceMode === 'whatsapp' ? 'is-active' : ''} onClick={() => setSourceMode('whatsapp')}><MessageCircle size={16}/> WhatsApp</button>
              <button type="button" aria-pressed={sourceMode === 'pdf'} className={sourceMode === 'pdf' ? 'is-active' : ''} onClick={() => setSourceMode('pdf')}><FileText size={16}/> Arquivo PDF</button>
              <button type="button" aria-pressed={sourceMode === 'album'} className={sourceMode === 'album' ? 'is-active' : ''} onClick={() => setSourceMode('album')}><Images size={16}/> Álbum de fotos</button>
            </div>
            {sourceMode === 'whatsapp' ? <>
              <label><span>Link do catálogo WhatsApp Business</span><input value={url} onChange={event=>setUrl(event.target.value)} inputMode="url" autoComplete="url" placeholder="https://wa.me/c/5511961860913" required autoFocus/></label>
              <p className="scanner-help">Cole o link compartilhado do catálogo (wa.me/c/...). A consulta usa uma instância UAZAPI conectada e autorizada, configurada no servidor. Os produtos retornados vão para revisão, com fotos e preços quando disponibilizados; nada será publicado automaticamente.</p>
            </> : sourceMode === 'site' ? <>
              <label><span>URL da sua loja atual</span><input value={url} onChange={(event) => setUrl(event.target.value)} inputMode="url" autoComplete="url" placeholder="https://minhaloja.com.br" required autoFocus /></label>
              <p className="scanner-help">Cole o endereço público da loja que pertence à sua empresa. O sistema identificará os produtos disponíveis.</p>
            </> : sourceMode === 'album' ? <>
              <label><span>Link público do álbum ou da foto</span><input value={url} onChange={(event) => setUrl(event.target.value)} inputMode="url" autoComplete="url" placeholder="https://photos.app.goo.gl/..." required autoFocus /></label>
              <p className="scanner-help">Aceita até 10.000 fotos por importação de álbuns públicos do Google Fotos, conforme as imagens disponibilizadas pelo link, e links públicos diretos para imagens. As fotos ficam em revisão. Quando houver etiquetas legíveis, o sistema tentará reconhecer nome, preço e quantidade; confira antes de publicar. Álbuns privados ou que exijam login não são acessíveis.</p>
            </> : <>
              <label><span>Seu catálogo em PDF</span><input key={uploadVersion} type="file" accept=".pdf,application/pdf" required onChange={(event) => setPdfFile(event.target.files?.[0] || null)} /></label>
              <p className="scanner-help">PDF de até 100 MB e 200 páginas. O Shopvax lê nomes, referências, preços e fotos quando possível. Também reconhece catálogos editoriais com preços numerados em uma página e as fotos das peças em outra. Catálogos digitalizados podem usar OCR. Confira cada produto e as imagens antes de publicar.</p>
            </>}
            <p className="scanner-help">Produtos extraídos permanecem em revisão e só entram na loja após sua confirmação.</p>
            {error && <p className="scanner-message scanner-message--error">{error}</p>}
            {success && <p className="scanner-message scanner-message--success"><Check size={16} /> {success}</p>}
            <button className="primary-action scanner-submit" disabled={busy}>{busy ? (sourceMode === 'pdf' && pdfTransferPercent > 0 ? 'Enviando PDF ' + pdfTransferPercent + '%…' : 'Processando…') : sourceMode === 'pdf' ? 'Importar PDF para revisão' : sourceMode === 'album' ? 'Importar fotos para revisão' : sourceMode === 'whatsapp' ? 'Consultar catálogo WhatsApp' : 'Escanear loja'}<ArrowRight size={17} /></button>
          </form>
          <div className="scanner-jobs">
            <div><strong>Importações recentes</strong><small>{loadingJobs ? 'Atualizando…' : jobs.length ? `${jobs.length} registro(s)` : 'Nenhuma ainda'}</small></div>
            {jobs.slice(0, 5).map((job) => <article
              key={job.id}
              className={job.status === 'completed' && !job.target_catalog_id ? 'scanner-job--catalog-repair' : undefined}
            >
              <div>
                <strong>{job.source_host}</strong>
                <small>{jobDetails(job)}</small>
                {['queued','scanning','processing'].includes(job.status) && (
                  <div className="scanner-scan-progress" role="status" aria-live="polite">
                    <div className="scanner-scan-progress-label">
                      <strong>{job.status==='queued'?'Aguardando scanner':
                        job.status==='processing'?'Organizando produtos':'Lendo catálogo'}</strong>
                      <b>{Math.max(0,Math.min(99,job.progress||0))}%{job.status==='scanning' ? ' estimado' : ''}</b>
                    </div>
                    <div className="scanner-scan-progress-track" role="progressbar"
                      aria-label="Progresso do scanner"
                      aria-valuemin={0} aria-valuemax={100}
                      aria-valuenow={Math.max(0,Math.min(99,job.progress||0))}>
                      <span style={{width:`${Math.max(0,Math.min(99,job.progress||0))}%`}} />
                    </div>
                    <small>{job.result_count>0?`${job.result_count} produto(s) identificado(s)`:
                      'Iniciando descoberta de produtos…'} · Última atividade: {new Date(job.scan_lease_at || job.updated_at).toLocaleTimeString('pt-BR')} · Pode acompanhar aqui</small>
                    {job.status==='scanning' && Number.isFinite(Date.parse(job.scan_lease_at || job.updated_at)) &&
                      Date.now()-Date.parse(job.scan_lease_at || job.updated_at)>120_000 && (
                      <small className="scanner-job-error">Sem nova atualização há mais de 2 minutos. O servidor pode ter interrompido o scanner; a retomada automática é verificada pelo worker.</small>
                    )}
                  </div>
                )}
                {job.status === 'queued' && scannerState?.localWorkerEnabled === false &&
                  <small className="scanner-job-error">O processador está desativado neste servidor. Verifique se há um worker dedicado ou se SCANNER_WORKER_DISABLED=1 no EasyPanel. Não envie o link novamente.</small>}
                {job.status === 'queued' && scannerState?.localWorkerEnabled && scannerState?.lastTickFailed &&
                  <small className="scanner-job-error">O servidor detectou falha na fila. Confira os logs do ShopVax no EasyPanel; a importação foi preservada.</small>}
                {job.status === 'queued' && scannerState?.localWorkerEnabled && !scannerState?.schedulerStarted &&
                  <small className="scanner-job-error">O worker não iniciou neste servidor. Verifique os logs do EasyPanel.</small>}
                {job.status === 'queued' && scannerState?.localWorkerEnabled && scannerState?.schedulerStarted && scannerState?.lastTickStale &&
                  <small className="scanner-job-error">O servidor não concluiu nenhuma verificação recente da fila. O processador pode estar preso em uma consulta ao banco. Verifique os logs do ShopVax e a conexão do PostgreSQL no EasyPanel.</small>}
                {job.status === 'queued' && scannerState?.localWorkerEnabled && scannerState?.schedulerStarted && !scannerState?.lastTickStale && !scannerState?.lastTickFailed &&
                  <small>Fila de importações ativa. Tarefa preservada; não é necessário enviar o link novamente.</small>}
                {job.status==='failed' && job.error && <small className="scanner-job-error">{job.error}</small>}
                {job.status!=='failed' && job.scan_warning && <small className="scanner-job-error" role="status">{job.scan_warning}</small>}
              </div>
              <div className="scanner-job-actions">
                {job.status === 'failed' && /\bHTTP (?:401|403)\b/.test(job.error || '') &&
                  <button type="button" className="scanner-review-open" onClick={() => {
                    setSourceMode('pdf')
                    setError('')
                    setSuccess('Selecione um PDF autorizado do catálogo de origem para iniciar uma nova revisão.')
                  }}>Importar PDF</button>}
                {job.status === 'failed' && ['alexandrebijoux.com.br', 'www.alexandrebijoux.com.br'].includes(job.source_host) &&
                  <button type="button" className="scanner-review-open" onClick={() => {
                    setSourceMode('site')
                    setUrl('https://bijouxalexandre.com.br')
                    setError('')
                    setSuccess('O link correto foi preenchido. Clique em Escanear loja para iniciar uma nova revisão.')
                  }}>Corrigir endereço</button>}
                {job.status === 'review' && <button type="button" className="scanner-review-open" onClick={() => void openReview(job)}>Revisar</button>}
                {job.status === 'completed' && !job.target_catalog_id && <>
                  <label className="scanner-catalog-repair">
                    <span>Destino desta importação</span>
                    <select aria-label={`Corrigir catálogo de destino para ${job.source_host}`}
                      value={recoveryDestinations[job.id] || ''}
                      disabled={Boolean(recoveringId)}
                      onChange={event=>setRecoveryDestinations(current=>({...current,[job.id]:event.target.value}))}>
                      <option value="">Escolha o catálogo</option>
                      {availableCatalogs.map(catalog=><option key={catalog.id} value={catalog.id}>{catalog.name}</option>)}
                    </select>
                  </label>
                  <button type="button" className="scanner-review-open" disabled={Boolean(recoveringId)||!recoveryDestinations[job.id]}
                    onClick={()=>void repairImportDestination(job)}>
                    {recoveringId===job.id?'Associando…':'Corrigir destino'}
                  </button>
                </>}
                {job.status === 'completed' && job.platform === 'alexandre-bijoux' &&
                  job.selected_count > (job.published_count || 0) + (job.skipped_existing_count || 0) &&
                  <button type="button" className="scanner-review-open" disabled={recoveringId === job.id}
                    onClick={() => void recoverAlexandre(job)}>
                    {recoveringId === job.id ? 'Verificando / recuperando…' : 'Recuperar peças agrupadas'}
                  </button>}
                {job.status === 'completed' && job.platform === 'pdf' && !job.publish_mode && job.selected_count > (job.published_count || 0) + (job.skipped_existing_count || 0) &&
                  <button type="button" className="scanner-review-open" disabled={recoveringId === job.id} onClick={() => void recoverLegacyPdf(job)}>
                    {recoveringId === job.id ? 'Recuperando…' : 'Recuperar peças agrupadas'}
                  </button>}
                <button type="button" className="scanner-discard" disabled={discardingId === job.id} onClick={() => void discardImport(job)} title="Apagar esta importação"><Trash2 size={14} /> {discardingId === job.id ? 'Descartando…' : 'Descartar'}</button>
                <span data-status={job.status}>{job.status === 'scanning' || job.status === 'processing' ? `${statusLabel(job.status)} ${job.progress}%${job.status==='scanning'?' estimado':''}` : job.scan_warning && job.status === 'review' ? 'Revisão parcial' : statusLabel(job.status)}</span>
              </div>
            </article>)}
          </div>
        </section> : <section className="scanner-modal scanner-modal--review">
          <header>
            <div className="scanner-review-heading">
              <button type="button" className="scanner-back" disabled={reviewMutationBusy} onClick={backToImports}><ArrowLeft size={17} /> Importações</button>
              <div><span>Revisão do catálogo</span><h2 id="scanner-title">{reviewJob?.source_host}</h2></div>
            </div>
            <button type="button" aria-label="Fechar revisão" disabled={reviewMutationBusy} onClick={closeScanner}><X size={20} /></button>
          </header>

          <div className="scanner-review-body">
            {reviewJob?.scan_warning && <p className="scanner-message" role="alert"><AlertTriangle size={16} /> {reviewJob.scan_warning}</p>}
            <div className="scanner-review-summary">
              <div><small>Encontrados</small><strong>{reviewSummary?.total_count ?? reviewJob?.normalized_count ?? 0}</strong></div>
              <div><small>Sem alertas</small><strong>{reviewSummary?.ready_count ?? 0}</strong></div>
              <div data-alert={(reviewSummary?.warning_count ?? 0) > 0}><small>Para conferir</small><strong>{reviewSummary?.warning_count ?? 0}</strong></div>
              <div><small>Selecionados</small><strong>{reviewSummary?.selected_count ?? reviewJob?.selected_count ?? 0}</strong></div>
            </div>

            {reviewJob && ['google-photos','image-link'].includes(reviewJob.platform) && <div className="scanner-review-ocr-action">
              <span>As etiquetas nas fotos podem conter nome, preço e quantidade. Revise os dados reconhecidos antes de publicar.</span>
              <button type="button" disabled={reviewActionsDisabled} onClick={() => void reprocessPhotoLabels()}>
                <Search size={15}/>
                {photoOcrBusy ? 'Lendo etiquetas… '+photoOcrProgress+' foto(s)' : 'Ler nomes e preços das fotos'}
              </button>
            </div>}
            <div className="scanner-review-toolbar">
              <label className="scanner-review-search"><Search size={16} /><input value={reviewQuery} disabled={reviewMutationBusy} onChange={(event) => setReviewQuery(event.target.value)} placeholder="Buscar nome, SKU ou categoria" /></label>
              <div className="scanner-review-filters">
                <button type="button" data-active={reviewFilter === 'all'} disabled={reviewMutationBusy} onClick={() => setReviewFilter('all')}>Todos</button>
                <button type="button" data-active={reviewFilter === 'alerts'} disabled={reviewMutationBusy} onClick={() => setReviewFilter('alerts')}>Com alerta</button>
                <button type="button" data-active={reviewFilter === 'selected'} disabled={reviewMutationBusy} onClick={() => setReviewFilter('selected')}>Selecionados</button>
              </div>
              <div className="scanner-review-bulk">
                <button type="button" disabled={reviewActionsDisabled} onClick={() => void bulkSelection('ready')}><CheckCircle2 size={15} /> Selecionar sem alertas</button>
                <button type="button" disabled={reviewActionsDisabled} onClick={() => void bulkSelection('none')}>Limpar seleção</button>
              </div>
            </div>

            {reviewError && <p className="scanner-message scanner-message--error scanner-review-error">{reviewError}</p>}
            {photoOcrResult && <p className="scanner-message scanner-message--success scanner-review-ocr-result">{photoOcrResult}</p>}

            <div className="scanner-review-list" aria-busy={reviewLoading}>
              {reviewLoading && !reviewProducts.length ? <div className="scanner-review-empty">Carregando produtos…</div> : null}
              {!reviewLoading && !reviewProducts.length ? <div className="scanner-review-empty">Nenhum produto encontrado neste filtro.</div> : null}
              {reviewProducts.map((product) => {
                const image = product.data.media_url || product.data.images?.[0] || ''
                const pending = Object.prototype.hasOwnProperty.call(pendingReviewSelections, product.id)
                const checked = pending ? pendingReviewSelections[product.id] : product.selected
                return <article key={product.id} className="scanner-review-product" data-selected={checked}>
                  <label className="scanner-review-check" title={pending ? 'Salvando seleção…' : checked ? 'Remover da importação' : 'Selecionar para importação'} aria-busy={pending}>
                    <input type="checkbox" aria-label={'Selecionar ' + (product.data.name || 'produto sem nome')} checked={checked} disabled={pending || reviewSelectionDisabled} onChange={() => toggleProduct(product)} />
                    <span><Check size={13} /></span>
                  </label>
                  <div className="scanner-review-thumb">{image ? <img src={image} alt="" loading="lazy" /> : <span>Sem foto</span>}</div>
                  <div className="scanner-review-product-copy">
                    <div><strong>{product.data.name || 'Produto sem nome'}</strong>{product.edited && <em>Editado</em>}</div>
                    <small>{product.data.sku || 'Sem SKU'} · {product.data.category || 'Sem categoria'}</small>
                    <b>{formatReviewPrice(product.data)}</b>
                    {product.warnings.length > 0 ? <div className="scanner-review-warnings">{product.warnings.map((warning) => <span key={warning}><AlertTriangle size={11} /> {warningLabels[warning] || warning}</span>)}</div> : <div className="scanner-review-ready"><CheckCircle2 size={12} /> Pronto para importar</div>}
                  </div>
                  <button type="button" className="scanner-review-edit" disabled={reviewActionsDisabled} onClick={() => startEdit(product)}><Edit3 size={15} /> Editar</button>
                </article>
              })}
            </div>

            <div className="scanner-review-footer">
              <small>{reviewStart}–{reviewEnd} de {reviewPagination.total}</small>
              <div>
                <button type="button" disabled={reviewActionsDisabled || reviewPagination.offset === 0} onClick={() => reviewJob && void loadReview(reviewJob.id, { offset: Math.max(0, reviewPagination.offset - reviewPagination.limit) })}><ChevronLeft size={16} /> Anterior</button>
                <button type="button" disabled={reviewActionsDisabled || reviewPagination.offset + reviewPagination.limit >= reviewPagination.total} onClick={() => reviewJob && void loadReview(reviewJob.id, { offset: reviewPagination.offset + reviewPagination.limit })}>Próxima <ChevronRight size={16} /></button>
              </div>
              <p role="status">{pendingReviewCount ? 'Salvando seleção de ' + pendingReviewCount + ' produto(s)…' : 'Nesta etapa nada é publicado na loja. A seleção fica salva para a próxima fase da importação.'}</p>
              <span className="scanner-review-publish-slot" />
            </div>
          </div>
        </section>}
      </div>,
      document.body,
    )}

    {editing && draft && createPortal(
      <div className="scanner-editor-layer" role="dialog" aria-modal="true" aria-labelledby="scanner-editor-title">
        <button type="button" className="scanner-editor-backdrop" aria-label="Fechar editor" onClick={() => setEditing(null)} />
        <form className="scanner-editor" onSubmit={saveEdit}>
          <header><div><span>Revisar produto</span><h3 id="scanner-editor-title">{editing.data.name || 'Produto sem nome'}</h3></div><button type="button" onClick={() => setEditing(null)}><X size={20} /></button></header>
          <div className="scanner-editor-fields">
            <label className="scanner-field-wide"><span>Nome</span><input value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} /></label>
            <label><span>Preço</span><input type="number" min="0" step="0.01" value={draft.price ?? ''} onChange={(event) => updateDraft('price', event.target.value === '' ? null : Number(event.target.value))} /></label>
            <label><span>Moeda</span><input value={draft.currency} maxLength={10} onChange={(event) => updateDraft('currency', event.target.value)} placeholder="BRL" /></label>
            <label><span>SKU</span><input value={draft.sku} onChange={(event) => updateDraft('sku', event.target.value)} /></label>
            <label><span>Categoria</span><input value={draft.category} onChange={(event) => updateDraft('category', event.target.value)} /></label>
            <label><span>Marca</span><input value={draft.brand} onChange={(event) => updateDraft('brand', event.target.value)} /></label>
            <label><span>Embalagem / grade</span><input value={draft.pack} onChange={(event) => updateDraft('pack', event.target.value)} /></label>
            <label className="scanner-field-wide"><span>Descrição</span><textarea rows={4} value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} /></label>
            <label className="scanner-field-wide"><span>Imagens · uma URL por linha</span><textarea rows={3} value={draft.images.join('\n')} onChange={(event) => updateDraft('images', event.target.value.split('\n').map((item) => item.trim()).filter(Boolean))} /></label>

            <div className="scanner-variation-editor scanner-field-wide">
              <div><span>Variações</span>{draft.variations.length < 5 && <button type="button" onClick={addVariation}>+ Adicionar variação</button>}</div>
              {draft.variations.length === 0 && <small>Nenhuma variação encontrada.</small>}
              {draft.variations.map((group, index) => <div className="scanner-variation-row" key={`${index}-${group.name}`}>
                <input aria-label="Nome da variação" placeholder="Ex.: Cor" value={group.name} onChange={(event) => updateVariation(index, 'name', event.target.value)} />
                <input aria-label="Opções da variação" placeholder="Preto, Branco, Azul" value={group.options.join(', ')} onChange={(event) => updateVariation(index, 'options', event.target.value)} />
                <button type="button" aria-label="Remover variação" onClick={() => removeVariation(index)}><X size={15} /></button>
              </div>)}
            </div>

            <label className="scanner-editor-select scanner-field-wide"><input type="checkbox" checked={editorSelected} onChange={(event) => setEditorSelected(event.target.checked)} /><span>Selecionar este produto para a importação</span></label>
            {editorError && <p className="scanner-message scanner-message--error scanner-field-wide">{editorError}</p>}
          </div>
          <footer><button type="button" onClick={() => setEditing(null)}>Cancelar</button><button type="submit" className="primary-action" disabled={editorBusy}>{editorBusy ? 'Salvando…' : 'Salvar revisão'}</button></footer>
        </form>
      </div>,
      document.body,
    )}
  </>
}
