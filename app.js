'use strict';

const POSTS = [10, 11, 12, 13, 14, 15, 16, 17, 18, 28, 31];
const REPO = 'https://github.com/looppio/media-link-canvas';
const $ = id => document.getElementById(id);
const snapshots = new Map();
const cards = new Map();
const memory = new Map();
const baseline = new Map();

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

function role(node, name) { return node.querySelector('[data-role="'+name+'"]'); }
function action(node, name) { return node.querySelector('[data-action="'+name+'"]'); }

function historyText(current) {
  const record = getHistory(current.key);
  const observations = [];
  if (record.probeAt) observations.push('Запрос ' + stamp(record.probeAt) + ' UTC');
  if (record.bytesAt) observations.push('Медиабайты ' + stamp(record.bytesAt) + ' UTC (возраст ' + elapsed(current.firstSeen, Date.parse(record.bytesAt)) + ')');
  if (record.deniedAt) observations.push('HTTP ' + record.deniedCode + ' ' + stamp(record.deniedAt) + ' UTC (возраст ' + elapsed(current.firstSeen, Date.parse(record.deniedAt)) + ')');
  if (record.displayAt) observations.push('Показ в браузере ' + stamp(record.displayAt) + ' UTC (возможен кэш)');
  if (record.displayFailedAt) observations.push('Браузер не открыл файл ' + stamp(record.displayFailedAt) + ' UTC');
  return {result:record.result || 'Сетевых проверок в этом браузере пока нет', note:observations.join(' · ')};
}

async function probeURL(current, signal) {
  const response = await fetch(current.url, {
    method:'GET', cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer',
    headers:{Range:'bytes=0-1'}, signal
  });
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const reader = response.body?.getReader();
  let length = 0;
  if (reader) {
    try { if (response.ok) length = (await reader.read()).value?.byteLength || 0; }
    finally { void reader.cancel().catch(() => {}); }
  }
  const at = new Date().toISOString();
  const mediaBytes = response.ok && length > 0 && mime.startsWith(current.type === 'video' ? 'video/' : 'image/');
  const detail = mediaBytes ? 'получены медиабайты' : response.ok && length ? 'получены данные' : '';
  const result = ['HTTP ' + response.status,mime,detail,response.redirected ? 'было перенаправление' : ''].filter(Boolean).join(' · ');
  const patch = {probeAt:at,result};
  if (mediaBytes) { patch.bytesAt = at; patch.deniedAt = null; patch.deniedCode = null; }
  if ([403,404,410].includes(response.status) && !getHistory(current.key).deniedAt) {
    patch.deniedAt = at; patch.deniedCode = response.status;
  }
  return patch;
}

function drawFile(post, item, index, count) {
  const tile = $('file-template').content.firstElementChild.cloneNode(true);
  tile.dataset.file = index;
  tile.id = 'post=' + post.id + '&file=' + index;
  tile.querySelector('h3').textContent = itemLabel(item) + (item.duration && item.type === 'video' ? ' · ' + item.duration : '');
  const permalink = action(tile,'permalink');
  permalink.href = '#' + tile.id;
  permalink.textContent = count > 1 ? index + ' / ' + count : '#' + (item.messageId || post.id);
  const version = action(tile,'version');
  const prev = item.tracking?.previousVersion;
  version.parentElement.hidden = !safeURL(prev?.url);

  let current;
  let pending;
  function history() {
    const text = historyText(current);
    role(tile,'result').textContent = text.result;
    role(tile,'observation').textContent = text.note;
  }

  function setVersion() {
    if (pending) { pending.abort(); pending = null; }
    const old = version.value === 'previous' && safeURL(prev?.url);
    const tracking = old ? prev : item.tracking;
    const revision = old || item.url;
    const fingerprint = tracking?.fingerprint;
    const snapshotAt = old ? prev.lastSeenAt || post.previousCapturedAt : post.capturedAt;
    current = {
      url:revision, type:item.type, firstSeen:tracking?.firstSeenAt || snapshotAt,
      key:'looppio:canvas:observed:v1:' + post.id + ':' + (fingerprint || (post.capturedAt + ':' + index))
    };
    const session = current;
    const source = action(tile,'direct');
    source.href = revision;
    action(tile,'probe').disabled = false;
    const age = role(tile,'age');
    age.dataset.since = current.firstSeen;
    age.textContent = elapsed(current.firstSeen);
    role(tile,'first-seen').textContent = stamp(current.firstSeen);
    role(tile,'captured').textContent = stamp(snapshotAt);
    role(tile,'fingerprint').textContent = fingerprint ? fingerprint.slice(0,12) : '—';
    role(tile,'change').textContent = old ? 'Предыдущая версия' : item.missing ? 'Исчез из нового снимка' :
      ({first:'Первый снимок',same:'Тот же адрес',changed:'Адрес изменился'}[tracking?.change] || 'Сравнение недоступно');
    const firstProbe = baseline.get(fingerprint);
    const baselineNote = role(tile,'baseline');
    baselineNote.hidden = !firstProbe;
    if (firstProbe) baselineNote.textContent = 'Первая сетевая проверка: ' + stamp(firstProbe.observedAt) + ' UTC · HTTP ' + firstProbe.status + ' · байтов: ' + firstProbe.bytesRead;

    function recordDisplay(field) {
      if (session !== current || !tile.isConnected) return;
      saveHistory(current, {[field]:new Date().toISOString()});
      if (!pending) history();
    }
    const stage = tile.querySelector('.stage');
    const priorVideo = stage.querySelector('video');
    if (priorVideo) {
      priorVideo.pause();
      priorVideo.removeAttribute('src');
      priorVideo.removeAttribute('poster');
      priorVideo.load();
    }
    stage.replaceChildren();
    if (item.type === 'video') {
      const player = elem('video-player');
      const skin = elem('video-skin');
      const video = elem('video');
      video.width = 1280; video.height = 720; video.playsInline = true; video.controls = true; video.preload = 'none';
      video.setAttribute('loading','lazy');
      video.setAttribute('aria-label','Видео ' + index + ' из поста ' + post.id);
      if (!old && safeURL(item.poster)) video.poster = item.poster;
      video.addEventListener('playing', () => recordDisplay('displayAt'));
      video.addEventListener('error', () => recordDisplay('displayFailedAt'));
      video.src = revision;
      skin.append(video); player.append(skin); stage.append(player);
      customElements.whenDefined('video-skin').then(() => { if (video.isConnected) video.controls = false; });
    } else {
      const photo = elem('img');
      photo.width = 1280; photo.height = 800; photo.loading = 'lazy'; photo.decoding = 'async';
      photo.alt = itemLabel(item) + ' ' + index + ' из поста ' + post.id;
      photo.addEventListener('load', () => recordDisplay('displayAt'));
      photo.addEventListener('error', () => recordDisplay('displayFailedAt'));
      photo.src = revision;
      stage.append(photo);
    }
    history();
  }

  action(tile,'probe').addEventListener('click', async () => {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    const session = current;
    const button = action(tile,'probe');
    button.disabled = true;
    role(tile,'result').textContent = 'Запрашиваем первые байты…';
    const timer = setTimeout(() => controller.abort(),15000);
    let patch;
    try { patch = await probeURL(session,controller.signal); }
    catch {
      patch = {probeAt:new Date().toISOString(), result:controller.signal.aborted ? 'Ответ не получен за 15 с' : 'HTTP-ответ недоступен для чтения (сеть или CORS)'};
    } finally { clearTimeout(timer); }
    if (pending !== controller) return;
    pending = null;
    if (!tile.isConnected || current !== session) return;
    saveHistory(current,patch); history(); button.disabled = false;
  });

  version.addEventListener('change',setVersion);
  setVersion();
  return tile;
}

async function getSnapshot(id, reread = false) {
  // Only the site-owned JSON uses a cache buster. The signed media URL is always used verbatim.
  const path = './data/posts/' + id + '.json' + (reread ? '?read=' + Date.now() : '');
  const response = await fetch(path, {cache:'no-store'});
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const data = await response.json();
  if (data.id !== id || !Array.isArray(data.items)) throw new Error('Неверный формат снимка');
  return data;
}

function drawCard(id, post) {
  const card = $('post-template').content.firstElementChild.cloneNode(true);
  card.dataset.post = id;
  card.tabIndex = -1;
  card.id = 'post=' + id;
  const listed = files(post);
  card.classList.toggle('album',listed.length > 1);
  card.querySelector('h2').textContent = 'Пост #' + id;
  action(card,'telegram').href = 'https://t.me/cuzican_nft/' + id;
  const issue = new URL(REPO + '/issues/new');
  issue.searchParams.set('title','Refresh media #' + id);
  issue.searchParams.set('body','Обновить сохранённые ссылки только для поста https://t.me/cuzican_nft/' + id + '.');
  action(card,'refresh').href = issue.href;
  const content = card.querySelector('.files');
  listed.forEach((item,i) => content.append(drawFile(post,item,i+1,listed.length)));
  const note = card.querySelector('.note');
  note.textContent = post?.note || (!listed.length ? 'Сохранённые медиа не найдены.' : '');
  if (!post) note.textContent = 'Не удалось прочитать опубликованный снимок.';
  note.hidden = !note.textContent;
  for (const raw of post?.externalLinks || []) {
    if (!safeURL(raw)) continue;
    const a = elem('a',new URL(raw).hostname);
    a.href = raw; a.target = '_blank'; a.rel = 'noopener noreferrer';
    const external = card.querySelector('.external');
    external.append(a, ' '); external.hidden = false;
  }
  action(card,'reread').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    const feedback = card.querySelector('.feedback');
    feedback.textContent = 'Читаем опубликованный снимок…';
    try {
      const fresh = await getSnapshot(id,true);
      if (post && post.capturedAt === fresh.capturedAt && post.revision === fresh.revision) {
        feedback.textContent = 'На сайте тот же снимок.';
      } else {
        const replacement = drawCard(id,fresh);
        replacement.querySelector('.feedback').textContent = 'Загружен опубликованный снимок.';
        snapshots.set(id,fresh); cards.set(id,replacement);
        // Keep every other post and its active media elements mounted.
        for (const video of card.querySelectorAll('video')) {
          video.pause(); video.removeAttribute('src'); video.removeAttribute('poster'); video.load();
        }
        card.replaceWith(replacement);
        action(replacement,'reread').focus({preventScroll:true});
        totals();
      }
    } catch { feedback.textContent = 'Не удалось прочитать опубликованный снимок.'; }
    finally { button.disabled = false; }
  });
  return card;
}

function totals() {
  const all = [...snapshots.values()].flatMap(files);
  const posters = all.filter(f => f.type === 'poster').length;
  $('totals').textContent = POSTS.length + ' постов · видео ' + all.filter(f => f.type === 'video').length +
    ' · фото ' + all.filter(f => f.type === 'photo').length + (posters ? ' · обложки ' + posters : '');
}

function scrollToRoute() {
  const params = new URLSearchParams(location.hash.slice(1));
  const id = Number(params.get('post')), file = Number(params.get('file'));
  const card = cards.get(id);
  if (!card) return;
  $('jump').value = String(id);
  const target = Number.isSafeInteger(file) && file > 0 ? (card.querySelector('[data-file="' + file + '"]') || card) : card;
  if (params.get('version') === 'previous' && target !== card) {
    const selector = action(target,'version');
    if (!selector.parentElement.hidden && selector.value !== 'previous') {
      target.querySelector('.inspector').open = true;
      selector.value = 'previous'; selector.dispatchEvent(new Event('change'));
    }
  }
  target.focus({preventScroll:true});
  target.scrollIntoView({block:'start',behavior:'instant'});
}

function updateAges() {
  for (const age of document.querySelectorAll('details[open] [data-since]')) age.textContent = elapsed(age.dataset.since);
}

for (const id of POSTS) $('jump').add(new Option('Пост #' + id,id));
$('jump').addEventListener('change', e => {
  if (!e.target.value) return;
  const hash = '#post=' + e.target.value;
  if (location.hash === hash) scrollToRoute(); else location.hash = hash;
});
addEventListener('hashchange',scrollToRoute);
document.addEventListener('toggle',updateAges,true);
setInterval(updateAges,1000);

async function load() {
  const snapshotLoad = Promise.all(POSTS.map(async id => {
    try { snapshots.set(id,await getSnapshot(id)); } catch { /* Scope a missing snapshot to its own post. */ }
  }));
  const baselineLoad = fetch('./data/baseline.json',{cache:'no-store'}).then(r => {
    if (!r.ok) return {};
    return r.json();
  }).then(data => {
    for (const result of data.results || []) baseline.set(result.fingerprint,result);
  }).catch(() => {});
  await Promise.all([snapshotLoad,baselineLoad]);
  const board = $('board');
  for (const id of POSTS) {
    const card = drawCard(id,snapshots.get(id));
    cards.set(id,card); board.append(card);
  }
  totals(); scrollToRoute();
}
void load();
