/* =========================================================
   Резюмио — подсказки в форме
   Кнопки «Подсказать» рядом с полями: о себе, обязанности,
   навыки, курсы и достижения. Клик по фразе — она в поле.
   ========================================================= */
(function () {
  'use strict';

  var H = window.HINTS;
  if (!H) return;

  var sphereKey = null;     // ручной выбор сферы (переживёт перерисовку до перезагрузки)
  var panel = null;         // текущая открытая панель
  var activeBtn = null;

  var TITLES = {
    about: 'Готовые варианты «о себе»',
    duties: 'Готовые пункты — выберите свои',
    skills: 'Частые навыки этой сферы',
    courses: 'Курсы и сертификаты',
    achievements: 'Достижения — замените цифры на свои',
    positions: 'Частые названия должностей'
  };

  var FILL = [
    [/\{опыт\}/g, 'более трёх лет'],
    [/\{лет\}/g, 'три года'],
    [/\{число\}/g, '10'],
    [/\{направление\}/g, 'разработкой'],
    [/\{услуга\}/g, 'маникюр'],
    [/\{предмет\}/g, 'математике']
  ];

  function fill(text) {
    var s = String(text);
    FILL.forEach(function (p) { s = s.replace(p[0], p[1]); });
    return s;
  }

  /* ---------- определение сферы ---------- */
  function detectSphere() {
    if (sphereKey) return sphereKey;
    var text = '';
    var mainPos = document.getElementById('position');
    if (mainPos) text += ' ' + mainPos.value;
    Array.prototype.forEach.call(document.querySelectorAll('[data-exp="position"]'), function (el) {
      text += ' ' + (el.value || '');
    });
    var about = document.getElementById('about');
    if (about) text += ' ' + about.value;
    text = text.toLowerCase();

    var best = null, bestScore = 0;
    Object.keys(H.spheres).forEach(function (k) {
      var score = 0;
      H.spheres[k].keywords.forEach(function (w) {
        if (text.indexOf(w) !== -1) score += w.length;
      });
      if (score > bestScore) { bestScore = score; best = k; }
    });
    return best || 'sales';
  }

  /* ---------- данные для панели ---------- */
  function uniq(list) {
    var seen = {};
    return list.filter(function (t) {
      var k = String(t).toLowerCase();
      if (seen[k]) return false;
      seen[k] = 1;
      return true;
    });
  }

  function itemsFor(kind, key) {
    var sp = H.spheres[key];
    var common = H.common;
    if (kind === 'about') return uniq(sp.about.concat(common.about));
    if (kind === 'duties') return uniq(sp.duties);
    if (kind === 'skills') return uniq(sp.skills.concat(common.skills));
    if (kind === 'courses') return uniq(sp.courses.concat(common.courses));
    if (kind === 'achievements') return uniq(sp.achievements.concat(common.achievements));
    if (kind === 'positions') return uniq(sp.positions);
    return [];
  }

  /* ---------- вставка ---------- */
  function pushText(ta, text) {
    var cur = ta.value.replace(/\s+$/, '');
    ta.value = cur ? cur + '\n' + text : text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    ta.scrollTop = ta.scrollHeight;
  }

  function addSkill(text) {
    var input = document.getElementById('skillInput');
    var btn = document.getElementById('addSkill');
    if (!input || !btn) return false;
    input.value = text;
    btn.click();
    return true;
  }

  /* ---------- панель ---------- */
  function closePanel() {
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    panel = null;
    activeBtn = null;
  }

  function markPicked(chip, txt) {
    if (!panel) return;
    var chips = panel.querySelectorAll('.hint-chip.is-picked');
    for (var i = 0; i < chips.length; i++) chips[i].classList.remove('is-picked');
    chip.classList.add('is-picked');
    var note = panel.querySelector('.hint-chosen');
    var btn = panel.querySelector('.hint-apply');
    if (note) {
      var short = txt.length > 56 ? txt.slice(0, 56).replace(/[\s,;:.]+$/, '') + '…' : txt;
      note.textContent = 'Выбрано: ' + short;
    }
    if (btn) { btn.disabled = false; btn.focus(); }
  }

  function buildPanel(kind) {
    var key = detectSphere();
    var box = document.createElement('div');
    box.className = 'hint-pop';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', TITLES[kind] || 'Подсказки');

    var head = document.createElement('div');
    head.className = 'hint-pop-head';
    head.innerHTML = '<b>' + (TITLES[kind] || 'Подсказки') + '</b>' +
      '<button type="button" class="hint-close" aria-label="Закрыть">×</button>';
    box.appendChild(head);

    var sub = document.createElement('p');
    sub.className = 'hint-pop-sub';
    sub.textContent = kind === 'skills'
      ? 'Нажмите на навык — он добавится в список. Выберите подходящие, лишние не берите.'
      : kind === 'positions'
        ? 'Нажмите на должность — она подставится в поле. Потом поправьте под себя.'
        : 'Нажмите на фразу — она добавится в поле. Цифры и детали замените на свои.';
    box.appendChild(sub);

    /* выбор сферы */
    var row = document.createElement('div');
    row.className = 'hint-sphere-row';
    var sel = document.createElement('select');
    sel.className = 'hint-sphere';
    Object.keys(H.spheres).forEach(function (k) {
      var op = document.createElement('option');
      op.value = k;
      op.textContent = H.spheres[k].name;
      if (k === key) op.selected = true;
      sel.appendChild(op);
    });
    sel.addEventListener('change', function () {
      sphereKey = sel.value;
      var fresh = buildPanel(kind);
      if (panel && panel.parentNode) panel.parentNode.replaceChild(fresh, panel);
      panel = fresh;
    });
    row.appendChild(sel);
    box.appendChild(row);

    var list = document.createElement('div');
    list.className = 'hint-list' + (kind === 'skills' ? '' : ' hint-list--col');

    function skillAdded(txt) {
      var t = String(txt).toLowerCase();
      var tags = document.querySelectorAll('#skillTags .tag');
      for (var i = 0; i < tags.length; i++) {
        if (tags[i].textContent.replace('×', '').trim().toLowerCase() === t) return true;
      }
      return false;
    }

    var applyBtn = null, doneNote = null;

    function makeChip(txt) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'hint-chip';
      chip.textContent = txt;
      if (kind === 'skills' && skillAdded(txt)) chip.classList.add('is-added');

      chip.addEventListener('click', function () {
        if (kind === 'skills') {
          addSkill(txt);
          chip.classList.add('is-added');
          markPicked(chip, txt);
          return;
        }
        if (kind === 'positions') {
          var inp = activeBtn && activeBtn.__target;
          if (!inp) inp = document.getElementById('position') || document.querySelector('[data-exp="position"]');
          if (inp) {
            inp.value = txt;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.focus();
          }
          markPicked(chip, txt);
          return;
        }
        var ta = activeBtn && activeBtn.__target;
        if (!ta) {
          /* цель могла перерисоваться — ищем по data-hint */
          ta = document.querySelector('[data-exp="duties"]');
        }
        if (ta) pushText(ta, txt);
        markPicked(chip, txt);
      });
      return chip;
    }

    function renderList(items) {
      list.innerHTML = '';
      items.forEach(function (t) { list.appendChild(makeChip(t)); });
    }

    var localItems = itemsFor(kind, key).map(fill);

    /* поиск внутри панели — работает для всех видов подсказок */
    var SEARCH = {
      positions:    { ph: 'Поиск должности — менеджер, бухгалтер…', ep: 'positions' },
      skills:       { ph: 'Поиск навыка — Excel, 1С, Python…',     ep: 'skill_set' },
      about:        { ph: 'Поиск среди готовых вариантов…',         ep: null },
      duties:       { ph: 'Поиск среди готовых пунктов…',           ep: null },
      courses:      { ph: 'Поиск курса или сертификата…',           ep: null },
      achievements: { ph: 'Поиск достижения…',                      ep: null }
    };
    var conf = SEARCH[kind] || { ph: 'Поиск по подсказкам…', ep: null };
    var HH = window.RESUMIO_HH || {};
    var hhOn = HH.enabled !== false && !!conf.ep;
    var hhBase = String(HH.base || '/api/suggest').replace(/\/+$/, '');

    var search = document.createElement('input');
    search.type = 'search';
    search.className = 'hint-search';
    search.placeholder = conf.ph;
    search.setAttribute('autocomplete', 'off');
    box.insertBefore(search, row); /* поиск — сразу под заголовком, выше выбора сферы */

    var noteEl = document.createElement('div');
    noteEl.className = 'hint-search-note';
    box.insertBefore(noteEl, row);

    function localMatches(q) {
      var ql = q.toLowerCase();
      return localItems.filter(function (t) {
        return String(t).toLowerCase().indexOf(ql) !== -1;
      });
    }

    function showLocal(q) {
      if (!q) { renderList(localItems); noteEl.textContent = ''; return; }
      var own = localMatches(q);
      renderList(own);
      noteEl.textContent = own.length
        ? 'Найдено в справочнике: ' + own.length
        : 'Ничего не нашлось — впишите свой вариант прямо в поле.';
    }

    var timer = null, seq = 0;
    search.addEventListener('input', function () {
      var q = search.value.trim();
      clearTimeout(timer);
      if (q.length < 2) { seq++; showLocal(q); return; }
      if (!hhOn) { showLocal(q); return; } /* только справочник — фильтруем сразу */
      timer = setTimeout(function () {
        var my = ++seq;
        noteEl.textContent = 'Ищу подсказки…';
        fetch(hhBase + '/' + conf.ep + '?text=' + encodeURIComponent(q))
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (my !== seq) return;
            var own = localMatches(q);
            if (!d) {
              noteEl.textContent = 'Подсказки не ответили — ниже варианты справочника.';
              renderList(own.length ? own : localItems);
              return;
            }
            var hhItems = (d.items || []).map(function (i) { return i.text; });
            var items = uniq(hhItems.concat(own)).slice(0, 24);
            if (!items.length) {
              noteEl.textContent = 'Ничего не нашлось — впишите свой вариант прямо в поле.';
              list.innerHTML = '';
              return;
            }
            noteEl.textContent = hhItems.length
              ? 'Найдено в подсказках: ' + hhItems.length + (own.length ? ' + варианты справочника' : '')
              : 'Найдено в справочнике: ' + own.length;
            renderList(items);
          })
          .catch(function () {
            if (my !== seq) return;
            noteEl.textContent = 'Подсказки не ответили — ниже варианты справочника.';
            renderList(localItems);
          });
      }, 250);
    });

    renderList(localItems);

    box.appendChild(list);

    /* низ панели: что выбрано + кнопка, которая фиксирует и закрывает */
    var actions = document.createElement('div');
    actions.className = 'hint-actions';

    doneNote = document.createElement('div');
    doneNote.className = 'hint-chosen';
    doneNote.textContent = kind === 'skills' ? 'Навыки добавляются по клику' : 'Кликните вариант — он сразу попадёт в поле';

    applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'hint-apply';
    applyBtn.textContent = kind === 'skills' ? 'Готово' : 'Вставить и закрыть';
    applyBtn.disabled = true;
    applyBtn.addEventListener('click', function () {
      var t = (activeBtn && activeBtn.__target) || document.querySelector('#skillInput');
      closePanel();
      if (t && t.focus) setTimeout(function () {
        try { t.focus({ preventScroll: true }); } catch (e) { t.focus(); }
      }, 30);
    });

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'hint-cancel';
    cancelBtn.textContent = 'Отмена';
    cancelBtn.addEventListener('click', closePanel);

    actions.appendChild(doneNote);
    actions.appendChild(applyBtn);
    actions.appendChild(cancelBtn);
    box.appendChild(actions);

    box.querySelector('.hint-close').addEventListener('click', closePanel);
    return box;
  }

  /* ---------- открытие ---------- */
  function openPanel(btn, kind) {
    if (panel && activeBtn === btn) { closePanel(); return; }
    closePanel();

    if (kind === 'skills') {
      /* поле навыков не имеет textarea — цель не нужна */
      btn.__target = null;
    } else if (kind === 'positions') {
      var fld0 = btn.closest('.field');
      btn.__target = fld0 ? fld0.querySelector('input') : null;
    } else if (!btn.__target) {
      /* ближайшее текстовое поле после кнопки */
      var host = btn.closest('.field') || btn.parentNode;
      btn.__target = host ? host.querySelector('textarea') : null;
      if (!btn.__target && kind === 'duties') {
        var item = btn.closest('.exp-item');
        btn.__target = item ? item.querySelector('[data-exp="duties"]') : null;
      }
    }

    panel = buildPanel(kind);
    activeBtn = btn;

    /* панель живёт в body: форма перерисовывается, а панель должна остаться */
    panel.style.position = 'fixed';
    panel.style.zIndex = '60';
    document.body.appendChild(panel);
    place(btn);

    /* сразу можно печатать: курсор в поле поиска */
    var si = panel.querySelector('.hint-search');
    if (si) setTimeout(function () { try { si.focus({ preventScroll: true }); } catch (e) { si.focus(); } }, 30);
  }

  function place(btn) {
    if (!panel || !btn) return;
    var r = btn.getBoundingClientRect();
    if (r.bottom < -8 || r.top > window.innerHeight + 8) { closePanel(); return; }
    var hostEl = btn.closest('.field') || btn.closest('.tag-input-block') || btn.closest('.acc-body');
    var hr = hostEl ? hostEl.getBoundingClientRect() : r;
    var width = Math.min(Math.max(hr.width, 340), 460);
    panel.style.width = width + 'px';
    panel.style.left = Math.max(12, Math.min(hr.left, window.innerWidth - width - 12)) + 'px';
    panel.style.top = '8px';
    var h = panel.offsetHeight;
    var top = r.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
    panel.style.top = top + 'px';
  }

  /* ---------- делегирование ---------- */
  document.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.hint-btn') : null;
    if (btn) {
      e.preventDefault();
      openPanel(btn, btn.dataset.hint || 'duties');
      return;
    }
    if (!e.isTrusted) return; /* программные клики (напр. «Добавить» навык) панель не закрывают */
    if (panel && !panel.contains(e.target) && !(e.target.closest && e.target.closest('.hint-btn'))) {
      closePanel();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closePanel();
  });

  /* прокрутка: панель едет вместе с кнопкой */
  window.addEventListener('scroll', function () {
    if (panel) place(activeBtn);
  }, true);
  window.addEventListener('resize', function () {
    if (panel) place(activeBtn);
  });

  /* после перерисовки опыта цель сбрасывается — это нормально,
     кнопка создаётся заново вместе с блоком */
  window.HINTS_UI = { close: closePanel, detect: detectSphere };
})();
