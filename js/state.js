/* ==========================================================================
   STATE, CONSTANTS & SETTINGS
   ========================================================================== */
export const API = 'https://api.github.com';
export const MAX_FILE = 100 * 1024 * 1024;
export const WARN_FILE = 50 * 1024 * 1024;
export const ZIP_MAX_ENTRIES = 20000;
export const ZIP_MAX_TOTAL = (navigator.deviceMemory && navigator.deviceMemory <= 4)
  ? 400 * 1024 * 1024
  : 1500 * 1024 * 1024;

export const ZIP_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
export const ZIP_SRI = '';

export const AKEY = 'ghUploaderAccounts';
export const SKEY = 'ghUploaderSettings';
export const CKEY = 'ghUploaderCreds';
export const RKEY = 'ghUploaderReadme';
export const RKEY2 = 'ghUploaderResume';
export const NASK = 'ghUploaderNotifAsk';
export const DEF_TPL = 'Upload {n} via GitHub Uploader';
export const TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo,delete_repo,workflow&description=GitHub%20Uploader';

export const state = {
  user: null,
  repos: [],
  token: '',
  username: '',
  repo: '',
  branch: 'main',
  targetPath: '',
  connected: false,
  defaultBranch: null,
  files: [],
  batches: [],
  issues: { replaced: 0, conflicts: [], caseClashes: [] },
  uploading: false,
  done: false,
  busy: 0
};

export const settings = {
  notify: true,
  tpl: DEF_TPL,
  skipJunk: true,
  priv: false,
  readme: false,
  useReadme: false
};

try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SKEY) || '{}'));
} catch (_) {}

export function saveSettings() {
  try {
    localStorage.setItem(SKEY, JSON.stringify(settings));
  } catch (_) {}
}

let readmeText = '';
try {
  readmeText = localStorage.getItem(RKEY) || '';
} catch (_) {}

export const getReadmeText = () => readmeText;
export const savedReadme = () => (readmeText.trim() ? readmeText : '');
export const readmeBody = () => {
  const t = savedReadme().replace(/\r\n?/g, '\n');
  return t && (t.endsWith('\n') ? t : t + '\n');
};
export function saveReadme(t) {
  readmeText = t;
  try {
    if (t.trim()) localStorage.setItem(RKEY, t);
    else localStorage.removeItem(RKEY);
  } catch (_) {}
}

let pushAbort = null;
export const getPushAbort = () => pushAbort;
export const setPushAbort = v => { pushAbort = v; };

let filesVer = 0;
export const getFilesVer = () => filesVer;
export const setFiles = arr => {
  state.files = arr;
  filesVer++;
};

let batchSeq = Date.now();
export const nextBatchId = () => ++batchSeq;
export const syncBatchSeq = id => {
  if (id > batchSeq) batchSeq = id;
};
