'use strict';

window.CanvasDiagnostics = (() => {
  const NETWORKS = ['Wi-Fi', '4G/5G', 'Другой IP / VPN'];
  const POLICIES = ['no-referrer', 'strict-origin-when-cross-origin'];
  const DEFAULT_ACTIVE = [10, 12, 17];
  const PREFS = 'looppio:canvas:diagnostics:prefs:v1';
  const BUFFER = 'looppio:canvas:diagnostics:v1:';
  const PACE = 175;
  const PERIOD = 5 * 60 * 1000;
  const records = new Map();
  const fallback = new Map();
  const ui = {};
  const prefs = stored(PREFS) || {};
  let network = NETWORKS.includes(prefs.network) ? prefs.network : NETWORKS[0];
  let policy = POLICIES.includes(prefs.policy) ? prefs.policy : POLICIES[0];
  let active = new Set((Array.isArray(prefs.active) ? prefs.active : DEFAULT_ACTIVE).filter(Number.isSafeInteger));
  const entryURL = new URL(location.href);
  const coldEntry = entryURL.searchParams.get('experiment') === 'cold';
  let ping = coldEntry || prefs.ping === true;
  if (coldEntry) {
    savePrefs();
    // Consume the opt-in once so a subsequent checkbox change survives a reload.
    entryURL.searchParams.delete('experiment');
    try { history.replaceState(history.state,'',entryURL); } catch { /* The mode already applies to this visit. */ }
  }
  let timer;
  let mode = 'server';
  let service;
  let server = {};
  let serverMessage = '';
  let oldest = null;
  let run = null;
  let fetching = false;
  let lastRead = 0;
  let nextPing = 0;
  let board;
  const inflight = new Map();

  function stored(key) {
    if (fallback.has(key)) return fallback.get(key);
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback.get(key);
    } catch { return fallback.get(key); }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); fallback.delete(key); }
    catch { fallback.set(key, value); }
  }
  function savePrefs() { write(PREFS, {network, policy, ping, active:[...active]}); }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function control(title, input) {
    const label = el('label', 'diag-control');
    label.append(el('span', null, title), input);
    return label;
  }
  function button(text, fn, id) {
    const node = el('button', 'button', text);
    node.type = 'button';
    if (id) node.id = id;
    node.addEventListener('click', fn);
    return node;
  }
  function select(options, current, onChange, id) {
    const node = el('select');
    node.id = id;
    for (const [value,title] of options) node.add(new Option(title,value));
    node.value = current;
    node.addEventListener('change', () => onChange(node.value));
    return node;
  }
  const utcFormatter = new Intl.DateTimeFormat('ru-RU', {
    timeZone:'UTC',day:'2-digit',month:'2-digit',year:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
  });
  function utc(at) {
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? utcFormatter.format(ms) + ' UTC' : '—';
  }
  function since(from, until = Date.now(), ticking = false) {
    const start = Date.parse(from);
    const end = typeof until === 'number' ? until : Date.parse(until);
    const sec = Math.floor((end-start)/1000);
    if (!Number.isFinite(sec) || sec < 0) return '—';
    const days = Math.floor(sec/86400), hours = Math.floor(sec/3600)%24;
    const minutes = Math.floor(sec/60)%60;
    return [(days ? days+' д' : ''),(hours || days ? hours+' ч' : ''),
      (minutes || sec >= 60 ? minutes+' мин' : ''),(ticking || sec < 60 ? sec%60+' с' : '')].filter(Boolean).join(' ');
  }
  function entries() {
    // Version switching reuses a tile; a reread may replace the entire post.
    for (const [tile] of records) if (!tile.isConnected) records.delete(tile);
    return [...records.values()].sort((a,b) => a.postId-b.postId || a.index-b.index);
  }
  function keyFor(e) { return BUFFER + (e.fingerprint || e.url); }
  function local(e) { return stored(keyFor(e)) || {}; }
  function branch(book, net, ref) { return book[net]?.[ref]; }
  function storeObservation(e, net, ref, obs) {
    const book = local(e), node = book[net] || {};
    const prev = node[ref] || {};
    node[ref] = {
      count:(prev.count || 0)+1, ok:(prev.ok || 0)+(obs.outcome === 'ok' ? 1 : 0),
      last:obs, recent:[...(prev.recent || []).slice(-47),obs]
    };
    book[net] = node;
    write(keyFor(e),book);
  }
  function label(obs) {
    if (!obs) return 'Нет замера';
    if (obs.status != null) return 'HTTP '+obs.status;
    return ({timeout:'Тайм-аут',network:'CORS / сеть'})[obs.reason] || 'Нет ответа';
  }
  function serverObservation(entry) {
    const tracked = server.links?.[entry.fingerprint];
    if (tracked?.last) return tracked.last;
    const baseline = service?.baseline?.get(entry.fingerprint) || entry.baseline;
    if (!baseline) return null;
    return {at:baseline.observedAt,status:baseline.status,outcome:baseline.mediaMatched ? 'ok' :
      [403,404,410].includes(baseline.status) ? 'denied' : 'unknown',initial:true};
  }
  function latest(e, book) {
    let last = serverObservation(e);
    let from = last?.initial ? 'Первый замер' : 'Сервер';
    for (const net of NETWORKS) for (const ref of POLICIES) {
      const obs = branch(book,net,ref)?.last;
      if (obs && (!last || Date.parse(obs.at) >= Date.parse(last.at))) { last = obs; from = net+' · '+ref; }
    }
    return {last,from};
  }
  function pulseTag(tag, obs, hint) {
    tag.dataset.state = obs?.outcome || 'none';
    tag.textContent = label(obs);
    tag.title = obs ? hint+' · '+utc(obs.at)+(obs.detail ? ' · '+obs.detail : '') : 'Сохранённых измерений ещё нет';
    tag.setAttribute('aria-label',tag.textContent+'. '+tag.title);
  }
  function failureWindow(s) {
    if (!s?.firstDenied) return 'Окно отказа: пока не зафиксировано';
    const fail = s.firstDenied;
    return 'Первый отказ: '+(fail.previousOkAt ? 'между '+utc(fail.previousOkAt)+' и ' : 'обнаружен ')+
      utc(fail.at)+' · HTTP '+fail.status+(s.firstSeenAt ? ' · возраст к отказу '+since(s.firstSeenAt,fail.at) : '');
  }
  function drawFile(e) {
    const book = local(e);
    const {last,from} = latest(e,book);
    const probeButton = e.tile.querySelector('[data-action="probe"]');
    if (probeButton) probeButton.disabled = inflight.has(probeKey(e,network,policy));
    pulseTag(e.ui.code,last,from);
    e.ui.age.textContent = 'Возраст: '+since(e.firstSeen);
    const stats = server.links?.[e.fingerprint];
    const first = serverObservation(e);
    const confirmed = stats?.firstDenied ? stats.firstDenied.previousOkAt :
      stats?.lastOkAt || (first?.outcome === 'ok' ? first.at : null);
    const serverText = [
      'Серверных проверок: '+(stats?.ok || 0)+' из '+(stats?.checks || 0)+' OK',
      'Подтверждённая жизнь: '+(confirmed ? since(e.firstSeen,confirmed) : '—'),
      failureWindow(stats)
    ];
    e.ui.server.textContent = serverText.join('\n');
    const rows = NETWORKS.map(net => {
      const obs = branch(book,net,policy)?.last;
      return net+': '+(obs ? label(obs)+' · '+utc(obs.at) : '—');
    });
    e.ui.networks.textContent = rows.join('\n');
  }
  function register(tile, data) {
    let nodes = records.get(tile)?.ui;
    if (!nodes) {
      const tags = el('div','diag-tags');
      const age = el('span','diag-badge');
      const code = el('span','diag-badge');
      tags.append(age,code);
      tile.querySelector('.file-head').append(tags);
      const file = el('div','diag-file');
      const server = el('p','diag-server'), networks = el('p','diag-networks');
      file.append(server,networks);
      tile.querySelector('.inspector').before(file);
      nodes = {age, code, server, networks};
    }
    const entry = {...data,tile,ui:nodes};
    records.set(tile,entry);
    drawFile(entry);
    // Card construction is synchronous, but it may finish before insertion.
    if (board) queueMicrotask(render);
  }
  function summary(list) {
    const state = {initial:0,ok:0,denied:0,unknown:0,video:0,photo:0,posters:0,deadPosts:new Set(),oldest:null};
    for (const entry of list) {
      const obs = mode === 'server' ? serverObservation(entry) : branch(local(entry),network,policy)?.last;
      if (obs?.initial) state.initial++;
      if (obs?.outcome === 'ok') {
        state.ok++; if (entry.type === 'photo') state.photo++; else if (entry.type === 'video') state.video++;
        if (!state.oldest || Date.parse(entry.firstSeen)<Date.parse(state.oldest)) state.oldest = entry.firstSeen;
      } else if (obs?.outcome === 'denied') {state.denied++; state.deadPosts.add(entry.postId);}
      else state.unknown++;
      if (entry.posterFingerprint && server.links?.[entry.posterFingerprint]?.last?.outcome === 'ok') state.posters++;
    }
    return state;
  }
  function renderSummary(list) {
    const s = summary(list);
    oldest = s.oldest;
    ui.alive.textContent = s.ok+' / '+list.length;
    ui.denied.textContent = s.denied;
    ui.unknown.textContent = s.unknown;
    ui.scope.value = mode;
    ui.where.textContent = mode==='network' ? network+' · '+policy : s.initial===list.length && list.length
      ? 'Исходные сетевые замеры' : s.initial ? 'Сервер GitHub и исходные замеры' : 'Сервер GitHub';
    const parts = ['Видео '+s.video+'/'+list.filter(e=>e.type==='video').length,
      'Фото '+s.photo+'/'+list.filter(e=>e.type==='photo').length];
    parts.push('Постеры (сервер) '+s.posters+'/'+list.filter(e=>e.posterFingerprint).length);
    ui.breakdown.textContent = parts.join(' · ');
    ui.deadPosts.replaceChildren();
    for (const id of s.deadPosts) {
      const a=el('a',null,'#'+id); a.href='#post='+id; ui.deadPosts.append(a,' ');
    }
    ui.batch.textContent = 'Проверить все адреса ('+list.length+')';
    ui.batch.disabled = !!run || !list.length;
    for (const n of [ui.net,ui.ref]) n.disabled = !!run;
    ui.serverAt.textContent = serverMessage;
    tick();
  }
  function tick() {
    if (ui.oldest) ui.oldest.textContent = oldest ? since(oldest,Date.now(),true) : '—';
    for (const [tile, e] of records) if (tile.isConnected) e.ui.age.textContent = 'Возраст: '+since(e.firstSeen);
  }
  function render() {
    if (!board) return;
    const list = entries();
    for (const e of list) drawFile(e);
    renderSummary(list);
  }
  async function readServer() {
    if (fetching) return;
    fetching = true; lastRead = Date.now();
    try {
      const res = await fetch('./data/uptime.json',{cache:'no-store'});
      if (!res.ok) throw Error();
      const body = await res.json();
      if (body.version !== 1 || !body.links || typeof body.links !== 'object') throw Error();
      server = body;
      serverMessage = body.updatedAt ? 'Последний серверный срез: '+utc(body.updatedAt) :
        'Ожидаем первый серверный срез. Доступны исходные замеры.';
    } catch { serverMessage = server.updatedAt ? 'Серверный журнал временно недоступен. Показан срез '+utc(server.updatedAt) :
      'Серверный журнал недоступен. Доступны исходные замеры.'; }
    finally { fetching=false; render(); }
  }
  async function doCheck(e, net, ref, origin) {
    const ctrl = new AbortController();
    const deadline = setTimeout(()=>ctrl.abort(),15000);
    const before = performance.now();
    let patch, reason=null;
    try { patch = await service.probe(e,ctrl.signal,ref); }
    catch { reason = ctrl.signal.aborted ? 'timeout' : 'network'; }
    finally { clearTimeout(deadline); }
    const at = patch?.probeAt || new Date().toISOString();
    const status = Number.isInteger(patch?.status) ? patch.status : null;
    const detail = patch?.result || (reason === 'timeout' ? 'Ответ не получен за 15 с' : 'HTTP-ответ недоступен для чтения (сеть или CORS)');
    const obs = {at,status,outcome:patch?.mediaBytes ? 'ok' : [403,404,410].includes(status) ? 'denied' : 'unknown',
      elapsedMs:Math.round(performance.now()-before), detail, origin, reason, mime:patch?.mime || null};
    storeObservation(e,net,ref,obs);
    const visible = records.get(e.tile);
    if (visible?.url===e.url && e.tile.isConnected) {
      e.tile.dispatchEvent(new CustomEvent('canvas:probe',{detail:{...patch,status,probeAt:at,result:detail,network:net,referrerPolicy:ref}}));
      drawFile(visible);
    }
    if (board) renderSummary(entries());
    return obs;
  }
  function probeKey(e,net,ref) { return JSON.stringify([keyFor(e),net,ref]); }
  function check(tile, net=network, ref=policy, origin='manual') {
    const e=records.get(tile);
    if (!service || !e || !tile.isConnected) return Promise.resolve(null);
    const key = probeKey(e,net,ref);
    if (inflight.has(key)) return inflight.get(key);
    const button = tile.querySelector('[data-action="probe"]');
    button.disabled = true;
    const task = doCheck(e,net,ref,origin).finally(()=>{
      inflight.delete(key);
      const visible = records.get(tile);
      if (visible) button.disabled = inflight.has(probeKey(visible,network,policy));
    });
    inflight.set(key,task);
    return task;
  }
  const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
  async function batch(kind) {
    if (run || !service) return;
    const net=network, ref=policy, isTimer=kind==='timer';
    const list = entries().filter(e=>!isTimer || active.has(e.postId));
    if (!list.length) return;
    const pages = [];
    run = {kind, net, ref, startedAt:new Date().toISOString(), planned:list.length};
    if (!isTimer) mode = 'network';
    render();
    ui.progress.textContent='Проверено 0 / '+list.length;
    try {
      for (const e of list) {
        if (isTimer && !ping) break;
        const unchanged = records.get(e.tile)===e && e.tile.isConnected;
        const obs = unchanged && (!isTimer || active.has(e.postId)) ? await check(e.tile,net,ref,kind) : null;
        pages.push({postId:e.postId,index:e.index,fingerprint:e.fingerprint,observation:obs});
        ui.progress.textContent='Проверено '+pages.filter(p=>p.observation).length+' / '+list.length;
        if (pages.length < list.length) await delay(PACE);
      }
      const finishedAt = new Date().toISOString();
      const checked = pages.filter(p=>p.observation).length;
      const ok = pages.filter(p=>p.observation?.outcome === 'ok').length;
      const report = {...run,finishedAt,checked,ok,files:pages};
      write(BUFFER+'run:'+net+':'+ref+':'+kind, report);
      ui.progress.textContent=(isTimer ? 'Активная группа' : net)+' · проверено '+checked+' / '+list.length+' · '+ok+' OK · '+utc(finishedAt);
    } finally { run=null; render(); }
  }
  function schedule() {
    clearInterval(timer);
    nextPing = ping ? Date.now()+PERIOD : 0;
    if (ping) timer=setInterval(()=>{
      if (Date.now()<nextPing || run || !active.size) return;
      nextPing=Date.now()+PERIOD;
      void batch('timer');
    },1000);
  }
  function changeGroup() {
    savePrefs();
    document.dispatchEvent(new Event('canvas:groups'));
    schedule();
    updateGroupText();
  }
  function updateGroupText() {
    if (ui.groupHint) ui.groupHint.textContent = ping
      ? 'Таймер включён. Активные посты в этой вкладке: '+([...active].sort((a,b)=>a-b).map(id=>'#'+id).join(', ') || 'не выбраны')+'.'
      : 'Таймер выключен.';
  }
  function report() {
    return {exportedAt:new Date().toISOString(),network,referrerPolicy:policy,
      effectiveType:navigator.connection?.effectiveType || null, serverUpdatedAt:server.updatedAt || null,
      browserActivePosts:[...active],serverActivePosts:server.activePosts || DEFAULT_ACTIVE, activeTimerEnabled:ping,
      lastManualRun:stored(BUFFER+'run:'+network+':'+policy+':manual') || null,
      lastActiveRun:stored(BUFFER+'run:'+network+':'+policy+':timer') || null,
      files:entries().map(e=>({postId:e.postId,index:e.index,type:e.type,fingerprint:e.fingerprint,
        url:e.url,version:e.previous?'previous':'current',firstSeenAt:e.firstSeen,
        server:server.links?.[e.fingerprint] || null, initial:service?.baseline?.get(e.fingerprint) || e.baseline || null,
        poster:e.posterFingerprint ? {fingerprint:e.posterFingerprint,server:server.links?.[e.posterFingerprint] || null} : null,
        networks:local(e),playback:e.getPlayback?.() || null}))};
  }
  function plain(data) {
    const batch=data.lastManualRun;
    const header=['Медиаканвас · '+utc(data.exportedAt),data.network+' · '+data.referrerPolicy,
      'Последний полный прогон: '+(batch ? batch.checked+' / '+batch.planned+' · '+batch.ok+' OK · '+utc(batch.finishedAt) : 'ещё не выполнялся'),
      'Последний срез сервера: '+utc(data.serverUpdatedAt)];
    const lines=data.files.map(f=>{
      const parts=NETWORKS.map(n=>{
        const o=branch(f.networks,n,data.referrerPolicy)?.last;
        return n+': '+(o ? label(o)+' '+utc(o.at) : '—');
      });
      const observed=f.server?.last || (f.initial ? {at:f.initial.observedAt,status:f.initial.status} : null);
      parts.push('Сервер: '+(observed ? label(observed)+' '+utc(observed.at) : '—'));
      return '#'+f.postId+' / '+f.index+' · '+f.type+' · '+String(f.fingerprint || '').slice(0,12)+'\n'+parts.join(' | ');
    });
    return [...header,'',...lines].join('\n');
  }
  async function copy() {
    const value=plain(report());
    try {
      if (!navigator.clipboard?.writeText) throw Error();
      await navigator.clipboard.writeText(value);
      ui.exportStatus.textContent='Текстовый отчёт скопирован.';
    } catch {
      ui.copyFallback.hidden=false;
      ui.copyFallback.value=value; ui.copyFallback.focus(); ui.copyFallback.select();
      ui.exportStatus.textContent='Выделен текст отчёта. Скопируйте его или скачайте TXT.';
    }
  }
  function download(format) {
    const data=report();
    const json=format==='json';
    const body=json ? JSON.stringify(data,null,2) : plain(data);
    const url=URL.createObjectURL(new Blob([body],{type:json?'application/json':'text/plain;charset=utf-8'}));
    const a=el('a'); a.href=url; a.download='media-canvas-'+data.exportedAt.replace(/[:.]/g,'-')+'.'+format;
    document.body.append(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),60000);
    ui.exportStatus.textContent='Отчёт '+format.toUpperCase()+' подготовлен.';
  }
  function build() {
    const box=el('div','diag-summary');
    for (const [key,title] of [['alive','Живых'],['denied','HTTP-отказов'],['unknown','Неизвестно'],['oldest','Старейший живой URL']]) {
      const stat=el('div','diag-stat'); ui[key]=el('strong',null,'—'); stat.append(el('small',null,title),ui[key]); box.append(stat);
      if (key==='denied') { ui.deadPosts=el('span','diag-failed-posts'); stat.append(ui.deadPosts); }
    }
    board.append(box);
    ui.where=el('span','diag-origin'); ui.breakdown=el('span');
    const meta=el('p','diag-breakdown'); meta.append(ui.where,' · ',ui.breakdown); board.append(meta);
    ui.serverAt=el('p','diag-server-at'); board.append(ui.serverAt);
    const bar=el('div','diag-toolbar');
    ui.scope=select([['server','Сервер GitHub'],['network','Выбранная сеть']],mode,value=>{mode=value;render();},'diag-scope');
    ui.net=select(NETWORKS.map(n=>[n,n]),network,value=>{network=value;mode='network';savePrefs();document.dispatchEvent(new Event('canvas:network'));render();},'diag-network');
    ui.ref=select([['no-referrer','Без Referer'],['strict-origin-when-cross-origin','С адресом сайта (origin)']],policy,value=>{policy=value;mode='network';savePrefs();render();},'diag-referrer');
    bar.append(control('Сводка',ui.scope),control('Сеть',ui.net),control('Referer',ui.ref));
    board.append(bar);
    const bar2=el('div','diag-actions actions');
    ui.batch=button('Проверить все адреса',()=>void batch('manual'),'diag-check-all'); ui.batch.classList.add('emph');
    bar2.append(ui.batch,button('Скопировать отчёт',copy,'diag-copy'),button('Скачать JSON',()=>download('json'),'diag-json'),button('Скачать TXT',()=>download('txt'),'diag-text'));
    board.append(bar2);
    ui.progress=el('p','diag-progress'); ui.progress.id='diag-progress'; ui.progress.setAttribute('role','status');
    ui.exportStatus=el('p','diag-progress'); ui.exportStatus.setAttribute('role','status');
    ui.copyFallback=el('textarea'); ui.copyFallback.hidden=true; ui.copyFallback.readOnly=true; ui.copyFallback.setAttribute('aria-label','Текст отчёта');
    board.append(ui.progress,ui.exportStatus,ui.copyFallback);
    const profile=el('details','diag-profile'); profile.append(el('summary',null,'Активные и холодные посты'));
    const on=el('input'); on.id='diag-ping'; on.type='checkbox'; on.checked=ping;
    on.addEventListener('change',()=>{ping=on.checked;changeGroup();});
    const switcher=el('label'); switcher.append(on,' Пинговать активную группу каждые 5 минут');
    const options=el('div','diag-group-options');
    for (const id of new Set(entries().map(e=>e.postId))) {
      const input=el('input'); input.type='checkbox'; input.value=id; input.checked=active.has(id);
      input.addEventListener('change',()=>{if(input.checked) active.add(id); else active.delete(id);changeGroup();});
      const lab=el('label'); lab.append(input,' #'+id); options.append(lab);
    }
    const link=el('a','diag-experiment-link','Ссылка для чистого эксперимента ↗');
    const entry = new URL(location.href);
    entry.hash=''; entry.searchParams.set('experiment','cold');
    link.href=entry.href; link.target='_blank'; link.rel='noopener noreferrer';
    const introduction=el('p',null,'Откройте эту ссылку на новом устройстве: холодные медиа с первого посещения загружаются вручную. В обычном режиме посетители могут обращаться к ним при просмотре. ');
    introduction.append(link);
    ui.groupHint=el('p'); profile.append(switcher, options, ui.groupHint,
      el('p',null,'Браузерный таймер работает в открытой вкладке. У фоновых вкладок возможны задержки. Ручной просмотр и общий прогон также обращаются к холодным адресам.'),
      el('p',null,'Сервер отдельно проверяет #10, #12 и #17 примерно каждые 30 минут, остальные — раз в 3 часа.'),introduction);
    updateGroupText(); board.append(profile);
  }
  function start(options) {
    if (board) return;
    service=options; board=document.getElementById('diagnostics');
    if (!board) return;
    build(); render(); schedule(); void readServer();
    setInterval(()=>{if(!document.hidden) void readServer();},PERIOD);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden && Date.now()-lastRead>60000) void readServer();});
    window.addEventListener('storage',ev=>{if (ev.key?.startsWith(BUFFER)) render();});
  }
  return {register,start,render,tick,check,network:()=>network,isCold:id=>ping && !active.has(Number(id))};
})();
