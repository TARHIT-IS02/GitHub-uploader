/* ==========================================================================
   PUSH ENGINE (upload, progress ring, keep-alive, retry, cancel)
   ========================================================================== */
import {
  API, MAX_FILE, state, readmeBody, getPushAbort, setPushAbort
} from './state.js';
import { $, ICON, fmtDur, fmtSize, encPath, plural, cleanPath, fullPath, sleep } from './utils.js';
import { ghFetch, setRef, setOnLimit, cancelledErr } from './api.js';
import { toast, openModal, closeModal, showError, confirmBox } from './ui.js';
import { notify, needNotifyAsk, askNotifyModal } from './notifications.js';
import { setPushFlag, savePct, getProgFloor, cachedSha, cacheSha, clearShas, persistView } from './storage.js';
import { rebuildFiles, resetBrowsePaths, render, readmeClash } from './files.js';

export function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = r.result;
      resolve(s.slice(s.indexOf(',') + 1));
    };
    r.onerror = () => reject(r.error || new Error('Could not read file.'));
    r.readAsDataURL(blob);
  });
}

function readmeExtra() {
  const t = readmeBody();
  if (!t || !$('chkReadmeUp').checked || readmeClash()) return null;
  const blob = new Blob([t], { type: 'text/markdown' });
  return { path: 'README.md', parts: ['README.md'], name: 'README.md', size: blob.size, blob, ref: {} };
}

/* ----- Progress Ring & File List ----- */
let progShown = 0;
let progTarget = 0;
let progRaf = 0;
let progT = 0;
let progInt = -1;
let annBucket = -1;
let lastTxtAt = 0;

function progTick(t) {
  const pFill = $('progFill');
  const pRing = $('progRing');
  const pPct = $('progPct');
  const pBar = document.querySelector('#mProg .prog-ring');
  const dt = Math.min(64, t - progT || 16.7);
  const d = progTarget - progShown;
  progT = t;
  progShown = Math.abs(d) < 0.05 ? progTarget : progShown + d * (1 - Math.pow(0.85, dt / 16.7));
  pFill.style.transform = `scaleX(${progShown / 100})`;
  pRing.style.strokeDashoffset = 326.73 * (1 - progShown / 100);
  const r = Math.round(progShown);
  if (r !== progInt) {
    progInt = r;
    pPct.textContent = r;
    pBar.setAttribute('aria-valuenow', String(r));
  }
  progRaf = progShown === progTarget ? 0 : requestAnimationFrame(progTick);
}

function setProgress(pct, text) {
  const pTxt = $('progTxt');
  progTarget = Math.min(100, Math.max(getProgFloor(), pct, 0));
  savePct(progTarget);
  if (progTarget === 0) {
    progShown = 0;
    progInt = -1;
    annBucket = -1;
  }
  if (!progRaf) {
    progT = performance.now();
    progRaf = requestAnimationFrame(progTick);
  }
  const nowT = performance.now();
  const fileTxt = !!text && /^Uploading \d+\/\d+:/.test(text);
  if (text && pTxt.textContent !== text && !(fileTxt && nowT - lastTxtAt < 90)) {
    lastTxtAt = nowT;
    const isFile = /^Uploading \d+\/\d+:/.test(text);
    const bucket = Math.floor(progTarget / 5);
    const announce = !isFile || bucket !== annBucket;
    if (announce) annBucket = bucket;
    pTxt.setAttribute('aria-live', announce ? 'polite' : 'off');
    pTxt.textContent = text;
  }
}

let pushFiles = [];
let progRows = [];
let scrollRow = null;
let scrollRaf = 0;

function renderProgList() {
  const frag = document.createDocumentFragment();
  progRows = [];
  scrollRow = null;
  const tpl = document.createElement('div');
  tpl.className = 'row';
  tpl.innerHTML = '<span class="stat"></span><span class="p"><bdi></bdi></span>';
  tpl.firstChild.innerHTML = ICON('i-circle');
  for (const f of pushFiles) {
    const row = tpl.cloneNode(true);
    row.children[1].firstChild.textContent = fullPath(f.path);
    frag.appendChild(row);
    progRows.push(row);
  }
  const list = $('progList');
  list.textContent = '';
  list.appendChild(frag);
}

const ROW_STATE = {
  uploading: ['i-spinner', 'var(--accent)', 'spin'],
  done: ['i-check', 'var(--accent)', ''],
  error: ['i-x', 'var(--danger)', '']
};

function followRow() {
  scrollRaf = 0;
  const list = $('progList');
  const r = scrollRow;
  if (!r) return;
  const top = r.offsetTop;
  const bot = top + r.offsetHeight;
  if (top < list.scrollTop || bot > list.scrollTop + list.clientHeight) {
    list.scrollTop = top - list.clientHeight / 2;
  }
}

function markRow(i, status) {
  const row = progRows[i];
  if (!row) return;
  const st = row.firstChild;
  const [ic, col, cls] = ROW_STATE[status];
  st.style.color = col;
  st.innerHTML = ICON(ic, cls);
  if (status === 'uploading') {
    scrollRow = row;
    if (!scrollRaf) scrollRaf = requestAnimationFrame(followRow);
  }
}

/* ----- Concurrency Pool & Text Inline Detection ----- */
const BYTE_BUDGET = (navigator.deviceMemory && navigator.deviceMemory <= 4) ? 128 * 1024 * 1024 : 256 * 1024 * 1024;
let conc = 64;

function pool(items, worker) {
  return new Promise((resolve, reject) => {
    let next = 0;
    let active = 0;
    let bytes = 0;
    let err = null;
    const pump = () => {
      if (!err) {
        while (next < items.length && active < conc && (!active || bytes + items[next].f.size <= BYTE_BUDGET)) {
          const it = items[next];
          const k = next++;
          active++;
          bytes += it.f.size;
          worker(it, k)
            .catch(e => { if (!err) err = e; })
            .finally(() => { active--; bytes -= it.f.size; pump(); });
        }
      }
      if (!active && (err || next >= items.length)) err ? reject(err) : resolve();
    };
    pump();
  });
}

const BLOBS = new WeakMap();
const INLINE_MAX = 1048576;
const INLINE_BUDGET = 128 * 1048576;
const TREE_CHUNK = 500;
const TREE_BYTES = 4 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function textOf(f) {
  if (!f.size || f.size > INLINE_MAX) return null;
  try {
    const t = utf8.decode(await f.blob.arrayBuffer());
    return t.includes('\0') ? null : t;
  } catch (_) {
    return null;
  }
}

/* ----- Keep-Alive (Web Lock + Silent WAV + MediaSession + WakeLock) ----- */
let kaLockRelease = null;
let kaAudio = null;
let kaUrl = '';
let wake = null;

function silentWavUrl() {
  if (kaUrl) return kaUrl;
  const sr = 8000;
  const n = sr;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  w(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  w(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, i % 2 ? 1 : -1, true);
  return (kaUrl = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' })));
}

function startKeepAlive() {
  try {
    if (navigator.locks && !kaLockRelease) {
      navigator.locks.request('gh-uploader-upload', () => new Promise(r => { kaLockRelease = r; })).catch(() => {});
    }
  } catch (_) {}
  try {
    if (!kaAudio) {
      kaAudio = new Audio(silentWavUrl());
      kaAudio.loop = true;
      kaAudio.volume = 0.02;
      kaAudio.setAttribute('playsinline', '');
    }
    const p = kaAudio.play();
    if (p && p.catch) p.catch(() => {});
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Uploading to GitHub…',
        artist: 'GitHub Uploader',
        artwork: [{ src: 'assets/images/icon-512.png', sizes: '512x512', type: 'image/png' }]
      });
      navigator.mediaSession.playbackState = 'playing';
      for (const a of ['play', 'pause', 'stop']) {
        try {
          navigator.mediaSession.setActionHandler(a, () => { try { kaAudio && kaAudio.play(); } catch (_) {} });
        } catch (_) {}
      }
    }
  } catch (_) {}
}

function stopKeepAlive() {
  try { if (kaLockRelease) { kaLockRelease(); kaLockRelease = null; } } catch (_) {}
  try { if (kaAudio) kaAudio.pause(); } catch (_) {}
  try {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    }
  } catch (_) {}
}

async function holdAwake() {
  try {
    if (navigator.wakeLock && document.visibilityState === 'visible' && (!wake || wake.released)) {
      const w = await navigator.wakeLock.request('screen');
      if (state.uploading) wake = w;
      else w.release().catch(() => {});
    }
  } catch (_) {}
}

function releaseAwake() {
  try { if (wake) wake.release().catch(() => {}); } catch (_) {}
  wake = null;
  stopKeepAlive();
}

/* ----- Main Push Engine ----- */
export async function pushToGitHub() {
  if (state.uploading || !state.files.length) return;
  if (!state.connected || !state.token || !state.username || !state.repo) {
    toast('Connect to GitHub first.', 'warn');
    return;
  }
  if (state.issues.conflicts.length) {
    toast('Fix the file/folder name clashes first', 'err');
    return;
  }
  const unsafe = state.files.filter(f => {
    const fp = fullPath(f.path);
    const c = cleanPath(fp);
    return c.err || c.path !== fp;
  });
  if (unsafe.length) {
    return showError(
      `${plural(unsafe.length, 'path')} failed the safety check, so nothing was uploaded:\n` +
      unsafe.slice(0, 8).map(f => '• ' + fullPath(f.path)).join('\n'),
      false,
      'Unsafe path blocked'
    );
  }

  state.uploading = true;
  state.done = false;
  setPushFlag(true);
  closeModal('mPreview');
  render();

  const skipped = state.files.filter(f => f.size > MAX_FILE);
  pushFiles = state.files.filter(f => f.size <= MAX_FILE);
  if (!pushFiles.length) {
    state.uploading = false;
    setPushFlag(false);
    render();
    return showError("Every selected file is larger than GitHub's 100 MB limit.");
  }

  const extra = readmeExtra();
  if (extra) pushFiles.push(extra);
  renderProgList();
  $('btnCancelPush').disabled = false;
  setProgress(0, 'Preparing upload…');
  openModal('mProg');

  const { username: owner, repo, branch } = state;
  const R = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const rk = (owner + '/' + repo).toLowerCase();
  const commitMsg = $('inMsg').value.trim() || 'Upload via GitHub Uploader';
  const total = pushFiles.length;
  const totalBytes = pushFiles.reduce((s, f) => s + (f.size || 0), 0);

  let doneBytes = 0, completed = 0, slot = 0, gap = 450, limited = false, inlineBytes = 0;
  let lastT = Date.now(), lastDone = 0, lastB = 0, emaF = 0, emaB = 0;
  const t0 = lastT;
  conc = 64;
  $('progSpeed').textContent = 'Speed: —';
  $('progEta').textContent = 'Calculating…';

  const stats = () => {
    const now = Date.now();
    const dt = (now - lastT) / 1000;
    if (dt < 0.25 || !completed) return;
    const instF = (completed - lastDone) / dt;
    const instB = (doneBytes - lastB) / dt;
    lastT = now;
    lastDone = completed;
    lastB = doneBytes;
    const elapsed = Math.max(0.3, (now - t0) / 1000);
    emaF = emaF ? (emaF * 0.6 + instF * 0.4) : (completed / elapsed);
    emaB = emaB ? (emaB * 0.6 + instB * 0.4) : (doneBytes / elapsed);
    $('progSpeed').textContent = 'Speed: ' + fmtSize(Math.max(0, emaB)) + '/s';
    if (completed >= total) {
      $('progEta').textContent = 'Finalizing…';
    } else {
      const remF = emaF > 0 ? (total - completed) / emaF : 0;
      const remB = (totalBytes > 0 && emaB > 0) ? (totalBytes - doneBytes) / emaB : remF;
      const est = totalBytes > 0 ? (remF * 0.5 + remB * 0.5) : remF;
      $('progEta').textContent = est > 0.4 ? ('~' + fmtDur(est) + ' left') : 'Almost done…';
    }
  };
  const statTimer = setInterval(stats, 300);

  const bump = (f, i) => {
    doneBytes += f.size || 0;
    completed++;
    if (!limited && conc < 96) conc = Math.min(96, conc + 2);
    else if (limited && conc < 16 && completed % 10 === 0) conc++;
    markRow(i, 'done');
    const pct = totalBytes > 0
      ? ((completed / total) * 0.5 + (doneBytes / totalBytes) * 0.5)
      : (completed / total);
    setProgress(8 + pct * 72, `Uploading ${completed}/${total}: ${f.path}`);
  };

  setOnLimit(w => {
    limited = true;
    conc = 6;
    gap = Math.min(900, Math.max(300, Math.floor(w / 4)));
    setProgress(progTarget, `GitHub asked to slow down — resuming in ${Math.ceil(w / 1000)}s…`);
  });

  const gate = async () => {
    if (!limited) return;
    const now = Date.now();
    const at = Math.max(now, slot);
    slot = at + gap;
    if (at > now) await sleep(at - now);
  };

  const uploadBlob = async f => {
    await gate();
    let b64 = await toBase64(f.blob);
    const body = new Blob(['{"encoding":"base64","content":"', b64, '"}'], { type: 'application/json' });
    b64 = null;
    const res = await ghFetch(`${R}/git/blobs`, { method: 'POST', transient: true, body });
    if (f.ref) {
      BLOBS.set(f.ref, { k: rk, sha: res.sha });
      cacheSha(f.ref, rk, res.sha);
    }
    return res.sha;
  };

  setPushAbort(new AbortController());
  try {
    holdAwake();
    startKeepAlive();
    setProgress(2, 'Checking branch…');

    let baseCommit = null;
    let baseTree = null;
    let refExists = false;

    const loadBase = async name => {
      const ref = await ghFetch(`${R}/git/ref/heads/${encPath(name)}`);
      const c = await ghFetch(`${R}/git/commits/${ref.object.sha}`);
      return { sha: ref.object.sha, tree: c.tree.sha };
    };

    try {
      const b = await loadBase(branch);
      baseCommit = b.sha;
      baseTree = b.tree;
      refExists = true;
    } catch (e) {
      if (e.status !== 404 && e.status !== 409) throw e;
      try {
        const b = await loadBase(state.defaultBranch || 'main');
        baseCommit = b.sha;
        baseTree = b.tree;
      } catch (e2) {
        if (e2.status !== 404 && e2.status !== 409) throw e2;
        baseCommit = null;
      }
    }

    const remaining = pushFiles.map((f, i) => ({ f, i }));
    let finalSha = null;

    if (!baseCommit) {
      const defB = state.defaultBranch || 'main';
      if (branch !== defB) {
        const go = await confirmBox(
          'Empty repository',
          `This repository is empty. GitHub will create its first commit on “${defB}”. Your upload will then be placed on “${branch}”. Continue?`,
          'Continue'
        );
        if (!go) throw cancelledErr();
      }
      const { f, i } = remaining.shift();
      setProgress(5, 'Initialising empty repository…');
      markRow(i, 'uploading');
      const content = await toBase64(f.blob);
      const url = `${R}/contents/${encPath(fullPath(f.path))}`;
      let res;
      try {
        res = await ghFetch(url, { method: 'PUT', body: JSON.stringify({ message: commitMsg, content, branch }) });
      } catch (e) {
        const why = (e.data && e.data.message) || '';
        if (!([404, 409, 422].includes(e.status) && /branch|ref/i.test(why))) throw e;
        res = await ghFetch(url, { method: 'PUT', body: JSON.stringify({ message: commitMsg, content }) });
      }
      bump(f, i);
      baseCommit = res.commit.sha;
      baseTree = res.commit.tree.sha;
      finalSha = baseCommit;
      try {
        await ghFetch(`${R}/git/ref/heads/${encPath(branch)}`);
        refExists = true;
      } catch (e) {
        if (e.status !== 404 && e.status !== 409) throw e;
        refExists = false;
      }
    }

    if (remaining.length) {
      const entries = new Array(remaining.length);
      await pool(remaining, async ({ f, i }, k) => {
        markRow(i, 'uploading');
        try {
          const e = { path: fullPath(f.path), f };
          const hit = BLOBS.get(f.ref) || cachedSha(f.ref, rk);
          if (hit && hit.k === rk) {
            e.sha = hit.sha;
            if (hit.persisted) e.cached = true;
          } else {
            const t = await textOf(f);
            if (t !== null && inlineBytes + t.length <= INLINE_BUDGET) {
              inlineBytes += t.length;
              e.content = t;
            } else {
              e.sha = await uploadBlob(f);
            }
          }
          entries[k] = e;
          bump(f, i);
        } catch (err) {
          markRow(i, 'error');
          if (err && err.cancelled) throw err;
          throw new Error(`Failed uploading "${f.path}": ${err.message}`);
        }
      });

      const chunks = [];
      let cur = [];
      let cb = 0;
      for (const e of entries) {
        const sz = e.content ? e.content.length : 0;
        if (cur.length && (cur.length >= TREE_CHUNK || cb + sz > TREE_BYTES)) {
          chunks.push(cur);
          cur = [];
          cb = 0;
        }
        cur.push(e);
        cb += sz;
      }
      if (cur.length) chunks.push(cur);

      const mkTree = async (base, chunk) => {
        const send = () => ghFetch(`${R}/git/trees`, {
          method: 'POST',
          transient: true,
          body: JSON.stringify({
            base_tree: base,
            tree: chunk.map(e => ({
              path: e.path,
              mode: '100644',
              type: 'blob',
              ...(e.sha ? { sha: e.sha } : { content: e.content })
            }))
          })
        });
        try {
          return (await send()).sha;
        } catch (err) {
          const inl = chunk.filter(e => !e.sha || e.cached);
          if (!inl.length || ![400, 404, 422].includes(err.status)) throw err;
          await pool(inl.map(e => ({ f: e.f, e })), async ({ f, e }) => {
            e.sha = await uploadBlob(f);
            e.cached = false;
            delete e.content;
          });
          return (await send()).sha;
        }
      };

      const publish = async () => {
        $('btnCancelPush').disabled = false;
        let tree = baseTree;
        for (let c = 0; c < chunks.length; c++) {
          setProgress(80 + ((c + 1) / chunks.length) * 10, 'Creating tree…');
          tree = await mkTree(tree, chunks[c]);
        }
        setProgress(93, 'Creating commit…');
        const commit = await ghFetch(`${R}/git/commits`, {
          method: 'POST',
          transient: true,
          body: JSON.stringify({ message: commitMsg, tree, parents: [baseCommit] })
        });
        setProgress(97, 'Updating branch…');
        $('btnCancelPush').disabled = true;
        await setRef(R, branch, commit.sha, refExists);
        return commit.sha;
      };

      try {
        finalSha = await publish();
      } catch (err) {
        let last = err;
        let tries = 0;
        for (;;) {
          if (!(refExists && last.status === 422) || tries >= 3) throw last;
          tries++;
          const b = await loadBase(branch);
          baseCommit = b.sha;
          baseTree = b.tree;
          try {
            finalSha = await publish();
            break;
          } catch (e2) {
            last = e2;
          }
        }
      }
    } else if (!refExists) {
      await setRef(R, branch, finalSha, false);
    }

    setProgress(100, 'Done!');
    await sleep(160);
    state.uploading = false;
    state.done = true;

    let summary = `${plural(total, 'file')} committed to ${owner}/${repo} on “${branch}”.`;
    if (skipped.length) summary += ` ${plural(skipped.length, 'file')} over 100 MB skipped.`;
    if (extra) summary += ' Includes your saved README.md.';
    $('okTxt').textContent = summary;

    notify(
      'Upload complete',
      `${plural(total, 'file')} pushed to ${owner}/${repo} (${branch})` +
      (skipped.length ? ` · ${skipped.length} skipped (over 100 MB)` : ''),
      'gh-upload'
    );
    $('okCommit').href = `https://github.com/${owner}/${repo}/commit/${finalSha}`;
    $('okRepo').href = `https://github.com/${owner}/${repo}/tree/${encPath(branch)}`;
    state.batches = [];
    rebuildFiles();
    persistView();
    clearShas();
    resetBrowsePaths();
    closeModal('mProg');
    openModal('mOk');
  } catch (err) {
    state.uploading = false;
    if (err && err.cancelled) {
      if ($('mProg').classList.contains('open')) closeModal('mProg');
      toast('Upload cancelled', 'warn');
    } else {
      showError(err.message || 'Unexpected error while pushing to GitHub.', true);
      notify(
        'Upload failed',
        ((err && err.message) || 'Unexpected error while pushing to GitHub.').split('\n')[0].slice(0, 140) + ' — tap to retry',
        'gh-upload'
      );
    }
  } finally {
    clearInterval(statTimer);
    state.uploading = false;
    setOnLimit(null);
    setPushAbort(null);
    releaseAwake();
    setPushFlag(false);
    render();
  }
}

export function initUpload() {
  document.addEventListener('visibilitychange', () => {
    if (!state.uploading) return;
    if (kaAudio && kaAudio.paused) startKeepAlive();
    if (document.visibilityState === 'visible') holdAwake();
  });

  $('btnPush').addEventListener('click', async () => {
    if (state.uploading) return;
    if (needNotifyAsk()) await askNotifyModal();
    pushToGitHub();
  });

  $('btnRetry').addEventListener('click', () => {
    closeModal('mErr');
    pushToGitHub();
  });

  $('btnCancelPush').addEventListener('click', async () => {
    const pa = getPushAbort();
    if (!pa || pa.signal.aborted || $('btnCancelPush').disabled) return;
    const ok = await confirmBox(
      'Cancel upload?',
      'Files already uploaded to GitHub as blobs are harmless; no commit is made until the very end.',
      'Cancel upload',
      'Keep uploading'
    );
    const curPa = getPushAbort();
    if (ok && curPa && !curPa.signal.aborted && !$('btnCancelPush').disabled) curPa.abort();
  });

  addEventListener('beforeunload', e => {
    if (state.uploading || state.busy > 0) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  $('btnCopyErr').addEventListener('click', async () => {
    let t = $('errTxt').textContent || '';
    if (state.token && state.token.length > 8) t = t.split(state.token).join('•••');
    let ok = false;
    try {
      await navigator.clipboard.writeText(t);
      ok = true;
    } catch (_) {
      try {
        const ta = document.createElement('textarea');
        ta.value = t;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (__) {}
    }
    toast(ok ? 'Details copied' : 'Could not copy — select the text and copy it manually.', ok ? 'ok' : 'warn');
  });
}
