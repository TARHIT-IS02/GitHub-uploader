/* ==========================================================================
   FILE MODEL, TREE VIEWS, SOURCES PANEL & PREVIEW MODAL
   ========================================================================== */
import {
  state, settings, MAX_FILE, WARN_FILE,
  getFilesVer, setFiles, nextBatchId, savedReadme
} from './state.js';
import {
  $, ICON, mkEl, put, fmtSize, plural, collator, encPath,
  cleanPath, splitPath, normPath, isJunkName, skipped, liveItems, wrapperOf, mkItem, fullPath
} from './utils.js';
import { toast, openModal, closeModal } from './ui.js';
import { persistView } from './storage.js';

let selectedBrowsePath = '';
let previewBrowsePath = '';
let pvMode = 'tree';
let treeInit = false;
const treeCollapsed = new Set();

export const resetBrowsePaths = () => {
  selectedBrowsePath = '';
  previewBrowsePath = '';
};

export function makeBatch(kind, name, raw) {
  const items = [];
  const rejected = [];
  for (const r of raw) {
    const c = cleanPath(r.rel);
    if (c.err) {
      rejected.push({ path: String(r.rel), reason: c.err });
      continue;
    }
    items.push({ parts: c.parts, size: r.size, blob: r.blob, removed: false, junk: isJunkName(c.path) });
  }
  const wrapper = wrapperOf(items);
  const batch = { id: nextBatchId(), kind, name, items, wrapper, mode: kind === 'folder' ? 'strip' : 'keep' };
  items.forEach((it, i) => { it.key = batch.id + ':' + i; });
  return { batch, rejected };
}

export const itemPath = (b, it) => (b.wrapper && b.mode === 'strip' ? it.parts.slice(1).join('/') : it.parts.join('/'));

function findConflicts(paths) {
  const dirs = new Set();
  const out = [];
  for (const p of paths) {
    const s = p.split('/');
    for (let i = 1; i < s.length; i++) dirs.add(s.slice(0, i).join('/'));
  }
  for (const p of paths) if (dirs.has(p)) out.push(p);
  return out;
}

function findCaseCollisions(paths) {
  const seen = new Map();
  const out = [];
  const dirsDone = new Set();
  const note = p => {
    const lo = p.toLowerCase();
    const prev = seen.get(lo);
    if (prev === undefined) seen.set(lo, p);
    else if (prev !== p && out.length < 5) out.push([prev, p]);
  };
  for (const p of paths) {
    const s = p.split('/');
    for (let i = 1; i < s.length; i++) {
      const d = s.slice(0, i).join('/');
      if (!dirsDone.has(d)) {
        dirsDone.add(d);
        note(d);
      }
    }
    note(p);
  }
  return out;
}

let sizeMemo = [-1, 0];
export function totalSize() {
  const ver = getFilesVer();
  if (sizeMemo[0] !== ver) {
    let s = 0;
    for (const f of state.files) s += f.size || 0;
    sizeMemo = [ver, s];
  }
  return sizeMemo[1];
}

export function rebuildFiles() {
  const map = new Map();
  const issues = { replaced: 0, conflicts: [], caseClashes: [] };
  for (const b of state.batches) b.wrapper = wrapperOf(b.items);
  for (const b of state.batches) {
    for (const it of b.items) {
      if (it.removed || skipped(it)) continue;
      const path = itemPath(b, it);
      if (map.has(path)) issues.replaced++;
      const f = mkItem(path, it.size, it.blob);
      f.ref = it;
      f.batch = b;
      map.set(path, f);
    }
  }
  const files = [...map.values()];
  issues.conflicts = findConflicts(files.map(f => f.path));
  issues.caseClashes = findCaseCollisions(files.map(f => f.path));
  state.issues = issues;
  setFiles(files);
}

export function afterFilesChanged() {
  rebuildFiles();
  persistView();
  selectedBrowsePath = clampBrowsePath(selectedBrowsePath);
  previewBrowsePath = clampBrowsePath(previewBrowsePath);
  render();
  if ($('mPreview').classList.contains('open')) {
    if (!state.files.length) closeModal('mPreview');
    else renderPreview();
  }
}

/* ----- List Row Templates & Chunked Renderer ----- */
const T = (() => {
  const mk = (tag, cls, html) => {
    const e = document.createElement(tag);
    e.className = cls;
    e.innerHTML = html;
    return e;
  };
  const t = {
    file: mk('div', 'row', ICON('i-file') + '<span class="p"><bdi></bdi></span><span class="s"></span>'),
    rm: mk('button', 'ibtn bare', ICON('i-x', 'sm')),
    dir: mk('button', 'row tree-folder-row', ICON('i-folder') + '<span class="tree-folder-name"></span><span class="tree-folder-meta"></span>'),
    empty: mk('div', 'tree-empty', '')
  };
  t.rm.type = 'button';
  t.rm.setAttribute('aria-label', 'Remove file');
  t.dir.type = 'button';
  return t;
})();

function fileRow(f, removable, nameOnly) {
  const row = T.file.cloneNode(true);
  const full = fullPath(f.path);
  const p = row.children[1];
  p.title = full;
  p.firstChild.textContent = nameOnly ? f.name : full;
  row.children[2].textContent = fmtSize(f.size);
  if (f.size > MAX_FILE) row.classList.add('bad');
  row._f = f;
  if (removable) row.appendChild(T.rm.cloneNode(true));
  return row;
}

function folderRow(d) {
  const row = T.dir.cloneNode(true);
  const name = row.children[1];
  row.setAttribute('aria-label', `Open folder ${d.name}`);
  name.textContent = d.name;
  name.title = d.name;
  row.children[2].textContent = `${plural(d.fileCount, 'file')} · ${fmtSize(d.size)}`;
  row._dir = d.path;
  return row;
}

function emptyRow(text) {
  const e = T.empty.cloneNode(false);
  e.textContent = text;
  return e;
}

function bindList(el) {
  el.addEventListener('click', e => {
    const ctx = el._ctx;
    const btn = e.target.closest('button');
    if (!ctx || !btn || !el.contains(btn)) return;
    const row = btn.closest('.row');
    if (!row) return;
    if (btn.classList.contains('ibtn')) {
      if (row._f && ctx.remove) ctx.remove(row._f);
    } else if (row._dir !== undefined) {
      ctx.go(row._dir);
    }
  });
}

function fillList(el, items, make, view) {
  const keep = el._view === view ? el.scrollTop : 0;
  el._view = view;
  const tok = (el._tok = (el._tok || 0) + 1);
  el.textContent = '';
  let i = 0;
  const step = () => {
    if (el._tok !== tok) return;
    const end = Math.min(i + (i ? 300 : 80), items.length);
    const frag = document.createDocumentFragment();
    for (; i < end; i++) frag.appendChild(make(items[i]));
    el.appendChild(frag);
    if (keep) el.scrollTop = keep;
    if (i < items.length) requestAnimationFrame(step);
  };
  step();
}

function pathIsPresent(path) {
  if (!path) return true;
  const prefix = path + '/';
  return state.files.some(f => f.path === path || f.path.startsWith(prefix));
}

function clampBrowsePath(path) {
  let cur = normPath(path) || '';
  while (cur && !pathIsPresent(cur)) cur = splitPath(cur).slice(0, -1).join('/');
  return cur;
}

function getTreeChildren(currentPath) {
  const cur = splitPath(currentPath);
  const n = cur.length;
  const dirs = new Map();
  const files = [];
  outer: for (const f of state.files) {
    const parts = f.parts;
    if (parts.length <= n) continue;
    for (let i = 0; i < n; i++) if (parts[i] !== cur[i]) continue outer;
    if (parts.length === n + 1) {
      files.push(f);
      continue;
    }
    const name = parts[n];
    let d = dirs.get(name);
    if (!d) {
      d = { name, path: parts.slice(0, n + 1).join('/'), fileCount: 0, size: 0 };
      dirs.set(name, d);
    }
    d.fileCount++;
    d.size += f.size || 0;
  }
  const folders = [...dirs.values()].sort((a, b) => collator.compare(a.name, b.name));
  files.sort((a, b) => collator.compare(a.name, b.name));
  return { folders, files };
}

function renderTreeNav(nav, currentPath, summary, go) {
  nav.textContent = '';
  const parts = splitPath(currentPath);
  if (parts.length) {
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'tree-up';
    up.setAttribute('aria-label', 'Go up one folder');
    up.innerHTML = `${ICON('i-back', 'sm')}<span>Up</span>`;
    const parentPath = parts.slice(0, -1).join('/');
    up.addEventListener('click', () => go(parentPath));
    nav.appendChild(up);
  }
  const crumbs = document.createElement('div');
  crumbs.className = 'tree-crumbs';
  const root = document.createElement('button');
  root.type = 'button';
  root.className = 'tree-crumb' + (parts.length ? '' : ' current');
  root.textContent = 'Folders';
  root.disabled = !parts.length;
  root.addEventListener('click', () => go(''));
  crumbs.appendChild(root);

  let built = '';
  parts.forEach((part, i) => {
    const sep = document.createElement('span');
    sep.className = 'tree-sep';
    sep.textContent = '/';
    crumbs.appendChild(sep);
    built = built ? built + '/' + part : part;
    const crumb = document.createElement('button');
    crumb.type = 'button';
    crumb.className = 'tree-crumb' + (i === parts.length - 1 ? ' current' : '');
    crumb.textContent = part;
    crumb.title = built;
    if (i === parts.length - 1) crumb.disabled = true;
    else {
      const target = built;
      crumb.addEventListener('click', () => go(target));
    }
    crumbs.appendChild(crumb);
  });

  const meta = document.createElement('span');
  meta.className = 'tree-summary';
  meta.textContent = summary;
  nav.append(crumbs, meta);
}

function renderTree(el, nav, currentPath, { go, remove, search = '' }) {
  const cur = clampBrowsePath(currentPath || '');
  const q = search.trim().toLowerCase();
  const items = [];
  el._ctx = { go, remove };

  if (q) {
    const matches = state.files
      .filter(f => fullPath(f.path).toLowerCase().includes(q))
      .sort((a, b) => collator.compare(a.path, b.path));
    nav.textContent = '';
    const label = document.createElement('span');
    label.className = 'tree-crumb current';
    label.textContent = 'Search results';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'tree-crumb';
    clear.textContent = 'Clear search';
    clear.addEventListener('click', () => go(''));
    const meta = document.createElement('span');
    meta.className = 'tree-summary';
    meta.textContent = plural(matches.length, 'match');
    nav.append(label, clear, meta);
    if (matches.length) for (const f of matches) items.push({ f, nameOnly: false });
    else items.push('No files match your search.');
  } else {
    const { folders, files } = getTreeChildren(cur);
    renderTreeNav(nav, cur, `${plural(folders.length, 'folder')} · ${plural(files.length, 'file')}`, go);
    if (cur) items.push({ up: cur.split('/').slice(0, -1).join('/') });
    if (!folders.length && !files.length && !cur) items.push('This folder is empty.');
    for (const d of folders) items.push({ dir: d });
    for (const f of files) items.push({ f, nameOnly: true });
  }

  const removable = !!remove;
  fillList(
    el,
    items,
    it => {
      if (typeof it === 'string') return emptyRow(it);
      if (it.up !== undefined) {
        const r = mkEl('button', 'row folder up-row');
        r.type = 'button';
        r._dir = it.up;
        r.setAttribute('aria-label', 'Go up one folder');
        r.insertAdjacentHTML('beforeend', ICON('i-back'));
        r.append(mkEl('span', 'tree-folder-name', '..'), mkEl('span', 'tree-folder-meta', 'Parent folder'));
        return r;
      }
      return it.dir ? folderRow(it.dir) : fileRow(it.f, removable, it.nameOnly);
    },
    cur + '|' + q
  );
  return cur;
}

/* ----- Main Render ----- */
let selKey = '';
function renderSelRows() {
  selectedBrowsePath = clampBrowsePath(selectedBrowsePath);
  const key = getFilesVer() + '|' + state.targetPath + '|' + selectedBrowsePath;
  if (key === selKey) return;
  selKey = key;
  renderTree($('selRows'), $('selTreeNav'), selectedBrowsePath, {
    go: p => { selectedBrowsePath = p; renderSelRows(); },
    remove: removeFile
  });
}

export function render() {
  const stepEls = document.querySelectorAll('.st');
  const lineEls = document.querySelectorAll('.ln');
  const step = state.uploading || state.done ? 4 : !state.connected ? 1 : !state.files.length ? 2 : 3;

  stepEls.forEach(el => {
    const n = +el.dataset.s;
    el.classList.toggle('done', n < step || (state.done && n === 4));
    el.classList.toggle('active', n === step && !(state.done && n === 4));
  });
  lineEls.forEach((l, i) => l.classList.toggle('done', i + 1 < step || state.done));

  const c = state.connected;
  const hasFiles = state.files.length > 0;
  $('connEmpty').classList.toggle('hidden', c);
  $('connDone').classList.toggle('hidden', !c);
  if ($('viewUpload')) $('viewUpload').classList.toggle('hidden', !c && !hasFiles);
  $('pillConn').classList.toggle('on', c || !!state.user);
  const acctLabel = state.user ? `@${state.user.login}` : (c ? state.username : 'Not connected');
  put('pillText', acctLabel);
  if ($('pillSub')) put('pillSub', (c || state.user) ? 'connected' : 'offline');
  if (c) {
    const pathLabel = `${state.username}/${state.repo}${state.targetPath ? '/' + state.targetPath : ''}`;
    put('cName', pathLabel);
    const rl = $('cRepoLink');
    if (rl) {
      const base = `https://github.com/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
      rl.href = state.targetPath
        ? `${base}/tree/${encPath(state.branch || 'main')}/${encPath(state.targetPath)}`
        : base;
    }
    put('cBranch', state.branch);
    put('cPath', state.targetPath ? '/' + state.targetPath : '/ (root)');
  }

  const n = state.files.length;
  const size = fmtSize(totalSize());
  $('cardSel').classList.toggle('hidden', !n);
  $('bar').classList.toggle('show', n > 0);
  put('barCount', plural(n, 'file'));
  put('barSize', size + ' total');
  put('selMeta', `${plural(n, 'file')} · ${size}`);
  renderSelRows();
  renderSources($('selSources'));
}

export function removeFile(f) {
  if (!f || !f.ref) return;
  f.ref.removed = true;
  state.batches = state.batches.filter(b => liveItems(b).length);
  afterFilesChanged();
}

export function removeSource(batch) {
  state.batches = state.batches.filter(b => b !== batch);
  afterFilesChanged();
}

function renderSources(el) {
  const key = getFilesVer() + '|' + state.targetPath;
  if (el._key === key) return;
  el._key = key;
  el.textContent = '';

  for (const b of state.batches) {
    const live = liveItems(b);
    if (!live.length) continue;
    const box = mkEl('div', 'src');
    box.dataset.bid = b.id;
    const h = mkEl('div', 'src-h');
    h.insertAdjacentHTML('beforeend', ICON(b.kind === 'zip' ? 'i-archive' : b.kind === 'folder' ? 'i-folder' : 'i-file'));
    const nm = mkEl('b', 'src-n', b.kind === 'files' ? 'Individual files' : b.name);
    nm.title = b.name;
    h.append(nm, mkEl('span', 'src-m', plural(live.length, 'file')));
    const rm = mkEl('button', 'ibtn bare');
    rm.type = 'button';
    rm.dataset.rm = '1';
    rm.setAttribute('aria-label', 'Remove this source');
    rm.insertAdjacentHTML('beforeend', ICON('i-x', 'sm'));
    h.appendChild(rm);
    box.appendChild(h);

    if (b.kind === 'files') {
      box.appendChild(mkEl('p', 'src-d', 'Uploaded with their own names, directly to the destination.'));
    } else if (b.wrapper) {
      const w = b.wrapper + '/';
      box.appendChild(mkEl('p', 'src-d', b.kind === 'zip'
        ? `This ZIP has one top-level folder “${w}”. Choose how it should land in the repository:`
        : `Folder “${w}” — choose how it should land in the repository:`));
      const seg = mkEl('div', 'seg');
      seg.setAttribute('role', 'radiogroup');
      const opts = b.kind === 'zip'
        ? [['keep', `Keep “${w}”`], ['strip', 'Remove it, upload contents']]
        : [['strip', 'Contents only (no wrapper)'], ['keep', `Put inside “${w}”`]];
      for (const [mode, label] of opts) {
        const btn = mkEl('button', b.mode === mode ? 'on' : '', label);
        btn.type = 'button';
        btn.dataset.mode = mode;
        btn.setAttribute('role', 'radio');
        btn.setAttribute('aria-checked', String(b.mode === mode));
        btn.tabIndex = b.mode === mode ? 0 : -1;
        seg.appendChild(btn);
      }
      box.appendChild(seg);
      const ex = mkEl('div', 'src-e', 'Example: ');
      ex.appendChild(mkEl('code', '', '/' + fullPath(itemPath(b, live[0]))));
      box.appendChild(ex);
    } else {
      box.appendChild(mkEl('p', 'src-d', b.kind === 'zip'
        ? 'No single top-level folder here, so everything uploads exactly as stored in the ZIP.'
        : 'Uploaded exactly as selected.'));
    }
    el.appendChild(box);
  }
}

function bindSources(el) {
  el.addEventListener('click', e => {
    const btn = e.target.closest('button');
    const box = btn && btn.closest('.src');
    if (!box) return;
    const batch = state.batches.find(x => x.id === +box.dataset.bid);
    if (!batch) return;
    if (btn.dataset.rm) return removeSource(batch);
    if (btn.dataset.mode && btn.dataset.mode !== batch.mode) {
      batch.mode = btn.dataset.mode;
      afterFilesChanged();
    }
  });
  el.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const cur = e.target.closest && e.target.closest('.seg button');
    if (!cur) return;
    const box = cur.closest('.src');
    const btns = Array.from(box.querySelectorAll('.seg button'));
    const i = btns.indexOf(cur);
    const d = (e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 1;
    const next = btns[(i + d + btns.length) % btns.length];
    e.preventDefault();
    const bid = box.dataset.bid;
    const mode = next.dataset.mode;
    next.click();
    const nb = el.querySelector(`.src[data-bid="${bid}"] .seg button[data-mode="${mode}"]`);
    if (nb) nb.focus();
  });
}

/* ----- Review / Preview Modal ----- */
function initTreeCollapse() {
  treeCollapsed.clear();
  if (state.files.length > 400) {
    for (const f of state.files) {
      for (let i = 2; i < f.parts.length; i++) treeCollapsed.add(f.parts.slice(0, i).join('/'));
    }
  }
  treeInit = true;
}

function buildTreeRows() {
  const root = { dirs: new Map(), files: [] };
  for (const f of state.files) {
    let n = root;
    for (let i = 0; i < f.parts.length - 1; i++) {
      const name = f.parts[i];
      let d = n.dirs.get(name);
      if (!d) {
        d = { name, path: f.parts.slice(0, i + 1).join('/'), dirs: new Map(), files: [], count: 0, size: 0 };
        n.dirs.set(name, d);
      }
      d.count++;
      d.size += f.size || 0;
      n = d;
    }
    n.files.push(f);
  }
  const rows = [];
  const walk = (n, guides) => {
    const dirs = [...n.dirs.values()].sort((a, b) => collator.compare(a.name, b.name));
    const files = n.files.sort((a, b) => collator.compare(a.name, b.name));
    const kids = [
      ...dirs.map(d => ({ dir: d })),
      ...files.map(f => ({ f }))
    ];
    kids.forEach((kid, idx) => {
      const isLast = idx === kids.length - 1;
      rows.push({ ...kid, depth: guides.length, guides, isLast });
      if (kid.dir && !treeCollapsed.has(kid.dir.path)) {
        walk(kid.dir, [...guides, !isLast]);
      }
    });
  };
  walk(root, []);
  return rows;
}

function rootRow() {
  const r = mkEl('div', 'row root-row');
  r.insertAdjacentHTML('beforeend', ICON('i-folder'));
  const dest = state.targetPath ? '/' + state.targetPath + '/' : '/ (repo root)';
  const nm = mkEl('span', 'tree-folder-name', `${state.username}/${state.repo} · ${state.branch} → ${dest}`);
  nm.title = nm.textContent;
  r.append(nm, mkEl('span', 'tree-folder-meta', plural(state.files.length, 'file')));
  return r;
}

function renderTreeView() {
  if (!treeInit) initTreeCollapse();
  const el = $('pvTree');
  el._ctx = {
    go: p => {
      if (treeCollapsed.has(p)) treeCollapsed.delete(p);
      else treeCollapsed.add(p);
      renderTreeView();
    },
    remove: removeFile
  };
  const items = [{ head: true }, ...buildTreeRows()];
  fillList(el, items, it => {
    if (it.head) {
      const rr = rootRow();
      rr.classList.add('tree-root-node');
      return rr;
    }
    const row = it.dir
      ? folderRow({ name: it.dir.name, path: it.dir.path, fileCount: it.dir.count, size: it.dir.size })
      : fileRow(it.f, true, true);
    if (it.dir) {
      const open = !treeCollapsed.has(it.dir.path);
      row.children[1].textContent = (open ? '▾ ' : '▸ ') + it.dir.name;
      row.setAttribute('aria-expanded', String(open));
      row.setAttribute('aria-label', `Toggle folder ${it.dir.name}`);
      row.title = '/' + fullPath(it.dir.path) + '/';
      row.children[2].textContent = plural(it.dir.count, 'file');
      row.classList.add(open ? 'is-open' : 'is-closed');
    }
    const wrap = document.createElement('div');
    wrap.className = 'trow';
    const guides = document.createElement('span');
    guides.className = 'tguides';
    guides.setAttribute('aria-hidden', 'true');
    for (const hasLine of it.guides) {
      const g = document.createElement('span');
      g.className = hasLine ? 'tg line' : 'tg';
      guides.appendChild(g);
    }
    const br = document.createElement('span');
    br.className = 'tg branch' + (it.isLast ? ' last' : '');
    guides.appendChild(br);
    wrap.append(guides, row);
    return wrap;
  }, 'tree|' + getFilesVer());
  put('pvExpand', treeCollapsed.size ? 'Expand all' : 'Collapse all');
}

function renderPaths(q) {
  const list = state.files
    .filter(f => !q || fullPath(f.path).toLowerCase().includes(q))
    .sort((a, b) => collator.compare(a.path, b.path));
  const el = $('pvList');
  el._ctx = { go: () => {}, remove: removeFile };
  fillList(
    el,
    list.length ? list : ['No files match your search.'],
    it => (typeof it === 'string' ? emptyRow(it) : fileRow(it, true, false)),
    'paths|' + q + '|' + getFilesVer()
  );
}

function levelNote() {
  const t = state.targetPath;
  if (!t || !state.files.length) return '';
  const last = t.split('/').pop();
  const first = state.files[0].parts[0];
  if (first === last && state.files.every(f => f.parts.length > 1 && f.parts[0] === first)) {
    return `The destination already ends in “${last}” and every file sits inside “${first}/”, so the GitHub paths will read /${t}/${first}/… — remove the wrapper or change the target folder if that is not intended.`;
  }
  return '';
}

function renderIssues() {
  const box = $('pvIssues');
  box.textContent = '';
  const add = (cls, icon, text) => {
    const d = mkEl('div', 'res ' + cls);
    d.insertAdjacentHTML('beforeend', ICON(icon));
    d.appendChild(mkEl('span', '', text));
    box.appendChild(d);
  };
  const { conflicts, replaced, caseClashes = [] } = state.issues;
  if (conflicts.length) {
    add('bad', 'i-alert', `Name clash — ${plural(conflicts.length, 'path')} would be both a file and a folder (e.g. “${conflicts[0]}”). Remove one of them before pushing.`);
  }
  if (replaced) {
    add('warn', 'i-alert', `${plural(replaced, 'file')} share a destination path with another selected file; the later one replaces the earlier.`);
  }
  if (caseClashes.length) {
    add('warn', 'i-alert', `Names that differ only by upper/lower case (e.g. “${caseClashes[0][0]}” vs “${caseClashes[0][1]}”) will clash on Windows and macOS.`);
  }
  const note = levelNote();
  if (note) add('info', 'i-alert', note);
}

export const readmeClash = () => state.files.some(f => f.parts[0].toLowerCase() === 'readme.md');

function syncReadmeRow() {
  const has = !!savedReadme();
  const dup = readmeClash();
  $('pvReadmeRow').classList.toggle('hidden', !has);
  $('chkReadmeUp').disabled = dup;
  put('pvReadmeNote', dup
    ? 'Your selection already contains a README.md, so that one is used.'
    : 'Added at the destination root. Replaces README.md there if the repository already has one.');
}

export function renderPreview() {
  const n = state.files.length;
  const many = n >= 8;
  let over = false;
  let bigN = 0;
  for (const f of state.files) {
    if (f.size > MAX_FILE) over = true;
    else if (f.size > WARN_FILE) bigN++;
  }
  previewBrowsePath = clampBrowsePath(previewBrowsePath);
  document.querySelectorAll('#pvTabs [data-pv]').forEach(b => {
    const on = b.dataset.pv === pvMode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    b.setAttribute('aria-controls', b.dataset.pv === 'tree' ? 'pvTree' : 'pvList');
  });
  const flat = pvMode !== 'tree';
  const q = many && flat ? $('pvSearch').value.trim().toLowerCase() : '';
  $('pvTree').classList.toggle('hidden', flat);
  $('pvList').classList.toggle('hidden', !flat);
  $('pvTreeNav').classList.toggle('hidden', pvMode !== 'browse');
  $('pvExpand').classList.toggle('hidden', pvMode !== 'tree');
  $('pvSearch').classList.toggle('hidden', !(many && flat));

  if (pvMode === 'tree') renderTreeView();
  else if (pvMode === 'paths') renderPaths(q);
  else {
    renderTree($('pvList'), $('pvTreeNav'), previewBrowsePath, {
      go: p => { previewBrowsePath = p; $('pvSearch').value = ''; renderPreview(); },
      remove: removeFile,
      search: q
    });
  }

  renderSources($('pvSources'));
  renderIssues();
  $('pvWarn').classList.toggle('hidden', !over);
  $('pvBig').classList.toggle('hidden', !bigN);
  if (bigN) put('pvBigTxt', `${plural(bigN, 'large file')} (over 50 MB) — may be slow or fail on mobile; consider Git LFS.`);
  put('pvCount', String(n));
  put('pvSize', fmtSize(totalSize()));
  put('pvDest', `${state.username}/${state.repo} (${state.branch}) · ${state.targetPath ? '/' + state.targetPath + '/' : 'repo root'}`);
  syncReadmeRow();
  $('btnPush').disabled = !n || state.issues.conflicts.length > 0;
}

export function initFiles({ openConnect }) {
  bindList($('selRows'));
  bindList($('pvList'));
  bindList($('pvTree'));
  bindSources($('selSources'));
  bindSources($('pvSources'));

  document.querySelectorAll('#pvTabs [data-pv]').forEach(b =>
    b.addEventListener('click', () => {
      pvMode = b.dataset.pv;
      renderPreview();
    })
  );
  $('pvTabs').addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = Array.from(document.querySelectorAll('#pvTabs [data-pv]'));
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[j].click();
    tabs[j].focus();
  });
  $('pvExpand').addEventListener('click', () => {
    if (treeCollapsed.size) treeCollapsed.clear();
    else {
      for (const f of state.files) {
        for (let i = 1; i < f.parts.length; i++) treeCollapsed.add(f.parts.slice(0, i).join('/'));
      }
    }
    renderTreeView();
  });

  let pvRaf = 0;
  $('pvSearch').addEventListener('input', () => {
    cancelAnimationFrame(pvRaf);
    pvRaf = requestAnimationFrame(renderPreview);
  });
  $('btnReview').addEventListener('click', () => {
    if (!state.files.length) return;
    if (!state.connected) {
      toast('Connect to GitHub first', 'warn');
      openConnect();
      return;
    }
    $('inMsg').value = settings.tpl.replace(/\{n\}/g, plural(state.files.length, 'file'));
    $('chkReadmeUp').checked = settings.useReadme;
    previewBrowsePath = '';
    $('pvSearch').value = '';
    treeInit = false;
    renderPreview();
    openModal('mPreview');
  });
}
