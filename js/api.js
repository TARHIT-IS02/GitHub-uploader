/* ==========================================================================
   GITHUB API CLIENT
   ========================================================================== */
import { state, getPushAbort } from './state.js';
import { encPath, wSet, wClear } from './utils.js';

let onLimit = null;
export const setOnLimit = fn => { onLimit = fn; };

export const cancelledErr = () => {
  const e = new Error('Upload cancelled.');
  e.cancelled = true;
  return e;
};

export const sleepC = ms => new Promise((res, rej) => {
  const pa = getPushAbort();
  if (!pa) {
    wSet(res, ms);
    return;
  }
  if (pa.signal.aborted) {
    rej(cancelledErr());
    return;
  }
  const ab = () => {
    wClear(t);
    rej(cancelledErr());
  };
  const t = wSet(() => {
    pa.signal.removeEventListener('abort', ab);
    res();
  }, ms);
  pa.signal.addEventListener('abort', ab, { once: true });
});

export const online = () => (
  navigator.onLine !== false
    ? Promise.resolve()
    : new Promise(r => {
        const pa = getPushAbort();
        const done = () => {
          wClear(t);
          removeEventListener('online', done);
          if (pa) pa.signal.removeEventListener('abort', done);
          r();
        };
        const t = wSet(done, 60000);
        addEventListener('online', done);
        if (pa) pa.signal.addEventListener('abort', done, { once: true });
      })
);

export async function ghFetch(url, options = {}, attempt = 0) {
  const { transient, meta, ...init } = options;
  const pa = getPushAbort();
  const ctl = new AbortController();
  if (pa && pa.signal.aborted) throw cancelledErr();

  const onAbort = () => ctl.abort();
  const cancelled = () => !!(pa && pa.signal.aborted);
  if (pa) pa.signal.addEventListener('abort', onAbort, { once: true });

  const bodyLen = init.body ? (init.body.size !== undefined ? init.body.size : init.body.length) : 0;
  const timer = wSet(() => ctl.abort(), 45000 + Math.floor(bodyLen / 16));

  try {
    let res;
    try {
      res = await fetch(url, {
        ...init,
        signal: ctl.signal,
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${state.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers || {})
        }
      });
    } catch (_) {
      wClear(timer);
      if (cancelled()) throw cancelledErr();
      if (attempt < 3) {
        await online();
        await sleepC(800 * (attempt + 1));
        return ghFetch(url, options, attempt + 1);
      }
      throw new Error('Network error — check your internet connection and try again.');
    }

    wClear(timer);
    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch (_) {}
      const raw = (data && data.message) || '';
      const st = res.status;

      if ((st === 403 || st === 429) && /rate limit|abuse|secondary/i.test(raw) && attempt < 5) {
        let w = (parseInt(res.headers.get('retry-after'), 10) || 0) * 1000;
        if (!w) {
          const reset = +res.headers.get('x-ratelimit-reset') || 0;
          w = res.headers.get('x-ratelimit-remaining') === '0' && reset
            ? reset * 1000 - Date.now() + 1000
            : 15000 * (attempt + 1);
        }
        if (w <= 120000) {
          if (onLimit) onLimit(w);
          await sleepC(Math.max(w, 1000));
          return ghFetch(url, options, attempt + 1);
        }
      }

      if (attempt < 4 && (st >= 500 || (transient && (st === 404 || st === 409)))) {
        await sleepC(1000 * (attempt + 1));
        return ghFetch(url, options, attempt + 1);
      }

      let msg = raw ? `GitHub: ${raw}` : `GitHub API error (${st})`;
      if (st === 401) msg = 'Invalid or expired token. Please check your personal access token.';
      else if (st === 404) msg = 'Not found — check the username, repository, branch, and that your token has access.';
      else if (st === 403 && /rate limit/i.test(raw)) msg = 'GitHub API rate limit exceeded. Please wait a bit and try again.';
      else if (st === 403) msg = `Access denied. ${raw || 'Your token may be missing the "repo" scope.'}`;

      const err = new Error(msg);
      err.status = st;
      err.data = data;
      throw err;
    }

    if (res.status === 204) return null;
    let out;
    try {
      out = await res.json();
    } catch (e) {
      if (cancelled()) throw cancelledErr();
      throw e;
    }
    return meta ? { data: out, link: res.headers.get('link') || '' } : out;
  } finally {
    wClear(timer);
    if (pa) pa.signal.removeEventListener('abort', onAbort);
  }
}

export async function setRef(R, branch, sha, refExists) {
  const enc = encPath(branch);
  if (refExists) {
    return ghFetch(`${R}/git/refs/heads/${enc}`, {
      method: 'PATCH',
      body: JSON.stringify({ sha, force: false })
    });
  }
  try {
    return await ghFetch(`${R}/git/refs`, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha })
    });
  } catch (e) {
    if (e.status === 422) {
      const cur = await ghFetch(`${R}/git/ref/heads/${enc}`).catch(() => null);
      if (cur && cur.object && cur.object.sha === sha) return cur;
    }
    throw e;
  }
}
