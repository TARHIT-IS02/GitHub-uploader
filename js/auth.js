/* ==========================================================================
   AUTH, CONNECTION & MULTI-ACCOUNT MANAGEMENT
   ========================================================================== */
import { API, AKEY, CKEY, state } from './state.js';
import { $, escH, put, encPath, parseTarget } from './utils.js';
import { ghFetch } from './api.js';
import { toast, clearToasts, openModal, closeModal, confirmBox } from './ui.js';
import { render } from './files.js';

export function parseRepoInput(raw) {
  let s = String(raw || '').trim();
  let owner = '';
  let branch = '';
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)(?:\/tree\/([^/?#\s]+))?/i.exec(s);
  if (m) {
    owner = m[1];
    s = m[2];
    if (m[3]) {
      try { branch = decodeURIComponent(m[3]); } catch (_) { branch = m[3]; }
    }
  }
  s = s.replace(/\/+$/, '').replace(/\.git$/i, '');
  return { owner, repo: s, branch };
}

export function branchError(b) {
  if (!b) return 'Enter a branch name.';
  if (/\s/.test(b)) return 'Branch names can’t contain spaces.';
  if (/[~^:?*\[\\\u0000-\u001f\u007f]/.test(b)) return 'Branch names can’t contain ~ ^ : ? * [ a backslash or control characters.';
  if (b.includes('..') || b.includes('//') || b.includes('@{')) return 'Branch names can’t contain “..”, “//” or “@{”.';
  if (b.startsWith('/') || b.endsWith('/') || b.startsWith('-')) return 'Branch names can’t start with “-” or start/end with “/”.';
  if (b.endsWith('.') || b.endsWith('.lock')) return 'Branch names can’t end with “.” or “.lock”.';
  if (b === '@' || b.split('/').some(s => s.startsWith('.'))) return 'Branch names can’t be “@” or have a part that starts with “.”.';
  return '';
}

export async function testConnection(mode = 'all', commit = false) {
  const say = (type, msg, opts) => {
    if (mode === 'none' || (mode === 'errors' && type !== 'err')) return;
    toast(msg, type, opts || {});
  };
  const token = state.token;
  const pr = parseRepoInput($('inRepo').value);
  if (pr.owner) $('inUser').value = pr.owner;
  $('inRepo').value = pr.repo;
  if (pr.branch) $('inBranch').value = pr.branch;

  const username = $('inUser').value.trim();
  const repo = pr.repo;
  const branch = $('inBranch').value.trim() || 'main';
  if (!token || !username || !repo) {
    say('err', 'Please fill in the token, username and repository.');
    return false;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    say('err', 'Usernames can only use letters, numbers, dots, hyphens and underscores.');
    return false;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(repo) || /^\.+$/.test(repo)) {
    say('err', 'Repository names can only use letters, numbers, dots, hyphens and underscores.');
    return false;
  }
  const bErr = branchError(branch);
  if (bErr) {
    say('err', bErr);
    return false;
  }

  say('info', 'Testing connection…', { sticky: true });
  const prev = {
    token: state.token,
    username: state.username,
    repo: state.repo,
    branch: state.branch,
    defaultBranch: state.defaultBranch
  };
  Object.assign(state, { token, username, repo, branch });
  let ok = false;

  try {
    const R = `${API}/repos/${encodeURIComponent(username)}/${encodeURIComponent(repo)}`;
    const data = await ghFetch(R);
    state.defaultBranch = data.default_branch;
    if (data.permissions && data.permissions.push === false) {
      say('err', `Connected to ${data.full_name}, but this token has no push access.`);
      return false;
    }
    let note = '';
    try {
      await ghFetch(`${R}/branches/${encPath(branch)}`);
    } catch (_) {
      note = ` Branch “${branch}” doesn't exist yet — it will be created on first push.`;
    }
    say(note ? 'warn' : 'ok', `Connected to ${data.full_name}.${note}`);
    ok = true;
    return true;
  } catch (err) {
    say('err', err.message);
    return false;
  } finally {
    if (!(ok && commit)) Object.assign(state, prev);
  }
}

export function persistCreds() {
  try {
    if ($('chkRemember').checked) {
      localStorage.setItem(CKEY, JSON.stringify({
        username: state.username,
        repo: state.repo,
        branch: state.branch,
        targetPath: state.targetPath,
        token: state.token
      }));
    } else {
      localStorage.removeItem(CKEY);
    }
    mirrorAccount();
  } catch (_) {}
}

export function getAccts() {
  try {
    const a = JSON.parse(localStorage.getItem(AKEY) || '{}');
    return a && typeof a === 'object' ? a : {};
  } catch (_) {
    return {};
  }
}

export function putAccts(a) {
  try { localStorage.setItem(AKEY, JSON.stringify(a)); } catch (_) {}
}

let reposLoading = false;
let reposLoaded = false;
let reposErr = false;

export function closeQuickRepo() {
  const qDrop = $('quickRepoDrop');
  const qBtn = $('btnEdit');
  if (!qDrop || qDrop.classList.contains('hidden')) return;
  qDrop.classList.add('hidden');
  if (qBtn) qBtn.setAttribute('aria-expanded', 'false');
}

function renderQuickRepoList() {
  const qList = $('qRepoList');
  const qSearch = $('qRepoSearch');
  if (!qList) return;
  const q = ((qSearch && qSearch.value) || '').trim().toLowerCase();
  const cur = (state.username + '/' + state.repo).toLowerCase();
  const items = state.repos.filter(r => !q || r.full_name.toLowerCase().includes(q));
  if (!items.length) {
    let emptyMsg = 'No repositories found.';
    if (reposLoading) emptyMsg = 'Loading repositories…';
    else if (reposErr && !state.repos.length) emptyMsg = 'Could not load repositories. Use options below.';
    else if (state.repos.length) emptyMsg = 'No matching repositories.';
    qList.innerHTML = `<div class="tree-empty" style="padding:12px 8px">${emptyMsg}</div>`;
    return;
  }
  qList.innerHTML = items.slice(0, 80).map(r => {
    const active = r.full_name.toLowerCase() === cur;
    const ic = r.private ? 'i-lock' : 'i-repo';
    return `<button class="qrepo-item${active ? ' active' : ''}" data-qrepo="${escH(r.full_name)}" type="button" role="option" aria-selected="${active}">` +
      `<svg class="ic sm" viewBox="0 0 24 24"><use href="#${ic}"/></svg>` +
      `<span>${escH(r.full_name)}</span>` +
      (active ? `<svg class="ic sm" viewBox="0 0 24 24"><use href="#i-check"/></svg>` : '') +
      `</button>`;
  }).join('');
}

let quickRepoInited = false;
function initQuickRepoSwitcher() {
  if (quickRepoInited) return;
  const qDrop = $('quickRepoDrop');
  const qBtn = $('btnEdit');
  const qSearch = $('qRepoSearch');
  const qList = $('qRepoList');
  if (!qBtn || !qDrop) return;
  quickRepoInited = true;

  qBtn.addEventListener('click', async e => {
    e.stopPropagation();
    qDrop.classList.toggle('hidden');
    const open = !qDrop.classList.contains('hidden');
    qBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      qSearch.value = '';
      renderQuickRepoList();
      if ((!state.repos.length || !reposLoaded) && state.token && !reposLoading) {
        await loadRepos().catch(() => {});
        renderQuickRepoList();
      }
      qSearch.focus({ preventScroll: true });
    }
  });

  qSearch.addEventListener('input', renderQuickRepoList);
  qDrop.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeQuickRepo();
      qBtn.focus({ preventScroll: true });
    }
  });

  qList.addEventListener('click', e => {
    const item = e.target.closest('[data-qrepo]');
    if (!item) return;
    const full = item.dataset.qrepo;
    const r = state.repos.find(x => x.full_name === full);
    if (!r) return;
    const [owner, name] = r.full_name.split('/');
    state.username = owner;
    state.repo = name;
    state.branch = r.default_branch || 'main';
    state.defaultBranch = r.default_branch || null;
    state.targetPath = '';
    state.connected = true;
    state.done = false;
    $('inUser').value = state.username;
    $('inRepo').value = state.repo;
    $('inBranch').value = state.branch;
    $('inTarget').value = '';
    fillRepoSelect(r.full_name);
    persistCreds();
    renderAccount();
    render();
    closeQuickRepo();
    window.dispatchEvent(new CustomEvent('gh:repo-changed'));
    toast(`Switched to ${r.full_name}`);
  });

  $('btnRepoAdv').addEventListener('click', () => {
    closeQuickRepo();
    openRepoModal();
  });

  document.addEventListener('click', e => {
    if (!qDrop.classList.contains('hidden') && !qDrop.contains(e.target) && !qBtn.contains(e.target)) {
      closeQuickRepo();
    }
  });
}

export function mirrorAccount() {
  const u = state.user;
  if (!u || !u.login) return;
  let c = null;
  try { c = JSON.parse(localStorage.getItem(CKEY) || 'null'); } catch (_) {}
  if (!c || !c.token || c.token !== state.token) return;
  const a = getAccts();
  a[u.login] = {
    token: c.token,
    username: c.username || u.login,
    repo: c.repo || '',
    branch: c.branch || 'main',
    targetPath: c.targetPath || '',
    name: u.name || u.login,
    avatar: u.avatar_url || ''
  };
  putAccts(a);
  renderAccts();
}

export function renderAccts() {
  const a = getAccts();
  const cur = state.user && state.user.login;
  const others = Object.keys(a).filter(l => l !== cur);
  const html = others.map(l => {
    const x = a[l] || {};
    return (
      `<div class="acct who" style="display:flex;align-items:center;gap:10px;margin-bottom:8px">` +
      `<img class="av" src="${escH(x.avatar || '')}" alt="" width="42" height="42" referrerpolicy="no-referrer">` +
      `<div style="flex:1;min-width:0"><b>${escH(x.name || l)}</b><small>@${escH(l)}${x.repo ? ' · ' + escH(x.repo) : ''}</small></div>` +
      `<button class="btn primary sm" data-sw="${escH(l)}" type="button">Switch</button>` +
      `<button class="btn ghost sm" data-rm="${escH(l)}" type="button" aria-label="Remove @${escH(l)}"><svg class="ic sm" viewBox="0 0 24 24"><use href="#i-x"/></svg></button></div>`
    );
  }).join('');

  for (const id of ['acctListS', 'acctListC']) {
    const box = $(id);
    box.classList.toggle('hidden', !others.length);
    const acl = box.querySelector('.acl');
    acl.innerHTML = html;
    acl.querySelectorAll('img.av').forEach(img => {
      img.addEventListener('error', () => { img.style.visibility = 'hidden'; }, { once: true });
    });
  }
}

export function renderAccount() {
  const u = state.user;
  $('acctBox').classList.toggle('hidden', !u);
  $('fldPick').classList.toggle('hidden', !state.repos.length);
  const name = u ? (u.name || u.login) : 'Not signed in';
  const sub = u ? '@' + u.login : 'Connect to see your account';
  for (const k of ['a', 's']) {
    put(k + 'Name', name);
    put(k + 'Sub', sub);
    const av = $(k + 'Av');
    if (u && u.avatar_url) {
      if (av.getAttribute('src') !== u.avatar_url) av.src = u.avatar_url;
      av.classList.remove('hidden');
    } else {
      av.classList.add('hidden');
    }
  }
  const h = $('hdAv');
  if (u && u.avatar_url) {
    if (h.getAttribute('src') !== u.avatar_url) h.src = u.avatar_url;
    h.alt = u.login;
    h.classList.remove('hidden');
  } else {
    h.classList.add('hidden');
  }
  $('pillConn').classList.toggle('on', state.connected || !!u);
  $('btnManage').classList.toggle('hidden', !u && !state.connected);
  if (!state.connected) {
    put('pillText', u ? '@' + u.login : 'Not connected');
    if ($('pillSub')) put('pillSub', u ? 'connected' : 'offline');
  }
}

export async function loadUser() {
  try {
    state.user = await ghFetch(`${API}/user`);
  } catch (e) {
    state.user = null;
    renderAccount();
    throw e;
  }
  renderAccount();
  mirrorAccount();
  return state.user;
}

export function fillRepoSelect(selected) {
  const sel = $('selRepo');
  const frag = document.createDocumentFragment();
  sel.textContent = '';
  frag.appendChild(new Option('Choose a repository…', ''));
  for (const r of state.repos) {
    frag.appendChild(new Option(r.full_name + (r.private ? ' (private)' : ''), r.full_name));
  }
  sel.appendChild(frag);
  if (selected) sel.value = selected;
  renderAccount();
}

export async function loadRepos() {
  const MAX_REPOS = 2000;
  let url = `${API}/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member`;
  const out = [];
  let partial = false;
  let capped = false;
  let pages = 0;
  reposLoading = true;
  reposErr = false;

  try {
    while (url) {
      let r;
      try {
        r = await ghFetch(url, { meta: true });
      } catch (e) {
        if (!pages) {
          reposErr = true;
          throw e;
        }
        partial = true;
        break;
      }
      pages++;
      for (const x of r.data) out.push(x);
      if (out.length >= MAX_REPOS) {
        capped = true;
        break;
      }
      const m = /<([^>]+)>\s*;\s*rel="next"/.exec(r.link);
      url = m && m[1].startsWith(API + '/') ? m[1] : null;
    }
    if (capped && out.length > MAX_REPOS) out.length = MAX_REPOS;
    state.repos = out.filter(r => !r.archived && (!r.permissions || r.permissions.push));
    reposLoaded = true;
    const cur = state.username && state.repo ? state.username + '/' + state.repo : undefined;
    fillRepoSelect(cur);
    if (!$('quickRepoDrop').classList.contains('hidden')) renderQuickRepoList();
    if (partial) toast('Some repositories could not be loaded — type the name manually.', 'warn');
    else if (capped) toast('Showing the first 2,000 repositories — type the name manually for any others.', 'warn');
  } finally {
    reposLoading = false;
  }
}

function uncacheToken(t) {
  try {
    const o = JSON.parse(localStorage.getItem(CKEY) || 'null');
    if (o && o.token === t) {
      delete o.token;
      localStorage.setItem(CKEY, JSON.stringify(o));
    }
  } catch (_) {}
}

function otherAcctCount() {
  const a = getAccts();
  const cur = state.user && state.user.login;
  return Object.keys(a).filter(l => l !== cur).length;
}

export function openAccountModal(fromSwitch) {
  clearToasts();
  const sw = fromSwitch === true;
  const none = !otherAcctCount();
  $('inToken').value = '';
  $('inToken').type = 'password';
  $('btnEye').setAttribute('aria-label', 'Show token');
  $('tAcctTxt').textContent = sw ? 'Switch or add account' : 'Add GitHub account';
  $('acctEmptyC').classList.toggle('hidden', !(sw && none));
  renderAccts();
  openModal('mAcct');
  const mb = $('mAcct').querySelector('.mb');
  if (mb) mb.scrollTop = 0;
}

export function openRepoModal() {
  clearToasts();
  closeQuickRepo();
  renderAccount();
  openModal('mSetup');
  if (state.token && !state.repos.length && !reposLoading) loadRepos().catch(() => {});
}

export function openConnect() {
  if (state.token) openRepoModal();
  else openAccountModal();
}

export function forgetConnection() {
  closeQuickRepo();
  state.connected = false;
  state.token = '';
  state.user = null;
  state.repos = [];
  state.username = '';
  state.repo = '';
  state.branch = 'main';
  state.targetPath = '';
  state.defaultBranch = null;
  reposLoaded = false;
  reposErr = false;
  fillRepoSelect();
  $('inToken').value = '';
  $('chkRemember').checked = true;
  try { localStorage.removeItem(CKEY); } catch (_) {}
  render();
}

export async function signOut(login) {
  const cur = state.user && state.user.login;
  login = login || cur;
  if (state.uploading) {
    toast('Wait for the upload to finish first.', 'warn');
    return;
  }
  const who = login ? '@' + login : 'this account';
  if (!await confirmBox('Sign out?', `The saved key for ${who} will be removed from this browser.`, 'Sign out')) return;
  if (login) {
    const a = getAccts();
    delete a[login];
    putAccts(a);
  }
  if (!login || login === cur) {
    forgetConnection();
    $('inUser').value = '';
    $('inRepo').value = '';
  }
  renderAccts();
  toast(Object.keys(getAccts()).length ? 'Signed out. You can switch to another saved account.' : 'Signed out', 'warn');
}

function switchAccount(login) {
  if (state.uploading) {
    toast('Wait for the upload to finish first.', 'warn');
    return;
  }
  const x = getAccts()[login];
  if (!x || !x.token) return;
  try {
    localStorage.setItem(CKEY, JSON.stringify({
      username: x.username,
      repo: x.repo,
      branch: x.branch,
      targetPath: x.targetPath,
      token: x.token
    }));
  } catch (_) {}
  toast('Switching to @' + login + '…', 'info');
  setTimeout(() => location.reload(), 250);
}

function addAccount() {
  if (state.uploading) {
    toast('Wait for the upload to finish first.', 'warn');
    return;
  }
  mirrorAccount();
  openAccountModal();
}

export const restoreP = (async function restore() {
  try {
    const c = JSON.parse(localStorage.getItem(CKEY) || 'null');
    if (!c) return;
    $('inUser').value = c.username || '';
    $('inRepo').value = c.repo || '';
    $('inBranch').value = c.branch || 'main';
    $('inTarget').value = c.targetPath || '';
    if (!c.token) return;
    $('chkRemember').checked = true;
    state.token = c.token;
    const chain = loadUser()
      .then(u => { if (!$('inUser').value.trim()) $('inUser').value = u.login; })
      .then(loadRepos)
      .then(() => { if (c.username && c.repo) fillRepoSelect(c.username + '/' + c.repo); })
      .catch(e => {
        if (e && e.status === 401) {
          uncacheToken(c.token);
          if (state.token === c.token) state.token = '';
        }
      });
    if (c.username && c.repo && await testConnection('none', true)) {
      state.targetPath = parseTarget(c.targetPath).path || '';
      state.connected = true;
      render();
    }
    await chain;
  } catch (_) {}
})();

export function initAuth() {
  ['hdAv', 'aAv', 'sAv'].forEach(id => {
    $(id).addEventListener('error', () => $(id).classList.add('hidden'));
  });

  ['btnConnect', 'pillConn'].forEach(id => $(id).addEventListener('click', openConnect));
  $('btnDisc').addEventListener('click', () => signOut());
  $('btnSetConn').addEventListener('click', openConnect);
  $('btnSwitchAcct').addEventListener('click', () => openAccountModal(true));
  $('btnSignOut').addEventListener('click', () => $('btnDisc').click());
  $('btnAddAcct').addEventListener('click', addAccount);

  for (const id of ['acctListS', 'acctListC']) {
    $(id).addEventListener('click', e => {
      const sw = e.target.closest('[data-sw]');
      const rm = e.target.closest('[data-rm]');
      if (sw) switchAccount(sw.dataset.sw);
      else if (rm) signOut(rm.dataset.rm);
    });
  }

  $('btnTest').addEventListener('click', async e => {
    const b = e.currentTarget;
    const label = b.innerHTML;
    b.disabled = true;
    b.textContent = 'Testing…';
    try { await testConnection('all'); } finally { b.disabled = false; b.innerHTML = label; }
  });

  $('btnSave').addEventListener('click', async e => {
    const tp = parseTarget($('inTarget').value);
    if (tp.err) {
      toast(tp.err, 'err');
      return;
    }
    $('inTarget').value = tp.path;
    const b = e.currentTarget;
    const label = b.innerHTML;
    b.disabled = true;
    b.textContent = 'Checking…';
    let ok = false;
    try { ok = await testConnection('errors', true); } finally { b.disabled = false; b.innerHTML = label; }
    if (!ok) return;
    state.targetPath = tp.path;
    state.connected = true;
    persistCreds();
    clearToasts();
    closeModal('mSetup');
    window.dispatchEvent(new CustomEvent('gh:repo-changed'));
    toast('Connected to ' + state.username + '/' + state.repo);
    if (!state.user) loadUser().catch(() => {});
  });

  ['inUser', 'inRepo', 'inBranch', 'inTarget'].forEach(id =>
    $(id).addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); $('btnSave').click(); }
    })
  );
  $('inToken').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('btnVerify').click(); }
  });
  $('btnEye').addEventListener('click', e => {
    const i = $('inToken');
    const show = i.type === 'password';
    i.type = show ? 'text' : 'password';
    e.currentTarget.setAttribute('aria-label', show ? 'Hide token' : 'Show token');
  });

  $('selRepo').addEventListener('change', e => {
    const r = state.repos.find(x => x.full_name === e.target.value);
    if (!r) return;
    $('inUser').value = r.owner.login;
    $('inRepo').value = r.name;
    $('inBranch').value = r.default_branch || 'main';
  });

  $('btnVerify').addEventListener('click', async e => {
    const b = e.currentTarget;
    const label = b.textContent;
    const token = $('inToken').value.trim();
    if (!token) {
      toast('Paste your access token first', 'err');
      return;
    }
    if (state.uploading) {
      toast('Wait for the upload to finish first.', 'warn');
      return;
    }
    b.disabled = true;
    b.textContent = 'Verifying…';
    const prevToken = state.token;
    state.token = token;
    let u;
    try {
      u = await ghFetch(`${API}/user`);
    } catch (err) {
      state.token = prevToken;
      toast(err.status === 401 ? 'That token was not accepted by GitHub.' : err.message, 'err');
      b.disabled = false;
      b.textContent = label;
      return;
    }
    try {
      const old = getAccts()[u.login] || {};
      Object.assign(state, {
        user: u,
        connected: false,
        repos: [],
        username: old.username || u.login,
        repo: old.repo || '',
        branch: old.branch || 'main',
        targetPath: old.targetPath || ''
      });
      $('inUser').value = state.username;
      $('inRepo').value = state.repo;
      $('inBranch').value = state.branch;
      $('inTarget').value = state.targetPath;
      if ($('chkRemember').checked) {
        try {
          localStorage.setItem(CKEY, JSON.stringify({
            username: state.username,
            repo: state.repo,
            branch: state.branch,
            targetPath: state.targetPath,
            token
          }));
        } catch (_) {}
        mirrorAccount();
      } else {
        try { localStorage.removeItem(CKEY); } catch (_) {}
      }
      fillRepoSelect();
      renderAccount();
      render();
      await loadRepos().catch(() => {});
      if (state.repo) fillRepoSelect(state.username + '/' + state.repo);
      $('inToken').value = '';
      closeModal('mAcct');
      toast(`Signed in as @${u.login} · ${state.repos.length} repositories`);
      openRepoModal();
    } finally {
      b.disabled = false;
      b.textContent = label;
    }
  });

  initQuickRepoSwitcher();
  renderAccts();
}
