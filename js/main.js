/* ==========================================================================
   MAIN ENTRY POINT
   ========================================================================== */
import { loadSvgSprite } from './utils.js';
import { setUiHooks, initUI } from './ui.js';
import { initNotifications, settleNotif } from './notifications.js';
import { restoreSaved } from './storage.js';
import { render, afterFilesChanged, initFiles } from './files.js';
import { initIntake } from './intake.js';
import { pushToGitHub, initUpload } from './upload.js';
import { openConnect, renderAccount, testConnection, restoreP, initAuth } from './auth.js';
import { syncSettings, initReposAndSettings } from './repos.js';
import { initManager } from './manager.js';
import { initApk } from './apk.js';
import { initPages, refreshPagesStatus } from './pages.js';

loadSvgSprite();

setUiHooks({ render, settleNotif });
initUI();
initNotifications(syncSettings);
initFiles({ openConnect });
initIntake();
initUpload();
initAuth();
initReposAndSettings();
initManager();
initPages({ openConnect });
initApk({ openConnect, onEnterPages: refreshPagesStatus });

renderAccount();
render();

restoreSaved({
  restoreP,
  testConnection,
  afterFilesChanged,
  render,
  pushToGitHub
});
