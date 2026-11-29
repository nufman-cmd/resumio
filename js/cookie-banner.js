/* Плашка согласия на cookie и localStorage.
   Показывается один раз; выбор хранится в localStorage. */
(function () {
  var KEY = 'rezumeio_cookie_v1';
  try { if (localStorage.getItem(KEY)) return; } catch (e) { /* приватный режим */ }

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  ready(function () {
    var box = document.createElement('div');
    box.className = 'cookie-banner';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Использование cookie');
    box.innerHTML =
      '<div class="cookie-text">' +
        '<b>Cookie и черновик резюме.</b> Сайт использует технически необходимые cookie и локальное хранилище браузера, ' +
        'чтобы сохранять черновик и настройки. Аналитические cookie — только с вашего согласия. ' +
        'Подробнее — в <a href="privacy.html">политике обработки данных</a>.' +
      '</div>' +
      '<div class="cookie-actions">' +
        '<button type="button" class="cookie-btn" data-cookie="min">Только необходимые</button>' +
        '<button type="button" class="cookie-btn primary" data-cookie="all">Принять</button>' +
      '</div>';

    document.body.appendChild(box);
    document.body.classList.add('cookie-open');

    function save(choice) {
      try { localStorage.setItem(KEY, JSON.stringify({ choice: choice, at: new Date().toISOString() })); } catch (e) {}
      box.remove();
      document.body.classList.remove('cookie-open');
    }

    box.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cookie]');
      if (btn) save(btn.getAttribute('data-cookie'));
    });
  });
})();
