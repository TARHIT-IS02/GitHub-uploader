/* ==========================================================================
   CREATE REPOSITORY & SETTINGS PAGE
   ========================================================================== */
import {
  API, AKEY, SKEY, CKEY, RKEY, RKEY2, NASK, DEF_TPL,
  state, settings, saveSettings, getReadmeText, savedReadme, readmeBody, saveReadme
} from './state.js';
import { $, put, parseTarget } from './utils.js';
import { ghFetch } from './api.js';
import { toast, openModal, closeModal, confirmBox } from './ui.js';
import { notifPerm } from './notifications.js';
import { clearAllSaved } from './storage.js';
import { afterFilesChanged, rebuildFiles, resetBrowsePaths, render } from './files.js';
import { toBase64 } from './upload.js';
import {
  openAccountModal, closeQuickRepo, persistCreds, loadUser, fillRepoSelect, renderAccount, forgetConnection
} from './auth.js';

function readmeMeta() {
  const t = getReadmeText();
  put('readmeMeta', t.trim() ? t.length + ' characters' : 'Empty');
}

export function syncSettings() {
  $('setTpl').value = settings.tpl;
  $('setJunk').checked = settings.skipJunk;
  $('setNotify').checked = settings.notify !== false && notifPerm() !== 'denied';
  $('setPriv').checked = settings.priv;
  $('setReadme').checked = settings.readme;
  $('setReadmeUp').checked = settings.useReadme;
  $('setReadmeText').value = getReadmeText();
  readmeMeta();
}

const settingsOpen = () => $('mSettings').classList.contains('open');

function openSettingsPage() {
  closeQuickRepo();
  renderAccount();
  syncSettings();
  if (!settingsOpen()) openModal('mSettings');
}

let createFresh = true;
function openCreate() {
  if (!state.token) {
    toast('Add your GitHub account first', 'warn');
    closeModal('mSettings');
    openAccountModal();
    return;
  }
  closeModal('mSettings');
  $('newErr').classList.add('hidden');
  if (createFresh) {
    $('inNewName').value = '';
    $('inNewDesc').value = '';
    $('selVis').value = settings.priv ? 'private' : 'public';
    $('chkNewReadme').checked = settings.readme;
    createFresh = false;
  }
  put(
    'newReadmeNote',
    settings.useReadme && savedReadme()
      ? 'Uses your saved custom README.md as the first commit.'
      : 'Creates the first commit so the branch exists right away.'
  );
  openModal('mCreate');
  setTimeout(() => $('inNewName').focus({ preventScroll: true }), 300);
}

export function initReposAndSettings() {
  ['btnNewEmpty', 'btnNewRepo', 'btnNewInSetup'].forEach(id => { if ($(id)) $(id).addEventListener('click', openCreate); });
  $('inNewName').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('btnCreate').click(); }
  });

  $('btnCreate').addEventListener('click', async e => {
    const b = e.currentTarget;
    const label = b.innerHTML;
    const fail = m => {
      $('newErrTxt').textContent = m;
      $('newErr').classList.remove('hidden');
    };
    const name = $('inNewName').value.trim().replace(/\s+/g, '-');
    $('newErr').classList.add('hidden');
    if (!name) return fail('Enter a repository name.');
    if (!/^[A-Za-z0-9._-]+$/.test(name) || /^\.+$/.test(name)) {
      return fail('Use only letters, numbers, dots, hyphens and underscores.');
    }

    const readme = $('chkNewReadme').checked;
    const custom = readme && settings.useReadme ? readmeBody() : '';
    b.disabled = true;
    b.textContent = 'Creating…';

    try {
      const data = await ghFetch(`${API}/user/repos`, {
        method: 'POST',
        body: JSON.stringify({
          name,
          description: $('inNewDesc').value.trim() || undefined,
          private: $('selVis').value === 'private',
          auto_init: readme && !custom
        })
      });
      const br = data.default_branch || 'main';
      if (!Array.isArray(state.repos)) state.repos = [];
      state.repos.unshift(data);
      fillRepoSelect(data.full_name);
      $('inUser').value = data.owner.login;
      $('inRepo').value = data.name;
      $('inBranch').value = br;
      Object.assign(state, {
        username: data.owner.login,
        repo: data.name,
        branch: br,
        defaultBranch: br,
        targetPath: state.connected ? state.targetPath : (parseTarget($('inTarget').value).path || ''),
        connected: true
      });
      persistCreds();
      if (!state.user) loadUser().catch(() => {});
      let readmeFailed = false;
      if (custom) {
        try {
          const b64 = await toBase64(new Blob([custom]));
          await ghFetch(
            `${API}/repos/${encodeURIComponent(data.owner.login)}/${encodeURIComponent(data.name)}/contents/README.md`,
            {
              method: 'PUT',
              body: JSON.stringify({ message: 'Add README.md', content: b64 })
            }
          );
        } catch (_) {
          readmeFailed = true;
        }
      }
      createFresh = true;
      renderAccount();
      render();
      closeModal('mCreate');
      closeModal('mSetup');
      window.dispatchEvent(new CustomEvent('gh:repo-created', { detail: data }));
      window.dispatchEvent(new CustomEvent('gh:repo-changed'));
      if (readmeFailed) {
        toast(`Created ${data.full_name}, but custom README.md could not be added.`, 'warn');
      } else {
        toast(`Created ${data.full_name} — ready to upload`);
      }
    } catch (err) {
      const d = err.data || {};
      const useData = d.message && err.status !== 401 && !(err.status === 403 && /rate limit/i.test(d.message));
      let m = useData ? `GitHub: ${d.message}` : err.message;
      const e0 = Array.isArray(d.errors) && d.errors[0];
      const first = e0 && (typeof e0 === 'string' ? e0 : e0.message);
      if (useData && first && !m.includes(first)) m += ` — ${first}`;
      if (/scope|permission|not accessible/i.test(m)) m += ' Generate a token with the “repo” scope.';
      fail(m);
    } finally {
      b.disabled = false;
      b.innerHTML = label;
    }
  });

  $('btnSettings').addEventListener('click', openSettingsPage);
  $('setTpl').addEventListener('input', e => {
    settings.tpl = e.target.value.trim() || DEF_TPL;
    saveSettings();
  });

  [['setJunk', 'skipJunk'], ['setPriv', 'priv'], ['setReadme', 'readme'], ['setReadmeUp', 'useReadme']].forEach(([id, key]) =>
    $(id).addEventListener('change', e => {
      settings[key] = e.target.checked;
      saveSettings();
      if (key === 'skipJunk') afterFilesChanged();
    })
  );

  $('setReadmeText').addEventListener('input', e => {
    saveReadme(e.target.value);
    readmeMeta();
  });

  $('btnReadmeTpl').addEventListener('click', async () => {
    if (getReadmeText().trim() && !await confirmBox('Replace your README?', 'Your saved README will be replaced by the starter template.', 'Replace')) return;
    const t = `# ${state.repo || 'Project name'}\n\nA short description of what this project does.\n\n## Features\n\n- Feature one\n- Feature two\n\n## Getting started\n\n1. Clone the repository\n2. Follow the setup steps\n\n## License\n\nAdd your license here.\n`;
    $('setReadmeText').value = t;
    saveReadme(t);
    readmeMeta();
  });

  $('btnReadmeClear').addEventListener('click', async () => {
    if (!getReadmeText().trim()) return;
    if (!await confirmBox('Clear your README?', 'Your saved custom README will be deleted from this browser.', 'Clear')) return;
    $('setReadmeText').value = '';
    saveReadme('');
    readmeMeta();
  });

  $('btnReadmeImport').addEventListener('click', () => $('inReadmeFile').click());
  $('inReadmeFile').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      if (!/\.(md|markdown|txt|text)$/i.test(f.name) && !/^text\//.test(f.type)) {
        return toast('Choose a .md or .txt file.', 'err');
      }
      if (f.size > 512 * 1024) return toast('That file is too large for a README (max 512 KB).', 'err');
      let t;
      try { t = new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer()); } catch (_) {
        return toast('That file isn’t readable text.', 'err');
      }
      if (t.includes('\0')) return toast('That file isn’t readable text.', 'err');
      if (!t.trim()) return toast('That file is empty.', 'warn');
      if (getReadmeText().trim() && !await confirmBox('Replace your README?', `Your saved README will be replaced by “${f.name}”.`, 'Replace')) return;
      $('setReadmeText').value = t;
      saveReadme(t);
      readmeMeta();
      toast(`Imported ${f.name}`);
    } catch (_) {
      toast('Could not read that file.', 'err');
    }
  });

  $('btnHelp').addEventListener('click', () => openModal('mHelp'));
  document.querySelectorAll('.js-open-credits').forEach(b => b.addEventListener('click', () => openModal('mCredits')));

  $('btnWipe').addEventListener('click', async () => {
    if (!await confirmBox(
      'Clear saved data?',
      'Saved sign-in details, your custom README and preferences will be removed from this browser, and you will be signed out.',
      'Clear data'
    )) return;
    try {
      localStorage.removeItem(CKEY);
      localStorage.removeItem(SKEY);
      localStorage.removeItem(RKEY);
      localStorage.removeItem(AKEY);
      localStorage.removeItem(NASK);
      sessionStorage.removeItem(RKEY2);
    } catch (_) {}
    clearAllSaved();
    state.batches = [];
    rebuildFiles();
    resetBrowsePaths();
    Object.assign(settings, { tpl: DEF_TPL, notify: true, skipJunk: true, priv: false, readme: false, useReadme: false });
    saveReadme('');
    forgetConnection();
    syncSettings();
    toast('Saved data cleared', 'warn');
  });
}
