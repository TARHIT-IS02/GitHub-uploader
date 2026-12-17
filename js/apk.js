/* ==========================================================================
   APK BUILD SECTION (Auto Workflow, Custom YAML File, Root ZIP & Live Monitor)
   ========================================================================== */
import { API, ZIP_MAX_ENTRIES, ZIP_MAX_TOTAL, state } from './state.js';
import { $, ICON, put, fmtSize, fmtDur, encPath, plural, cleanPath, isJunkName, utf8ToBase64 } from './utils.js';
import { ghFetch, setRef } from './api.js';
import { toast } from './ui.js';
import { loadZip } from './intake.js';
import { toBase64 } from './upload.js';

export const DEFAULT_APK_PATH = '.github/workflows/android-build.yml';

export const DEFAULT_APK_YAML = `name: Universal Android Debug APK Build

on:
  push:
    branches: [ "main", "master" ]
  pull_request:
    branches: [ "main", "master" ]
  workflow_dispatch:

jobs:
  build:
    name: Test & Build Debug APK
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "17"

      - name: Auto-Detect SDK & Install Required Android Platform
        run: |
          SDK_MANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
          yes | "$SDK_MANAGER" --licenses > /dev/null 2>&1 || true

          GRADLE_FILE=""
          if [ -f "app/build.gradle.kts" ]; then
            GRADLE_FILE="app/build.gradle.kts"
          elif [ -f "app/build.gradle" ]; then
            GRADLE_FILE="app/build.gradle"
          fi

          COMPILE_SDK=""
          BUILD_TOOLS=""
          if [ -n "$GRADLE_FILE" ]; then
            COMPILE_SDK=$(grep -Eo 'compileSdk[[:space:]]*=?\\s*[0-9]+' "$GRADLE_FILE" | grep -Eo '[0-9]+' | head -n1 || true)
            BUILD_TOOLS=$(grep -Eo 'buildToolsVersion[[:space:]]*=?\\s*"[0-9.]+"' "$GRADLE_FILE" | grep -Eo '[0-9.]+' | head -n1 || true)
          fi

          COMPILE_SDK="\${COMPILE_SDK:-36}"
          PACKAGES="platforms;android-\${COMPILE_SDK}"
          if [ -n "$BUILD_TOOLS" ]; then
            PACKAGES="$PACKAGES build-tools;\${BUILD_TOOLS}"
          else
            PACKAGES="$PACKAGES build-tools;\${COMPILE_SDK}.0.0"
          fi

          echo "Installing Android SDK packages: $PACKAGES"
          "$SDK_MANAGER" $PACKAGES

      - name: Setup Gradle
        uses: gradle/actions/setup-gradle@v4

      - name: Grant execute permission for gradlew
        run: chmod +x ./gradlew

      - name: Run Unit Tests
        run: ./gradlew testDebugUnitTest --no-daemon --stacktrace

      - name: Build Debug APK
        run: ./gradlew assembleDebug --no-daemon --stacktrace

      - name: Flatten Debug APK Path
        run: |
          mkdir -p apk-output
          find . -path "*/build/outputs/apk/*debug/*.apk" -exec cp -f {} apk-output/ \\;

      - name: Upload Debug APK
        uses: actions/upload-artifact@v4
        with:
          name: \${{ github.event.repository.name }}-Debug-APK
          path: apk-output/*.apk
          if-no-files-found: error
`;

let apkMode = 'auto';
let apkZipFile = null;
let apkZipItems = [];
let apkPushing = false;
let onNeedConnect = () => {};

/* ----- Live Build Monitor State ----- */
let monRuns = [];
let monRunId = null;
let monRun = null;
let monJobs = [];
let monArtifact = null;
let monPollTimer = 0;
let monTickTimer = 0;
let monRepoKey = '';
let monCollapsed = false;
const monLogCache = new Map();
const utf8Dec = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function setApkMode(mode) {
  apkMode = mode;
  document.querySelectorAll('#apkModes [data-apk-mode]').forEach(btn => {
    const on = btn.dataset.apkMode === mode;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  $('apkAutoPane').classList.toggle('hidden', mode !== 'auto');
  $('apkFilePane').classList.toggle('hidden', mode !== 'file');
  $('apkZipPane').classList.toggle('hidden', mode !== 'zip');
  syncApkPushBtn();
}

function syncApkPushBtn() {
  const btn = $('btnApkPush');
  if (!btn) return;
  if (apkPushing) {
    btn.disabled = true;
    return;
  }
  if (apkMode === 'zip') {
    btn.disabled = !apkZipItems.length;
  } else if (apkMode === 'file') {
    btn.disabled = !$('apkFilePath').value.trim() || !$('apkFileBody').value.trim();
  } else {
    btn.disabled = false;
  }
}

async function handleApkZip(file) {
  if (!file) return;
  if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip' && file.type !== 'application/x-zip-compressed') {
    toast('Please choose a .zip file.', 'warn');
    return;
  }
  try {
    toast('Reading ZIP…', 'info', { sticky: true });
    await loadZip();
    const buf = await file.arrayBuffer();
    const zip = await window.JSZip.loadAsync(buf);
    const items = [];
    let total = 0;
    const entries = Object.values(zip.files).filter(e => !e.dir);
    if (entries.length > ZIP_MAX_ENTRIES) {
      toast(`This ZIP has more than ${ZIP_MAX_ENTRIES.toLocaleString()} files.`, 'err');
      return;
    }
    for (const ent of entries) {
      const rel = ent.unsafeOriginalName || ent.name;
      const c = cleanPath(rel);
      if (c.err || isJunkName(c.path)) continue;
      const u8 = await ent.async('uint8array');
      total += u8.byteLength;
      if (total > ZIP_MAX_TOTAL) {
        toast(`This ZIP is too large to open safely in the browser (${fmtSize(total)}).`, 'err');
        return;
      }
      items.push({ path: c.path, bytes: u8, size: u8.byteLength });
    }
    if (!items.length) {
      apkZipFile = null;
      apkZipItems = [];
      $('apkZipInfo').classList.add('hidden');
      toast('No valid files found inside that ZIP.', 'warn');
      syncApkPushBtn();
      return;
    }
    apkZipFile = file;
    apkZipItems = items;
    put('apkZipName', file.name);
    put('apkZipMeta', `${plural(items.length, 'file')} · ${fmtSize(total)} → repo root`);
    $('apkZipInfo').classList.remove('hidden');
    toast(`ZIP ready (${plural(items.length, 'file')})`);
    syncApkPushBtn();
  } catch (e) {
    toast(e.message || 'Could not read ZIP file.', 'err');
  }
}

async function pushSingleFile(repoBase, branch, path, contentText, commitMsg) {
  let existingSha = null;
  try {
    const existing = await ghFetch(`${repoBase}/contents/${encPath(path)}?ref=${encodeURIComponent(branch)}`);
    if (existing && existing.sha) existingSha = existing.sha;
  } catch (_) {}

  const payload = {
    message: commitMsg,
    content: utf8ToBase64(contentText),
    branch,
    ...(existingSha ? { sha: existingSha } : {})
  };

  try {
    return await ghFetch(`${repoBase}/contents/${encPath(path)}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
  } catch (e) {
    if ((e.status === 404 || e.status === 422) && !existingSha) {
      delete payload.branch;
      return await ghFetch(`${repoBase}/contents/${encPath(path)}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
    }
    throw e;
  }
}

async function pushZipToRoot(repoBase, branch, items, zipName) {
  let refExists = true;
  let parentSha = null;
  let baseTree = null;

  try {
    const ref = await ghFetch(`${repoBase}/git/ref/heads/${encPath(branch)}`);
    parentSha = ref.object.sha;
    const cm = await ghFetch(`${repoBase}/git/commits/${parentSha}`);
    baseTree = cm.tree.sha;
  } catch (e) {
    if (e.status === 404 || e.status === 409) {
      refExists = false;
    } else {
      throw e;
    }
  }

  if (!refExists && items.length) {
    const first = items[0];
    await ghFetch(`${repoBase}/contents/${encPath(first.path)}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: `Initialize repository with ${zipName} via GitHub Uploader`,
        content: await toBase64(new Blob([first.bytes]))
      })
    });
    let ref;
    try {
      ref = await ghFetch(`${repoBase}/git/ref/heads/${encPath(branch)}`);
      refExists = true;
    } catch (_) {
      const repoInfo = await ghFetch(repoBase);
      ref = await ghFetch(`${repoBase}/git/ref/heads/${encPath(repoInfo.default_branch)}`);
      refExists = false;
    }
    parentSha = ref.object.sha;
    const cm = await ghFetch(`${repoBase}/git/commits/${parentSha}`);
    baseTree = cm.tree.sha;
    items = items.slice(1);
    if (!items.length) return;
  }

  // Fast path: inline UTF-8 text files <= 1 MB directly into the Git Tree, upload binaries in high-concurrency pool
  const treeEntries = new Array(items.length);
  let nextIdx = 0;
  let doneCnt = 0;
  let inlineBytes = 0;
  const INLINE_MAX = 1048576;
  const INLINE_BUDGET = 96 * 1048576;
  const concurrency = Math.min(48, items.length);

  const workers = Array.from({ length: concurrency }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      const it = items[idx];
      let inlined = false;
      if (it.size > 0 && it.size <= INLINE_MAX && inlineBytes + it.size <= INLINE_BUDGET) {
        try {
          const text = utf8Dec.decode(it.bytes);
          if (!text.includes('\0')) {
            inlineBytes += text.length;
            treeEntries[idx] = { path: it.path, mode: '100644', type: 'blob', content: text };
            inlined = true;
          }
        } catch (_) {}
      }
      if (!inlined) {
        const blob = await ghFetch(`${repoBase}/git/blobs`, {
          method: 'POST',
          body: JSON.stringify({ content: await toBase64(new Blob([it.bytes])), encoding: 'base64' }),
          transient: true
        });
        treeEntries[idx] = { path: it.path, mode: '100644', type: 'blob', sha: blob.sha };
      }
      doneCnt++;
      if (doneCnt % 12 === 0 || doneCnt === items.length) {
        toast(`Uploading ${doneCnt}/${items.length} files…`, 'info', { sticky: true });
      }
    }
  });
  await Promise.all(workers);

  // Chunk tree creation if large
  let curTree = baseTree;
  const CHUNK = 450;
  for (let i = 0; i < treeEntries.length; i += CHUNK) {
    const slice = treeEntries.slice(i, i + CHUNK);
    const tree = await ghFetch(`${repoBase}/git/trees`, {
      method: 'POST',
      body: JSON.stringify({ base_tree: curTree, tree: slice }),
      transient: true
    });
    curTree = tree.sha;
  }

  const commit = await ghFetch(`${repoBase}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `Upload ${zipName} (${plural(items.length, 'file')}) via GitHub Uploader`,
      tree: curTree,
      parents: [parentSha]
    }),
    transient: true
  });
  await setRef(repoBase, branch, commit.sha, refExists);
}

/* ==========================================================================
   LIVE BUILD MONITOR HELPERS (Steps, Timer, APK Download, Log Download)
   ========================================================================== */
function stopApkMonitorTimers() {
  clearTimeout(monPollTimer);
  monPollTimer = 0;
  clearInterval(monTickTimer);
  monTickTimer = 0;
}

function stepDur(startedAt, completedAt) {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  if (!start) return '';
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  const sec = Math.max(0, Math.round((end - start) / 1000));
  return fmtDur(sec);
}

function setApkBadge(kind, label) {
  const b = $('apkRunBadge');
  if (!b) return;
  b.className = 'pages-badge ' + kind;
  b.textContent = label;
}

function updateApkLiveTimers() {
  if (!monRun) return;
  const tEl = $('apkRunTimer');
  if (tEl) {
    const st = monRun.run_started_at || monRun.created_at;
    if (st) {
      const end = monRun.status === 'completed' ? (monRun.updated_at || st) : null;
      tEl.textContent = stepDur(st, end);
      tEl.classList.remove('hidden');
    } else {
      tEl.classList.add('hidden');
    }
  }
  const list = $('apkStepsList');
  if (list && monRun.status !== 'completed') {
    list.querySelectorAll('.mon-step.running [data-start]').forEach(el => {
      el.textContent = stepDur(el.dataset.start, null);
    });
  }
}

function renderApkSteps() {
  const box = $('apkStepsList');
  if (!box) return;
  box.textContent = '';

  if (!monJobs.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = monRun && monRun.status === 'queued'
      ? 'Waiting for a GitHub Actions runner…'
      : 'No build steps reported yet.';
    box.appendChild(empty);
    return;
  }

  for (const job of monJobs) {
    if (monJobs.length > 1) {
      const jHead = document.createElement('div');
      jHead.className = 'mon-sub';
      jHead.style.cssText = 'margin:6px 0 2px;font-weight:700;color:var(--t2)';
      jHead.textContent = job.name;
      box.appendChild(jHead);
    }
    const steps = job.steps || [];
    for (const s of steps) {
      const row = document.createElement('div');
      let cls = 'mon-step';
      let ic = 'i-circle';
      let icCls = '';
      if (s.status === 'completed') {
        if (s.conclusion === 'success') {
          cls += ' ok';
          ic = 'i-check';
        } else if (s.conclusion === 'skipped') {
          cls += ' skip';
          ic = 'i-circle';
        } else {
          cls += ' fail';
          ic = 'i-x';
        }
      } else if (s.status === 'in_progress') {
        cls += ' running';
        ic = 'i-spinner';
        icCls = 'spin';
      }
      row.className = cls;

      const icWrap = document.createElement('span');
      icWrap.className = 'mon-step-ic';
      icWrap.innerHTML = ICON(ic, icCls);

      const nm = document.createElement('span');
      nm.className = 'mon-step-name';
      nm.textContent = s.name;
      nm.title = s.name;

      const dur = document.createElement('span');
      dur.className = 'mon-step-dur';
      if (s.status === 'in_progress' && s.started_at) {
        dur.dataset.start = s.started_at;
        dur.textContent = stepDur(s.started_at, null);
      } else if (s.status === 'completed' && s.conclusion === 'skipped') {
        dur.textContent = 'skipped';
      } else if (s.started_at) {
        dur.textContent = stepDur(s.started_at, s.completed_at);
      }

      row.append(icWrap, nm, dur);
      box.appendChild(row);
    }
  }
}

function renderApkResult() {
  const okBox = $('apkSuccessBox');
  const failBox = $('apkFailBox');
  okBox.classList.add('hidden');
  failBox.classList.add('hidden');

  if (!monRun || monRun.status !== 'completed') return;

  if (monRun.conclusion === 'success') {
    okBox.classList.remove('hidden');
    $('btnApkOpenRun').href = monRun.html_url || '#';
    const dlBtn = $('btnApkDownload');
    if (monArtifact && !monArtifact.expired) {
      dlBtn.disabled = false;
      put('apkArtifactMeta', `${monArtifact.name} · ${fmtSize(monArtifact.size_in_bytes)}`);
    } else if (monArtifact && monArtifact.expired) {
      dlBtn.disabled = true;
      put('apkArtifactMeta', 'Artifact expired on GitHub');
    } else {
      dlBtn.disabled = true;
      put('apkArtifactMeta', 'No APK artifact found for this run');
    }
  } else {
    failBox.classList.remove('hidden');
    $('btnApkOpenFailRun').href = monRun.html_url || '#';
    let failStep = '';
    for (const j of monJobs) {
      const bad = (j.steps || []).find(s => s.conclusion === 'failure' || s.conclusion === 'timed_out');
      if (bad) { failStep = bad.name; break; }
    }
    put(
      'apkFailMeta',
      failStep
        ? `Failed at step: “${failStep}”`
        : `Run finished with status: ${monRun.conclusion || 'failure'}`
    );
  }
}

function renderApkMonitor() {
  const card = $('apkMonitorCard');
  if (!card) return;
  const connected = !!(state.connected && state.token && state.username && state.repo);
  if (!connected || !monRuns.length || !monRun) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');

  const st = monRun.status;
  const conc = monRun.conclusion;
  if (st !== 'completed') {
    setApkBadge('warn', st === 'queued' ? 'Queued' : 'Building…');
  } else if (conc === 'success') {
    setApkBadge('ok', 'Success');
  } else if (conc === 'cancelled') {
    setApkBadge('idle', 'Cancelled');
  } else {
    setApkBadge('err', 'Failed');
  }

  $('apkRunSummary').classList.remove('hidden');
  put('apkRunTitle', `${monRun.name || 'Workflow'} · #${monRun.run_number || ''}`);
  put('apkRunSub', `${monRun.head_branch || state.branch} · ${(monRun.head_sha || '').slice(0, 7)} · ${monRun.event || 'push'}`);

  const pickWrap = $('apkRunPickWrap');
  const sel = $('apkRunSelect');
  if (monRuns.length > 1) {
    pickWrap.classList.remove('hidden');
    sel.textContent = '';
    for (const r of monRuns) {
      const tag = r.status !== 'completed' ? 'running' : (r.conclusion || 'done');
      sel.appendChild(new Option(`#${r.run_number} ${r.name || 'Run'} (${tag})`, String(r.id)));
    }
    sel.value = String(monRun.id);
  } else {
    pickWrap.classList.add('hidden');
  }

  renderApkSteps();
  renderApkResult();
  updateApkLiveTimers();
}

async function fetchRunDetails(repoBase, runId) {
  const [runData, jobsData] = await Promise.all([
    ghFetch(`${repoBase}/actions/runs/${runId}`),
    ghFetch(`${repoBase}/actions/runs/${runId}/jobs`)
  ]);
  monRun = runData;
  monJobs = (jobsData && jobsData.jobs) || [];
  monArtifact = null;

  if (monRun.status === 'completed' && monRun.conclusion === 'success') {
    try {
      const artData = await ghFetch(`${repoBase}/actions/runs/${runId}/artifacts`);
      const arts = ((artData && artData.artifacts) || []).filter(a => !/^github-pages$/i.test(a.name));
      monArtifact = arts.find(a => /apk/i.test(a.name)) || arts[0] || null;
    } catch (_) {}
  }
}

let apkRefreshing = false;
export async function refreshApkMonitor(opts = {}) {
  const connected = !!(state.connected && state.token && state.username && state.repo);
  const manual = !!opts.manual;
  const rBtn = $('btnApkRefresh');
  const rIc = rBtn && rBtn.querySelector('.ic');

  if (!connected) {
    stopApkMonitorTimers();
    monRuns = [];
    monRun = null;
    monJobs = [];
    if ($('apkMonitorCard')) $('apkMonitorCard').classList.add('hidden');
    if (manual) toast('Connect to GitHub and select a repository first.', 'warn');
    return;
  }

  if (apkRefreshing && !manual) return;
  apkRefreshing = true;
  if (manual && rBtn) {
    rBtn.disabled = true;
    if (rIc) rIc.classList.add('spin');
    monLogCache.clear();
  }

  const repoKey = `${state.username}/${state.repo}`;
  if (repoKey !== monRepoKey) {
    monRepoKey = repoKey;
    monRuns = [];
    monRunId = null;
    monRun = null;
    monJobs = [];
    monArtifact = null;
    monLogCache.clear();
  }

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  try {
    const data = await ghFetch(`${repoBase}/actions/runs?per_page=20`);
    monRuns = ((data && data.workflow_runs) || []).filter(r => {
      const p = (r.path || '').toLowerCase();
      const n = (r.name || '').toLowerCase();
      return !p.includes('pages-build-deployment') && n !== 'pages-build-deployment' && !p.startsWith('dynamic/pages/');
    });
    if (!monRuns.length) {
      stopApkMonitorTimers();
      renderApkMonitor();
      if (manual) toast('Refreshed — no workflow runs found yet.', 'info');
      return;
    }
    if (opts.pickLatest || !monRunId || !monRuns.some(r => r.id === monRunId)) {
      monRunId = monRuns[0].id;
    }
    await fetchRunDetails(repoBase, monRunId);
    renderApkMonitor();

    stopApkMonitorTimers();
    if (monRun && monRun.status !== 'completed') {
      monTickTimer = setInterval(updateApkLiveTimers, 1000);
      monPollTimer = setTimeout(() => {
        if (!$('viewApk').classList.contains('hidden')) refreshApkMonitor();
      }, 3000);
    }
    if (manual && monRun) {
      const stLabel = monRun.status !== 'completed'
        ? (monRun.status === 'queued' ? 'Queued' : 'Building…')
        : (monRun.conclusion || 'done');
      toast(`Build #${monRun.run_number || ''} refreshed (${stLabel})`);
    }
  } catch (e) {
    stopApkMonitorTimers();
    renderApkMonitor();
    if (manual) toast((e && e.message) || 'Could not refresh build status.', 'err');
  } finally {
    apkRefreshing = false;
    if (rBtn) {
      rBtn.disabled = false;
      if (rIc) rIc.classList.remove('spin');
    }
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function fetchAuthBlob(url) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return await res.blob();
}

async function downloadApkArtifact() {
  if (!monArtifact || !state.token) return;
  const btn = $('btnApkDownload');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Downloading…</span>`;
  try {
    const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
    const zipBlob = await fetchAuthBlob(`${repoBase}/actions/artifacts/${monArtifact.id}/zip`);
    try {
      const JSZip = await loadZip();
      const zip = await JSZip.loadAsync(zipBlob);
      const apkEntry = Object.values(zip.files).find(f => !f.dir && /\.apk$/i.test(f.name));
      if (apkEntry) {
        const apkBlob = await apkEntry.async('blob');
        const fname = apkEntry.name.split('/').pop() || `${state.repo}-debug.apk`;
        triggerBlobDownload(apkBlob, fname);
        toast(`Downloaded ${fname}`);
        return;
      }
    } catch (_) {
      /* fallback to downloading the artifact zip */
    }
    triggerBlobDownload(zipBlob, `${monArtifact.name || 'debug-apk'}.zip`);
    toast(`Downloaded ${monArtifact.name}.zip`);
  } catch (e) {
    toast(e.message || 'Could not download APK artifact.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function syncApkCollapse() {
  const body = $('apkMonitorBody');
  const btn = $('btnApkCollapse');
  const head = $('apkMonitorCard') && $('apkMonitorCard').querySelector('.mon-head');
  if (!body || !btn) return;
  body.classList.toggle('hidden', monCollapsed);
  btn.setAttribute('aria-expanded', String(!monCollapsed));
  btn.setAttribute('aria-label', monCollapsed ? 'Show build details' : 'Hide build details');
  if (head) head.classList.toggle('is-collapsed', monCollapsed);
}

async function getRawJobLogText() {
  if (!monRun) return null;
  const targetJob = monJobs.find(j => j.conclusion === 'failure' || j.conclusion === 'timed_out') || monJobs[0];
  if (!targetJob) return null;
  if (monLogCache.has(targetJob.id)) return monLogCache.get(targetJob.id);

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  const res = await fetch(`${repoBase}/actions/jobs/${targetJob.id}/logs`, {
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: 'application/vnd.github+json'
    },
    cache: 'no-store'
  });
  if (!res.ok) throw new Error(`Could not fetch raw log (${res.status})`);
  const raw = await res.text();
  monLogCache.set(targetJob.id, raw);
  return raw;
}

async function downloadBuildLog(btn) {
  if (!monRun || !state.token) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Downloading…</span>`;
  try {
    const txt = await getRawJobLogText();
    if (txt !== null) {
      const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
      const fname = `${state.repo}-raw-log-#${monRun.run_number || monRun.id}.txt`;
      triggerBlobDownload(blob, fname);
      toast(`Downloaded ${fname}`);
    } else {
      const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
      const zipBlob = await fetchAuthBlob(`${repoBase}/actions/runs/${monRun.id}/logs`);
      const fname = `${state.repo}-raw-logs-#${monRun.run_number || monRun.id}.zip`;
      triggerBlobDownload(zipBlob, fname);
      toast(`Downloaded ${fname}`);
    }
  } catch (e) {
    toast(e.message || 'Could not download raw log.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

/* ----- Push Action ----- */
async function runApkPush() {
  if (apkPushing) return;
  if (!state.connected || !state.token || !state.repo) {
    toast('Connect to GitHub and select a repository first.', 'warn');
    onNeedConnect();
    return;
  }

  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  const branch = state.branch || 'main';
  const actionsUrl = `https://github.com/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}/actions`;

  apkPushing = true;
  syncApkPushBtn();
  const btn = $('btnApkPush');
  const origHtml = btn.innerHTML;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Pushing to repo…</span>`;

  let pushed = false;
  try {
    if (apkMode === 'auto') {
      toast('Creating APK build workflow…', 'info', { sticky: true });
      await pushSingleFile(
        repoBase,
        branch,
        DEFAULT_APK_PATH,
        DEFAULT_APK_YAML,
        'Add Universal Android Debug APK Build workflow via GitHub Uploader'
      );
      pushed = true;
      toast('APK workflow pushed! Monitoring build…', 'ok', {
        action: { label: 'Open Actions', fn: () => window.open(actionsUrl, '_blank', 'noopener,noreferrer') }
      });
    } else if (apkMode === 'file') {
      const rawPath = $('apkFilePath').value.trim();
      const c = cleanPath(rawPath);
      if (c.err) {
        toast('File path ' + c.err + '.', 'err');
        return;
      }
      const body = $('apkFileBody').value;
      if (!body.trim()) {
        toast('Paste or write the YAML/file content first.', 'err');
        return;
      }
      toast(`Pushing ${c.path}…`, 'info', { sticky: true });
      await pushSingleFile(
        repoBase,
        branch,
        c.path,
        body,
        `Add ${c.path} via GitHub Uploader`
      );
      pushed = true;
      toast(`${c.path} pushed to ${state.repo}!`, 'ok', {
        action: { label: 'Open Actions', fn: () => window.open(actionsUrl, '_blank', 'noopener,noreferrer') }
      });
    } else if (apkMode === 'zip') {
      if (!apkZipItems.length) {
        toast('Choose a ZIP file first.', 'warn');
        return;
      }
      toast(`Pushing ${apkZipFile.name} to repo root…`, 'info', { sticky: true });
      await pushZipToRoot(repoBase, branch, apkZipItems, apkZipFile.name);
      pushed = true;
      toast(`${apkZipFile.name} pushed to repo root!`, 'ok', {
        action: { label: 'Open Actions', fn: () => window.open(actionsUrl, '_blank', 'noopener,noreferrer') }
      });
    }
  } catch (e) {
    const msg = e && e.status === 403
      ? 'Permission denied — ensure your GitHub token has both "repo" and "workflow" scopes.'
      : (e && e.message) || 'Push failed.';
    toast(msg, 'err');
  } finally {
    apkPushing = false;
    btn.innerHTML = origHtml;
    syncApkPushBtn();
  }

  if (pushed) {
    setTimeout(() => refreshApkMonitor({ pickLatest: true }), 1800);
  }
}

let onPagesEnter = () => {};
export function switchWorkspaceView(view) {
  if (view === 'upload') view = 'home';
  const isHome = view === 'home';
  const isApk = view === 'apk';
  const isPages = view === 'pages';

  $('viewHome').classList.toggle('hidden', !isHome);
  $('viewApk').classList.toggle('hidden', !isApk);
  $('viewPages').classList.toggle('hidden', !isPages);

  document.querySelectorAll('#bottomNav [data-nav]').forEach(b => {
    const on = b.dataset.nav === view;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  if ($('bar')) {
    $('bar').classList.toggle('hidden', !isHome);
  }
  if (isApk) refreshApkMonitor();
  else stopApkMonitorTimers();

  if (isPages) onPagesEnter();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initApk({ openConnect, onEnterPages } = {}) {
  if (openConnect) onNeedConnect = openConnect;
  if (onEnterPages) onPagesEnter = onEnterPages;

  $('apkFilePath').value = DEFAULT_APK_PATH;
  $('apkFileBody').value = DEFAULT_APK_YAML;

  document.querySelectorAll('#bottomNav [data-nav]').forEach(btn => {
    btn.addEventListener('click', () => switchWorkspaceView(btn.dataset.nav));
  });

  document.querySelectorAll('#apkModes [data-apk-mode]').forEach(btn => {
    btn.addEventListener('click', () => setApkMode(btn.dataset.apkMode));
  });

  $('apkFilePath').addEventListener('input', syncApkPushBtn);
  $('apkFileBody').addEventListener('input', syncApkPushBtn);

  $('btnApkClearFile').addEventListener('click', () => {
    $('apkFilePath').value = '';
    $('apkFileBody').value = '';
    syncApkPushBtn();
    toast('Cleared');
  });

  $('btnApkPaste').addEventListener('click', async () => {
    try {
      const txt = await navigator.clipboard.readText();
      if (txt) {
        $('apkFileBody').value = txt;
        syncApkPushBtn();
        toast('Pasted from clipboard');
      }
    } catch (_) {
      toast('Clipboard permission denied — paste manually into the box.', 'warn');
    }
  });

  $('btnApkDefault').addEventListener('click', () => {
    $('apkFilePath').value = DEFAULT_APK_PATH;
    $('apkFileBody').value = DEFAULT_APK_YAML;
    syncApkPushBtn();
    toast('Default Android APK YAML loaded');
  });

  $('apkZipPick').addEventListener('click', () => $('inApkZip').click());
  $('inApkZip').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) handleApkZip(f);
  });

  const zd = $('apkZipDrop');
  if (zd) {
    ['dragenter', 'dragover'].forEach(ev => zd.addEventListener(ev, e => { e.preventDefault(); zd.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach(ev => zd.addEventListener(ev, () => zd.classList.remove('drag')));
    zd.addEventListener('drop', e => {
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleApkZip(f);
    });
  }

  $('btnApkClearZip').addEventListener('click', () => {
    apkZipFile = null;
    apkZipItems = [];
    $('apkZipInfo').classList.add('hidden');
    syncApkPushBtn();
  });

  $('btnApkPush').addEventListener('click', runApkPush);

  /* Live Monitor Listeners */
  $('btnApkRefresh').addEventListener('click', () => refreshApkMonitor({ manual: true, pickLatest: true }));
  $('apkRunSelect').addEventListener('change', e => {
    const id = Number(e.target.value);
    if (id && id !== monRunId) {
      monRunId = id;
      refreshApkMonitor();
    }
  });
  $('btnApkCollapse').addEventListener('click', () => {
    monCollapsed = !monCollapsed;
    syncApkCollapse();
  });
  $('btnApkDownload').addEventListener('click', downloadApkArtifact);
  $('btnApkDownloadLog').addEventListener('click', e => downloadBuildLog(e.currentTarget));
  $('btnApkDownloadRawOk').addEventListener('click', e => downloadBuildLog(e.currentTarget));

  window.addEventListener('gh:repo-changed', () => {
    if (!$('viewApk').classList.contains('hidden')) refreshApkMonitor({ pickLatest: true });
  });
  setApkMode('auto');
}
