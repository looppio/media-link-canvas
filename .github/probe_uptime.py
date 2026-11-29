"""Measure frozen media URLs. This job reads snapshots and only writes uptime.json."""
import argparse
import hashlib
import json
import os
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.capture import media_url

ACTIVE_POSTS = (10, 12, 17)
COLD_INTERVAL = 180
RECENT_CHECKS = 48
RECENT_RUNS = 336


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def as_time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def saved_links(directory):
    links = {}
    for path in sorted(directory.glob("*.json")):
        post = read(path)
        items = post["items"] + post.get("unavailableItems", []) + post.get("missingItems", [])
        for item in items:
            for field, kind in (("url", item["type"]), ("poster", "poster")):
                if not item.get(field):
                    continue
                url = media_url(item[field])
                fingerprint = hashlib.sha256(url.encode()).hexdigest()
                tracked = item.get(field + "Tracking", {})
                if tracked.get("fingerprint", fingerprint) != fingerprint:
                    raise ValueError(f"Fingerprint mismatch in {path.name}")
                links.setdefault(fingerprint, {
                    "url": url, "postId": post["id"], "messageId": item["messageId"], "kind": kind,
                    "firstSeenAt": tracked.get("firstSeenAt") or item.get("firstSeenAt") or post["capturedAt"],
                })
    return links


class FrozenURL(HTTPRedirectHandler):
    # A redirect is a result from the saved address. Do not chase a new URL.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe(link):
    request = Request(link["url"], headers={
        "Range": "bytes=0-1", "Cache-Control": "no-cache", "Accept-Encoding": "identity",
        "User-Agent": "looppio-media-link-canvas/1.0",
    })
    status = None
    outcome = "unknown"
    try:
        with build_opener(FrozenURL).open(request, timeout=12) as response:
            status = response.status
            mime = response.headers.get_content_type()
            # A server may ignore Range and return an entire video. Close after two bytes.
            size = len(response.read(2))
            expected = "video/" if link["kind"] == "video" else "image/"
            if status in (200, 206) and size and mime.startswith(expected):
                outcome = "ok"
            detail = f"{mime} · {size} Б"
    except HTTPError as exc:
        status = exc.code
        exc.close()
        if status in (403, 404, 410):
            outcome = "denied"
        detail = f"HTTP {status}"
    except (OSError, HTTPException) as exc:
        # Exception messages can contain full signed URLs; retain only the error class.
        detail = type(getattr(exc, "reason", exc)).__name__
    return {"at": stamp(), "outcome": outcome, "status": status, "detail": detail}


def choose_scope(requested, history, now):
    if requested != "auto":
        return requested
    last_all = next((run["at"] for run in reversed(history["runs"]) if run["scope"] == "all"), None)
    if last_all and as_time(now) - as_time(last_all) < timedelta(minutes=COLD_INTERVAL):
        return "active"
    return "all"


def observe(history, links, results, baseline, scope, at):
    counts = {"ok": 0, "denied": 0, "unknown": 0}
    for fingerprint, sample in results:
        meta = links[fingerprint]
        baseline_at = baseline.get(fingerprint)
        if baseline_at and as_time(baseline_at) > as_time(sample["at"]):
            baseline_at = None
        if fingerprint not in history["links"]:
            history["links"][fingerprint] = {
                **{key: value for key, value in meta.items() if key != "url"},
                "checks": 0, "ok": 0, "lastOkAt": baseline_at, "firstDenied": None, "recent": [],
            }
        record = history["links"][fingerprint]
        record["checks"] += 1
        outcome = sample["outcome"]
        counts[outcome] += 1
        if outcome == "denied" and record["firstDenied"] is None:
            record["firstDenied"] = {
                "at": sample["at"], "status": sample["status"], "previousOkAt": record["lastOkAt"],
            }
        if outcome == "ok":
            record["ok"] += 1
            record["lastOkAt"] = sample["at"]
        record["last"] = sample
        record["recent"].append(sample)
        record["recent"] = record["recent"][-RECENT_CHECKS:]
    history["updatedAt"] = at
    history["runs"].append({"at": at, "scope": scope, "checked": sum(counts.values()), **counts})
    history["runs"] = history["runs"][-RECENT_RUNS:]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scope", choices=("auto", "all", "active"), default="auto")
    args = parser.parse_args()
    data = ROOT / "data"
    destination = data / "uptime.json"
    history = read(destination)
    if history["version"] != 1:
        raise ValueError("Unsupported history schema")
    history.update(activePosts=list(ACTIVE_POSTS), coldIntervalMinutes=COLD_INTERVAL)
    scope = choose_scope(args.scope, history, stamp())
    links = {key: link for key, link in saved_links(data / "posts").items()
             if scope == "all" or link["postId"] in ACTIVE_POSTS}
    if not links:
        raise ValueError("No saved URLs matched this run")
    baseline = {r["fingerprint"]: r["observedAt"] for r in read(data / "baseline.json")["results"]
                if r.get("mediaMatched") and r["status"] in (200, 206)}
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(zip(links, pool.map(probe, links.values())))
    observe(history, links, results, baseline, scope, stamp())
    temp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=data, delete=False)
    try:
        with temp:
            json.dump(history, temp, ensure_ascii=False, separators=(",", ":"))
            temp.write("\n")
        os.replace(temp.name, destination)
    finally:
        Path(temp.name).unlink(missing_ok=True)
    print(json.dumps(history["runs"][-1]))


if __name__ == "__main__":
    main()
