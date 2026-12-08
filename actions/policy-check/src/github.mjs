// The few GitHub REST calls the action makes, with the job's GITHUB_TOKEN (pull-requests: write is enough): read the
// pull request's current labels, find the action's own comment by its marker, then update it or create one.

export function github({ token, api = 'https://api.github.com', repo, fetchImpl = globalThis.fetch }) {
  const call = async (method, url, body) => {
    const res = await fetchImpl(url.startsWith('http') ? url : `${api}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'leeway-policy-check',
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) { const e = new Error(`GitHub API ${method} ${url.replace(api, '')}: ${res.status} ${text.slice(0, 300)}`); e.status = res.status; throw e; }
    return { data: text ? JSON.parse(text) : null, link: res.headers.get('link') };
  };
  const next = (link) => /<([^>]+)>;\s*rel="next"/.exec(link ?? '')?.[1] ?? null;
  return {
    /** The pull request's labels now (not when the event fired). */
    async labels(number) {
      const { data } = await call('GET', `/repos/${repo}/pulls/${number}`);
      return (data.labels ?? []).map((l) => l.name);
    },
    /**
     * The comment that carries `marker`, written by a bot (the token's identity: github-actions[bot] for GITHUB_TOKEN),
     * or null. Comments by people that quote the marker are never touched.
     */
    async findComment(number, marker) {
      let url = `/repos/${repo}/issues/${number}/comments?per_page=100`;
      for (let page = 0; url && page < 50; page++) {
        const { data, link } = await call('GET', url);
        const hit = data.find((c) => typeof c.body === 'string' && c.body.startsWith(marker) && c.user?.type === 'Bot');
        if (hit) return hit;
        url = next(link);
      }
      return null;
    },
    /** Updates the action's comment, or creates it. @returns {{url: string, updated: boolean}} */
    async upsertComment(number, marker, body) {
      const old = await this.findComment(number, marker);
      if (old) { const { data } = await call('PATCH', `/repos/${repo}/issues/comments/${old.id}`, { body }); return { url: data.html_url, updated: true }; }
      const { data } = await call('POST', `/repos/${repo}/issues/${number}/comments`, { body });
      return { url: data.html_url, updated: false };
    },
  };
}
