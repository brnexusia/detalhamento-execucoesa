import { SHOPVAX_PUBLIC_ORIGIN, canonicalPublicShareLink, publicSellerLink, publicStoreLink } from './public-share-links'
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Boxes, Check, ChevronLeft, ChevronRight, Clipboard, CreditCard, Download, Eye, EyeOff, ExternalLink, ImagePlus, Link2, LogOut, Menu, MoreHorizontal, Package, Pencil, Plus, ReceiptText, Search, Settings, Store as StoreIcon, Trash2, TrendingUp, Upload, Users, X } from 'lucide-react'
import { api, apiRequest, type AdminCatalog } from './api'
import { isCatalogPhoto } from './catalog-photo-upload'
import { responsiveLocalMedia } from './responsive-media'
import { listenAuthChanges } from './auth-session-sync'
import ShopvaxDashboard from './ShopvaxDashboard'
import ShopvaxLoading from './ShopvaxLoading'
import ShopvaxPanelMark from './ShopvaxPanelMark'
import ShopvaxFirstRun from './ShopvaxFirstRun'
import ShopvaxThemesPanel from './ShopvaxThemesPanel'
import ShopvaxOrders from './ShopvaxOrders'
import AdminNavigation from './AdminNavigation'
import CatalogManager from './CatalogManager'
import ThinCategoryScroll from './ThinCategoryScroll'
import CommercialSettingsPanel from './CommercialSettingsPanel'
import { confirmAction } from './ui-dialogs'
import { confirmNavigationIfDirty } from './unsaved-changes'
import type { AdminBootstrap, AdminProduct, AdminSeller, VariantImageGroup } from './types'
import ProductCategoryPicker from './ProductCategoryPicker'
import ProductVariationsEditor, { VariantStockEditor, draftGroups, validVariantImages } from './ProductVariationsEditor'
import ProductPriceEditor, { blankPricing, pricingFromProduct, buildPricingPayload, type PricingFields } from './ProductPriceEditor'

const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
type Section = 'inicio' | 'produtos' | 'pedidos' | 'vendedoras' | 'loja' | 'temas'
type ProductDraft = PricingFields & { id?: string; catalogId?: string; catalogPrice?: string; originalCatalogPrice?: string; name: string; sku: string; description: string; category: string; pack: string; mediaUrl: string; mediaType: 'image' | 'video'; images: string[]; featured: boolean; active: boolean; stockEnabled: boolean; stockQuantity: number; variantStock: Record<string, number>; variantImages: VariantImageGroup[] }
const blankProduct: ProductDraft = { ...blankPricing, name: '', sku: '', description: '', category: '', pack: '', mediaUrl: '', mediaType: 'image', images: [], featured: false, active: true, stockEnabled: false, stockQuantity: 0, variantStock: {}, variantImages: [] }

function go(path: string) { window.history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate')) }
function downloadFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function currentSection(): Section { const segment = window.location.pathname.split('/').filter(Boolean)[1]; return ['produtos', 'pedidos', 'vendedoras', 'loja', 'temas'].includes(segment) ? segment as Section : 'inicio' }
function productDraft(product: AdminProduct, catalogId?: string): ProductDraft { return { ...pricingFromProduct(product), id: product.id, ...(catalogId ? { catalogId, catalogPrice: String(product.catalogPrice ?? product.price), originalCatalogPrice: String(product.catalogPrice ?? product.price) } : {}), name: product.name, sku: product.sku, description: product.description, category: product.category, pack: product.pack, mediaUrl: product.media_url, mediaType: product.media_type, images: Array.isArray(product.images) ? product.images : [], featured: product.featured, active: product.active, stockEnabled: Boolean(product.stock_enabled), stockQuantity: Number(product.stock_quantity || 0), variantStock: product.variant_stock || {}, variantImages: product.variant_images || [] } }

function AdminProductMedia({ product }: { product: AdminProduct }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [product.media_url])
  if (!product.media_url || failed) return <div className="media-fallback"><ImagePlus size={28}/><span>Imagem indisponível</span></div>
  if (product.media_type === 'video') return <video src={product.media_url} muted onError={() => setFailed(true)} />
  return <img src={product.media_url} srcSet={responsiveLocalMedia(product.media_url)} sizes="(max-width: 768px) 45vw, 180px" alt={product.name} loading="lazy" decoding="async" onError={() => setFailed(true)} />
}
function phoneDigits(value: string) { return value.replace(/\D/g, '') }
function countLabel(value: number, singular: string, plural = `${singular}s`) { return `${value} ${value === 1 ? singular : plural}` }
function formatWhatsapp(value: string) {
  let raw = phoneDigits(value)
  if (!raw) return ''
  if (raw.startsWith('55')) raw = raw.slice(2)
  raw = raw.slice(0, 11)
  const ddd = raw.slice(0, 2)
  const number = raw.slice(2)
  let formatted = '+55'
  if (ddd) formatted += ` (${ddd}${ddd.length === 2 ? ')' : ''}`
  if (number) {
    const firstBlock = number.length > 8 ? 5 : 4
    formatted += ` ${number.slice(0, firstBlock)}`
    if (number.length > firstBlock) formatted += `-${number.slice(firstBlock)}`
  }
  return formatted
}

export default function AdminApp() {
  const [section, setSection] = useState<Section>(currentSection)
  const [skipFirstRun, setSkipFirstRun] = useState(false)
  const [data, setData] = useState<AdminBootstrap | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [productModal, setProductModal] = useState<ProductDraft | null>(null)
  const [sellerModal, setSellerModal] = useState<Partial<AdminSeller> | null>(null)
  const [query, setQuery] = useState('')
  const [productsVersion, setProductsVersion] = useState(0)
  const [createInCatalogId,setCreateInCatalogId] = useState('')
  const [visitedProducts, setVisitedProducts] = useState(section === 'produtos')
  const [storeDirty, setStoreDirty] = useState(false)
  const loadVersion = useRef(0)
  const editorOpenRef = useRef(false)
  editorOpenRef.current = Boolean(productModal || sellerModal)

  const load = async (silent = false) => {
    const version = ++loadVersion.current
    if (!silent) setLoading(true)
    setError('')
    try {
      const next = await api.bootstrapCompact()
      if (version === loadVersion.current) setData(next)
    } catch (err) {
      if (version !== loadVersion.current) return
      const message = err instanceof Error ? err.message : 'Não foi possível carregar o painel.'
      setData(null)
      if ((err as Error & { status?: number }).status === 402) go('/painel/assinatura')
      else if ((err as Error & { status?: number }).status === 401 || /sessão/i.test(message)) go('/entrar')
      else setError(message)
    } finally {
      if (version === loadVersion.current && !silent) setLoading(false)
    }
  }
  useEffect(() => {
    void load()
    // Os cookies são compartilhados: uma aba não pode mostrar dados antigos após login/logout em outra.
    const refreshIdentity = () => {
      setData(null)
      setProductModal(null)
      setSellerModal(null)
      setSkipFirstRun(false)
      void load()
    }
    const unsubscribe = listenAuthChanges('owner', refreshIdentity)
    // Bootstrap is more expensive than /auth/me. Avoid repeating it on every
    // quick switch between browser tabs; auth broadcast remains immediate.
    let lastFocusRefresh = Date.now()
    const onFocus = () => {
      // Retornar do seletor de fotos no iPhone/iPad/desktop dispara foco.
      // Nunca fechar o editor nessa situação: o usuário perderia as fotos.
      if (editorOpenRef.current || document.visibilityState !== 'visible' || Date.now() - lastFocusRefresh < 15_000) return
      lastFocusRefresh = Date.now()
      refreshIdentity()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', onFocus)
      loadVersion.current += 1
    }
  }, [])
  useEffect(() => { const onPop = () => setSection(currentSection()); window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop) }, [])
  useEffect(() => { if (section === 'produtos') setVisitedProducts(true) }, [section])
  const refreshCatalog = () => {
    setProductsVersion((version) => version + 1)
    void load(true) // Compact metadata only; the product grid fetches its own page.
  }
  useEffect(() => {
    window.addEventListener('shopvax:catalog-changed', refreshCatalog)
    return () => window.removeEventListener('shopvax:catalog-changed', refreshCatalog)
    // Refresh reads only the current session and stable loadVersion ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const canLeaveStore = async () => section !== 'loja' || !storeDirty || await confirmAction('Você tem alterações não salvas. Deseja sair sem salvar?', 'Descartar alterações', 'Sair sem salvar')
  const changeSection = async (next: Section) => { if (next !== section && !(await canLeaveStore())) return; setStoreDirty(false); setSection(next); setMenuOpen(false); window.history.pushState({}, '', next === 'inicio' ? '/painel' : `/painel/${next}`) }
  const flash = (message: string) => { setNotice(message); window.setTimeout(() => setNotice(''), 2200) }
  const copy = async (value: string) => { try { await navigator.clipboard.writeText(canonicalPublicShareLink(value)); flash('Link copiado.') } catch { flash('Não foi possível copiar o link.') } }
  const logout = async () => {
    if (!(await canLeaveStore())) return
    try {
      await api.logout()
      setData(null)
      go('/entrar')
    } catch {
      setError('Não foi possível encerrar a sessão. Tente novamente.')
    }
  }
  const deleteProductsBulk = async (ids: string[],confirmed=false) => {
    if (!ids.length) return false
    const label = countLabel(ids.length, 'produto selecionado', 'produtos selecionados')
    if (!confirmed && !(await confirmAction(`Excluir ${label}? Esta ação não pode ser desfeita.`, 'Excluir produtos em massa', 'Excluir selecionados'))) return false
    setError('')
    try {
      const result = await api.deleteProducts(ids)
      flash(countLabel(result.deleted, 'produto excluído', 'produtos excluídos'))
      refreshCatalog()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível excluir os produtos selecionados.')
      return false
    }
  }
  const downloadProductsPdf = async () => {
    setError('')
    try {
      const file = await api.downloadProductsPdf()
      downloadFile(file.blob, file.filename)
      flash('Catálogo PDF gerado.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível gerar o catálogo PDF.')
      throw err
    }
  }

  if (loading) return <ShopvaxLoading label="Abrindo seu painel…" />
  if (!data) return <div className="panel-loading panel-loading--error"><span className="brand__mark"><img src="/brand/shopvax-symbol.svg" className="svx-brand-symbol" alt="" aria-hidden="true" /></span><strong>O painel não conseguiu iniciar.</strong><p>{error}</p><button className="primary-action" onClick={() => { void load() }}>Tentar novamente</button></div>

  const baseUrl = SHOPVAX_PUBLIC_ORIGIN
  const storeUrl = publicStoreLink(data.store.slug)
  const totalProducts = data.productCount ?? data.products.length
  const incomplete = totalProducts === 0 || data.sellers.length === 0 || !data.store.whatsapp

  return (
    <div className="panel-shell">
      <aside className={`panel-sidebar ${menuOpen ? 'is-open' : ''}`}>
        <div className="panel-brand"><ShopvaxPanelMark /><div className="panel-brand__identity"><strong className="panel-brand__wordmark"><img className="svx-brand-wordmark" src="/brand/shopvax-wordmark-light.svg" alt="Shopvax" /></strong><small className="panel-brand__username" title={data.user.name}>{data.user.name}</small></div><button className="panel-close-menu" onClick={() => setMenuOpen(false)}><X size={18} /></button></div>
        <AdminNavigation
          active={section}
          counts={{ products: totalProducts, orders: data.orders.length, sellers: data.sellers.length }}
          planCode={data.store.plan_tier}
          onNavigate={() => setMenuOpen(false)}
          beforeNavigate={async () => (await canLeaveStore()) && (await confirmNavigationIfDirty())}
        />
        <div className="panel-sidebar__foot"><a href={storeUrl} target="_blank" rel="noreferrer"><ExternalLink size={17} /> Ver loja</a><button onClick={logout}><LogOut size={17} /> Sair</button></div>
      </aside>
      <main className="panel-main">
        <header className="panel-topbar"><button className="panel-menu" onClick={() => setMenuOpen(true)}><Menu size={20} /></button><div><span>{section === 'inicio' ? 'Operação' : section}</span><strong>{section === 'inicio' ? `Olá, ${data.user.name.split(' ')[0]}.` : section[0].toUpperCase() + section.slice(1)}</strong></div><a className="panel-store-link" href={storeUrl} target="_blank" rel="noreferrer"><StoreIcon size={17} /> Abrir loja <ExternalLink size={14} /></a></header>
        {notice && <div className="toast"><Check size={16} /> {notice}</div>}
        {error && <div className="panel-error">{error}</div>}
        {section === 'inicio' && (data.store.onboarding_palette_selected === false && !totalProducts && !skipFirstRun && sessionStorage.getItem('shopvax:firstrun-skip:' + data.store.id) !== '1' ? <ShopvaxFirstRun storeName={data.store.name} initialAccent={data.store.accent} onSave={async (accent) => { await api.updateStore({ accent, completePaletteSetup: true }); await load() }} onSkip={() => { sessionStorage.setItem('shopvax:firstrun-skip:' + data.store.id, '1'); setSkipFirstRun(true) }} onOpenThemes={() => { sessionStorage.setItem('shopvax:firstrun-skip:' + data.store.id, '1'); setSkipFirstRun(true); void changeSection('temas') }} /> : <Dashboard data={data} incomplete={incomplete} storeUrl={storeUrl} onSection={changeSection} onCopy={copy} />)}
        {(section === 'produtos' || visitedProducts) && <div hidden={section !== 'produtos'}><Products data={data} revision={productsVersion} query={query} setQuery={setQuery} onCreate={() => setProductModal({ ...blankProduct })} onCatalogChange={(catalog)=>setCreateInCatalogId(catalog?.id||'')} onRefreshed={refreshCatalog} onEdit={(product, catalogId) => setProductModal(productDraft(product, catalogId))} onVisibility={async (product) => { await api.setProductVisibility(product.id, !product.active); flash(product.active ? 'Produto escondido da loja e do feed.' : 'Produto publicado novamente.'); refreshCatalog() }} onDelete={async (product) => { if (!(await confirmAction(`Excluir ${product.name}? Esta ação não pode ser desfeita.`, 'Excluir produto', 'Excluir'))) return; await api.deleteProduct(product.id); flash('Produto excluído.'); refreshCatalog() }} onBulkDelete={deleteProductsBulk} onDownloadPdf={downloadProductsPdf} /></div>}
        {section === 'pedidos' && <Orders data={data} onUpdated={load} />}
        {section === 'vendedoras' && <Sellers data={data} baseUrl={baseUrl} onCopy={copy} onCreate={() => setSellerModal({ name: '', phone: '', slug: '', is_active: true })} onEdit={(seller) => setSellerModal({ ...seller })} onDelete={async (seller) => { if (!(await confirmAction(`Excluir ${seller.name}? O link individual deixará de funcionar.`, 'Excluir vendedora', 'Excluir'))) return; await api.deleteSeller(seller.id); flash('Vendedora excluída.'); load() }} />}
        {section === 'temas' && <ShopvaxThemesPanel data={data} onSaved={() => { flash('Tema e paleta atualizados.'); void load(true) }} />}
         {section === 'loja' && <><StoreSettings data={data} onSaved={() => { flash('Loja atualizada.'); load() }} onCopy={copy} onDirtyChange={setStoreDirty} /><CommercialSettingsPanel embedded/><StoreTools data={data}/></>}
      </main>
      {productModal && <ProductEditor targetCatalogId={createInCatalogId} draft={productModal} setDraft={setProductModal} onClose={() => setProductModal(null)} onSaved={() => { setProductModal(null); flash(productModal.id ? 'Produto atualizado.' : 'Produto cadastrado.'); refreshCatalog() }} />}
      {sellerModal && <SellerEditor draft={sellerModal} setDraft={setSellerModal} storeSlug={data.store.slug} onClose={() => setSellerModal(null)} onSaved={() => { setSellerModal(null); flash(sellerModal.id ? 'Vendedora atualizada.' : 'Vendedora cadastrada.'); load() }} />}
    </div>
  )
}

function Dashboard({ data, incomplete, storeUrl, onSection, onCopy }: { data: AdminBootstrap; incomplete: boolean; storeUrl: string; onSection: (section: Section) => void; onCopy: (url: string) => void }) {
  return <ShopvaxDashboard data={data} incomplete={incomplete} storeUrl={storeUrl} onSection={onSection} onCopy={onCopy}/>
}

function Products({ data, revision, query, setQuery, onCreate, onEdit, onVisibility, onDelete, onBulkDelete, onDownloadPdf, onCatalogChange, onRefreshed }: { data: AdminBootstrap; revision: number; query: string; setQuery: (value: string) => void; onCreate: () => void; onEdit: (p: AdminProduct, catalogId?: string) => void; onVisibility: (p: AdminProduct) => void | Promise<void>; onDelete: (p: AdminProduct) => void; onBulkDelete: (ids: string[],confirmed?:boolean) => Promise<boolean>; onDownloadPdf: () => Promise<void>; onCatalogChange:(c:AdminCatalog|null)=>void; onRefreshed:()=>void }) {
  const [page, setPage] = useState(1)
  const [activeCategory, setActiveCategory] = useState('Todas')
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [activeCatalog,setActiveCatalog]=useState<AdminCatalog|null>(null)
  // Avoid unfiltered product/category requests before CatalogManager resolves the initial catalog.
  const [catalogReady,setCatalogReady]=useState(false)
  const [catalogCategoryStats,setCatalogCategoryStats]=useState<{
    catalogId:string|null;total:number;categories:Array<{category:string;count:number}>
  }|null>(null)
  const [categoryStatsError,setCategoryStatsError]=useState('')
  const [allMatching,setAllMatching]=useState(false)
  const [excludedIds,setExcludedIds]=useState<string[]>([])
  const [intent,setIntent]=useState<{scope:'selected'|'matching'|'store'|'catalog';count:number}|null>(null)
  const [confirmation,setConfirmation]=useState('')
  const [bulkJobId,setBulkJobId]=useState(()=>{try{return localStorage.getItem('shopvax:product-bulk-job:'+data.store.id)||''}catch{return ''}})
  const [jobProgress,setJobProgress]=useState<{total:number;processed:number;status:string}|null>(null)
  const [jobError,setJobError]=useState('')

  const [bulkBusy, setBulkBusy] = useState(false)
  const [transfer, setTransfer] = useState<{ids:string[];sourceId:string;sourceName:string;canMove:boolean;catalogs:AdminCatalog[]}|null>(null)
  const [transferTarget,setTransferTarget]=useState('')
  const [transferMove,setTransferMove]=useState(false)
  const [transferNotice,setTransferNotice]=useState('')
  const [pdfBusy, setPdfBusy] = useState(false)
  const [visibilityBusy, setVisibilityBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')
  const pageSize = 18
  const [products, setProducts] = useState<AdminProduct[]>([])
  const [total, setTotal] = useState(0)
  const [pageBusy, setPageBusy] = useState(true)
  const [pageError, setPageError] = useState('')
  const [retry, setRetry] = useState(0)
  const [searchTerm, setSearchTerm] = useState(query)
  const storeTotal = data.productCount ?? data.products.length
  const catalogStats=catalogCategoryStats?.catalogId===(activeCatalog?.id||null)?catalogCategoryStats:null
  const categories=catalogStats?.categories||[]
  const visible = query !== searchTerm || pageError ? [] : products
  const selected = new Set(selectedIds)
  const effectiveSelected=allMatching?Math.max(0,total-excludedIds.length):selectedIds.length
  const isSelected=(id:string)=>allMatching?!excludedIds.includes(id):selected.has(id)
  const allLoadedSelected=visible.length>0&&visible.every(product=>isSelected(product.id))
  // Ação destrutiva total: somente depois da seleção explícita de todos os
  // resultados, sem filtros, exclusões ou dados pendentes de carregamento.
  const wholeCatalogSelected=
    selectionMode&&allMatching&&excludedIds.length===0&&total>0&&
    !pageBusy&&!pageError&&query.trim()===''&&searchTerm.trim()===''&&
    activeCategory==='Todas'&&
    (activeCatalog&&!activeCatalog.isDefault||total===storeTotal)

  useEffect(() => { window.dispatchEvent(new Event('shopvax:products-ready')) }, [])
  useEffect(() => {
    if(!catalogReady)return
    let current=true
    setCatalogCategoryStats(null)
    setCategoryStatsError('')
    void api.listAdminProductCategories(activeCatalog?.id)
      .then((result)=>{
        if(!current)return
        setCatalogCategoryStats(result)
        // A categoria anterior pode não existir no catálogo atual.
        setActiveCategory(previous=>previous==='Todas'||result.categories.some(item=>item.category===previous)
          ?previous:'Todas')
      })
      .catch((err)=>{
        if(current)setCategoryStatsError(err instanceof Error?err.message:'Não foi possível carregar as categorias.')
      })
    return ()=>{current=false}
  },[catalogReady,activeCatalog?.id,data.store.id,revision,retry])
  useEffect(() => { setPage(1); setProducts([]); setSelectedIds([]); setAllMatching(false);setExcludedIds([]) }, [query, activeCategory, activeCatalog?.id, revision])
  useEffect(() => {
    const timeout = window.setTimeout(() => setSearchTerm(query), 250)
    return () => window.clearTimeout(timeout)
  }, [query])
  useEffect(() => {
    if(!catalogReady)return
    let active = true
    setPageBusy(true)
    setPageError('')
    void api.listAdminProducts({ page, limit: pageSize, q: searchTerm, category: activeCategory, catalogId: activeCatalog?.id })
      .then((response) => {
        if (!active) return
        setProducts((previous) => page === 1 ? response.products : [
          ...previous,
          ...response.products.filter((item) => !previous.some((present) => present.id === item.id)),
        ])
        setTotal(response.pagination.total)
      })
      .catch((err) => { if (active) setPageError(err instanceof Error ? err.message : 'Falha ao carregar produtos.') })
      .finally(() => { if (active) setPageBusy(false) })
    return () => { active = false }
  }, [catalogReady, page, searchTerm, activeCategory, activeCatalog?.id, revision, data.store.id, retry])

  const toggleSelectionMode=()=>{setSelectionMode(v=>!v);setSelectedIds([]);setAllMatching(false);setExcludedIds([])}
  const toggleProduct=(id:string)=>{
    if(allMatching)setExcludedIds(list=>list.includes(id)?list.filter(x=>x!==id):[...list,id])
    else setSelectedIds(list=>list.includes(id)?list.filter(x=>x!==id):[...list,id])
  }
  const toggleLoaded=()=>{
    const ids=visible.map(item=>item.id)
    if(allMatching)setExcludedIds(list=>allLoadedSelected?Array.from(new Set([...list,...ids])):list.filter(id=>!ids.includes(id)))
    else setSelectedIds(list=>allLoadedSelected?list.filter(id=>!ids.includes(id)):Array.from(new Set([...list,...ids])))
  }
  const openTransfer=async()=>{
    if(bulkBusy||bulkJobId||!effectiveSelected||effectiveSelected>500)return
    setBulkBusy(true);setActionError('');setTransferNotice('')
    try{
      const sourceId=activeCatalog?.id||''
      let ids=[...selectedIds]
      if(allMatching){
        if(pageBusy||pageError||query!==searchTerm)throw new Error('Aguarde o carregamento da seleção.')
        const skip=new Set(excludedIds), found=new Set<string>()
        const limit=100
        let pages=1
        for(let p=1;p<=pages;p++){
          const result=await api.listAdminProducts({page:p,limit,q:searchTerm,category:activeCategory,catalogId:sourceId||undefined})
          if(result.pagination.total!==total||!result.pagination.limit)throw new Error('A seleção mudou. Atualize antes de transferir.')
          pages=Math.ceil(total/result.pagination.limit)
          if(pages>100)throw new Error('Use uma seleção menor de produtos.')
          for(const item of result.products)if(!skip.has(item.id))found.add(item.id)
          if(found.size>500)throw new Error('Selecione até 500 produtos por operação.')
        }
        ids=[...found]
      }
      if(ids.length!==effectiveSelected)throw new Error('Não foi possível confirmar a seleção completa.')
      const result=await api.catalogs()
      const catalogs=result.catalogs.filter(c=>c.id!==sourceId&&c.active&&!c.isDefault&&!c.lockedByPlan)
      if(!catalogs.length)throw new Error('Crie um catálogo de destino disponível no plano Gold.')
      setTransfer({ids,sourceId,sourceName:activeCatalog?.name||'Catálogo geral',canMove:!!activeCatalog&&!activeCatalog.isDefault,catalogs})
      setTransferTarget(catalogs[0].id);setTransferMove(false)
    }catch(err){setActionError(err instanceof Error?err.message:'Não foi possível preparar a transferência.')}
    finally{setBulkBusy(false)}
  }
  const executeTransfer=async()=>{
    if(!transfer||!transferTarget||bulkBusy)return
    setBulkBusy(true);setActionError('')
    try{
      const result=await apiRequest<{ok:boolean;changed:number;moved:boolean}>(`/api/admin/catalogs/${encodeURIComponent(transferTarget)}/transfer-members`,{method:'POST',body:JSON.stringify({ids:transfer.ids,sourceCatalogId:transfer.sourceId,move:transferMove&&transfer.canMove})})
      if(!result.ok||result.changed!==transfer.ids.length)throw new Error('Não foi possível confirmar a transferência completa.')
      setTransferNotice(result.changed.toLocaleString('pt-BR')+' produtos '+(result.moved?'transferidos':'adicionados')+' ao catálogo.')
      setTransfer(null);setSelectionMode(false);setSelectedIds([]);setAllMatching(false);setExcludedIds([]);onRefreshed()
    }catch(err){setActionError(err instanceof Error?err.message:'Não foi possível transferir os produtos.')}
    finally{setBulkBusy(false)}
  }
  const ask=(scope:'selected'|'matching'|'store'|'catalog',count:number)=>{
    if(!count||bulkBusy||bulkJobId)return
    if((scope==='store'||scope==='catalog')&&!wholeCatalogSelected)return
    setIntent({scope,count});setConfirmation('');setActionError('')
  }
  const confirmPhrase=(scope:'selected'|'matching'|'store'|'catalog')=>
    scope==='store'?'EXCLUIR TUDO':activeCatalog&&!activeCatalog.isDefault?'ESVAZIAR CATÁLOGO':'EXCLUIR SELEÇÃO'
  const executeBulk=async()=>{
    if(!intent||confirmation!==confirmPhrase(intent.scope)||bulkBusy)return
    if((intent.scope==='store'||intent.scope==='catalog')&&!wholeCatalogSelected){
      setIntent(null)
      setActionError('A seleção total mudou. Selecione todos os produtos novamente antes de continuar.')
      return
    }
    setBulkBusy(true);setActionError('')
    try{
      if(intent.scope==='selected'&&!allMatching){
        if(!selectedIds.length)return
        if(activeCatalog&&!activeCatalog.isDefault){
          for(let i=0;i<selectedIds.length;i+=500)
            await api.updateCatalogMembers(activeCatalog.id,selectedIds.slice(i,i+500),'remove')
          onRefreshed()
        }else{
          const success=await onBulkDelete(selectedIds,true)
          if(!success)return
        }
        setSelectedIds([]);setSelectionMode(false);setIntent(null)
      }else{
        const scope=intent.scope
        const remove=scope!=='store'&&Boolean(activeCatalog&&!activeCatalog.isDefault)
        const filtered=scope==='matching'
        const response=await api.startProductBulkJob({
          mode:remove?'remove-members':'delete-products',
          catalogId:scope==='store'?null:activeCatalog?.id||null,
          q:filtered?searchTerm:'',
          category:filtered&&activeCategory!=='Todas'?activeCategory:'',
          excludeIds:filtered?excludedIds:[],
          expectedTotal:intent.count,
          confirmation:confirmPhrase(scope),
        })
        const id=response.job.id
        try{localStorage.setItem('shopvax:product-bulk-job:'+data.store.id,id)}catch{}
        setBulkJobId(id);setJobProgress({total:response.job.total,processed:0,status:'queued'})
        setIntent(null);setSelectionMode(false);setAllMatching(false);setSelectedIds([]);setExcludedIds([])
      }
    }catch(e){setActionError(e instanceof Error?e.message:'Não foi possível iniciar a operação.')}
    finally{setBulkBusy(false)}
  }
  const removeOne=async(product:AdminProduct)=>{
    if(!activeCatalog||activeCatalog.isDefault)return onDelete(product)
    if(!(await confirmAction('Remover '+product.name+' deste catálogo? Ele continuará na base da loja.','Remover do catálogo','Remover')))return
    try{await api.updateCatalogMembers(activeCatalog.id,[product.id],'remove');onRefreshed()}
    catch(e){setActionError(e instanceof Error?e.message:'Não foi possível remover do catálogo.')}
  }
  useEffect(()=>{
    if(!bulkJobId)return
    let valid=true
    const key='shopvax:product-bulk-job:'+data.store.id
    const tick=async()=>{
      try{
        const response=await api.productBulkJob(bulkJobId)
        if(!valid)return
        setJobProgress(response.job)
        if(response.job.status==='completed'||response.job.status==='failed'){
          try{localStorage.removeItem(key)}catch{}
          setBulkJobId('')
          if(response.job.status==='failed')setJobError(response.job.error||'Operação interrompida. Confira o que foi processado.')
          else {setJobError('');onRefreshed()}
        }
      }catch(e){if(valid)setJobError(e instanceof Error?e.message:'Erro ao acompanhar exclusão.')}
    }
    void tick()
    const timer=window.setInterval(()=>void tick(),1800)
    return()=>{valid=false;window.clearInterval(timer)}
  },[bulkJobId,data.store.id])
  const generatePdf = async () => {
    if (pdfBusy || !storeTotal) return
    setPdfBusy(true)
    try { await onDownloadPdf() } catch { /* The parent displays the failed PDF request. */ }
    finally { setPdfBusy(false) }
  }
  const toggleVisibility = async (product: AdminProduct) => {
    if (visibilityBusy) return
    setVisibilityBusy(product.id)
    setActionError('')
    try { await onVisibility(product) }
    catch (err) { setActionError(err instanceof Error ? err.message : 'Não foi possível alterar a visibilidade do produto.') }
    finally { setVisibilityBusy(null) }
  }
  const gradeLabel = (product: AdminProduct) => {
    const groups = product.variations || []
    if (!groups.length) return product.pack || '—'
    const color = groups.find((item) => /^(cor|cores|color|colors|tonalidade)s?$/i.test(item.name.trim()))
    const other = groups.filter((item) => item !== color)
    const labels = []
    if (color) labels.push(String(color.options.length) + (color.options.length === 1 ? ' cor' : ' cores'))
    for (const group of other) {
      const choices = group.options.join(' · ')
      labels.push(/^(tamanho|tamanhos|size|sizes)$/i.test(group.name.trim()) ? choices : group.name + ': ' + choices)
    }
    return labels.join(' · ') || product.pack || '—'
  }
  const numberPrice = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

  return <div className="panel-page svx-products">
    <header className="page-title svx-products__hero">
      <div className="svx-products__intro">
        <span className="svx-products__eyebrow">{storeTotal} PRODUTOS NA BASE{data.activeProductCount == null ? '' : ' · ' + data.activeProductCount + ' APARECEM NA LOJA'}</span>
        <div className="svx-products__catalog-heading"><h1>Produtos</h1></div>
      </div>
      <div className="page-title-actions svx-products__top-actions">
        <button type="button" className="secondary-action" onClick={()=>void generatePdf()} disabled={pdfBusy||!storeTotal} aria-label="Gerar PDF dos produtos da loja"><Download size={17} /> {pdfBusy ? 'Gerando PDF…' : 'Gerar PDF'}</button>
        <span className="scanner-entry-slot" />
        <span className="scanner-publish-slot" />
        <button type="button" className="primary-action" onClick={onCreate}>Novo produto <ArrowRight size={18} /></button>
      </div>
    </header>
    <CatalogManager storeSlug={data.store.slug} sellers={data.sellers} categories={categories.map(x=>x.category)}
      onReady={() => setCatalogReady(true)}
      onSelect={(catalog)=>{
        if(activeCatalog?.id!==catalog?.id)setActiveCategory('Todas')
        setActiveCatalog(catalog)
        onCatalogChange(catalog)
        window.dispatchEvent(new CustomEvent('shopvax:active-catalog',{detail:{id:catalog?.id||'',name:catalog?.name||''}}))
      }}
      onChanged={onRefreshed}/>
    <div className="svx-products__toolbar">
      <ThinCategoryScroll refreshKey={(activeCatalog?.id||'base')+':'+categories.map(item=>item.category+':'+item.count).join('|')}>
        <button type="button" aria-pressed={activeCategory === 'Todas'} className={activeCategory === 'Todas' ? 'is-active' : ''} onClick={() => setActiveCategory('Todas')}>Todas as categorias <small>{catalogStats?.total??'…'}</small></button>
        {categories.map((item) => <button type="button" key={item.category} aria-pressed={activeCategory === item.category} className={activeCategory === item.category ? 'is-active' : ''} onClick={() => setActiveCategory(item.category)}>{item.category} <small>{item.count}</small></button>)}
      </ThinCategoryScroll>
      {categoryStatsError&&<small className="svx-products__category-error" role="alert">{categoryStatsError}</small>}
      <label className="svx-products__search"><Search size={16} aria-hidden="true" /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Nome ou referência" aria-label="Buscar produto por nome, referência ou categoria" /></label>
    </div>
    <div className="product-bulk-toolbar product-bulk-toolbar--sticky" aria-label="Ações em produtos">
      <div className="product-bulk-toolbar__primary">
        <button type="button" className="svx-products__select" disabled={bulkBusy||Boolean(bulkJobId)} onClick={toggleSelectionMode}>
          {selectionMode?'Cancelar seleção':'Selecionar produtos'}
        </button>
        {selectionMode&&<>
          <label><input type="checkbox" checked={allLoadedSelected} onChange={toggleLoaded} disabled={!visible.length||Boolean(bulkJobId)}/>
            <span>{allMatching?'Produtos desta página':'Selecionar '+visible.length+' carregados'}</span></label>
          <span>{effectiveSelected.toLocaleString('pt-BR')} selecionado(s)</span>
          {!allMatching&&total>0&&<button type="button" className="svx-products__all-results" disabled={pageBusy||Boolean(pageError)||query!==searchTerm||Boolean(bulkJobId)} onClick={()=>{setAllMatching(true);setSelectedIds([]);setExcludedIds([])}}>
            Selecionar todos os {total.toLocaleString('pt-BR')} resultados
          </button>}
          {allMatching&&<button type="button" className="svx-products__all-results" onClick={()=>{setAllMatching(false);setExcludedIds([]);setSelectedIds([])}}>Selecionar apenas carregados</button>}
          <button type="button" className="secondary-action" disabled={!effectiveSelected||effectiveSelected>500||bulkBusy||Boolean(bulkJobId)||pageBusy||Boolean(pageError)} onClick={()=>void openTransfer()}>Transferir para catálogo</button>
          {effectiveSelected>500&&<small>Transferência: selecione até 500 produtos por vez.</small>}
          {!wholeCatalogSelected&&<button type="button" className="secondary-action danger" disabled={!effectiveSelected||bulkBusy||Boolean(bulkJobId)} onClick={()=>ask(allMatching?'matching':'selected',effectiveSelected)}>
            <Trash2 size={15}/>{activeCatalog&&!activeCatalog.isDefault?'Remover do catálogo':'Excluir selecionados'}
          </button>}
        </>}
      </div>
      {wholeCatalogSelected&&<div className="product-bulk-toolbar__destructive">
        {activeCatalog&&!activeCatalog.isDefault
          ? <button type="button" className="svx-products__erase" disabled={bulkBusy||Boolean(bulkJobId)} onClick={()=>ask('catalog',total)}>
              Esvaziar catálogo
            </button>
          : <button type="button" className="svx-products__erase" disabled={bulkBusy||Boolean(bulkJobId)} onClick={()=>ask('store',storeTotal)}>
              Excluir tudo da loja
            </button>}
      </div>}
    </div>
    {bulkJobId&&jobProgress&&<div className="svx-products__job" role="status">
      <strong>{jobProgress.status==='queued'?'Preparando operação…':'Processando produtos…'}</strong>
      <span>{jobProgress.processed.toLocaleString('pt-BR')} de {jobProgress.total.toLocaleString('pt-BR')}</span>
      <progress max={Math.max(1,jobProgress.total)} value={jobProgress.processed}/>
      <small>Você pode sair da página. A operação continua no servidor.</small>
    </div>}
    {jobError&&<div className="panel-error" role="alert">{jobError}<button type="button" onClick={()=>setJobError('')}>Fechar</button></div>}
    {actionError && <div className="panel-error" role="alert">{actionError}<button type="button" onClick={() => setActionError('')}>Fechar</button></div>}
    {transferNotice&&<p role="status">{transferNotice}</p>}
    {transfer&&<div className="svx-products__confirm-layer">
      <button type="button" className="svx-products__confirm-backdrop" aria-label="Fechar transferência" onClick={()=>!bulkBusy&&setTransfer(null)}/>
      <section role="dialog" aria-modal="true" aria-labelledby="svx-transfer-title" className="svx-products__confirm-card">
        <h2 id="svx-transfer-title">Transferir produtos</h2>
        <p><strong>{transfer.ids.length.toLocaleString('pt-BR')} produto(s)</strong> de {transfer.sourceName}. Nenhum produto será duplicado na base.</p>
        <label>Catálogo de destino<select value={transferTarget} disabled={bulkBusy} onChange={e=>setTransferTarget(e.target.value)}>{transfer.catalogs.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        {transfer.canMove?<label><input type="checkbox" checked={transferMove} disabled={bulkBusy} onChange={e=>setTransferMove(e.target.checked)}/> Retirar do catálogo de origem após adicionar ao destino</label>:<p>Os produtos permanecerão na base do catálogo geral.</p>}
        {actionError&&<p role="alert" className="form-error">{actionError}</p>}
        <footer><button type="button" disabled={bulkBusy} onClick={()=>setTransfer(null)}>Cancelar</button><button type="button" disabled={bulkBusy||!transferTarget} onClick={()=>void executeTransfer()}>{bulkBusy?'Transferindo…':transferMove?'Mover produtos':'Adicionar ao catálogo'}</button></footer>
      </section>
    </div>}
    {intent&&<div className="svx-products__confirm-layer">
      <button type="button" className="svx-products__confirm-backdrop" aria-label="Fechar confirmação" onClick={()=>!bulkBusy&&setIntent(null)}/>
      <section role="dialog" aria-modal="true" aria-labelledby="svx-bulk-title" className="svx-products__confirm-card">
        <h2 id="svx-bulk-title">{intent.scope==='store'?'Excluir todos os produtos da loja?':activeCatalog&&!activeCatalog.isDefault?'Remover produtos do catálogo?':'Excluir produtos?'}</h2>
        <p><strong>{intent.count.toLocaleString('pt-BR')} produto(s)</strong> {intent.scope==='store'?'serão apagados de toda a loja, de todos os catálogos.':activeCatalog&&!activeCatalog.isDefault?'serão retirados apenas do catálogo '+activeCatalog.name+'. A base da loja será preservada.':'serão excluídos da base da loja e de todos os catálogos.'}</p>
        {intent.scope==='store'&&<p className="svx-products__confirm-warning">Esta ação é irreversível. Pedidos anteriores permanecem registrados, mas os produtos serão removidos.</p>}
        <label>Digite <strong>{confirmPhrase(intent.scope)}</strong> para confirmar
          <input autoFocus autoComplete="off" value={confirmation} onChange={e=>setConfirmation(e.target.value)} aria-label="Frase de confirmação"/>
        </label>
        <footer><button type="button" onClick={()=>setIntent(null)} disabled={bulkBusy}>Cancelar</button>
          <button type="button" className="danger" disabled={bulkBusy||confirmation!==confirmPhrase(intent.scope)} onClick={()=>void executeBulk()}>{bulkBusy?'Processando…':'Confirmar operação'}</button></footer>
      </section>
    </div>}

    <div className="svx-products__table" role="table" aria-label="Produtos cadastrados" aria-busy={pageBusy}>
      <div className="svx-products__headings" role="row">
        <span role="columnheader">Produto</span><span role="columnheader">Categoria</span><span role="columnheader">Grade</span><span role="columnheader">Preço</span><span role="columnheader">Na loja</span><span role="columnheader">Ações</span>
      </div>
      {visible.map((product) => <article role="row" className={'product-admin-card' + (isSelected(product.id)&&selectionMode ? ' is-selected' : '')} key={product.id}>
        <div className="svx-products__product" role="cell">
          {selectionMode && <label className="product-select-control"><input type="checkbox" checked={isSelected(product.id)} onChange={() => toggleProduct(product.id)} /><span className="sr-only">Selecionar {product.name}</span></label>}
          <div className="product-admin-card__media"><AdminProductMedia product={product}/></div>
          <div className="svx-products__name-ref"><div className="svx-products__name-line"><strong>{product.name}</strong>{product.featured && <span className="svx-products__featured">Destaque</span>}</div><small>{product.sku ? 'REF ' + product.sku : 'SEM REFERÊNCIA'}</small></div>
        </div>
        <div className="svx-products__category" role="cell"><span className="svx-products__mobile-label">Categoria</span>{product.category || 'Geral'}</div>
        <div className="svx-products__grade" role="cell"><span className="svx-products__mobile-label">Grade</span>{gradeLabel(product)}</div>
        <div className="svx-products__price" role="cell"><span className="svx-products__mobile-label">Preço</span><small>R$</small><strong>{numberPrice.format(product.catalogPrice ?? product.price)}</strong></div>
        <div className="svx-products__visibility" role="cell"><button type="button" className="svx-products__switch" role="switch" aria-checked={product.active} aria-label={(product.active ? 'Ocultar ' : 'Mostrar ') + product.name + ' na loja'} disabled={visibilityBusy !== null} onClick={() => void toggleVisibility(product)}><span className="svx-products__track" aria-hidden="true"><span /></span><span>{visibilityBusy === product.id ? 'Salvando…' : product.active ? 'Visível' : 'Oculto'}</span></button></div>
        <div className="svx-products__actions" role="cell"><button type="button" className="svx-products__edit" onClick={() => onEdit(product, activeCatalog?.id)}>Editar</button><details className="svx-products__more"><summary aria-label={'Mais ações de ' + product.name} title="Mais ações"><MoreHorizontal size={18} aria-hidden="true" /></summary><button type="button" className="svx-products__delete" onClick={() => void removeOne(product)}><Trash2 size={14} /> {activeCatalog&&!activeCatalog.isDefault?'Remover do catálogo':'Excluir'}</button></details></div>
      </article>)}
    </div>
    {pageError && <div className="panel-error" role="alert">{pageError}<button type="button" onClick={() => setRetry((value) => value + 1)}>Tentar novamente</button></div>}
    {(pageBusy || query !== searchTerm) && !visible.length && <ShopvaxLoading compact label="Carregando produtos…" />}
    {!pageBusy && query === searchTerm && !pageError && !visible.length && <div className="admin-empty"><Package size={30}/><h2>{activeCatalog&&!activeCatalog.isDefault?'Nenhum produto neste catálogo.':storeTotal?'Nenhum produto encontrado.':'Cadastre seu primeiro produto.'}</h2><p>Você pode usar fotos ou vídeo, criar variações e controlar estoque na mesma edição.</p><button className="primary-action" onClick={onCreate}><Plus size={18} /> Cadastrar produto</button></div>}
    {(total > 0 || storeTotal > 0) && <footer className="svx-products__footer"><span>{visible.length} DE {total} PRODUTOS</span><div>{visible.length < total && <button type="button" className="svx-products__load-more" disabled={pageBusy || !!pageError} onClick={() => setPage((value) => value + 1)}>{pageBusy ? 'Carregando…' : 'Ver mais produtos'}</button>}</div></footer>}
  </div>
}


function Orders({ data, onUpdated }: { data: AdminBootstrap; onUpdated: () => void | Promise<void> }) {
  return <ShopvaxOrders data={data} onUpdated={onUpdated}/>
}

function Sellers({ data, baseUrl, onCopy, onCreate, onEdit, onDelete }: { data: AdminBootstrap; baseUrl: string; onCopy: (value: string) => void; onCreate: () => void; onEdit: (seller: AdminSeller) => void; onDelete: (seller: AdminSeller) => void }) {
  const [accessBusy,setAccessBusy]=useState('')
  const [accessNotice,setAccessNotice]=useState('')
  const [accessLink,setAccessLink]=useState('')
  const issueAccess=async(seller:AdminSeller)=>{
    if(accessBusy||!(await confirmAction('Gerar um convite privado para '+seller.name+'? O convite anterior e a sessão anterior serão revogados. O novo convite vale por 24 horas e pode ser utilizado uma única vez.','Acesso aos pedidos','Gerar convite')))return
    setAccessBusy(seller.id);setAccessNotice('');setAccessLink('')
    try{
      const result=await apiRequest<{token:string}>(`/api/admin/sellers/${encodeURIComponent(seller.id)}/order-access`,{method:'POST',body:'{}'})
      if(!result?.token)throw Error('Não foi possível gerar o convite.')
      const link=SHOPVAX_PUBLIC_ORIGIN+'/painel/vendedora#convite='+encodeURIComponent(result.token)
      setAccessLink(link);setAccessNotice('Convite privado de '+seller.name+' gerado. Compartilhe somente com ela.')
      try{await navigator.clipboard.writeText(link)}catch{}
    }catch(e){setAccessNotice(e instanceof Error?e.message:'Não foi possível gerar o acesso.')}
    finally{setAccessBusy('')}
  }
  const revokeAccess=async(seller:AdminSeller)=>{
    if(accessBusy||!(await confirmAction('Revogar o acesso de '+seller.name+' aos pedidos?','Revogar acesso','Revogar')))return
    setAccessBusy(seller.id);setAccessNotice('');setAccessLink('')
    try{
      const result=await apiRequest<{ok:boolean}>(`/api/admin/sellers/${encodeURIComponent(seller.id)}/order-access`,{method:'DELETE'})
      if(result?.ok!==true)throw Error('Não foi possível revogar o acesso.')
      setAccessNotice('Acesso de '+seller.name+' revogado.')
    }catch(e){setAccessNotice(e instanceof Error?e.message:'Não foi possível revogar o acesso.')}
    finally{setAccessBusy('')}
  }
  return <div className="panel-page"><div className="page-title"><div><span>Equipe</span><h1>Vendedoras</h1><p>Cada pessoa ganha um endereço próprio da mesma loja.</p></div><button className="primary-action" onClick={onCreate}><Plus size={18} /> Nova vendedora</button></div>{accessNotice&&<div className="svx-seller-invite" role="status"><p>{accessNotice}</p>{accessLink&&<div><input aria-label="Convite privado da vendedora" readOnly value={accessLink} onFocus={e=>e.currentTarget.select()}/><button type="button" className="secondary-action" onClick={()=>onCopy(accessLink)}><Clipboard size={15}/> Copiar convite</button></div>}</div>}<div className="seller-list">{data.sellers.map((seller) => { const orders = data.orders.filter((order) => order.seller_id === seller.id); const value = orders.reduce((sum, order) => sum + order.total, 0); const link = publicSellerLink(data.store.slug, seller.slug); return <article key={seller.id}><div className="seller-avatar">{seller.name.slice(0, 2).toUpperCase()}</div><div className="seller-main"><small>{seller.is_active ? 'ATIVA' : 'PAUSADA'}</small><h3>{seller.name}</h3><span>{seller.phone}</span></div><div className="seller-stats"><span><b>{orders.length}</b> {orders.length === 1 ? 'pedido' : 'pedidos'}</span><span><b>{money.format(value)}</b> em pedidos enviados</span></div><div className="seller-link"><code>{link.replace(/^https?:\/\//, '')}</code><button onClick={() => onCopy(link)}><Clipboard size={15} /> Copiar link</button></div><div className="seller-actions"><button type="button" disabled={!seller.is_active||Boolean(accessBusy)} title="Gerar convite privado para editar pedidos" aria-label={'Gerar acesso aos pedidos de '+seller.name} onClick={()=>void issueAccess(seller)}><Link2 size={16}/> Acesso aos pedidos</button><button type="button" disabled={Boolean(accessBusy)} title="Revogar acesso aos pedidos" aria-label={'Revogar acesso aos pedidos de '+seller.name} onClick={()=>void revokeAccess(seller)}><X size={16}/></button><button onClick={() => onEdit(seller)}><Pencil size={16} /></button><button className="danger" onClick={() => onDelete(seller)}><Trash2 size={16} /></button></div></article> })}</div>{!data.sellers.length && <div className="admin-empty"><Users size={30} /><h2>Cadastre quem vende.</h2><p>O link individual garante que o carrinho volte para a vendedora certa.</p><button className="primary-action" onClick={onCreate}><Plus size={18} /> Cadastrar vendedora</button></div>}</div>
}

function StoreSettings({ data, onSaved, onCopy, onDirtyChange }: { data: AdminBootstrap; onSaved: () => void; onCopy: (value: string) => void; onDirtyChange: (dirty: boolean) => void }) {
  const initialForm = { name: data.store.name, slug: data.store.slug, eyebrow: data.store.eyebrow, tagline: data.store.tagline, minimumOrder: String(data.store.minimum_order), whatsapp: formatWhatsapp(data.store.whatsapp), logoUrl: data.store.logo_url, accent: data.store.accent }
  const [form, setForm] = useState(initialForm)
  const [savedForm, setSavedForm] = useState(initialForm)
  const [busy, setBusy] = useState(false)
  const [uploadingLogo, setUploadingLogo] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(form) !== JSON.stringify(savedForm)
  const update = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }))
  const url = publicStoreLink(form.slug)

  useEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange(false), [onDirtyChange])
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (!dirty) return; event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])

  const uploadLogo = async (file?: File) => {
    if (!file) return
    if (!file.type.startsWith('image/')) { setError('A logo precisa ser uma imagem.'); return }
    setUploadingLogo(true); setError('')
    try { const result = await api.upload(file); update('logoUrl', result.url) }
    catch (err) { setError(err instanceof Error ? err.message : 'Não foi possível enviar a logo.') }
    finally { setUploadingLogo(false) }
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    const whatsapp = phoneDigits(form.whatsapp)
    if (whatsapp && !/^55\d{10,11}$/.test(whatsapp)) { setError('Confira o WhatsApp. Use DDD + número completo.'); return }
    setBusy(true); setError('')
    try {
      await api.updateStore({ ...form, whatsapp })
      setSavedForm(form)
      onDirtyChange(false)
      onSaved()
    } catch (err) { setError(err instanceof Error ? err.message : 'Não foi possível salvar.') }
    finally { setBusy(false) }
  }

  return <div className="panel-page"><div className="page-title"><div><span>Publicação</span><h1>Minha loja</h1><p>Só o necessário para sua vitrine ficar com a sua cara.</p></div></div><form className="settings-layout settings-layout--ux" onSubmit={save}><section className="settings-card"><h2>Identidade</h2><label><span>Nome da loja</span><input value={form.name} onChange={(e) => update('name', e.target.value)} required /></label><label><span>Frase pequena</span><input value={form.eyebrow} onChange={(e) => update('eyebrow', e.target.value)} placeholder="Atacado de moda feminina" /></label><label><span>Chamada da capa</span><textarea value={form.tagline} onChange={(e) => update('tagline', e.target.value)} rows={3} /></label><label><span>Logo</span><div className="logo-upload-control"><div className="logo-upload-preview">{form.logoUrl ? <img src={form.logoUrl} alt="Prévia da logo" /> : <span>LOGO</span>}</div><div><label className="logo-upload-button"><Upload size={16} /> {uploadingLogo ? 'Enviando…' : form.logoUrl ? 'Trocar logo' : 'Enviar logo'}<input type="file" accept="image/*" onChange={(e) => { void uploadLogo(e.target.files?.[0]); e.currentTarget.value = '' }} disabled={uploadingLogo} /></label><p className="logo-upload-help">Escolha a imagem direto do celular ou computador.</p></div></div></label></section><section className="settings-card"><h2>Venda</h2><label><span>Pedido mínimo</span><div className="money-input"><span>R$</span><input type="number" step="0.01" min="0" value={form.minimumOrder} onChange={(e) => update('minimumOrder', e.target.value)} /></div></label><label><span>WhatsApp padrão</span><div className="whatsapp-input"><input value={form.whatsapp} inputMode="tel" onChange={(e) => update('whatsapp', formatWhatsapp(e.target.value))} placeholder="+55 (11) 99197-2120" /></div><small className="field-help">DDD e número completo. O sistema valida antes de salvar.</small></label><h2 className="settings-subtitle">Link da loja</h2><label><span>URL da loja</span><div className="url-input"><em>{SHOPVAX_PUBLIC_ORIGIN.replace(/^https?:\/\//, '')}/</em><input value={form.slug} onChange={(e) => update('slug', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} /></div></label><div className="copy-line"><code>{url.replace(/^https?:\/\//, '')}</code><button type="button" onClick={() => onCopy(url)}><Clipboard size={16} /> Copiar</button></div><div className="checkout-visibility-note"><strong>Frete e forma de pagamento</strong><p>Continuam sendo combinados com o cliente no WhatsApp depois que o carrinho é enviado para a vendedora.</p></div></section><section className="settings-card store-preview-card" style={{ '--preview-accent': form.accent } as React.CSSProperties}><h2>Prévia da loja</h2><div className="store-preview-head"><div className="store-preview-logo">{form.logoUrl ? <img src={form.logoUrl} alt="" /> : <span>{(form.name || 'L').trim().slice(0, 1).toUpperCase()}</span>}</div><strong>{form.name || 'Sua loja'}</strong></div><div className="store-preview-body"><span>{form.eyebrow || 'Atacado'}</span><p>{form.tagline || 'Sua chamada principal aparece aqui.'}</p></div></section><div className="settings-save settings-save--sticky">{dirty && <span className="unsaved-indicator">Alterações não salvas</span>}{error && <p className="form-error">{error}</p>}<button className={`primary-action ${dirty ? 'has-changes' : ''}`} disabled={busy || uploadingLogo || !dirty}>{busy ? 'Salvando…' : 'Salvar alterações'}<ArrowRight size={18} /></button></div></form></div>
}


function StoreTools({ data }: { data: AdminBootstrap }) {
  const plan = String(data.store.plan_tier || 'bronze').toLowerCase()
  const prataPlus = plan === 'prata' || plan === 'ouro'
  const ouro = plan === 'ouro'
  const open = (path: string) => go(path)
  return <div className="panel-page panel-page--tools"><div className="page-title page-title--compact"><div><span>Configurações</span><h1>Recursos da loja</h1><p>Ferramentas menos frequentes ficam aqui, sem ocupar a navegação principal.</p></div></div><div className="store-tools-grid">
    <button onClick={() => open('/painel/operacao')}><Settings size={20}/><div><strong>Clientes e domínio</strong><span>Clientes, domínio e personalização da loja.</span></div><ChevronRight size={18}/></button>
    <button onClick={() => open('/painel/crescimento')}><TrendingUp size={20}/><div><strong>Crescimento</strong><span>Cupons, avaliações, indicação e recuperação.</span></div><ChevronRight size={18}/></button>
    {prataPlus && <button onClick={() => open('/painel/recursos')}><Boxes size={20}/><div><strong>Estoque avançado e catálogos</strong><span>Controle por grade e catálogos específicos.</span></div><ChevronRight size={18}/></button>}
    {ouro && <button onClick={() => open('/painel/integracoes')}><Link2 size={20}/><div><strong>Integrações</strong><span>Pagamento, frete, Meta Shopping e API/ERP.</span></div><ChevronRight size={18}/></button>}
    <button onClick={() => open('/painel/assinatura')}><CreditCard size={20}/><div><strong>Plano e uso</strong><span>Plano atual, limites, créditos e segurança da conta.</span></div><ChevronRight size={18}/></button>
  </div>{!prataPlus && <div className="plan-context-note"><strong>Plano Bronze</strong><span>Recursos do Prata e Ouro aparecem aqui quando o plano da loja for alterado.</span></div>}</div>
}

function ProductEditor({ draft, setDraft, onClose, onSaved, targetCatalogId }: { targetCatalogId:string; draft: ProductDraft; setDraft: (draft: ProductDraft | null) => void; onClose: () => void; onSaved: () => void }) {
  const initialSnapshot = useState(() => JSON.stringify(draft))[0]
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState('')
  const [gallery, setGallery] = useState<string[]>(() => {
    const values = [...(draft.images || [])]
    if (draft.mediaType === 'image' && draft.mediaUrl && !values.includes(draft.mediaUrl)) values.unshift(draft.mediaUrl)
    return Array.from(new Set(values.filter(Boolean)))
  })
  const gallerySavedRef = useRef<string[]>([...gallery])
  type Membership=Awaited<ReturnType<typeof api.productCatalogMemberships>>['catalogs'][number]
  const [memberships,setMemberships]=useState<Membership[]>([])
  const [membershipChanges,setMembershipChanges]=useState<Record<string,{included:boolean;resetPrice?:boolean;mediaImages?:string[]|null}>>({})
  const [membershipLoading,setMembershipLoading]=useState(true)
  const [membershipError,setMembershipError]=useState('')
  const loadMemberships=()=>{
    setMembershipLoading(true);setMembershipError('')
    void api.productCatalogMemberships(draft.id).then(result=>{
      setMemberships(result.catalogs)
      if(!draft.id&&targetCatalogId&&result.catalogs.some(c=>c.id===targetCatalogId&&!c.included&&!c.lockedByPlan))
        setMembershipChanges(prev=>({...prev,[targetCatalogId]:{included:true}}))
    }).catch(err=>setMembershipError(err instanceof Error?err.message:'Não foi possível consultar catálogos.')).finally(()=>setMembershipLoading(false))
  }
  useEffect(()=>{loadMemberships()},[])
  const included=(catalog:Membership)=>membershipChanges[catalog.id]?.included??catalog.included
  const membershipPrice=(catalog:Membership)=>{
    const change=membershipChanges[catalog.id]
    if(catalog.priceOverride!=null&&catalog.included&&!change?.resetPrice&&included(catalog)){
      if(draft.catalogId===catalog.id&&draft.catalogPrice!==draft.originalCatalogPrice)return Number(draft.catalogPrice)
      return catalog.priceOverride
    }
    if(draft.catalogId===catalog.id&&draft.catalogPrice!==draft.originalCatalogPrice&&!change?.resetPrice)return Number(draft.catalogPrice)
    const mode=catalog.kind==='personalizado'?catalog.priceMode:catalog.kind
    const fallback=Number(draft.price)||Math.min(...draft.priceRows.map(row=>Number(row.price)).filter(n=>n>0),Infinity)
    const value=mode==='varejo'?Number(draft.retailPrice):mode==='caixa_fechada'?Number(draft.boxPrice):mode==='atacado'?Number(draft.wholesalePrice):mode==='alto_atacado'?Number(draft.highWholesalePrice):0
    return value>0?value:fallback
  }
  const [photoLimit, setPhotoLimit] = useState<number | null>(null)
  const [stockAllowed, setStockAllowed] = useState(false)
  const [error, setError] = useState('')
  const [uploadNotice, setUploadNotice] = useState('')
  const update = <K extends keyof ProductDraft>(key: K, value: ProductDraft[K]) => setDraft({ ...draft, [key]: value })

  useEffect(() => {
    api.planContext().then((context) => {
      setPhotoLimit(context.plan.limits.photosPerProduct)
      setStockAllowed(Boolean(context.plan.features?.stock))
    }).catch(() => undefined)
  }, [])

  const dirty = JSON.stringify(draft) !== initialSnapshot || JSON.stringify(gallery) !== JSON.stringify(gallerySavedRef.current) || Object.keys(membershipChanges).length>0
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (!dirty) return; event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])

  const requestClose = async () => {
    if (dirty && !(await confirmAction('Há alterações ainda não salvas neste produto.', 'Descartar alterações', 'Descartar'))) return
    onClose()
  }
  const upload = async (file?: File) => {
    if (!file || uploading) return
    setUploading(true); setError(''); setUploadProgress('Preparando arquivo…')
    try {
      const result = await api.upload(file)
      const previousMain = draft.mediaType === 'image' ? draft.mediaUrl : ''
      setDraft({ ...draft, mediaUrl: result.url, mediaType: result.type })
      if (result.type === 'image') {
        setGallery((current) => Array.from(new Set([result.url, ...current.filter((url) => url !== previousMain && url !== result.url)])))
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'Falha no upload.') }
    finally { setUploading(false); setUploadProgress('') }
  }
  const uploadGallery = async (files: FileList | null) => {
    if (!files?.length || uploading) return
    const images = Array.from(files).filter(isCatalogPhoto)
    if (!images.length) { setError('Escolha fotos JPG, PNG, WEBP, AVIF ou HEIC.'); return }
    const available = photoLimit == null ? images.length : Math.max(0, photoLimit - gallery.length)
    if (available <= 0) { setError(`Limite de ${photoLimit} fotos atingido. Remova uma foto e clique em Salvar produto para liberar espaço.`); return }
    const selected = images.slice(0, available)
    setUploading(true); setError(''); setUploadNotice('')
    let added = 0
    const failures: string[] = []
    try {
      for (const [index, file] of selected.entries()) {
        setUploadProgress(`Enviando foto ${index + 1} de ${selected.length}…`)
        try {
          const result = await api.upload(file)
          if (result.type !== 'image') throw new Error('O arquivo não foi reconhecido como imagem.')
          if (draft.id) {
            // Produto existente: persistir foto a foto, sem exigir Salvar produto.
            const saved = await api.appendProductGalleryPhoto(draft.id, result.url)
            gallerySavedRef.current = Array.from(new Set(saved.product.images || []))
          }
          setGallery((current) => Array.from(new Set([...current, result.url])))
          added++
        } catch (err) {
          failures.push(`${file.name}: ${err instanceof Error ? err.message : 'falha no upload'}`)
        }
      }
      if (images.length > selected.length) failures.push(`Limite de ${photoLimit} fotos por produto atingido.`)
      if (added && draft.id) {
        setUploadNotice(`${added} foto(s) adicionada(s) e salva(s) neste produto.`)
        window.dispatchEvent(new Event('shopvax:catalog-changed'))
      }
      if (failures.length) setError(`${added} foto(s) adicionada(s). ${failures.join(' ')}`)
    } finally { setUploading(false); setUploadProgress('') }
  }
  const uploadCatalogGallery=async(catalog:Membership,files:FileList|null)=>{
    if(!files?.length||uploading||busy)return
    const photos=Array.from(files).filter(isCatalogPhoto)
    if(!photos.length){setError('Escolha fotos JPG, PNG, WEBP, AVIF ou HEIC.');return}
    const limit=Math.min(40,photoLimit??40)
    if(photos.length>limit){setError('Escolha até '+limit+' fotos para este catálogo.');return}
    setUploading(true);setError('')
    try{
      const images:string[]=[]
      for(const [i,file] of photos.entries()){
        setUploadProgress('Enviando foto '+(i+1)+' de '+photos.length+' para '+catalog.name+'…')
        const result=await api.upload(file)
        if(result.type!=='image')throw Error('Arquivo não reconhecido como foto.')
        images.push(result.url)
      }
      setMembershipChanges(prev=>({...prev,[catalog.id]:{...prev[catalog.id],included:true,mediaImages:images}}))
      setUploadNotice('Fotos de '+catalog.name+' preparadas. Salve o produto para publicar.')
    }catch(err){setError(err instanceof Error?err.message:'Falha ao enviar as fotos do catálogo.')}
    finally{setUploading(false);setUploadProgress('')}
  }
  const moveGallery = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= gallery.length) return
    const next = [...gallery]
    ;[next[index], next[target]] = [next[target], next[index]]
    setGallery(next)
  }

  const save = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    // A ordem das fotos é a fonte de verdade: troca, remoção e capa permanecem consistentes.
    const galleryToSave = Array.from(new Set(gallery.filter(Boolean)))
    const cover = draft.mediaType === 'video' ? draft.mediaUrl : (galleryToSave[0] || '')
    let pricing
    try { pricing = buildPricingPayload(draft) }
    catch (err) { setError(err instanceof Error ? err.message : 'Confira os preços do produto.'); setBusy(false); return }
    const body = { ...pricing, ...(Object.keys(membershipChanges).length?{catalogMemberships:Object.entries(membershipChanges).map(([catalogId,change])=>({catalogId,...change}))}:{}), name: draft.name, sku: draft.sku, description: draft.description, ...(draft.id && draft.catalogId && draft.catalogPrice !== undefined && draft.catalogPrice !== draft.originalCatalogPrice && !membershipChanges[draft.catalogId]?.resetPrice && membershipChanges[draft.catalogId]?.included!==false ? { catalogId: draft.catalogId, catalogPrice: Number(draft.catalogPrice) } : {}), retailPrice: draft.retailPrice === '' ? null : Number(draft.retailPrice), wholesalePrice:draft.wholesalePrice===''?null:Number(draft.wholesalePrice),highWholesalePrice:draft.highWholesalePrice===''?null:Number(draft.highWholesalePrice), boxPrice: draft.boxPrice === '' ? null : Number(draft.boxPrice), unitsPerBox: draft.unitsPerBox === '' ? null : Number(draft.unitsPerBox), category: draft.category, pack: draft.pack, mediaUrl: cover, mediaType: draft.mediaType, featured: draft.featured, active: draft.active, ...(draft.id || (!membershipLoading&&!membershipError&&memberships.length) ? {} : { catalogId: targetCatalogId || undefined }) }
    try {
      let productId = draft.id
      if (productId) await api.updateProduct(productId, body)
      else {
        const created = await api.createProduct(body)
        productId = created.product.id
      }
      const original:ProductDraft=JSON.parse(initialSnapshot)
      const variantImages=validVariantImages(pricing.variations,draft.variantImages)
      const photosChanged=JSON.stringify(variantImages)!==JSON.stringify(original.variantImages)
      if (productId) await api.updateProductGallery(productId, galleryToSave, photosChanged?variantImages:undefined)
      const stockChanged=draft.stockEnabled!==original.stockEnabled||draft.stockQuantity!==original.stockQuantity||JSON.stringify(draft.variantStock)!==JSON.stringify(original.variantStock)
      if (productId && stockAllowed && stockChanged) await api.updateStock(productId, { enabled: draft.stockEnabled, quantity: Math.max(0, Number(draft.stockQuantity || 0)), variantStock: draft.variantStock || {} })
      onSaved()
    } catch (err) { setError(err instanceof Error ? err.message : 'Não foi possível salvar.') }
    finally { setBusy(false) }
  }

  return <div className="modal-layer"><button className="modal-backdrop" onClick={() => void requestClose()} aria-label="Fechar editor" /><form className="editor-modal" onSubmit={save}><header><div><span>{draft.id ? 'Editar produto' : 'Novo produto'}</span><h2>{draft.id ? draft.name : 'Cadastrar produto'}</h2></div><button type="button" onClick={() => void requestClose()} aria-label="Fechar"><X size={20} /></button></header><div className="editor-scroll">
    <div className="form-grid"><label className="span-2"><span>Nome</span><input value={draft.name} onChange={(e) => update('name', e.target.value)} required /></label><ProductCategoryPicker value={draft.category} onChange={category=>update('category',category)} /><label><span>SKU / referência</span><input value={draft.sku} onChange={(e) => update('sku', e.target.value)} /></label><label className="span-2"><span>Descrição curta</span><textarea rows={3} value={draft.description} onChange={(e) => update('description', e.target.value)} /></label></div>
    <section className="product-inline-section svx-product-memberships" aria-label="Catálogos do produto">
      <div className="product-inline-section__head"><div><strong>Catálogos do produto</strong><span>Marque onde este produto deve aparecer. Cada catálogo utiliza seu tipo de preço, sem duplicar o produto ou o estoque.</span></div></div>
      {membershipLoading&&<p role="status">Carregando catálogos…</p>}
      {membershipError&&<p role="alert">{membershipError} <button type="button" className="secondary-action" onClick={loadMemberships}>Tentar novamente</button></p>}
      {!membershipLoading&&!membershipError&&memberships.map(catalog=>{
        const change=membershipChanges[catalog.id]
        const isIncluded=included(catalog)
        const override=catalog.priceOverride!=null&&catalog.included&&!change?.resetPrice
        const price=membershipPrice(catalog)
        const mode=catalog.kind==='personalizado'?catalog.priceMode:catalog.kind
        const label=mode==='varejo'?'Varejo':mode==='caixa_fechada'?'Caixa fechada':mode==='alto_atacado'?'Alto atacado':mode==='atacado'?'Atacado':'Preço base'
        return <div className="svx-product-membership" key={catalog.id}>
          <label><input type="checkbox" aria-label={'Incluir em '+catalog.name} checked={isIncluded} disabled={busy||catalog.lockedByPlan} onChange={e=>{const value=e.target.checked;setMembershipChanges(prev=>{const next={...prev};if(value===catalog.included&&!prev[catalog.id]?.resetPrice&&prev[catalog.id]?.mediaImages===undefined)delete next[catalog.id];else next[catalog.id]={...prev[catalog.id],included:value};return next})}}/>
            <span><strong>{catalog.name}</strong><small>{label}{catalog.lockedByPlan?' · Bloqueado pelo plano':!catalog.active?' · Não publicado':''}</small></span>
            <b>{Number.isFinite(price)&&price>0?money.format(price):'—'}</b>
          </label>
          {isIncluded&&override&&!catalog.lockedByPlan&&<div className="svx-product-membership__override"><small>Preço específico do catálogo</small><button type="button" disabled={busy} onClick={()=>setMembershipChanges(prev=>({...prev,[catalog.id]:{...prev[catalog.id],included:true,resetPrice:true}}))}>Usar preço automático</button></div>}
          {isIncluded&&change?.resetPrice&&<small>O preço automático será aplicado ao salvar.</small>}
          {isIncluded&&!catalog.lockedByPlan&&<details className="svx-product-membership__media"><summary>Fotos deste catálogo</summary>
            <small>{change?.mediaImages===null?'Usará as fotos gerais ao salvar.':change?.mediaImages||catalog.mediaOverride?'Fotos específicas deste catálogo. A primeira é a capa.':'Usando as fotos gerais do produto.'}</small>
            <div className="svx-product-membership__photos">{(change?.mediaImages!==undefined?change.mediaImages||[]:catalog.mediaOverride?.images||[]).slice(0,5).map((url,i)=><img key={url+i} src={url} alt={'Foto '+(i+1)+' de '+catalog.name}/>)}</div>
            <div className="svx-product-membership__media-actions"><label className="secondary-action"><Upload size={14}/> {uploading?'Enviando…':'Enviar fotos específicas'}<input type="file" hidden multiple accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,.heic,.heif" disabled={busy||uploading} onChange={e=>{void uploadCatalogGallery(catalog,e.target.files);e.currentTarget.value=''}}/></label>
              {(change?.mediaImages!==undefined?change.mediaImages:catalog.mediaOverride)&&<button type="button" className="secondary-action" disabled={busy||uploading} onClick={()=>setMembershipChanges(prev=>({...prev,[catalog.id]:{...prev[catalog.id],included:true,mediaImages:null}}))}>Usar fotos gerais</button>}</div>
          </details>}
        </div>
      })}
    </section>
    <ProductPriceEditor value={draft} onChange={patch => setDraft({...draft,...patch})} />
    <ProductVariationsEditor value={draft} onChange={patch=>setDraft({...draft,...patch})} gallery={gallery} variantImages={draft.variantImages} onImages={images=>update('variantImages',images)} disabled={busy||uploading}/>
    <div className="media-uploader-field"><span>Vídeo ou imagem principal</span><div className="media-uploader">{draft.mediaType === 'video' && draft.mediaUrl ? <video src={draft.mediaUrl} controls /> : gallery[0] ? <img src={gallery[0]} alt="Prévia da capa do produto" /> : <ImagePlus size={30} />}<label className="upload-button"><Upload size={16} /> {uploading ? 'Preparando ou enviando…' : draft.mediaUrl ? 'Trocar arquivo' : 'Enviar arquivo'}<input type="file" accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,video/mp4,video/webm,video/quicktime,.heic,.heif,.mov" onChange={(e) => { void upload(e.target.files?.[0]); e.currentTarget.value = '' }} disabled={uploading} /></label></div></div>
    <section className="product-inline-section"><div className="product-inline-section__head"><div><strong>Fotos do produto</strong><span>A primeira foto é a capa. {photoLimit == null ? 'Sem limite adicional informado.' : `Até ${photoLimit} fotos no seu plano.`}</span></div><label className="secondary-action"><Upload size={15}/> Adicionar fotos<input type="file" accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,.heic,.heif" multiple hidden disabled={uploading} onChange={(e) => { void uploadGallery(e.target.files); e.currentTarget.value = '' }}/></label></div>{gallery.length ? <div className="product-inline-gallery">{gallery.map((image, index) => <div key={`${image}-${index}`}><img src={image} alt={`${draft.name || 'Produto'} ${index + 1}`}/>{index === 0 && <span>Capa</span>}<div><button type="button" disabled={index === 0} onClick={() => moveGallery(index, -1)} aria-label="Mover foto para esquerda"><ChevronLeft size={14}/></button><button type="button" disabled={index === gallery.length - 1} onClick={() => moveGallery(index, 1)} aria-label="Mover foto para direita"><ChevronRight size={14}/></button><button type="button" className="danger" onClick={() => setGallery((current) => current.filter((_, itemIndex) => itemIndex !== index))} aria-label="Remover foto"><Trash2 size={14}/></button></div></div>)}</div> : <p className="product-inline-empty">Nenhuma foto adicional. Você pode adicionar várias imagens aqui.</p>}</section>
    <details className="svx-pricing-details"><summary>Outras informações do produto</summary><div className="form-grid"><label className="span-2"><span>Grade / embalagem (informação complementar)</span><input value={draft.pack} onChange={(e) => update('pack', e.target.value)} placeholder="Kit 6 un. / Grade P-M-G" /></label></div></details>
    {stockAllowed && <section className="product-inline-section"><div className="product-inline-section__head"><div><strong>Estoque</strong><span>Controle geral ou por combinação de cor, tamanho e outras opções.</span></div><label className="inline-switch"><input type="checkbox" checked={draft.stockEnabled} onChange={(e) => update('stockEnabled', e.target.checked)}/><span>Controlar estoque</span></label></div>{draft.stockEnabled && <label><span>Quantidade disponível</span><input type="number" min="0" step="1" value={draft.stockQuantity} onChange={(e) => update('stockQuantity', Math.max(0, Number(e.target.value) || 0))}/></label>}{draft.stockEnabled&&<VariantStockEditor groups={draftGroups(draft)} stock={draft.variantStock} onChange={stock=>update('variantStock',stock)} disabled={busy||uploading}/>}</section>}
    <div className="toggle-row"><label><input type="checkbox" checked={draft.featured} onChange={(e) => update('featured', e.target.checked)} /><span>Destaque / mais pedido</span></label><label><input type="checkbox" checked={draft.active} onChange={(e) => update('active', e.target.checked)} /><span>Produto visível</span></label></div>{uploadProgress && <p className="catalog-upload-progress" role="status">{uploadProgress}</p>}{uploadNotice && <p className="catalog-upload-progress" role="status">{uploadNotice}</p>}{error && <p className="form-error">{error}</p>}
  </div><footer><button type="button" className="secondary-action" onClick={() => void requestClose()}>Cancelar</button><button className="primary-action" disabled={busy || uploading || membershipLoading}>{busy ? 'Salvando…' : 'Salvar produto'}<ArrowRight size={17} /></button></footer></form></div>
}

function SellerEditor({ draft, setDraft, storeSlug, onClose, onSaved }: { draft: Partial<AdminSeller>; setDraft: (draft: Partial<AdminSeller> | null) => void; storeSlug: string; onClose: () => void; onSaved: () => void }) {
  const [initialSnapshot] = useState(() => JSON.stringify(draft))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(draft) !== initialSnapshot
  const update = (key: keyof AdminSeller, value: string | boolean) => setDraft({ ...draft, [key]: value })
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (!dirty) return; event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty])
  const requestClose = async () => {
    if (dirty && !(await confirmAction('Há alterações ainda não salvas nesta vendedora.', 'Descartar alterações', 'Descartar'))) return
    onClose()
  }
  const save = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    const body = { name: draft.name, phone: draft.phone, slug: draft.slug, isActive: draft.is_active !== false }
    try { if (draft.id) await api.updateSeller(draft.id, body); else await api.createSeller(body); onSaved() }
    catch (err) { setError(err instanceof Error ? err.message : 'Não foi possível salvar.') }
    finally { setBusy(false) }
  }
  return <div className="modal-layer"><button className="modal-backdrop" onClick={() => void requestClose()} aria-label="Fechar editor" /><form className="seller-modal" onSubmit={save}><header><div><span>Equipe comercial</span><h2>{draft.id ? 'Editar vendedora' : 'Nova vendedora'}</h2></div><button type="button" onClick={() => void requestClose()} aria-label="Fechar"><X size={20} /></button></header><div className="editor-scroll"><label><span>Nome</span><input value={draft.name || ''} onChange={(e) => update('name', e.target.value)} required /></label><label><span>WhatsApp</span><input value={draft.phone || ''} onChange={(e) => update('phone', e.target.value)} placeholder="5511999999999" required /></label><label><span>Link individual</span><div className="url-input"><em>/{storeSlug}/</em><input value={draft.slug || ''} onChange={(e) => update('slug', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="karina" /></div></label><div className="toggle-row"><label><input type="checkbox" checked={draft.is_active !== false} onChange={(e) => update('is_active', e.target.checked)} /><span>Vendedora ativa</span></label></div>{error && <p className="form-error">{error}</p>}</div><footer><button type="button" className="secondary-action" onClick={() => void requestClose()}>Cancelar</button><button className="primary-action" disabled={busy}>{busy ? 'Salvando…' : 'Salvar vendedora'}<ArrowRight size={17} /></button></footer></form></div>
}

