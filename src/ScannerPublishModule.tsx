import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckCircle2, PackageCheck, X } from 'lucide-react'
import { confirmAction } from './ui-dialogs'
import './scanner-publish.css'

type Job = {
  id: string
  source_host: string
  platform: string
  status: string
  normalized_count: number
  selected_count: number
  warning_count: number
  duplicate_count: number
  scan_warning?: string
  target_catalog_id?: string | null
}

type Destination = { id: string; name: string; isDefault: boolean; lockedByPlan?: boolean }
type PdfMode = 'separate' | 'grouped'
type PublishPreview = {
  mode: PdfMode
  selected_count: number
  publication_count: number
  grouped_count: number
  examples: Array<{ name: string; occurrences: number }>
}
type PublishResult = {
  result: { selected: number; created: number; skipped_existing: number; skipped_no_image?: number }
  idempotent: boolean
}
type PublishProgress = {
  jobId: string
  state: 'queued' | 'running' | 'finished' | 'failed'
  phase: string
  message: string
  completed: number
  total: number
  percent: number
  error: string
  result: PublishResult | null
  heartbeatAt: string | null
  updatedAt?: string | null
  attempts: number
  catalogId?: string | null
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: 'include',
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new Error(payload?.error || 'Não foi possível concluir a operação.')
  return payload as T
}

export default function ScannerPublishModule() {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [reviewSlot, setReviewSlot] = useState<HTMLElement | null>(null)
  const [scannerReviewOpen, setScannerReviewOpen] = useState(false)
  const [scannerReviewBusy, setScannerReviewBusy] = useState(false)
  const [visible, setVisible] = useState(document.visibilityState === 'visible')
  const [pollCount, setPollCount] = useState(0)
  const [jobs, setJobs] = useState<Job[]>([])
  const [catalogs, setCatalogs] = useState<Destination[]>([])
  const [activeCatalogId, setActiveCatalogId] = useState('')
  const [destinations, setDestinations] = useState<Record<string,string>>({})
  const [open, setOpen] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState<PublishResult | null>(null)
  const [modes, setModes] = useState<Record<string, PdfMode>>({})
  const [previews, setPreviews] = useState<Record<string, PublishPreview | undefined>>({})
  const [publishProgress, setPublishProgress] = useState<Record<string,PublishProgress>>({})
  const handledCompletion = useRef(new Set<string>())


  const readyJobs = useMemo(
    () => jobs.filter((job) => job.status === 'review' && Number(job.selected_count || 0) > 0),
    [jobs],
  )
  const readyTotal = readyJobs.reduce((sum, job) => sum + Number(job.selected_count || 0), 0)

  const load = async () => {
    try {
      const payload = await request<{ jobs: Job[] }>('/api/admin/imports')
      setJobs(payload.jobs)
    } catch {
      // Preserve the last known jobs during temporary network errors.
      // A publication running on the server must not disappear from the UI.
      if (open) setError('Conexão temporariamente indisponível. A importação continua no servidor; os dados serão atualizados ao reconectar.')
    }
  }

  useEffect(() => {
    // The target is declared by Products; never insert a node into React-managed DOM.
    const sync = () => setSlot(document.querySelector<HTMLElement>('.svx-products__top-actions > .scanner-publish-slot'))
    sync()
    const onScannerVisibility = (event: Event) => {
      const detail = (event as CustomEvent<{ open: boolean; mode?: string; reviewBusy?: boolean }>).detail
      setScannerOpen(Boolean(detail?.open))
      const reviewing = Boolean(detail?.open && detail.mode === 'review')
      setScannerReviewOpen(reviewing)
      setReviewSlot(reviewing ? document.querySelector<HTMLElement>('.scanner-review-publish-slot') : null)
      setScannerReviewBusy(Boolean(detail?.open && detail.reviewBusy))
    }
    const onScannerJobs = (event: Event) => {
      const next = (event as CustomEvent<{ jobs: Job[] }>).detail?.jobs
      if (Array.isArray(next)) setJobs(next)
    }
    window.addEventListener('shopvax:products-ready', sync)
    window.addEventListener('shopvax:scanner-visibility', onScannerVisibility)
    window.addEventListener('shopvax:scanner-jobs-changed', onScannerJobs)
    return () => {
      window.removeEventListener('shopvax:products-ready', sync)
      window.removeEventListener('shopvax:scanner-visibility', onScannerVisibility)
      window.removeEventListener('shopvax:scanner-jobs-changed', onScannerJobs)
    }
  }, [])

  useEffect(() => {
    const onCatalog = (event: Event) => {
      const selected = (event as CustomEvent<{id:string}>).detail?.id || ''
      setActiveCatalogId(selected)
    }
    window.addEventListener('shopvax:active-catalog', onCatalog)
    return () => window.removeEventListener('shopvax:active-catalog', onCatalog)
  }, [])

  useEffect(() => {
    if (!open) return
    void request<{ catalogs: Destination[] }>('/api/admin/catalogs')
      .then(payload => setCatalogs(payload.catalogs.filter(catalog => !catalog.lockedByPlan)))
      .catch(err => setError(err instanceof Error ? err.message : 'Não foi possível carregar os catálogos de destino.'))
  }, [open])

  useEffect(() => {
    if (!open) return
    setDestinations(current => {
      const next = {...current}
      for (const job of readyJobs) {
        if (!next[job.id] && (job.target_catalog_id || activeCatalogId)) next[job.id] = job.target_catalog_id || activeCatalogId
      }
      return next
    })
  }, [open, activeCatalogId, readyJobs])

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    if (!slot && !scannerOpen) return
    void load()
  }, [slot, scannerOpen])

  useEffect(() => {
    // When the scanner is open, its own job snapshots drive this button.
    if (!slot || scannerOpen || !visible || !jobs.some((job) => ['queued', 'scanning', 'processing'].includes(job.status))) return
    const delay = Math.min(30_000, 3_500 * Math.pow(1.5, Math.min(pollCount, 7)))
    const timer = window.setTimeout(() => {
      void load()
      setPollCount((value) => value + 1)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [slot, scannerOpen, visible, jobs, pollCount])

  const loadPublishProgress = async (jobId: string) => {
    try {
      const payload = await request<{ progress: PublishProgress | null }>(
        `/api/admin/imports/${encodeURIComponent(jobId)}/publish-progress`,
      )
      if (!payload.progress) return
      const progress=payload.progress
      setPublishProgress(current=>{
        const previous=current[jobId]
        if(previous?.state==='finished' && progress.state!=='finished')return current
        // Reclaimed jobs restart their measurement from the beginning.
        // Detect a new worker attempt rather than freezing at the old percent.
        if((previous?.attempts || 0) > progress.attempts)return current
        const isRetry=(previous?.attempts || 0) < progress.attempts
        const previousTime=Date.parse(previous?.updatedAt || '')
        const nextTime=Date.parse(progress.updatedAt || '')
        if(!isRetry && Number.isFinite(previousTime) && Number.isFinite(nextTime) && previousTime>nextTime)return current
        if(!isRetry && previous?.state===progress.state &&
          ['queued','running'].includes(progress.state) &&
          previous.percent>progress.percent)return current
        return {...current,[jobId]:progress}
      })
      if(progress.state==='finished' && progress.result && !handledCompletion.current.has(jobId)){
        handledCompletion.current.add(jobId)
        setSuccess(progress.result)
        window.dispatchEvent(new Event('shopvax:catalog-changed'))
        await load()
      }
    } catch {
      // The task continues on the server when a phone/network temporarily drops.
    }
  }

  useEffect(()=>{
    if(!open || !visible)return
    const poll=()=>{
      for(const job of readyJobs) void loadPublishProgress(job.id)
    }
    poll()
    const timer=window.setInterval(poll,1600)
    return ()=>window.clearInterval(timer)
  },[open,visible,readyJobs])

  const loadPreview = async (job: Job, mode: PdfMode) => {
    setPreviews((current) => ({ ...current, [job.id]: undefined }))
    try {
      const payload = await request<{ preview: PublishPreview }>(
        `/api/admin/imports/${encodeURIComponent(job.id)}/publish-preview?mode=${mode}`,
      )
      setPreviews((current) => ({ ...current, [job.id]: payload.preview }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível calcular a prévia.')
    }
  }

  useEffect(() => {
    if (!open) return
    for (const job of readyJobs) {
      if (job.platform === 'pdf') void loadPreview(job, modes[job.id] || 'separate')
    }
  }, [open, readyJobs])

  const show = () => {
    if (scannerReviewBusy) return
    setError('')
    setSuccess(null)
    setOpen(true)
    void load()
  }

  const publish = async (job: Job) => {
    if (scannerReviewBusy) return
    const catalogId = destinations[job.id] || ''
    if (!catalogId || !catalogs.some(c => c.id === catalogId)) {
      setError('Escolha um catálogo de destino válido antes de publicar os produtos.')
      return
    }
    if (job.scan_warning && !(await confirmAction('Esta captura é parcial. Publicar somente os produtos selecionados?\n\n' + job.scan_warning))) return
    setBusyId(job.id)
    setError('')
    setSuccess(null)
    try {
      const payload = await request<{progress:PublishProgress}>(
        `/api/admin/imports/${encodeURIComponent(job.id)}/publish-async`,{
          method:'POST',
          body:JSON.stringify({mode:job.platform==='pdf' ? (modes[job.id]||'separate') : 'grouped',catalogId}),
        })
      setPublishProgress(current=>({...current,[job.id]:payload.progress}))
      // Progress and final result are retrieved independently of this request.
      void loadPublishProgress(job.id)
    } catch(err) {
      setError(err instanceof Error?err.message:'Não foi possível iniciar a publicação.')
    } finally {setBusyId('')}
  }

  const activeProgress = readyJobs
    .map(job=>publishProgress[job.id])
    .find(progress=>progress && ['queued','running'].includes(progress.state))
  const action = readyTotal > 0
    ? <button type="button" className="scanner-publish-entry" disabled={scannerReviewBusy} onClick={show}>
        <PackageCheck size={17} />
        {activeProgress
          ? `Importando catálogo · ${activeProgress.percent}%`
          : `Ver ${readyTotal} produto(s) de ${readyJobs.length} importação(ões)`}
      </button>
    : null

  return <>
    {slot && action ? createPortal(action, slot) : null}
    {scannerReviewOpen && reviewSlot && action ? createPortal(action, reviewSlot) : null}
    {scannerOpen && !scannerReviewOpen && action ? createPortal(<div className="scanner-publish-floating">{action}</div>, document.body) : null}

    {open && createPortal(
      <div className="scanner-publish-layer" role="dialog" aria-modal="true" aria-labelledby="scanner-publish-title">
        <button className="scanner-publish-backdrop" aria-label="Fechar" onClick={() => setOpen(false)} />
        <section className="scanner-publish-modal">
          <header>
            <div><span>Migração em massa</span><h2 id="scanner-publish-title">Importar produtos prontos</h2></div>
            <button type="button" onClick={() => setOpen(false)}><X size={20} /></button>
          </header>
          <div className="scanner-publish-content">
            <p>Este painel reúne <strong>{readyTotal} produtos de {readyJobs.length} importação(ões) pendente(s)</strong>. Os totais são somados entre catálogos diferentes. Use o botão de cada catálogo abaixo para publicar apenas aquela importação; abrir este painel não publica todos.</p>
            <p>Os produtos tecnicamente válidos já estão selecionados. Durante a publicação, itens sem foto válida são ignorados automaticamente; apenas produtos com imagem salva entram na loja.</p>
            <p><strong>Confira o destino em cada importação.</strong> Os produtos serão vinculados somente ao catálogo escolhido. Produtos com o mesmo SKU podem manter preços diferentes por catálogo.</p>
            {error && <div className="scanner-publish-message scanner-publish-message--error">{error}</div>}
            {success && <div className="scanner-publish-message scanner-publish-message--success"><CheckCircle2 size={17} /><div><strong>Importação concluída.</strong><span>{success.result.created} novo(s) cadastrado(s){success.result.skipped_existing ? ` · ${success.result.skipped_existing} SKU(s) já existente(s) preservado(s)` : ''}{success.result.skipped_no_image ? ` · ${success.result.skipped_no_image} produto(s) sem foto ignorado(s)` : ''}.</span></div></div>}

            <div className="scanner-publish-jobs">
              {readyJobs.length === 0 ? <div className="scanner-publish-empty">Não há importações pendentes com produtos válidos.</div> : readyJobs.map((job) => {
                const exceptions = Math.max(0, Number(job.normalized_count || 0) - Number(job.selected_count || 0))
                return <article key={job.id}>
                  <div>
                    <strong>{job.source_host}</strong>
                    {job.scan_warning && <small role="alert">{job.scan_warning}</small>}
                    <span>{job.selected_count} selecionado(s){exceptions ? ` · ${exceptions} exceção(ões) ficam de fora` : ''}</span>
                    <label className="scanner-publish-mode">
                      <span>Catálogo de destino (obrigatório)</span>
                      <select value={destinations[job.id] || ''} disabled={Boolean(busyId) || ['queued','running'].includes(publishProgress[job.id]?.state||'')}
                        onChange={event => setDestinations(current=>({...current,[job.id]:event.target.value}))}>
                        <option value="">Selecione o catálogo correto</option>
                        {catalogs.map(catalog => <option key={catalog.id} value={catalog.id}>{catalog.name}{catalog.isDefault ? ' · principal' : ''}</option>)}
                      </select>
                    </label>
                    {job.platform === 'pdf' && <>
                      <label className="scanner-publish-mode">
                        <span>Como cadastrar este PDF</span>
                        <select value={modes[job.id] || 'separate'} disabled={Boolean(busyId)} onChange={(event) => {
                          const mode = event.target.value as PdfMode
                          setModes((current) => ({ ...current, [job.id]: mode }))
                          void loadPreview(job, mode)
                        }}>
                          <option value="separate">Cada ocorrência como produto (recomendado)</option>
                          <option value="grouped">Agrupar modelos iguais</option>
                        </select>
                      </label>
                      {previews[job.id]?.mode === (modes[job.id] || 'separate') ?
                        <span>Prévia: {previews[job.id]?.selected_count} selecionados → {previews[job.id]?.publication_count} produtos; {previews[job.id]?.grouped_count} ocorrência(s) agrupada(s).</span>
                        : <span>Calculando prévia…</span>}
                      {previews[job.id]?.mode === 'grouped' && previews[job.id]?.examples.length ?
                        <small>Exemplos: {previews[job.id]?.examples.map((group) => `${group.name} (${group.occurrences}x)`).join(' · ')}</small> : null}
                    </>}
                  </div>
                  <div className="scanner-publish-actions">
                    {publishProgress[job.id] && ['queued','running'].includes(publishProgress[job.id].state) && (
                      <div className="scanner-publish-progress" role="status" aria-live="polite">
                        <div className="scanner-publish-progress-label">
                          <strong>{publishProgress[job.id].attempts>1
                            ? `Retomando · ${publishProgress[job.id].message}`
                            : publishProgress[job.id].message}</strong>
                          <b>{publishProgress[job.id].percent}%</b>
                        </div>
                        <div className="scanner-publish-track" role="progressbar"
                          aria-label="Progresso da publicação"
                          aria-valuenow={publishProgress[job.id].percent} aria-valuemin={0} aria-valuemax={100}>
                          <span style={{width:`${publishProgress[job.id].percent}%`}}/>
                        </div>
                        <small>{publishProgress[job.id].total>0
                          ? `${publishProgress[job.id].completed} de ${publishProgress[job.id].total} nesta etapa`
                          : 'Preparando a próxima etapa…'} · Pode fechar esta janela</small>
                        {publishProgress[job.id].state==='running' &&
                          <small>{publishProgress[job.id].heartbeatAt &&
                            Date.now()-Date.parse(publishProgress[job.id].heartbeatAt || '')<30_000
                            ? 'Servidor ativo · trabalho continua mesmo se sair'
                            : 'Verificando resposta do servidor… a tarefa será retomada se necessário'}</small>}
                      </div>
                    )}
                    {publishProgress[job.id]?.state==='failed' && (
                      <small className="scanner-publish-progress-error">
                        {publishProgress[job.id].error} · Você pode tentar novamente.
                      </small>
                    )}
                    <button type="button"
                      disabled={scannerReviewBusy || Boolean(busyId) || !destinations[job.id] || !catalogs.some(c=>c.id===destinations[job.id]) ||
                        ['queued','running'].includes(publishProgress[job.id]?.state||'') ||
                        (job.platform === 'pdf' && previews[job.id]?.mode !== (modes[job.id] || 'separate'))}
                      onClick={() => void publish(job)}>
                      {busyId === job.id ? 'Iniciando…' :
                        ['queued','running'].includes(publishProgress[job.id]?.state||'') ? 'Importação em andamento' :
                        `Importar ${job.platform === 'pdf' ? (previews[job.id]?.publication_count ?? '…') : job.selected_count}`}
                    </button>
                  </div>
                </article>
              })}
            </div>
          </div>
          <footer>
            <span>Progresso salvo no servidor. Você pode sair e voltar; a publicação é transacional.</span>
            {success && <button type="button" className="scanner-publish-refresh" onClick={() => window.location.reload()}>Ver produtos cadastrados</button>}
          </footer>
        </section>
      </div>,
      document.body,
    )}
  </>
}
