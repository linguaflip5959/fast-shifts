/* ============================================================
   БЫСТРЫЕ СМЕНЫ — Service Worker v19
   Стратегии:
   - navigation (index.html) и jobs.json — network-first: обновления
     гео и каталога доезжают до пользователей, офлайн — из кэша.
   - Своя статика — cache-first с версионированным именем кэша
     (бамп CACHE_NAME при изменении style.css/script.js/index.html).
   - Шрифты CDN — cache-first, работают офлайн.
   - Активация: старые версии кэша удаляются, клиенты перехватываются.
   Changelog:
   v19: рубрики занятости разделены на три таба — «Подработка», «Вахта»,
        «Постоянная» (раньше вахта смешивалась с постоянной в одной
        ленте); счётчики офферов на табах по текущему городу; цветной
        бейдж «Вахта» — акцент Pumpkin Orange #B85C2E (Forest-Osen).
   v18: аудит — IP-геолокация переводит английские названия городов
        geojs в русские (словарь EN_CITY_TO_RU, каталог совпадает с
        городами офферов); selectedCity обёрнут в try/catch (приватный
        режим Safari); дедуп бейджей («Удалённо») и разметки списка
        городов (cityItemHTML); вставка города в сортированную позицию;
        theme_color манифеста = дефолтная светлая тема.
   v17: гео-пайплайн Магнита — каталог развёрнут на все города таблицы
        рекламодателя (365 городов, per-city ставки и лимиты мест из
        scripts/update-geo.mjs); слоты ≤ 15 — бейдж «мест почти нет» и
        конец ленты; снапшот magnit.json; модалка обратной связи удалена
        (отменена по ТЗ — «фары без обратной связи»); Ozon-склад —
        постоянная работа (ТК РФ, 2/2), не выдаётся за подработку.
   v16: перебой кэша после двухэтапного деплоя v15 — script.js и
        каталог доехали позже index.html/sw.js; клиенты «смешанного»
        окна со старым script.js получают свежий UI.
   v15: флаг active в офферах — мгновенное вкл/выкл карточек правкой
        jobs.json (SW-кэш бампать не нужно, каталог network-first).
        Отключены по письму Workle: Яндекс.Смены и Мойщик окон (Qlean).
   v14: каталог jobs.json переведён на схему «офферы + per-city
        overrides»; удалены офферы МТС и Т-Банк; белый список городов
        (поле cities) — оффер не показывается в городах вне списка.
        Navigation переведён на network-first.
   ============================================================ */

const CACHE_NAME = 'fast-shifts-v19';

const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './script.js',
  './manifest.json',
  './icon192.png',
  './icon512.png'
];

// Установка: кэшируем основные файлы (allSettled — не падаем, если чего-то нет)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(CORE_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

// Активация: подчищаем старые версии кэша и сразу перехватываем управление
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// Сначала сеть, офлайн — последняя копия из кэша
function networkFirst(request, fallbackUrls){
  return fetch(request)
    .then((res) => {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
      return res;
    })
    .catch(() => {
      // Основной URL, затем запасные варианты (навигация может быть без слэша)
      const tries = [request].concat(fallbackUrls || []);
      return caches.match(tries[0]).then((hit) => hit ||
        (fallbackUrls && fallbackUrls.length
          ? caches.match(fallbackUrls[0])
          : undefined)
      ).then((hit) => hit || Response.error());
    });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Каталог — всегда свежий из сети: обновления гео/офферов доезжают сразу
  if (url.pathname.endsWith('/jobs.json')) {
    event.respondWith(networkFirst(req));
    return;
  }

  // Навигация (само приложение) — network-first: обновления UI не застревают в кэше
  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, ['./', './index.html']));
    return;
  }

  // Шрифты с CDN — кэшируем при первой загрузке, дальше работают офлайн
  if (url.origin === 'https://cdn.jsdelivr.net') {
    event.respondWith(
      caches.match(req).then((cached) =>
        cached || fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return res;
        })
      )
    );
    return;
  }

  // Свои файлы — сначала кэш (мгновенный старт), потом сеть
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req))
    );
  }
});
