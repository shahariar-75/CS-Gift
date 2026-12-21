// Injected into every frame of every page while recording.
// Captures user actions with rich element descriptions and shows a Start/Stop toolbar (top frame only).
(() => {
  if (window.__sfbotRecorderLoaded) return;
  window.__sfbotRecorderLoaded = true;

  const isTop = window.top === window;
  const ui = { recording: false, count: 0, saved: false };
  let host = null;
  let root = null;

  const send = (msg) => {
    if (typeof window.__sfbot !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(window.__sfbot(msg)).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  };

  // ---------- element description ----------
  const SENSITIVE = /pass(word|code)?|ssn|social|x{3}[^a-z0-9]*x{2}[^a-z0-9]*x{4}|#{3}-?#{2}-?#{4}|identity.?num|security.?num|tax.?id|\btin\b|dob|birth|bday|card.?num|cc-?(number|csc|exp)|cvv|cvc|csc|expir|routing|account.?num|acct|iban|\bpin\b/i;
  const TEXTLIKE = new Set(['text', 'email', 'tel', 'url', 'search', 'password', 'number', 'date', 'month', 'week', 'time', 'datetime-local', '']);
  const INTERACTIVE =
    'button,a[href],input,select,textarea,label,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=option],[role=menuitem],[role=tab],[role=switch],[role=combobox],[onclick],[tabindex]:not([tabindex="-1"])';

  const typeOf = (el) => (el.getAttribute('type') || '').toLowerCase();
  const isTextLike = (el) =>
    !!el &&
    (el.isContentEditable ||
      el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && TEXTLIKE.has(typeOf(el))));
  const isField = (el) => {
    if (!(el instanceof Element)) return false;
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') return !['button', 'submit', 'reset', 'image', 'hidden', 'checkbox', 'radio', 'file'].includes(typeOf(el));
    return !!el.isContentEditable;
  };
  const isClickableControl = (el) => {
    if (!(el instanceof Element)) return false;
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(typeOf(el))) return true;
    const role = el.getAttribute('role');
    return ['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch'].includes(role);
  };
  // Events inside open shadow roots retarget `e.target` to the host. The real control is on the composed path.
  const realElement = (e) => {
    if (e && typeof e.composedPath === 'function') {
      for (const n of e.composedPath()) if (n instanceof Element) return n;
    }
    return e && e.target instanceof Element ? e.target : null;
  };
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const text = (el) => clean(el.innerText || el.textContent);
  const isDynamicId = (id) => /\d{4,}|[a-f0-9]{10,}|^[:\d]|ember|react|mui-|radix-|headlessui|^input-\d/i.test(id);

  function labelFor(el) {
    if (el.labels && el.labels.length) return text(el.labels[0]) || null;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(text).join(' ');
      if (t) return clean(t);
    }
    const wrap = el.closest('label');
    return wrap ? text(wrap) || null : null;
  }

  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return r;
    const tag = el.tagName.toLowerCase();
    const type = typeOf(el);
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || (tag === 'input' && ['button', 'submit', 'reset', 'image'].includes(type))) return 'button';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'number') return 'spinbutton';
      if (['email', 'text', 'tel', 'url', ''].includes(type)) return 'textbox';
      if (type === 'search') return 'searchbox';
    }
    return null;
  }

  function accName(el, role) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const lab = labelFor(el);
    if (lab) return lab;
    if (['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].includes(role)) {
      const t = text(el) || clean(el.value) || clean(el.getAttribute('title')) || clean(el.getAttribute('alt'));
      if (t) return t;
    }
    return clean(el.getAttribute('placeholder')) || clean(el.getAttribute('title')) || null;
  }

  function cssPath(el) {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.documentElement) {
      if (n.id && !isDynamicId(n.id)) {
        parts.unshift('#' + CSS.escape(n.id));
        break;
      }
      let p = n.tagName.toLowerCase();
      const par = n.parentElement;
      if (par) {
        const same = [...par.children].filter((c) => c.tagName === n.tagName);
        if (same.length > 1) p += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(p);
      n = par;
    }
    return parts.join(' > ');
  }

  function xpath(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentNode) {
      let i = 1;
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) i++;
      parts.unshift(`${n.tagName.toLowerCase()}[${i}]`);
    }
    return '/' + parts.join('/');
  }

  const q = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  function selectors(el) {
    const s = [];
    const tag = el.tagName.toLowerCase();
    if (el.getAttribute('data-testid')) s.push({ by: 'testid', value: el.getAttribute('data-testid') });
    for (const a of ['data-test', 'data-qa', 'data-cy', 'data-test-id']) {
      if (el.getAttribute(a)) s.push({ by: 'css', value: `[${a}="${q(el.getAttribute(a))}"]` });
    }
    if (el.id && !isDynamicId(el.id)) s.push({ by: 'css', value: '#' + CSS.escape(el.id) });
    const name = el.getAttribute('name');
    if (name) {
      let sel = `${tag}[name="${q(name)}"]`;
      if (typeOf(el) === 'radio' || typeOf(el) === 'checkbox') sel += `[value="${q(el.value)}"]`;
      s.push({ by: 'css', value: sel });
    }
    const role = roleOf(el);
    const acc = accName(el, role);
    if (role && acc) s.push({ by: 'role', role, name: acc });
    const lab = labelFor(el);
    if (lab) s.push({ by: 'label', value: lab });
    const ph = el.getAttribute('placeholder');
    if (ph) s.push({ by: 'placeholder', value: clean(ph) });
    if (['button', 'link', 'tab', 'menuitem', 'option'].includes(role)) {
      const t = text(el);
      if (t) s.push({ by: 'text', value: t });
    }
    s.push({ by: 'css', value: cssPath(el) });
    s.push({ by: 'xpath', value: xpath(el) });
    return s;
  }

  function describe(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const role = roleOf(el);
    const lab = labelFor(el);
    const fieldKey =
      el.getAttribute('autocomplete') && !/^(on|off)$/i.test(el.getAttribute('autocomplete'))
        ? el.getAttribute('autocomplete')
        : el.getAttribute('name') || (el.id && !isDynamicId(el.id) ? el.id : null) || lab || el.getAttribute('placeholder') || null;
    const sensitiveHay = [typeOf(el), el.getAttribute('name'), el.id, el.getAttribute('autocomplete'), lab, el.getAttribute('placeholder')]
      .filter(Boolean)
      .join(' ');
    const attrs = {};
    for (const a of ['id', 'name', 'type', 'autocomplete', 'placeholder', 'href', 'class', 'aria-label', 'inputmode', 'maxlength']) {
      if (el.hasAttribute(a)) attrs[a] = clean(el.getAttribute(a));
    }
    return {
      desc: `${role || el.tagName.toLowerCase()} "${accName(el, role) || text(el) || fieldKey || el.tagName.toLowerCase()}"`,
      tag: el.tagName.toLowerCase(),
      inputType: typeOf(el) || null,
      role,
      text: text(el) || null,
      fieldKey,
      sensitive: typeOf(el) === 'password' || SENSITIVE.test(sensitiveHay),
      attrs,
      selectors: selectors(el),
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      style: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        borderColor: cs.borderColor,
        cursor: cs.cursor,
      },
    };
  }

  // ---------- event capture ----------
  const inToolbar = (e) => !!host && e.composedPath().includes(host);
  const lastValue = new WeakMap();
  const dirty = new Set();

  function emit(step) {
    send({ type: 'event', step });
  }

  function fieldValue(el) {
    if (el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return clean(el.innerText || el.textContent);
    return el.value ?? '';
  }

  function walkFields(root, out) {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll('input,textarea,select,[contenteditable="true"]')) out.push(el);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walkFields(el.shadowRoot, out);
  }

  // Values typed into masked/date widgets, or dropped in by autofill, often never fire `input`.
  // Read them off the form at the moment of the next click so they are not lost.
  function takeUntracked(root) {
    const found = [];
    const fields = [];
    walkFields(root, fields);
    for (const el of fields) {
      if (!isField(el)) continue;
      const v = fieldValue(el);
      if (!v || lastValue.get(el) === v) continue;
      lastValue.set(el, v);
      dirty.delete(el);
      if (el.tagName === 'SELECT') {
        const opt = el.selectedOptions && el.selectedOptions[0];
        found.push({ type: 'select', value: el.value, label: opt ? text(opt) : null, target: describe(el) });
      } else {
        found.push({ type: 'fill', value: v, valueLength: String(v).length, target: describe(el) });
      }
    }
    return found;
  }

  function flush(el) {
    if (!dirty.has(el)) return;
    dirty.delete(el);
    const v = fieldValue(el);
    if (lastValue.get(el) === v) return;
    lastValue.set(el, v);
    const target = describe(el);
    emit({ type: 'fill', value: v, valueLength: String(v).length, target }); // sensitive values are split out & encrypted by the recorder
  }
  const flushAll = () => [...dirty].forEach(flush);

  document.addEventListener('input', (e) => {
    const el = realElement(e);
    if (!inToolbar(e) && isTextLike(el)) dirty.add(el);
  }, true);

  document.addEventListener('focusout', (e) => {
    const el = realElement(e);
    if (isTextLike(el)) flush(el);
  }, true);

  document.addEventListener('change', (e) => {
    const el = realElement(e);
    if (!(el instanceof Element) || inToolbar(e)) return;
    if (isTextLike(el)) return flush(el);
    if (el.tagName === 'SELECT') {
      if (lastValue.get(el) === el.value) return;
      lastValue.set(el, el.value);
      const opt = el.selectedOptions && el.selectedOptions[0];
      emit({ type: 'select', value: el.value, label: opt ? text(opt) : null, target: describe(el) });
    } else if (typeOf(el) === 'checkbox') {
      emit({ type: el.checked ? 'check' : 'uncheck', target: describe(el) });
    } else if (typeOf(el) === 'radio') {
      emit({ type: 'check', target: describe(el) });
    } else if (typeOf(el) === 'file') {
      emit({ type: 'upload', fileNames: [...(el.files || [])].map((f) => f.name), target: describe(el) });
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    const el = realElement(e);
    if (inToolbar(e) || e.key !== 'Enter' || !isTextLike(el) || el.tagName === 'TEXTAREA') return;
    flush(el);
    emit({ type: 'press', key: 'Enter', target: describe(el) });
  }, true);

  document.addEventListener('click', (e) => {
    const raw = realElement(e);
    if (inToolbar(e) || !e.isTrusted || !(raw instanceof Element)) return;
    flushAll();
    const el = raw.closest(INTERACTIVE) || raw;
    const form = raw.closest('form');
    const captured = takeUntracked(form || document.body);
    if (isTextLike(el) || el.tagName === 'SELECT' || el.tagName === 'OPTION') {
      if (captured.length) emit({ type: 'batch', captured });
      return;
    }
    if (el.tagName === 'INPUT' && ['checkbox', 'radio', 'file'].includes(typeOf(el))) {
      if (captured.length) emit({ type: 'batch', captured });
      return;
    }
    if (el.tagName === 'LABEL') {
      const c = el.control;
      if (c && (['checkbox', 'radio', 'file'].includes(typeOf(c)) || isTextLike(c) || c.tagName === 'SELECT')) {
        if (captured.length) emit({ type: 'batch', captured });
        return;
      }
    }
    // A click on the form background (common with masked phone/date fields) is not its own step.
    if (!isClickableControl(el)) {
      if (captured.length) emit({ type: 'batch', captured });
      return;
    }
    const r = el.getBoundingClientRect();
    emit({
      type: 'click',
      button: e.button,
      offset: { x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) },
      page: { x: Math.round(e.pageX), y: Math.round(e.pageY) },
      captured,
      target: describe(el),
    });
  }, true);

  window.addEventListener('pagehide', flushAll, true);

  // ---------- toolbar (top frame only) ----------
  function render() {
    if (!root) return;
    const label = root.querySelector('.label');
    const start = root.querySelector('.start');
    const stop = root.querySelector('.stop');
    const bar = root.querySelector('.bar');
    bar.classList.toggle('rec', ui.recording);
    if (ui.saved) {
      label.textContent = `Saved ${ui.count} steps ✓ (closing…)`;
      start.hidden = true;
      stop.hidden = true;
    } else if (ui.recording) {
      label.textContent = `REC · ${ui.count} steps`;
      start.hidden = true;
      stop.hidden = false;
    } else {
      label.textContent = 'Recorder ready';
      start.hidden = false;
      stop.hidden = true;
    }
  }

  function mountToolbar() {
    if (!isTop || !document.documentElement) return;
    if (host && host.isConnected) return;
    if (!host) {
      host = document.createElement('sfbot-toolbar');
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;';
      root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          .bar{display:flex;align-items:center;gap:10px;background:#111827;color:#f9fafb;font:13px/1.2 system-ui,sans-serif;
               padding:8px 10px;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.35);user-select:none;cursor:move}
          .dot{width:10px;height:10px;border-radius:50%;background:#6b7280}
          .rec .dot{background:#ef4444;animation:p 1s infinite}
          @keyframes p{50%{opacity:.3}}
          button{border:0;border-radius:8px;padding:7px 12px;font:600 13px system-ui,sans-serif;cursor:pointer}
          .start{background:#ef4444;color:#fff}
          .stop{background:#f9fafb;color:#111827}
          [hidden]{display:none}
        </style>
        <div class="bar"><span class="dot"></span><span class="label"></span>
          <button class="start">● Start recording</button>
          <button class="stop" hidden>■ Stop &amp; save</button>
        </div>`;
      root.querySelector('.start').addEventListener('click', () => send({ type: 'start' }));
      root.querySelector('.stop').addEventListener('click', () => {
        flushAll();
        const captured = takeUntracked(document.body);
        if (captured.length) send({ type: 'event', step: { type: 'batch', captured } });
        setTimeout(() => send({ type: 'stop' }), 200);
      });
      // drag to move
      const bar = root.querySelector('.bar');
      bar.addEventListener('mousedown', (e) => {
        if (e.target.tagName === 'BUTTON') return;
        const r = host.getBoundingClientRect();
        const dx = e.clientX - r.left;
        const dy = e.clientY - r.top;
        const move = (m) => {
          host.style.left = `${m.clientX - dx}px`;
          host.style.top = `${m.clientY - dy}px`;
          host.style.right = 'auto';
          host.style.bottom = 'auto';
        };
        const up = () => {
          removeEventListener('mousemove', move, true);
          removeEventListener('mouseup', up, true);
        };
        addEventListener('mousemove', move, true);
        addEventListener('mouseup', up, true);
      });
    }
    document.documentElement.appendChild(host);
    render();
  }

  window.__sfbotSetState = (st) => {
    Object.assign(ui, st);
    if (st.dormant) {
      if (host) host.style.display = 'none';
      return;
    }
    if (host) host.style.display = '';
    render();
  };

  if (isTop) {
    const init = () => {
      mountToolbar();
      send({ type: 'state' }).then((st) => st && window.__sfbotSetState(st));
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
    setInterval(() => {
      if (!host || host.style.display !== 'none') mountToolbar();
    }, 1000);
  }
})();
