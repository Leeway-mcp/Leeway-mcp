# Deploying leeway.icu: pull only after CI is green

leeway.icu is served from `/opt/leeway/repo/site` on the shared VPS (see [deploy/leeway-web/README.md](../deploy/leeway-web/README.md); **never run `deploy/setup.sh` on that host**). Today the repository is updated by an auto-pull every 10 minutes that fetches `origin/main` and resets to it, so a commit on `main` goes live **before** CI has checked it.

For most of the site that is a small risk. For [Break Leeway](BREAK_LEEWAY.md) it is not: the Round 1 dates, prizes, leaderboard and winners are only trustworthy because CI refuses a page or a `community/bounty/rounds/` file that no owner signature backs (`server/scripts/check-site-claims.mjs`, including the history check against the previous `main`). The page also verifies the signatures in the browser, but a bad commit should never reach the server in the first place. So the pull must wait for green CI.

## The change (owner, on the server)

Nothing in this repository changes the server. The owner applies this once, by hand.

1. Find the current auto-pull (a cron line or a systemd timer that runs `git fetch` / `git reset` in `/opt/leeway/repo`):

   ```sh
   grep -rn "opt/leeway/repo" /etc/cron.d /etc/crontab /var/spool/cron 2>/dev/null; systemctl list-timers --all | grep -i leeway
   ```

2. Install the gate script (needs `curl` and `jq`: `apt-get install -y jq`):

   ```sh
   install -d -m 755 /opt/leeway/bin
   cat > /opt/leeway/bin/pull-if-green.sh <<'SH'
   #!/bin/sh
   # Moves /opt/leeway/repo to the newest origin/main commit only when every CI job on that commit succeeded.
   set -eu
   REPO=/opt/leeway/repo
   API=https://api.github.com/repos/Leeway-mcp/Leeway-mcp
   git -C "$REPO" fetch -q --depth 1 origin main
   SHA=$(git -C "$REPO" rev-parse FETCH_HEAD)
   [ "$SHA" = "$(git -C "$REPO" rev-parse HEAD)" ] && exit 0
   RUNS=$(curl -fsS -H 'Accept: application/vnd.github+json' "$API/commits/$SHA/check-runs?per_page=100") || exit 0
   # the CI jobs of .github/workflows/ci.yml: "checks (18)", "checks (22)" and "community"; all completed, all success
   if printf '%s' "$RUNS" | jq -e '[.check_runs[] | select(.name | test("^(checks|community)"))] as $r
        | ($r | length) >= 3 and all($r[]; .status == "completed" and .conclusion == "success")' >/dev/null; then
     git -C "$REPO" reset -q --hard "$SHA"
     echo "$(date -u +%FT%TZ) deployed $SHA"
   else
     echo "$(date -u +%FT%TZ) waiting: CI not green for $SHA"
   fi
   SH
   chmod 755 /opt/leeway/bin/pull-if-green.sh
   /opt/leeway/bin/pull-if-green.sh   # try it once by hand
   ```

3. Replace the old auto-pull with the gate (same 10-minute schedule). For a cron file, the line becomes:

   ```cron
   */10 * * * * root /opt/leeway/bin/pull-if-green.sh >> /var/log/leeway-pull.log 2>&1
   ```

   Keep whatever ownership step the old line had (for example `&& chown -R www-data:www-data /opt/leeway/repo`) after the script. For a systemd timer, point its service's `ExecStart=` at the script instead.

4. Check: `tail /var/log/leeway-pull.log` shows "deployed <sha>" only for commits whose checks are green on GitHub (Actions tab), and "waiting" otherwise.

Notes: the GitHub API is read anonymously (60 requests per hour per IP; the gate makes at most 6). A commit whose CI fails is never deployed; the next green commit is. To deploy by hand in an emergency, run `git -C /opt/leeway/repo reset --hard <sha>` yourself, knowing that it skips the gate.

`deploy/setup.sh` (for a dedicated server, not the shared VPS) installs the same ungated pull; anyone using it should apply the same change.

## Installed version (2026-12-06)

The gate that runs on leeway.icu is [`deploy/leeway-web/pull-if-green.py`](../deploy/leeway-web/pull-if-green.py) (Python 3, no `jq`), installed as `/opt/leeway/bin/pull-if-green.py` and run from `/etc/cron.d/leeway-site` as the repo owner every 10 minutes, logging to `/opt/leeway/pull.log`. Besides green CI it lets through commits that only touch the files the scheduled bots push (`site/api/supply*`, `site/metrics/*.json`), because GitHub runs no CI on those pushes; it fast-forwards only and never resets.
