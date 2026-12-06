#!/usr/bin/env python3
"""Move /opt/leeway/repo forward on origin/main only to commits that CI passed.

Runs every 10 minutes from cron as the repo owner (docs/OPS-DEPLOY.md). For each new commit on origin/main,
oldest first, the deploy target moves to that commit when:
  - every CI job of .github/workflows/ci.yml on it ("checks (18)", "checks (22)", "community") completed
    with success, or
  - it only changes files that the scheduled bots write (supply and metrics JSON; GitHub runs no CI on their
    pushes) and its parent is the current target.
Anything else waits; a later green commit (CI ran on the whole tree) deploys it. Fast-forward only.
"""
import json, subprocess, sys, time, urllib.request

REPO = '/opt/leeway/repo'
API = 'https://api.github.com/repos/Leeway-mcp/Leeway-mcp'
JOBS = ('checks (18)', 'checks (22)', 'community')
BOT_PATHS = ('site/api/supply.json', 'site/api/supply/', 'site/metrics/latest.json', 'site/metrics/history.json')


def git(*args):
    return subprocess.run(['git', '-C', REPO, *args], check=True, capture_output=True, text=True).stdout.strip()


def log(msg):
    print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), msg, flush=True)


def ci_green(sha):
    req = urllib.request.Request(f'{API}/commits/{sha}/check-runs?per_page=100',
                                 headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'leeway-pull-gate'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            runs = json.load(r).get('check_runs', [])
    except Exception as e:  # API down or rate-limited: deploy nothing this time
        log(f'waiting: GitHub API unavailable ({e.__class__.__name__})')
        return None
    by_name = {}
    for run in runs:
        if run.get('name') in JOBS:
            by_name.setdefault(run['name'], []).append(run)
    if set(by_name) != set(JOBS):
        return False
    # the newest run of each job decides (a re-run replaces an earlier failure)
    newest = [max(rs, key=lambda x: x.get('started_at') or '') for rs in by_name.values()]
    return all(r.get('status') == 'completed' and r.get('conclusion') == 'success' for r in newest)


def bot_only(sha):
    files = [f for f in git('diff-tree', '--no-commit-id', '--name-only', '-r', sha).splitlines() if f]
    return bool(files) and all(any(f == p or (p.endswith('/') and f.startswith(p)) for p in BOT_PATHS) for f in files)


def main():
    git('fetch', '-q', 'origin', 'main')
    head = git('rev-parse', 'HEAD')
    tip = git('rev-parse', 'FETCH_HEAD')
    if head == tip:
        return 0
    if subprocess.run(['git', '-C', REPO, 'merge-base', '--is-ancestor', head, tip]).returncode != 0:
        log(f'refused: origin/main {tip[:12]} is not a fast-forward of {head[:12]}')
        return 1
    commits = git('rev-list', '--reverse', '--first-parent', f'{head}..{tip}').splitlines()
    target = head
    for sha in commits:
        parent = git('rev-parse', f'{sha}^')
        green = ci_green(sha)
        if green is None:
            break
        if green or (parent == target and bot_only(sha)):
            target = sha
    if target == head:
        log(f'waiting: CI not green for {tip[:12]}')
        return 0
    git('merge', '-q', '--ff-only', target)
    log(f'deployed {target[:12]}' + ('' if target == tip else f' (waiting on {tip[:12]})'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
