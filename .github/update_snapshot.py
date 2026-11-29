"""GitHub runner entry point for one explicitly requested snapshot."""

import json
import os
import random
import re
import subprocess
import sys
import time
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from urllib.error import HTTPError, URLError


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools.capture import POSTS, CaptureError, capture, save


def selected_post(event_name, event):
    if event_name == "workflow_dispatch":
        value = event["inputs"]["post_id"]
    elif event_name == "issues" and event["action"] == "opened":
        title = re.fullmatch(r"Refresh media #([1-9][0-9]?)", event["issue"]["title"])
        value = title.group(1) if title else ""
    else:
        value = ""
    if value not in {str(n) for n in POSTS}:
        raise SystemExit("Select a post from the canvas.")
    return int(value)


def git(*args, check=True):
    return subprocess.run(["git", *args], check=check)


def save_snapshot(post_id):
    path = Path("data/posts") / f"{post_id}.json"
    candidate = capture(post_id)
    captured_at = datetime.fromisoformat(candidate["capturedAt"].replace("Z", "+00:00"))
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")

    # The network capture above happens once. Re-run the local comparison
    # against the latest saved version on every retry after a concurrent push.
    for attempt in range(10):
        git("fetch", "--quiet", "--no-tags", "origin", "main")
        git("switch", "--quiet", "--detach", "FETCH_HEAD")
        latest_time = json.loads(path.read_bytes())["capturedAt"]
        if datetime.fromisoformat(latest_time.replace("Z", "+00:00")) >= captured_at:
            print(f"Post {post_id} already has this or a newer capture.")
            return
        save(deepcopy(candidate))
        git("add", "--", str(path))
        git("commit", "--quiet", "-m", f"Refresh links for post {post_id}")
        if git("push", "--quiet", "origin", "HEAD:main", check=False).returncode == 0:
            return
        if attempt < 9:
            time.sleep(min(2 ** attempt, 4) + random.random())
    raise SystemExit("Concurrent updates or repository permissions prevented the commit.")


if __name__ == "__main__":
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
    try:
        save_snapshot(selected_post(os.environ["GITHUB_EVENT_NAME"], event))
    except HTTPError as error:
        sys.exit(f"Telegram returned HTTP {error.code}. The published snapshot was preserved.")
    except CaptureError as error:
        sys.exit(str(error))
    except (URLError, TimeoutError, OSError, ValueError):
        sys.exit("Snapshot could not be captured or saved.")
