/* ==========================================================================
   FILE INTAKE (Files, Folders, ZIPs, Drag & Drop, JSZip loader)
   ========================================================================== */
import { state, ZIP_MAX_ENTRIES, ZIP_MAX_TOTAL, ZIP_URL, ZIP_SRI } from './state.js';
import { $, fmtDur, fmtSize, plural, cleanPath, liveItems, yieldNow, idle } from './utils.js';
import { toast, showError, confirmBox } from './ui.js';
import { saveBatches, persistView } from './storage.js';
import { makeBatch, rebuildFiles, afterFilesChanged, resetBrowsePaths, render } from './files.js';

let zipP = null;
export const loadZip = () => (
  window.JSZip
    ? Promise.resolve(window.JSZip)
    : (zipP || (zipP = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = ZIP_URL;
        s.async = true;
        s.crossOrigin = 'anonymous';
        if (ZIP_SRI) s.integrity = ZIP_SRI;
        s.onload = () => res(window.JSZip);
        s.onerror = () => {
          zipP = null;
          s.remove();
          const er = new Error('Could not load the ZIP library. Check your connection.');
          er.zipLoad = true;
          rej(er);
        };
        document.head.appendChild(s);
      })))
);
idle(() => loadZip().catch(() => {}));

let busyAt = 0;
let busyHide = 0;
let zipT0 = 0;
let zipBytes = 0;

function setBusy(on, text) {
  const busyBar = $('busyBar');
  const busyFill = $('busyFill');
  const was = state.busy;
  state.busy = Math.max(0, was + (on ? 1 : -1));
  clearTimeout(busyHide);
  if (state.busy) {
    if (!was) {
      busyAt = Date.now();
      busyBar.classList.remove('det', 'done');
      busyFill.style.transform = '';
      $('busyPct').textContent = '';
    }
    $('busy').classList.remove('hidden');
  } else if (was) {
    busyBar.classList.add('done');
    $('busyPct').textContent = '100%';
    busyHide = setTimeout(() => {
      if (!state.busy) {
        $('busy').classList.add('hidden');
        busyBar.classList.remove('det', 'done');
        busyFill.style.transform = '';
        busyAt = 0;
      }
    }, Math.max(0, 650 - (Date.now() - busyAt)) + 300);
  }
  if (text) $('busyTxt').textContent = text;
  $('btnReview').disabled = state.busy > 0;
}

const busyText = t => {
  const busyBar = $('busyBar');
  const busyFill = $('busyFill');
  $('busyTxt').textContent = t;
  const m = /(\d+)\/(\d+)\s*$/.exec(t);
  if (m && +m[2]) {
    const n = +m[1];
    const tot = +m[2];
    const p = Math.round((100 * n) / tot);
    const el = (Date.now() - zipT0) / 1000;
    busyBar.classList.add('det');
    busyFill.style.transform = `scaleX(${p / 100})`;
    let x = p + '%';
    if (el > 0.8 && n > 0 && n < tot) {
      x += ' · ' + fmtSize(zipBytes / el) + '/s · ~' + fmtDur((el / n) * (tot - n)) + ' left';
    }
    $('busyPct').textContent = x;
  }
};

const isZipName = n => /\.zip$/i.test(n);

function groupsFromFiles(files) {
  const loose = [];
  const groups = [];
  for (const f of files) {
    if (isZipName(f.name)) groups.push({ kind: 'zip', name: f.name, file: f });
    else loose.push({ rel: f.name, file: f });
  }
  if (loose.length) groups.unshift({ kind: 'files', name: 'Files', entries: loose });
  return groups;
}

function groupsFromFolderInput(files) {
  const roots = new Map();
  const loose = [];
  for (const f of files) {
    const rel = f.webkitRelativePath || '';
    const i = rel.indexOf('/');
    if (i > 0) {
      const root = rel.slice(0, i);
      let g = roots.get(root);
      if (!g) {
        g = { kind: 'folder', name: root, entries: [] };
        roots.set(root, g);
      }
      g.entries.push({ rel, file: f });
    } else {
      loose.push({ rel: f.name, file: f });
    }
  }
  const out = [...roots.values()];
  if (loose.length) out.unshift({ kind: 'files', name: 'Files', entries: loose });
  return out;
}

const zipErr = m => {
  const e = new Error(m);
  e.friendly = true;
  return e;
};

async function readZip(file) {
  zipT0 = Date.now();
  zipBytes = 0;
  busyText(`Unzipping ${file.name}…`);
  const JSZip = await loadZip();
  let zip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch (err) {
    throw zipErr(
      /encrypt|password/i.test((err && err.message) || '')
        ? 'Password-protected ZIPs aren’t supported.'
        : 'This ZIP looks damaged or isn’t a real ZIP file.'
    );
  }

  const tooBig = n => zipErr(
    `This ZIP is too large to open safely in the browser (${fmtSize(n)} uncompressed). Unzip it on your computer and upload the folder instead.`
  );
  const rejected = [];
  const todo = [];
  let declared = 0;

  for (const e of Object.values(zip.files)) {
    if (e.dir) continue;
    const rel = e.unsafeOriginalName || e.name;
    const c = cleanPath(rel);
    if (c.err) {
      rejected.push({ path: rel, reason: c.err });
      continue;
    }
    todo.push({ e, rel });
    if (todo.length > ZIP_MAX_ENTRIES) {
      throw zipErr(
        `This ZIP has more than ${ZIP_MAX_ENTRIES.toLocaleString()} files, which is too many to open safely in the browser. Unzip it on your computer and upload the folder instead.`
      );
    }
    const u = e._data && e._data.uncompressedSize;
    if (typeof u === 'number' && isFinite(u)) declared += u;
  }
  if (declared > ZIP_MAX_TOTAL) throw tooBig(declared);

  const raw = new Array(todo.length);
  const STEP = 48;
  try {
    for (let i = 0; i < todo.length; i += STEP) {
      await Promise.all(todo.slice(i, i + STEP).map(async ({ e, rel }, k) => {
        const blob = await e.async('blob');
        zipBytes += blob.size;
        if (zipBytes > ZIP_MAX_TOTAL) throw tooBig(zipBytes);
        raw[i + k] = { rel, size: blob.size, blob };
      }));
      busyText(`Unzipping ${file.name}… ${Math.min(i + STEP, todo.length)}/${todo.length}`);
      await yieldNow();
    }
  } catch (err) {
    if (err && err.friendly) throw err;
    const m = (err && err.message) || '';
    if (/encrypt|password/i.test(m)) throw zipErr('Password-protected ZIPs aren’t supported.');
    if (err instanceof RangeError || /memory|alloc/i.test(m)) throw tooBig(zipBytes);
    throw zipErr('This ZIP looks damaged or isn’t a real ZIP file.');
  }
  if (!raw.length && !rejected.length) throw new Error(`"${file.name}" has no files inside.`);
  return { raw, rejected };
}

function addBatches(batches) {
  if (batches.length) {
    state.batches.push(...batches);
    state.done = false;
    resetBrowsePaths();
  }
  afterFilesChanged();
}

async function ingest(groups, preMsgs = []) {
  if (!groups.length) {
    if (preMsgs.length) showError(preMsgs.join('\n\n'), false, 'Some files were skipped');
    return;
  }
  setBusy(true, 'Reading selection…');
  const added = [];
  const rejected = [];
  const errors = [];
  const libFailed = [];

  try {
    for (const g of groups) {
      try {
        let raw;
        let rej = [];
        if (g.kind === 'zip') {
          const z = await readZip(g.file);
          raw = z.raw;
          rej = z.rejected;
        } else {
          raw = g.entries.map(en => ({ rel: en.rel, size: en.file.size, blob: en.file }));
        }
        const r = makeBatch(g.kind, g.name, raw);
        rejected.push(...rej, ...r.rejected);
        if (r.batch.items.length) added.push(r.batch);
      } catch (e) {
        if (e && e.zipLoad) libFailed.push(g);
        else errors.push(`Could not read "${g.name}": ${e.message}`);
      }
    }
    addBatches(added);
    if (added.length) {
      $('busyTxt').textContent = 'Saving a safe copy in this browser…';
      await saveBatches(added);
    }
  } catch (e) {
    errors.push((e && e.message) || String(e));
  } finally {
    setBusy(false);
  }

  const n = added.reduce((s, b) => s + liveItems(b).length, 0);
  const wrapZip = added.find(b => b.kind === 'zip' && b.wrapper);
  if (n && wrapZip) {
    toast(`Added ${plural(n, 'file')}. “${wrapZip.name}” has one top-level folder — choose to keep or remove it below.`, 'warn');
  } else if (n) {
    toast(`Added ${plural(n, 'file')}`);
  } else if (!errors.length && !rejected.length && !libFailed.length && !preMsgs.length) {
    toast('Nothing to add — the selection was empty or only junk files.', 'warn');
  }

  if (libFailed.length) {
    toast('Could not load the ZIP library. Check your connection.', 'err', {
      action: { label: 'Retry', fn: () => ingest(libFailed) }
    });
  }

  const msgs = [...preMsgs, ...errors];
  if (rejected.length) {
    const shown = rejected.slice(0, 8).map(r => `• ${r.path} — ${r.reason}`).join('\n');
    msgs.push(`${plural(rejected.length, 'item')} skipped because the path is unsafe:\n${shown}${rejected.length > 8 ? `\n…and ${rejected.length - 8} more` : ''}`);
  }
  if (msgs.length) {
    showError(msgs.join('\n\n'), false, (rejected.length || preMsgs.length) && !errors.length ? 'Some files were skipped' : 'Something went wrong');
  }
}

function noteFail(stat, name) {
  if (!stat) return;
  stat.failed++;
  if (stat.names.length < 20) stat.names.push(name);
}

function readAllEntries(reader, stat, label) {
  return new Promise(resolve => {
    const all = [];
    const next = () => reader.readEntries(
      b => {
        if (!b.length) resolve(all);
        else { all.push(...b); next(); }
      },
      () => { noteFail(stat, label); resolve(all); }
    );
    next();
  });
}

async function walkEntry(entry, prefix = '', stat = null) {
  if (entry.isFile) {
    return new Promise(r =>
      entry.file(
        f => r([{ rel: prefix + entry.name, file: f }]),
        () => { noteFail(stat, prefix + entry.name); r([]); }
      )
    );
  }
  if (entry.isDirectory) {
    const kids = await readAllEntries(entry.createReader(), stat, prefix + entry.name + '/');
    return (await Promise.all(kids.map(c => walkEntry(c, prefix + entry.name + '/', stat)))).flat();
  }
  return [];
}

export function initIntake() {
  const pick = id => () => $(id).click();
  ['pkFile', 'addFile'].forEach(id => $(id).addEventListener('click', pick('inFile')));
  ['pkFolder', 'addFolder'].forEach(id => $(id).addEventListener('click', pick('inFolder')));
  ['pkZip', 'addZip'].forEach(id => $(id).addEventListener('click', pick('inZip')));

  ['inFile', 'inZip'].forEach(id =>
    $(id).addEventListener('change', e => {
      const l = Array.from(e.target.files);
      e.target.value = '';
      ingest(groupsFromFiles(l));
    })
  );
  $('inFolder').addEventListener('change', e => {
    const l = Array.from(e.target.files);
    e.target.value = '';
    if (!l.length) return toast('That folder is empty.', 'warn');
    ingest(groupsFromFolderInput(l));
  });

  const dz = $('drop');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  ['dragover', 'drop'].forEach(ev => window.addEventListener(ev, e => e.preventDefault()));
  dz.addEventListener('click', pick('inFile'));

  dz.addEventListener('drop', async e => {
    const dt = e.dataTransfer;
    if (!dt) return;
    const items = Array.from(dt.items || []);
    const canWalk = items.some(i => typeof i.webkitGetAsEntry === 'function');
    const entries = canWalk ? items.map(i => (i.kind === 'file' ? i.webkitGetAsEntry() : null)).filter(Boolean) : null;
    const fallback = Array.from(dt.files || []);
    const stat = { failed: 0, names: [] };
    setBusy(true, 'Reading dropped items…');
    let groups = [];

    try {
      if (entries && entries.length) {
        const looseFiles = [];
        for (const en of entries) {
          if (en.isDirectory) {
            const list = await walkEntry(en, '', stat);
            if (list.length) groups.push({ kind: 'folder', name: en.name, entries: list });
          } else {
            const list = await walkEntry(en, '', stat);
            for (const x of list) looseFiles.push(x.file);
          }
        }
        groups = [...groupsFromFiles(looseFiles), ...groups];
      } else {
        groups = groupsFromFiles(fallback);
      }
    } catch (_) {
      groups = [];
      toast('Could not read the dropped items.', 'err');
    } finally {
      setBusy(false);
    }

    const pre = [];
    if (stat.failed > 0) {
      const more = stat.failed > stat.names.length ? `\n…and ${stat.failed - stat.names.length} more` : '';
      pre.push(`${plural(stat.failed, 'item')} could not be read and were not added:\n${stat.names.map(n => '• ' + n).join('\n')}${more}`);
      toast(`${plural(stat.failed, 'item')} could not be read and were not added.`, 'warn');
    }
    ingest(groups, pre);
  });

  $('btnClear').addEventListener('click', async () => {
    if (!await confirmBox('Clear all files?', `${plural(state.files.length, 'file')} will be removed from the list.`, 'Clear all')) return;
    state.batches = [];
    rebuildFiles();
    persistView();
    resetBrowsePaths();
    render();
    toast('Selection cleared', 'warn');
  });
}
