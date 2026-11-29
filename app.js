'use strict';

const POSTS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 28, 31, 36];
const REPO = 'https://github.com/looppio/media-link-canvas';
const $ = id => document.getElementById(id);
const snapshots = new Map();
const rows = new Map();
const memory = new Map();
let view = null;
let probe = null;
let rereadGeneration = 0;

function elem(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function safeURL(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? value : null;
  } catch { return null; }
}

function stamp(time) {
  if (!time || !Number.isFinite(Date.parse(time))) return '—';
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(time));
}

function elapsed(start, end = Date.now()) {
  const seconds = Math.floor((end - Date.parse(start)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return seconds + ' с';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' мин';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' ч ' + minutes % 60 + ' мин';
  return Math.floor(hours / 24) + ' д ' + hours % 24 + ' ч';
}

function itemLabel(item) {
  if (item.missing) return 'Ранее сохранённое ' + (item.type === 'video' ? 'видео' : 'изображение');
  return { video: 'Видео', photo: 'Фото', poster: 'Обложка видео' }[item.type] || 'Файл';
}

function files(post) {
  if (!post) return [];
  const items = (post.items || []).filter(item => safeURL(item.url)).map(item => ({...item, tracking:item.urlTracking}));
  for (const item of post.unavailableItems || []) {
    if (safeURL(item.poster)) items.push({type:'poster', url:item.poster, tracking:item.posterTracking, messageId:item.messageId});
  }
  if (!items.length && safeURL(post.preview)) items.push({type:'poster', url:post.preview, tracking:post.previewTracking});
  for (const item of post.missingItems || []) {
    if (safeURL(item.url)) items.push({...item, missing:true, tracking:item.urlTracking || item.tracking || {...item, fingerprint:item.previousFingerprint}});
  }
  return items.sort((a,b) => (a.messageId || 0) - (b.messageId || 0));
}

function summary(post) {
  if (!post) return 'Нет снимка';
  const count = post.items?.length || 0;
  if (count > 1) return 'Альбом · ' + count;
  if (count) return itemLabel(post.items[0]);
  if (post.preview) return 'Обложка';
  return 'Без файла';
}

function reconcileRow(id) {
  const label = summary(snapshots.get(id));
  const row = rows.get(id);
  row.info.textContent = label;
  row.option.textContent = 'Пост #' + id + ' · ' + label;
}

function selectRoute() {
  const params = new URLSearchParams(location.hash.slice(1));
  const id = Number(params.get('post'));
  const file = Math.max(0, (Number(params.get('file')) || 1) - 1);
  // An explicit post always takes precedence. The default opens the first playable video.
  return {
    id:POSTS.includes(id) ? id : (POSTS.find(n => snapshots.get(n)?.items?.some(item => item.type === 'video')) || POSTS[0]),
    index:Number.isSafeInteger(file) ? file : 0,
    version:params.get('version') === 'previous' ? 'previous' : 'current'
  };
}

function go(id, file = 0, version = 'current') {
  const params = new URLSearchParams({post:id});
  if (file) params.set('file', String(file + 1));
  if (version === 'previous') params.set('version', version);
  location.hash = params.toString();
}

async function getSnapshot(id) {
  const response = await fetch('./data/posts/' + id + '.json', {cache:'no-store'});
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const data = await response.json();
  if (data.id !== id || !Array.isArray(data.items)) throw new Error('Неверный формат снимка');
  return data;
}

function getHistory(key) {
  if (!key) return {};
  try { return JSON.parse(localStorage.getItem(key) || 'null') || memory.get(key) || {}; }
  catch { return memory.get(key) || {}; }
}

function saveHistory(current, patch) {
  if (!current.key) return;
  const updated = { ...getHistory(current.key), ...patch };
  memory.set(current.key, updated);
  try { localStorage.setItem(current.key, JSON.stringify(updated)); } catch { /* In private mode the session remains usable. */ }
}

function showHistory(current) {
  const record = getHistory(current.key);
  const observations = [];
  if (record.probeAt) observations.push('Запрос ' + stamp(record.probeAt) + ' UTC');
  if (record.bytesAt) observations.push('Медиабайты ' + stamp(record.bytesAt) + ' UTC (возраст ' + elapsed(current.firstSeen, Date.parse(record.bytesAt)) + ')');
  if (record.deniedAt) observations.push('Зафиксирован HTTP ' + record.deniedCode + ' ' + stamp(record.deniedAt) + ' UTC (возраст ' + elapsed(current.firstSeen, Date.parse(record.deniedAt)) + ')');
  if (record.displayAt) observations.push('Показ в браузере ' + stamp(record.displayAt) + ' UTC (возможен кэш)');
  if (record.displayFailedAt) observations.push('Браузер не открыл файл ' + stamp(record.displayFailedAt) + ' UTC');
  $('result').textContent = record.result || (current.url ? 'Сетевых проверок пока нет' : 'Нет сохранённого адреса');
  $('observation').textContent = observations.join(' · ');
}

function updateAge() {
  if (view) $('age').textContent = elapsed(view.firstSeen);
}

function drawStage(current) {
  const stage = $('stage');
  const previousVideo = stage.querySelector('video');
  if (previousVideo) {
    previousVideo.pause();
    previousVideo.removeAttribute('src');
    previousVideo.removeAttribute('poster');
    previousVideo.load();
  }
  stage.replaceChildren();
  if (!current.url) {
    stage.append(Object.assign(elem('p', current.post ? 'В снимке нет адреса медиа.' : 'Не удалось прочитать снимок поста.'), {className:'stage-note'}));
    return;
  }
  function displayed() {
    if (view !== current) return;
    saveHistory(current, {displayAt:new Date().toISOString()});
    if (!probe) showHistory(current);
  }
  function displayFailed() {
    if (view !== current) return;
    saveHistory(current, {displayFailedAt:new Date().toISOString()});
    if (!probe) showHistory(current);
  }
  if (current.item.type === 'video') {
    const player = elem('video-player');
    const skin = elem('video-skin');
    const video = elem('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'none';
    video.width = 1280;
    video.height = 720;
    video.setAttribute('aria-label','Видео из поста ' + current.id);
    if (current.version === 'current' && safeURL(current.item.poster)) video.poster = current.item.poster;
    video.src = current.url;
    video.addEventListener('playing', displayed, {once:true});
    video.addEventListener('error', displayFailed, {once:true});
    skin.append(video);
    player.append(skin);
    stage.append(player);
    customElements.whenDefined('video-skin').then(() => { if (video.isConnected) video.controls = false; });
  } else {
    const img = elem('img');
    img.alt = itemLabel(current.item) + ' из поста ' + current.id;
    img.addEventListener('load', displayed, {once:true});
    img.addEventListener('error', displayFailed, {once:true});
    img.src = current.url;
    stage.append(img);
  }
}

function render() {
  const route = selectRoute();
  const post = snapshots.get(route.id);
  const items = files(post);
  const index = Math.min(route.index,Math.max(0,items.length-1));
  const item = items[index];
  const previous = item?.tracking?.previousVersion;
  const old = route.version === 'previous' && safeURL(previous?.url);
  const tracking = old ? previous : item?.tracking;
  if (probe) { probe.abort(); probe = null; }
  const current = {
    id:route.id, post, index, item, url:old || item?.url, version:old ? 'previous' : 'current',
    firstSeen:tracking?.firstSeenAt || post?.capturedAt,
    key:tracking?.fingerprint ? 'looppio:canvas:observed:v1:' + route.id + ':' + tracking.fingerprint : null
  };
  view = current;
  $('load-status').textContent = '';
  $('title').textContent = 'Пост #' + route.id;
  document.title = 'Пост #' + route.id + ' · Медиаканвас';
  $('telegram-link').href = 'https://t.me/cuzican_nft/' + route.id;
  $('post-picker').value = route.id;
  for (const [id, row] of rows) {
    if (id === route.id) row.anchor.setAttribute('aria-current','page');
    else row.anchor.removeAttribute('aria-current');
  }
  $('media-label').textContent = item ? itemLabel(item) : 'Нет файла';
  $('file-nav').hidden = items.length < 2;
  $('file-picker').replaceChildren(...items.map((it,i) => new Option((i+1) + ' / ' + items.length + ' · ' + itemLabel(it),i)));
  $('file-picker').value = index;
  $('previous').disabled = index === 0;
  $('next').disabled = index >= items.length-1;
  $('notice').hidden = !post?.note;
  $('notice').textContent = post?.note ?? '';
  $('external').replaceChildren();
  for (const raw of post?.externalLinks || []) {
    const link = safeURL(raw);
    if (!link) continue;
    const a = elem('a',new URL(link).hostname);
    a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer';
    $('external').append(a, ' ');
  }
  $('external').hidden = !$('external').childElementCount;
  $('direct').hidden = !current.url;
  if (current.url) $('direct').href = current.url;
  else $('direct').removeAttribute('href');
  $('check').disabled = !current.url;
  $('first-seen').textContent = stamp(current.firstSeen);
  $('captured').textContent = stamp(old ? previous.lastSeenAt || post.previousCapturedAt : post?.capturedAt);
  $('age').title = current.firstSeen ? 'Впервые сохранён ' + stamp(current.firstSeen) + ' UTC' : '';
  $('change').textContent = old ? 'Предыдущая версия' : item?.missing ? 'Исчез из нового снимка' :
    ({first:'Первый снимок',same:'Тот же адрес',changed:'Адрес изменился'}[tracking?.change] || 'Сравнение недоступно');
  $('fingerprint').textContent = tracking?.fingerprint ? 'SHA-256 · ' + tracking.fingerprint.slice(0,12) : '—';
  $('version-label').hidden = !safeURL(previous?.url);
  $('version').value = current.version;
  const issue = new URL(REPO + '/issues/new');
  issue.searchParams.set('title', 'Refresh media #' + route.id);
  issue.searchParams.set('body', 'Обновить сохранённые ссылки только для поста https://t.me/cuzican_nft/' + route.id + '.');
  $('refresh').href = issue.href;
  updateAge();
  showHistory(current);
  drawStage(current);
}

async function checkAddress() {
  if (!view?.url || probe) return;
  const current = view;
  const controller = new AbortController();
  probe = controller;
  const timer = setTimeout(() => controller.abort(),15000);
  $('check').disabled = true;
  $('result').textContent = 'Запрашиваем первые байты…';
  let bytes = false;
  let deniedCode;
  let result;
  try {
    const response = await fetch(current.url, {
      method:'GET', cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer',
      headers:{Range:'bytes=0-1'}, signal:controller.signal
    });
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const reader = response.body?.getReader();
    let length = 0;
    if (reader) {
      try { if (response.ok) length = (await reader.read()).value?.byteLength || 0; }
      finally { void reader.cancel().catch(() => {}); }
    }
    if ([403, 404, 410].includes(response.status)) deniedCode = response.status;
    const expected = current.item.type === 'video' ? 'video/' : 'image/';
    bytes = response.ok && length > 0 && mime.startsWith(expected);
    const detail = bytes ? 'получены медиабайты' : response.ok && length ? 'получены данные' : '';
    result = ['HTTP ' + response.status,mime,detail,response.redirected ? 'было перенаправление' : ''].filter(Boolean).join(' · ');
  } catch {
    result = controller.signal.aborted ? 'Ответ не получен за 15 с' : 'HTTP-ответ недоступен для чтения (сеть или CORS)';
  } finally {
    clearTimeout(timer);
    if (probe === controller) probe = null;
  }
  if (view !== current) return;
  const at = new Date().toISOString();
  const patch = {probeAt:at,result};
  if (bytes) { patch.bytesAt = at; patch.deniedAt = null; patch.deniedCode = null; }
  if (deniedCode && !getHistory(current.key).deniedAt) { patch.deniedAt = at; patch.deniedCode = deniedCode; }
  saveHistory(current, patch);
  showHistory(current);
  if (!current.key) { $('result').textContent = result; $('observation').textContent = stamp(at) + ' UTC'; }
  $('check').disabled = false;
}

async function reread() {
  const id = view.id;
  const order = ++rereadGeneration;
  const old = snapshots.get(id);
  $('reread').disabled = true;
  $('load-status').textContent = 'Читаем опубликованный снимок…';
  try {
    const fresh = await getSnapshot(id);
    if (order !== rereadGeneration) return;
    snapshots.set(id,fresh);
    reconcileRow(id);
    if (view.id === id) {
      if (old?.capturedAt !== fresh.capturedAt || old?.revision !== fresh.revision) {
        render();
        $('load-status').textContent = 'Загружен опубликованный снимок.';
      } else $('load-status').textContent = 'На сайте тот же снимок.';
    }
  } catch {
    if (view.id === id) $('load-status').textContent = 'Не удалось прочитать опубликованный снимок.';
  } finally {
    if (order === rereadGeneration) $('reread').disabled = false;
  }
}

for (const id of POSTS) {
  const anchor = elem('a');
  anchor.className = 'post';
  anchor.href = '#post=' + id;
  const info = elem('small','…');
  anchor.append(elem('span','Пост #' + id),info);
  $('post-list').append(anchor);
  const option = new Option('Пост #' + id,id);
  $('post-picker').add(option);
  rows.set(id,{anchor,info,option});
}

$('post-picker').addEventListener('change', e => go(Number(e.target.value)));
$('file-picker').addEventListener('change', e => go(view.id,Number(e.target.value)));
$('previous').addEventListener('click', () => go(view.id,view.index-1));
$('next').addEventListener('click', () => go(view.id,view.index+1));
$('version').addEventListener('change', e => go(view.id,view.index,e.target.value));
$('check').addEventListener('click',checkAddress);
$('reread').addEventListener('click',reread);
addEventListener('hashchange',render);
setInterval(updateAge,1000);
Promise.all(POSTS.map(async id => {
  try { snapshots.set(id,await getSnapshot(id)); } catch { /* Each snapshot can be loaded independently. */ }
  reconcileRow(id);
})).then(render);
