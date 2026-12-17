/* ==========================================================================
   OFFLINE COPY & RESUME (IndexedDB)
   ========================================================================== */
import { state, settings, RKEY2, syncBatchSeq } from './state.js';
import { $, plural, liveItems, wrapperOf } from './utils.js';
import { toast } from './ui.js';

let restoring = true;
let dbP = null;
let viewT = 0;
let shaT = 0;
let quotaWarned = false;
let shas = {};
const SHA_TTL = 20 * 3600 * 1000;

let progFloor = 0;
let nextFloor = 0;
let pushMeta = null;
let pctW = 0;

export const getProgFloor = () => progFloor;

function db() {
  return dbP || (dbP = new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error('IndexedDB unavailable'));
    let r;
    try { r = indexedDB.open('ghUploaderDB', 1); } catch (e) { return rej(e); }
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('batches', { keyPath: 'id' });
      d.createObjectStore('meta');
    };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { d.close(); dbP = null; };
      res(d);
    };
    r.onerror = () => { dbP = null; rej(r.error); };
  }));
}

function tx(store, mode, fn) {
  return db().then(d => new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    let out;
    try { out = fn(t.objectStore(store)); } catch (e) {
      try { t.abort(); } catch (_) {}
      return rej(e);
    }
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = () => rej(t.error || (out && out.error) || new Error('Storage error'));
    t.onabort = () => rej(t.error || new Error('Storage aborted'));
  }));
}

function storageFail(e) {
  console.warn('Offline copy failed:', e);
  if (quotaWarned) return;
  quotaWarned = true;
  const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''));
  try {
    toast(
      full
        ? 'Not enough free browser storage to keep a copy. The upload still works, but won’t survive a refresh.'
        : 'Could not keep an offline copy. The upload still works, but won’t survive a refresh.',
      'warn'
    );
  } catch (_) {}
}

export async function saveBatches(list) {
  try {
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    } catch (_) {}
    for (const b of list) {
      await tx('batches', 'readwrite', s => s.put({
        id: b.id,
        kind: b.kind,
        name: b.name,
        mode: b.mode,
        items: b.items.map(it => ({ parts: it.parts, size: it.size, blob: it.blob, junk: it.junk }))
      }));
    }
    await writeView();
  } catch (e) {
    storageFail(e);
  }
}

export async function writeView() {
  const view = { order: state.batches.map(b => b.id), mode: {}, removed: {} };
  for (const b of state.batches) {
    view.mode[b.id] = b.mode;
    const r = [];
    b.items.forEach((it, i) => { if (it.removed) r.push(i); });
    if (r.length) view.removed[b.id] = r;
  }
  const keep = new Set(view.order);
  await tx('meta', 'readwrite', s => s.put(view, 'view'));
  const keys = await tx('batches', 'readonly', s => s.getAllKeys());
  const dead = (keys || []).filter(k => !keep.has(k));
  if (dead.length) {
    await tx('batches', 'readwrite', s => { dead.forEach(k => s.delete(k)); });
  }
}

export function persistView() {
  if (restoring) return;
  clearTimeout(viewT);
  viewT = setTimeout(() => { writeView().catch(storageFail); }, 250);
}

export function savePct(p) {
  if (!pushMeta || p <= pushMeta.pct) return;
  pushMeta.pct = p;
  const n = Date.now();
  if (n - pctW < 1000) return;
  pctW = n;
  tx('meta', 'readwrite', s => s.put(pushMeta, 'push')).catch(() => {});
}

export function setPushFlag(on) {
  let p;
  if (on) {
    progFloor = nextFloor;
    nextFloor = 0;
    pushMeta = { msg: $('inMsg').value.trim(), at: Date.now(), pct: progFloor };
    try {
      sessionStorage.setItem(RKEY2, JSON.stringify({
        token: state.token,
        username: state.username,
        repo: state.repo,
        branch: state.branch,
        targetPath: state.targetPath
      }));
    } catch (_) {}
    p = tx('meta', 'readwrite', s => s.put(pushMeta, 'push'));
  } else {
    pushMeta = null;
    progFloor = 0;
    try { sessionStorage.removeItem(RKEY2); } catch (_) {}
    p = tx('meta', 'readwrite', s => s.delete('push'));
  }
  p.catch(() => {});
}

export function cachedSha(it, rk) {
  const h = it && shas[it.key];
  return h && h.k === rk && Date.now() - h.t < SHA_TTL ? { k: h.k, sha: h.sha, persisted: true } : null;
}

export function cacheSha(it, rk, sha) {
  if (!it || !it.key) return;
  shas[it.key] = { k: rk, sha, t: Date.now() };
  clearTimeout(shaT);
  shaT = setTimeout(() => {
    tx('meta', 'readwrite', s => s.put(shas, 'shas')).catch(() => {});
  }, 800);
}

export function clearShas() {
  shas = {};
  clearTimeout(shaT);
  tx('meta', 'readwrite', s => s.delete('shas')).catch(() => {});
}

export async function clearAllSaved() {
  clearTimeout(viewT);
  clearTimeout(shaT);
  shas = {};
  try {
    await tx('batches', 'readwrite', s => s.clear());
    await tx('meta', 'readwrite', s => s.clear());
  } catch (_) {}
}

export async function restoreSaved({ restoreP, testConnection, afterFilesChanged, render, pushToGitHub }) {
  let push = null;
  let count = 0;
  try {
    const [recs, view, sh, p] = await Promise.all([
      tx('batches', 'readonly', s => s.getAll()),
      tx('meta', 'readonly', s => s.get('view')),
      tx('meta', 'readonly', s => s.get('shas')),
      tx('meta', 'readonly', s => s.get('push'))
    ]);
    shas = sh || {};
    push = p || null;
    if (view && recs && recs.length) {
      const byId = new Map(recs.map(r => [r.id, r]));
      const list = [];
      for (const id of view.order || []) {
        const r = byId.get(id);
        if (!r) continue;
        const rm = new Set((view.removed && view.removed[id]) || []);
        const items = r.items.map((it, i) => ({
          parts: it.parts,
          size: it.size,
          blob: it.blob,
          removed: rm.has(i),
          junk: !!it.junk,
          key: id + ':' + i
        }));
        list.push({
          id,
          kind: r.kind,
          name: r.name,
          items,
          wrapper: wrapperOf(items),
          mode: (view.mode && view.mode[id]) || r.mode || 'keep'
        });
        syncBatchSeq(id);
      }
      state.batches = [...list.filter(b => liveItems(b).length), ...state.batches];
    }
  } catch (e) {
    console.warn('Restore failed:', e);
  }
  restoring = false;
  if (state.batches.length) {
    afterFilesChanged();
    count = state.files.length;
  }
  if (!count) {
    if (push) tx('meta', 'readwrite', s => s.delete('push')).catch(() => {});
    return;
  }
  await restoreP.catch(() => {});
  if (push && !state.connected) {
    try {
      const c = JSON.parse(sessionStorage.getItem(RKEY2) || 'null');
      if (c && c.token && c.username && c.repo) {
        state.token = c.token;
        $('inUser').value = c.username;
        $('inRepo').value = c.repo;
        $('inBranch').value = c.branch || 'main';
        if (await testConnection('none', true)) {
          state.targetPath = c.targetPath || '';
          state.connected = true;
          render();
        }
      }
    } catch (_) {}
  }
  if (push && state.connected) {
    nextFloor = Math.min(99, push.pct || 0);
    $('chkReadmeUp').checked = settings.useReadme;
    $('inMsg').value = push.msg || settings.tpl.replace(/\{n\}/g, plural(count, 'file'));
    toast(`Resuming your interrupted upload (${plural(count, 'file')})…`, 'info');
    pushToGitHub();
  } else if (push) {
    toast(`Your last upload was interrupted. ${plural(count, 'file')} restored — connect to GitHub and press Upload to continue.`, 'warn');
  } else {
    toast(`Restored ${plural(count, 'file')} from your last session.`);
  }
}
