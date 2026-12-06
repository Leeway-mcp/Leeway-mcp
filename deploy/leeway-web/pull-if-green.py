#!/usr/bin/env python3
"""Move /opt/leeway/repo forward on origin/main only to commits that CI passed.

Runs every 10 minutes from cron as the repo owner (docs/OPS-DEPLOY.md). For each new commit on origin/main,
oldest first, the deploy target moves to that commit when:
  - the newest push run of the CI workflow (.github/workflows/ci.yml) on main for that exact commit
    completed with success (queued or in-progress runs are not green; check runs from other apps or
    workflows are never consulted), or
  - it only changes files that the scheduled bots write (an exact list of supply and metrics files, each a
    regular file with valid content; GitHub runs no CI on their pushes) and its parent is the current target.
Anything else waits; a later green commit (CI ran on the whole tree) deploys it. Fast-forward only.

The tip is checked first, so the common case costs one API request. An overlapping run (cron fired while a
slow run still holds the lock) exits at once. Set GITHUB_TOKEN to read the API authenticated (optional).
"""
import json, os, re, subprocess, sys, time, urllib.parse, urllib.request

try:
    import fcntl
except ImportError:  # not POSIX (local development only); the server always has fcntl
    fcntl = None

REPO = '/opt/leeway/repo'
LOCK = None  # default: <REPO>/.git/leeway-pull-if-green.lock
SLUG = 'Leeway-mcp/Leeway-mcp'
API = f'https://api.github.com/repos/{SLUG}'
WORKFLOW = 'ci.yml'
WORKFLOW_PATH = '.github/workflows/ci.yml'
MAX_LOOKUPS = 20  # API requests per run, at most

# Files the scheduled bots (supply.yml, metrics.yml) commit. Exact paths only.
BOT_FILES = (
    'site/api/supply.json',
    'site/api/supply/total.txt',
    'site/api/supply/circulating.txt',
    'site/api/supply/total.json',
    'site/api/supply/circulating.json',
    'site/metrics/latest.json',
    'site/metrics/history.json',
)
BOT_MAX_BYTES = 1 << 20
DECIMAL = re.compile(r'[0-9]{1,40}(?:\.[0-9]{1,40})?\n?')


def git(*args):
    return subprocess.run(['git', '-C', REPO, *args], check=True, capture_output=True, text=True).stdout.strip()


def git_bytes(*args):
    return subprocess.run(['git', '-C', REPO, *args], check=True, capture_output=True).stdout


def log(msg):
    print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), msg, flush=True)


def http_get_json(url):
    headers = {'Accept': 'application/vnd.github+json', 'User-Agent': 'leeway-pull-gate',
               'X-GitHub-Api-Version': '2022-11-28'}
    token = os.environ.get('GITHUB_TOKEN', '').strip()
    if token:
        headers['Authorization'] = f'Bearer {token}'
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=20) as r:
        return json.load(r)


def runs_url(sha):
    q = urllib.parse.urlencode({'head_sha': sha, 'event': 'push', 'branch': 'main', 'per_page': 10})
    return f'{API}/actions/workflows/{WORKFLOW}/runs?{q}'


def ci_green(sha):
    """True: the newest CI push run on main for sha succeeded. False: missing, pending or failed. None: API unusable."""
    try:
        data = http_get_json(runs_url(sha))
        runs = data.get('workflow_runs')
        if not isinstance(runs, list):
            raise ValueError('no workflow_runs')
    except Exception as e:  # API down or rate-limited: deploy nothing this time
        log(f'waiting: GitHub API unavailable ({e.__class__.__name__})')
        return None
    mine = [r for r in runs if isinstance(r, dict)
            and r.get('head_sha') == sha
            and r.get('event') == 'push'
            and r.get('head_branch') == 'main'
            and isinstance(r.get('path'), str)
            and (r['path'] == WORKFLOW_PATH or r['path'].startswith(WORKFLOW_PATH + '@'))
            and (r.get('repository') or {}).get('full_name') == SLUG
            and (r.get('head_repository') or {}).get('full_name') == SLUG]
    if not mine:
        return False

    def num(v):
        return v if isinstance(v, int) and not isinstance(v, bool) else 0

    def order(r):
        return (num(r.get('run_number')), num(r.get('run_attempt')), str(r.get('created_at') or ''))
    newest = max(mine, key=order)
    return newest.get('status') == 'completed' and newest.get('conclusion') == 'success'


def bot_only(sha):
    """True when sha (one parent) only adds or modifies regular files from BOT_FILES, with valid content."""
    parents = git('rev-list', '--parents', '-n', '1', sha).split()[1:]
    if len(parents) != 1:
        return False
    raw = git_bytes('diff-tree', '-r', '-z', '--no-commit-id', '--no-renames', sha).decode('utf-8', 'replace')
    parts = raw.split('\0')
    if parts and parts[-1] == '':
        parts.pop()
    if not parts or len(parts) % 2:
        return False
    for meta, path in zip(parts[0::2], parts[1::2]):
        fields = meta.lstrip(':').split(' ')
        if len(fields) != 5:
            return False
        _old_mode, new_mode, _old_blob, new_blob, status = fields
        if path not in BOT_FILES or new_mode != '100644' or status not in ('A', 'M'):
            return False
        try:
            if int(git('cat-file', '-s', new_blob)) > BOT_MAX_BYTES:
                return False
            text = git_bytes('cat-file', 'blob', new_blob).decode('utf-8')
        except (subprocess.CalledProcessError, ValueError, UnicodeDecodeError):
            return False
        if path.endswith('.json'):
            try:
                json.loads(text)
            except ValueError:
                return False
        elif not DECIMAL.fullmatch(text):
            return False
    return True


def acquire_lock():
    """An open, exclusively locked file, or None when another run holds the lock."""
    path = LOCK or os.path.join(REPO, '.git', 'leeway-pull-if-green.lock')
    fh = open(path, 'a')
    if fcntl is None:
        return fh
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return None
    return fh


def main():
    lock = acquire_lock()
    if lock is None:
        log('skipped: another run is still in progress')
        return 0
    try:
        return run()
    finally:
        lock.close()


def run():
    git('fetch', '-q', 'origin', 'main')
    head = git('rev-parse', 'HEAD')
    tip = git('rev-parse', 'FETCH_HEAD')
    if head == tip:
        return 0
    if subprocess.run(['git', '-C', REPO, 'merge-base', '--is-ancestor', head, tip]).returncode != 0:
        log(f'refused: origin/main {tip[:12]} is not a fast-forward of {head[:12]}')
        return 1
    lookups = {}

    def green(sha):
        if sha not in lookups:
            if len(lookups) >= MAX_LOOKUPS:
                return None
            lookups[sha] = ci_green(sha)
        return lookups[sha]

    tip_green = green(tip)  # a green tip deploys everything before it: one request in the common case
    if tip_green is None:
        return 0
    target = tip if tip_green else head
    if not tip_green:
        for sha in git('rev-list', '--reverse', '--first-parent', f'{head}..{tip}').splitlines():
            parent = git('rev-parse', f'{sha}^')
            if parent == target and bot_only(sha):
                target = sha
                continue
            g = green(sha)
            if g is None:
                break
            if g:
                target = sha
    if target == head:
        log(f'waiting: CI not green for {tip[:12]}')
        return 0
    git('merge', '-q', '--ff-only', target)
    log(f'deployed {target[:12]}' + ('' if target == tip else f' (waiting on {tip[:12]})'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
