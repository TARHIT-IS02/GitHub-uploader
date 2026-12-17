/* ==========================================================================
   UI: TOASTS, DIALOGS, HISTORY SYNC & CUSTOM DROPDOWNS
   ========================================================================== */
import { $, ICON, escH, put } from './utils.js';

let onRender = () => {};
let onSettleNotif = () => {};
export const setUiHooks = ({ render, settleNotif }) => {
  if (render) onRender = render;
  if (settleNotif) onSettleNotif = settleNotif;
};

/* ----- Toasts ----- */
const toastLive = [];
export function toast(msg, type = 'ok', opts = {}) {
  for (let k = toastLive.length - 1; k >= 0; k--) {
    if (toastLive[k].sticky) toastLive[k].dismiss(true);
  }
  const t = document.createElement('div');
  t.className = 'toast ' + (type === 'ok' || type === 'info' ? '' : type);
  t.setAttribute('role', type === 'err' ? 'alert' : 'status');
  const icon = type === 'info'
    ? ICON('i-spinner', 'spin')
    : (type === 'err' || type === 'warn')
      ? ICON('i-alert')
      : ICON('i-checkc');
  t.innerHTML = icon + '<span></span>';
  t.lastChild.textContent = msg;
  $('toasts').appendChild(t);

  let timer = 0;
  let gone = false;
  const rec = { sticky: !!opts.sticky, dismiss: null };
  const dismiss = instant => {
    if (gone) return;
    gone = true;
    clearTimeout(timer);
    const i = toastLive.indexOf(rec);
    if (i > -1) toastLive.splice(i, 1);
    if (instant === true) {
      t.remove();
      return;
    }
    t.classList.add('out');
    setTimeout(() => t.remove(), 260);
  };
  rec.dismiss = dismiss;
  toastLive.push(rec);
  while (toastLive.length > 3) toastLive[0].dismiss(true);

  if (opts.action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ghost sm';
    b.textContent = opts.action.label;
    b.addEventListener('click', ev => {
      ev.stopPropagation();
      dismiss();
      opts.action.fn();
    });
    t.appendChild(b);
  }
  const autoMs = opts.action ? 10000 : (type === 'err' || type === 'warn' ? 6000 : 3200);
  const startTimer = () => {
    if (!opts.sticky && !gone) {
      clearTimeout(timer);
      timer = setTimeout(dismiss, autoMs);
    }
  };
  startTimer();

  // Drag / swipe-to-dismiss: top-to-bottom (downward) only (120fps GPU translate3d)
  let dragY = 0;
  let startY = 0;
  let dragging = false;
  let moved = false;
  t.style.touchAction = 'none';
  t.addEventListener('pointerdown', e => {
    if (e.target.closest('button,a') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    dragging = true;
    moved = false;
    startY = e.clientY;
    dragY = 0;
    clearTimeout(timer);
    t.style.transition = 'none';
    try { t.setPointerCapture(e.pointerId); } catch (_) {}
  });
  t.addEventListener('pointermove', e => {
    if (!dragging || gone) return;
    dragY = Math.max(0, e.clientY - startY);
    if (dragY > 6) moved = true;
    if (moved) {
      t.style.transform = `translate3d(0, ${dragY}px, 0)`;
      t.style.opacity = String(Math.max(0.12, 1 - dragY / 95));
    }
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    const dismissDown = dragY > 44;
    if (dismissDown) {
      t.style.transition = 'transform .18s ease-out, opacity .18s ease-out';
      t.style.transform = 'translate3d(0, 110px, 0)';
      t.style.opacity = '0';
      gone = true;
      clearTimeout(timer);
      const i = toastLive.indexOf(rec);
      if (i > -1) toastLive.splice(i, 1);
      setTimeout(() => t.remove(), 190);
    } else {
      t.style.transition = 'transform .2s cubic-bezier(.2, .9, .3, 1), opacity .2s ease-out';
      t.style.transform = '';
      t.style.opacity = '';
      startTimer();
    }
  };
  t.addEventListener('pointerup', endDrag);
  t.addEventListener('pointercancel', endDrag);
  t.addEventListener('click', () => {
    if (moved) { moved = false; return; }
    dismiss();
  });
}

export const clearToasts = () => {
  while (toastLive.length) toastLive[0].dismiss(true);
};

let lastErrToast = 0;
export const softToast = m => {
  const n = Date.now();
  if (n - lastErrToast < 3000) return;
  lastErrToast = n;
  try { toast(m, 'err'); } catch (_) {}
};

/* ----- Dialog stack, focus trap & swipe-to-close ----- */
export const stack = [];
const opener = {};
let confirmRes = null;
let promptRes = null;
let promptCfg = null;

function settleConfirm(v) {
  const r = confirmRes;
  confirmRes = null;
  if (r) r(v);
}

function settlePrompt(v) {
  const r = promptRes;
  promptRes = null;
  if (r) r(v);
}

const FOCUSABLE = 'a[href],button,input,select,textarea,[tabindex]';
const isShown = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
const focusables = root =>
  Array.from(root.querySelectorAll(FOCUSABLE)).filter(el => !el.disabled && el.tabIndex >= 0 && isShown(el));
const setInert = (e, on) => {
  if ('inert' in e) e.inert = on;
  else if (on) e.setAttribute('inert', '');
  else e.removeAttribute('inert');
};

function syncInert() {
  const top = stack[stack.length - 1];
  const any = stack.length > 0;
  stack.forEach((id, i) => {
    const el = $(id);
    if (el) el.style.zIndex = String(120 + i);
  });
  for (const sel of ['header', 'main', '#bar', '#bottomNav']) {
    const e = document.querySelector(sel);
    if (e) setInert(e, any);
  }
  document.querySelectorAll('.ov').forEach(ov => setInert(ov, ov.classList.contains('open') && ov.id !== top));
}

export function openModal(id) {
  const ov = $(id);
  if (!stack.includes(id)) {
    const a = document.activeElement;
    opener[id] = a && a !== document.body ? a : null;
    stack.push(id);
  }
  const m = ov.querySelector('.md');
  if (m) {
    m.style.transform = '';
    m.style.transition = '';
    m.classList.remove('dragging');
  }
  ov.classList.add('open');
  document.body.classList.add('lock');
  syncInert();
  const md = ov.querySelector('.md');
  const first = focusables(md)[0];
  try { (first || md).focus({ preventScroll: true }); } catch (_) {}
  scheduleSync();
}

export function closeModal(id) {
  const ov = $(id);
  const wasOpen = ov.classList.contains('open');
  const hadFocus = ov.contains(document.activeElement);
  ov.classList.remove('open');
  ov.style.zIndex = '';
  const i = stack.indexOf(id);
  if (i > -1) stack.splice(i, 1);
  if (!stack.length) document.body.classList.remove('lock');
  syncInert();
  const op = opener[id];
  delete opener[id];
  if (wasOpen && (hadFocus || document.activeElement === document.body) && op && document.contains(op)) {
    try { op.focus({ preventScroll: true }); } catch (_) {}
  }
  if (id === 'mConfirm') settleConfirm(false);
  if (id === 'mNotif') onSettleNotif();
  if (id === 'mPrompt') settlePrompt(null);
  scheduleSync();
  onRender();
}

export function showError(msg, retry = false, title = 'Something went wrong') {
  $('tErr').textContent = title;
  $('errTxt').textContent = msg;
  $('btnRetry').classList.toggle('hidden', !retry);
  if ($('mProg').classList.contains('open')) closeModal('mProg');
  openModal('mErr');
}

export function confirmBox(title, text, yes, no, typed) {
  return new Promise(res => {
    settleConfirm(false);
    $('cTitle').textContent = title;
    $('cText').textContent = text;
    $('cYes').textContent = yes || 'Confirm';
    $('cNo').textContent = no || 'Cancel';
    const tb = $('cTypeBox');
    tb.classList.toggle('hidden', !typed);
    $('cType').value = '';
    $('cWord').textContent = typed || '';
    $('cYes').disabled = !!typed;
    confirmRes = res;
    openModal('mConfirm');
  });
}

export function promptBox(o) {
  return new Promise(res => {
    settlePrompt(null);
    promptCfg = o;
    $('pTitle').textContent = o.title;
    $('pALbl').textContent = o.label;
    $('pA').value = o.value || '';
    $('pA').placeholder = o.ph || '';
    $('pBF').classList.toggle('hidden', !o.label2);
    $('pBLbl').textContent = o.label2 || '';
    $('pB').value = '';
    $('pErr').classList.add('hidden');
    $('pOk').textContent = o.ok || 'Save';
    promptRes = res;
    openModal('mPrompt');
    setTimeout(() => {
      const a = $('pA');
      a.focus();
      a.setSelectionRange(a.value.length, a.value.length);
    }, 80);
  });
}

/* ----- History / Back Button Sync ----- */
const BACK_IGNORE = new Set(['mProg']);
let hist = 0;
let waiting = false;
let ignorePop = false;
let syncT = 0;
let waitT = 0;

function runSync() {
  if (waiting) return;
  const t = stack.length;
  if (hist < t) {
    while (hist < t) {
      hist++;
      try { history.pushState({ d: hist }, ''); } catch (_) {}
    }
  } else if (hist > t) {
    const n = hist - t;
    hist = t;
    waiting = true;
    ignorePop = true;
    clearTimeout(waitT);
    waitT = setTimeout(() => {
      waiting = false;
      ignorePop = false;
      runSync();
    }, 700);
    try { history.go(-n); } catch (_) {
      waiting = false;
      ignorePop = false;
    }
  }
}

export function scheduleSync() {
  clearTimeout(syncT);
  syncT = setTimeout(runSync, 0);
}

/* ----- Custom Dropdowns ----- */
const NATIVE_VALUE = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');

export function enhanceSelect(sel) {
  const wrap = document.createElement('div');
  wrap.className = 'dd';
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  sel.classList.add('dd-native');
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dd-btn';
  btn.id = sel.id + 'Btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  const lbl = document.querySelector(`label[for="${sel.id}"]`);
  if (lbl) {
    lbl.id = lbl.id || sel.id + 'Lbl';
    btn.setAttribute('aria-labelledby', lbl.id);
  }
  wrap.appendChild(btn);

  const ddIcon = n => `<svg class="ic sm" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${n}"/></svg>`;

  function parse(o) {
    let t = o.textContent.trim();
    let sub = '';
    let badge = o.dataset.badge || '';
    let icon = o.dataset.icon || '';
    const m = /^(.*?)\s+\((private|public)\)$/i.exec(t);
    if (m) {
      t = m[1];
      badge = m[2].toLowerCase();
    } else {
      const i = t.indexOf(' — ');
      if (i > 0) {
        sub = t.slice(i + 3);
        t = t.slice(0, i);
      }
    }
    if (!icon && sel.id === 'selRepo') icon = badge === 'private' ? 'lock' : 'repo';
    if (sel.id !== 'selRepo') badge = '';
    return { title: t, sub, badge, icon };
  }

  const badgeHtml = b =>
    b ? `<span class="dd-badge ${b === 'private' ? 'priv' : b === 'public' ? 'pub' : ''}">${b === 'private' ? 'Private' : b === 'public' ? 'Public' : escH(b)}</span>` : '';

  function sync() {
    const o = sel.options[sel.selectedIndex] || (sel.options.length && sel.options[0].value === '' ? sel.options[0] : null);
    const ph = !o || o.value === '';
    const d = o ? parse(o) : { title: '', badge: '', icon: '' };
    btn.classList.toggle('ph', ph);
    btn.classList.toggle('has-ic', !ph && !!d.icon);
    btn.innerHTML =
      (!ph && d.icon ? ddIcon(d.icon) : '') +
      `<span class="dd-l">${escH(o ? d.title : '')}</span>` +
      (ph ? '' : badgeHtml(d.badge)) +
      '<svg class="ic dd-chev" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-chev"/></svg>';
    btn.disabled = sel.disabled;
  }

  Object.defineProperty(sel, 'value', {
    configurable: true,
    get() { return NATIVE_VALUE.get.call(this); },
    set(v) { NATIVE_VALUE.set.call(this, v); sync(); }
  });
  new MutationObserver(sync).observe(sel, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled']
  });
  sel.addEventListener('change', sync);
  sel.addEventListener('focus', () => btn.focus());

  let pop = null;
  let list = null;
  let search = null;
  let items = [];
  let act = -1;
  let cleanup = [];
  const touch = !matchMedia('(hover:hover)').matches;

  function choose(v) {
    NATIVE_VALUE.set.call(sel, v);
    sync();
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    close(true);
  }

  function setAct(i, scroll) {
    const els = list.querySelectorAll('.dd-o');
    if (!els.length) {
      act = -1;
      return;
    }
    act = Math.max(0, Math.min(els.length - 1, i));
    els.forEach((e, k) => e.classList.toggle('act', k === act));
    const e = els[act];
    (search || btn).setAttribute('aria-activedescendant', e.id);
    if (scroll !== false) {
      const top = e.offsetTop;
      const bot = top + e.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = top - 6;
      else if (bot > list.scrollTop + list.clientHeight) list.scrollTop = bot - list.clientHeight + 6;
    }
  }

  function renderDd(q) {
    q = (q || '').trim().toLowerCase();
    const all = Array.from(sel.options).filter(o => o.value !== '');
    const hit = q ? all.filter(o => o.textContent.toLowerCase().includes(q)) : all;
    const MAX = 300;
    const shown = hit.slice(0, MAX);
    items = shown;
    const cur = sel.value;
    list.innerHTML =
      shown.map((o, i) => {
        const d = parse(o);
        return (
          `<button type="button" class="dd-o" role="option" id="${sel.id}O${i}" data-i="${i}" aria-selected="${o.value === cur}">` +
          (d.icon ? ddIcon(d.icon) : '') +
          `<span class="dd-t"><b>${escH(d.title)}</b>${d.sub ? `<small>${escH(d.sub)}</small>` : ''}</span>` +
          badgeHtml(d.badge) +
          '<svg class="ic dd-ck" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-check"/></svg></button>'
        );
      }).join('') +
      (!shown.length ? '<div class="dd-empty">No matches</div>' : '') +
      (hit.length > MAX ? `<div class="dd-more">Showing first ${MAX} of ${hit.length} — type to narrow</div>` : '');
    const sIdx = shown.findIndex(o => o.value === cur);
    setAct(q ? 0 : (sIdx >= 0 ? sIdx : 0), !q);
  }

  function place() {
    if (!pop) return;
    if (!btn.offsetWidth && !btn.offsetHeight) {
      close(false);
      return;
    }
    const r = btn.getBoundingClientRect();
    const vv = window.visualViewport;
    const vTop = vv ? vv.offsetTop : 0;
    const vH = vv ? vv.height : innerHeight;
    const below = vTop + vH - r.bottom - 10;
    const above = r.top - vTop - 10;
    pop.style.maxHeight = '';
    pop.style.width = r.width + 'px';
    const natural = Math.min(pop.scrollHeight, 360);
    const up = below < Math.min(natural, 220) && above > below;
    const room = Math.max(140, Math.min(360, up ? above : below));
    pop.style.maxHeight = room + 'px';
    pop.classList.toggle('up', up);
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - r.width - 8)) + 'px';
    if (up) {
      pop.style.top = 'auto';
      pop.style.bottom = (innerHeight - r.top + 6) + 'px';
    } else {
      pop.style.bottom = 'auto';
      pop.style.top = (r.bottom + 6) + 'px';
    }
  }

  function open() {
    if (pop || btn.disabled) return;
    const many = Array.from(sel.options).filter(o => o.value !== '').length > 7;
    pop = document.createElement('div');
    pop.className = 'dd-pop';
    pop.innerHTML =
      (many ? `<div class="dd-s">${ddIcon('search')}<input type="text" placeholder="Search…" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Search"></div>` : '') +
      '<div class="dd-list" role="listbox"></div>';
    list = pop.querySelector('.dd-list');
    search = pop.querySelector('input');
    list.setAttribute('aria-labelledby', btn.getAttribute('aria-labelledby') || '');
    document.body.appendChild(pop);
    btn.setAttribute('aria-expanded', 'true');
    if (search) {
      search.setAttribute('role', 'combobox');
      search.setAttribute('aria-expanded', 'true');
      search.setAttribute('aria-controls', sel.id + 'List');
      list.id = sel.id + 'List';
      search.addEventListener('input', () => { renderDd(search.value); place(); });
    }
    renderDd('');
    place();
    requestAnimationFrame(() => { pop && pop.classList.add('in'); });
    if (search && !touch) search.focus({ preventScroll: true });
    else btn.focus({ preventScroll: true });

    const onDown = e => { if (!pop.contains(e.target) && !btn.contains(e.target)) close(false); };
    const onKey = e => {
      if (!pop) return;
      const k = e.key;
      if (k === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(true); return; }
      if (k === 'Tab') { close(true); return; }
      if (k === 'ArrowDown') { e.preventDefault(); setAct(act + 1); }
      else if (k === 'ArrowUp') { e.preventDefault(); setAct(act - 1); }
      else if (k === 'Home' && !search) { e.preventDefault(); setAct(0); }
      else if (k === 'End' && !search) { e.preventDefault(); setAct(items.length - 1); }
      else if (k === 'Enter' || (k === ' ' && !search)) {
        e.preventDefault();
        e.stopPropagation();
        if (act >= 0 && items[act]) choose(items[act].value);
      }
    };
    const onScroll = e => { if (pop && !pop.contains(e.target)) place(); };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', place);
    cleanup = [
      () => document.removeEventListener('pointerdown', onDown, true),
      () => document.removeEventListener('keydown', onKey, true),
      () => window.removeEventListener('scroll', onScroll, true),
      () => window.removeEventListener('resize', place),
      () => { if (window.visualViewport) window.visualViewport.removeEventListener('resize', place); }
    ];
    list.addEventListener('pointermove', e => {
      const o = e.target.closest('.dd-o');
      if (o && +o.dataset.i !== act) setAct(+o.dataset.i, false);
    });
    list.addEventListener('click', e => {
      const o = e.target.closest('.dd-o');
      if (o) choose(items[+o.dataset.i].value);
    });
  }

  function close(refocus) {
    if (!pop) return;
    cleanup.forEach(f => f());
    cleanup = [];
    const el = pop;
    pop = null;
    list = null;
    search = null;
    btn.setAttribute('aria-expanded', 'false');
    btn.removeAttribute('aria-activedescendant');
    el.classList.remove('in');
    setTimeout(() => el.remove(), 160);
    if (refocus) {
      try { btn.focus({ preventScroll: true }); } catch (_) {}
    }
  }

  btn.addEventListener('click', () => (pop ? close(true) : open()));
  btn.addEventListener('keydown', e => {
    if (!pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      open();
    }
  });
  sync();
}

export function initUI() {
  addEventListener('unhandledrejection', e => {
    e.preventDefault();
    if (e.reason && e.reason.cancelled) return;
    console.error('Unhandled rejection:', e.reason);
    softToast((e.reason && e.reason.message) || 'Something went wrong.');
  });
  addEventListener('error', e => {
    console.error('Unexpected error:', e.error || e.message);
    softToast('Unexpected error. Please try again.');
  });

  document.querySelectorAll('.ov .md').forEach(m => m.setAttribute('tabindex', '-1'));
  document.querySelectorAll('[data-close]').forEach(el =>
    el.addEventListener('click', () => closeModal(el.dataset.close))
  );

  const NO_BACKDROP_CLOSE = new Set(['mProg', 'mSetup', 'mCreate', 'mAcct', 'mPrompt', 'mRepoSet', 'mManage']);
  let swallowUntil = 0;
  const swallowing = () => Date.now() < swallowUntil;
  ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchend'].forEach(t =>
    document.addEventListener(t, e => {
      if (swallowing()) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    }, true)
  );
  document.addEventListener('touchstart', e => {
    if (swallowing()) e.stopImmediatePropagation();
  }, { capture: true, passive: true });

  document.querySelectorAll('.ov').forEach(ov =>
    ov.addEventListener('pointerdown', e => {
      if (e.target === ov && !NO_BACKDROP_CLOSE.has(ov.id)) {
        swallowUntil = Date.now() + 450;
        e.preventDefault();
        closeModal(ov.id);
      }
    })
  );

  document.addEventListener('keydown', e => {
    if (!stack.length) return;
    if (e.key === 'Escape') {
      const t = stack[stack.length - 1];
      if (t !== 'mProg') closeModal(t);
      return;
    }
    if (e.key === 'Tab') {
      const md = $(stack[stack.length - 1]).querySelector('.md');
      const list = focusables(md);
      const a = document.activeElement;
      if (!list.length) {
        e.preventDefault();
        md.focus();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      if (!md.contains(a) || a === md) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && a === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && a === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  const sheetMQ = matchMedia('(max-width:640px)');
  document.querySelectorAll('.ov').forEach(ov => {
    const md = ov.querySelector('.md');
    const id = ov.id;
    if (!md || id === 'mProg' || id === 'mSettings' || id === 'mManage') return;
    let startY = 0, dy = 0, lastY = 0, lastT = 0, vel = 0, moved = false, raf = 0, active = false;
    const paint = () => { raf = 0; md.style.transform = `translateY(${dy}px)`; };
    const begin = (y, t) => { active = true; moved = false; startY = lastY = y; dy = 0; lastT = t; vel = 0; };
    const track = (y, t) => {
      if (!active) return false;
      dy = Math.max(0, y - startY);
      if (!moved && dy > 4) {
        moved = true;
        md.style.transition = 'none';
        md.classList.add('dragging');
      }
      if (!moved) return true;
      if (!raf) raf = requestAnimationFrame(paint);
      const dt = t - lastT;
      if (dt > 0) vel = (y - lastY) / dt;
      lastY = y;
      lastT = t;
      return true;
    };
    const finish = cancelled => {
      if (!active) return;
      active = false;
      cancelAnimationFrame(raf);
      raf = 0;
      if (!moved) return;
      md.classList.remove('dragging');
      if (!cancelled && (dy > Math.min(120, md.offsetHeight * 0.3) || vel > 0.6)) {
        md.style.transition = '';
        md.style.transform = '';
        closeModal(id);
      } else {
        md.style.transition = 'transform .28s var(--ease)';
        md.style.transform = '';
        setTimeout(() => { md.style.transition = ''; }, 300);
      }
    };
    ov.querySelectorAll('.mh').forEach(h => {
      h.addEventListener('touchstart', e => {
        if (e.touches.length !== 1 || e.target.closest('button,a,input')) return;
        begin(e.touches[0].clientY, e.timeStamp);
      }, { passive: true });
      h.addEventListener('touchmove', e => {
        if (!active || e.touches.length !== 1) return;
        if (e.cancelable) e.preventDefault();
        track(e.touches[0].clientY, e.timeStamp);
      }, { passive: false });
      h.addEventListener('touchend', () => finish(false));
      h.addEventListener('touchcancel', () => finish(true));
      h.addEventListener('pointerdown', e => {
        if (e.pointerType !== 'mouse' || e.button > 0 || !sheetMQ.matches || e.target.closest('button,a,input')) return;
        begin(e.clientY, e.timeStamp);
        const mm = ev => track(ev.clientY, ev.timeStamp);
        const mu = () => {
          removeEventListener('pointermove', mm);
          removeEventListener('pointerup', mu);
          removeEventListener('pointercancel', mu);
          finish(false);
        };
        addEventListener('pointermove', mm);
        addEventListener('pointerup', mu);
        addEventListener('pointercancel', mu);
      });
    });
  });

  $('cYes').addEventListener('click', () => { settleConfirm(true); closeModal('mConfirm'); });
  $('cNo').addEventListener('click', () => closeModal('mConfirm'));
  $('cType').addEventListener('input', e => { $('cYes').disabled = e.target.value.trim() !== $('cWord').textContent; });
  const cCopy = $('cCopy');
  if (cCopy) {
    cCopy.addEventListener('click', async () => {
      const txt = ($('cWord').textContent || '').trim();
      if (!txt) return;
      let ok = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(txt);
          ok = true;
        }
      } catch (_) {}
      if (!ok) {
        try {
          const ta = document.createElement('textarea');
          ta.value = txt;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch (_) {}
      }
      if (ok) {
        const use = cCopy.querySelector('use');
        cCopy.classList.add('copied');
        if (use) use.setAttribute('href', '#i-check');
        setTimeout(() => {
          cCopy.classList.remove('copied');
          if (use) use.setAttribute('href', '#i-copy');
        }, 1500);
        toast(`Copied “${txt}”`);
      } else {
        toast('Could not copy automatically.', 'err');
      }
    });
  }

  const promptOk = () => {
    const a = $('pA').value.trim();
    const b = $('pB').value;
    const err = promptCfg && promptCfg.check ? promptCfg.check(a, b) : '';
    if (err) {
      put('pErrTxt', err);
      $('pErr').classList.remove('hidden');
      return;
    }
    settlePrompt({ a, b });
    closeModal('mPrompt');
  };
  $('pOk').addEventListener('click', promptOk);
  $('pA').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); promptOk(); } });

  addEventListener('popstate', e => {
    if (waiting && ignorePop) {
      waiting = false;
      ignorePop = false;
      clearTimeout(waitT);
      runSync();
      return;
    }
    const d = (e.state && e.state.d) || 0;
    hist = d;
    while (stack.length > d) {
      const top = stack[stack.length - 1];
      if (BACK_IGNORE.has(top)) break;
      closeModal(top);
    }
    scheduleSync();
  });

  try {
    if (history.state && history.state.d) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  } catch (_) {}

  document.querySelectorAll('select.inp').forEach(enhanceSelect);
}
