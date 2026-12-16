import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const origin = process.env.SHOPVAX_TEST_ORIGIN || 'http://127.0.0.1:5173'
const json = (body, status=200) => ({ status, contentType:'application/json', body:JSON.stringify(body) })
const fixture = {
  user:{id:'owner-test',name:'Lojista Teste',email:'scanner@example.test'},
  store:{id:'store-test',slug:'loja-teste',name:'Loja Teste',accent:'#F25C05',plan_tier:'ouro',whatsapp:'5571999999999',onboarding_palette_selected:true},
  products:[],sellers:[],orders:[],stats:{views:0,carts:0,orders:0,value:0},
  productCount:0,activeProductCount:0,productCategories:[],
}
const catalog={id:'catalog-1',slug:'geral',name:'Catálogo principal',kind:'geral',minimumOrder:null,isDefault:true,active:true,lockedByPlan:false,items:[]}
const browser=await chromium.launch({headless:true})
try {
  for (const viewport of [{width:1366,height:768},{width:1280,height:720},{width:390,height:844}]) {
    const context=await browser.newContext({viewport, isMobile:viewport.width===390, hasTouch:viewport.width===390})
    try {
      const selection=new Set()
      const rows=Array.from({length:43},(_,i)=>{
        const data={name:'Produto '+(i+1),description:'',sku:'REF-'+(i+1),category:'Roupas',brand:'',price:79.9,currency:'BRL',images:[],media_url:'',media_type:'image',pack:'',variations:[],availability:'',source_url:'',source:'fixture'}
        return {id:'item-'+(i+1),source_candidate_id:null,data,original_data:data,warnings:[],confidence:1,selected:false,edited:false,review_updated_at:null,created_at:'2026-12-16T00:00:00Z'}
      })
      const summary=()=>({total_count:43,ready_count:43,warning_count:0,selected_count:selection.size,review_changed_count:0})
      const job=()=>({id:'review-43',source_url:'https://fixture.example.test/',source_host:'fixture.example.test',status:'review',progress:100,result_count:43,normalized_count:43,warning_count:0,duplicate_count:0,selected_count:selection.size,review_changed_count:0,platform:'generic',pages_scanned:1,error:'',created_at:'2026-12-16T00:00:00Z',updated_at:'2026-12-16T00:00:00Z'})
      let activeWrites=0,maxWrites=0,individualWrites=0,rejectNext=false
      const rendered=row=>({...row,selected:selection.has(row.id)})
      await context.route('**/api/billing/status',r=>r.fulfill(json({required:false,accessGranted:true})))
      await context.route('**/api/auth/me',r=>r.fulfill(json({user:fixture.user,store:fixture.store})))
      await context.route('**/api/admin/bootstrap?compact=1',r=>r.fulfill(json(fixture)))
      await context.route('**/api/admin/catalogs',r=>r.fulfill(json({catalogs:[catalog],canCreateMultiple:true})))
      await context.route('**/api/admin/products/categories**',r=>r.fulfill(json({catalogId:catalog.id,total:0,categories:[]})))
      await context.route('**/api/admin/products?**',r=>r.fulfill(json({products:[],pagination:{page:1,limit:18,total:0}})))
      await context.route('**/api/admin/imports',r=>r.fulfill(json({jobs:[job()]})))
      await context.route('**/api/admin/imports/review-43/review?**',r=>{
        const query=new URL(r.request().url()).searchParams
        const filter=query.get('filter'),q=(query.get('q')||'').toLowerCase()
        const offset=Number(query.get('offset')||0),limit=Number(query.get('limit')||40)
        const filtered=rows.filter(p=>(filter!=='selected'||selection.has(p.id))&&(filter!=='alerts')&&p.data.name.toLowerCase().includes(q))
        return r.fulfill(json({job:job(),summary:summary(),pagination:{offset,limit,total:filtered.length},products:filtered.slice(offset,offset+limit).map(rendered)}))
      })
      await context.route('**/api/admin/imports/review-43/review/*',async r=>{
        assert.equal(r.request().method(),'PATCH')
        const id=new URL(r.request().url()).pathname.split('/').at(-1)
        const row=rows.find(p=>p.id===id)
        assert.ok(row)
        const requested=r.request().postDataJSON()
        assert.equal(typeof requested.selected,'boolean')
        assert.equal(requested.data,undefined,'seleção individual não envia edição')
        activeWrites++
        individualWrites++
        maxWrites=Math.max(activeWrites,maxWrites)
        try {
          // Simula latência suficiente para que vários cliques cheguem à fila.
          await new Promise(resolve=>setTimeout(resolve,120))
          if(rejectNext){rejectNext=false;return await r.fulfill(json({error:'Falha simulada ao salvar'},503))}
          if(requested.selected)selection.add(id)
          else selection.delete(id)
          await r.fulfill(json({job:job(),summary:summary(),product:rendered(row)}))
        }finally{activeWrites--}
      })
      await context.route('**/api/admin/imports/review-43/review-selection',r=>{
        assert.equal(activeWrites,0,'bulk não pode ultrapassar a fila de seleção')
        const action=r.request().postDataJSON().action
        selection.clear()
        if(action==='ready')rows.forEach(row=>selection.add(row.id))
        return r.fulfill(json({job:job(),summary:summary()}))
      })
      const page=await context.newPage()
      const pageErrors=[]
      page.on('pageerror',error=>pageErrors.push(error.stack || error.message))
      await page.goto(origin+'/painel/produtos',{waitUntil:'domcontentloaded'})
      await page.getByRole('button',{name:'Importar catálogo',exact:true}).click({timeout:30000})
      assert.equal(await page.locator('.svx-products__top-actions > .scanner-entry-slot').count(),1)
      assert.equal(await page.locator('.svx-products__top-actions > .scanner-publish-slot').count(),1)
      assert.deepEqual(pageErrors,[],'the products page and scanner must mount without errors')
      await page.getByRole('button',{name:'Revisar',exact:true}).click()
      const modal=page.locator('.scanner-modal--review')
      const checks=modal.locator('.scanner-review-check')
      await checks.first().waitFor({state:'visible'})
      await page.waitForFunction(()=>!document.querySelector('.scanner-review-check input')?.disabled)
      assert.equal(await checks.count(),40)

      const assertLayout=async()=>{
        const geometry=await modal.evaluate(el=>{
          const head=el.querySelector('header'),foot=el.querySelector('.scanner-review-footer'),list=el.querySelector('.scanner-review-list')
          const m=el.getBoundingClientRect(),h=head.getBoundingClientRect(),f=foot.getBoundingClientRect(),l=list.getBoundingClientRect()
          return {scrollTop:el.scrollTop,scrollLeft:el.scrollLeft,head:h.top>=m.top-2&&h.bottom<=m.bottom+2,foot:f.top>=m.top-2&&f.bottom<=m.bottom+2,
            listHeight:l.height,rows:list.querySelectorAll('.scanner-review-product').length,
            anchored:[...list.querySelectorAll('input[type=checkbox]')].every(input=>input.offsetParent===input.closest('.scanner-review-check'))}
        })
        assert.equal(geometry.scrollTop,0,'a janela não deve rolar verticalmente')
        assert.equal(geometry.scrollLeft,0,'a janela não deve rolar horizontalmente')
        assert.ok(geometry.head&&geometry.foot,'cabeçalho e rodapé devem permanecer dentro do modal: '+JSON.stringify(geometry))
        assert.ok(geometry.listHeight>0&&geometry.rows>0,'lista não pode desaparecer')
        assert.ok(geometry.anchored,'checkboxes devem estar ancorados na própria linha')
      }
      const count=modal.locator('.scanner-review-summary > div').last().locator('strong')
      const waitCount=async expected=>{
        await page.waitForFunction(n=>document.querySelector('.scanner-review-summary > div:last-child strong')?.textContent===String(n)&&!document.querySelector('.scanner-review-check[aria-busy="true"]'),expected,{timeout:30000})
        assert.equal(await count.innerText(),String(expected))
        assert.equal(selection.size,expected)
        await assertLayout()
      }
      await assertLayout()
      for(let i=0;i<40;i++){
        await checks.nth(i).click()
        if([3,9,19,39].includes(i)) await waitCount(i+1)
      }
      await modal.locator('.scanner-review-publish-slot button').filter({hasText:'Ver 40 produto(s)'}).waitFor()
      assert.equal(await page.locator('.scanner-publish-floating').count(),0,'publicação não pode cobrir a revisão')
      assert.equal(individualWrites,40)
      assert.equal(maxWrites,1,'requisições individuais precisam ser serializadas')
      await modal.getByRole('button',{name:'Próxima'}).click()
      await page.waitForFunction(()=>document.querySelectorAll('.scanner-review-product').length===3)
      for(let i=0;i<3;i++)await checks.nth(i).click()
      await waitCount(43)

      // Seleção individual com teclado e desmarcação na segunda página.
      await checks.first().locator('input').press('Space')
      await waitCount(42)
      await checks.first().click()
      await waitCount(43)

      // Falha não pode apagar a tela nem inventar confirmação de seleção.
      rejectNext=true
      await checks.first().click()
      await modal.getByText(/Falha simulada ao salvar/).waitFor()
      await waitCount(43)
      assert.equal(await checks.first().locator('input').isChecked(),true)

      await modal.getByRole('button',{name:'Limpar seleção'}).click()
      await waitCount(0)
      await modal.getByRole('button',{name:'Selecionar sem alertas'}).click()
      await waitCount(43)
      await modal.getByRole('button',{name:'Selecionados',exact:true}).click()
      await page.waitForFunction(()=>document.querySelectorAll('.scanner-review-product').length===40&&!document.querySelector('.scanner-review-check input')?.disabled)
      await checks.first().click()
      await waitCount(42)
      await page.waitForFunction(()=>!document.querySelector('.scanner-review-product input')?.disabled)
      assert.equal(await modal.getByRole('checkbox',{name:'Selecionar Produto 1',exact:true}).count(),0)
      assert.deepEqual(pageErrors,[])
      console.log('SHOPVAX_SCANNER_43_SELECTION_PASS',viewport.width,viewport.height)
    }finally{await context.close()}
  }
}finally{await browser.close()}
