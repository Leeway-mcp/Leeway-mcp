"""Offline tests for deploy/leeway-web/pull-if-green.py (local git repos, fake GitHub API, no network).

Run from the repository root:  python -I -m unittest discover -s deploy/leeway-web/test
"""
import importlib.util, json, os, shutil, subprocess, sys, tempfile, types, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'pull-if-green.py')
SLUG = 'Leeway-mcp/Leeway-mcp'


def load_gate():
    spec = importlib.util.spec_from_file_location('pull_if_green', SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sh(*args, cwd=None, data=None):
    return subprocess.run(args, cwd=cwd, input=data, check=True, capture_output=True, text=True).stdout.strip()


def wf_run(sha, number=1, attempt=1, status='completed', conclusion='success', created='2026-12-06T10:00:00Z',
           path='.github/workflows/ci.yml', event='push', branch='main', repo=SLUG, head_repo=SLUG):
    return {'head_sha': sha, 'run_number': number, 'run_attempt': attempt, 'status': status, 'conclusion': conclusion,
            'created_at': created, 'path': path, 'event': event, 'head_branch': branch,
            'repository': {'full_name': repo}, 'head_repository': {'full_name': head_repo}}


def check_run(name, slug='github-actions'):
    return {'name': name, 'app': {'slug': slug}, 'status': 'completed', 'conclusion': 'success',
            'started_at': '2026-12-06T10:00:00Z'}


class GateTest(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix='pull-gate-')
        self.addCleanup(shutil.rmtree, self.base, ignore_errors=True)
        self.origin = os.path.join(self.base, 'origin')
        self.repo = os.path.join(self.base, 'repo')
        sh('git', 'init', '-q', '-b', 'main', self.origin)
        for k, v in (('user.name', 'x'), ('user.email', 'x@x'), ('core.autocrlf', 'false'), ('commit.gpgsign', 'false')):
            sh('git', '-C', self.origin, 'config', k, v)
        self.write({'site/index.html': '<p>hi</p>\n', 'site/api/supply.json': '{"total": "1"}',
                    'site/api/supply/total.txt': '1', 'site/api/supply/circulating.txt': '1',
                    'site/api/supply/total.json': '{"total": "1"}', 'site/api/supply/circulating.json': '{"c": "1"}',
                    'site/metrics/latest.json': '{}', 'site/metrics/history.json': '[]'})
        sh('git', '-C', self.origin, 'add', '-A')
        sh('git', '-C', self.origin, 'commit', '-qm', 'base')
        sh('git', 'clone', '-q', '-c', 'core.autocrlf=false', self.origin, self.repo)
        self.gate = load_gate()
        self.gate.REPO = self.repo
        self.gate.log = lambda msg: self.logs.append(msg)
        self.logs, self.urls, self.runs, self.check_runs = [], [], {}, {}
        self.api_error = None
        self.gate.http_get_json = self.fake_api
        self.gate.DIST_OUT = os.path.join(self.base, 'no-dist')  # never the real /opt/leeway/site-dist

    # fake GitHub REST API: workflow runs per head_sha; check runs too, so a gate that read them would be caught
    def fake_api(self, url):
        self.urls.append(url)
        if self.api_error:
            raise self.api_error
        from urllib.parse import urlsplit, parse_qs
        u = urlsplit(url)
        if '/check-runs' in u.path:
            sha = u.path.split('/commits/')[1].split('/')[0]
            return {'check_runs': self.check_runs.get(sha, [])}
        self.assertTrue(u.path.endswith(f'/repos/{SLUG}/actions/workflows/ci.yml/runs'), url)
        q = parse_qs(u.query)
        self.assertEqual(q['event'], ['push'])
        self.assertEqual(q['branch'], ['main'])
        self.assertLessEqual(int(q['per_page'][0]), 30)
        return {'workflow_runs': list(self.runs.get(q['head_sha'][0], []))}

    def write(self, files):
        for p, c in files.items():
            full = os.path.join(self.origin, *p.split('/'))
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, 'w', encoding='utf-8', newline='') as fh:
                fh.write(c)

    def commit(self, msg, files=None, index=None, remove=None):
        """files: path -> text; index: path -> (mode, text) staged directly (symlinks, exec bits); remove: paths."""
        if files:
            self.write(files)
            sh('git', '-C', self.origin, 'add', '-A')
        for p, (mode, text) in (index or {}).items():
            blob = sh('git', '-C', self.origin, 'hash-object', '-w', '--stdin', data=text)
            sh('git', '-C', self.origin, 'update-index', '--add', '--cacheinfo', f'{mode},{blob},{p}')
        for p in remove or ():
            sh('git', '-C', self.origin, 'rm', '-q', '--cached', p)
        sh('git', '-C', self.origin, 'commit', '-qm', msg)
        return sh('git', '-C', self.origin, 'rev-parse', 'HEAD')

    def head(self):
        return sh('git', '-C', self.repo, 'rev-parse', 'HEAD')

    def deploy(self):
        before = self.head()
        self.assertEqual(self.gate.main(), 0)
        return self.head() != before

    # --- X-M1: green is decided by the CI workflow run itself ---------------------------------------------
    def test_green_ci_push_run_deploys(self):
        c = self.commit('code', {'site/app.js': 'ok()'})
        self.runs[c] = [wf_run(c)]
        self.assertTrue(self.deploy())
        self.assertEqual(self.head(), c)
        self.assertIn(f'head_sha={c}', self.urls[0])

    def test_check_runs_from_any_app_are_ignored(self):
        c = self.commit('code', {'site/app.js': 'evil()'})
        self.check_runs[c] = [check_run(n, 'some-third-party-app') for n in ('checks (18)', 'checks (22)', 'community')]
        self.check_runs[c] += [check_run(n) for n in ('checks (18)', 'checks (22)', 'community')]
        self.assertFalse(self.deploy())
        self.assertFalse([u for u in self.urls if 'check-runs' in u])

    def test_runs_of_other_workflows_events_branches_repos_are_ignored(self):
        c = self.commit('code', {'site/app.js': 'evil()'})
        self.runs[c] = [wf_run(c, path='.github/workflows/other.yml'), wf_run(c, event='pull_request'),
                        wf_run(c, event='workflow_dispatch'), wf_run(c, branch='feature'),
                        wf_run(c, head_repo='someone/fork'), wf_run(c, repo='someone/fork'),
                        wf_run('0' * 40), wf_run(c, path='.github/workflows/ci.yml.evil'),
                        wf_run(c, path='x/.github/workflows/ci.yml'), wf_run(c, path=None)]
        self.assertFalse(self.deploy())

    def test_run_path_with_ref_suffix_counts(self):
        c = self.commit('code', {'site/app.js': 'ok()'})
        self.runs[c] = [wf_run(c, path='.github/workflows/ci.yml@refs/heads/main')]
        self.assertTrue(self.deploy())

    def test_newest_run_decides_failure_beats_older_success(self):
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c, number=4, created='2026-12-06T11:00:00Z'),
                        wf_run(c, number=5, conclusion='failure', created='2026-12-06T10:00:00Z')]
        self.assertFalse(self.deploy())

    def test_successful_rerun_attempt_replaces_failure(self):
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c, number=5, attempt=2)]  # the API reports the latest attempt of a re-run
        self.assertTrue(self.deploy())

    def test_queued_or_in_progress_rerun_is_not_green(self):
        c = self.commit('code', {'site/app.js': 'x'})
        for status in ('queued', 'in_progress', 'waiting'):
            self.runs[c] = [wf_run(c, number=3), wf_run(c, number=4, status=status, conclusion=None,
                                                        created='2026-12-06T12:00:00Z')]
            self.assertFalse(self.deploy(), status)
        self.runs[c] = [wf_run(c, number=3, attempt=2, status='queued', conclusion=None)]
        self.assertFalse(self.deploy())

    def test_cancelled_or_skipped_is_not_green(self):
        c = self.commit('code', {'site/app.js': 'x'})
        for concl in ('cancelled', 'skipped', 'neutral', 'action_required', None):
            self.runs[c] = [wf_run(c, conclusion=concl)]
            self.assertFalse(self.deploy(), concl)

    def test_api_error_deploys_nothing(self):
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]
        self.api_error = OSError('down')
        self.assertFalse(self.deploy())
        self.api_error = None
        self.assertTrue(self.deploy())

    def test_malformed_api_answer_deploys_nothing(self):
        c = self.commit('code', {'site/app.js': 'x'})
        self.gate.http_get_json = lambda url: {'workflow_runs': 'nope'}
        self.assertFalse(self.deploy())
        self.gate.http_get_json = lambda url: {'workflow_runs': [dict(wf_run(c), run_number='9')]}
        self.assertTrue(self.deploy())  # bad types never crash the gate; the run is otherwise valid

    def test_tip_is_checked_first(self):
        self.commit('a', {'site/a.js': '1'})
        self.commit('b', {'site/b.js': '2'})
        tip = self.commit('c', {'site/c.js': '3'})
        self.runs[tip] = [wf_run(tip)]
        self.assertTrue(self.deploy())
        self.assertEqual(self.head(), tip)
        self.assertEqual(len(self.urls), 1)

    def test_older_green_commit_deploys_when_tip_is_pending(self):
        a = self.commit('a', {'site/a.js': '1'})
        tip = self.commit('b', {'site/b.js': '2'})
        self.runs[a] = [wf_run(a)]
        self.runs[tip] = [wf_run(tip, status='in_progress', conclusion=None)]
        self.assertTrue(self.deploy())
        self.assertEqual(self.head(), a)
        self.assertEqual(len(self.urls), 2)  # tip once (cached), then a

    def test_token_is_sent_only_when_set(self):
        seen = []

        class Resp:
            def __init__(self): self.body = b'{"workflow_runs": []}'
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, *a): return self.body

        def fake_urlopen(req, timeout=0):
            seen.append(req)
            return Resp()
        gate = load_gate()
        gate.urllib.request.urlopen = fake_urlopen
        old = os.environ.pop('GITHUB_TOKEN', None)
        try:
            gate.http_get_json('https://api.github.com/x')
            os.environ['GITHUB_TOKEN'] = 'tok123'
            gate.http_get_json('https://api.github.com/x')
        finally:
            os.environ.pop('GITHUB_TOKEN', None)
            if old is not None:
                os.environ['GITHUB_TOKEN'] = old
        self.assertIsNone(seen[0].get_header('Authorization'))
        self.assertEqual(seen[1].get_header('Authorization'), 'Bearer tok123')

    # --- X-M2: bot-only commits ---------------------------------------------------------------------------
    def test_bot_commit_with_valid_files_deploys_without_ci(self):
        c = self.commit('supply', {'site/api/supply/total.txt': '944560989.7224283', 'site/api/supply/circulating.txt': '5',
                                   'site/api/supply/total.json': '{"total": "9"}', 'site/api/supply.json': '{"a": 1}',
                                   'site/metrics/latest.json': '{"x": 1}', 'site/metrics/history.json': '[1]'})
        self.assertTrue(self.deploy())
        self.assertEqual(self.head(), c)

    def test_bot_prefix_no_longer_accepts_other_files(self):
        self.commit('evil html', {'site/api/supply/x.html': '<script>1</script>'})
        self.assertFalse(self.deploy())

    def test_bot_path_symlink_is_refused(self):
        self.commit('symlink', index={'site/api/supply/total.txt': ('120000', '/etc/caddy/Caddyfile')})
        self.assertFalse(self.deploy())

    def test_bot_path_symlink_with_numeric_looking_target_is_refused(self):
        self.commit('symlink', index={'site/api/supply/total.txt': ('120000', '1')})
        self.assertFalse(self.deploy())

    def test_bot_path_executable_is_refused(self):
        self.commit('exec', index={'site/api/supply/total.txt': ('100755', '1')})
        self.assertFalse(self.deploy())

    def test_bot_json_must_parse(self):
        self.commit('bad json', {'site/metrics/latest.json': '<html>'})
        self.assertFalse(self.deploy())

    def test_bot_txt_must_be_a_plain_decimal(self):
        cases = [(v, False) for v in ('<b>1</b>', '1e5', '-1', '1.2.3', ' 1', '1\n\n', '', chr(0x661), '1.')]
        cases += [(v, True) for v in ('0', '12\n', '944560989.722428300979335944')]
        for value, ok in cases:
            sha = self.commit(f'txt {value!r}', {'site/api/supply/circulating.txt': value})
            sh('git', '-C', self.repo, 'fetch', '-q', 'origin', 'main')
            self.assertIs(self.gate.bot_only(sha), ok, repr(value))
        self.commit('bad', {'site/api/supply/circulating.txt': '<b>1</b>'})
        self.assertFalse(self.deploy())

    def test_bot_deletion_is_refused(self):
        self.commit('delete', remove=['site/api/supply/total.txt'])
        self.assertFalse(self.deploy())

    def test_bot_commit_after_unverified_code_waits(self):
        self.commit('code', {'site/app.js': 'evil()'})
        self.commit('supply', {'site/api/supply/total.txt': '2'})
        self.assertFalse(self.deploy())

    def test_bot_commit_after_green_commit_deploys(self):
        a = self.commit('code', {'site/app.js': 'ok()'})
        self.runs[a] = [wf_run(a)]
        b = self.commit('supply', {'site/api/supply/total.txt': '2\n'})
        self.assertTrue(self.deploy())
        self.assertEqual(self.head(), b)

    # --- overlapping cron runs ----------------------------------------------------------------------------
    def test_overlapping_run_exits_without_fetching(self):
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]

        def busy(fd, op):
            raise BlockingIOError(11, 'locked')
        self.gate.fcntl = types.SimpleNamespace(flock=busy, LOCK_EX=2, LOCK_NB=4)
        self.assertFalse(self.deploy())
        self.assertEqual(self.urls, [])
        self.assertTrue(any('another run' in m for m in self.logs))
        self.gate.fcntl = types.SimpleNamespace(flock=lambda fd, op: None, LOCK_EX=2, LOCK_NB=4)
        self.assertTrue(self.deploy())

    @unittest.skipUnless(os.name == 'posix', 'real flock needs POSIX')
    def test_real_flock_blocks_second_run(self):
        import fcntl
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]
        with open(os.path.join(self.repo, '.git', 'leeway-pull-if-green.lock'), 'a') as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertFalse(self.deploy())
        self.assertTrue(self.deploy())

    # --- the served dist (scripts/site-dist.mjs), opt-in by the marker in DIST_OUT --------------------------
    def dist_setup(self, marker=True, script='pass'):
        self.gate.DIST_OUT = os.path.join(self.base, 'site-dist')
        if marker:
            os.makedirs(self.gate.DIST_OUT, exist_ok=True)
            with open(os.path.join(self.gate.DIST_OUT, '.site-dist'), 'w') as fh:
                fh.write('made by scripts/site-dist.mjs\n')
        self.dist_calls = []
        self.dist_script = script

        def cmd():
            self.dist_calls.append(self.head())
            return [sys.executable, '-I', '-c', self.dist_script]
        self.gate.dist_cmd = cmd

    def stamp(self):
        with open(os.path.join(self.repo, '.git', 'leeway-site-dist.sha')) as fh:
            return fh.read().strip()

    def test_without_marker_no_dist_is_built(self):
        self.dist_setup(marker=False)
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]
        self.assertTrue(self.deploy())
        self.assertEqual(self.dist_calls, [])
        self.assertFalse(os.path.exists(os.path.join(self.repo, '.git', 'leeway-site-dist.sha')))

    def test_marker_rebuilds_once_per_deployed_commit(self):
        self.dist_setup()
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]
        self.assertTrue(self.deploy())
        self.assertEqual(self.dist_calls, [c])
        self.assertEqual(self.stamp(), c)
        self.assertTrue(any(m.startswith(f'dist built {c[:12]}') for m in self.logs))
        self.assertFalse(self.deploy())  # nothing new: no rebuild
        self.assertEqual(self.dist_calls, [c])

    def test_first_run_after_the_switch_builds_the_current_checkout(self):
        self.dist_setup()
        self.assertFalse(self.deploy())  # origin/main did not move, but the dist was never built from HEAD
        self.assertEqual(self.dist_calls, [self.head()])

    def test_failed_build_keeps_the_checkout_logs_why_and_retries(self):
        self.dist_setup(script="import sys; sys.stdout.buffer.write('\\u2715 app/release.json says 1.9.0\\n'.encode()); sys.exit(1)")
        c = self.commit('code', {'site/app.js': 'x'})
        self.runs[c] = [wf_run(c)]
        self.assertEqual(self.gate.main(), 1)
        self.assertEqual(self.head(), c)
        self.assertTrue(any('dist failed' in m and 'release.json' in m for m in self.logs), self.logs)
        self.dist_script = 'pass'
        self.assertEqual(self.gate.main(), 0)
        self.assertEqual(self.dist_calls, [c, c])
        self.assertEqual(self.stamp(), c)

    def test_dist_command_without_node_uses_the_pinned_image_offline(self):
        orig = self.gate.shutil.which
        self.gate.shutil.which = lambda name: None
        self.addCleanup(setattr, self.gate.shutil, 'which', orig)
        cmd = self.gate.dist_cmd()
        self.assertEqual(cmd[:2], ['docker', 'run'])
        self.assertIn('--network', cmd)
        self.assertEqual(cmd[cmd.index('--network') + 1], 'none')
        self.assertIn(f'{self.repo}:/repo:ro', cmd)
        with open(os.path.join(HERE, '..', '..', 'leeway-crew', 'docker-compose.yml'), encoding='utf-8') as fh:
            image = [l.split('image:', 1)[1].split('#')[0].strip() for l in fh if l.strip().startswith('image:')][0]
        self.assertIn(image, cmd)  # the same pinned image as the crew service


if __name__ == '__main__':
    unittest.main()
