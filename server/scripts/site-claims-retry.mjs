// check-site-claims.mjs, the network part: retry with backoff when the only failures are the version being released
// not being visible yet (its npm version, or a GitHub release asset answering 404).
//
// A push of a release commit starts CI and the Release workflow at the same time. The release, its assets and the npm
// registry's view of a new version can appear a few seconds to minutes after CI reaches the site claims step (v1.9.1:
// the step ran 8 s after the release was created). Such a failure is retried: by default 6 tries over about 5 minutes.
// Any other failure (an offline check, a version that is not the one being released, an unreachable registry, an
// asset that answers something other than 404) fails at once, as before. The step stays blocking: when the last try
// still fails, it fails.

/** Waits between tries, in ms: 15 + 30 + 45 + 60 + 90 s, about 4 minutes of waiting over 6 tries (plus the fetches). */
export const RETRY_DELAYS_MS = [15_000, 30_000, 45_000, 60_000, 90_000];
export const RETRY_TRIES = RETRY_DELAYS_MS.length + 1;

/** Whether the versions an npm check found missing are only the version being released (so npm may not show it yet). */
export const onlyReleaseMissing = (missing, releaseVersion) => Array.isArray(missing) && missing.length > 0 && Boolean(releaseVersion) && missing.every((v) => v === releaseVersion);

/** Whether a download check's answer can be the release not being there yet: a GitHub release URL that answers 404. */
export const releaseAssetPending = (url, status) => status === 404 && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\//.test(String(url));

/**
 * Runs `pass(attempt)` until it has no failure, or a failure that is not retryable, or `tries` passes were made.
 * `pass` returns the network checks as [{ name, ok, extra, retryable }]; `retryable` matters only when `ok` is false.
 * Returns { results (of the last pass), attempts, retried (the retryable failures of the passes before) }.
 */
export async function retryTransient(pass, { tries = RETRY_TRIES, delays = RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} } = {}) {
  const n = Math.max(1, Math.floor(Number(tries) || 1));
  const retried = [];
  let results = [];
  for (let attempt = 1; attempt <= n; attempt++) {
    results = await pass(attempt);
    const failures = results.filter((r) => !r.ok);
    if (!failures.length || failures.some((r) => !r.retryable) || attempt === n) return { results, attempts: attempt, retried };
    const wait = delays[Math.min(attempt - 1, delays.length - 1)] ?? 0;
    retried.push(...failures.map((r) => r.name));
    log(`- try ${attempt} of ${n}: only the release being published is missing (${failures.map((r) => r.name).join('; ')}); trying again in ${Math.round(wait / 1000)} s`);
    await sleep(wait);
  }
  return { results, attempts: n, retried };
}

/** --retries <n> from argv (default 1: one try, no wait, for local runs); CI passes --retries 6. Invalid values are 1. */
export function retriesArg(argv) {
  const i = argv.indexOf('--retries');
  if (i < 0) return 1;
  const v = Number(argv[i + 1]);
  return Number.isInteger(v) && v >= 1 && v <= 20 ? v : 1;
}

/** --retry-delay-ms <n>: every wait n ms instead of RETRY_DELAYS_MS (for tests; 0 to 600000). Default: RETRY_DELAYS_MS. */
export function retryDelaysArg(argv) {
  const i = argv.indexOf('--retry-delay-ms');
  if (i < 0) return RETRY_DELAYS_MS;
  const v = Number(argv[i + 1]);
  return Number.isInteger(v) && v >= 0 && v <= 600_000 ? RETRY_DELAYS_MS.map(() => v) : RETRY_DELAYS_MS;
}
