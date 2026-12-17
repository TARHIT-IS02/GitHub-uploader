/* ==========================================================================
   NOTIFICATIONS (Service Worker registration & Push/Local Notifications)
   ========================================================================== */
import { NASK, settings, saveSettings } from './state.js';
import { $ } from './utils.js';
import { toast, openModal, closeModal } from './ui.js';

export const notifSupported = () => 'Notification' in window;
export const notifPerm = () => (notifSupported() ? Notification.permission : 'unsupported');
export const notifOn = () => notifPerm() === 'granted' && settings.notify !== false;

let swReg = null;
try {
  if (
    'serviceWorker' in navigator &&
    (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
  ) {
    navigator.serviceWorker.register('sw.js').then(r => { swReg = r; }).catch(() => {});
  }
} catch (_) {}

export async function notify(title, body, tag) {
  if (!notifOn()) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  const opts = {
    body,
    tag: tag || 'gh-uploader',
    renotify: true,
    icon: 'assets/images/icon-192.png',
    badge: 'assets/images/badge-96.png',
    vibrate: [140, 70, 140],
    timestamp: Date.now(),
    data: { url: location.href }
  };
  try {
    let reg = swReg;
    if (!reg && 'serviceWorker' in navigator) {
      reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise(r => setTimeout(r, 1500))
      ]);
    }
    if (reg && reg.showNotification) {
      await reg.showNotification(title, { ...opts, actions: [{ action: 'open', title: 'Open app' }] });
      return;
    }
  } catch (_) {}
  try {
    const { vibrate, badge, renotify, timestamp, ...o } = opts;
    new Notification(title, o);
  } catch (_) {}
}

export async function askNotifyPermission() {
  if (!notifSupported()) {
    toast('This browser does not support notifications.', 'warn');
    return false;
  }
  let p = Notification.permission;
  if (p === 'default') {
    try { p = await Notification.requestPermission(); } catch (_) { p = Notification.permission; }
  }
  if (p === 'granted') {
    settings.notify = true;
    saveSettings();
    toast('Notifications are on');
    return true;
  }
  if (p === 'denied') {
    toast('Notifications are blocked. Allow them in your browser’s site settings.', 'warn');
  }
  return false;
}

let nfRes = null;
let nfWait = null;

export const needNotifyAsk = () => {
  let d = false;
  try { d = !!localStorage.getItem(NASK); } catch (_) {}
  return notifSupported() && notifPerm() === 'default' && settings.notify !== false && !d;
};

export function askNotifyModal() {
  return new Promise(res => {
    nfRes = res;
    nfWait = null;
    openModal('mNotif');
  });
}

export function settleNotif() {
  const r = nfRes;
  const w = nfWait;
  nfRes = null;
  nfWait = null;
  if (r) Promise.resolve(w).then(() => r());
}

export function initNotifications(syncSettings) {
  $('nfYes').addEventListener('click', () => {
    nfWait = askNotifyPermission();
    closeModal('mNotif');
  });
  $('nfNo').addEventListener('click', () => {
    try { localStorage.setItem(NASK, '1'); } catch (_) {}
    closeModal('mNotif');
  });
  $('setNotify').addEventListener('change', async e => {
    if (e.target.checked) {
      const ok = await askNotifyPermission();
      settings.notify = ok;
      saveSettings();
    } else {
      settings.notify = false;
      saveSettings();
    }
    syncSettings();
  });
}
