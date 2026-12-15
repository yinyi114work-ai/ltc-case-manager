(() => {
  'use strict';

  const DB_NAME = 'LongcareNotesCaseManagerDB';
  const DB_VERSION = 1;
  const STORE = 'workspace';
  const STATE_KEY = 'main';
  const DISCLAIMER_KEY = 'longcareNotes.caseDashboard.disclaimer.v1';
  const NOTION_CONNECTOR = 'https://longcare-notion-connector.yinyi114work.workers.dev';
  const NOTION_SESSION_KEY = 'longcareNotes.notion.session.v1';
  let notionSession = '';
  let notionConnected = false;
  let notionWorkspace = '';
  let notionPageId = '';
  let notionSyncTimer = null;
  let notionSyncing = false;
  let syncBlocked = false;
  let syncMeta = {revision:null,dirty:false,sequence:0};
  const pad = n => String(n).padStart(2, '0');
  const now = new Date();
  const todayISO = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;
  const currentMonth = todayISO.slice(0, 7);

  let state = defaultState();
  let db = null;
  let selectedMonth = currentMonth;
  let visitFilter = 'all';
  let showAllOverdueTodos = false;

  // GA4 only receives anonymous feature-use events. No case names, notes or visit content.
  function cmTrack(name, params={}){
    try{
      if(typeof gtag==='function') gtag('event', name, Object.assign({feature_area:'casework'}, params));
    }catch(e){}
  }

  function defaultState(){
    return {version:3,cases:[],visits:[],todos:[],homeVisits:[],settings:{notificationEnabled:false}};
  }
  function uid(prefix){return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,9)}`;}
  function esc(v=''){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]));}
  function monthLabel(m){if(!m)return '';const [y,mo]=m.split('-').map(Number);return `${y-1911}年${mo}月`;}
  function addMonths(m,n){if(!m)return '';const [y,mo]=m.split('-').map(Number);const d=new Date(y,mo-1+n,1);return `${d.getFullYear()}-${pad(d.getMonth()+1)}`;}
  function monthStart(m){return `${m}-01`;}
  function monthEnd(m){const [y,mo]=m.split('-').map(Number);return `${y}-${pad(mo)}-${pad(new Date(y,mo,0).getDate())}`;}
  function inMonth(date,m){return !!date && date.slice(0,7)===m;}
  function caseActiveDuringMonth(c,m){const start=monthStart(m),end=monthEnd(m);return c.openDate<=end && (!c.closedDate || c.closedDate>=start);}
  function caseActiveAtEnd(c,m){return c.openDate<=monthEnd(m) && (!c.closedDate || c.closedDate>monthEnd(m));}
  function activeNow(c){return c.status!=='closed';}
  function migrateCase(c){
    if(!c||typeof c!=='object')return c;
    c.cms=c.cms||'';c.identity=ltcIdentityLabel(c.identity);c.caseType=c.caseType||'general';c.dischargeDate=c.dischargeDate||'';c.prevPhoneMonth=c.prevPhoneMonth||'';c.intakeStatus=c.intakeStatus||'';c.planStatus=c.planStatus||'';
    c.assessmentDate=c.assessmentDate||'';c.aa01Date=c.aa01Date||'';
    c.respite=c.respite||{startMonth:'',endMonth:'',balance:''};
    c.disability=c.disability||{type:'none',expiryDate:''};
    c.professionalServices=Array.isArray(c.professionalServices)?c.professionalServices:[];
    c.assistiveDevices=Array.isArray(c.assistiveDevices)?c.assistiveDevices:[];
    c.note=c.note||'';c.updatedAt=c.updatedAt||c.createdAt||new Date().toISOString();
    return c;
  }
  function daysUntil(date){if(!date)return null;const a=new Date(todayISO+'T00:00:00'),b=new Date(date+'T00:00:00');return Math.ceil((b-a)/86400000);}
  function caseAlerts(c){
    const out=[];
    if(c.disability?.type==='dated'&&c.disability.expiryDate){const d=daysUntil(c.disability.expiryDate);if(d!==null&&d<=183)out.push({level:d<0?'red':d<=30?'orange':'yellow',text:d<0?`身障證明已逾期 ${Math.abs(d)} 天`:`身障證明 ${d} 天後到期`});}
    if(c.respite?.endMonth){const d=daysUntil(monthEnd(c.respite.endMonth));if(d!==null&&d<=60)out.push({level:d<0?'red':d<=30?'orange':'yellow',text:d<0?'喘息額度區間已到期':`喘息額度區間剩 ${d} 天`});}
    (c.professionalServices||[]).forEach(x=>{if(x.endDate){const d=daysUntil(x.endDate);if(d!==null&&d<=30)out.push({level:d<0?'red':'orange',text:`專業服務${x.code?' '+x.code:''}${d<0?' 已到期':` ${d} 天後到期`}`});}});
    (c.assistiveDevices||[]).forEach(x=>{if(x.approvalExpiry){const d=daysUntil(x.approvalExpiry);if(d!==null&&d<=60)out.push({level:d<0?'red':d<=30?'orange':'yellow',text:`${x.name||x.code||'輔具'}核定函${d<0?'已逾期':`剩 ${d} 天`}`});}});
    return out;
  }
  function getVisit(caseId,m){return state.visits.find(v=>v.caseId===caseId&&v.month===m)||null;}
  function visitsForCase(caseId){return state.visits.filter(v=>v.caseId===caseId);}
  function homeVisitsForDate(date){return (state.homeVisits||[]).filter(v=>v.date===date);}
  function isHomeDue(c,m){return caseActiveDuringMonth(c,m)&&expectedVisitType(c,m)==='home';}
  function activeCasesSortedForVisit(){
    return state.cases.filter(activeNow).sort((a,b)=>{
      const ar=isHomeDue(a,selectedMonth)?0:1,br=isHomeDue(b,selectedMonth)?0:1;
      return ar-br||a.name.localeCompare(b.name,'zh-Hant');
    });
  }
  function latestHomeMonth(c, throughMonth='9999-12'){
    const months=[];
    if(c.prevHomeMonth && c.prevHomeMonth<=throughMonth) months.push(c.prevHomeMonth);
    visitsForCase(c.id).filter(v=>v.type==='home'&&v.done&&v.month<=throughMonth).forEach(v=>months.push(v.month));
    return months.sort().pop()||'';
  }
  function nextHomeMonth(c, beforeMonth=null){
    let through='9999-12';
    if(beforeMonth) through=addMonths(beforeMonth,-1);
    const last=latestHomeMonth(c,through);
    if(last)return addMonths(last,6);
    if(c.caseType==='discharge'&&c.dischargeDate)return addMonths(c.dischargeDate.slice(0,7),4);
    return c.openDate?.slice(0,7)||'';
  }
  function expectedVisitType(c,m){
    const existing=getVisit(c.id,m);
    if(existing?.done) return existing.type;
    const due=nextHomeMonth(c,m);
    return due && m>=due ? 'home':'phone';
  }
  function completion(c,m){const v=getVisit(c.id,m);return !!(v&&v.done);}

  function openDB(){
    return new Promise((resolve,reject)=>{
      const req=indexedDB.open(DB_NAME,DB_VERSION);
      req.onupgradeneeded=()=>{const d=req.result;if(!d.objectStoreNames.contains(STORE))d.createObjectStore(STORE);};
      req.onsuccess=()=>{db=req.result;resolve(db)};
      req.onerror=()=>reject(req.error);
    });
  }
  function dbGet(){return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,'readonly');const r=tx.objectStore(STORE).get(STATE_KEY);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
  function dbPut(){return new Promise((resolve,reject)=>{const tx=db.transaction(STORE,'readwrite');tx.objectStore(STORE).put(state,STATE_KEY);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});}
  async function save(){
    syncMeta.dirty=true;
    syncMeta.sequence++;
    // Persist the unsent marker together with the data in the same IndexedDB transaction.
    state._sync=Object.assign({},syncMeta);
    await dbPut();renderAll();renderNotionStatus();scheduleNotionSync();
  }

  function showDisclaimer(){
    if(localStorage.getItem(DISCLAIMER_KEY)==='accepted')return;
    document.getElementById('cmDisclaimer')?.classList.add('show');
  }
  function hideDisclaimer(){document.getElementById('cmDisclaimer')?.classList.remove('show');}

  function renderStats(){
    const active=state.cases.filter(activeNow).length;
    const opens=state.cases.filter(c=>inMonth(c.openDate,selectedMonth)).length;
    const closes=state.cases.filter(c=>inMonth(c.closedDate,selectedMonth)).length;
    const monthCases=state.cases.filter(c=>caseActiveDuringMonth(c,selectedMonth));
    const done=monthCases.filter(c=>completion(c,selectedMonth)).length;
    const pending=monthCases.length-done;
    const homeDue=monthCases.filter(c=>expectedVisitType(c,selectedMonth)==='home').length;
    document.getElementById('cmStats').innerHTML=`
      <div class="cm-stat"><span>目前在案</span><b>${active}</b><small>案</small></div>
      <div class="cm-stat"><span>${monthLabel(selectedMonth)}新案</span><b>${opens}</b><small>結案 ${closes}｜淨 ${opens-closes>=0?'+':''}${opens-closes}</small></div>
      <div class="cm-stat"><span>本月應家訪</span><b>${homeDue}</b><small>應電訪 ${monthCases.length-homeDue}</small></div>
      <div class="cm-stat ${pending?'attention':''}"><span>尚未完成</span><b>${pending}</b><small>已完成 ${done}｜${monthCases.length?Math.round(done/monthCases.length*100):0}%</small></div>`;
  }

  function renderCaseList(){
    const el=document.getElementById('cmCaseList');
    const q=(document.getElementById('cmCaseSearch')?.value||'').trim().toLowerCase();
    const showClosed=document.getElementById('cmShowClosed')?.checked;
    let list=state.cases.filter(c=>(showClosed||activeNow(c))&&(!q||c.name.toLowerCase().includes(q)));
    const rankCase=c=>{const alerts=caseAlerts(c);if(alerts.some(a=>a.level==='red'))return 0;if(alerts.length)return 1;if(!caseActiveDuringMonth(c,selectedMonth))return activeNow(c)?3:4;return completion(c,selectedMonth)?3:2;};
    list.sort((a,b)=>rankCase(a)-rankCase(b)||a.name.localeCompare(b.name,'zh-Hant'));
    if(!list.length){el.innerHTML='<div class="cm-empty">尚無符合的個案。</div>';return;}
    el.innerHTML=`<div class="cm-table-wrap"><table class="cm-table cm-case-table"><thead><tr><th>個案</th><th>CMS</th><th>收案狀況</th><th>計畫進度</th><th>下次家訪</th><th>提醒</th><th>狀態</th><th>操作</th></tr></thead><tbody>${list.map(c=>{
      const last=latestHomeMonth(c),next=nextHomeMonth(c);
      const alerts=caseAlerts(c), top=alerts[0];
      return `<tr data-case="${c.id}" class="${activeNow(c)?'':'cm-closed'}"><td><button class="cm-case-open" data-action="openCase"><strong>${esc(c.name)}</strong><small>${esc(c.identity||'')} · ${c.caseType==='discharge'?'出備案':c.caseType==='transfer'?'轉案':'一般新案'}</small></button></td><td>${c.cms?`CMS ${esc(c.cms)}`:'—'}</td><td>${esc(c.intakeStatus||'—')}</td><td>${esc(c.planStatus||'—')}</td><td>${next?monthLabel(next):'—'}</td><td>${top?`<span class="cm-alert-chip ${top.level}">${esc(top.text)}</span>${alerts.length>1?` <small>+${alerts.length-1}</small>`:''}`:'<span class="cm-muted">—</span>'}</td><td>${activeNow(c)?'<span class="cm-badge active">在案</span>':`<span class="cm-badge closed">已結案</span>`}</td><td class="cm-actions">${activeNow(c)?`<button class="secondary cm-small-btn" data-action="closeCase">結案</button>`:`<button class="secondary cm-small-btn" data-action="restoreCase">恢復在案</button>`}<button class="cm-link danger" data-action="deleteCase">刪除</button></td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  function renderVisits(){
    const cases=state.cases.filter(c=>caseActiveDuringMonth(c,selectedMonth));
    const rows=cases.map(c=>{
      const v=getVisit(c.id,selectedMonth);
      const expected=expectedVisitType(c,selectedMonth);
      const done=!!v?.done;
      return {c,v,expected,done};
    }).filter(x=>visitFilter==='all'||(visitFilter==='pending'&&!x.done)||(visitFilter==='home'&&x.expected==='home')||(visitFilter==='phone'&&x.expected==='phone')||(visitFilter==='done'&&x.done))
      .sort((a,b)=>{
        // 本月應家訪且未完成最優先，其次其他未完成；已完成自動往後。
        const rank=x=>!x.done&&x.expected==='home'?0:!x.done?1:2;
        return rank(a)-rank(b)||a.c.name.localeCompare(b.c.name,'zh-Hant');
      });
    const total=cases.length,doneCount=cases.filter(c=>completion(c,selectedMonth)).length;
    document.getElementById('cmVisitSummary').innerHTML=`<b>${monthLabel(selectedMonth)}</b>　應訪 <strong>${total}</strong>　已完成 <strong>${doneCount}</strong>　未完成 <strong class="${total-doneCount?'cm-warn-text':''}">${total-doneCount}</strong>　完成率 <strong>${total?Math.round(doneCount/total*100):0}%</strong>`;
    const el=document.getElementById('cmVisitTable');
    if(!rows.length){el.innerHTML='<div class="cm-empty">這個篩選條件下沒有個案。</div>';return;}
    el.innerHTML=`<div class="cm-table-wrap"><table class="cm-table cm-visit-table"><thead><tr><th>個案名</th><th>本月應訪</th><th>家訪</th><th>電訪</th><th>前次家訪</th><th>下次應家訪</th></tr></thead><tbody>${rows.map(({c,v,expected})=>{
      const lastBefore=latestHomeMonth(c,addMonths(selectedMonth,-1));
      const next=nextHomeMonth(c,selectedMonth);
      return `<tr data-case="${c.id}"><td><strong>${esc(c.name)}</strong>${c.status==='closed'?'<div class="cm-small">本月後已結案</div>':''}</td><td><span class="cm-badge ${expected}">${expected==='home'?'應家訪':'應電訪'}</span></td><td class="cm-check-cell"><label class="cm-check-label"><input type="checkbox" data-visit="home" ${v?.done&&v.type==='home'?'checked':''}><span>✓</span></label></td><td class="cm-check-cell"><label class="cm-check-label"><input type="checkbox" data-visit="phone" ${v?.done&&v.type==='phone'?'checked':''}><span>✓</span></label></td><td>${lastBefore?monthLabel(lastBefore):'—'}</td><td>${next?monthLabel(next):'—'}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  function renderTodoStats(){
    const el=document.getElementById('cmTodoStats');if(!el)return;
    const pending=(state.todos||[]).filter(t=>!t.done);
    const overdue=pending.filter(t=>t.date&&t.date<todayISO).length;
    const today=pending.filter(t=>t.date===todayISO).length;
    const upcoming=pending.filter(t=>t.date&&t.date>todayISO).length;
    el.innerHTML=`<div><span>待處理</span><strong>${pending.length}</strong></div><div><span>已逾期</span><strong>${overdue}</strong></div><div><span>今天</span><strong>${today}</strong></div><div><span>之後</span><strong>${upcoming}</strong></div>`;
  }
  function renderTodos(){
    const el=document.getElementById('cmTodoList');
    const list=state.todos.filter(t=>t.date.slice(0,7)===selectedMonth).sort((a,b)=>Number(a.done)-Number(b.done)||a.date.localeCompare(b.date));
    if(!list.length){el.innerHTML='<div class="cm-empty">這個月還沒有待辦事項。</div>';return;}
    const p={high:'重要',normal:'一般',low:'稍後'};
    el.innerHTML=list.map(t=>`<div class="cm-todo ${t.done?'done':''}" data-todo="${t.id}"><label class="cm-todo-check"><input type="checkbox" data-action="toggleTodo" ${t.done?'checked':''}><span></span></label><div class="cm-todo-main"><strong>${esc(t.title)}</strong><div class="cm-small">${esc(t.date)}　<span class="cm-priority ${t.priority}">${p[t.priority]||'一般'}</span>${t.note?`　${esc(t.note)}`:''}</div></div><button class="cm-link danger" data-action="deleteTodo">刪除</button></div>`).join('');
  }

  function calendarCells(m){const [y,mo]=m.split('-').map(Number);const first=new Date(y,mo-1,1);const start=new Date(first);start.setDate(1-first.getDay());return Array.from({length:42},(_,i)=>{const d=new Date(start);d.setDate(start.getDate()+i);return d;});}
  function dateISO(d){return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}
  function renderCalendar(){
    const heads=['日','一','二','三','四','五','六'].map(x=>`<div class="cm-cal-head">${x}</div>`).join('');
    const cells=calendarCells(selectedMonth).map(d=>{
      const iso=dateISO(d),same=iso.slice(0,7)===selectedMonth;
      const todos=state.todos.filter(t=>t.date===iso);
      const homes=homeVisitsForDate(iso).sort((a,b)=>(a.time||'99:99').localeCompare(b.time||'99:99'));
      const events=[
        ...homes.map(v=>{const c=state.cases.find(x=>x.id===v.caseId);return `<button type="button" class="cm-cal-event homevisit" data-homevisit="${v.id}" title="${esc(v.note||'家訪')}">⌂ ${v.time?esc(v.time)+' ':''}${esc(c?.name||'個案')}｜家訪</button>`;}),
        ...todos.map(t=>`<div class="cm-cal-event ${t.done?'done':''}" title="${esc(t.title)}">${t.done?'✓':'•'} ${esc(t.title)}</div>`)
      ];
      const ev=events.slice(0,4).join('');
      return `<div class="cm-cal-day ${same?'':'other'} ${iso===todayISO?'today':''}"><b>${d.getDate()}</b>${ev}${events.length>4?`<small>+${events.length-4}</small>`:''}</div>`;
    }).join('');
    document.getElementById('cmCalendar').innerHTML=`<div class="cm-calendar">${heads}${cells}</div>`;
  }

  function renderReminder(){
    const todayTodos=state.todos.filter(t=>!t.done&&t.date===todayISO);
    const overdue=state.todos.filter(t=>!t.done&&t.date<todayISO);
    const currentCases=state.cases.filter(c=>caseActiveDuringMonth(c,currentMonth));
    const visitPending=currentCases.filter(c=>!completion(c,currentMonth)).length;
    const todayHome=(state.homeVisits||[]).filter(v=>v.date===todayISO);
    const overdueHome=(state.homeVisits||[]).filter(v=>{
      if(v.date>=todayISO)return false;
      const c=state.cases.find(x=>x.id===v.caseId);
      return c&&!completion(c,v.date.slice(0,7));
    });
    const parts=[];
    if(todayTodos.length)parts.push(`今天 ${todayTodos.length} 件待辦`);
    if(todayHome.length)parts.push(`今天 ${todayHome.length} 案家訪`);
    if(overdueHome.length)parts.push(`家訪逾期未完成 ${overdueHome.length} 案`);
    if(overdue.length)parts.push(`逾期 ${overdue.length} 件`);
    if(visitPending)parts.push(`本月尚有 ${visitPending} 案未訪`);
    const el=document.getElementById('cmReminder');
    if(parts.length){el.innerHTML=`<strong>今日提醒：</strong>${parts.join('｜')}`;el.classList.add('show');}else{el.classList.remove('show');}
  }

  function renderAll(){
    document.getElementById('cmMonth').value=selectedMonth;
    renderStats();renderCaseList();renderVisits();renderTodos();renderCalendar();renderReminder();
  renderTodoStats();}


  function downloadCaseTemplate(){
    if(typeof XLSX==='undefined') return alert('Excel 元件尚未載入，請確認網路連線後重新整理頁面。');
    const ws=XLSX.utils.aoa_to_sheet([
      ['個案姓名','開案日期','前次家訪月份'],
      ['王小明','2026-08-01','2026-02']
    ]);
    ws['!cols']=[{wch:18},{wch:16},{wch:18}];
    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'個案名單');
    XLSX.writeFile(wb,'個管工作台_個案名單範本.xlsx');
    cmTrack('excel_template_downloaded');
  }

  function normalizeExcelDate(v,monthOnly=false){
    if(v===null||v===undefined||v==='') return '';
    if(v instanceof Date&&!isNaN(v)){
      return monthOnly?`${v.getFullYear()}-${pad(v.getMonth()+1)}`:dateISO(v);
    }
    if(typeof v==='number'&&typeof XLSX!=='undefined'){
      const p=XLSX.SSF.parse_date_code(v);
      if(p) return monthOnly?`${p.y}-${pad(p.m)}`:`${p.y}-${pad(p.m)}-${pad(p.d)}`;
    }
    const s=String(v).trim().replace(/[./]/g,'-');
    const m=s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
    if(!m) return '';
    return monthOnly?`${m[1]}-${pad(m[2])}`:`${m[1]}-${pad(m[2])}-${pad(m[3]||1)}`;
  }

  async function previewExcelImport(file){
    if(typeof XLSX==='undefined') return alert('Excel 元件尚未載入，請確認網路連線後重新整理頁面。');
    try{
      const wb=XLSX.read(await file.arrayBuffer(),{type:'array',cellDates:true});
      const ws=wb.Sheets[wb.SheetNames[0]];
      const rows=XLSX.utils.sheet_to_json(ws,{defval:''});
      const ok=[],errors=[],dupes=[];
      rows.forEach((r,i)=>{
        const name=String(r['個案姓名']||'').trim();
        const openDate=normalizeExcelDate(r['開案日期']);
        const prevHomeMonth=normalizeExcelDate(r['前次家訪月份'],true);
        if(!name){errors.push(`第 ${i+2} 列：缺少個案姓名`);return;}
        if(!openDate){errors.push(`第 ${i+2} 列：開案日期格式錯誤`);return;}
        if(r['前次家訪月份']&&!prevHomeMonth){errors.push(`第 ${i+2} 列：前次家訪月份格式錯誤`);return;}
        if(state.cases.some(c=>activeNow(c)&&c.name.trim()===name)){dupes.push(name);return;}
        ok.push({name,openDate,prevHomeMonth});
      });
      window.cmPendingExcel=ok;
      document.getElementById('cmExcelPreview').innerHTML=`
        <div class="cm-import-summary">
          <div><b>${rows.length}</b><span>讀取筆數</span></div>
          <div><b>${ok.length}</b><span>可匯入</span></div>
          <div><b>${dupes.length}</b><span>疑似重複</span></div>
          <div><b>${errors.length}</b><span>格式錯誤</span></div>
        </div>
        ${dupes.length?`<div class="cm-small">疑似重複：${dupes.slice(0,10).map(esc).join('、')}${dupes.length>10?'…':''}</div>`:''}
        ${errors.length?`<div class="cm-import-errors">${errors.slice(0,10).map(esc).join('<br>')}${errors.length>10?'<br>…':''}</div>`:''}
        <div class="cm-modal-actions">
          <button id="cmCancelExcel" class="secondary" type="button">取消</button>
          <button id="cmConfirmExcel" class="primary" type="button" ${ok.length?'':'disabled'}>確認匯入 ${ok.length} 筆</button>
        </div>`;
      document.getElementById('cmExcelModal').classList.add('show');
      document.getElementById('cmCancelExcel').onclick=()=>document.getElementById('cmExcelModal').classList.remove('show');
      document.getElementById('cmConfirmExcel').onclick=confirmExcelImport;
    }catch(e){
      console.error(e);
      alert('無法讀取 Excel。請使用工作台下載的範本，並確認檔案為 .xlsx 格式。');
    }
  }

  async function confirmExcelImport(){
    const items=window.cmPendingExcel||[];
    items.forEach(x=>state.cases.push({
      id:uid('case'),name:x.name,openDate:x.openDate,prevHomeMonth:x.prevHomeMonth,
      status:'active',closedDate:'',closeReason:'',createdAt:new Date().toISOString()
    }));
    cmTrack('excel_cases_imported',{import_count:items.length});
    document.getElementById('cmExcelModal').classList.remove('show');
    document.getElementById('cmExcelFile').value='';
    window.cmPendingExcel=[];
    await save();
  }

  function openHomeVisitForm(existing=null){
    const cases=activeCasesSortedForVisit();
    const select=document.getElementById('cmHomeVisitCase');
    select.innerHTML=cases.map(c=>`<option value="${c.id}">${esc(c.name)}${isHomeDue(c,selectedMonth)?'｜本月應訪':''}</option>`).join('');
    document.getElementById('cmHomeVisitId').value=existing?.id||'';
    if(existing) select.value=existing.caseId;
    document.getElementById('cmHomeVisitDate').value=existing?.date||todayISO;
    document.getElementById('cmHomeVisitTime').value=existing?.time||'';
    document.getElementById('cmHomeVisitNote').value=existing?.note||'';
    document.getElementById('cmHomeVisitDelete').style.display=existing?'':'none';
    document.getElementById('cmHomeVisitModal').classList.add('show');
  }

  async function saveHomeVisit(){
    const id=document.getElementById('cmHomeVisitId').value;
    const caseId=document.getElementById('cmHomeVisitCase').value;
    const date=document.getElementById('cmHomeVisitDate').value;
    const time=document.getElementById('cmHomeVisitTime').value;
    const note=document.getElementById('cmHomeVisitNote').value.trim();
    if(!caseId||!date) return alert('請選擇個案與家訪日期。');
    if(id){
      const item=(state.homeVisits||[]).find(x=>x.id===id);
      if(item) Object.assign(item,{caseId,date,time,note});
      cmTrack('home_visit_schedule_edited');
    }else{
      state.homeVisits.push({id:uid('homevisit'),caseId,date,time,note,createdAt:new Date().toISOString()});
      cmTrack('home_visit_scheduled');
    }
    document.getElementById('cmHomeVisitModal').classList.remove('show');
    await save();
  }

  async function deleteHomeVisit(id){
    if(!confirm('確定取消這筆家訪安排嗎？')) return;
    state.homeVisits=state.homeVisits.filter(x=>x.id!==id);
    cmTrack('home_visit_schedule_cancelled');
    document.getElementById('cmHomeVisitModal').classList.remove('show');
    await save();
  }

  async function addCase(){
    const name=document.getElementById('cmCaseName').value.trim();
    const openDate=document.getElementById('cmOpenDate').value;
    const prevHomeMonth=document.getElementById('cmPrevHomeMonth').value;
    if(!name||!openDate)return alert('請至少填寫個案名與開案日期。');
    state.cases.push(migrateCase({
      id:uid('case'),name,cms:document.getElementById('cmCaseCms').value,
      identity:document.getElementById('cmCaseIdentity').value,
      caseType:document.getElementById('cmCaseType').value,
      dischargeDate:document.getElementById('cmDischargeDate').value,
      prevPhoneMonth:document.getElementById('cmPrevPhoneMonth').value,
      openDate,prevHomeMonth,
      intakeStatus:document.getElementById('cmCaseIntake').value.trim(),
      planStatus:document.getElementById('cmCasePlan').value.trim(),
      assessmentDate:document.getElementById('cmCaseAssessment').value,
      aa01Date:document.getElementById('cmCaseAA01').value,
      respite:{
        startMonth:document.getElementById('cmCaseRespiteStart').value,
        endMonth:document.getElementById('cmCaseRespiteEnd').value,
        balance:document.getElementById('cmCaseRespiteBalance').value
      },
      disability:{
        type:document.getElementById('cmCaseDisabilityType').value,
        expiryDate:document.getElementById('cmCaseDisabilityExpiry').value
      },
      note:document.getElementById('cmCaseNote').value.trim(),
      status:'active',closedDate:'',closeReason:'',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
    }));cmTrack('case_added');
    ['cmCaseName','cmPrevHomeMonth','cmCaseIntake','cmCasePlan','cmCaseAssessment','cmCaseAA01','cmCaseRespiteStart','cmCaseRespiteEnd','cmCaseRespiteBalance','cmCaseDisabilityExpiry','cmCaseNote'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
    document.getElementById('cmCaseCms').value='';document.getElementById('cmCaseIdentity').value='';document.getElementById('cmCaseDisabilityType').value='none';
    await save();
  }
  let editingCaseId='';
  function openCaseDetail(c){
    editingCaseId=c.id;migrateCase(c);
    document.getElementById('cmCaseDetailTitle').textContent=c.name;
    document.getElementById('cmCaseDetailMeta').innerHTML=`${c.cms?`<span>CMS ${esc(c.cms)}</span>`:''}<span>${activeNow(c)?'在案':'已結案'}</span><span>開案 ${esc(c.openDate||'—')}</span>`;
    const map={cmEditName:c.name,cmEditCms:c.cms,cmEditIdentity:c.identity,cmEditCaseType:c.caseType,cmEditOpenDate:c.openDate,cmEditDischargeDate:c.dischargeDate,cmEditPrevHomeMonth:c.prevHomeMonth,cmEditPrevPhoneMonth:c.prevPhoneMonth,cmEditIntake:c.intakeStatus,cmEditPlan:c.planStatus,cmEditAssessment:c.assessmentDate,cmEditAA01:c.aa01Date,cmEditRespiteStart:c.respite.startMonth,cmEditRespiteEnd:c.respite.endMonth,cmEditRespiteBalance:c.respite.balance,cmEditDisabilityType:c.disability.type,cmEditDisabilityExpiry:c.disability.expiryDate,cmEditCaseNote:c.note};
    Object.entries(map).forEach(([id,v])=>{const el=document.getElementById(id);if(el)el.value=v??'';});
    document.getElementById('cmEditDischargeWrap').hidden=c.caseType!=='discharge';
    renderCaseDetailLists(c);renderCaseAlerts(c);document.getElementById('cmCaseDetailModal').classList.add('show');
  }
  function renderCaseAlerts(c){const a=caseAlerts(c),el=document.getElementById('cmCaseAlerts');el.innerHTML=a.length?a.map(x=>`<span class="cm-alert-chip ${x.level}">${esc(x.text)}</span>`).join(''):'<span class="cm-ok-note">目前沒有由期限產生的提醒</span>';}
  function renderCaseDetailLists(c){
    document.getElementById('cmProfessionalList').innerHTML=(c.professionalServices||[]).length?(c.professionalServices||[]).map((x,i)=>`<div class="cm-repeat-row"><div><strong>${esc(x.code||'專業服務')}</strong><span>${esc(x.goal||'未填目標')}</span><small>${esc(x.startDate||'—')} ～ ${esc(x.endDate||'—')}</small></div><button class="cm-link danger" data-pro-delete="${i}" type="button">刪除</button></div>`).join(''):'<div class="cm-empty-mini">尚無專業服務紀錄</div>';
    document.getElementById('cmAssistiveList').innerHTML=(c.assistiveDevices||[]).length?(c.assistiveDevices||[]).map((x,i)=>`<div class="cm-repeat-row"><div><strong>${esc(x.code||'')}${x.code?'｜':''}${esc(x.name||'輔具')}</strong><span>${x.useYears?`最低使用年限 ${esc(x.useYears)} 年`:'使用年限待依碼別帶入'}</span><small>核定 ${esc(x.approvalDate||'—')}｜效期 ${esc(x.approvalExpiry||'—')}</small></div><button class="cm-link danger" data-aid-delete="${i}" type="button">刪除</button></div>`).join(''):'<div class="cm-empty-mini">尚無輔具紀錄</div>';
  }
  async function saveCaseDetail(){
    const c=state.cases.find(x=>x.id===editingCaseId);if(!c)return;
    c.name=document.getElementById('cmEditName').value.trim()||c.name;c.cms=document.getElementById('cmEditCms').value;c.identity=document.getElementById('cmEditIdentity').value;c.caseType=document.getElementById('cmEditCaseType').value;c.openDate=document.getElementById('cmEditOpenDate').value;c.dischargeDate=document.getElementById('cmEditDischargeDate').value;c.prevHomeMonth=document.getElementById('cmEditPrevHomeMonth').value;c.prevPhoneMonth=document.getElementById('cmEditPrevPhoneMonth').value;c.intakeStatus=document.getElementById('cmEditIntake').value.trim();c.planStatus=document.getElementById('cmEditPlan').value.trim();c.assessmentDate=document.getElementById('cmEditAssessment').value;c.aa01Date=document.getElementById('cmEditAA01').value;c.respite={startMonth:document.getElementById('cmEditRespiteStart').value,endMonth:document.getElementById('cmEditRespiteEnd').value,balance:document.getElementById('cmEditRespiteBalance').value};c.disability={type:document.getElementById('cmEditDisabilityType').value,expiryDate:document.getElementById('cmEditDisabilityExpiry').value};c.note=document.getElementById('cmEditCaseNote').value.trim();c.updatedAt=new Date().toISOString();
    document.getElementById('cmCaseDetailModal').classList.remove('show');await save();
  }
  function addProfessional(){const c=state.cases.find(x=>x.id===editingCaseId);if(!c)return;const code=prompt('專業服務碼別／類型（可留空）')||'';const goal=prompt('服務目標（建議填寫，方便辨識是否曾做過類似服務）');if(goal===null)return;const startDate=prompt('開始日期 YYYY-MM-DD（可留空）')||'';const endDate=prompt('預計結束／期限 YYYY-MM-DD（可留空）')||'';c.professionalServices.push({id:uid('pro'),code,goal,startDate,endDate,status:'active',createdAt:new Date().toISOString()});renderCaseDetailLists(c);}
  function addAssistive(){const c=state.cases.find(x=>x.id===editingCaseId);if(!c)return;const code=prompt('輔具碼別（例：EA01，可留空）')||'';const name=prompt('輔具品項');if(!name)return;const approvalDate=prompt('核定／公文日期 YYYY-MM-DD（可留空）')||'';let approvalExpiry='';if(approvalDate){const d=new Date(approvalDate+'T00:00:00');d.setMonth(d.getMonth()+6);approvalExpiry=`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}c.assistiveDevices.push({id:uid('aid'),code,name,approvalDate,approvalExpiry,useYears:'',acquiredDate:'',createdAt:new Date().toISOString()});renderCaseDetailLists(c);renderCaseAlerts(c);}
  async function closeCase(c){
    document.getElementById('cmCloseCaseName').textContent=c.name;
    document.getElementById('cmCloseDate').value=todayISO;
    document.getElementById('cmCloseReason').value='';
    document.getElementById('cmCloseConfirm').dataset.case=c.id;
    document.getElementById('cmCloseModal').classList.add('show');
  }
  async function confirmClose(){
    const id=document.getElementById('cmCloseConfirm').dataset.case;
    const c=state.cases.find(x=>x.id===id);if(!c)return;
    const date=document.getElementById('cmCloseDate').value;if(!date)return alert('請填寫結案日期。');
    c.status='closed';c.closedDate=date;c.closeReason=document.getElementById('cmCloseReason').value;cmTrack('case_closed');
    document.getElementById('cmCloseModal').classList.remove('show');await save();
  }
  async function setVisit(caseId,type,checked){
    state.visits=state.visits.filter(v=>!(v.caseId===caseId&&v.month===selectedMonth));
    if(checked){state.visits.push({id:uid('visit'),caseId,month:selectedMonth,type,done:true,updatedAt:new Date().toISOString()});cmTrack(type==='home'?'home_visit_completed':'phone_visit_completed');}
    await save();
  }
  async function addTodo(){
    const title=document.getElementById('cmTodoTitle').value.trim();if(!title)return alert('請輸入待辦事項。');
    state.todos.push({id:uid('todo'),title,date:document.getElementById('cmTodoDate').value||todayISO,priority:document.getElementById('cmTodoPriority').value,note:document.getElementById('cmTodoNote').value.trim(),done:false});cmTrack('todo_added');
    document.getElementById('cmTodoTitle').value='';document.getElementById('cmTodoNote').value='';await save();
  }

  function exportBackup(){
    cmTrack('backup_exported');
    const payload={app:'Longcare.Notes 個管工作台',exportedAt:new Date().toISOString(),schemaVersion:1,data:state};
    const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`LongcareNotes_個管工作台備份_${todayISO}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  async function importBackup(file){
    try{const raw=JSON.parse(await file.text());const incoming=raw?.data||raw;if(!incoming||!Array.isArray(incoming.cases)||!Array.isArray(incoming.visits)||!Array.isArray(incoming.todos))throw new Error('format');if(!Array.isArray(incoming.homeVisits))incoming.homeVisits=[];if(!confirm('匯入會以備份檔內容取代目前工作台資料，確定要繼續嗎？'))return;state=Object.assign(defaultState(),incoming);cmTrack('backup_imported');await save();alert('資料已成功匯入。');}catch(e){alert('無法匯入：備份檔格式不正確。');}
  }
  async function clearData(){if(!confirm('這會清除目前瀏覽器中的所有個管工作台資料。建議先匯出備份。確定清除嗎？'))return;if(!confirm('再次確認：清除後若沒有備份將無法復原。'))return;state=defaultState();await save();}

  async function enableNotifications(){
    if(!('Notification'in window))return alert('此瀏覽器不支援系統通知，仍可使用工作台內的提醒。');
    const p=await Notification.requestPermission();state.settings.notificationEnabled=p==='granted';await save();if(p==='granted'){new Notification('Longcare.Notes 個管工作台',{body:'提醒已開啟。開啟工作台時會檢查今日待辦。'});}else alert('未取得通知權限，工作台內提醒仍會正常顯示。');
  }
  function maybeNotify(){
    if(!state.settings.notificationEnabled||!('Notification'in window)||Notification.permission!=='granted')return;
    const due=state.todos.filter(t=>!t.done&&t.date<=todayISO);if(!due.length)return;
    const key=`cmNotify_${todayISO}`;if(sessionStorage.getItem(key))return;sessionStorage.setItem(key,'1');new Notification('Longcare.Notes 今日提醒',{body:`你有 ${due.length} 件今日或逾期待辦。`});
  }

  function notionHeaders(){
    return notionSession ? {'Authorization':`Bearer ${notionSession}`,'Content-Type':'application/json'} : {'Content-Type':'application/json'};
  }
  function setNotionMessage(message='',error=false){
    const el=document.getElementById('cmNotionMessage');if(!el)return;
    el.textContent=message;el.classList.toggle('show',!!message);el.classList.toggle('error',!!error);
  }
  function renderNotionStatus(syncing=false){
    const status=document.getElementById('cmNotionStatus'),connect=document.getElementById('cmNotionConnect'),sync=document.getElementById('cmNotionSync'),disconnect=document.getElementById('cmNotionDisconnect'),detail=document.getElementById('cmNotionDetail'),open=document.getElementById('cmNotionOpen');
    if(!status)return;
    status.className='cm-notion-status'+(syncing?' syncing':notionConnected?' connected':'');
    status.textContent=syncing?'同步中…':notionConnected?(syncMeta.dirty?'待同步':syncMeta.revision?'已存入 Notion':'已連結'):'尚未連結';
    connect.hidden=notionConnected;sync.hidden=!notionConnected;disconnect.hidden=!notionConnected;
    if(open){open.hidden=!notionConnected||!notionPageId;if(notionPageId)open.href=`https://www.notion.so/${notionPageId.replace(/-/g,'')}`;}
    if(detail)detail.textContent=notionConnected?`${notionWorkspace?`已連結「${notionWorkspace}」。`: 'Notion 已連結。'}${syncMeta.dirty?'資料已留在本機，正在等待同步。':syncMeta.revision?'工作台資料已同步，可在 Notion 表格閱讀。':'尚未建立同步資料。'}`:'連結後，工作台會透過長照研究室 Connector 將資料同步到你授權的 Notion 工作空間。';
  }
  function updateSyncDiagnostic(text){
  const el=document.getElementById('cmDiagSync');
  if(el)el.textContent='同步寫入：'+text;
}
function updateNotionDiagnostics(apiText){
  const raw=(location.search||'')+' '+(location.hash||'');
  const stored=localStorage.getItem(NOTION_SESSION_KEY)||'';
  const a=document.getElementById('cmDiagUrl'),b=document.getElementById('cmDiagLocal'),c=document.getElementById('cmDiagApi');
  if(a)a.textContent='OAuth session（目前網址）：'+(/notion_session=/.test(raw)?'已收到':'網址已清理／目前沒有');
  if(b)b.textContent='本機 session：'+(stored?'已儲存（'+stored.length+' 字元）':'未儲存');
  if(c&&apiText)c.textContent='Connector status：'+apiText;
}
function captureNotionSession(){
    const query=new URLSearchParams(location.search);
    const rawHash=location.hash.replace(/^#/,'');
    const hashParams=new URLSearchParams(rawHash.includes('=')?rawHash:'');
    const sid=query.get('notion_session')||hashParams.get('notion_session')||'';
    if(!sid){
      notionSession=localStorage.getItem(NOTION_SESSION_KEY)||'';
      return !!notionSession;
    }
    localStorage.setItem(NOTION_SESSION_KEY,sid);
    notionSession=sid;
    query.delete('notion_session');
    hashParams.delete('notion_session');
    const cleanQuery=query.toString();
    history.replaceState(null,'',location.pathname+(cleanQuery?`?${cleanQuery}`:'')+'#casework');
    return true;
  }
  async function checkNotionStatus(){
    notionSession=localStorage.getItem(NOTION_SESSION_KEY)||'';
    if(!notionSession){notionConnected=false;renderNotionStatus();updateNotionDiagnostics('未送出（本機沒有 session）');return false;}
    try{
      const r=await fetch(`${NOTION_CONNECTOR}/api/notion/status`,{headers:notionHeaders(),credentials:'omit'});
      const data=await r.json();
      notionConnected=!!data.connected;notionWorkspace=data.workspaceName||data.workspace_name||'';
      renderNotionStatus();
      updateNotionDiagnostics('HTTP '+r.status+' / connected='+String(!!data.connected));
      if(!notionConnected&&notionSession)setNotionMessage('已收到 Notion 授權資訊，但 Connector 尚未確認連線；請重新整理一次。',true);
      return notionConnected;
    }catch(e){notionConnected=false;renderNotionStatus();updateNotionDiagnostics('API 錯誤：'+(e?.message||String(e)));setNotionMessage('目前無法確認 Notion 連線狀態，本機資料仍可正常使用。',true);return false;}
  }
  function connectNotion(){
    const returnTo=encodeURIComponent(location.origin+location.pathname+'#casework');
    location.href=`${NOTION_CONNECTOR}/auth/notion/start?return_to=${returnTo}`;
  }
  function remoteStateFrom(data){
    const candidate=data?.state?.data||data?.state||data?.data?.data||data?.data||null;
    return candidate&&Array.isArray(candidate.cases)&&Array.isArray(candidate.visits)&&Array.isArray(candidate.todos)?candidate:null;
  }
  function sameSyncData(local,remote){
    const normalize=value=>{
      if(Array.isArray(value))return value.map(normalize);
      if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])]));
      return value;
    };
    return ['cases','visits','todos','homeVisits','settings'].every(key=>
      JSON.stringify(normalize(local[key]??(key==='settings'?{}:[])))===
      JSON.stringify(normalize(remote[key]??(key==='settings'?{}:[]))));
  }
  async function pullNotionState(){
    if(!notionConnected)return false;
    try{
      renderNotionStatus(true);setNotionMessage('正在讀取 Notion 同步資料…');
      const r=await fetch(`${NOTION_CONNECTOR}/api/notion/state`,{headers:notionHeaders(),credentials:'omit'});
      const data=await r.json();if(!r.ok)throw new Error(data?.error||`HTTP ${r.status}`);
      notionPageId=data.pageId||'';
      const remote=remoteStateFrom(data);
      if(data.exists&&(!remote||!Array.isArray(remote.homeVisits)))throw new Error('雲端資料不完整');
      const hasLocalData=state.cases.length||state.visits.length||state.todos.length||(state.homeVisits||[]).length;
      if(data.exists&&hasLocalData&&remote&&sameSyncData(state,remote)){
        const legacy=String(data.revision||'').startsWith('legacy-');
        syncMeta.revision=data.revision;
        syncMeta.dirty=legacy;
        state._sync=Object.assign({},syncMeta);
        await dbPut();
        syncBlocked=false;
        renderNotionStatus();
        setNotionMessage(legacy?'舊版 Notion 資料與本機一致，正在建立表格。':'已確認 Notion 與本機資料一致。');
        if(legacy)scheduleNotionSync();
        return true;
      }
      if(syncMeta.dirty){
        if((syncMeta.revision??null)===(data.revision??null)){
          renderNotionStatus();setNotionMessage('本機有尚未同步的變更，正在重試。');scheduleNotionSync();return true;
        }
        setNotionMessage('Notion 已有其他變更，本機資料仍保留。請先匯出備份並檢查差異。',true);
        renderNotionStatus();syncBlocked=true;return false;
      }
      if(data.exists&&hasLocalData&&syncMeta.revision!==data.revision){
        setNotionMessage('本機與 Notion 都有資料，已暫停自動覆蓋。請先匯出本機備份再處理差異。',true);renderNotionStatus();return false;
      }
      if(remote&&data.exists){
        state=Object.assign(defaultState(),remote);
        state.cases=state.cases.map(migrateCase);
        syncMeta={revision:data.revision,dirty:String(data.revision||'').startsWith('legacy-'),sequence:syncMeta.sequence};state._sync=Object.assign({},syncMeta);
        await dbPut();renderAll();setNotionMessage('已從 Notion 載入工作台資料。');
      }else if(hasLocalData){
        syncMeta.revision=data.revision??null;syncMeta.dirty=true;state._sync=Object.assign({},syncMeta);await dbPut();
        await pushNotionState(true);
      }else{syncMeta.revision=data.revision??null;}
      renderNotionStatus();return true;
    }catch(e){console.error(e);renderNotionStatus();setNotionMessage('讀取 Notion 資料失敗，本機資料未受影響。',true);return false;}
  }
  async function pushNotionState(silent=false){
    if(!notionSession){updateSyncDiagnostic('未送出（本機沒有 session）');if(!silent)setNotionMessage('尚未連結 Notion。',true);return false;}
    if(notionSyncing)return false;
    notionSyncing=true;
    renderNotionStatus(true);
    updateSyncDiagnostic('送出中…');
    try{
      const sequence=syncMeta.sequence;
      const payload={state:state,baseRevision:syncMeta.revision};
      const r=await fetch(`${NOTION_CONNECTOR}/api/notion/state`,{method:'PUT',headers:notionHeaders(),body:JSON.stringify(payload),credentials:'omit'});
      const raw=await r.text();
      let data={};
      try{data=raw?JSON.parse(raw):{};}catch{data={message:raw||'非 JSON 回應'};}
      if(!r.ok){
        const detail=data.message||data.error||`HTTP ${r.status}`;
        updateSyncDiagnostic(`HTTP ${r.status} / ${detail}`);
        if(r.status===409||r.status===401)syncBlocked=true;
        throw new Error(detail);
      }
      syncBlocked=false;
      if(!data.revision)throw new Error('Connector 沒有回傳修訂版，無法確認資料完整寫入');
      notionPageId=data.pageId||notionPageId;
      syncMeta.revision=data.revision;
      syncMeta.dirty=syncMeta.sequence!==sequence;
      state._sync=Object.assign({},syncMeta);await dbPut();
      const syncedAt=data.savedAt||new Date().toISOString();
      if(typeof NOTION_LAST_SYNC_KEY!=='undefined'){
        localStorage.setItem(NOTION_LAST_SYNC_KEY,syncedAt);
      }
      updateSyncDiagnostic(`HTTP ${r.status} / 寫入成功`);
      renderNotionStatus();
      if(!silent||!syncMeta.dirty)setNotionMessage(syncMeta.dirty?'新變更仍在等待同步。':'資料已存入 Notion，表格可供閱讀。');
      return true;
    }catch(e){
      renderNotionStatus();
      if(!/HTTP \d+/.test(document.getElementById('cmDiagSync')?.textContent||''))updateSyncDiagnostic('網路/API 錯誤：'+(e?.message||String(e)));
      setNotionMessage('同步失敗；資料已保留在本機，可稍後按「立即同步」。'+(e?.message||''),true);
      return false;
    }finally{
      notionSyncing=false;
      renderNotionStatus();
      if(syncMeta.dirty&&notionConnected&&!syncBlocked)scheduleNotionSync(30000);
    }
  }

  function scheduleNotionSync(delay=1500){
    if(!notionConnected||!syncMeta.dirty||syncBlocked)return;
    clearTimeout(notionSyncTimer);notionSyncTimer=setTimeout(()=>pushNotionState(true),delay);
  }
  async function disconnectNotion(){
    if(!confirm('確定中斷這台裝置與 Notion 的連結嗎？本機資料不會被刪除。'))return;
    try{await fetch(`${NOTION_CONNECTOR}/api/notion/disconnect`,{method:'POST',headers:notionHeaders(),credentials:'omit'});}catch(e){}
    localStorage.removeItem(NOTION_SESSION_KEY);notionSession='';notionConnected=false;notionWorkspace='';notionPageId='';syncMeta.revision=null;renderNotionStatus();setNotionMessage('已中斷 Notion 連結；目前改回本機模式。');
  }


  function showDisclaimer(){
    if(localStorage.getItem(DISCLAIMER_KEY)==='accepted')return;
    document.getElementById('cmDisclaimer')?.classList.add('show');
  }
  function hideDisclaimer(){document.getElementById('cmDisclaimer')?.classList.remove('show');}

  function renderStats(){
    const active=state.cases.filter(activeNow).length;
    const opens=state.cases.filter(c=>inMonth(c.openDate,selectedMonth)).length;
    const closes=state.cases.filter(c=>inMonth(c.closedDate,selectedMonth)).length;
    const monthCases=state.cases.filter(c=>caseActiveDuringMonth(c,selectedMonth));
    const done=monthCases.filter(c=>completion(c,selectedMonth)).length;
    const pending=monthCases.length-done;
    const homeDue=monthCases.filter(c=>expectedVisitType(c,selectedMonth)==='home').length;
    document.getElementById('cmStats').innerHTML=`
      <div class="cm-stat"><span>目前在案</span><b>${active}</b><small>案</small></div>
      <div class="cm-stat"><span>${monthLabel(selectedMonth)}新案</span><b>${opens}</b><small>結案 ${closes}｜淨 ${opens-closes>=0?'+':''}${opens-closes}</small></div>
      <div class="cm-stat"><span>本月應家訪</span><b>${homeDue}</b><small>應電訪 ${monthCases.length-homeDue}</small></div>
      <div class="cm-stat ${pending?'attention':''}"><span>尚未完成</span><b>${pending}</b><small>已完成 ${done}｜${monthCases.length?Math.round(done/monthCases.length*100):0}%</small></div>`;
  }

  function renderCaseList(){
    const el=document.getElementById('cmCaseList');
    const q=(document.getElementById('cmCaseSearch')?.value||'').trim().toLowerCase();
    const showClosed=document.getElementById('cmShowClosed')?.checked;
    let list=state.cases.filter(c=>(showClosed||activeNow(c))&&(!q||c.name.toLowerCase().includes(q)));
    // 個案名單排序：本月應家訪且尚未完成 → 其他尚未完成 → 已完成 → 已結案。
    // 「本月應訪」在這裡專指依家訪週期，本月應安排家訪的個案。
    const rankCase=c=>{
      if(!caseActiveDuringMonth(c,selectedMonth)) return activeNow(c)?3:4;
      const done=completion(c,selectedMonth);
      const homeDue=expectedVisitType(c,selectedMonth)==='home';
      if(homeDue&&!done) return 0;
      if(!done) return 1;
      return 2;
    };
    list.sort((a,b)=>rankCase(a)-rankCase(b)||a.name.localeCompare(b.name,'zh-Hant'));
    if(!list.length){el.innerHTML='<div class="cm-empty">尚無符合的個案。</div>';return;}
    el.innerHTML=`<div class="cm-table-wrap"><table class="cm-table"><thead><tr><th>個案名</th><th>開案日</th><th>前次家訪</th><th>下次應家訪</th><th>狀態</th><th>操作</th></tr></thead><tbody>${list.map(c=>{
      const last=latestHomeMonth(c);
      const next=last?addMonths(last,6):(c.openDate?.slice(0,7)||'');
      const activeInMonth=caseActiveDuringMonth(c,selectedMonth);
      const homeDue=activeInMonth&&expectedVisitType(c,selectedMonth)==='home';
      const done=activeInMonth&&completion(c,selectedMonth);
      const dueBadge=homeDue?` <span class="cm-badge home">本月應訪${done?'・已完成':''}</span>`:'';
      return `<tr data-case="${c.id}" class="${activeNow(c)?'':'cm-closed'}"><td><strong>${esc(c.name)}</strong>${dueBadge}</td><td>${esc(c.openDate)}</td><td>${last?monthLabel(last):'—'}</td><td>${next?monthLabel(next):'—'}</td><td>${activeNow(c)?'<span class="cm-badge active">在案</span>':`<span class="cm-badge closed">已結案</span><div class="cm-small">${esc(c.closedDate||'')}</div>`}</td><td class="cm-actions">${activeNow(c)?`<button class="secondary cm-small-btn" data-action="closeCase">結案</button>`:`<button class="secondary cm-small-btn" data-action="restoreCase">恢復在案</button>`}<button class="cm-link danger" data-action="deleteCase">刪除</button></td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  function renderVisits(){
    const cases=state.cases.filter(c=>caseActiveDuringMonth(c,selectedMonth));
    const rows=cases.map(c=>{
      const v=getVisit(c.id,selectedMonth);
      const expected=expectedVisitType(c,selectedMonth);
      const done=!!v?.done;
      return {c,v,expected,done};
    }).filter(x=>visitFilter==='all'||(visitFilter==='pending'&&!x.done)||(visitFilter==='home'&&x.expected==='home')||(visitFilter==='phone'&&x.expected==='phone')||(visitFilter==='done'&&x.done))
      .sort((a,b)=>{
        // 本月應家訪且未完成最優先，其次其他未完成；已完成自動往後。
        const rank=x=>!x.done&&x.expected==='home'?0:!x.done?1:2;
        return rank(a)-rank(b)||a.c.name.localeCompare(b.c.name,'zh-Hant');
      });
    const total=cases.length,doneCount=cases.filter(c=>completion(c,selectedMonth)).length;
    document.getElementById('cmVisitSummary').innerHTML=`<b>${monthLabel(selectedMonth)}</b>　應訪 <strong>${total}</strong>　已完成 <strong>${doneCount}</strong>　未完成 <strong class="${total-doneCount?'cm-warn-text':''}">${total-doneCount}</strong>　完成率 <strong>${total?Math.round(doneCount/total*100):0}%</strong>`;
    const el=document.getElementById('cmVisitTable');
    if(!rows.length){el.innerHTML='<div class="cm-empty">這個篩選條件下沒有個案。</div>';return;}
    el.innerHTML=`<div class="cm-table-wrap"><table class="cm-table cm-visit-table"><thead><tr><th>個案名</th><th>本月應訪</th><th>家訪</th><th>電訪</th><th>前次家訪</th><th>下次應家訪</th></tr></thead><tbody>${rows.map(({c,v,expected})=>{
      const lastBefore=latestHomeMonth(c,addMonths(selectedMonth,-1));
      const next=nextHomeMonth(c,selectedMonth);
      return `<tr data-case="${c.id}"><td><strong>${esc(c.name)}</strong>${c.status==='closed'?'<div class="cm-small">本月後已結案</div>':''}</td><td><span class="cm-badge ${expected}">${expected==='home'?'應家訪':'應電訪'}</span></td><td class="cm-check-cell"><label class="cm-check-label"><input type="checkbox" data-visit="home" ${v?.done&&v.type==='home'?'checked':''}><span>✓</span></label></td><td class="cm-check-cell"><label class="cm-check-label"><input type="checkbox" data-visit="phone" ${v?.done&&v.type==='phone'?'checked':''}><span>✓</span></label></td><td>${lastBefore?monthLabel(lastBefore):'—'}</td><td>${next?monthLabel(next):'—'}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  }

  function renderTodos(){
    const el=document.getElementById('cmTodoList');
    const list=state.todos.filter(t=>showAllOverdueTodos?(!t.done&&t.date<todayISO):(t.date.slice(0,7)===selectedMonth)).sort((a,b)=>Number(a.done)-Number(b.done)||a.date.localeCompare(b.date));
    if(!list.length){el.innerHTML='<div class="cm-empty">目前沒有符合條件的待辦事項。</div>';return;}
    const p={high:'重要',normal:'一般',low:'稍後'};
    const types={general:'一般任務',incident:'異常事件',resource:'資源連結'};
    el.innerHTML=list.map(t=>{const type=t.type||'general';return `<div class="cm-todo ${t.done?'done':''}" data-todo="${t.id}"><label class="cm-todo-check"><input type="checkbox" data-action="toggleTodo" ${t.done?'checked':''}><span></span></label><div class="cm-todo-main"><strong>${esc(t.title)}</strong><div class="cm-small">${esc(t.date)}　<span class="cm-type ${type}">${types[type]||'一般任務'}</span>　<span class="cm-priority ${t.priority}">${p[t.priority]||'一般'}</span>${t.note?`　${esc(t.note)}`:''}</div></div><button class="cm-link danger" data-action="deleteTodo">刪除</button></div>`}).join('');
  }

  function calendarCells(m){const [y,mo]=m.split('-').map(Number);const first=new Date(y,mo-1,1);const start=new Date(first);start.setDate(1-first.getDay());return Array.from({length:42},(_,i)=>{const d=new Date(start);d.setDate(start.getDate()+i);return d;});}
  function dateISO(d){return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}
  function renderCalendar(){
    const heads=['日','一','二','三','四','五','六'].map(x=>`<div class="cm-cal-head">${x}</div>`).join('');
    const cells=calendarCells(selectedMonth).map(d=>{
      const iso=dateISO(d),same=iso.slice(0,7)===selectedMonth;
      const todos=state.todos.filter(t=>t.date===iso);
      const homes=homeVisitsForDate(iso).sort((a,b)=>(a.time||'99:99').localeCompare(b.time||'99:99'));
      const events=[
        ...homes.map(v=>{const c=state.cases.find(x=>x.id===v.caseId);return `<button type="button" class="cm-cal-event homevisit" data-homevisit="${v.id}" title="${esc(v.note||'家訪')}">⌂ ${v.time?esc(v.time)+' ':''}${esc(c?.name||'個案')}｜家訪</button>`;}),
        ...todos.map(t=>`<div class="cm-cal-event ${t.done?'done':''}" title="${esc(t.title)}">${t.done?'✓':'•'} ${esc(t.title)}</div>`)
      ];
      const ev=events.slice(0,4).join('');
      return `<div class="cm-cal-day ${same?'':'other'} ${iso===todayISO?'today':''}"><b>${d.getDate()}</b>${ev}${events.length>4?`<small>+${events.length-4}</small>`:''}</div>`;
    }).join('');
    document.getElementById('cmCalendar').innerHTML=`<div class="cm-calendar">${heads}${cells}</div>`;
  }

  function renderReminder(){
    const todayTodos=state.todos.filter(t=>!t.done&&t.date===todayISO);
    const overdue=state.todos.filter(t=>!t.done&&t.date<todayISO);
    const currentCases=state.cases.filter(c=>caseActiveDuringMonth(c,currentMonth));
    const visitPending=currentCases.filter(c=>!completion(c,currentMonth)).length;
    const todayHome=(state.homeVisits||[]).filter(v=>v.date===todayISO);
    const overdueHome=(state.homeVisits||[]).filter(v=>{
      if(v.date>=todayISO)return false;
      const c=state.cases.find(x=>x.id===v.caseId);
      return c&&!completion(c,v.date.slice(0,7));
    });
    const parts=[];
    if(todayTodos.length)parts.push(`今天 ${todayTodos.length} 件待辦`);
    if(todayHome.length)parts.push(`今天 ${todayHome.length} 案家訪`);
    if(overdueHome.length)parts.push(`家訪逾期未完成 ${overdueHome.length} 案`);
    if(overdue.length)parts.push(`逾期 ${overdue.length} 件`);
    if(visitPending)parts.push(`本月尚有 ${visitPending} 案未訪`);
    const el=document.getElementById('cmReminder');
    if(parts.length){el.innerHTML=`<strong>今日提醒：</strong>${parts.join('｜')}`;el.classList.add('show');}else{el.classList.remove('show');}
  }

  function renderHomeFocus(){
    const el=document.getElementById('cmHomeFocus');if(!el)return;
    const overdue=state.todos.filter(t=>!t.done&&t.date<todayISO).length;
    const today=state.todos.filter(t=>!t.done&&t.date===todayISO).length;
    const monthCases=state.cases.filter(c=>caseActiveDuringMonth(c,currentMonth));
    const pending=monthCases.filter(c=>!completion(c,currentMonth)).length;
    const homeToday=(state.homeVisits||[]).filter(v=>v.date===todayISO).length;
    const rows=[['逾期追蹤',overdue,'需要優先處理'],['今天追蹤',today,'今天到期'],['本月家／電訪未完成',pending,'依目前月份計算'],['今天已安排家訪',homeToday,'行事曆安排']];
    el.innerHTML=rows.map(([label,count,note])=>`<div class="cm-focus-item"><div><strong>${label}</strong><small>${note}</small></div><b>${count}</b></div>`).join('');
    const controls=document.getElementById('cmOverdueControls');
    if(controls){
      controls.innerHTML=`<div class="cm-overdue-actions"><button type="button" class="secondary" id="cmShowOverdue">${showAllOverdueTodos?'返回本月待辦':`查看全部逾期（${overdue}）`}</button></div><p class="cm-legal-note">可跨月份查看逾期待辦，逐筆勾選完成；完成後會保留紀錄並自動更新逾期數量。</p>`;
      document.getElementById('cmShowOverdue').onclick=()=>{showAllOverdueTodos=!showAllOverdueTodos;renderTodos();renderHomeFocus();document.getElementById('cmTodoList')?.scrollIntoView({behavior:'smooth',block:'nearest'});};
    }
  }

  function renderAll(){
    document.getElementById('cmMonth').value=selectedMonth;
    renderStats();renderCaseList();renderVisits();renderTodos();renderCalendar();renderReminder();renderHomeFocus();
  }


  function downloadCaseTemplate(){
    if(typeof XLSX==='undefined') return alert('Excel 元件尚未載入，請確認網路連線後重新整理頁面。');
    const ws=XLSX.utils.aoa_to_sheet([
      ['個案姓名','開案日期','前次家訪月份'],
      ['王小明','2026-08-01','2026-02']
    ]);
    ws['!cols']=[{wch:18},{wch:16},{wch:18}];
    const wb=XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb,ws,'個案名單');
    XLSX.writeFile(wb,'個管工作台_個案名單範本.xlsx');
    cmTrack('excel_template_downloaded');
  }

  function normalizeExcelDate(v,monthOnly=false){
    if(v===null||v===undefined||v==='') return '';
    if(v instanceof Date&&!isNaN(v)){
      return monthOnly?`${v.getFullYear()}-${pad(v.getMonth()+1)}`:dateISO(v);
    }
    if(typeof v==='number'&&typeof XLSX!=='undefined'){
      const p=XLSX.SSF.parse_date_code(v);
      if(p) return monthOnly?`${p.y}-${pad(p.m)}`:`${p.y}-${pad(p.m)}-${pad(p.d)}`;
    }
    const s=String(v).trim().replace(/[./]/g,'-');
    const m=s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
    if(!m) return '';
    return monthOnly?`${m[1]}-${pad(m[2])}`:`${m[1]}-${pad(m[2])}-${pad(m[3]||1)}`;
  }

  async function previewExcelImport(file){
    if(typeof XLSX==='undefined') return alert('Excel 元件尚未載入，請確認網路連線後重新整理頁面。');
    try{
      const wb=XLSX.read(await file.arrayBuffer(),{type:'array',cellDates:true});
      const ws=wb.Sheets[wb.SheetNames[0]];
      const rows=XLSX.utils.sheet_to_json(ws,{defval:''});
      const ok=[],errors=[],dupes=[];
      rows.forEach((r,i)=>{
        const name=String(r['個案姓名']||'').trim();
        const openDate=normalizeExcelDate(r['開案日期']);
        const prevHomeMonth=normalizeExcelDate(r['前次家訪月份'],true);
        if(!name){errors.push(`第 ${i+2} 列：缺少個案姓名`);return;}
        if(!openDate){errors.push(`第 ${i+2} 列：開案日期格式錯誤`);return;}
        if(r['前次家訪月份']&&!prevHomeMonth){errors.push(`第 ${i+2} 列：前次家訪月份格式錯誤`);return;}
        if(state.cases.some(c=>activeNow(c)&&c.name.trim()===name)){dupes.push(name);return;}
        ok.push({name,openDate,prevHomeMonth});
      });
      window.cmPendingExcel=ok;
      document.getElementById('cmExcelPreview').innerHTML=`
        <div class="cm-import-summary">
          <div><b>${rows.length}</b><span>讀取筆數</span></div>
          <div><b>${ok.length}</b><span>可匯入</span></div>
          <div><b>${dupes.length}</b><span>疑似重複</span></div>
          <div><b>${errors.length}</b><span>格式錯誤</span></div>
        </div>
        ${dupes.length?`<div class="cm-small">疑似重複：${dupes.slice(0,10).map(esc).join('、')}${dupes.length>10?'…':''}</div>`:''}
        ${errors.length?`<div class="cm-import-errors">${errors.slice(0,10).map(esc).join('<br>')}${errors.length>10?'<br>…':''}</div>`:''}
        <div class="cm-modal-actions">
          <button id="cmCancelExcel" class="secondary" type="button">取消</button>
          <button id="cmConfirmExcel" class="primary" type="button" ${ok.length?'':'disabled'}>確認匯入 ${ok.length} 筆</button>
        </div>`;
      document.getElementById('cmExcelModal').classList.add('show');
      document.getElementById('cmCancelExcel').onclick=()=>document.getElementById('cmExcelModal').classList.remove('show');
      document.getElementById('cmConfirmExcel').onclick=confirmExcelImport;
    }catch(e){
      console.error(e);
      alert('無法讀取 Excel。請使用工作台下載的範本，並確認檔案為 .xlsx 格式。');
    }
  }

  async function confirmExcelImport(){
    const items=window.cmPendingExcel||[];
    items.forEach(x=>state.cases.push({
      id:uid('case'),name:x.name,openDate:x.openDate,prevHomeMonth:x.prevHomeMonth,
      status:'active',closedDate:'',closeReason:'',createdAt:new Date().toISOString()
    }));
    cmTrack('excel_cases_imported',{import_count:items.length});
    document.getElementById('cmExcelModal').classList.remove('show');
    document.getElementById('cmExcelFile').value='';
    window.cmPendingExcel=[];
    await save();
  }

  function openHomeVisitForm(existing=null){
    const cases=activeCasesSortedForVisit();
    const select=document.getElementById('cmHomeVisitCase');
    select.innerHTML=cases.map(c=>`<option value="${c.id}">${esc(c.name)}${isHomeDue(c,selectedMonth)?'｜本月應訪':''}</option>`).join('');
    document.getElementById('cmHomeVisitId').value=existing?.id||'';
    if(existing) select.value=existing.caseId;
    document.getElementById('cmHomeVisitDate').value=existing?.date||todayISO;
    document.getElementById('cmHomeVisitTime').value=existing?.time||'';
    document.getElementById('cmHomeVisitNote').value=existing?.note||'';
    document.getElementById('cmHomeVisitDelete').style.display=existing?'':'none';
    document.getElementById('cmHomeVisitModal').classList.add('show');
  }

  async function saveHomeVisit(){
    const id=document.getElementById('cmHomeVisitId').value;
    const caseId=document.getElementById('cmHomeVisitCase').value;
    const date=document.getElementById('cmHomeVisitDate').value;
    const time=document.getElementById('cmHomeVisitTime').value;
    const note=document.getElementById('cmHomeVisitNote').value.trim();
    if(!caseId||!date) return alert('請選擇個案與家訪日期。');
    if(id){
      const item=(state.homeVisits||[]).find(x=>x.id===id);
      if(item) Object.assign(item,{caseId,date,time,note});
      cmTrack('home_visit_schedule_edited');
    }else{
      state.homeVisits.push({id:uid('homevisit'),caseId,date,time,note,createdAt:new Date().toISOString()});
      cmTrack('home_visit_scheduled');
    }
    document.getElementById('cmHomeVisitModal').classList.remove('show');
    await save();
  }

  async function deleteHomeVisit(id){
    if(!confirm('確定取消這筆家訪安排嗎？')) return;
    state.homeVisits=state.homeVisits.filter(x=>x.id!==id);
    cmTrack('home_visit_schedule_cancelled');
    document.getElementById('cmHomeVisitModal').classList.remove('show');
    await save();
  }

  async function closeCase(c){
    document.getElementById('cmCloseCaseName').textContent=c.name;
    document.getElementById('cmCloseDate').value=todayISO;
    document.getElementById('cmCloseReason').value='';
    document.getElementById('cmCloseConfirm').dataset.case=c.id;
    document.getElementById('cmCloseModal').classList.add('show');
  }
  async function confirmClose(){
    const id=document.getElementById('cmCloseConfirm').dataset.case;
    const c=state.cases.find(x=>x.id===id);if(!c)return;
    const date=document.getElementById('cmCloseDate').value;if(!date)return alert('請填寫結案日期。');
    c.status='closed';c.closedDate=date;c.closeReason=document.getElementById('cmCloseReason').value;cmTrack('case_closed');
    document.getElementById('cmCloseModal').classList.remove('show');await save();
  }
  async function setVisit(caseId,type,checked){
    state.visits=state.visits.filter(v=>!(v.caseId===caseId&&v.month===selectedMonth));
    if(checked){state.visits.push({id:uid('visit'),caseId,month:selectedMonth,type,done:true,updatedAt:new Date().toISOString()});cmTrack(type==='home'?'home_visit_completed':'phone_visit_completed');}
    await save();
  }
  async function addTodo(){
    const title=document.getElementById('cmTodoTitle').value.trim();if(!title)return alert('請輸入待辦事項。');
    state.todos.push({id:uid('todo'),title,date:document.getElementById('cmTodoDate').value||todayISO,type:document.getElementById('cmTodoType')?.value||'general',priority:document.getElementById('cmTodoPriority').value,note:document.getElementById('cmTodoNote').value.trim(),done:false});cmTrack('todo_added');
    document.getElementById('cmTodoTitle').value='';document.getElementById('cmTodoNote').value='';await save();
  }

  function exportBackup(){
    cmTrack('backup_exported');
    const payload={app:'Longcare.Notes 個管工作台',exportedAt:new Date().toISOString(),schemaVersion:1,data:state};
    const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`LongcareNotes_個管工作台備份_${todayISO}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  async function importBackup(file){
    try{const raw=JSON.parse(await file.text());const incoming=raw?.data||raw;if(!incoming||!Array.isArray(incoming.cases)||!Array.isArray(incoming.visits)||!Array.isArray(incoming.todos))throw new Error('format');if(!Array.isArray(incoming.homeVisits))incoming.homeVisits=[];if(!confirm('匯入會以備份檔內容取代目前工作台資料，確定要繼續嗎？'))return;state=Object.assign(defaultState(),incoming);cmTrack('backup_imported');await save();alert('資料已成功匯入。');}catch(e){alert('無法匯入：備份檔格式不正確。');}
  }
  async function clearData(){if(!confirm('這會清除目前瀏覽器中的所有個管工作台資料。建議先匯出備份。確定清除嗎？'))return;if(!confirm('再次確認：清除後若沒有備份將無法復原。'))return;state=defaultState();await save();}

  async function enableNotifications(){
    if(!('Notification'in window))return alert('此瀏覽器不支援系統通知，仍可使用工作台內的提醒。');
    const p=await Notification.requestPermission();state.settings.notificationEnabled=p==='granted';await save();if(p==='granted'){new Notification('Longcare.Notes 個管工作台',{body:'提醒已開啟。開啟工作台時會檢查今日待辦。'});}else alert('未取得通知權限，工作台內提醒仍會正常顯示。');
  }
  function maybeNotify(){
    if(!state.settings.notificationEnabled||!('Notification'in window)||Notification.permission!=='granted')return;
    const due=state.todos.filter(t=>!t.done&&t.date<=todayISO);if(!due.length)return;
    const key=`cmNotify_${todayISO}`;if(sessionStorage.getItem(key))return;sessionStorage.setItem(key,'1');new Notification('Longcare.Notes 今日提醒',{body:`你有 ${due.length} 件今日或逾期待辦。`});
  }

  function switchView(name){
    document.querySelectorAll('.cm-appnav [data-cm-view]').forEach(b=>b.classList.toggle('active',b.dataset.cmView===name));
    document.querySelectorAll('.cm-view[data-cm-panel]').forEach(p=>p.classList.toggle('active',p.dataset.cmPanel===name));
    cmTrack('casework_view',{view:name});
  }

  function bind(){
    const workspaceHome=document.getElementById('cmWorkspaceHome'),casesPage=document.getElementById('cmCasesPage'),workPage=document.getElementById('cmWorkPage');
    const showWorkspacePage=(page='home')=>{workspaceHome.hidden=page!=='home';casesPage.hidden=page!=='cases';workPage.hidden=page!=='work';if(page==='cases')renderCaseList();if(page==='work')renderAll();};
    document.querySelectorAll('[data-cm-open-page]').forEach(btn=>btn.onclick=()=>showWorkspacePage(btn.dataset.cmOpenPage));
    document.querySelectorAll('.cm-back-workspace').forEach(btn=>btn.onclick=()=>showWorkspacePage('home'));
    document.getElementById('cmOpenNewCase').onclick=()=>{document.getElementById('cmNewCasePanel').hidden=false;document.getElementById('cmCaseName').focus();};
    document.getElementById('cmCloseNewCase').onclick=()=>document.getElementById('cmNewCasePanel').hidden=true;
    const toggleDischarge=()=>document.getElementById('cmDischargeDateWrap').hidden=document.getElementById('cmCaseType').value!=='discharge';
    document.getElementById('cmCaseType').onchange=toggleDischarge;toggleDischarge();
    document.getElementById('cmEditCaseType').onchange=()=>document.getElementById('cmEditDischargeWrap').hidden=document.getElementById('cmEditCaseType').value!=='discharge';

    const tab=document.querySelector('.tab[data-target="casework"]');
    tab?.addEventListener('click',()=>{cmTrack('casework_open');showDisclaimer();setTimeout(()=>{renderAll();maybeNotify();},0);});
    const disclaimerAgree = document.getElementById('cmDisclaimerAgree');
    const disclaimerAccept = document.getElementById('cmDisclaimerAccept');
    const syncDisclaimerConsent = () => { disclaimerAccept.disabled = !disclaimerAgree.checked; };
    disclaimerAgree.addEventListener('change', syncDisclaimerConsent);
    syncDisclaimerConsent();
    disclaimerAccept.onclick = () => {
      if (!disclaimerAgree.checked) return;
      try { localStorage.setItem(DISCLAIMER_KEY, 'accepted'); }
      catch (error) { console.warn('無法記住使用前提醒的同意狀態。', error); }
      hideDisclaimer();
    };
    document.getElementById('cmDisclaimerClose').onclick=hideDisclaimer;
    document.getElementById('cmPrivacyOpen').onclick=()=>document.getElementById('cmDisclaimer').classList.add('show');
    document.getElementById('cmMonth').onchange=e=>{selectedMonth=e.target.value||currentMonth;renderAll();};
    document.getElementById('cmMonthToday').onclick=()=>{selectedMonth=currentMonth;renderAll();};
    document.getElementById('cmAddCase').onclick=addCase;
    document.getElementById('cmCaseSearch').oninput=renderCaseList;
    document.getElementById('cmShowClosed').onchange=renderCaseList;
    document.getElementById('cmCaseList').onclick=async e=>{const tr=e.target.closest('[data-case]');if(!tr)return;const c=state.cases.find(x=>x.id===tr.dataset.case);if(!c)return;const action=e.target.closest('[data-action]')?.dataset.action;if(action==='openCase')openCaseDetail(c);if(action==='closeCase')closeCase(c);if(action==='restoreCase'){c.status='active';c.closedDate='';c.closeReason='';await save();}if(action==='deleteCase'&&confirm(`確定永久刪除「${c.name}」及其訪視紀錄嗎？`)){state.cases=state.cases.filter(x=>x.id!==c.id);state.visits=state.visits.filter(v=>v.caseId!==c.id);state.homeVisits=(state.homeVisits||[]).filter(v=>v.caseId!==c.id);await save();}};
    document.getElementById('cmCloseConfirm').onclick=confirmClose;
    document.getElementById('cmCaseDetailClose').onclick=()=>document.getElementById('cmCaseDetailModal').classList.remove('show');
    document.getElementById('cmCaseDetailCancel').onclick=()=>document.getElementById('cmCaseDetailModal').classList.remove('show');
    document.getElementById('cmCaseDetailSave').onclick=saveCaseDetail;
    document.getElementById('cmAddProfessional').onclick=addProfessional;
    document.getElementById('cmAddAssistive').onclick=addAssistive;
    document.getElementById('cmProfessionalList').onclick=e=>{const i=e.target.dataset.proDelete;if(i===undefined)return;const c=state.cases.find(x=>x.id===editingCaseId);c.professionalServices.splice(Number(i),1);renderCaseDetailLists(c);};
    document.getElementById('cmAssistiveList').onclick=e=>{const i=e.target.dataset.aidDelete;if(i===undefined)return;const c=state.cases.find(x=>x.id===editingCaseId);c.assistiveDevices.splice(Number(i),1);renderCaseDetailLists(c);renderCaseAlerts(c);};
    document.getElementById('cmCloseCancel').onclick=()=>document.getElementById('cmCloseModal').classList.remove('show');
    document.getElementById('cmVisitFilters').onclick=e=>{if(!e.target.dataset.filter)return;visitFilter=e.target.dataset.filter;document.querySelectorAll('#cmVisitFilters button').forEach(b=>b.classList.toggle('active',b===e.target));renderVisits();};
    document.getElementById('cmVisitTable').onchange=e=>{if(!e.target.dataset.visit)return;const tr=e.target.closest('[data-case]');setVisit(tr.dataset.case,e.target.dataset.visit,e.target.checked);};
    document.getElementById('cmDownloadExcel').onclick=downloadCaseTemplate;
    document.getElementById('cmExcelFile').onchange=e=>{const f=e.target.files?.[0];if(f)previewExcelImport(f);};
    document.getElementById('cmScheduleHomeVisit').onclick=()=>openHomeVisitForm();
    document.getElementById('cmHomeVisitCancel').onclick=()=>document.getElementById('cmHomeVisitModal').classList.remove('show');
    document.getElementById('cmHomeVisitSave').onclick=saveHomeVisit;
    document.getElementById('cmHomeVisitDelete').onclick=()=>{const id=document.getElementById('cmHomeVisitId').value;if(id)deleteHomeVisit(id);};
    document.getElementById('cmCalendar').onclick=e=>{const btn=e.target.closest('[data-homevisit]');if(!btn)return;const item=(state.homeVisits||[]).find(x=>x.id===btn.dataset.homevisit);if(item)openHomeVisitForm(item);};
    document.getElementById('cmAddTodo').onclick=addTodo;
    document.getElementById('cmTodoList').onclick=async e=>{const row=e.target.closest('[data-todo]');if(!row)return;const t=state.todos.find(x=>x.id===row.dataset.todo);if(!t)return;if(e.target.dataset.action==='deleteTodo'){state.todos=state.todos.filter(x=>x.id!==t.id);await save();}};
    document.getElementById('cmTodoList').onchange=async e=>{if(e.target.dataset.action!=='toggleTodo')return;const row=e.target.closest('[data-todo]');const t=state.todos.find(x=>x.id===row.dataset.todo);if(t){t.done=e.target.checked;await save();}};
    document.getElementById('cmExport').onclick=exportBackup;
    document.getElementById('cmImport').onchange=e=>{const f=e.target.files?.[0];if(f)importBackup(f);e.target.value='';};
    document.getElementById('cmClear').onclick=clearData;
    document.getElementById('cmNotify').onclick=enableNotifications;
    document.getElementById('cmNotionConnect').onclick=connectNotion;
    document.getElementById('cmNotionSync').onclick=()=>pushNotionState(false);
    document.getElementById('cmNotionDisconnect').onclick=disconnectNotion;
  }

  async function init(){
    try{await openDB();const stored=await dbGet();if(stored)state=Object.assign(defaultState(),stored);syncMeta=Object.assign(syncMeta,state._sync||{});if(!Array.isArray(state.homeVisits))state.homeVisits=[];state.cases=(state.cases||[]).map(migrateCase);captureNotionSession();bind();document.getElementById('cmOpenDate').value=todayISO;document.getElementById('cmTodoDate').value=todayISO;renderAll();renderNotionStatus();const connected=await checkNotionStatus();if(connected){const pulled=await pullNotionState();if(pulled&&syncMeta.dirty)scheduleNotionSync();}showDisclaimer();}catch(e){console.error(e);document.getElementById('cmStorageError').classList.add('show');}
  }
  window.addEventListener('DOMContentLoaded',init);
})();

function ltcIdentityLabel(value) {
  const label = String(value || '').trim();
  if (['低收','低收戶','低收入戶','一類'].includes(label)) return '第一類';
  if (['中低收','中低收戶','中低收入戶','二類'].includes(label)) return '第二類';
  if (['一般戶','三類'].includes(label)) return '第三類';
  return label;
}
