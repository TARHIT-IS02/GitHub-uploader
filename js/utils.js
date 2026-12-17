/* ==========================================================================
   HELPERS (DOM, formatting, timers, paths, SVG sprite)
   ========================================================================== */
import { settings, state } from './state.js';

export const $ = id => document.getElementById(id);

export const ICON = (id, cls = '') =>
  `<svg class="ic ${cls}" viewBox="0 0 24 24" aria-hidden="true"><use href="#${id}"/></svg>`;

export const mkEl = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

export const escH = t =>
  String(t == null ? '' : t).replace(/[&<>"']/g, m => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m]));

export const put = (id, t) => {
  const e = $(id);
  if (e && e.textContent !== t) e.textContent = t;
};

const SVG_CACHE_KEY = 'ghSvgSprite_20261217c';
function injectSvgSprite(text) {
  if (!text) return false;
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg') return false;
  svg.id = 'ghSvgSprite';
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  const prev = document.getElementById('ghSvgSprite');
  if (prev) prev.replaceWith(svg);
  else document.body.prepend(svg);
  return true;
}

export async function loadSvgSprite() {
  let cached = '';
  try { cached = sessionStorage.getItem(SVG_CACHE_KEY) || ''; } catch (_) {}
  if (cached && injectSvgSprite(cached)) return;
  try {
    const res = await fetch('assets/svg/icons.svg?v=20261217c', { cache: 'default' });
    if (!res.ok) return;
    const text = await res.text();
    if (injectSvgSprite(text)) {
      try { sessionStorage.setItem(SVG_CACHE_KEY, text); } catch (_) {}
    }
  } catch (e) {
    console.warn('Could not load SVG icon sprite:', e);
  }
}

/* Background-proof timers via Web Worker */
let tWorker = null;
let tSeq = 0;
let tBroken = false;
const tCb = new Map();

function tFallback() {
  tBroken = true;
  try {
    if (tWorker) tWorker.terminate();
  } catch (_) {}
  tWorker = null;
  for (const [id, t] of tCb) {
    t.h = setTimeout(() => {
      tCb.delete(id);
      t.fn();
    }, Math.max(0, t.at + t.ms - Date.now()));
  }
}

export function wSet(fn, ms) {
  ms = Math.max(0, ms);
  if (!tBroken) {
    try {
      if (!tWorker) {
        const url = URL.createObjectURL(
          new Blob(['onmessage=e=>{const d=e.data;setTimeout(()=>postMessage(d.id),d.ms)}'], {
            type: 'text/javascript'
          })
        );
        tWorker = new Worker(url);
        URL.revokeObjectURL(url);
        tWorker.onmessage = e => {
          const t = tCb.get(e.data);
          if (t) {
            tCb.delete(e.data);
            t.fn();
          }
        };
        tWorker.onerror = tFallback;
      }
      const id = ++tSeq;
      tCb.set(id, { fn, ms, at: Date.now(), h: 0 });
      tWorker.postMessage({ id, ms });
      return id;
    } catch (_) {
      tFallback();
    }
  }
  return -setTimeout(fn, ms);
}

export function wClear(id) {
  if (id < 0) {
    clearTimeout(-id);
    return;
  }
  const t = tCb.get(id);
  if (t) {
    clearTimeout(t.h);
    tCb.delete(id);
  }
}

export const sleep = ms => new Promise(r => wSet(r, ms));

export const fmtDur = sec => {
  sec = Math.max(1, Math.round(sec));
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60);
  if (m < 60) return m + 'm ' + (sec % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
};

export const fmtSize = b => {
  if (!b) return '0 KB';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < 3) {
    v /= 1024;
    i++;
  }
  let s = v.toFixed(v < 10 && i > 0 ? 1 : 0);
  if (parseFloat(s) >= 1024 && i < 3) {
    v /= 1024;
    i++;
    s = v.toFixed(1);
  }
  return `${s} ${u[i]}`;
};

export const encPath = p => p.split('/').map(encodeURIComponent).join('/');
export const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export const yieldNow = (() => {
  const q = [];
  const ch = new MessageChannel();
  ch.port1.onmessage = () => {
    const r = q.shift();
    if (r) r();
  };
  return () => new Promise(r => {
    q.push(r);
    ch.port2.postMessage(0);
  });
})();

export const idle = window.requestIdleCallback
  ? f => requestIdleCallback(f, { timeout: 4000 })
  : f => setTimeout(f, 2000);

/* Path validation & junk filtering */
export const splitPath = p => String(p || '').replace(/\\/g, '/').split('/').filter(s => s && s !== '.');
const BADCHAR = /[\u0000-\u001f\u007f]/;

export function cleanPath(p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').normalize('NFC');
  if (BADCHAR.test(s)) return { err: 'contains control characters' };
  if (/^\//.test(s) || /^[A-Za-z]:(\/|$)/.test(s)) return { err: 'absolute path' };
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return { err: 'contains “..”' };
    if (seg.toLowerCase() === '.git') return { err: '.git folders can’t be uploaded' };
    parts.push(seg);
  }
  if (!parts.length) return { err: 'empty path' };
  return { path: parts.join('/'), parts };
}

export const normPath = p => {
  const c = cleanPath(p);
  return c.err ? null : c.path;
};

export function parseTarget(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s || /^\.?\/*$/.test(s)) return { path: '' };
  const c = cleanPath(s.replace(/^\/+/, ''));
  return c.err ? { err: `Target folder ${c.err}.` } : { path: c.path };
}

const JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
export function isJunkName(path) {
  const parts = splitPath(path);
  if (!parts.length) return true;
  return parts.some(p => p.toLowerCase() === '__macosx') || JUNK.has(parts[parts.length - 1].toLowerCase());
}

export const skipped = it => it.junk && settings.skipJunk;
export const liveItems = b => b.items.filter(i => !i.removed && !skipped(i));

export function wrapperOf(items) {
  const base = items.filter(it => !skipped(it));
  if (base.length && base.every(it => it.parts.length > 1 && it.parts[0] === base[0].parts[0])) {
    return base[0].parts[0];
  }
  return null;
}

export const mkItem = (path, size, blob) => {
  const parts = path.split('/');
  return { path, parts, name: parts[parts.length - 1], size, blob };
};

export const fullPath = p => (state.targetPath ? `${state.targetPath}/${p}` : p);
