/* ==========================================================================
   REPOSITORY MANAGER (browse, select, rename, delete, settings, branches)
   ========================================================================== */
import { API, TOKEN_URL, state } from './state.js';
import { $, ICON, escH, put, fmtSize, encPath, plural, collator, cleanPath, utf8ToBase64 } from './utils.js';
import { ghFetch } from './api.js';
import { toast, openModal, closeModal, confirmBox, promptBox } from './ui.js';
import { render } from './files.js';
import { openConnect, persistCreds, fillRepoSelect, branchError } from './auth.js';

const MG_MAX = 500;
const MG_SORT_KEY = 'ghUploaderMgSort';
const REPO_SORTS = [
  { id: 'pushed-desc', label: 'Newest to oldest (Updated)', short: 'Newest' },
  { id: 'pushed-asc', label: 'Oldest to newest (Updated)', short: 'Oldest' },
  { id: 'created-desc', label: 'Newest to oldest (Created)', short: 'Created ↓' },
  { id: 'created-asc', label: 'Oldest to newest (Created)', short: 'Created ↑' },
  { id: 'name-asc', label: 'Name (A → Z)', short: 'A → Z' },
  { id: 'name-desc', label: 'Name (Z → A)', short: 'Z → A' },
  { id: 'size-desc', label: 'Largest first', short: 'Largest' },
  { id: 'size-asc', label: 'Smallest first', short: 'Smallest' }
];
const FILE_SORTS = [
  { id: 'name-asc', label: 'Name (A → Z)', short: 'A → Z' },
  { id: 'name-desc', label: 'Name (Z → A)', short: 'Z → A' },
  { id: 'size-desc', label: 'Largest first', short: 'Largest' },
  { id: 'size-asc', label: 'Smallest first', short: 'Smallest' }
];
const DT_FMT = new Intl.DateTimeFormat(undefined, {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
});
function fmtRepoDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : DT_FMT.format(d);
}
let savedRepoSort = 'pushed-desc';
try {
  const s = localStorage.getItem(MG_SORT_KEY);
  if (REPO_SORTS.some(x => x.id === s)) savedRepoSort = s;
} catch (_) {}

const mg = {
  view: 'repos',
  repos: [],
  loaded: false,
  busy: false,
  busyOp: false,
  sel: new Set(),
  vis: [],
  q: '',
  repo: null,
  rs: null,
  branch: '',
  branches: [],
  tree: null,
  head: null,
  path: '',
  empty: false,
  seq: 0,
  repoSort: savedRepoSort,
  fileSort: 'name-asc'
};

const RP = r => `${API}/repos/${r.full_name.split('/').map(encodeURIComponent).join('/')}`;
const mgGuard = () => {
  if (state.uploading) {
    toast('Wait for the upload to finish first.', 'warn');
    return false;
  }
  if (mg.busyOp) {
    toast('Another operation is in progress…', 'warn');
    return false;
  }
  return true;
};

const fillSel = (id, list, val, ph) => {
  const s = $(id);
  s.textContent = '';
  if (ph) s.appendChild(new Option('Choose a branch…', ''));
  list.forEach(x => s.appendChild(new Option(x, x)));
  s.value = val || '';
};

const mgSub = () => $('mManage').querySelector('.mb');

async function mgLoadRepos() {
  let url = `${API}/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member`;
  const out = [];
  let n = 0;
  while (url && n < 30) {
    const r = await ghFetch(url, { meta: true });
    out.push(...r.data);
    n++;
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(r.link);
    url = m && m[1].startsWith(API + '/') ? m[1] : null;
  }
  mg.repos = out;
  mg.loaded = true;
}

let mgRefreshing = false;

async function mgReload(opts = {}) {
  const manual = !!opts.manual;
  const rBtn = $('mgRefresh');
  const ic = rBtn ? rBtn.querySelector('.ic') : null;
  if (manual && mgRefreshing) return;
  if (manual) {
    mgRefreshing = true;
    closeMgSort();
    if (rBtn) rBtn.disabled = true;
    if (ic) ic.classList.add('spin');
  }
  mg.busy = true;
  mgRender();
  try {
    await mgLoadRepos();
    if (manual) toast(`Refreshed ${mg.repos.length} ${mg.repos.length === 1 ? 'repository' : 'repositories'}`);
  } catch (e) {
    toast((e && e.message) || 'Could not refresh repositories.', 'err');
  } finally {
    mg.busy = false;
    if (manual) {
      mgRefreshing = false;
      if (rBtn) rBtn.disabled = false;
      if (ic) ic.classList.remove('spin');
    }
    mgRender();
  }
}

async function mgScopes() {
  try {
    const r = await fetch(API + '/user', {
      headers: { Authorization: 'Bearer ' + state.token, Accept: 'application/vnd.github+json' },
      cache: 'no-store'
    });
    const h = r.headers.get('x-oauth-scopes');
    if (h === null) return [];
    const s = h.split(',').map(x => x.trim());
    return ['repo', 'delete_repo', 'workflow'].filter(x => !s.includes(x));
  } catch (_) {
    return [];
  }
}

async function openManager() {
  if (!state.token) {
    openConnect();
    return;
  }
  Object.assign(mg, { view: 'repos', repos: [], loaded: false, repo: null, tree: null, q: '' });
  mg.sel.clear();
  $('mgSearch').value = '';
  closeMgSort();
  openModal('mManage');
  mgRender();
  mgScopes().then(miss => {
    $('mgScope').classList.toggle('hidden', !miss.length);
    put('mgMiss', miss.join(', '));
  });
  await mgReload();
}

async function mgHead() {
  const R = RP(mg.repo);
  const ref = await ghFetch(`${R}/git/ref/heads/${encPath(mg.branch)}`);
  const c = await ghFetch(`${R}/git/commits/${ref.object.sha}`);
  return { commit: ref.object.sha, tree: c.tree.sha };
}

const isDir = k => !!mg.tree && mg.tree.some(x => (x.path === k ? x.type === 'tree' : x.path.startsWith(k + '/')));

async function mgLoadTree() {
  const my = mg.repo;
  const sq = ++mg.seq;
  mg.tree = null;
  mg.empty = false;
  mg.busy = true;
  mgRender();
  let tree = [];
  let empty = false;
  try {
    const h = await mgHead();
    if (sq !== mg.seq) return;
    const t = await ghFetch(`${RP(my)}/git/trees/${h.tree}?recursive=1`);
    if (sq !== mg.seq) return;
    mg.head = h;
    tree = t.tree;
    if (t.truncated) toast('Very large repository — only part of the file list is shown.', 'warn');
  } catch (e) {
    if (sq !== mg.seq) return;
    if (e.status === 409 || (e.status === 404 && !my.size)) empty = true;
    else toast(e.message, 'err');
  }
  mg.tree = tree;
  mg.empty = empty;
  mg.busy = false;
  while (mg.path && !isDir(mg.path)) mg.path = mg.path.split('/').slice(0, -1).join('/');
  mgRender();
}

async function mgOpen(full) {
  const r = mg.repos.find(x => x.full_name === full);
  if (!r) return;
  Object.assign(mg, {
    repo: r,
    view: 'repo',
    path: '',
    q: '',
    branch: r.default_branch || 'main',
    tree: null,
    branches: [r.default_branch || 'main']
  });
  mg.sel.clear();
  $('mgSearch').value = '';
  closeMgSort();
  fillSel('mgBranch', mg.branches, mg.branch);
  mgSub().scrollTop = 0;
  mgLoadTree();
  try {
    const b = (await ghFetch(RP(r) + '/branches?per_page=100')).map(x => x.name);
    if (b.length && mg.repo === r) {
      mg.branches = b;
      if (!b.includes(mg.branch)) {
        mg.branch = b[0];
        mgLoadTree();
      }
      fillSel('mgBranch', b, mg.branch);
    }
  } catch (_) {}
}

const mgRow = (k, label, icon, meta, sub = '') => {
  const on = mg.sel.has(k);
  const nameHtml = sub
    ? `<span class="mg-info"><span class="nm">${escH(label)}</span><span class="mg-dt">${escH(sub)}</span></span>`
    : `<span class="nm">${escH(label)}</span>`;
  return (
    `<div class="row mrow${on ? ' sel' : ''}" data-k="${escH(k)}">` +
    `<button class="ck${on ? ' on' : ''}" data-ck type="button" aria-label="Select ${escH(label)}">${ICON('i-check')}</button>` +
    `${ICON(icon)}${nameHtml}${meta}` +
    `<button class="ibtn bare" data-ed type="button" aria-label="Edit or rename ${escH(label)}">${ICON('i-edit', 'sm')}</button>` +
    `<button class="ibtn bare danger-ic" data-del type="button" aria-label="Delete ${escH(label)}">${ICON('i-trash', 'sm')}</button></div>`
  );
};

function mgEntries() {
  const q = mg.q.toLowerCase();
  const rv = mg.view === 'repo';
  if (!rv) {
    const mode = mg.repoSort;
    const ts = (r, field) => Date.parse(r[field] || r.updated_at || '') || 0;
    const useCreated = mode.startsWith('created-');
    const filtered = mg.repos.filter(r => r.full_name.toLowerCase().includes(q));
    filtered.sort((a, b) => {
      if (mode === 'pushed-desc') return ts(b, 'pushed_at') - ts(a, 'pushed_at');
      if (mode === 'pushed-asc') return ts(a, 'pushed_at') - ts(b, 'pushed_at');
      if (mode === 'created-desc') return ts(b, 'created_at') - ts(a, 'created_at');
      if (mode === 'created-asc') return ts(a, 'created_at') - ts(b, 'created_at');
      if (mode === 'size-desc') return (b.size || 0) - (a.size || 0) || collator.compare(a.name, b.name);
      if (mode === 'size-asc') return (a.size || 0) - (b.size || 0) || collator.compare(a.name, b.name);
      if (mode === 'name-desc') return collator.compare(b.name, a.name) || collator.compare(b.full_name, a.full_name);
      return collator.compare(a.name, b.name) || collator.compare(a.full_name, b.full_name);
    });
    const showSize = mode === 'size-desc' || mode === 'size-asc';
    return filtered.map(r => {
      const dt = fmtRepoDate(useCreated ? r.created_at : (r.pushed_at || r.updated_at));
      const sz = showSize ? fmtSize((r.size || 0) * 1024) : '';
      const dtPart = dt ? `${useCreated ? 'Created' : 'Updated'} ${dt}` : '';
      const sub = [sz, dtPart].filter(Boolean).join(' · ');
      const badges = (r.archived ? '<span class="bdg arc">Archived</span>' : '') + (r.private ? '<span class="bdg priv">Private</span>' : '');
      return {
        k: r.full_name,
        name: r.full_name,
        sub,
        icon: r.private ? 'i-lock' : 'i-repo',
        meta: badges ? `<span class="mg-badges">${badges}</span>` : ''
      };
    });
  }
  if (!mg.tree) return [];
  const fMode = mg.fileSort;
  if (q) {
    const hits = mg.tree.filter(x => x.type !== 'tree' && x.path.toLowerCase().includes(q));
    hits.sort((a, b) => {
      if (fMode === 'size-desc') return (b.size || 0) - (a.size || 0) || collator.compare(a.path, b.path);
      if (fMode === 'size-asc') return (a.size || 0) - (b.size || 0) || collator.compare(a.path, b.path);
      if (fMode === 'name-desc') return collator.compare(b.path, a.path);
      return collator.compare(a.path, b.path);
    });
    return hits
      .slice(0, 300)
      .map(x => ({ k: x.path, name: x.path, sub: '', icon: 'i-file', meta: `<span class="s">${fmtSize(x.size || 0)}</span>` }));
  }
  const pre = mg.path ? mg.path + '/' : '';
  const m = new Map();
  for (const x of mg.tree) {
    if (!x.path.startsWith(pre)) continue;
    const rest = x.path.slice(pre.length);
    const i = rest.indexOf('/');
    const nm = i < 0 ? rest : rest.slice(0, i);
    let e = m.get(nm);
    if (!e) {
      e = { k: pre + nm, name: nm, dir: i >= 0 || x.type === 'tree', size: 0, n: 0 };
      m.set(nm, e);
    }
    if (x.type !== 'tree') {
      e.n++;
      e.size += x.size || 0;
    }
  }
  return [...m.values()]
    .sort((a, b) => {
      if (a.dir !== b.dir) return b.dir - a.dir;
      if (fMode === 'size-desc') return b.size - a.size || collator.compare(a.name, b.name);
      if (fMode === 'size-asc') return a.size - b.size || collator.compare(a.name, b.name);
      if (fMode === 'name-desc') return collator.compare(b.name, a.name);
      return collator.compare(a.name, b.name);
    })
    .map(e => ({
      k: e.k,
      name: e.name,
      sub: '',
      icon: e.dir ? 'i-folder' : 'i-file',
      meta: `<span class="s">${e.dir ? plural(e.n, 'file') : fmtSize(e.size)}</span>`
    }));
}


function closeMgSort() {
  const menu = $('mgSortMenu');
  const btn = $('mgSortBtn');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderMgSort() {
  const btn = $('mgSortBtn');
  const menu = $('mgSortMenu');
  if (!btn || !menu) return;
  const rv = mg.view === 'repo';
  const opts = rv ? FILE_SORTS : REPO_SORTS;
  const cur = rv ? mg.fileSort : mg.repoSort;
  const active = opts.find(o => o.id === cur) || opts[0];
  put('mgSortLbl', active.short);
  menu.innerHTML = opts.map(o => {
    const on = o.id === cur;
    return `<button class="mg-sort-opt${on ? ' on' : ''}" type="button" role="menuitemradio" aria-checked="${on}" data-mgsort="${o.id}"><span>${escH(o.label)}</span>${ICON('i-check', 'sm')}</button>`;
  }).join('');
}

function mgFooter() {
  const n = mg.sel.size;
  const rv = mg.view === 'repo';
  $('mgFoot').classList.toggle('hidden', !n);
  $('mgDel').innerHTML = `${ICON('i-trash', 'sm')}Delete (${n})`;
  $('mgRen').classList.toggle('hidden', n !== 1);
  const sa = $('mgSelAll');
  if (sa) {
    sa.classList.toggle('hidden', !rv || !mg.vis.length);
    const allOn = mg.vis.length && mg.vis.every(k => mg.sel.has(k));
    sa.textContent = allOn ? 'Clear' : 'Select all';
  }
}

function mgRender() {
  const rv = mg.view === 'repo';
  const all = mgEntries();
  const list = all.slice(0, MG_MAX);
  mg.vis = all.map(e => e.k);
  if (!mg.q) {
    const v = new Set(mg.vis);
    for (const k of [...mg.sel]) if (!v.has(k)) mg.sel.delete(k);
  }
  put('tMg', rv ? mg.repo.name : 'Repository manager');
  $('mgBrF').classList.toggle('hidden', !rv);
  if (!rv) {
    $('mgTop').innerHTML = `<div class="mg-bar"><button class="btn primary sm block" id="mgNewR" type="button">${ICON('i-plus', 'sm')}New repository</button></div>`;
  } else {
    const parts = mg.path ? mg.path.split('/') : [];
    $('mgTop').innerHTML =
      `<div class="tree-nav">` +
      (parts.length ? `<button class="tree-up" data-up="1" type="button" aria-label="Go up one folder">${ICON('i-back', 'sm')}<span>Up</span></button>` : '') +
      `<div class="tree-crumbs">` +
      `<button class="tree-crumb${parts.length ? '' : ' current'}" data-cr="0" type="button">${escH(mg.repo.name)}</button>` +
      parts.map((p, i) => `<span class="tree-sep">/</span><button class="tree-crumb${i === parts.length - 1 ? ' current' : ''}" data-cr="${i + 1}" type="button">${escH(p)}</button>`).join('') +
      `</div><span class="tree-summary">${mg.tree ? plural(mg.tree.filter(x => x.type !== 'tree').length, 'file') : ''}</span></div>` +
      `<div class="mg-bar mg-actions"><button class="btn ghost sm" data-act="nf" type="button">${ICON('i-plus', 'sm')}New file</button>` +
      `<button class="btn ghost sm" data-act="set" type="button">${ICON('i-gear', 'sm')}Settings</button>` +
      `<a class="btn ghost sm" href="${escH(mg.repo.html_url)}" target="_blank" rel="noopener noreferrer">GitHub ${ICON('i-ext', 'sm')}</a></div>`;
  }

  const loading = mg.busy && (!rv ? !mg.loaded : !mg.tree);
  $('mgList').innerHTML = loading
    ? `<div class="tree-empty">Loading…</div>`
    : list.length
      ? (rv && mg.path && !mg.q ? `<button class="row up-row" data-up="1" type="button" aria-label="Go up one folder">${ICON('i-back')}<span class="nm">..</span><span class="s">Parent folder</span></button>` : '') +
        list.map(e => mgRow(e.k, e.name, e.icon, e.meta, e.sub)).join('') +
        (all.length > MG_MAX ? `<div class="tree-empty">Showing the first ${MG_MAX} of ${all.length} — use search to narrow down.</div>` : '')
      : `<div class="tree-empty">${mg.q ? 'No matches.' : rv ? (mg.empty ? 'This repository is empty.' : 'This folder is empty.') : 'No repositories found.'}</div>`;
  renderMgSort();
  mgFooter();
}

function mgToggle(k) {
  mg.sel.has(k) ? mg.sel.delete(k) : mg.sel.add(k);
  const on = mg.sel.has(k);
  for (const r of $('mgList').children) {
    if (r.dataset.k === k) {
      r.classList.toggle('sel', on);
      r.querySelector('.ck').classList.toggle('on', on);
      break;
    }
  }
  mgFooter();
}

async function mgCommit(entries, msg) {
  const R = RP(mg.repo);
  const h = await mgHead();
  const t = await ghFetch(`${R}/git/trees`, { method: 'POST', body: JSON.stringify({ base_tree: h.tree, tree: entries }), transient: true });
  const c = await ghFetch(`${R}/git/commits`, { method: 'POST', body: JSON.stringify({ message: msg, tree: t.sha, parents: [h.commit] }), transient: true });
  await ghFetch(`${R}/git/refs/heads/${encPath(mg.branch)}`, { method: 'PATCH', body: JSON.stringify({ sha: c.sha, force: false }) });
}

const under = (x, k) => x.type !== 'tree' && (x.path === k || x.path.startsWith(k + '/'));
const clash = p => mg.tree.some(x => x.type !== 'tree' && (x.path === p || x.path.startsWith(p + '/') || p.startsWith(x.path + '/')));

async function mgDelFiles(keys) {
  if (!mgGuard() || !keys.length || !mg.tree) return;
  const hit = mg.tree.filter(x => keys.some(k => under(x, k)));
  if (!hit.length) {
    toast('Nothing to delete.', 'warn');
    return;
  }
  const one = keys.length === 1;
  if (!await confirmBox(
    one ? `Delete “${keys[0].split('/').pop()}”?` : `Delete ${keys.length} items?`,
    `${plural(hit.length, 'file')} will be removed from the “${mg.branch}” branch of ${mg.repo.name} in one commit. You can still restore them from the commit history.`,
    'Delete',
    'Cancel',
    hit.length >= 50 ? 'DELETE' : undefined
  )) return;

  const totalFiles = mg.tree.filter(x => x.type !== 'tree').length;
  const deletingAll = hit.length >= totalFiles;
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function deleteViaContents(files) {
    let done = 0;
    for (const x of files) {
      done++;
      if (files.length > 1) toast(`Deleting ${done}/${files.length}…`, 'info', { sticky: true });
      let sha = x.sha;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await ghFetch(`${RP(mg.repo)}/contents/${encPath(x.path)}`, {
            method: 'DELETE',
            body: JSON.stringify({
              message: `Delete ${x.path} via GitHub Uploader`,
              sha,
              branch: mg.branch
            })
          });
          break;
        } catch (err) {
          if (err && err.status === 404) break;
          if (err && err.status === 409 && attempt === 0) {
            try {
              const meta = await ghFetch(`${RP(mg.repo)}/contents/${encPath(x.path)}?ref=${encodeURIComponent(mg.branch)}`);
              if (meta && meta.sha) { sha = meta.sha; continue; }
            } catch (_) {}
          }
          throw err;
        }
      }
      if (files.length > 5 && done < files.length) await sleep(120);
    }
  }

  mg.busyOp = true;
  toast(hit.length > 1 ? `Deleting ${plural(hit.length, 'file')}…` : 'Deleting…', 'info', { sticky: true });
  try {
    if (deletingAll && hit.length > 1) {
      // Remove N-1 files in ONE instant commit (GitHub rejects creating an empty tree via Git Trees API),
      // then remove the very last file with a single Contents API DELETE so the repo stays intact.
      const keepLast = hit[0];
      const bulk = hit.slice(1);
      try {
        await mgCommit(
          bulk.map(x => ({ path: x.path, mode: x.mode, type: x.type, sha: null })),
          `Delete ${one ? keys[0] : keys.length + ' items'} via GitHub Uploader`
        );
        await deleteViaContents([keepLast]);
      } catch (e) {
        if (e && (e.status === 422 || e.status === 409)) {
          await deleteViaContents(hit);
        } else {
          throw e;
        }
      }
    } else if (deletingAll) {
      await deleteViaContents(hit);
    } else {
      try {
        await mgCommit(
          hit.map(x => ({ path: x.path, mode: x.mode, type: x.type, sha: null })),
          `Delete ${one ? keys[0] : keys.length + ' items'} via GitHub Uploader`
        );
      } catch (e) {
        if (e && (e.status === 422 || e.status === 409 || hit.length <= 15)) {
          await deleteViaContents(hit);
        } else {
          throw e;
        }
      }
    }
    mg.sel.clear();
    toast(`Deleted ${plural(hit.length, 'file')}`);
    await mgLoadTree();
  } catch (e) {
    let msg = (e && e.message) || 'Could not delete file(s).';
    if (e && e.status === 403 && /rate limit/i.test(msg)) {
      msg = 'GitHub rate limit reached. Wait a moment and try again.';
    } else if (e && (e.status === 401 || e.status === 403)) {
      msg = 'GitHub denied file deletion. Check that your token has the "repo" permission.';
    }
    toast(msg, 'err');
  } finally {
    mg.busyOp = false;
  }
}

async function mgRename(key) {
  if (!mgGuard() || !mg.tree) return;
  const v = await promptBox({
    title: 'Rename or move',
    label: 'New name or path',
    value: key,
    ok: 'Rename',
    check: a => {
      const c = cleanPath(a);
      if (c.err) return 'Name ' + c.err + '.';
      if (c.path === key) return 'That is the same name.';
      if (c.path.startsWith(key + '/')) return 'A folder can’t be moved into itself.';
      return clash(c.path) ? 'Something with that name already exists.' : '';
    }
  });
  if (!v) return;
  const np = cleanPath(v.a).path;
  const entries = [];
  for (const x of mg.tree) {
    if (under(x, key)) {
      entries.push(
        { path: np + x.path.slice(key.length), mode: x.mode, type: x.type, sha: x.sha },
        { path: x.path, mode: x.mode, type: x.type, sha: null }
      );
    }
  }
  mg.busyOp = true;
  toast('Renaming…', 'info', { sticky: true });
  try {
    await mgCommit(entries, `Rename ${key} to ${np} via GitHub Uploader`);
    mg.sel.clear();
    toast('Renamed');
    await mgLoadTree();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    mg.busyOp = false;
  }
}

async function mgNewFile() {
  if (!mgGuard() || !mg.tree) return;
  const v = await promptBox({
    title: 'New file',
    label: 'File path',
    value: mg.path ? mg.path + '/' : '',
    ph: 'folder/notes.txt',
    label2: 'Content (optional)',
    ok: 'Create file',
    check: a => {
      const c = cleanPath(a);
      if (c.err) return 'Path ' + c.err + '.';
      return clash(c.path) ? 'That path already exists or conflicts with a folder.' : '';
    }
  });
  if (!v) return;
  const p = cleanPath(v.a).path;
  mg.busyOp = true;
  toast('Creating…', 'info', { sticky: true });
  try {
    await ghFetch(`${RP(mg.repo)}/contents/${encPath(p)}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: `Create ${p} via GitHub Uploader`,
        content: utf8ToBase64(v.b),
        ...(mg.empty ? {} : { branch: mg.branch })
      })
    });
    toast('File created');
    await mgLoadTree();
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    mg.busyOp = false;
  }
}

function goneRepo(k) {
  state.repos = state.repos.filter(r => r.full_name !== k);
  if (state.username && (state.username + '/' + state.repo).toLowerCase() === k.toLowerCase()) {
    state.connected = false;
    state.repo = '';
    $('inRepo').value = '';
    persistCreds();
  }
  fillRepoSelect(state.repo ? state.username + '/' + state.repo : undefined);
  render();
}

async function mgDelRepos(keys) {
  if (!mgGuard() || !keys.length) return;
  const one = keys.length === 1;
  if (!await confirmBox(
    one ? 'Delete repository?' : `Delete ${keys.length} repositories?`,
    (one ? `“${keys[0]}” will be permanently deleted` : `${keys.length} repositories will be permanently deleted`) +
    ', including all files, branches, commits and issues. This cannot be undone.',
    'Delete forever',
    'Cancel',
    one ? keys[0].split('/')[1] : 'DELETE'
  )) return;

  mg.busyOp = true;
  let ok = 0;
  let bad = 0;
  let denied = false;
  let lastErr = '';
  try {
    for (const [i, k] of keys.entries()) {
      toast(`Deleting ${k}… (${i + 1}/${keys.length})`, 'info', { sticky: true });
      try {
        await ghFetch(RP({ full_name: k }), { method: 'DELETE' });
        ok++;
        mg.repos = mg.repos.filter(r => r.full_name !== k);
        mg.sel.delete(k);
        goneRepo(k);
      } catch (e) {
        bad++;
        lastErr = (e && e.message) || '';
        if (e && (e.status === 403 || e.status === 404)) denied = true;
      }
    }
  } finally {
    mg.busyOp = false;
  }

  if (mg.view === 'repo' && !mg.repos.includes(mg.repo)) mg.view = 'repos';
  if (denied) $('mgScope').classList.remove('hidden');
  toast(
    bad
      ? `${ok} deleted, ${bad} failed.${denied ? ' Ensure your token has the “delete_repo” scope and admin rights.' : (lastErr ? ' ' + lastErr : '')}`
      : one ? 'Repository deleted' : `${ok} repositories deleted`,
    bad ? 'err' : 'ok'
  );
  mgRender();
}

async function rsBranches(r) {
  try {
    const b = (await ghFetch(RP(r) + '/branches?per_page=100')).map(x => x.name);
    if (mg.rs !== r) return;
    fillSel('rsDef', b, r.default_branch);
    fillSel('rsDelBr', b.filter(x => x !== r.default_branch), '', true);
    if (mg.repo === r) {
      mg.branches = b;
      fillSel('mgBranch', b, b.includes(mg.branch) ? mg.branch : b[0]);
    }
  } catch (_) {}
}

function openRepoSet(full) {
  const r = mg.repos.find(x => x.full_name === full);
  if (!r) return;
  mg.rs = r;
  $('rsName').value = r.name;
  $('rsDesc').value = r.description || '';
  $('rsVis').value = r.private ? 'private' : 'public';
  $('rsArc').checked = !!r.archived;
  $('rsNewBr').value = '';
  fillSel('rsDef', [r.default_branch], r.default_branch);
  fillSel('rsDelBr', [], '', true);
  openModal('mRepoSet');
  rsBranches(r);
}

function applyRepo(old, n) {
  const i = mg.repos.findIndex(x => x.full_name === old);
  if (i > -1) mg.repos[i] = n;
  if (mg.repo && mg.repo.full_name === old) mg.repo = n;
  const j = state.repos.findIndex(x => x.full_name === old);
  if (j > -1) state.repos[j] = n;
  if (state.username && (state.username + '/' + state.repo).toLowerCase() === old.toLowerCase()) {
    state.repo = n.name;
    $('inRepo').value = n.name;
    persistCreds();
  }
  fillRepoSelect(state.repo ? state.username + '/' + state.repo : undefined);
  render();
  mgRender();
}

export function initManager() {
  $('mgTokLnk').href = TOKEN_URL;
  $('btnManage').addEventListener('click', openManager);
  $('btnSetMg').addEventListener('click', openManager);

  const mgSortBtn = $('mgSortBtn');
  const mgSortMenu = $('mgSortMenu');
  if (mgSortBtn && mgSortMenu) {
    mgSortBtn.addEventListener('click', e => {
      e.stopPropagation();
      renderMgSort();
      mgSortMenu.classList.toggle('hidden');
      const open = !mgSortMenu.classList.contains('hidden');
      mgSortBtn.setAttribute('aria-expanded', String(open));
    });
    mgSortMenu.addEventListener('click', e => {
      const opt = e.target.closest('[data-mgsort]');
      if (!opt) return;
      const val = opt.dataset.mgsort;
      if (mg.view === 'repo') {
        mg.fileSort = val;
      } else {
        mg.repoSort = val;
        try { localStorage.setItem(MG_SORT_KEY, val); } catch (_) {}
      }
      closeMgSort();
      mgRender();
    });
    document.addEventListener('click', e => {
      if (!mgSortMenu.classList.contains('hidden') && !mgSortMenu.contains(e.target) && !mgSortBtn.contains(e.target)) {
        closeMgSort();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !mgSortMenu.classList.contains('hidden')) {
        closeMgSort();
      }
    });
  }
  $('mgSearch').addEventListener('input', e => { mg.q = e.target.value.trim(); mgRender(); });
  $('mgRefresh').addEventListener('click', async () => {
    if (mg.view === 'repo') {
      if (mgRefreshing) return;
      mgRefreshing = true;
      closeMgSort();
      const rBtn = $('mgRefresh');
      const ic = rBtn ? rBtn.querySelector('.ic') : null;
      if (rBtn) rBtn.disabled = true;
      if (ic) ic.classList.add('spin');
      try {
        await mgLoadTree();
        toast(`Refreshed ${mg.repo ? mg.repo.name : 'files'} (${mg.branch})`);
      } catch (e) {
        toast((e && e.message) || 'Could not refresh files.', 'err');
      } finally {
        mgRefreshing = false;
        if (rBtn) rBtn.disabled = false;
        if (ic) ic.classList.remove('spin');
      }
    } else {
      await mgReload({ manual: true });
    }
  });
  const mgSelAll = $('mgSelAll');
  if (mgSelAll) {
    mgSelAll.addEventListener('click', () => {
      if (mg.view !== 'repo') return;
      const allOn = mg.vis.length && mg.vis.every(k => mg.sel.has(k));
      mg.vis.forEach(k => (allOn ? mg.sel.delete(k) : mg.sel.add(k)));
      mgRender();
    });
  }
  $('mgBack').addEventListener('click', () => {
    closeMgSort();
    if (mg.view === 'repo' && !mg.q) {
      if (mg.path) mg.path = mg.path.split('/').slice(0, -1).join('/');
      else mg.view = 'repos';
      mg.sel.clear();
      mgRender();
      mgSub().scrollTop = 0;
    } else if (mg.q) {
      mg.q = '';
      $('mgSearch').value = '';
      mgRender();
    } else {
      closeModal('mManage');
    }
  });
  $('mgBranch').addEventListener('change', e => {
    if (e.target.value === mg.branch) return;
    mg.branch = e.target.value;
    mg.path = '';
    mg.sel.clear();
    mgLoadTree();
  });
  $('mgTop').addEventListener('click', e => {
    const cr = e.target.closest('[data-cr]');
    const act = e.target.closest('[data-act]');
    if (e.target.closest('[data-up]')) { mg.path = mg.path.split('/').slice(0, -1).join('/'); mg.sel.clear(); mgRender(); mgSub().scrollTop = 0; }
    else if (e.target.closest('#mgNewR')) $('btnNewRepo').click();
    else if (cr) {
      mg.path = mg.path.split('/').slice(0, +cr.dataset.cr).join('/');
      mg.sel.clear();
      mgRender();
    } else if (act) {
      act.dataset.act === 'nf' ? mgNewFile() : openRepoSet(mg.repo.full_name);
    }
  });
  $('mgList').addEventListener('click', e => {
    if (e.target.closest('[data-up]')) { mg.path = mg.path.split('/').slice(0, -1).join('/'); mg.sel.clear(); mgRender(); mgSub().scrollTop = 0; return; }
    const row = e.target.closest('.mrow');
    if (!row) return;
    const k = row.dataset.k;
    const rv = mg.view === 'repo';
    if (e.target.closest('[data-del]')) rv ? mgDelFiles([k]) : mgDelRepos([k]);
    else if (e.target.closest('[data-ed]')) rv ? mgRename(k) : openRepoSet(k);
    else if (e.target.closest('[data-ck]')) mgToggle(k);
    else if (!rv) mgOpen(k);
    else if (!mg.q && isDir(k)) {
      mg.path = k;
      mg.sel.clear();
      mgRender();
      mgSub().scrollTop = 0;
    } else {
      mgToggle(k);
    }
  });
  $('mgDel').addEventListener('click', () => (mg.view === 'repos' ? mgDelRepos([...mg.sel]) : mgDelFiles([...mg.sel])));
  $('mgRen').addEventListener('click', () => {
    const k = [...mg.sel][0];
    mg.view === 'repos' ? openRepoSet(k) : mgRename(k);
  });

  window.addEventListener('gh:repo-created', () => {
    if ($('mManage').classList.contains('open') && mg.view === 'repos') mgReload();
  });

  $('rsSave').addEventListener('click', async () => {
    const r = mg.rs;
    if (!r || !mgGuard()) return;
    const name = $('rsName').value.trim();
    const body = {};
    if (!/^[A-Za-z0-9._-]+$/.test(name) || /^\.+$/.test(name)) {
      toast('Repository names can only use letters, numbers, dots, hyphens and underscores.', 'err');
      return;
    }
    if (name !== r.name) body.name = name;
    const desc = $('rsDesc').value.trim();
    if (desc !== (r.description || '')) body.description = desc;
    const priv = $('rsVis').value === 'private';
    if (priv !== r.private) body.private = priv;
    if ($('rsArc').checked !== !!r.archived) body.archived = $('rsArc').checked;
    const def = $('rsDef').value;
    if (def && def !== r.default_branch) body.default_branch = def;
    if (!Object.keys(body).length) {
      closeModal('mRepoSet');
      return;
    }
    const risky = [];
    if (body.private === false) risky.push('make this repository public');
    if (body.archived) risky.push('archive it (read-only)');
    if (risky.length && !await confirmBox('Apply changes?', 'You are about to ' + risky.join(' and ') + '.', 'Apply')) return;

    const b = $('rsSave');
    b.disabled = true;
    try {
      const n = await ghFetch(RP(r), { method: 'PATCH', body: JSON.stringify(body) });
      applyRepo(r.full_name, n);
      closeModal('mRepoSet');
      toast('Repository updated');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      b.disabled = false;
    }
  });

  $('rsMkBr').addEventListener('click', async () => {
    const r = mg.rs;
    const n = $('rsNewBr').value.trim();
    const e = branchError(n);
    if (!r || !mgGuard()) return;
    if (e) {
      toast(e, 'err');
      return;
    }
    try {
      const ref = await ghFetch(`${RP(r)}/git/ref/heads/${encPath(r.default_branch)}`);
      await ghFetch(`${RP(r)}/git/refs`, { method: 'POST', body: JSON.stringify({ ref: 'refs/heads/' + n, sha: ref.object.sha }) });
      $('rsNewBr').value = '';
      toast(`Branch “${n}” created`);
      rsBranches(r);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('rsRmBr').addEventListener('click', async () => {
    const r = mg.rs;
    const n = $('rsDelBr').value;
    if (!r || !mgGuard()) return;
    if (!n) {
      toast('Choose a branch to delete.', 'warn');
      return;
    }
    if (!await confirmBox('Delete branch?', `The branch “${n}” will be deleted from ${r.name}.`, 'Delete')) return;
    try {
      await ghFetch(`${RP(r)}/git/refs/heads/${encPath(n)}`, { method: 'DELETE' });
      toast(`Branch “${n}” deleted`);
      rsBranches(r);
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('rsDel').addEventListener('click', () => {
    const r = mg.rs;
    if (!r) return;
    closeModal('mRepoSet');
    mgDelRepos([r.full_name]);
  });
}
