/* ==========================================================================
   GITHUB PAGES PUBLISHER (Publish, Live Build Process, Logs & Copy Link)
   ========================================================================== */
import { API, state } from './state.js';
import { $, ICON, put, fmtDur } from './utils.js';
import { ghFetch } from './api.js';
import { toast, confirmBox } from './ui.js';

let pagesEnabled = false;
let pagesLiveUrl = '';
let pagesBusy = false;
let pagesRepoKey = '';
let onNeedConnect = () => {};

let pBuildPoll = 0;
let pBuildTick = 0;
let pBuildData = null;
let pActionsRun = null;
let pActionsJobs = [];
const pLogCache = new Map();
let pBuildCollapsed = false;

function stopPagesTimers() {
  clearTimeout(pBuildPoll);
  pBuildPoll = 0;
  clearInterval(pBuildTick);
  pBuildTick = 0;
}

function defaultPagesUrl(owner, repo) {
  if (!owner || !repo) return '';
  const o = owner.toLowerCase();
  const r = repo.toLowerCase();
  return r === `${o}.github.io`
    ? `https://${owner}.github.io/`
    : `https://${owner}.github.io/${repo}/`;
}

function setPagesStatus(kind, label) {
  const el = $('pagesStatusBadge');
  if (!el) return;
  el.className = 'pages-badge ' + kind;
  el.textContent = label;
}

function setPagesUrl(url) {
  pagesLiveUrl = url || '';
  const box = $('pagesUrlBox');
  if (!box) return;
  box.classList.toggle('hidden', !pagesLiveUrl);
  if (pagesLiveUrl) {
    put('pagesLiveUrlTxt', pagesLiveUrl);
    $('btnPagesOpen').href = pagesLiveUrl;
  }
}

function stepDur(startedAt, completedAt) {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  if (!start) return '';
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  const sec = Math.max(0, Math.round((end - start) / 1000));
  return fmtDur(sec);
}

function setBuildBadge(kind, label) {
  const el = $('pagesBuildBadge');
  if (!el) return;
  el.className = 'pages-badge ' + kind;
  el.textContent = label;
}

function updatePagesLiveTimers() {
  const tEl = $('pagesBuildTimer');
  if (!tEl) return;
  const run = pActionsRun;
  const b = pBuildData;
  if (run && (run.run_started_at || run.created_at)) {
    const st = run.run_started_at || run.created_at;
    const end = run.status === 'completed' ? (run.updated_at || st) : null;
    tEl.textContent = stepDur(st, end);
    tEl.classList.remove('hidden');
  } else if (b && b.created_at) {
    const isLive = b.status === 'building' || b.status === 'queued';
    if (!isLive && typeof b.duration === 'number') {
      tEl.textContent = fmtDur(Math.max(1, Math.round(b.duration / 1000)));
    } else {
      tEl.textContent = stepDur(b.created_at, isLive ? null : b.updated_at);
    }
    tEl.classList.remove('hidden');
  } else {
    tEl.classList.add('hidden');
  }

  const list = $('pagesStepsList');
  if (list) {
    list.querySelectorAll('.mon-step.running [data-start]').forEach(el => {
      el.textContent = stepDur(el.dataset.start, null);
    });
  }
}

function makeStepRow(name, status, conclusion, startedAt, completedAt) {
  const row = document.createElement('div');
  let cls = 'mon-step';
  let ic = 'i-circle';
  let icCls = '';
  if (status === 'completed') {
    if (conclusion === 'success') {
      cls += ' ok';
      ic = 'i-check';
    } else if (conclusion === 'skipped') {
      cls += ' skip';
      ic = 'i-circle';
    } else {
      cls += ' fail';
      ic = 'i-x';
    }
  } else if (status === 'in_progress') {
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
  nm.textContent = name;
  nm.title = name;

  const dur = document.createElement('span');
  dur.className = 'mon-step-dur';
  if (status === 'in_progress' && startedAt) {
    dur.dataset.start = startedAt;
    dur.textContent = stepDur(startedAt, null);
  } else if (status === 'completed' && conclusion === 'skipped') {
    dur.textContent = 'skipped';
  } else if (startedAt) {
    dur.textContent = stepDur(startedAt, completedAt);
  }

  row.append(icWrap, nm, dur);
  return row;
}

function renderPagesBuildBox() {
  const box = $('pagesBuildBox');
  if (!box) return;
  if (!pagesEnabled && !pBuildData && !pActionsRun) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');

  const st = pActionsRun
    ? (pActionsRun.status !== 'completed' ? (pActionsRun.status === 'queued' ? 'queued' : 'building') : (pActionsRun.conclusion === 'success' ? 'built' : 'errored'))
    : ((pBuildData && pBuildData.status) || 'built');

  if (st === 'built') setBuildBadge('ok', 'Built');
  else if (st === 'queued') setBuildBadge('warn', 'Queued');
  else if (st === 'building') setBuildBadge('warn', 'Building…');
  else setBuildBadge('err', 'Failed');

  const sha = (pActionsRun && pActionsRun.head_sha) || (pBuildData && pBuildData.commit) || '';
  const errMsg = pBuildData && pBuildData.error && pBuildData.error.message;
  put('pagesBuildMeta', errMsg ? `Error: ${errMsg}` : (sha ? `Commit ${sha.slice(0, 7)}` : 'Latest deployment'));

  const list = $('pagesStepsList');
  list.textContent = '';

  if (pActionsRun && pActionsJobs.length) {
    for (const j of pActionsJobs) {
      if (pActionsJobs.length > 1) {
        const jHead = document.createElement('div');
        jHead.className = 'mon-sub';
        jHead.style.cssText = 'margin:4px 0 2px;font-weight:700;color:var(--t2)';
        jHead.textContent = j.name;
        list.appendChild(jHead);
      }
      for (const s of (j.steps || [])) {
        list.appendChild(makeStepRow(s.name, s.status, s.conclusion, s.started_at, s.completed_at));
      }
    }
  } else {
    const startTs = pBuildData && pBuildData.created_at;
    const endTs = pBuildData && pBuildData.updated_at;
    const stages = [
      {
        name: 'Queue & Prepare Site',
        status: st === 'queued' ? 'in_progress' : 'completed',
        conclusion: st === 'queued' ? null : 'success',
        start: st === 'queued' ? startTs : null
      },
      {
        name: 'Build Static Files',
        status: st === 'queued' ? 'queued' : st === 'building' ? 'in_progress' : 'completed',
        conclusion: st === 'errored' ? 'failure' : (st === 'built' ? 'success' : null),
        start: st === 'building' ? startTs : null,
        end: st === 'built' || st === 'errored' ? endTs : null
      },
      {
        name: 'Deploy to GitHub Pages',
        status: st === 'built' ? 'completed' : st === 'errored' ? 'completed' : 'queued',
        conclusion: st === 'built' ? 'success' : (st === 'errored' ? 'skipped' : null)
      }
    ];
    for (const s of stages) {
      list.appendChild(makeStepRow(s.name, s.status, s.conclusion, s.start, s.end));
    }
  }

  const actBox = $('pagesBuildActions');
  const hasLog = !!(pActionsRun && pActionsJobs.length) || !!errMsg;
  actBox.classList.toggle('hidden', !hasLog);

  syncPagesCollapse();
  updatePagesLiveTimers();
}

async function loadPagesBuildDetails(repoBase) {
  pBuildData = null;
  pActionsRun = null;
  pActionsJobs = [];

  const [latestBuild, runsRes] = await Promise.all([
    ghFetch(`${repoBase}/pages/builds/latest`).catch(() => null),
    ghFetch(`${repoBase}/actions/runs?per_page=10`).catch(() => null)
  ]);

  pBuildData = latestBuild;
  const runs = (runsRes && runsRes.workflow_runs) || [];
  pActionsRun = runs.find(r =>
    /pages/i.test(r.name || '') || /pages-build-deployment/i.test(r.path || '')
  ) || null;

  if (pActionsRun) {
    try {
      const jobsRes = await ghFetch(`${repoBase}/actions/runs/${pActionsRun.id}/jobs`);
      pActionsJobs = (jobsRes && jobsRes.jobs) || [];
    } catch (_) {}
  }

  renderPagesBuildBox();

  const isBuilding =
    (pActionsRun && pActionsRun.status !== 'completed') ||
    (pBuildData && (pBuildData.status === 'building' || pBuildData.status === 'queued'));

  stopPagesTimers();
  if (isBuilding) {
    pBuildTick = setInterval(updatePagesLiveTimers, 1000);
    pBuildPoll = setTimeout(() => {
      if (!$('viewPages').classList.contains('hidden')) refreshPagesStatus();
    }, 3000);
  }
}

let pagesRefreshing = false;
export async function refreshPagesStatus(opts = {}) {
  const manual = !!opts.manual;
  const rBtn = $('btnPagesRefresh');
  const rIc = rBtn && rBtn.querySelector('.ic');
  const connected = !!(state.connected && state.token && state.username && state.repo);
  $('pagesEmpty').classList.toggle('hidden', connected);
  $('pagesContent').classList.toggle('hidden', !connected);
  if (!connected) {
    stopPagesTimers();
    if (manual) toast('Connect to GitHub and select a repository first.', 'warn');
    return;
  }
  if (pagesRefreshing && !manual) return;
  pagesRefreshing = true;
  if (manual && rBtn) {
    rBtn.disabled = true;
    if (rIc) rIc.classList.add('spin');
    pLogCache.clear();
  }
  let refreshMsg = '';
  let refreshType = 'ok';

  const owner = state.username;
  const repo = state.repo;
  const repoKey = `${owner}/${repo}`;
  const repoBase = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  put('pagesRepoName', repoKey);

  const brSel = $('pagesBranch');
  if (repoKey !== pagesRepoKey) {
    pagesRepoKey = repoKey;
    pagesEnabled = false;
    pBuildData = null;
    pActionsRun = null;
    pActionsJobs = [];
    pLogCache.clear();
    stopPagesTimers();
    brSel.textContent = '';
    setPagesUrl('');
    $('btnPagesUnpublish').classList.add('hidden');
    if ($('pagesBuildBox')) $('pagesBuildBox').classList.add('hidden');
  }

  // Populate branches
  const curBr = brSel.value || state.branch || 'main';
  try {
    const brs = await ghFetch(`${repoBase}/branches?per_page=100`);
    const names = brs.map(b => b.name);
    if (names.length) {
      brSel.textContent = '';
      names.forEach(n => brSel.appendChild(new Option(n, n)));
      brSel.value = names.includes(curBr) ? curBr : names[0];
    }
  } catch (_) {
    if (!brSel.options.length) {
      brSel.appendChild(new Option(curBr, curBr));
      brSel.value = curBr;
    }
  }

  // Check Pages status
  setPagesStatus('idle', 'Checking…');
  try {
    const info = await ghFetch(`${repoBase}/pages`);
    pagesEnabled = true;
    const st = info.status || 'built';
    if (st === 'built') setPagesStatus('ok', 'Published');
    else if (st === 'building' || st === 'queued') setPagesStatus('warn', 'Building…');
    else if (st === 'errored') setPagesStatus('err', 'Build error');
    else setPagesStatus('ok', 'Published');

    if (info.source) {
      if (info.source.branch && Array.from(brSel.options).some(o => o.value === info.source.branch)) {
        brSel.value = info.source.branch;
      }
      if (info.source.path) {
        $('pagesFolder').value = info.source.path === '/docs' ? '/docs' : '/';
      }
    }
    setPagesUrl(info.html_url || defaultPagesUrl(owner, repo));
    $('btnPagesUnpublish').classList.remove('hidden');
    put('btnPagesPublishTxt', 'Update & Rebuild Site');
    refreshMsg = st === 'built' ? 'Pages refreshed — Published' : st === 'building' || st === 'queued' ? 'Pages refreshed — Building…' : st === 'errored' ? 'Pages refreshed — Build error' : 'Pages refreshed — Published';
    refreshType = st === 'errored' ? 'err' : (st === 'building' || st === 'queued' ? 'warn' : 'ok');
    await loadPagesBuildDetails(repoBase);
  } catch (e) {
    pagesEnabled = false;
    stopPagesTimers();
    $('btnPagesUnpublish').classList.add('hidden');
    if ($('pagesBuildBox')) $('pagesBuildBox').classList.add('hidden');
    put('btnPagesPublishTxt', 'Publish to GitHub Pages');
    if (e && e.status === 404) {
      setPagesStatus('idle', 'Not published');
      setPagesUrl('');
      refreshMsg = 'Pages refreshed — Not published';
      refreshType = 'info';
    } else if (e && e.status === 403) {
      setPagesStatus('err', 'Permission / Plan limit');
      setPagesUrl('');
      refreshMsg = 'Pages refreshed — Permission or plan limit';
      refreshType = 'warn';
    } else {
      setPagesStatus('err', 'Unavailable');
      setPagesUrl('');
      refreshMsg = (e && e.message) || 'Could not refresh GitHub Pages status.';
      refreshType = 'err';
    }
  } finally {
    pagesRefreshing = false;
    if (rBtn) {
      rBtn.disabled = false;
      if (rIc) rIc.classList.remove('spin');
    }
    if (manual && refreshMsg) toast(refreshMsg, refreshType);
  }
}

function syncPagesCollapse() {
  const body = $('pagesBuildBody');
  const btn = $('btnPagesCollapse');
  const head = $('pagesBuildBox') && $('pagesBuildBox').querySelector('.mon-head');
  if (!body || !btn) return;
  body.classList.toggle('hidden', pBuildCollapsed);
  btn.setAttribute('aria-expanded', String(!pBuildCollapsed));
  btn.setAttribute('aria-label', pBuildCollapsed ? 'Show build process' : 'Hide build process');
  if (head) head.classList.toggle('is-collapsed', pBuildCollapsed);
}

async function getPagesLogText() {
  if (pActionsRun && pActionsJobs.length) {
    const targetJob = pActionsJobs.find(j => j.conclusion === 'failure') || pActionsJobs[0];
    if (pLogCache.has(targetJob.id)) return pLogCache.get(targetJob.id);
    const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
    const res = await fetch(`${repoBase}/actions/jobs/${targetJob.id}/logs`, {
      headers: {
        Authorization: `Bearer ${state.token}`,
        Accept: 'application/vnd.github+json'
      },
      cache: 'no-store'
    });
    if (res.ok) {
      const raw = await res.text();
      pLogCache.set(targetJob.id, raw);
      return raw;
    }
  }
  if (pBuildData && pBuildData.error && pBuildData.error.message) {
    return `GitHub Pages Build Error\nCommit: ${pBuildData.commit || 'unknown'}\nStatus: ${pBuildData.status}\nMessage: ${pBuildData.error.message}\n`;
  }
  return null;
}

async function downloadPagesLog() {
  const btn = $('btnPagesDownloadLog');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Downloading…</span>`;
  try {
    const txt = await getPagesLogText();
    if (!txt) {
      toast('No build log available yet.', 'warn');
      return;
    }
    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.repo}-pages-build-log.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Downloaded Pages build log');
  } catch (e) {
    toast(e.message || 'Could not download log.', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}



async function publishPages() {
  if (pagesBusy) return;
  if (!state.connected || !state.token || !state.repo) {
    toast('Connect to GitHub and select a repository first.', 'warn');
    onNeedConnect();
    return;
  }

  const owner = state.username;
  const repo = state.repo;
  const repoBase = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const branch = $('pagesBranch').value || state.branch || 'main';
  const path = $('pagesFolder').value || '/';

  pagesBusy = true;
  const btn = $('btnPagesPublish');
  btn.disabled = true;
  const orig = btn.innerHTML;
  btn.innerHTML = `${ICON('i-spinner', 'spin')}<span>Publishing…</span>`;

  let ok = false;
  try {
    const body = JSON.stringify({ source: { branch, path } });
    let res;
    if (pagesEnabled) {
      res = await ghFetch(`${repoBase}/pages`, { method: 'PUT', body });
    } else {
      try {
        res = await ghFetch(`${repoBase}/pages`, { method: 'POST', body });
      } catch (e) {
        if (e && e.status === 409) {
          res = await ghFetch(`${repoBase}/pages`, { method: 'PUT', body });
        } else {
          throw e;
        }
      }
    }
    pagesEnabled = true;
    ok = true;
    const url = (res && res.html_url) || defaultPagesUrl(owner, repo);
    setPagesStatus('warn', 'Building…');
    setPagesUrl(url);
    $('btnPagesUnpublish').classList.remove('hidden');
    put('btnPagesPublishTxt', 'Update & Rebuild Site');
    toast('GitHub Pages published! Monitoring build…');
  } catch (e) {
    let msg = (e && e.message) || 'Could not publish GitHub Pages.';
    if (e && e.status === 422) {
      msg = 'Push at least one file (like index.html) to the selected branch before enabling GitHub Pages.';
    } else if (e && e.status === 403) {
      msg = 'GitHub Pages requires a public repository (or GitHub Pro for private repos) and "repo" scope.';
    }
    toast(msg, 'err');
  } finally {
    pagesBusy = false;
    btn.disabled = false;
    btn.innerHTML = orig;
  }

  if (ok) {
    setTimeout(() => { if (!$('viewPages').classList.contains('hidden')) refreshPagesStatus(); }, 1500);
  }
}

async function unpublishPages() {
  if (pagesBusy || !pagesEnabled) return;
  if (!await confirmBox(
    'Unpublish GitHub Pages?',
    `Your live site for ${state.username}/${state.repo} will be taken offline. Your repository files will not be deleted.`,
    'Unpublish',
    'Cancel'
  )) return;

  pagesBusy = true;
  const repoBase = `${API}/repos/${encodeURIComponent(state.username)}/${encodeURIComponent(state.repo)}`;
  try {
    await ghFetch(`${repoBase}/pages`, { method: 'DELETE' });
    pagesEnabled = false;
    stopPagesTimers();
    setPagesStatus('idle', 'Not published');
    setPagesUrl('');
    $('btnPagesUnpublish').classList.add('hidden');
    if ($('pagesBuildBox')) $('pagesBuildBox').classList.add('hidden');
    put('btnPagesPublishTxt', 'Publish to GitHub Pages');
    toast('GitHub Pages unpublished');
  } catch (e) {
    toast((e && e.message) || 'Could not unpublish site.', 'err');
  } finally {
    pagesBusy = false;
  }
}

async function copyPagesUrl() {
  if (!pagesLiveUrl) return;
  try {
    await navigator.clipboard.writeText(pagesLiveUrl);
    toast('Site link copied!');
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = pagesLiveUrl;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('Site link copied!');
    } catch (__) {
      toast('Could not copy link automatically.', 'warn');
    }
    ta.remove();
  }
}

export function initPages({ openConnect } = {}) {
  if (openConnect) onNeedConnect = openConnect;
  $('btnPagesConnect').addEventListener('click', () => onNeedConnect());
  $('btnPagesRefresh').addEventListener('click', () => refreshPagesStatus({ manual: true }));
  $('btnPagesPublish').addEventListener('click', publishPages);
  $('btnPagesUnpublish').addEventListener('click', unpublishPages);
  $('btnPagesCopy').addEventListener('click', copyPagesUrl);
  $('btnPagesCollapse').addEventListener('click', () => {
    pBuildCollapsed = !pBuildCollapsed;
    syncPagesCollapse();
  });
  $('btnPagesDownloadLog').addEventListener('click', downloadPagesLog);
  window.addEventListener('gh:repo-changed', () => {
    if (!$('viewPages').classList.contains('hidden')) refreshPagesStatus();
  });
}
