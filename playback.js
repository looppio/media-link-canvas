'use strict';

window.PlaybackMeter = (() => {
  const memory = new Map();
  const labels = {
    metadata: 'До метаданных', firstFrame: 'До первого кадра',
    seek: 'Перемотка', stalls: 'Буферизации'
  };
  const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toLocaleString('ru-RU', {maximumFractionDigits: 2}) + ' с' : '—';
  const nowISO = () => new Date().toISOString();
  const rounded = ms => Math.max(0, Math.round(ms));
  const storagePrefix = 'looppio:playback:v1:';

  function read(tile) {
    const key = tile.dataset.playbackKey || tile.id;
    try {
      if (!memory.has(key)) {
        const rows = JSON.parse(localStorage.getItem(storagePrefix + key));
        if (Array.isArray(rows)) memory.set(key, rows.filter(r => r && typeof r === 'object'));
      }
    } catch { /* Storage can be unavailable in private contexts. */ }
    return memory.get(key) || [];
  }

  function save(tile, list) {
    const key = tile.dataset.playbackKey || tile.id;
    memory.set(key, list);
    try { localStorage.setItem(storagePrefix + key, JSON.stringify(list)); } catch { /* Keep this tab's data. */ }
  }
  window.addEventListener('storage', event => {
    if (!event.key) memory.clear();
    else if (event.key.startsWith(storagePrefix)) memory.delete(event.key.slice(storagePrefix.length));
  });

  function attach(video, tile, options = {}) {
    const panel = document.createElement('section');
    panel.className = 'playback-metrics';
    panel.setAttribute('aria-label', 'Замеры плеера');
    panel.innerHTML = '<dl class="facts"></dl><details><summary>Восстановление видео</summary><p data-meter="recovery" role="status"></p>' +
      '<div class="actions"><button type="button" data-playback-action="simulate">Сымитировать сбой</button>' +
      '<button type="button" data-playback-action="retry" hidden>Повторить сохранённый адрес</button>' +
      '<button type="button" data-playback-action="timed">Тест в полном экране через 5 с</button></div>' +
      '<p class="observation">В тесте с таймером включите полный экран за 5 с. Затем плеер повторно откроет тот же адрес и вернётся к позиции просмотра.</p></details>';
    tile.querySelector('.stage').after(panel);
    const outputs = {};
    for (const [name, label] of Object.entries(labels)) {
      const cell = document.createElement('div');
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.dataset.meter = name;
      cell.append(dt, dd);
      panel.querySelector('dl').append(cell);
      outputs[name] = dd;
    }
    const recoveryNote = panel.querySelector('[data-meter=recovery]');
    const simulate = panel.querySelector('[data-playback-action=simulate]');
    const retry = panel.querySelector('[data-playback-action=retry]');
    const timed = panel.querySelector('[data-playback-action=timed]');
    const signals = new AbortController();
    function on(node, type, fn, capture = false) {
      node.addEventListener(type, fn, {capture, signal:signals.signal});
    }

    let source = video.getAttribute('src') || '';
    let fingerprint = options.fingerprint || '';
    let timer, frameRequest, load, intent, play, seek, failure;
    let started = false, waiting = false, wantsPlay = false;
    const stallsByNetwork = new Map();
    let lastPosition = 0, message = '';
    const network = () => options.network?.() || 'unknown';
    const mark = () => ({t:performance.now(), network:network()});
    function patch(fields, measuredNetwork = network(), measuredFingerprint = fingerprint) {
      if (!measuredFingerprint) return;
      const rows = read(tile).slice();
      const where = rows.findIndex(row => row.fingerprint === measuredFingerprint && row.network === measuredNetwork);
      const updated = {...(where < 0 ? {} : rows[where]), fingerprint:measuredFingerprint, network:measuredNetwork, at:nowISO(), ...fields};
      if (fields.recovery) updated.recoveries = {...updated.recoveries, [fields.recovery.kind]:fields.recovery};
      if (where >= 0) rows.splice(where, 1);
      rows.push(updated);
      save(tile, rows.slice(-32));
    }
    function row() { return read(tile).find(r => r.fingerprint === fingerprint && r.network === network()) || {}; }
    function fullscreen() {
      const root = document.fullscreenElement || document.webkitFullscreenElement;
      return Boolean(video.webkitDisplayingFullscreen || video.webkitPresentationMode === 'fullscreen' ||
        (root && (root === video || root.contains(video))));
    }
    function recoveryText(r) {
      let result = r.kind === 'simulation' ? 'Тест' : 'Ошибка плеера' + (r.mediaError ? ' ' + r.mediaError : '');
      result += ' · позиция ' + seconds(r.position * 1000) + '. ';
      if (!r.attemptAt) return result + 'Ожидается ручное действие. Для нового адреса выберите «Обновить медиа», затем загрузите опубликованный снимок.';
      result += r.urlChanged ? 'Новый адрес. ' : 'Повтор того же адреса. ';
      if (r.state === 'retryFailed') return result + 'Повторная загрузка завершилась ошибкой.';
      if (r.state === 'gesture') return result + 'Для продолжения нажмите Play.';
      if (!r.completedAt) return result + 'Плеер восстанавливает позицию.';
      result += (r.resumeKind === 'paused' ? 'Готов на паузе' : 'Просмотр продолжен') + ' с ' + seconds(r.resumedPosition * 1000) +
        '. Всего ' + seconds(r.totalMs) + ', после подстановки ' + seconds(r.resumeMs) + '. ';
      if (!r.fullscreenBefore) return result + 'В начале замера полный экран был выключен.';
      return result + (r.exitedFullscreen || !r.fullscreenAfter ? 'Зафиксирован выход из полного экрана.' : 'Полный экран сохранился.');
    }
    function render() {
      const r = row();
      outputs.metadata.textContent = seconds(r.metadataMs);
      outputs.metadata.title = 'От loadstart до loadedmetadata, включая возможное ожидание при отключённой предзагрузке';
      outputs.firstFrame.textContent = seconds(r.firstFrameMs);
      outputs.firstFrame.title = r.firstFrameBasis || 'От команды Play до первого наблюдаемого кадра';
      if (r.firstFrameMs != null && r.firstFrameBasis?.endsWith('playing')) outputs.firstFrame.textContent += ' (playing)';
      outputs.seek.textContent = seconds(r.seekMs);
      outputs.stalls.textContent = r.stalls == null ? '—' : String(r.stalls);
      const recovery = failure?.record || r.recovery;
      recoveryNote.textContent = message || (recovery ? recoveryText(recovery) : 'Замер начнётся при ошибке плеера или тестовом сбое.');
      retry.hidden = !failure || failure.record.state === 'loading' || failure.record.state === 'gesture';
      simulate.disabled = timed.disabled = Boolean(failure);
    }
    function storeFailure() {
      const r = failure.record;
      patch({recovery:{...r}}, r.errorNetwork, r.fromFingerprint);
      if (r.toFingerprint && (r.toFingerprint !== r.fromFingerprint || r.attemptNetwork !== r.errorNetwork)) {
        patch({recovery:{...r}}, r.attemptNetwork, r.toFingerprint);
      }
      render();
    }
    function cancelFrame() {
      if (frameRequest != null) video.cancelVideoFrameCallback?.(frameRequest);
      frameRequest = null;
    }
    function clearSession() {
      clearTimeout(timer);
      cancelFrame();
      timer = load = intent = play = seek = null;
      started = waiting = wantsPlay = false;
      stallsByNetwork.clear();
      lastPosition = 0;
      message = '';
      timed.textContent = 'Тест в полном экране через 5 с';
    }
    function beginFailure(kind) {
      if (failure) {
        if (kind === 'error' && failure.record.attemptAt) {
          failure.record.state = 'retryFailed';
          failure.record.retryError = video.error?.code;
          storeFailure();
        }
        return;
      }
      clearTimeout(timer);
      timer = null;
      timed.textContent = 'Тест в полном экране через 5 с';
      cancelFrame();
      play = null;
      message = '';
      failure = {record:{
        kind, failedAt:nowISO(), state:'waiting', errorNetwork:network(), fromFingerprint:fingerprint,
        mediaError:kind === 'error' ? video.error?.code : undefined,
        position:video.currentTime || lastPosition, wasPlaying:wantsPlay || !video.paused,
        fullscreenBefore:fullscreen(), exitedFullscreen:false
      }};
      if (kind === 'simulation') video.pause();
      storeFailure();
    }
    function startReplacement(url, nextFingerprint) {
      const r = failure.record;
      const time = Date.now();
      r.state = 'loading'; r.attemptAt = new Date(time).toISOString();
      r.manualWaitMs = time - Date.parse(r.failedAt);
      r.attemptNetwork = network(); r.toFingerprint = nextFingerprint;
      r.urlChanged = r.fromFingerprint && nextFingerprint ? r.fromFingerprint !== nextFingerprint : url !== source;
      failure.restored = false;
      clearSession();
      source = url; fingerprint = nextFingerprint;
      if (!r.wasPlaying) video.preload = 'auto';
      video.src = url;
      video.load();
      if (r.wasPlaying) {
        // Request play during a direct user gesture where available (iOS).
        const attempt = failure;
        video.play().catch(error => {
          if (failure !== attempt || error.name !== 'NotAllowedError') return;
          r.state = 'gesture';
          storeFailure();
        });
      }
      storeFailure();
    }
    function replace(url, {fingerprint:next = '', recover = false} = {}) {
      if (url === source) return;
      if (recover && failure) { startReplacement(url, next); return; }
      clearSession();
      failure = null;
      source = url; fingerprint = next;
      video.preload = 'none';
      video.src = url;
      render();
    }
    function completeRecovery(mode) {
      if (!failure?.restored || !failure.record.attemptAt || video.seeking || failure.record.state === 'retryFailed') return;
      if (mode === 'paused' && failure.record.wasPlaying) return;
      const finish = Date.now(), r = failure.record;
      Object.assign(r, {state:'complete', completedAt:new Date(finish).toISOString(), totalMs:finish - Date.parse(r.failedAt),
        resumeMs:finish - Date.parse(r.attemptAt), fullscreenAfter:fullscreen(), resumeKind:mode,
        resumedPosition:video.currentTime, resumedNetwork:network()});
      storeFailure();
      failure = null;
      render();
    }
    function noteFrame(basis, end = performance.now()) {
      const restoring = failure?.restored && failure.record.attemptAt;
      if (play && (!failure || restoring && !video.seeking)) {
        patch({firstFrameMs:rounded(end - play.t), firstFrameBasis:play.basis + ' → ' + basis,
          firstFrameEndNetwork:network()}, play.network);
        play = null;
      }
      if (restoring && !video.paused) completeRecovery(basis);
      render();
    }
    function watchFrame() {
      if (frameRequest != null || (!play && !failure?.record.attemptAt)) return;
      if (!video.requestVideoFrameCallback) { noteFrame('playing'); return; }
      frameRequest = video.requestVideoFrameCallback((_, frame) => {
        frameRequest = null;
        if (!video.paused && !video.seeking) noteFrame('кадр', frame.expectedDisplayTime);
      });
    }
    function fullscreenChange(event) {
      if (failure?.record.fullscreenBefore && (event.type === 'webkitendfullscreen' || !fullscreen())) {
        failure.record.exitedFullscreen = true; storeFailure();
      }
    }
    function trackInput(event) {
      if (!video.paused || event.type === 'keydown' && ![' ', 'Enter', 'k', 'K'].includes(event.key)) return;
      // Native controls may retarget the activation to <video>. Other Video.js buttons should never start this clock.
      const path = event.composedPath();
      if (path.includes(video) || path.some(node => node.localName === 'media-play-button') ||
          event.type === 'keydown' && path.includes(video.closest('video-player'))) intent = mark();
    }
    on(tile.querySelector('.stage'), 'click', trackInput, true);
    on(tile.querySelector('.stage'), 'keydown', trackInput, true);
    on(video, 'loadstart', () => { load = mark(); });
    on(video, 'loadedmetadata', () => {
      if (load) patch({metadataMs:rounded(performance.now() - load.t), metadataEndNetwork:network()}, load.network);
      if (failure?.record.attemptAt) {
        const target = Math.min(failure.record.position, Number.isFinite(video.duration) ? video.duration : Infinity);
        failure.restored = true;
        if (target > 0) video.currentTime = target;
      }
      render();
    });
    on(video, 'timeupdate', () => { if (Number.isFinite(video.currentTime)) lastPosition = video.currentTime; });
    on(video, 'play', () => {
      wantsPlay = true;
      const fromClick = intent && performance.now() - intent.t < 1500;
      play = {...(fromClick ? intent : mark()), basis:fromClick ? 'нажатие Play' : 'событие play'};
      intent = null;
    });
    on(video, 'playing', () => {
      wantsPlay = started = true;
      waiting = false;
      patch({stalls:stallsByNetwork.get(network()) || 0});
      watchFrame(); render();
    });
    on(video, 'pause', () => {
      if (video.error) { beginFailure('error'); return; }
      wantsPlay = false; waiting = false; play = null; cancelFrame();
    });
    on(video, 'ended', () => { wantsPlay = started = false; });
    on(video, 'waiting', () => {
      if (started && !waiting && !video.paused && !video.seeking && !failure) {
        waiting = true;
        const key = network(), count = (stallsByNetwork.get(key) || 0) + 1;
        stallsByNetwork.set(key, count);
        patch({stalls:count}, key); render();
      }
    });
    on(video, 'seeking', () => { if (!failure && !seek) seek = mark(); });
    on(video, 'seeked', () => {
      if (seek) { patch({seekMs:rounded(performance.now() - seek.t), seekEndNetwork:network()}, seek.network); seek = null; }
      if (video.paused) completeRecovery('paused');
      else if (started && video.readyState >= 3) watchFrame();
      render();
    });
    on(video, 'loadeddata', () => { if (video.paused) completeRecovery('paused'); });
    on(video, 'error', () => { if (video.error) beginFailure('error'); });
    on(video, 'webkitendfullscreen', fullscreenChange);
    on(video, 'webkitpresentationmodechanged', fullscreenChange);
    on(document, 'fullscreenchange', fullscreenChange);
    on(document, 'webkitfullscreenchange', fullscreenChange);
    on(simulate, 'click', () => beginFailure('simulation'));
    on(retry, 'click', () => { if (failure && source) startReplacement(source, fingerprint); });
    on(timed, 'click', () => {
      if (timer) {
        clearTimeout(timer); timer = null; message = '';
        timed.textContent = 'Тест в полном экране через 5 с';
      } else {
        message = 'Включите полный экран. Через 5 с начнётся тест с повтором сохранённого URL.';
        timed.textContent = 'Отменить тест';
        timer = setTimeout(() => {
          beginFailure('simulation');
          if (source && failure) startReplacement(source, fingerprint);
        }, 5000);
      }
      render();
    });
    render();
    return {replace, report:() => read(tile), render, dispose() {
      clearTimeout(timer); cancelFrame(); signals.abort(); panel.remove();
    }};
  }
  return {attach, report:read};
})();
