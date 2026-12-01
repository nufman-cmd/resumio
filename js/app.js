/* =========================================================
   Резюмио — конструктор резюме
   Логика формы, живой предпросмотр, экспорт в PDF
   ========================================================= */

/* ---------- Конфигурация оплаты ----------
   'test'  — тестовый режим, PDF скачивается без оплаты
   'live'  — реальная оплата через платёжный API (RESUMIO_PAY в js/config.js):
             POST /pay/create → pay_url, возврат на success.html
--------------------------------------------- */
const PAYMENT = {
  mode: 'test',
  price: 99,
  url: '' // не используется: ссылку на оплату возвращает бэкенд
};

const STORAGE_KEY = 'rezumeio_draft_v1';
const ACCESS_KEY  = 'rezumeio_access_v1';
const ORDER_KEY   = 'rezumeio_order_v1';
const ACCESS_TTL  = 24 * 60 * 60 * 1000; // 24 часа
const PAY_TIMEOUT = 12000;               // 12 секунд на запрос к платёжному API

/* ---------- Состояние ---------- */
function emptyState() {
  return {
    personal: { lastName:'', firstName:'', middleName:'', position:'', birthDate:'', city:'', phone:'', email:'', photo:'', photoSrc:'', photoCrop:null,
                citizenship:'', relocation:'', employment:[], schedule:[] },
    about: '',
    experience: [{ company:'', position:'', start:'', end:'', current:false, duties:'' }],
    education: [{ school:'', specialty:'', start:'', end:'' }],
    skills: [],
    languages: [{ lang:'', level:'' }],
    extra: '',
    template: 'classic',
    accent: 'green',
    accentHex: ''
  };
}
let state = emptyState();

/* ---------- Утилиты ---------- */
const $  = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => Array.from(r.querySelectorAll(s));
const esc = (s='') => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function toast(msg, isError=false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2800);
}

function hasAccess() {
  try {
    const ts = Number(localStorage.getItem(ACCESS_KEY) || 0);
    return Date.now() - ts < ACCESS_TTL;
  } catch { return false; }
}
function grantAccess() {
  try { localStorage.setItem(ACCESS_KEY, String(Date.now())); } catch {}
  syncWatermark();
  syncDownloadUI();
}

/* Открыть окно оплаты можно и из кнопки Word */
let paywallOpen = null;

/* Водяной знак остаётся только у бесплатного предпросмотра */
function syncWatermark() {
  const wm = document.getElementById('paperWm');
  if (wm) wm.hidden = hasAccess();
}

/* ---------- Яндекс.Метрика: события воронки ---------- */
const YM_COUNTER = 114785731;
function ymGoal(name, params) {
  try {
    if (typeof window.ym === 'function') window.ym(YM_COUNTER, 'reachGoal', name, params || {});
  } catch (e) { /* аналитика не должна ломать страницу */ }
}

/* ---------- Доступ к результату: PDF + Word после оплаты ---------- */
const TOKEN_KEY = 'rezumeio_token_v1';

function accessToken() {
  try {
    const raw = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    if (raw && raw.token && raw.expires_at * 1000 > Date.now()) return raw;
  } catch (e) {}
  return null;
}

function saveAccessToken(orderId, token, expiresAt) {
  try {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({
      order_id: String(orderId || ''),
      token: String(token || ''),
      expires_at: Number(expiresAt || 0)
    }));
  } catch (e) {}
}

/* Кнопка Word появляется только когда результат оплачен */
function syncDownloadUI() {
  const ok = hasAccess();
  ['docxBtn', 'docxBtn2'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.hidden = !ok;
  });
  /* До оплаты — одна кнопка (открывает оплату). После — выбор файла. */
  const d1 = document.getElementById('downloadBtn');
  if (d1) d1.textContent = ok ? 'Скачать PDF' : 'Скачать PDF · 99 ₽';
  const d2 = document.getElementById('downloadBtn2');
  if (d2) d2.textContent = ok ? 'Скачать PDF' : 'Скачать готовое резюме · 99 ₽';
  const note = document.getElementById('ctaNote');
  if (note) {
    note.textContent = ok
      ? 'Оплата получена. Доступно 24 часа: скачайте PDF или Word — оба файла уже включены.'
      : 'Разово, без подписки. Предпросмотр бесплатный. После оплаты скачиваете PDF или Word — оба файла входят в один платёж.';
  }
}

/* Вернулись с оплаты? Спрашиваем статус заказа и открываем доступ */
async function checkPendingOrder(isManual) {
  let orderId = '';
  try { orderId = localStorage.getItem(ORDER_KEY) || ''; } catch (e) {}
  if (!orderId || (!isManual && hasAccess())) return false;
  try {
    const res = await fetch(payEndpoint('/pay/status?order=' + encodeURIComponent(orderId)),
                            { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    if (data && data.status === 'paid') {
      saveAccessToken(orderId, data.access_token, data.expires_at);
      grantAccess();
      syncDownloadUI();
      if (isManual) toast('Оплата найдена — доступ открыт');
      return true;
    }
  } catch (e) {}
  return false;
}

/* Данные для серверных форматов (Word) */
function resumePayload() {
  const p = state.personal;
  return {
    fio: [p.lastName, p.firstName, p.middleName].filter(Boolean).join(' ').trim(),
    position: p.position || '',
    city: p.city || '',
    phone: p.phone || '',
    email: p.email || '',
    about: state.about || '',
    exp: (state.experience || []).map(e => ({
      position: e.position || '', company: e.company || '',
      start: e.start || '', end: e.end || '', current: !!e.current,
      duties: e.duties || ''
    })),
    edu: (state.education || []).map(e => ({
      school: e.school || '', specialty: e.specialty || '',
      start: e.start || '', end: e.end || ''
    })),
    langs: (state.languages || []).map(l => ({ lang: l.lang || '', level: l.level || '' })),
    skills: (state.skills || []).slice(),
    extra: state.extra || ''
  };
}

async function downloadDOCX() {
  if (!validate()) return;
  let tok = accessToken();
  if (!tok && !hasAccess()) await checkPendingOrder(true);
  tok = accessToken();
  if (!tok && !hasAccess()) {
    if (typeof paywallOpen === 'function') paywallOpen(null);
    return;
  }

  const btn = document.getElementById('docxBtn2') || document.getElementById('docxBtn');
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Готовим Word…'; }

  const body = {
    resume: resumePayload(),
    accent: (accentPalette() || [])[1] || '',
    template: state.template
  };
  if (tok) {
    body.order_id = tok.order_id;
    body.access_token = tok.token;
    body.expires_at = tok.expires_at;
  }

  try {
    const res = await fetch(payEndpoint('/export/docx'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (res.status === 402) {
      toast('Доступ к Word откроется после оплаты', true);
      if (typeof paywallOpen === 'function') paywallOpen(null);
      return;
    }
    if (res.status === 503) {
      const info = await res.json().catch(() => ({}));
      toast('Word временно недоступен. Напишите на ' + (info.support || 'support@rezumio.ru'), true);
      return;
    }
    if (res.status === 429) {
      const info = await res.json().catch(() => ({}));
      const wait = parseInt(res.headers.get('Retry-After') || '', 10);
      toast(info.message || ('Слишком часто. Повторите через ' + (wait > 0 ? wait : 60) + ' с'), true);
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const blob = await res.blob();
    const fio = [state.personal.lastName, state.personal.firstName].filter(Boolean).join('_');
    const name = 'Резюме' + (fio ? '_' + fio.replace(/\s+/g, '_') : '') + '.docx';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    ymGoal('docx_download', { template: state.template || '' });
    toast('Word готов — откройте в Word, LibreOffice или Google Документах');
  } catch (err) {
    console.error(err);
    toast('Не удалось подготовить Word. Попробуйте ещё раз.', true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
    syncDownloadUI();
  }
}

/* ---------- Сохранение / загрузка ---------- */
function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const el = $('#saveStatus');
    el.textContent = '✓ Сохранено';
    el.classList.add('saved');
    clearTimeout(saveState._t);
    saveState._t = setTimeout(() => {
      el.textContent = 'Черновик сохраняется автоматически';
      el.classList.remove('saved');
    }, 1600);
  } catch {}
}
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    state = Object.assign(emptyState(), parsed);
    state.personal = Object.assign(emptyState().personal, parsed.personal || {});
    ['employment', 'schedule'].forEach(k => {
      if (!Array.isArray(state.personal[k])) state.personal[k] = [];
    });
    if (!Array.isArray(state.experience) || !state.experience.length) state.experience = emptyState().experience;
    if (!Array.isArray(state.education) || !state.education.length) state.education = emptyState().education;
    if (!Array.isArray(state.languages) || !state.languages.length) state.languages = emptyState().languages;
    if (!Array.isArray(state.skills)) state.skills = [];

    /* старые текстовые даты («Март 2020», «01.01.1995») → ISO под нативные пикеры */
    if (state.personal.birthDate) {
      state.personal.birthDate = toDate(state.personal.birthDate) || state.personal.birthDate;
    }
    [state.experience, state.education].forEach(arr => (arr || []).forEach(e => {
      const s = toMonth(e.start); if (s) e.start = s;
      const en = toMonth(e.end); if (en) e.end = en;
    }));
  } catch {}
}

/* ---------- Привязка простых полей ---------- */
function bindPersonalFields() {
  const map = { lastName:'#lastName', firstName:'#firstName', middleName:'#middleName', position:'#position',
                birthDate:'#birthDate', city:'#city', phone:'#phone', email:'#email' };
  for (const [key, sel] of Object.entries(map)) {
    const input = $(sel);
    input.value = key === 'birthDate' ? fmtDate(state.personal[key]) : (state.personal[key] || '');
    input.addEventListener('input', () => {
      state.personal[key] = input.value;
      scheduleRender(); saveState();
    });
  }
  const about = $('#about');
  about.value = state.about || '';
  about.addEventListener('input', () => { state.about = about.value; scheduleRender(); saveState(); });

  /* нативный календарь: разумные границы для даты рождения */
  const bd = $('#birthDate');
  if (bd) {
    bd.max = new Date().toISOString().slice(0, 10);
    bd.min = '1930-01-01';
  }

  const extra = $('#extra');
  extra.value = state.extra || '';
  extra.addEventListener('input', () => { state.extra = extra.value; scheduleRender(); saveState(); });
}

/* ---------- hh-фильтры ---------- */
function bindHhFields() {
  const c = $('#citizenship');
  if (c) {
    c.value = state.personal.citizenship || '';
    c.addEventListener('change', () => {
      state.personal.citizenship = c.value;
      scheduleRender(); saveState();
    });
  }
  const r = $('#relocation');
  if (r) {
    r.value = state.personal.relocation || '';
    r.addEventListener('change', () => {
      state.personal.relocation = r.value;
      scheduleRender(); saveState();
    });
  }
  const picks = { employment: '#employmentPick', schedule: '#schedulePick' };
  for (const [key, sel] of Object.entries(picks)) {
    const box = $(sel);
    if (!box) continue;
    const paint = () => $$('.chip-pick', box).forEach(b => b.classList.toggle('on', state.personal[key].includes(b.dataset.val)));
    paint();
    box.addEventListener('click', e => {
      const btn = e.target.closest('.chip-pick');
      if (!btn) return;
      const v = btn.dataset.val;
      const arr = state.personal[key];
      const i = arr.indexOf(v);
      if (i >= 0) arr.splice(i, 1); else arr.push(v);
      paint();
      scheduleRender(); saveState();
    });
  }
}

/* ---------- Фото ---------- */
let cropperState = {
  img: null,           // HTMLImageElement оригинала (до 1600px)
  zoom: 1,             // 1..3
  ox: 0, oy: 0,        // смещение в пикселях оригинала
  prevZoom: 1,         // для отмены
  prevOx: 0, prevOy: 0,
  prevPhoto: '',       // предыдущий photo dataURL
  prevPhotoCrop: null, // предыдущий photoCrop
  hasPhotoSrc: false,  // есть ли photoSrc для повторного кадрирования
  dragStart: null,     // {x, y, ox, oy} для drag
  pinchStart: null     // {dist, zoom} для pinch
};

function bindPhoto() {
  const photoInput = $('#photoInput');
  const photoPreview = $('#photoPreview');
  const photoCropBtn = $('#photoCropBtn');
  const photoRemove = $('#photoRemove');

  photoInput.addEventListener('change', async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Не удалось открыть фото, попробуйте JPG или PNG', true);
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      toast('Файл слишком большой (макс. 20 МБ)', true);
      return;
    }

    // Сохраняем текущее фото для возможной отмены
    cropperState.prevPhoto = state.personal.photo || '';
    cropperState.prevPhotoCrop = state.personal.photoCrop ? { ...state.personal.photoCrop } : null;

    try {
      // Читаем с EXIF-ориентацией
      let bitmap;
      if (typeof createImageBitmap === 'function') {
        try {
          bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch {
          bitmap = await readFileAsBitmap(file);
        }
      } else {
        bitmap = await readFileAsBitmap(file);
      }

      // Сжимаем до макс. 1600px по длинной стороне
      const MAX_SIDE = 1600;
      let { width: w, height: h } = bitmap;
      const k = Math.min(1, MAX_SIDE / Math.max(w, h));
      w = Math.round(w * k);
      h = Math.round(h * k);

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();

      const origDataUrl = canvas.toDataURL('image/jpeg', 0.92);

      // Сохраняем оригинал в состояние для повторного кадрирования
      state.personal.photoSrc = origDataUrl;
      cropperState.hasPhotoSrc = true;

      // Открываем кроппер
      openCropper(origDataUrl);
    } catch (err) {
      console.error(err);
      toast('Не удалось открыть фото, попробуйте JPG или PNG', true);
    }
  });

  photoRemove.addEventListener('click', () => {
    state.personal.photo = '';
    state.personal.photoSrc = '';
    state.personal.photoCrop = null;
    cropperState.hasPhotoSrc = false;
    renderPhotoPreview();
    updateCropperBtnVisibility();
    scheduleRender(); saveState();
  });

  photoPreview.addEventListener('click', () => {
    if (state.personal.photoSrc) openCropper(state.personal.photoSrc);
  });

  photoCropBtn.addEventListener('click', () => {
    if (state.personal.photoSrc) {
      openCropper(state.personal.photoSrc);
    } else {
      toast('Загрузите фото заново, чтобы изменить кадр');
    }
  });

  updateCropperBtnVisibility();
  renderPhotoPreview();
}

function updateCropperBtnVisibility() {
  const photoCropBtn = $('#photoCropBtn');
  photoCropBtn.hidden = !state.personal.photoSrc;
}

function readFileAsBitmap(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = ev => {
      const img = new Image();
      img.onload = () => {
        // createImageBitmap из Image не учитывает EXIF, но это фолбэк
        createImageBitmap(img).then(resolve).catch(reject);
      };
      img.onerror = reject;
      img.src = ev.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function openCropper(src) {
  cropperState.img = new Image();
  cropperState.img.onload = () => {
    // Начальный зум: cover — фото заполняет рамку 5:6
    cropperState.zoom = coverZoom();

    // Центрирование
    cropperState.ox = (cropperState.img.width - 720 * cropperState.zoom) / 2;
    cropperState.oy = (cropperState.img.height - 864 * cropperState.zoom) / 2;
    clampOffsets();

    // Сохраняем для отмены
    cropperState.prevZoom = cropperState.zoom;
    cropperState.prevOx = cropperState.ox;
    cropperState.prevOy = cropperState.oy;

    // Заполняем слайдер
    $('#cropperZoom').value = 100;
    drawCropper();

    $('#photoCropModal').classList.add('show');
  };
  cropperState.img.onerror = (e) => {
    console.error('Cropper image load error:', e);
    toast('Не удалось загрузить фото для кадрирования', true);
  };
  cropperState.img.src = src;
}

function coverZoom() {
  if (!cropperState.img) return 1;
  // область кропа 720x864 должна целиком помещаться в исходник
  return Math.min(cropperState.img.width / 720, cropperState.img.height / 864);
}

function maxZoom() {
  return coverZoom() * 3;
}

function clampZoom(z) {
  return Math.max(coverZoom(), Math.min(maxZoom(), z));
}

function clampOffsets() {
  // cover: фото всегда заполняет рамку, пустых полей нет
  const maxOx = Math.max(0, cropperState.img.width - 720 * cropperState.zoom);
  const maxOy = Math.max(0, cropperState.img.height - 864 * cropperState.zoom);
  cropperState.ox = Math.max(0, Math.min(cropperState.ox, maxOx));
  cropperState.oy = Math.max(0, Math.min(cropperState.oy, maxOy));
}

function drawCropper() {
  const canvas = $('#cropperCanvas');
  const wrap = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const rect = wrap.getBoundingClientRect();
  const w = Math.floor(rect.width);
  const h = Math.floor(rect.height);
  if (w === 0 || h === 0) {
    setTimeout(drawCropper, 50);
    return;
  }
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!cropperState.img) return;

  // Рисуем фото с учетом zoom и offset
  // Выходная рамка 5:6, canvas по CSS aspect-ratio 5/6
  const srcX = cropperState.ox;
  const srcY = cropperState.oy;
  const srcW = 720 * cropperState.zoom;
  const srcH = 864 * cropperState.zoom;

  ctx.drawImage(cropperState.img, srcX, srcY, srcW, srcH, 0, 0, w, h);
}

function applyCrop() {
  if (!cropperState.img) return;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = 720;
  outCanvas.height = 864;
  const ctx = outCanvas.getContext('2d');

  const srcX = cropperState.ox;
  const srcY = cropperState.oy;
  const srcW = 720 * cropperState.zoom;
  const srcH = 864 * cropperState.zoom;

  ctx.drawImage(cropperState.img, srcX, srcY, srcW, srcH, 0, 0, 720, 864);

  const dataUrl = outCanvas.toDataURL('image/jpeg', 0.9);
  state.personal.photo = dataUrl;
  state.personal.photoCrop = {
    zoom: cropperState.zoom,
    ox: cropperState.ox,
    oy: cropperState.oy
  };

  renderPhotoPreview();
  updateCropperBtnVisibility();
  scheduleRender();
  saveState();
}

function cancelCropper() {
  // Восстанавливаем прежние значения
  state.personal.photo = cropperState.prevPhoto;
  state.personal.photoCrop = cropperState.prevPhotoCrop;
  cropperState.hasPhotoSrc = !!state.personal.photoSrc;
  renderPhotoPreview();
  updateCropperBtnVisibility();
  scheduleRender();
  saveState();
  closeCropper();
}

function resetCropper() {
  // Сброс к начальному центрированному cover
  cropperState.zoom = coverZoom();
  cropperState.ox = (cropperState.img.width - 720 * cropperState.zoom) / 2;
  cropperState.oy = (cropperState.img.height - 864 * cropperState.zoom) / 2;
  clampOffsets();
  $('#cropperZoom').value = 100;
  drawCropper();
}

function closeCropper() {
  $('#photoCropModal').classList.remove('show');
  cropperState.img = null;
}

function setupCropperEvents() {
  const canvas = $('#cropperCanvas');
  const zoomInput = $('#cropperZoom');
  const modal = $('#photoCropModal');

  // Zoom slider
  zoomInput.addEventListener('input', () => {
    cropperState.zoom = clampZoom(coverZoom() * zoomInput.value / 100);
    clampOffsets();
    drawCropper();
  });

  // Wheel zoom
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1 / 1.06 : 1.06;
    cropperState.zoom = clampZoom(cropperState.zoom * factor);
    clampOffsets();
    zoomInput.value = Math.round(cropperState.zoom / coverZoom() * 100);
    drawCropper();
  }, { passive: false });

  // Mouse drag
  canvas.addEventListener('mousedown', e => {
    cropperState.dragStart = {
      x: e.clientX,
      y: e.clientY,
      ox: cropperState.ox,
      oy: cropperState.oy
    };
    e.preventDefault();
  });

  window.addEventListener('mousemove', e => {
    if (!cropperState.dragStart) return;
    const dx = (e.clientX - cropperState.dragStart.x) * cropperState.zoom;
    const dy = (e.clientY - cropperState.dragStart.y) * cropperState.zoom;
    cropperState.ox = cropperState.dragStart.ox - dx;
    cropperState.oy = cropperState.dragStart.oy - dy;
    clampOffsets();
    drawCropper();
  });

  window.addEventListener('mouseup', () => {
    cropperState.dragStart = null;
  });

  // Touch drag + pinch
  canvas.addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      const t = e.touches[0];
      cropperState.dragStart = {
        x: t.clientX,
        y: t.clientY,
        ox: cropperState.ox,
        oy: cropperState.oy
      };
    } else if (e.touches.length === 2) {
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      cropperState.pinchStart = { dist, zoom: cropperState.zoom };
    }
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchmove', e => {
    if (e.touches.length === 1 && cropperState.dragStart) {
      const t = e.touches[0];
      const dx = (t.clientX - cropperState.dragStart.x) * cropperState.zoom;
      const dy = (t.clientY - cropperState.dragStart.y) * cropperState.zoom;
      cropperState.ox = cropperState.dragStart.ox - dx;
      cropperState.oy = cropperState.dragStart.oy - dy;
      clampOffsets();
      drawCropper();
    } else if (e.touches.length === 2 && cropperState.pinchStart) {
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const scale = dist / cropperState.pinchStart.dist;
      cropperState.zoom = clampZoom(cropperState.pinchStart.zoom * scale);
      clampOffsets();
      zoomInput.value = Math.round(cropperState.zoom / coverZoom() * 100);
      drawCropper();
    }
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchend', () => {
    cropperState.dragStart = null;
    cropperState.pinchStart = null;
  });

  // Buttons
  $('#cropperReset').addEventListener('click', resetCropper);
  $('#cropperCancel').addEventListener('click', cancelCropper);
  $('#cropperDone').addEventListener('click', () => {
    applyCrop();
    closeCropper();
  });
  $('#photoCropClose').addEventListener('click', cancelCropper);

  // Keyboard
  document.addEventListener('keydown', e => {
    if (!modal.classList.contains('show')) return;
    if (e.key === 'Escape') {
      cancelCropper();
    } else if (e.key === '+' || e.key === '=') {
      cropperState.zoom = clampZoom(cropperState.zoom * 1.1);
      clampOffsets();
      zoomInput.value = Math.round(cropperState.zoom / coverZoom() * 100);
      drawCropper();
    } else if (e.key === '-') {
      cropperState.zoom = clampZoom(cropperState.zoom / 1.1);
      clampOffsets();
      zoomInput.value = Math.round(cropperState.zoom / coverZoom() * 100);
      drawCropper();
    }
  });

  // Re-draw on resize
  let resizeTimer;
  window.addEventListener('resize', () => {
    if (modal.classList.contains('show')) {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(drawCropper, 50);
    }
  });
}

function renderPhotoPreview() {
  const box = $('#photoPreview');
  box.innerHTML = state.personal.photo ? `<img src="${state.personal.photo}" alt="">` : 'Фото';
}

/* ---------- Опыт работы ---------- */
function renderExperience() {
  const box = $('#expList');
  box.innerHTML = state.experience.map((item, i) => `
    <div class="exp-item" data-i="${i}">
      ${state.experience.length > 1 ? `<button class="item-remove" type="button" data-del-exp="${i}" title="Удалить">×</button>` : ''}
      <div class="field-row">
        <label class="field"><span>Должность <button type="button" class="hint-btn" data-hint="positions" data-i="${i}">💡 Варианты</button></span><input type="text" data-exp="position" data-i="${i}" value="${esc(item.position)}" placeholder="Менеджер по продажам"></label>
        <label class="field"><span>Компания</span><input type="text" data-exp="company" data-i="${i}" value="${esc(item.company)}" placeholder="ООО «Ромашка»"></label>
      </div>
      <div class="field-row">
        <label class="field"><span>Начало</span><input type="month" data-exp="start" data-i="${i}" value="${toMonth(item.start)}"></label>
        <label class="field"><span>Окончание</span><input type="month" data-exp="end" data-i="${i}" value="${toMonth(item.end)}" ${item.current ? 'disabled' : ''}></label>
      </div>
      <label class="check"><input type="checkbox" data-exp="current" data-i="${i}" ${item.current ? 'checked' : ''}> Работаю здесь по настоящее время</label>
      <label class="field"><span>Обязанности и достижения (по одному пункту в строке) <button type="button" class="hint-btn" data-hint="duties" data-i="${i}">💡 Подсказать</button></span>
        <textarea data-exp="duties" data-i="${i}" rows="4" placeholder="Увеличил продажи на 30%&#10;Вёл переговоры с ключевыми клиентами">${esc(item.duties)}</textarea>
      </label>
    </div>`).join('');

  $$('[data-exp]', box).forEach(el => {
    const ev = el.type === 'checkbox' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      const i = Number(el.dataset.i), key = el.dataset.exp;
      if (key === 'current') {
        state.experience[i].current = el.checked;
        renderExperience();
      } else {
        state.experience[i][key] = el.value;
      }
      scheduleRender(); saveState();
    });
  });
  $$('[data-del-exp]', box).forEach(btn => btn.addEventListener('click', () => {
    state.experience.splice(Number(btn.dataset.delExp), 1);
    renderExperience(); scheduleRender(); saveState();
  }));
}

/* ---------- Образование ---------- */
function renderEducation() {
  const box = $('#eduList');
  box.innerHTML = state.education.map((item, i) => `
    <div class="edu-item" data-i="${i}">
      ${state.education.length > 1 ? `<button class="item-remove" type="button" data-del-edu="${i}" title="Удалить">×</button>` : ''}
      <label class="field"><span>Учебное заведение</span><input type="text" data-edu="school" data-i="${i}" value="${esc(item.school)}" placeholder="СПбГУ"></label>
      <label class="field"><span>Специальность / факультет</span><input type="text" data-edu="specialty" data-i="${i}" value="${esc(item.specialty)}" placeholder="Экономика и управление"></label>
      <div class="field-row">
        <label class="field"><span>Год начала</span><input type="month" data-edu="start" data-i="${i}" value="${toMonth(item.start)}"></label>
        <label class="field"><span>Год окончания</span><input type="month" data-edu="end" data-i="${i}" value="${toMonth(item.end)}"></label>
      </div>
    </div>`).join('');

  $$('[data-edu]', box).forEach(el => el.addEventListener('input', () => {
    const i = Number(el.dataset.i);
    state.education[i][el.dataset.edu] = el.value;
    scheduleRender(); saveState();
  }));
  $$('[data-del-edu]', box).forEach(btn => btn.addEventListener('click', () => {
    state.education.splice(Number(btn.dataset.delEdu), 1);
    renderEducation(); scheduleRender(); saveState();
  }));
}

/* ---------- Навыки ---------- */
function renderSkills() {
  const box = $('#skillTags');
  box.innerHTML = state.skills.map((s, i) =>
    `<span class="tag">${esc(s)}<button type="button" data-del-skill="${i}" title="Удалить">×</button></span>`).join('');
  $$('[data-del-skill]', box).forEach(btn => btn.addEventListener('click', () => {
    state.skills.splice(Number(btn.dataset.delSkill), 1);
    renderSkills(); scheduleRender(); saveState();
  }));
}
function addSkillFromInput() {
  const input = $('#skillInput');
  const val = input.value.trim().replace(/,$/, '');
  if (!val) return;
  if (!state.skills.includes(val)) {
    state.skills.push(val);
    renderSkills(); scheduleRender(); saveState();
  }
  input.value = '';
  input.focus();
}

/* ---------- Языки ---------- */
const LEVELS = ['', 'Родной', 'C2', 'C1', 'B2', 'B1', 'A2', 'A1'];
function renderLanguages() {
  const box = $('#langList');
  box.innerHTML = state.languages.map((item, i) => `
    <div class="field-row" style="align-items:flex-end">
      <label class="field"><span>Язык</span><input type="text" data-lang="lang" data-i="${i}" value="${esc(item.lang)}" placeholder="Английский"></label>
      <label class="field" style="max-width:140px"><span>Уровень</span>
        <select data-lang="level" data-i="${i}">
          ${LEVELS.map(l => `<option value="${l}" ${item.level===l?'selected':''}>${l || '—'}</option>`).join('')}
        </select>
      </label>
      ${state.languages.length > 1 ? `<button class="item-remove" style="position:static" type="button" data-del-lang="${i}" title="Удалить">×</button>` : ''}
    </div>`).join('');

  $$('[data-lang]', box).forEach(el => {
    const ev = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(ev, () => {
      state.languages[Number(el.dataset.i)][el.dataset.lang] = el.value;
      scheduleRender(); saveState();
    });
  });
  $$('[data-del-lang]', box).forEach(btn => btn.addEventListener('click', () => {
    state.languages.splice(Number(btn.dataset.delLang), 1);
    renderLanguages(); scheduleRender(); saveState();
  }));
}

/* =========================================================
   РЕНДЕР ПРЕДПРОСМОТРА
   ========================================================= */

function buildData() {
  const p = state.personal;
  const fio = [p.lastName, p.firstName, p.middleName].map(s => (s || '').trim()).filter(Boolean).join(' ');
  const exp = state.experience.filter(e => e.position || e.company || e.duties);
  const edu = state.education.filter(e => e.school || e.specialty);
  const langs = state.languages.filter(l => l.lang);
  return { fio: fio || 'Ваше имя', p, about: state.about.trim(), exp, edu, langs,
           skills: state.skills, extra: state.extra.trim() };
}

const RU_MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
                   'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

/* ---------- Даты: храним в ISO, показываем по-русски ---------- */
function fmtMonth(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const iso = /^\d{4}-\d{2}$/.test(s) ? s : toMonth(s);
  if (!iso) return s;
  const name = RU_MONTHS[Number(iso.slice(5, 7)) - 1] || '';
  return name.charAt(0).toUpperCase() + name.slice(1) + ' ' + iso.slice(0, 4);
}
function fmtDate(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : s;
}
function fmtYear(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const iso = /^\d{4}-\d{2}$/.test(s) ? s : toMonth(s);
  if (iso) return iso.slice(0, 4);
  const m = s.match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : s;
}
/* старые текстовые значения («Март 2020», «2020», «03.2020») → ISO для нативного пикера */
function toMonth(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const m = s.toLowerCase().match(/^([а-яё]+)\s+(\d{4})$/);
  if (m) {
    const idx = RU_MONTHS.findIndex(n => n.startsWith(m[1].slice(0, 3)));
    if (idx >= 0) return m[2] + '-' + String(idx + 1).padStart(2, '0');
  }
  const m2 = s.match(/^(\d{1,2})[.\/\s-](\d{4})$/);
  if (m2 && Number(m2[1]) >= 1 && Number(m2[1]) <= 12) {
    return m2[2] + '-' + String(m2[1]).padStart(2, '0');
  }
  if (/^\d{4}$/.test(s)) return s + '-01';
  return '';
}
function toDate(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const m2 = s.match(/^(\d{2})(\d{2})(\d{4})$/);
  if (m2) return `${m2[3]}-${m2[2]}-${m2[1]}`;
  return '';
}

function period(start, end, current, yearOnly) {
  const f = yearOnly ? fmtYear : fmtMonth;
  const s = f(start);
  const e = current ? 'настоящее время' : f(end);
  if (!s && !e) return '';
  return `${s}${s && e ? ' — ' : ''}${e}`;
}

function dutiesList(text) {
  const lines = (text || '').split('\n').map(s => s.trim()).filter(Boolean);
  if (!lines.length) return '';
  if (lines.length === 1) return `<div class="rs-text" style="margin-top:4px">${esc(lines[0])}</div>`;
  return `<ul class="rs-duties">${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`;
}

function contactItems(d) {
  const items = [];
  if (d.p.phone) items.push({ label: 'Телефон', value: d.p.phone });
  if (d.p.email) items.push({ label: 'Email', value: d.p.email });
  if (d.p.city) items.push({ label: 'Город', value: d.p.city });
  if (d.p.birthDate) items.push({ label: 'Дата рождения', value: fmtDate(d.p.birthDate) });
  return items;
}

function hhItems(d) {
  const p = d.p || {};
  const items = [];
  if (p.citizenship) items.push({ label: 'Гражданство', value: p.citizenship });
  if (p.relocation) items.push({ label: 'Переезд', value: p.relocation });
  if (Array.isArray(p.employment) && p.employment.length) items.push({ label: 'Занятость', value: p.employment.join(', ') });
  if (Array.isArray(p.schedule) && p.schedule.length) items.push({ label: 'График', value: p.schedule.join(', ') });
  return items;
}
function hhInline(d) {
  const items = hhItems(d);
  if (!items.length) return '';
  return `<div class="rs-hh">${items.map(i => `<span><b>${esc(i.label)}:</b> ${esc(i.value)}</span>`).join('')}</div>`;
}
function hhSide(d) {
  return hhItems(d).map(i => `<div class="rs-side-contact"><b>${esc(i.label)}</b>${esc(i.value)}</div>`).join('');
}

/* --- Классический --- */
function tplClassic(d) {
  const contacts = contactItems(d).map(c => `<span>${esc(c.value)}</span>`).join('');
  const photo = d.p.photo ? `<img class="rs-photo" src="${d.p.photo}" alt="">` : '';
  const expHtml = d.exp.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Опыт работы</div>
      ${d.exp.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.position || 'Должность')}</div>
              <div class="rs-entry-org">${esc(e.company || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, e.current))}</div>
          </div>
          ${dutiesList(e.duties)}
        </div>`).join('')}
    </div>` : '';
  const eduHtml = d.edu.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Образование</div>
      ${d.edu.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.school || 'Учебное заведение')}</div>
              <div class="rs-entry-org">${esc(e.specialty || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, false, true))}</div>
          </div>
        </div>`).join('')}
    </div>` : '';
  const skillsHtml = d.skills.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Навыки</div>
      <div class="rs-chips">${d.skills.map(s => `<span class="rs-chip">${esc(s)}</span>`).join('')}</div>
    </div>` : '';
  const langsHtml = d.langs.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Языки</div>
      <div class="rs-langs">${d.langs.map(l => `<span><b>${esc(l.lang)}</b>${l.level ? ' — ' + esc(l.level) : ''}</span>`).join('')}</div>
    </div>` : '';
  const aboutHtml = d.about ? `
    <div class="rs-sec">
      <div class="rs-sec-title">О себе</div>
      <div class="rs-text">${esc(d.about)}</div>
    </div>` : '';
  const extraHtml = d.extra ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Дополнительно</div>
      <div class="rs-text">${esc(d.extra)}</div>
    </div>` : '';

  return `
  <div class="resume rs-classic">
    <div class="rs-head">
      <div style="flex:1">
        <div class="rs-name">${esc(d.fio)}</div>
        <div class="rs-pos">${esc(d.p.position || 'Желаемая должность')}</div>
        <div class="rs-contacts">${contacts}</div>
        ${hhInline(d)}
      </div>
      ${photo}
    </div>
    ${aboutHtml}${expHtml}${eduHtml}${skillsHtml}${langsHtml}${extraHtml}
  </div>`;
}

/* --- Современный --- */
function tplModern(d) {
  const contacts = contactItems(d).map(c =>
    `<div class="rs-side-contact"><b>${esc(c.label)}</b>${esc(c.value)}</div>`).join('');
  const initials = (d.fio || 'Р').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
  const photo = d.p.photo
    ? `<img class="rs-side-photo" src="${d.p.photo}" alt="">`
    : `<div class="rs-side-noPHoto">${esc(initials)}</div>`;
  const expHtml = d.exp.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Опыт работы</div>
      ${d.exp.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.position || 'Должность')}</div>
              <div class="rs-entry-org">${esc(e.company || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, e.current))}</div>
          </div>
          ${dutiesList(e.duties)}
        </div>`).join('')}
    </div>` : '';
  const eduHtml = d.edu.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Образование</div>
      ${d.edu.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.school || 'Учебное заведение')}</div>
              <div class="rs-entry-org">${esc(e.specialty || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, false, true))}</div>
          </div>
        </div>`).join('')}
    </div>` : '';
  const aboutHtml = d.about ? `
    <div class="rs-sec">
      <div class="rs-sec-title">О себе</div>
      <div class="rs-text">${esc(d.about)}</div>
    </div>` : '';
  const extraHtml = d.extra ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Дополнительно</div>
      <div class="rs-text">${esc(d.extra)}</div>
    </div>` : '';

  return `
  <div class="resume rs-modern">
    <aside class="rs-side">
      ${photo}
      ${contacts ? `<div class="rs-side-title">Контакты</div>${contacts}` : ''}
      ${hhSide(d)}
      ${d.skills.length ? `<div class="rs-side-title">Навыки</div><div class="rs-chips">${d.skills.map(s => `<span class="rs-chip">${esc(s)}</span>`).join('')}</div>` : ''}
      ${d.langs.length ? `<div class="rs-side-title">Языки</div><div class="rs-langs">${d.langs.map(l => `<span><b>${esc(l.lang)}</b>${l.level ? ' — ' + esc(l.level) : ''}</span>`).join('')}</div>` : ''}
    </aside>
    <div class="rs-main">
      <div class="rs-name">${esc(d.fio)}</div>
      <div class="rs-pos">${esc(d.p.position || 'Желаемая должность')}</div>
      ${aboutHtml}${expHtml}${eduHtml}${extraHtml}
    </div>
  </div>`;
}

/* --- Минимализм --- */
function tplMinimal(d) {
  const contacts = contactItems(d).map(c => `<span>${esc(c.value)}</span>`).join('');
  const expHtml = d.exp.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Опыт работы</div>
      ${d.exp.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.position || 'Должность')}</div>
              <div class="rs-entry-org">${esc(e.company || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, e.current))}</div>
          </div>
          ${dutiesList(e.duties)}
        </div>`).join('')}
    </div>` : '';
  const eduHtml = d.edu.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Образование</div>
      ${d.edu.map(e => `
        <div class="rs-entry">
          <div class="rs-entry-top">
            <div>
              <div class="rs-entry-role">${esc(e.school || 'Учебное заведение')}</div>
              <div class="rs-entry-org">${esc(e.specialty || '')}</div>
            </div>
            <div class="rs-entry-date">${esc(period(e.start, e.end, false, true))}</div>
          </div>
        </div>`).join('')}
    </div>` : '';
  const aboutHtml = d.about ? `
    <div class="rs-sec">
      <div class="rs-sec-title">О себе</div>
      <div class="rs-text">${esc(d.about)}</div>
    </div>` : '';
  const skillsHtml = d.skills.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Навыки</div>
      <div class="rs-chips">${d.skills.map(s => `<span class="rs-chip">${esc(s)}</span>`).join('')}</div>
    </div>` : '';
  const langsHtml = d.langs.length ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Языки</div>
      <div class="rs-langs">${d.langs.map(l => `<span><b>${esc(l.lang)}</b>${l.level ? ' — ' + esc(l.level) : ''}</span>`).join('')}</div>
    </div>` : '';
  const extraHtml = d.extra ? `
    <div class="rs-sec">
      <div class="rs-sec-title">Дополнительно</div>
      <div class="rs-text">${esc(d.extra)}</div>
    </div>` : '';

  return `
  <div class="resume rs-minimal">
    <div class="rs-head">
      <div class="rs-name">${esc(d.fio)}</div>
      <div class="rs-pos">${esc(d.p.position || 'Желаемая должность')}</div>
      <div class="rs-contacts">${contacts}</div>
      ${hhInline(d)}
    </div>
    ${aboutHtml}${expHtml}${eduHtml}${skillsHtml}${langsHtml}${extraHtml}
  </div>`;
}

const TEMPLATES = { classic: tplClassic, modern: tplModern, minimal: tplMinimal };

let renderTimer = null;
let resumeHTML = '';
let shotTimer = null, shotBusy = false, shotAgain = false, shotStarted = 0;

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderPreview, 60);
}

/* Предпросмотр рендерится в картинку: в DOM нет текста резюме,
   поэтому выделить и скопировать его нельзя ни на одном устройстве. */
function paperNode() {
  const node = document.createElement('div');
  node.className = 'paper';
  node.style.cssText = 'width:794px;min-height:1122px;box-shadow:none;';
  node.innerHTML = resumeHTML;
  applyAccent(node);
  return node;
}

function renderPreview() {
  applyUITheme();
  const tpl = TEMPLATES[state.template] || tplClassic;
  resumeHTML = tpl(buildData());
  const paper = $('#paper');
  if (!paper.querySelector('img.rs-shot')) {
    paper.innerHTML = '<div class="paper-loading">Готовим предпросмотр…</div>';
  }
  /* видно, что изменения подхватились и картинка перерисовывается */
  paper.classList.add('is-stale');
  scheduleShot();
}

function scheduleShot() {
  clearTimeout(shotTimer);
  shotTimer = setTimeout(renderShot, 200);
}

async function shotWith(scale, useCORS, node) {
  const worker = html2pdf().set({
    html2canvas: { scale, useCORS, backgroundColor: '#ffffff', logging: false }
  }).from(node);
  await worker.toCanvas();
  return worker.get('canvas');
}

function setShot(canvas) {
  const paper = $('#paper');
  let img = paper.querySelector('img.rs-shot');
  if (!img) {
    paper.innerHTML = '';
    img = document.createElement('img');
    img.className = 'rs-shot';
    img.alt = 'Предпросмотр резюме';
    img.draggable = false;
    paper.appendChild(img);
  }
  img.src = canvas.toDataURL('image/jpeg', 0.96);
}

async function renderShot() {
  /* страховка: если прошлый рендер завис, не блокируем предпросмотр навсегда */
  if (shotBusy && Date.now() - shotStarted < 12000) { shotAgain = true; return; }

  if (!window.html2pdf || !resumeHTML) return;
  shotBusy = true;
  shotStarted = Date.now();
  const paper = $('#paper');
  const scroller = $('#previewScroll');
  const scrollTop = scroller.scrollTop;
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;left:0;top:0;width:794px;background:#fff;z-index:-1;';
  const node = paperNode();
  holder.appendChild(node);
  document.body.appendChild(holder);
  try {
    let canvas;
    try {
      canvas = await shotWith(window.innerWidth < 700 ? 1.6 : 2, true, node);
    } catch (first) {
      // второй заход с более простыми настройками (Safari, слабые устройства)
      console.warn('shot retry', first);
      canvas = await shotWith(1, false, node);
    }
    setShot(canvas);
    paper.classList.remove('is-stale');
    scroller.scrollTop = scrollTop;
  } catch (err) {
    console.error('shot', err);
    // Никакого текста резюме в DOM: только сообщение.
    paper.classList.remove('is-stale');
    paper.innerHTML = '<div class="paper-fail">Не удалось построить предпросмотр в этом браузере.<br>' +
      'Скачайте PDF — резюме соберётся при экспорте.</div>';
  } finally {
    holder.remove();
    shotBusy = false;
    if (shotAgain) { shotAgain = false; scheduleShot(); }
  }
}

/* Запрет выделения, копирования и правого клика по предпросмотру */
function bindCopyGuard() {
  const zone = $('#previewScroll');
  const block = e => { e.preventDefault(); return false; };
  // блокируем только то, что реально мешает: перетаскивание и выделение «картинкой».
  // контекстное меню оставляем браузеру — правый клик не должен выглядеть поломкой
  ['dragstart', 'selectstart', 'copy', 'cut'].forEach(ev =>
    zone.addEventListener(ev, block, true)
  );
  // В предпросмотре лежит картинка: если человек пытается скопировать текст,
  // объясняем, где его взять, вместо тихого отказа.
  let lastHint = 0;
  const hint = () => {
    const now = Date.now();
    if (now - lastHint < 4000) return;
    lastHint = now;
    toast('Это предпросмотр. Готовое резюме в PDF — по кнопке «Скачать готовое резюме»');
  };
  zone.addEventListener('copy', hint, true);
  zone.addEventListener('cut', hint, true);
  // Правый клик по самому листу — самый очевидный путь «Сохранить изображение как…».
  // Меню блокируем только на картинке листа; в остальном интерфейсе оно работает.
  zone.addEventListener('contextmenu', e => {
    const t = e.target;
    if (t && (t.tagName === 'IMG' || (t.closest && t.closest('#paper')))) {
      e.preventDefault();
      hint();
      return false;
    }
  }, true);
  // зона получает фокус по клику, иначе Ctrl+A/C в ней приходят с target=body
  zone.setAttribute('tabindex', '-1');
  zone.style.outline = 'none';
  zone.addEventListener('mousedown', () => { try { zone.focus({ preventScroll: true }); } catch (e) {} }, true);
  // Ctrl/Cmd+A, C, X блокируем только внутри предпросмотра:
  // в остальном интерфейсе (подсказки, тексты, поля) копирование должно работать.
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = String(e.key || '').toLowerCase();
    if (k !== 'a' && k !== 'c' && k !== 'x') return;
    const t = e.target;
    const inZone = t && t.closest && t.closest('#previewScroll');
    const sel = window.getSelection && window.getSelection();
    const selNode = sel && sel.anchorNode;
    const selInZone = selNode && (selNode.nodeType === 1 ? selNode : selNode.parentNode) &&
      (selNode.nodeType === 1 ? selNode : selNode.parentNode).closest &&
      (selNode.nodeType === 1 ? selNode : selNode.parentNode).closest('#previewScroll');
    if (!inZone && !selInZone) return;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (k === 'c') hint();
    e.preventDefault();
  }, true);

  /* Сохранить страницу (Ctrl+S) и исходный код (Ctrl+U) — тоже мимо:
     готовый документ выдаётся только кнопкой скачивания. */
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const k = String(e.key || '').toLowerCase();
    if (k !== 's' && k !== 'u') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
    toast('Готовое резюме скачивается кнопкой «Скачать готовое резюме · 99 ₽»');
  }, true);
}

/* ---------- Цветовые схемы резюме ----------
   Каждая палитра — 9 оттенков одного цвета:
   0 самый тёмный · 1 основной · 2 средний · 3 светлый бордер
   4 тёмная боковая панель · 5 светлый текст на тёмном
   6 фон плашек · 7 акцент на тёмном · 8 бордер плашек
--------------------------------------------- */
const ACCENTS = {
  green:      { name:'Изумруд',       c:['#0B3D2E','#146C4B','#1B8A5A','#DCF3E7','#0F4F3A','#E2F4EA','#EDF7F1','#8FD9B6','#CFE5D9'] },
  blue:       { name:'Синий',         c:['#0E2138','#1B4B7F','#2C6CA8','#D9E7F5','#123A63','#E2ECF8','#EDF3FB','#93BDE4','#C7DCF0'] },
  teal:       { name:'Бирюзовый',     c:['#08272F','#0F5763','#177786','#D3EDF1','#0A3C45','#DFF2F5','#EBF7F9','#85CBD6','#BFE2E8'] },
  violet:     { name:'Фиолетовый',    c:['#251137','#4E2A7D','#6D45A6','#E4D8F3','#382055','#ECE3F8','#F3EDFB','#BFA3E0','#D9C8EE'] },
  burgundy:   { name:'Бордовый',      c:['#360F16','#74202B','#9A3341','#F0D9DD','#53161F','#F8E5E8','#FAEEF0','#E39FA7','#E8C6CB'] },
  terracotta: { name:'Терракотовый',  c:['#381A0B','#8F4116','#B65322','#F4DECE','#63290F','#FAE9DC','#FCF2E9','#E9AE85','#EDD0BB'] },
  graphite:   { name:'Графит',        c:['#16191D','#343B43','#4E5863','#DFE4E8','#21262C','#E6EAEE','#F0F2F4','#A3AFBA','#C9D1D8'] },
  rose:       { name:'Розовый',       c:['#35101F','#7E2649','#A03A62','#F2D8E3','#5C1B37','#F9E4ED','#FBF0F5','#E09BB8','#E7C4D5'] }
};

function hexToHsl(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return [150, .45, .3];
  const n = parseInt(m[1], 16);
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  const l = (max + min) / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  return [h, s, l];
}
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255];
}
function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Math.min(255, Math.max(0, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
}
function hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360; s = Math.min(1, Math.max(0, s)); l = Math.min(1, Math.max(0, l));
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  let rgb = [0, 0, 0];
  if (h < 60) rgb = [c, x, 0]; else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x]; else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c]; else rgb = [c, 0, x];
  return '#' + rgb.map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}
/* из одного выбранного цвета делаем полную палитру */
function paletteFrom(hex) {
  const [h0, s0, l0] = hexToHsl(hex);
  const neutral = s0 < .06;                      // серый / белый / чёрный — без цветного оттенка
  const h = neutral ? 210 : h0;
  const s = neutral ? .05 : Math.max(.25, Math.min(.85, s0));
  // слишком бледный выбор делаем темнее, иначе акцент не читается на белом
  const l = neutral ? .30 : (l0 > .6 ? .35 : Math.max(.16, Math.min(.45, l0 || .32)));
  const sf = x => neutral ? .05 : x;             // насыщенность производных оттенков
  return [
    hslToHex(h, Math.min(.9, sf(s + .1)), Math.max(.10, l * .52)),
    hslToHex(h, sf(s), l),
    hslToHex(h, Math.min(.9, sf(s + .05)), Math.min(.55, l + .1)),
    hslToHex(h, sf(.45), .93),
    hslToHex(h, sf(s), Math.max(.12, l * .66)),
    hslToHex(h, sf(.40), .96),
    hslToHex(h, sf(.38), .975),
    hslToHex(h, sf(.50), .78),
    hslToHex(h, sf(.40), .87)
  ];
}
function accentPalette() {
  if (state.accent === 'custom') return paletteFrom(state.accentHex || '#1B8A5A');
  return (ACCENTS[state.accent] || ACCENTS.green).c;
}
function accentName() {
  if (state.accent === 'custom') return 'Свой цвет';
  return (ACCENTS[state.accent] || ACCENTS.green).name;
}
function applyAccent(node) {
  const c = accentPalette();
  for (let i = 0; i < 9; i++) node.style.setProperty('--ac' + i, c[i]);
  return node;
}

/* ---------- Тема интерфейса вслед за цветом резюме ---------- */
const UI_THEME_VARS = ['--g900','--g800','--g700','--g600','--g500','--g400','--g200','--g100','--g50',
  '--ink','--muted','--line','--ui-ink2','--ui-muted2','--ui-line2','--ui-line3','--ui-line4',
  '--ui-soft','--ui-soft2','--ui-soft3','--ui-soft4','--ui-panel','--ui-panel2','--ui-panel3',
  '--ui-canvas','--ui-field','--ui-field2','--ui-ring','--ui-tint',
  '--ui-a06','--ui-a12','--ui-a16','--ui-a45','--ui-a55','--ui-a25','--ui-a28','--ui-a30','--ui-a38','--ui-edge'];

function mixHex(a, b, t) {
  const A = hexToRgb(a), B = hexToRgb(b);
  const m = (x, y) => Math.round(x * t + y * (1 - t));
  return rgbToHex(m(A[0], B[0]), m(A[1], B[1]), m(A[2], B[2]));
}
function rgbaHex(hex, a) {
  const c = hexToRgb(hex);
  return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')';
}

/* из выбранного цвета строим шкалу для кнопок, панелей и границ */
function uiThemeVars(hex) {
  const [h0, s0, l0] = hexToHsl(hex);
  const neutral = s0 < .16;                       // графит и серые оставляем серыми
  const h = neutral ? 210 : h0;
  const s = neutral ? .05 : Math.max(.28, Math.min(.72, s0));
  const l = neutral ? .30 : (l0 > .6 ? .30 : Math.max(.20, Math.min(.36, l0 || .30)));
  const v = {
    '--g900': hslToHex(h, s, Math.max(.06, l * .42)),
    '--g800': hslToHex(h, s, Math.max(.10, l * .62)),
    '--g700': hslToHex(h, s, Math.max(.16, l - .02)),
    '--g600': hslToHex(h, s, Math.min(.52, l + .03)),
    '--g500': hslToHex(h, s, Math.min(.55, l + .09)),
    '--g400': hslToHex(h, Math.min(.9, s + .06), Math.min(.64, l + .20)),
    '--g200': hslToHex(h, Math.max(.12, s - .10), .84),
    '--g100': hslToHex(h, Math.max(.10, s - .18), .92),
    '--g50':  hslToHex(h, Math.max(.08, s * .60), .965),
    '--ink':  hslToHex(h, Math.min(.35, s * .50), .12),
    '--muted': hslToHex(h, Math.min(.14, s * .25), .42),
    '--line': hslToHex(h, Math.min(.22, s * .35), .89)
  };
  v['--ui-ink2']   = mixHex(v['--ink'], v['--muted'], .70);
  v['--ui-muted2'] = mixHex(v['--muted'], '#FFFFFF', .55);
  v['--ui-line2']  = v['--line'];
  v['--ui-line3']  = mixHex(v['--line'], v['--g200'], .70);
  v['--ui-line4']  = mixHex(v['--line'], '#FFFFFF', .55);
  v['--ui-soft']   = mixHex(v['--g50'], v['--line'], .55);
  v['--ui-soft2']  = mixHex(v['--g50'], '#FFFFFF', .75);
  v['--ui-soft3']  = mixHex(v['--g50'], v['--line'], .50);
  v['--ui-soft4']  = mixHex(v['--g50'], v['--line'], .85);
  v['--ui-panel']  = mixHex(v['--g50'], '#FFFFFF', .65);
  v['--ui-panel2'] = mixHex(v['--g50'], '#FFFFFF', .50);
  v['--ui-panel3'] = mixHex(v['--g50'], '#FFFFFF', .30);
  v['--ui-canvas'] = mixHex(v['--g50'], v['--line'], .30);
  v['--ui-field']  = mixHex(v['--g50'], '#FFFFFF', .20);
  v['--ui-field2'] = mixHex(v['--g50'], '#FFFFFF', .60);
  v['--ui-ring']   = rgbaHex(v['--g400'], .15);
  v['--ui-tint']   = rgbaHex(v['--g900'], .06);
  v['--ui-a06']    = rgbaHex(v['--g900'], .06);
  v['--ui-a12']    = rgbaHex(v['--g900'], .12);
  v['--ui-a16']    = rgbaHex(v['--g900'], .16);
  v['--ui-a55']    = rgbaHex(v['--g900'], .55);
  v['--ui-a25']    = rgbaHex(v['--g600'], .25);
  v['--ui-a28']    = rgbaHex(v['--g600'], .28);
  v['--ui-a30']    = rgbaHex(v['--g600'], .30);
  v['--ui-a38']    = rgbaHex(v['--g600'], .38);
  v['--ui-a45']    = rgbaHex(v['--g600'], .45);
  v['--ui-edge']   = rgbaHex(v['--g500'], .45);
  return v;
}
let _uiThemeKey = null;
function applyUITheme() {
  const key = state.accent + '|' + (state.accent === 'custom' ? state.accentHex : '');
  if (key === _uiThemeKey) return;
  _uiThemeKey = key;
  const root = document.documentElement;
  if (state.accent === 'green') {                 // фирменная зелёная — родные значения из style.css
    UI_THEME_VARS.forEach(v => root.style.removeProperty(v));
    return;
  }
  const base = state.accent === 'custom' ? (state.accentHex || '#1B8A5A')
                                         : (ACCENTS[state.accent] || ACCENTS.green).c[1];
  const vars = uiThemeVars(base);
  Object.keys(vars).forEach(k => root.style.setProperty(k, vars[k]));
}

function bindTemplateSwitch() {
  $$('.tpl-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tpl === state.template);
    btn.addEventListener('click', () => {
      state.template = btn.dataset.tpl;
      $$('.tpl-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderPreview(); saveState();
    });
  });
}

function bindAccentSwitch() {
  const box = $('#accentSwitch');
  if (!box) return;
  const keys = Object.keys(ACCENTS);
  box.innerHTML = keys.map(k => {
    const a = ACCENTS[k];
    return '<button type="button" class="accent-btn" data-accent="' + k + '" title="' + a.name + '" aria-label="' + a.name + '">' +
      '<span style="background:' + a.c[2] + '"></span></button>';
  }).join('') +
    '<label class="accent-btn accent-btn--custom" title="Свой цвет" aria-label="Свой цвет">' +
    '<input type="color" id="accentColor" value="' + (state.accentHex || '#1B8A5A') + '">' +
    '<span aria-hidden="true">🎨</span></label>';

  const sync = () => {
    $$('.accent-btn', box).forEach(b => {
      b.classList.toggle('active', !b.classList.contains('accent-btn--custom') && b.dataset.accent === state.accent);
    });
    const custom = $('.accent-btn--custom', box);
    if (custom) custom.classList.toggle('active', state.accent === 'custom');
  };

  box.addEventListener('click', e => {
    const b = e.target.closest('.accent-btn');
    if (!b || b.classList.contains('accent-btn--custom')) return;
    state.accent = b.dataset.accent;
    sync(); renderPreview(); saveState();
    toast('Цвет резюме: ' + accentName());
  });

  const picker = $('#accentColor');
  if (picker) {
    picker.addEventListener('input', () => {
      state.accent = 'custom';
      state.accentHex = picker.value.toUpperCase();
      sync(); renderPreview(); saveState();
    });
    picker.addEventListener('change', () => toast('Цвет резюме: ' + state.accentHex));
  }
  sync();
}

/* ---------- Зум ---------- */
let zoom = 0.85;
function applyZoom() {
  $('#paperWrap').style.setProperty('--zoom', zoom);
  $('#zoomLabel').textContent = Math.round(zoom * 100) + '%';
}
function bindZoom() {
  $('#zoomIn').addEventListener('click', () => { zoom = Math.min(1.4, +(zoom + 0.1).toFixed(2)); applyZoom(); });
  $('#zoomOut').addEventListener('click', () => { zoom = Math.max(0.35, +(zoom - 0.1).toFixed(2)); applyZoom(); });
  fitZoom();
  window.addEventListener('resize', fitZoom);
}
function fitZoom() {
  const pane = $('#previewScroll');
  if (!pane || !pane.clientWidth) return;
  const avail = pane.clientWidth - 56;
  zoom = Math.max(0.35, Math.min(1, +(avail / 794).toFixed(2)));
  applyZoom();
}

/* ---------- Мобильные вкладки ---------- */
function bindMobileTabs() {
  $$('.mtab').forEach(tab => tab.addEventListener('click', () => {
    $$('.mtab').forEach(t => t.classList.toggle('active', t === tab));
    const isForm = tab.dataset.pane === 'form';
    $('#formPane').classList.toggle('mobile-hide', !isForm);
    $('#previewPane').classList.toggle('mobile-show', !isForm);
    if (!isForm) setTimeout(fitZoom, 50);
  }));
}

/* =========================================================
   СКАЧИВАНИЕ PDF
   ========================================================= */
function validate() {
  const p = state.personal;
  const missing = [];
  if (!p.lastName.trim()) missing.push('фамилию');
  if (!p.firstName.trim()) missing.push('имя');
  if (!p.phone.trim()) missing.push('телефон');
  if (!p.email.trim()) missing.push('email');
  if (missing.length) {
    toast('Заполните: ' + missing.join(', '), true);
    return false;
  }
  return true;
}

async function generatePDF() {
  if (!validate()) return;
  // гарантируем свежую разметку, даже если ввод был мгновение назад
  resumeHTML = (TEMPLATES[state.template] || tplClassic)(buildData());
  const btn = $('#downloadBtn');
  const oldText = btn.textContent;
  btn.textContent = 'Готовим PDF…';
  btn.disabled = true;

  // клон в полном размере из исходной HTML-разметки (в #paper лежит картинка).
  // Важно: держим его в точке 0,0 (за фоном),
  // иначе html2canvas рендерит со сдвигом и обрезает левую часть.
  const clone = paperNode();
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;left:0;top:0;width:794px;background:#fff;z-index:-1;';
  holder.appendChild(clone);
  document.body.appendChild(holder);

  const fio = [state.personal.lastName, state.personal.firstName].filter(Boolean).join('_') || 'resume';
  const filename = `Резюме_${fio.replace(/\s+/g, '_')}.pdf`;

  try {
    // рендерим в canvas через html2pdf worker
    const worker = html2pdf().set({
      image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 3, useCORS: true, backgroundColor: '#ffffff', logging: false },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true }
    }).from(clone);
    await worker.toCanvas();
    const canvas = await worker.get('canvas');

    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
    const pw = pdf.internal.pageSize.getWidth();   // 210 мм
    const ph = pdf.internal.pageSize.getHeight();  // 297 мм
    const imgW = pw;
    const imgH = canvas.height * pw / canvas.width;
    const pxPerPage = Math.round(canvas.width * ph / pw);

    if (imgH <= ph + 0.3) {
      // одна страница — вписываем целиком
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, imgW, imgH, undefined, 'FAST');
    } else {
      // контент длиннее листа — режем на страницы
      let y = 0, page = 0;
      while (y < canvas.height) {
        const h = Math.min(pxPerPage, canvas.height - y);
        const cut = document.createElement('canvas');
        cut.width = canvas.width;
        cut.height = h;
        cut.getContext('2d').drawImage(canvas, 0, y, canvas.width, h, 0, 0, canvas.width, h);
        if (page > 0) pdf.addPage();
        pdf.addImage(cut.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, imgW, h * pw / canvas.width, undefined, 'FAST');
        y += h; page++;
      }
    }
    pdf.save(filename);
    ymGoal('pdf_download', { template: state.template || '' });
    toast('PDF готов — проверьте загрузки');
  } catch (err) {
    console.error(err);
    toast('Не удалось создать PDF. Попробуйте ещё раз.', true);
  } finally {
    holder.remove();
    btn.textContent = oldText;
    btn.disabled = false;
  }
}

/* ---------- Оплата ---------- */
function payEndpoint(path) {
  const base = (window.RESUMIO_PAY && window.RESUMIO_PAY.base) || '';
  return String(base).replace(/\/+$/, '') + path;
}

function payError(message) {
  const err = new Error(message);
  err.userMessage = message;
  return err;
}

/* POST /pay/create → {mode:'live', pay_url, order_id} | {mode:'test', reason} */
async function createPayment(email) {
  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = setTimeout(() => { if (ctrl) ctrl.abort(); }, PAY_TIMEOUT);
  let res;
  try {
    res = await fetch(payEndpoint('/pay/create'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(email ? { email } : {}),
      signal: ctrl ? ctrl.signal : undefined
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      throw payError('Платёжный сервер не ответил за 12 секунд. Попробуйте ещё раз.');
    }
    throw payError('Нет связи с платёжным сервером. Проверьте интернет и попробуйте ещё раз.');
  }
  clearTimeout(timer);

  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }

  if (!res.ok) {
    if (res.status === 429) throw payError('Слишком много попыток оплаты. Подождите минуту и попробуйте снова.');
    if (res.status === 400) throw payError('Платёжный сервер не принял данные. Проверьте email и попробуйте ещё раз.');
    const serverMsg = (data && typeof data.error === 'string' && data.error.trim()) || '';
    if (res.status >= 500) throw payError('Платёжный сервер временно недоступен. Попробуйте ещё раз через минуту.');
    if (serverMsg) throw payError('Не удалось начать оплату: ' + serverMsg);
    throw payError('Не удалось начать оплату (код ' + res.status + '). Попробуйте ещё раз через минуту.');
  }
  if (!data || typeof data !== 'object') {
    throw payError('Платёжный сервер вернул неожиданный ответ. Попробуйте ещё раз.');
  }
  return data;
}

function bindPayment() {
  const modal = $('#payModal');
  let lastFocused = null;
  const open = (src) => {
    /* подсказки автодополнения не должны висеть поверх затемнения */
    document.querySelectorAll('.ac-pop').forEach(el => { el.hidden = true; el.innerHTML = ''; el.style.display = ''; });
    document.querySelectorAll('.hint-pop').forEach(el => el.remove());
    lastFocused = src || document.activeElement;
    if (lastFocused && lastFocused.blur) lastFocused.blur();
    modal.classList.add('show');
    ymGoal('paywall_open');
  };
  const close = () => {
    modal.classList.remove('show');
    if (lastFocused && lastFocused.focus) lastFocused.focus();
    lastFocused = null;
  };
  paywallOpen = open;

  const startDownload = (e) => {
    if (hasAccess()) { generatePDF(); return; }
    open(e && e.currentTarget);
  };
  $('#downloadBtn').addEventListener('click', startDownload);
  $('#downloadBtn2').addEventListener('click', startDownload);
  $('#modalClose').addEventListener('click', close);
  $('#payLater').addEventListener('click', close);
  modal.addEventListener('click', e => { if (e.target === modal) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.classList.contains('show')) close(); });

  const consent = $('#pdConsent');
  const payBtn = $('#payBtn');
  const payNote = $('#payNote');
  const payBtnLabel = payBtn.textContent.trim() || 'Оплатить 99 ₽';
  let payBusy = false;

  /* предупреждение о тестовом режиме честно показываем только в 'test' */
  if (payNote) payNote.hidden = PAYMENT.mode !== 'test';

  const syncPay = () => {
    if (payBusy) return;
    payBtn.disabled = !(consent && consent.checked);
  };
  if (consent) {
    consent.addEventListener('change', syncPay);
    syncPay();
  }

  const setPayBusy = (busy, label) => {
    payBusy = busy;
    payBtn.classList.toggle('is-loading', busy);
    if (busy) {
      payBtn.textContent = label || 'Создаём платёж…';
      payBtn.disabled = true;
    } else {
      payBtn.textContent = payBtnLabel;
      payBtn.disabled = !(consent && consent.checked);
    }
  };

  payBtn.addEventListener('click', async () => {
    if (payBusy) return;
    if (!consent || !consent.checked) {
      toast('Отметьте согласие на обработку персональных данных');
      return;
    }
    // Фиксируем факт согласия (дата и редакция документа) — доказательство для оператора ПДн
    try {
      localStorage.setItem('rezumeio_consent_v1', JSON.stringify({
        at: new Date().toISOString(),
        doc: 'consent-2026-11-29'
      }));
    } catch (e) {}

    if (PAYMENT.mode !== 'live') {
      // Тестовый режим
      grantAccess();
      close();
      toast('Тестовый режим: оплата не подключена, скачиваем бесплатно');
      setTimeout(generatePDF, 300);
      return;
    }

    // Боевой режим: создаём платёж на бэкенде и уходим на страницу оплаты
    setPayBusy(true);
    try {
      const emailField = $('#email');
      const email = emailField ? String(emailField.value || '').trim() : '';
      const data = await createPayment(email);

      if (data.mode === 'live' && data.pay_url) {
        try {
          if (data.order_id) localStorage.setItem(ORDER_KEY, String(data.order_id));
        } catch (e) {}
        payBtn.textContent = 'Переходим к оплате…';
        window.location.href = data.pay_url;
        return;
      }

      if (data.mode === 'test') {
        // Сервер без ключей платёжного провайдера: бесплатный доступ на проде не выдаём
        throw payError('Оплата временно недоступна. Попробуйте позже или напишите на support@rezumio.ru.');
      }

      throw payError('Платёжный сервер вернул неизвестный ответ. Попробуйте позже.');
    } catch (err) {
      setPayBusy(false);
      toast((err && err.userMessage) || 'Не удалось начать оплату. Попробуйте ещё раз.', true);
    }
  });
}

/* ---------- Инициализация ---------- */
document.addEventListener('DOMContentLoaded', () => {
  loadState();
  bindPersonalFields();
  bindHhFields();
  bindPhoto();
  renderExperience();
  renderEducation();
  renderSkills();
  renderLanguages();
  bindTemplateSwitch();
  bindAccentSwitch();
  bindZoom();
  bindMobileTabs();
  bindPayment();
  bindCopyGuard();
  setupCropperEvents();
  syncWatermark();
  syncDownloadUI();
  checkPendingOrder(false);
  renderPreview();

  const docx1 = $('#docxBtn');
  if (docx1) docx1.addEventListener('click', downloadDOCX);
  const docx2 = $('#docxBtn2');
  if (docx2) docx2.addEventListener('click', downloadDOCX);

  $('#addExp').addEventListener('click', () => {
    state.experience.push({ company:'', position:'', start:'', end:'', current:false, duties:'' });
    renderExperience(); saveState();
    const items = $$('.exp-item');
    items[items.length - 1]?.scrollIntoView({ behavior:'smooth', block:'center' });
  });
  $('#addEdu').addEventListener('click', () => {
    state.education.push({ school:'', specialty:'', start:'', end:'' });
    renderEducation(); saveState();
  });
  $('#addLang').addEventListener('click', () => {
    state.languages.push({ lang:'', level:'' });
    renderLanguages(); saveState();
  });
  $('#addSkill').addEventListener('click', addSkillFromInput);
  $('#skillInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); addSkillFromInput(); }
  });
});
