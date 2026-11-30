/* Настройки внешних подсказок.
   Один файл, чтобы источник можно было выключить без правки логики:
   enabled: false — панель работает только на локальном справочнике.

   Адрес API выбирается сам:
   - локально (localhost, 127.0.0.1, file://) — относительный /api/suggest,
     его обслуживает server.py;
   - на хостинге — отдельный бэкенд на Render, потому что статика живёт
     на Cloudflare Pages и своего Python там нет.
   Переопределить можно до подключения этого файла:
   <script>window.RESUMIO_API_BASE = 'https://другой-адрес/api/suggest'</script>
*/
(function () {
  var host = location.hostname;
  var isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' ||
                host === '' || location.protocol === 'file:';
  var PROD_API = 'https://resumio-api-q695.onrender.com/api/suggest';

  window.RESUMIO_HH = {
    enabled: true,
    base: isLocal ? '/api/suggest' : (window.RESUMIO_API_BASE || PROD_API)
  };

  /* Платёжный API — тот же бэкенд на Render.
     Базовый префикс — /api: локально его обслуживает server.py, на проде — Render.
     Итоговые адреса: POST {base}/pay/create и GET {base}/pay/status.
     Переопределить можно до подключения этого файла:
     <script>window.RESUMIO_PAY_BASE = 'https://другой-адрес/api'</script> */
  var PROD_PAY = 'https://resumio-api-q695.onrender.com/api';
  var payBase = isLocal ? '/api' : (window.RESUMIO_PAY_BASE || PROD_PAY);
  window.RESUMIO_PAY = {
    base: String(payBase).replace(/\/+$/, '')
  };
})();
