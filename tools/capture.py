"""Save the currently published media URLs for one explicitly selected Telegram post."""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


CHANNEL = 'cuzican_nft'
POSTS = (*range(4, 19), 28, 31, 36)
DESTINATION = Path(__file__).resolve().parent.parent / 'data' / 'posts'
LIMIT = 1024 * 1024
VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}


class CaptureError(Exception):
    pass


def media_url(value):
    if not value:
        return ''
    parts = urlsplit(value)
    host = parts.hostname or ''
    suffixes = ('telesco.pe', 'telegram.org', 't.me')
    allowed = any(host == suffix or host.endswith('.' + suffix) for suffix in suffixes)
    if not allowed or parts.scheme != 'https' or parts.username or parts.password or parts.port not in (None, 443):
        raise CaptureError('Неожиданный адрес файла в ответе Telegram.')
    return value


def background(attrs):
    match = re.search(r"""background-image\s*:\s*url\(\s*['"]?([^"'()\s]+)""", attrs.get('style', ''))
    return media_url(match[1]) if match else ''


class Widget(HTMLParser):
    def __init__(self, post_id):
        super().__init__(convert_charrefs=True)
        self.post_id = post_id
        self.stack = []
        self.message = False
        self.post_error = False
        self.items = []
        self.previews = []
        self.external = []

    def handle_starttag(self, tag, pairs):
        attrs = dict(pairs)
        classes = set(attrs.get('class', '').split())
        parent = self.stack[-1][1] if self.stack else {}
        scope = dict(parent)
        if 'tgme_widget_message_error' in classes:
            self.post_error = True
        if 'tgme_widget_message' in classes:
            scope['post'] = attrs.get('data-post', '').lower() == f'{CHANNEL}/{self.post_id}'
            self.message |= scope['post']
        if scope.get('post'):
            if 'tgme_widget_message_text' in classes:
                scope['caption'] = True
            if tag == 'a' and scope.get('caption'):
                external = attrs.get('href', '')
                parsed = urlsplit(external)
                if parsed.scheme in ('https', 'http') and parsed.hostname and parsed.hostname not in ('t.me', 'telegram.me') and not (parsed.username or parsed.password) and external not in self.external:
                    self.external.append(external)
            if tag == 'a' and classes & {'tgme_widget_message_photo_wrap', 'tgme_widget_message_video_player'}:
                href = urlsplit(attrs.get('href', ''))
                match = re.fullmatch(r'/' + CHANNEL + r'/(\d+)', href.path, re.I)
                if href.hostname != 't.me' or not match:
                    raise CaptureError('Не удалось определить номер вложения Telegram.')
                kind = 'photo' if 'tgme_widget_message_photo_wrap' in classes else 'video'
                entry = {'messageId': int(match[1]), 'type': kind}
                if kind == 'photo':
                    entry['url'] = background(attrs)
                scope['media'] = entry
                scope['media_root'] = True
            else:
                scope.pop('media_root', None)
            media = scope.get('media')
            if media is not None and media['type'] == 'video':
                if tag in ('video', 'source') and attrs.get('src'):
                    media['url'] = media_url(attrs['src'])
                if 'tgme_widget_message_video_thumb' in classes:
                    poster = background(attrs)
                    if poster:
                        media['poster'] = poster
                if 'message_media_not_supported_label' in classes:
                    scope['message_label'] = True
                if tag == 'time':
                    scope['time'] = True
        if tag not in VOID:
            self.stack.append((tag, scope))

    def handle_data(self, text):
        scope = self.stack[-1][1] if self.stack else {}
        media = scope.get('media')
        if media is not None and text.strip():
            if scope.get('time'):
                media['duration'] = text.strip()
            if scope.get('message_label') and text.strip() == 'Media is too big':
                media['tooBig'] = True

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        for index in range(len(self.stack) - 1, -1, -1):
            current_tag, _ = self.stack[index]
            if current_tag == tag:
                break
        else:
            return
        for _, scope in reversed(self.stack[index:]):
            if scope.get('media_root'):
                media = scope['media']
                (self.items if media.get('url') else self.previews).append(media)
        del self.stack[index:]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise CaptureError('Telegram перенаправил запрос. Снимок не изменён.')


def capture(post_id):
    source = f'https://t.me/{CHANNEL}/{post_id}'
    request = Request(source + '?embed=1&mode=tme', headers={
        'User-Agent': 'Mozilla/5.0', 'Accept': 'text/html', 'Cache-Control': 'no-cache',
    })
    with build_opener(NoRedirect).open(request, timeout=18) as response:
        raw = response.read(LIMIT + 1)
        if len(raw) > LIMIT or response.headers.get_content_type() != 'text/html':
            raise CaptureError('Telegram вернул неожиданный ответ.')
    widget = Widget(post_id)
    widget.feed(raw.decode('utf-8'))
    widget.close()
    if not (widget.message or widget.post_error):
        raise CaptureError('Не удалось распознать публичный виджет Telegram.')
    now = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    result = {
        'id': post_id, 'source': source, 'capturedAt': now,
        'status': 'ready' if widget.items else ('unsupported' if widget.message else 'unavailable'),
        'items': widget.items, 'externalLinks': widget.external,
    }
    if widget.previews:
        result['unavailableItems'] = widget.previews
        poster = next((item['poster'] for item in widget.previews if item.get('poster')), '')
        if poster:
            result['preview'] = poster
        if any(item.get('tooBig') for item in widget.previews):
            result['note'] = 'Telegram указывает «Media is too big». Для этого видео в публичном виджете доступна только обложка.'
        else:
            result['note'] = 'Публичный виджет Telegram не предоставил адрес файла для всех вложений.'
    elif not widget.items:
        result['note'] = 'В публичном виджете нет доступных медиа.' if widget.message else 'Пост недоступен в публичном виджете Telegram.'
    fingerprint = {'items': result['items'], 'previews': widget.previews}
    result['revision'] = hashlib.sha256(json.dumps(fingerprint, sort_keys=True).encode()).hexdigest()[:20]
    return result


def url_tracking(url, now, previous_url=None, previous_tracking=None, previous_time=None):
    previous_tracking = previous_tracking or {}
    fingerprint = hashlib.sha256(url.encode('utf-8')).hexdigest()
    earlier = hashlib.sha256(previous_url.encode('utf-8')).hexdigest() if previous_url else None
    change = 'first' if not earlier else ('same' if earlier == fingerprint else 'changed')
    tracking = {
        'fingerprint': fingerprint,
        'firstSeenAt': previous_tracking.get('firstSeenAt', previous_time) if change == 'same' else now,
        'change': change, 'previousFingerprint': earlier,
        'previousCapturedAt': previous_time if earlier else None,
    }
    if change == 'changed':
        tracking['previousVersion'] = {
            'url': previous_url, 'fingerprint': earlier,
            'firstSeenAt': previous_tracking.get('firstSeenAt', previous_time),
            'lastSeenAt': previous_time,
        }
    elif change == 'same' and previous_tracking.get('previousVersion'):
        tracking['previousVersion'] = previous_tracking['previousVersion']
    return tracking


def add_comparisons(result, previous=None):
    previous = previous or {}
    previous_time = previous.get('capturedAt')
    now = result['capturedAt']
    result['previousCapturedAt'] = previous_time
    # Each album anchor published by Telegram contains the concrete child message ID.
    all_previous = previous.get('items', []) + previous.get('unavailableItems', [])
    by_key = {(i['messageId'], i['type']): i for i in all_previous}
    all_current = result['items'] + result.get('unavailableItems', [])
    for item in all_current:
        before = by_key.get((item['messageId'], item['type']), {})
        for field in ('url', 'poster'):
            if item.get(field):
                tracking = field + 'Tracking'
                item[tracking] = url_tracking(item[field], now, before.get(field), before.get(tracking), previous_time)
    if result.get('preview'):
        entry = next(i for i in result['unavailableItems'] if i.get('poster') == result['preview'])
        result['previewTracking'] = entry['posterTracking']

    found = {(i['messageId'], i['type']) for i in result['items']}
    confirmed_missing = {(i['messageId'], i['type']) for i in result.get('unavailableItems', []) if i.get('tooBig')}
    missing = [i for i in previous.get('missingItems', []) if (i['messageId'], i['type']) not in found]
    for before in previous.get('items', []):
        key = before['messageId'], before['type']
        if key in found:
            continue
        if key not in confirmed_missing and result['status'] != 'unavailable':
            raise CaptureError('Telegram не предоставил адреса всех ранее доступных файлов. Предыдущий снимок сохранён.')
        missing.append({
            'messageId': before['messageId'], 'type': before['type'], 'change': 'unavailable',
            'previousFingerprint': hashlib.sha256(before['url'].encode('utf-8')).hexdigest(),
            'url': before['url'], 'firstSeenAt': before.get('urlTracking', {}).get('firstSeenAt', previous_time),
            'lastSeenAt': previous_time,
        })
    if missing:
        result['missingItems'] = missing


def write_snapshot(result):
    DESTINATION.mkdir(parents=True, exist_ok=True)
    path = DESTINATION / f"{result['id']}.json"
    handle = tempfile.NamedTemporaryFile(mode='w', dir=DESTINATION, encoding='utf-8', delete=False)
    try:
        with handle:
            json.dump(result, handle, indent=2, ensure_ascii=False)
            handle.write('\n')
        os.replace(handle.name, path)
    finally:
        Path(handle.name).unlink(missing_ok=True)


def save(result):
    path = DESTINATION / f"{result['id']}.json"
    previous = json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
    add_comparisons(result, previous)
    write_snapshot(result)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('post', type=int, choices=POSTS)
    selected = parser.parse_args().post
    try:
        snapshot = capture(selected)
        save(snapshot)
    except HTTPError as error:
        sys.exit(f'Telegram HTTP {error.code}. Снимок не изменён.')
    except (URLError, TimeoutError, OSError, ValueError, CaptureError) as error:
        sys.exit(str(error) if isinstance(error, CaptureError) else 'Не удалось получить снимок. Проверьте сеть и ответ Telegram.')
    print(f"#{selected}: {snapshot['status']}, файлов: {len(snapshot['items'])}.")
