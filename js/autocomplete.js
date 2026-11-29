/* =========================================================
   Подсказки при вводе — из подсказок рынка труда через сервер Резюмио
   (suggests: positions / companies / educational_institutions / skill_set)
   Плюс локальный слой: window.VUZ_LIST и window.COMPANY_LIST для офлайн-работы.
   Плюс включение встроенной проверки орфографии браузера.
   ========================================================= */
(function () {
  'use strict';

  var API = (function () {
    var cfg = window.RESUMIO_HH || {};
    var base = String(cfg.base || '/api/suggest').replace(/\/+$/, '');
    return base + '/';
  })();
  var HH_ON = !(window.RESUMIO_HH && window.RESUMIO_HH.enabled === false);
  var bound = new WeakSet();

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* Нормализация строки для дедупликации: нижний регистр, без пробелов и кавычек */
  function norm(s) {
    return String(s).toLowerCase().replace(/[\s«»"']/g, '');
  }

  /* Получение локального списка по эндпоинту */
  function getLocalList(endpoint) {
    if (endpoint === 'educational_institutions' && window.VUZ_LIST) {
      return window.VUZ_LIST.map(function (v) {
        return { text: v.n, extra: v.s, city: v.c };
      });
    }
    if (endpoint === 'companies' && window.COMPANY_LIST) {
      return window.COMPANY_LIST.map(function (c) {
        return { text: c.n, extra: '', city: c.c };
      });
    }
    return null;
  }

  /* Фильтр локальных совпадений: по n и s (extra), регистронезависимо.
     Вес: начало строки > вхождение где угодно */
  function filterLocal(list, q, max) {
    if (!list || !list.length) return [];
    var ql = q.toLowerCase();
    var scored = [];
    list.forEach(function (item) {
      var t = item.text.toLowerCase();
      var e = (item.extra || '').toLowerCase();
      var score = 0;
      if (t.indexOf(ql) === 0) score = 3;
      else if (e && e.indexOf(ql) === 0) score = 2;
      else if (t.indexOf(ql) >= 0) score = 1;
      else if (e && e.indexOf(ql) >= 0) score = 0.5;
      if (score > 0) scored.push({ item: item, score: score });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.slice(0, max).map(function (s) { return s.item.text; });
  }

  /* Свой выпадающий список: <datalist> в Chrome не открывается, если
    options пришли асинхронно уже после ввода — поэтому рисуем сами. */
  function bind(input, endpoint) {
    if (!input || bound.has(input)) return;
    bound.add(input);
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'true');
    if (!input.getAttribute('lang')) input.setAttribute('lang', 'ru');
    if (!HH_ON) return;
    if (input.id === 'skillInput') return; /* у навыков своя панель подсказок */

    var pop = document.createElement('div');
    pop.className = 'ac-pop';
    pop.hidden = true;
    pop.__input = input;
    if (input.id) pop.setAttribute('data-ac-for', input.id);
    document.body.appendChild(pop);

    var items = [], idx = -1, timer = null, last = '', seq = 0, skip = false;
    var localList = getLocalList(endpoint);

    function place() {
      var r = input.getBoundingClientRect();
      pop.style.left = Math.round(r.left) + 'px';
      pop.style.top = Math.round(r.bottom + 4) + 'px';
      pop.style.width = Math.round(r.width) + 'px';
    }
    function close() {
      pop.hidden = true;
      pop.innerHTML = '';
      items = [];
      idx = -1;
    }
    function paint() {
      pop.innerHTML = items.map(function (t, i) {
        return '<div class="ac-item' + (i === idx ? ' ac-on' : '') + '" data-i="' + i + '">' + esc(t) + '</div>';
      }).join('');
      if (!items.length) { close(); return; }
      place();
      pop.hidden = false;
    }
    function pick(i) {
      if (i < 0 || i >= items.length) return;
      input.value = items[i];
      last = items[i];
      skip = true;
      close();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    /* Показать первые 8 локальных при фокусе пустого поля */
    input.addEventListener('focus', function () {
      var q = input.value.trim();
      if (!q && localList && localList.length) {
        var localMatches = localList.slice(0, 8).map(function (it) { return it.text; });
        items = localMatches;
        idx = -1;
        paint();
      }
    });

    input.addEventListener('input', function () {
      if (skip) { skip = false; return; }
      var q = input.value.trim();
      if (q.length < 2) { close(); last = ''; return; }
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (q === last) return;
        last = q;
        var my = ++seq;

        /* 1) Сначала локальные совпадения */
        var localMatches = filterLocal(localList, q, 10);

        /* 2) Потом запрос к HH (если есть сеть и включено) */
        if (HH_ON) {
          fetch(API + endpoint + '?text=' + encodeURIComponent(q))
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
              if (my !== seq || input.value.trim() !== q) return;
              var hhItems = ((data && data.items) || []).slice(0, 10).map(function (it) { return it.text; });

              /* Дедупликация: локальные + HH, максимум 10 */
              var seen = new Set();
              var combined = [];
              localMatches.forEach(function (t) {
                var n = norm(t);
                if (!seen.has(n)) { seen.add(n); combined.push(t); }
              });
              hhItems.forEach(function (t) {
                var n = norm(t);
                if (!seen.has(n) && combined.length < 10) { seen.add(n); combined.push(t); }
              });

              items = combined;
              idx = -1;
              paint();
            })
            .catch(function () {
              /* Сеть недоступна или ошибка — показываем только локальные */
              if (my !== seq || input.value.trim() !== q) return;
              items = localMatches;
              idx = -1;
              paint();
            });
        } else {
          /* HH отключено — только локальные */
          items = localMatches;
          idx = -1;
          paint();
        }
      }, 240);
    });

    input.addEventListener('keydown', function (e) {
      if (pop.hidden) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); paint();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); idx = Math.max(-1, idx - 1); paint();
      } else if (e.key === 'Enter') {
        if (idx >= 0) { e.preventDefault(); pick(idx); }
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        close();
      }
    });

    pop.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var t = e.target && e.target.closest ? e.target.closest('.ac-item') : null;
      if (t) pick(Number(t.getAttribute('data-i')));
    });

    input.addEventListener('blur', function () { setTimeout(close, 120); });
    window.addEventListener('scroll', function (e) { if (e.target !== pop) close(); }, true);
    window.addEventListener('resize', close);
  }

  /* ---- курсы: многострочное поле, подсказки по текущему фрагменту строки ---- */
  function bindCourses(area) {
    if (!area || bound.has(area)) return;
    var list = window.COURSE_LIST;
    if (!list || !list.length) return;
    bound.add(area);
    area.setAttribute('autocomplete', 'off');

    var pop = document.createElement('div');
    pop.className = 'ac-pop';
    pop.hidden = true;
    document.body.appendChild(pop);

    var items = [], idx = -1, frag = null, timer = null;

    function fragment() {
      var pos = area.selectionStart;
      var head = area.value.slice(0, pos);
      var m = head.match(/([^\n,;]*)$/);
      var raw = m ? m[1] : '';
      var text = raw.replace(/^\s+/, '');
      return { start: pos - text.length, text: text };
    }
    function place() {
      var r = area.getBoundingClientRect();
      pop.style.left = Math.round(r.left) + 'px';
      pop.style.top = Math.round(r.bottom + 4) + 'px';
      pop.style.width = Math.round(r.width) + 'px';
    }
    function close() {
      pop.hidden = true;
      pop.innerHTML = '';
      items = [];
      idx = -1;
    }
    function paint() {
      if (!items.length) { close(); return; }
      pop.innerHTML = items.map(function (c, i) {
        return '<div class="ac-item' + (i === idx ? ' ac-on' : '') + '" data-i="' + i + '">' +
          esc(c.t) + '<span class="ac-sub">' + esc(c.p) + '</span></div>';
      }).join('');
      place();
      pop.hidden = false;
    }
    function search(q) {
      var ql = q.toLowerCase();
      var scored = [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        var t = c.t.toLowerCase();
        var score = 0;
        if (t.indexOf(ql) === 0) score = 3;
        else if (t.indexOf(' ' + ql) >= 0 || t.indexOf('«' + ql) >= 0) score = 2;
        else if (t.indexOf(ql) >= 0) score = 1;
        if (score) scored.push({ c: c, s: score, i: i });
      }
      scored.sort(function (a, b) { return b.s - a.s || a.i - b.i; });
      return scored.slice(0, 8).map(function (x) { return x.c; });
    }
    function pick(i) {
      if (i < 0 || i >= items.length || !frag) return;
      var insert = items[i].t;
      var pos = area.selectionStart;
      var v = area.value;
      area.value = v.slice(0, frag.start) + insert + v.slice(pos);
      var caret = frag.start + insert.length;
      try { area.setSelectionRange(caret, caret); } catch (e) { }
      close();
      area.dispatchEvent(new Event('input', { bubbles: true }));
      area.dispatchEvent(new Event('change', { bubbles: true }));
    }

    area.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        frag = fragment();
        if (!frag.text || frag.text.length < 2) { close(); return; }
        items = search(frag.text);
        idx = -1;
        paint();
      }, 200);
    });

    area.addEventListener('keydown', function (e) {
      if (pop.hidden) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); paint();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); idx = Math.max(-1, idx - 1); paint();
      } else if (e.key === 'Enter') {
        if (idx >= 0) { e.preventDefault(); pick(idx); }
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        close();
      }
    });

    pop.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var t = e.target && e.target.closest ? e.target.closest('.ac-item') : null;
      if (t) pick(Number(t.getAttribute('data-i')));
    });

    area.addEventListener('blur', function () { setTimeout(close, 120); });
    window.addEventListener('resize', close);
  }

  /* ---- правила: какое поле каким справочником дополнять ---- */
  var RULES = [
    ['#position', 'positions'],
    ['[data-exp="position"]', 'positions'],
    ['[data-exp="company"]', 'companies'],
    ['[data-edu="school"]', 'educational_institutions'],
    ['#skillInput', 'skill_set'],
    ['#city', 'areas']
  ];

  /* ---- даты: текстовый ввод + календарь по клику на иконку ---- */
  var ICON = '<svg class="date-ico" viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">' +
    '<rect x="3.6" y="5.2" width="16.8" height="15.2" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/>' +
    '<path d="M3.6 10h16.8M8.2 3.2v3.8M15.8 3.2v3.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

  function isoOf(el) {
    var v = el.value;
    return el.__kind === 'date' ? window.toDate(v) : window.toMonth(v);
  }
  function humanOf(el, iso) {
    if (el.__year) return window.fmtYear(iso);
    return el.__kind === 'date' ? window.fmtDate(iso) : window.fmtMonth(iso);
  }

  /* маска даты: 01011995 -> 01.01.1995 */
  function maskDate(el) {
    var raw = el.value, pos = el.selectionStart;
    var iso = raw.match(/^\s*(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})\s*$/);
    if (iso) {
      var fix = iso[3].replace(/^(\d)$/, '0$1') + '.' + iso[2].replace(/^(\d)$/, '0$1') + '.' + iso[1];
      el.value = fix;
      try { el.setSelectionRange(fix.length, fix.length); } catch (e2) { }
      return;
    }
    var d = raw.replace(/\D/g, '').slice(0, 8);
    if (/^(19|20)\d{6}$/.test(d)) d = d.slice(6, 8) + d.slice(4, 6) + d.slice(0, 4);

    var out = d.length > 4 ? d.slice(0, 2) + '.' + d.slice(2, 4) + '.' + d.slice(4)
            : d.length > 2 ? d.slice(0, 2) + '.' + d.slice(2)
            : d;
    if (out !== raw) {
      el.value = out;
      var p = Math.max(0, pos + out.length - raw.length);
      try { el.setSelectionRange(p, p); } catch (err) { }
    }
  }

  function makeHybrid(el) {
    var kind = (el.getAttribute('type') || '').toLowerCase() === 'date' ? 'date' : 'month';
    var wrap = document.createElement('span');
    wrap.className = 'date-wrap';
    el.parentNode.insertBefore(wrap, el);
    wrap.appendChild(el);

    el.type = 'text';
    el.setAttribute('autocomplete', 'off');
    el.__kind = kind;
    try { el.__year = !!(el.closest && el.closest('#eduList')); } catch (err) { el.__year = false; }
    el.placeholder = kind === 'date' ? '01.01.1995' : (el.__year ? '2015' : 'Март 2020');
    el.value = humanOf(el, el.value);

    var pick = document.createElement('input');
    pick.type = kind;
    pick.className = 'date-pick';
    pick.tabIndex = -1;
    pick.setAttribute('aria-label', kind === 'date' ? 'Выбрать дату в календаре' : 'Выбрать месяц в календаре');
    pick.value = isoOf(el);
    wrap.appendChild(pick);
    wrap.insertAdjacentHTML('beforeend', ICON);

    el.__pick = pick;

    el.addEventListener('input', function () {
      if (kind === 'date') maskDate(el);
      pick.value = isoOf(el);
    });

    el.addEventListener('blur', function () {
      var iso = isoOf(el);
      if (!iso) return;
      el.value = humanOf(el, iso);
      pick.value = iso;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    pick.addEventListener('change', function () {
      if (!pick.value) return;
      el.value = humanOf(el, pick.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function upgradeDates(root) {
    Array.prototype.forEach.call(
      (root || document).querySelectorAll('input[type="date"],input[type="month"]'),
      function (el) {
        if (el.__pick || el.classList.contains('date-pick')) return;
        makeHybrid(el);
      }
    );
    Array.prototype.forEach.call((root || document).querySelectorAll('.date-wrap'), function (w) {
      var txt = w.querySelector('input:not(.date-pick)');
      var pk = w.querySelector('.date-pick');
      if (txt && pk) pk.disabled = txt.disabled;
    });
  }

  function refresh(root) {
    upgradeDates(root);
    RULES.forEach(function (rule) {
      Array.prototype.forEach.call(
        (root || document).querySelectorAll(rule[0]),
        function (el) { bind(el, rule[1]); }
      );
    });
  }

  function start() {
    refresh(document);
    bindCourses(document.getElementById('extra'));

    ['#expList', '#eduList'].forEach(function (sel) {
      var host = document.querySelector(sel);
      if (!host) return;
      new MutationObserver(function () { refresh(host); })
        .observe(host, { childList: true, subtree: true });
    });

    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || t.tagName !== 'INPUT' || !t.classList || !t.classList.contains('date-pick')) return;
      if (t.disabled) return;
      var el = t.previousElementSibling;
      if (!el || el.disabled) return;
      t.value = el.__kind === 'date' ? window.toDate(el.value) : window.toMonth(el.value);
      try { if (t.showPicker) t.showPicker(); } catch (err) { }
    });

    var NO_SPELL = { phone: 1, email: 1, birthDate: 1 };
    document.addEventListener('focusin', function (e) {
      var t = e.target;
      if (!t || !t.tagName) return;
      var free = t.tagName === 'TEXTAREA' ||
        (t.tagName === 'INPUT' && (t.type === 'text' || t.type === 'search'));
      if (!free || t.getAttribute('spellcheck') === 'false') return;
      if (NO_SPELL[t.id] || /^(tel|email|bday|url)$/.test(t.getAttribute('autocomplete') || '')) return;
      t.setAttribute('spellcheck', 'true');
      if (!t.getAttribute('lang')) t.setAttribute('lang', 'ru');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();