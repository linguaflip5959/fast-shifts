/* ============================================================
   БЫСТРЫЕ СМЕНЫ — логика приложения
   Каталог: jobs.json v2 — офферы (шаблон + per-city overrides),
   разворачиваются по выбранному городу. Overrides несут ставки
   (pay_day/pay_month/pay_ebike/pay_bike) и лимит мест (slots)
   из таблицы рекламодателя (обновляет scripts/update-geo.mjs).
   ============================================================ */

// --- Регистрация Service Worker для PWA ---
// Относительный путь: работает и на GitHub Pages (/fast-shifts/), и на локальном сервере
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('./sw.js')
    .catch(err => console.log('SW registration failed:', err));
}

// --- Отключение серой вспышки при тапе (Android) ---
// Свойство нестандартное: задаём только в браузерах с реальной поддержкой,
// чтобы Firefox не сыпал в консоль «Некорректное имя свойства» из CSS-файла.
if (window.CSS && CSS.supports('-webkit-tap-highlight-color', 'transparent')) {
  document.documentElement.style.setProperty('-webkit-tap-highlight-color', 'transparent');
}

/* ============================================================
   ЯНДЕКС.МЕТРИКА
   ID счётчика задаётся константой FS_METRIKA_ID в index.html
   (0 = счётчик не подключён, цели молча пропускаются — ошибок в консоли нет).
   ============================================================ */
const METRIKA_ID = Number(window.FS_METRIKA_ID || 0);
(function initMetrika(){
  if (!METRIKA_ID) return;
  /* Код вставки Яндекс.Метрики (официальный сниппет) */
  (function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};
    m[i].l=1*new Date();
    for (var j = 0; j < document.scripts.length; j++){if (document.scripts[j].src === r){return;}}
    k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a)
  })(window, document, "script", "https://mc.yandex.ru/metrika/tag.js", "ym");
  ym(METRIKA_ID, "init", { clickmap:true, trackLinks:true, accurateTrackBounce:true, webvisor:false });
})();
function trackGoal(name, params){
  if (METRIKA_ID && typeof window.ym === 'function'){
    try { window.ym(METRIKA_ID, 'reachGoal', name, params || {}); } catch(e){ /* Метрика недоступна — не ломаем UX */ }
  }
}

// --- Тема (Dark / Light) ---
const THEME_KEY = 'fs-theme';
function applyTheme(theme){
  document.documentElement.dataset.theme = theme;
  const meta = document.getElementById('meta-theme');
  if (meta) meta.content = (theme === 'light') ? '#F7F5F0' : '#0D182A';
  try { localStorage.setItem(THEME_KEY, theme); } catch(e){}
}
document.getElementById('theme-toggle').addEventListener('click', function(){
  const cur = document.documentElement.dataset.theme || 'light';
  const next = (cur === 'light') ? 'dark' : 'light';
  applyTheme(next);
});
// Синхронизируем тему между открытыми вкладками
window.addEventListener('storage', function(e){
  if (e.key === THEME_KEY && e.newValue) applyTheme(e.newValue);
});

// --- SVG-иконки ---
const ICON = {
  pin:    '<svg viewBox="0 0 24 24"><path d="M12 2C8.1 2 5 5.1 5 9c0 5.2 7 13 7 13s7-7.8 7-13c0-3.9-3.1-7-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>',
  clock:  '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.1.8-1.3-4.5-2.7V7z"/></svg>',
  check:  '<svg viewBox="0 0 24 24"><path d="M12 1 3 5v6c0 5.5 3.8 10.7 9 12 5.2-1.3 9-6.5 9-12V5l-9-4zm-2 16-4-4 1.4-1.4L10 14.2l6.6-6.6L18 9l-8 8z"/></svg>',
  arrow:  '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M17 7H8m9 0v9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  search: '<svg viewBox="0 0 24 24"><path d="M15.5 14h-.8l-.3-.3a6.5 6.5 0 1 0-.7.7l.3.3v.8l5 5 1.5-1.5-5-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z"/></svg>',
  star:   '<svg viewBox="0 0 24 24"><path d="M12 17.3 6.2 20.3l1.1-6.4-4.7-4.5 6.5-.9L12 2.6l2.9 5.8 6.5.9-4.7 4.5 1.1 6.4z"/></svg>'
};

/* ============================================================
   ДАННЫЕ
   offersData — сырые офферы из jobs.json (v2);
   jobsData   — офферы, развёрнутые для текущего города.
   ============================================================ */
let offersData = [];
let jobsData = [];
let cities = [];
let currentCity = "Казань";     // дефолт, пока город не выбран/не определён
let currentFilter = "all";      // чип: all | type | fav
let currentGroup = "gig";       // gig (подработка) | vahta (вахта) | permanent (постоянная)
let searchQuery = "";
let sortMode = "default";       // default | income | new
let jobsLoadFailed = false;
let userPickedCity = false;     // пользователь успел поменять город до окончания IP-определения

const FAV_KEY = 'fs-fav';
let favorites = new Set();
try { favorites = new Set(JSON.parse(localStorage.getItem(FAV_KEY)) || []); } catch(e){}

// Порог «мест почти нет» из таблицы рекламодателя (слоты ≤ 15 — город протух)
const LOW_SLOTS = 15;
const LOW_BADGE = 'мест почти нет';
const VAHTA_BADGE = 'Вахта';     // цветной бейдж рубрики (акцент Pumpkin Orange в style.css)

const TYPE_LABELS = {
  courier: "Курьеры", warehouse: "Склады", loader: "Грузчики", kitchen: "Кухня",
  promo: "Промо", retail: "Торговля", call_center: "Колл-центр", other: "Уборка и разное"
};
const KIND_LABELS = { gig: "Подработка", permanent: "Постоянная", vahta: "Вахта", remote: "Удалённо" };

// Предложный падеж для шаблонов описаний ({city_in}).
// Незнакомый город — безопасная форма «в городе X».
const CITY_IN = {
  "Москва": "в Москве", "Санкт-Петербург": "в Санкт-Петербурге", "Казань": "в Казани",
  "Екатеринбург": "в Екатеринбурге", "Нижний Новгород": "в Нижнем Новгороде",
  "Самара": "в Самаре", "Новосибирск": "в Новосибирске", "Ростов-на-Дону": "в Ростове-на-Дону",
  "Краснодар": "в Краснодаре", "Волгоград": "в Волгограде", "Воронеж": "в Воронеже",
  "Пермь": "в Перми", "Уфа": "в Уфе", "Челябинск": "в Челябинске", "Тюмень": "в Тюмени",
  "Омск": "в Омске", "Калуга": "в Калуге", "Набережные Челны": "в Набережных Челнах",
  "Красногорск": "в Красногорске", "Домодедово": "в Домодедово"
};
function cityIn(city){
  return CITY_IN[city] || ("в городе " + city);
}

// --- Партнёрская ссылка Яндекс Дистрибуции: Яндекс Браузер ---
// Показывается в модалке вакансии строкой «Ссылки проверены в Яндекс Браузере».
// Слово «Яндекс Браузере» — партнёрская ссылка; рядом обязательна пометка «Реклама»
// и erid-токен креатива (маркировка по ФЗ «О рекламе», ст. 18.1).
const BROWSER_AD_ERID = '5jtCeReNx12oak2tUyNEwv6';
const BROWSER_AD_URL = 'https://redirect.appmetrica.yandex.com/serve/606560040802878424?partner_id=831050&appmetrica_js_redirect=0&clid=15546215&banerid=1315546216&full=0&erid=' + BROWSER_AD_ERID;

// --- Утилиты ---
function escapeHtml(str){
  return String(str ?? "").replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
}
function plural(n, forms){
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return forms[0];
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
  return forms[2];
}
// Числовая оценка дохода из строки оплаты (максимум из встреченных чисел) — для сортировки
function payToNum(pay){
  const nums = String(pay || "").match(/\d[\d\s\u00a0]*/g);
  if (!nums) return 0;
  return Math.max.apply(null, nums.map(s => parseInt(s.replace(/[\s\u00a0]/g, ""), 10) || 0));
}
let toastTimer = null;
function showToast(msg){
  const toast = document.getElementById('toast');
  document.getElementById('toast-text').textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

/* ============================================================
   ЗАГРУЗКА И РАЗВЁРТЫВАНИЕ КАТАЛОГА
   ============================================================ */

// Защита от «хвостовых пробелов в ключах» (stray-пробел никогда не обнулит каталог)
function normalizeKeys(obj){
  const out = {};
  Object.keys(obj || {}).forEach(k => { out[String(k).trim()] = obj[k]; });
  return out;
}

// Совместимость: если из кэша SW прилетел старый jobs.json (v1, плоские карточки) —
// разворачиваем его в офферы на лету, офлайн-пользователь не теряет каталог.
function cardToOffer(j){
  const o = normalizeKeys(j);
  const kind = /вахт/i.test(o.title || "") ? "vahta"
    : /(2\/2|5\/2|3\/2)/.test(o.schedule || "") ? "permanent"
    : "gig";
  return {
    id: String(o.id), title: o.title, source: o.source, type: o.type, kind: kind,
    geo: (o.city === "Россия") ? "russia" : "cities",
    cities: (o.city === "Россия") ? undefined : [o.city],
    pay: o.pay, payNum: payToNum(o.pay),
    schedule: o.schedule, experience: o.experience, date: o.date, url: o.url,
    cta: o.cta, description: o.description
  };
}

async function loadJobs(){
  try{
    const response = await fetch("jobs.json", { cache: "no-cache" });
    if (!response.ok) throw new Error("Network response was not ok");
    const data = await response.json();
    if (data && Array.isArray(data.offers) && data.offers.length > 0){
      // Быстрое вкл/выкл карточек: "active": false в jobs.json убирает оффер
      // из каталога целиком (лента, чипы, поиск, избранное). Данные оффера
      // не удаляются — обратное включение одной правкой в jobs.json.
      const all = data.offers.map(normalizeKeys);
      offersData = all.filter(o => o.active !== false);
      if (all.length > offersData.length){
        console.log("⏸ Отключённые офферы (active:false):", all.length - offersData.length);
      }
    } else if (data && Array.isArray(data.jobs) && data.jobs.length > 0){
      offersData = data.jobs.map(cardToOffer);
    } else {
      throw new Error("jobs.json пуст");
    }
    console.log("✅ Загружено офферов:", offersData.length);
  } catch (error){
    console.log("⚠️ Не удалось загрузить jobs.json:", error.message);
    jobsLoadFailed = true;
    return false;
  }

  // Список городов собирается из каталога: только города, где реально есть офферы.
  // Служебного «Россия» в списке нет — глобальные офферы видны везде.
  const citySet = new Set();
  offersData.forEach(o => {
    if (o.geo === "cities" && Array.isArray(o.cities)) o.cities.forEach(c => citySet.add(c));
  });
  cities = Array.from(citySet).sort((a,b) => a.localeCompare(b, 'ru'));
  ensureCityInList(currentCity);
  jobsLoadFailed = false;
  return true;
}

function ensureCityInList(city){
  if (!city || cities.includes(city)) return;
  // Вставляем в сортированную позицию (localeCompare 'ru', как при загрузке),
  // а не в конец — список городов не «разъезжается» после IP-определения.
  const i = cities.findIndex(c => c.localeCompare(city, 'ru') > 0);
  if (i === -1) cities.push(city); else cities.splice(i, 0, city);
}

// Разворачивание оффера для конкретного города: per-city overrides + подстановка шаблона
function expandOffer(o, city){
  const ov = (o.overrides && o.overrides[city]) || {};
  const vars = Object.assign({}, o.vars, ov.vars);
  const pay = ov.pay || o.pay;
  const fill = (s) => String(s).replace(/\{(\w+)\}/g, (m, k) => {
    if (k === "city_in") return cityIn(city);
    if (k === "city") return city;
    if (k === "pay") return pay;
    return (vars[k] !== undefined) ? vars[k] : m;
  });
  return {
    id: o.id, title: o.title, source: o.source, type: o.type, kind: o.kind,
    geo: o.geo, city: city,
    pay: fill(pay), payNum: ov.payNum || o.payNum || payToNum(fill(pay)),
    slots: (ov.slots === undefined) ? null : ov.slots,   // лимит мест из таблицы рекламодателя
    limitNote: ov.limit || null,
    schedule: o.schedule, experience: o.experience, date: o.date, url: o.url,
    cta: o.cta, description: fill(ov.description || o.description)
  };
}

// Белый список городов (P1): оффер с geo="cities" показываем только в его городах
function visibleOffers(city){
  return offersData.filter(o => o.geo !== "cities" || (Array.isArray(o.cities) && o.cities.includes(city)));
}

// Пересобрать развёрнутый каталог под текущий город и перерисовать ленту
function refreshJobs(){
  jobsData = visibleOffers(currentCity).map(o => expandOffer(o, currentCity));
  updateGroupCounts();
  buildChips();
  renderJobs();
}

// Повторная загрузка (кнопка на экране ошибки)
async function retryLoadJobs(){
  showToast('Загружаем вакансии…');
  jobsLoadFailed = false;
  await loadJobs();
  refreshJobs();
}

/* ============================================================
   МОДАЛЬНЫЕ ОКНА: единое управление + focus-trap + возврат фокуса
   ============================================================ */
let lastFocused = null;
function openModal(el, focusEl){
  lastFocused = document.activeElement;
  el.classList.add('active');
  document.body.style.overflow = 'hidden';
  const target = focusEl || el.querySelector('button, [href], input, select');
  if (target) target.focus();
}
function closeModal(el){
  el.classList.remove('active');
  if (!document.querySelector('.modal.active')) document.body.style.overflow = '';
  if (lastFocused && lastFocused.focus){ try { lastFocused.focus(); } catch(e){} }
  lastFocused = null;
}
function closeAnyModal(){
  document.querySelectorAll('.modal.active').forEach(closeModal);
}

/* ============================================================
   ИНИЦИАЛИЗАЦИЯ
   ============================================================ */
async function init(){
  await loadJobs();
  bindStaticEvents();

  let savedCity = null;
  try { savedCity = localStorage.getItem('selectedCity'); } catch(e){ /* приватный режим Safari */ }
  if (savedCity){
    currentCity = savedCity;
    ensureCityInList(savedCity);
  }
  updateCityUI();
  if (!savedCity){
    // Рендер уже произошёл с дефолтом — IP-определение ничего не блокирует
    detectCityByIP();
  }
}
if (document.readyState === 'loading'){
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

function updateCityUI(){
  document.getElementById("current-city").textContent = currentCity;
  document.getElementById("city-confirm").classList.remove("visible");
  refreshJobs();
}

// --- Геолокация по IP: не блокирует рендер, 4 cек на ответ, дефолт Казань ---
// get.geojs.io возвращает названия городов латиницей ("Kazan", "Moscow") —
// без словаря определённый город никогда не совпадает с русским каталогом:
// пользователь видел бы «вы из Kazan» и только общероссийские офферы.
// Словарь покрывает крупные города, реально присутствующие в каталоге;
// незнакомое название проходит как есть (прежнее поведение).
const EN_CITY_TO_RU = {
  "Moscow": "Москва", "Saint Petersburg": "Санкт-Петербург", "Novosibirsk": "Новосибирск",
  "Yekaterinburg": "Екатеринбург", "Kazan": "Казань", "Nizhny Novgorod": "Нижний Новгород",
  "Chelyabinsk": "Челябинск", "Samara": "Самара", "Omsk": "Омск", "Rostov-on-Don": "Ростов-на-Дону",
  "Ufa": "Уфа", "Krasnoyarsk": "Красноярск", "Voronezh": "Воронеж", "Perm": "Пермь",
  "Volgograd": "Волгоград", "Krasnodar": "Краснодар", "Saratov": "Саратов", "Tyumen": "Тюмень",
  "Tolyatti": "Тольятти", "Izhevsk": "Ижевск", "Barnaul": "Барнаул", "Ulyanovsk": "Ульяновск",
  "Irkutsk": "Иркутск", "Khabarovsk": "Хабаровск", "Yaroslavl": "Ярославль",
  "Vladivostok": "Владивосток", "Makhachkala": "Махачкала", "Tomsk": "Томск",
  "Orenburg": "Оренбург", "Kemerovo": "Кемерово", "Ryazan": "Рязань", "Astrakhan": "Астрахань",
  "Naberezhnye Chelny": "Набережные Челны", "Penza": "Пенза", "Lipetsk": "Липецк",
  "Kirov": "Киров", "Cheboksary": "Чебоксары", "Tula": "Тула", "Kaliningrad": "Калининград",
  "Balashikha": "Балашиха", "Kursk": "Курск", "Sochi": "Сочи", "Stavropol": "Ставрополь",
  "Tver": "Тверь", "Magnitogorsk": "Магнитогорск", "Ivanovo": "Иваново", "Bryansk": "Брянск",
  "Nizhny Tagil": "Нижний Тагил", "Surgut": "Сургут", "Vladikavkaz": "Владикавказ",
  "Smolensk": "Смоленск", "Kurgan": "Курган", "Arkhangelsk": "Архангельск",
  "Vladimir": "Владимир", "Sterlitamak": "Стерлитамак", "Volzhsky": "Волжский",
  "Belgorod": "Белгород", "Kaluga": "Калуга", "Abakan": "Абакан",
  "Odintsovo": "Одинцово", "Khimki": "Химки", "Mytishchi": "Мытищи", "Lyubertsy": "Люберцы",
  "Podolsk": "Подольск", "Korolyov": "Королёв", "Krasnogorsk": "Красногорск",
  "Dolgoprudny": "Долгопрудный", "Vidnoye": "Видное", "Reutov": "Реутов",
  "Shchelkovo": "Щёлково", "Ramenskoye": "Раменское", "Sergiev Posad": "Сергиев Посад",
  "Zelenograd": "Зеленоград", "Naro-Fominsk": "Наро-Фоминск", "Serpukhov": "Серпухов",
  "Orekhovo-Zuyevo": "Орехово-Зуево", "Domodedovo": "Домодедово", "Schelkovo": "Щёлково"
};
function mapDetectedCity(name){
  return EN_CITY_TO_RU[name] || name;
}

function detectCityByIP(){
  const confirmBlock = document.getElementById("city-confirm");
  const confirmText = document.querySelector('.city-confirm-text');
  confirmBlock.classList.add("visible");
  confirmText.innerHTML = "Определяем ваш город…";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  fetch('https://get.geojs.io/v1/ip/geo.json', { signal: controller.signal })
    .then(r => r.json())
    .then(data => {
      const detectedCity = mapDetectedCity(data.city || data.region || "Казань");
      if (!userPickedCity){
        currentCity = detectedCity;
        ensureCityInList(detectedCity);
        document.getElementById('current-city').textContent = currentCity;
        confirmText.innerHTML = `Мы определили, что вы из <strong>${escapeHtml(currentCity)}</strong>. Всё верно?`;
        refreshJobs();
      }
    })
    .catch(() => {
      console.log("Не удалось определить город, показываем дефолт");
      confirmText.innerHTML = `Показываем вакансии для <strong>${escapeHtml(currentCity)}</strong>. Ваш город другой?`;
    })
    .finally(() => clearTimeout(timer));
}

/* ============================================================
   ГРУППЫ, ЧИПЫ, ФИЛЬТРЫ
   Три явные рубрики занятости: «Подработка» (kind=gig), «Вахта»
   (kind=vahta) и «Постоянная» (kind=permanent). Смешивать нельзя:
   вахта — это переезд на объект на месяц и больше, а не смена
   рядом с домом.
   ============================================================ */
function inGroup(o){
  // Редкий kind=remote/неизвестный не теряется — показываем в «Подработке»
  if (currentGroup === 'gig') return o.kind !== 'vahta' && o.kind !== 'permanent';
  return o.kind === currentGroup;
}

// Счётчики на рубриках: сколько карточек каждой группы видно в текущем городе
function updateGroupCounts(){
  const counts = { gig: 0, vahta: 0, permanent: 0 };
  jobsData.forEach(o => {
    const g = (o.kind === 'vahta' || o.kind === 'permanent') ? o.kind : 'gig';
    counts[g]++;
  });
  document.querySelectorAll('.group-count').forEach(el => {
    const g = el.dataset.countFor;
    if (counts[g] !== undefined) el.textContent = String(counts[g]);
  });
}

// Чипы строятся из типов, реально присутствующих в текущей группе И городе —
// пустых чипов не бывает: «Грузчики»/«Промо» исчезнут сами, если таких офферов нет.
function buildChips(){
  const nav = document.getElementById('filters');
  const counts = {};
  jobsData.forEach(o => { if (inGroup(o) && o.type) counts[o.type] = (counts[o.type] || 0) + 1; });
  const types = Object.keys(counts).sort((a,b) => counts[b] - counts[a]);

  // После смены группы текущий тип может исчезнуть — сбрасываем на «Все»
  if (currentFilter !== 'all' && currentFilter !== 'fav' && !types.includes(currentFilter)){
    currentFilter = 'all';
  }
  const chips = ['all'].concat(types).concat(['fav']);
  nav.innerHTML = chips.map(f => {
    const label = (f === 'all') ? 'Все'
      : (f === 'fav') ? `${ICON.star} Избранное`
      : (TYPE_LABELS[f] || f);
    return `<button class="filter-btn ${currentFilter === f ? 'active' : ''}" data-filter="${escapeHtml(f)}">${label}</button>`;
  }).join('');
}

function getFilteredJobs(){
  let list = jobsData.filter(inGroup);
  if (currentFilter === 'fav'){
    list = list.filter(j => favorites.has(j.id));
  } else if (currentFilter !== 'all'){
    list = list.filter(j => j.type === currentFilter);
  }
  if (searchQuery){
    const q = searchQuery.toLowerCase();
    list = list.filter(j => (j.title + ' ' + j.description).toLowerCase().includes(q));
  }
  if (sortMode === 'default'){
    // Приоритет выдачи: порядок каталога (короткий цикл — сверху),
    // города с «мест почти нет» — в конец ленты (sort стабилен)
    list = list.slice().sort((a,b) => (isLowSlots(a) ? 1 : 0) - (isLowSlots(b) ? 1 : 0));
  } else if (sortMode === 'income'){
    list = list.slice().sort((a,b) => (b.payNum || 0) - (a.payNum || 0));
  } else if (sortMode === 'new'){
    list = list.slice().sort((a,b) => String(b.date || '').localeCompare(String(a.date || ''), 'ru'));
  }
  return list;
}

/* ============================================================
   ОТРИСОВКА ЛЕНТЫ
   ============================================================ */
// Честные ярлыки: подработка не выдаётся за вахту и наоборот
function isLowSlots(j){
  return (j.slots !== null && j.slots !== undefined && j.slots <= LOW_SLOTS);
}

// CSS-класс бейджа: красный — «мест почти нет», тыквенный — рубрика «Вахта»
function badgeClass(b){
  return (b === LOW_BADGE) ? ' job-badge-low'
    : (b === VAHTA_BADGE) ? ' job-badge-vahta' : '';
}
function offerBadges(job){
  const b = [];
  // Вид занятости: постоянная работа не выдаётся за подработку
  if (job.kind === 'permanent'){
    b.push(/2\/2/.test(job.schedule || "") ? 'Постоянная 2/2' : 'Постоянная');
  } else {
    b.push(KIND_LABELS[job.kind] || 'Вакансия');
  }
  // Авто-пауза протухших городов: лимит мест из таблицы рекламодателя
  if (isLowSlots(job)) b.push(LOW_BADGE);
  if (/свобод|гибк/i.test(job.schedule || "")) b.push('Свободный график');
  if (/удал/i.test((job.schedule || "") + ' ' + (job.title || ""))) b.push('Удалённо');
  // Дедупликация: kind=remote + «удалённо» в графике не должны давать два одинаковых бейджа
  return Array.from(new Set(b));
}

function renderJobs(){
  const jobsList = document.getElementById('jobs-list');
  const jobsCount = document.getElementById('jobs-count');

  // Ошибка загрузки: показываем экран с повтором вместо пустого списка
  if (offersData.length === 0 && jobsLoadFailed){
    jobsCount.textContent = '—';
    jobsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">${ICON.search}</div>
        <div class="empty-title">Не удалось загрузить вакансии</div>
        <div class="empty-text">Проверьте подключение к интернету и попробуйте ещё раз.</div>
        <button class="btn-partner" onclick="retryLoadJobs()">Попробовать снова</button>
      </div>`;
    return;
  }

  const filteredJobs = getFilteredJobs();
  jobsCount.textContent = `${filteredJobs.length} ${plural(filteredJobs.length, ['предложение','предложения','предложений'])}`;

  if (filteredJobs.length === 0){
    let title = 'Вакансий не найдено';
    let text = 'В выбранной категории или городе пока нет предложений. Попробуйте сбросить фильтры или выбрать другой город.';
    if (searchQuery){
      title = 'Ничего не нашлось';
      text = `По запросу «${escapeHtml(searchQuery)}» в этом городе ничего нет. Попробуйте другое слово или сбросьте поиск.`;
    } else if (currentFilter === 'fav'){
      title = 'В избранном пока пусто';
      text = 'Нажимайте звёздочку на карточке — вакансии соберутся здесь и не потеряются.';
    }
    jobsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">${ICON.search}</div>
        <div class="empty-title">${title}</div>
        <div class="empty-text">${text}</div>
        <button class="btn-partner" onclick="resetFilters()">Сбросить фильтры</button>
        <button class="btn-partner" onclick="openCityModal()">Другой город</button>
      </div>`;
    return;
  }

  jobsList.innerHTML = filteredJobs.map((job, idx) => {
    const chipLabel = TYPE_LABELS[String(job.type).toLowerCase()] || 'Вакансия';
    const badges = offerBadges(job);
    const isFav = favorites.has(job.id);
    // Глобальные офферы (geo=russia) честно помечаем: город нужно уточнить
    const cityLabel = (job.geo === 'russia') ? 'Россия · уточните город' : job.city;
    return `
    <article class="job-card" data-id="${escapeHtml(job.id)}" style="animation-delay:${Math.min(idx * 55, 400)}ms" tabindex="0" role="button" aria-label="Открыть вакансию ${escapeHtml(job.title)}">
      <div class="job-top">
        <h2 class="job-title">${escapeHtml(job.title)}</h2>
        <button class="fav-btn ${isFav ? 'active' : ''}" data-fav="${escapeHtml(job.id)}" aria-label="${isFav ? 'Убрать из избранного' : 'Добавить в избранное'}" aria-pressed="${isFav}">${ICON.star}</button>
      </div>
      <div class="job-badges">
        ${badges.map(b => `<span class="job-badge${badgeClass(b)}">${escapeHtml(b)}</span>`).join('')}
        <span class="job-badge job-badge-type">${chipLabel}</span>
      </div>
      <div class="job-pay">${escapeHtml(job.pay)}</div>
      <div class="job-details">
        <span class="job-tag">${ICON.pin} ${escapeHtml(cityLabel)}</span>
        <span class="job-tag">${ICON.clock} ${escapeHtml(job.schedule)}</span>
        <span class="job-tag">${ICON.check} ${escapeHtml(job.experience)}</span>
      </div>
      <div class="job-footer">
        <span class="job-date">Обновлено: ${escapeHtml(job.date)}</span>
        <button class="btn-apply" data-id="${escapeHtml(job.id)}">Подробнее ${ICON.arrow}</button>
      </div>
    </article>`;
  }).join('');
}

/* ============================================================
   ИЗБРАННОЕ
   ============================================================ */
function saveFavorites(){
  try { localStorage.setItem(FAV_KEY, JSON.stringify(Array.from(favorites))); } catch(e){}
}
function toggleFavorite(id){
  if (favorites.has(id)) { favorites.delete(id); showToast('Убрали из избранного'); }
  else { favorites.add(id); showToast('Добавили в избранное'); }
  saveFavorites();
  renderJobs();
}

/* ============================================================
   СОБЫТИЯ: лента (делегирование — слушатели не дублируются)
   ============================================================ */
document.getElementById('jobs-list').addEventListener('click', function(e){
  const favBtn = e.target.closest('.fav-btn');
  if (favBtn){ e.stopPropagation(); toggleFavorite(favBtn.dataset.fav); return; }
  const card = e.target.closest('.job-card');
  if (card) openJobModal(card.dataset.id);
});
document.getElementById('jobs-list').addEventListener('keydown', function(e){
  if (e.key !== 'Enter') return;
  if (e.target.closest('.fav-btn')) return; // Enter на звёздочке — её клик, не открытие карточки
  const card = e.target.closest('.job-card');
  if (card) openJobModal(card.dataset.id);
});

/* ============================================================
   ОТКЛИК
   Метки w_sub1..w_sub4 пробрасываются в статистику Workle:
   w_sub1 = канал (pwa_app), w_sub2 = город пользователя,
   w_sub3 = id оффера, w_sub4 = источник.
   ============================================================ */
function applyJob(offer, city){
  // Заглушка ссылки оффера (TODO_…): честный тост вместо битого перехода
  if (!offer.url || String(offer.url).startsWith('TODO')){
    showToast('Ссылка на отклик скоро появится');
    return;
  }
  const params = `w_sub1=pwa_app&w_sub2=${encodeURIComponent(city)}&w_sub3=${encodeURIComponent(offer.id)}&w_sub4=${encodeURIComponent(offer.source || '')}`;
  const finalUrl = offer.url + (offer.url.includes('?') ? '&' : '?') + params;
  // Цель Метрики — ДО window.open (иначе переход может «съесть» отправку)
  trackGoal('apply', { offer: offer.id, city: city, source: offer.source || '' });
  showToast(offer.cta ? 'Открываем…' : 'Переходим к форме отклика…');
  // Открываем синхронно в момент клика — иначе блокировщик всплывающих окон
  // может порезать переход. Если окно заблокировано — ведём текущей вкладкой.
  const win = window.open(finalUrl, '_blank');
  if (!win){
    try { window.location.assign(finalUrl); } catch(e){ /* остаёмся на странице */ }
  }
}

// --- Плашка города ---
function confirmCity(){
  document.getElementById("city-confirm").classList.remove("visible");
  try { localStorage.setItem("selectedCity", currentCity); } catch(e){ /* приватный режим Safari */ }
  showToast(`Город сохранён: ${currentCity}`);
}

// --- Модалка города ---
function openCityModal(){
  userPickedCity = true;
  document.getElementById("city-confirm").classList.remove("visible");
  document.getElementById('city-search').value = '';
  renderCities(); // полный список, чтобы сбросить результаты прошлого поиска
  openModal(document.getElementById('city-modal'), document.getElementById('city-search'));
}
function closeCityModal(){
  closeModal(document.getElementById('city-modal'));
}
// Общая разметка пункта списка городов (используется и полным списком, и поиском)
function cityItemHTML(city){
  return `<div class="city-item ${city === currentCity ? 'current' : ''}" data-city="${escapeHtml(city)}" role="button" tabindex="0">
      ${ICON.pin} ${escapeHtml(city)}
    </div>`;
}

function renderCities(){
  const cityList = document.getElementById('city-list');
  cityList.innerHTML = cities.map(cityItemHTML).join('');
}
function selectCity(city){
  currentCity = city;
  userPickedCity = true;
  document.getElementById("current-city").textContent = city;
  closeCityModal();
  document.getElementById("city-search").value = "";
  ensureCityInList(city);
  refreshJobs();
  try { localStorage.setItem("selectedCity", city); } catch(e){ /* приватный режим Safari */ }
  showToast(`Город: ${city}`);
}

document.getElementById('city-list').addEventListener('click', function(e){
  const item = e.target.closest('.city-item');
  if (item) selectCity(item.dataset.city);
});
document.getElementById('city-list').addEventListener('keydown', function(e){
  if (e.key === 'Enter'){
    const item = e.target.closest('.city-item');
    if (item) selectCity(item.dataset.city);
  }
});

document.getElementById('city-search').addEventListener('input', function(e){
  const searchTerm = e.target.value.trim();
  const searchLower = searchTerm.toLowerCase();
  const cityList = document.getElementById('city-list');

  const filteredCities = cities.filter(city => city.toLowerCase().includes(searchLower));
  let html = filteredCities.map(cityItemHTML).join('');

  // Ввели 3+ символа, а такого города нет — даём выбрать вручную
  if (searchTerm.length >= 3){
    const exactMatch = cities.some(c => c.toLowerCase() === searchLower);
    if (!exactMatch){
      html += `
        <div class="city-item city-item-add" data-city="${escapeHtml(searchTerm)}" role="button" tabindex="0">
          ${ICON.pin} Выбрать: ${escapeHtml(searchTerm)}
        </div>`;
    }
  }
  cityList.innerHTML = html || `<div class="empty-text" style="padding:18px 4px;margin:0;">Ничего не найдено — введите название города полностью.</div>`;
});

/* ============================================================
   МОДАЛКА ВАКАНСИИ
   ============================================================ */
function openJobModal(id){
  const job = jobsData.find(j => String(j.id) === String(id));
  if (!job) return;
  const description = job.description || "Описание вакансии пока не добавлено, но условия отличные. Нажмите кнопку ниже, чтобы перейти к официальной заявке.";
  const chipLabel = TYPE_LABELS[String(job.type).toLowerCase()] || 'Вакансия';
  const badges = offerBadges(job);
  // Глобальный оффер: честная строка про гео в модалке
  const geoNote = (job.geo === 'russia')
    ? `<div class="geo-note">Оффер доступен в большинстве городов России — уточните наличие в вашем городе при отклике.</div>`
    : '';
  // Честное предупреждение: в городе мест почти нет (лимит из таблицы рекламодателя)
  const lowSlotsNote = isLowSlots(job)
    ? `<div class="geo-note geo-note-warn">Внимание: в этом городе мест почти нет (лимит — до ${escapeHtml(String(job.slots))}). Наличие уточняйте при отклике.</div>`
    : '';

  trackGoal('job_open', { offer: job.id, city: currentCity });

  document.getElementById('job-modal-content').innerHTML = `
    <button class="btn-close-modal" id="job-modal-close" aria-label="Закрыть">
      <svg viewBox="0 0 24 24"><path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4z"/></svg>
    </button>
    <div class="job-modal-source">${chipLabel}</div>
    <div class="job-modal-title">${escapeHtml(job.title)}</div>
    <div class="job-badges">
      ${badges.map(b => `<span class="job-badge${badgeClass(b)}">${escapeHtml(b)}</span>`).join('')}
    </div>
    <div class="job-modal-pay">${escapeHtml(job.pay)}</div>
    <div class="job-modal-tags">
      <span class="job-tag">${ICON.pin} ${escapeHtml(job.geo === 'russia' ? 'Россия' : job.city)}</span>
      <span class="job-tag">${ICON.clock} ${escapeHtml(job.schedule)}</span>
      <span class="job-tag">${ICON.check} ${escapeHtml(job.experience)}</span>
      <span class="job-tag">${ICON.clock} Обновлено: ${escapeHtml(job.date)}</span>
    </div>
    ${geoNote}
    ${lowSlotsNote}
    <div class="job-modal-divider"></div>
    <div class="job-modal-description">${escapeHtml(description)}</div>
    <div class="ad-note">Ссылки проверены в <a href="${BROWSER_AD_URL.replace(/&/g, '&amp;')})" target="_blank" rel="noopener noreferrer nofollow">Яндекс Браузере</a><span class="ad-mark">Реклама</span><span class="ad-erid">erid: ${BROWSER_AD_ERID}</span></div>
    <button class="btn-modal-apply" id="btn-job-apply">${escapeHtml(job.cta || 'Откликнуться')} ${ICON.arrow}</button>`;

  document.getElementById('job-modal-close').addEventListener('click', () => closeJobModal());
  // w_sub2 = фактический город пользователя (для глобальных офферов
  // раньше уходило слово «Россия» и гео в статистике терялось)
  document.getElementById('btn-job-apply').addEventListener('click', () => applyJob(job, currentCity));
  openModal(document.getElementById('job-modal'), document.getElementById('job-modal-close'));
}
function closeJobModal(){
  closeModal(document.getElementById('job-modal'));
}

// --- Сброс фильтров (кнопка в пустом состоянии) ---
function resetFilters(){
  currentFilter = 'all';
  searchQuery = "";
  sortMode = "default";
  const searchInput = document.getElementById('job-search');
  const sortSelect = document.getElementById('sort-select');
  if (searchInput) searchInput.value = "";
  if (sortSelect) sortSelect.value = "default";
  buildChips();
  renderJobs();
}

/* ============================================================
   СТАТИЧЕСКИЕ ОБРАБОТЧИКИ (вешаем один раз)
   ============================================================ */
function bindStaticEvents(){
  document.getElementById('city-open-btn').addEventListener('click', openCityModal);
  document.getElementById('btn-city-yes').addEventListener('click', confirmCity);
  document.getElementById('btn-city-no').addEventListener('click', openCityModal);
  document.getElementById('city-modal-close').addEventListener('click', closeCityModal);

  // Клик по затемнению закрывает любую модалку
  ['city-modal', 'job-modal'].forEach(id => {
    document.getElementById(id).addEventListener('click', function(e){
      if (e.target === this) closeModal(this);
    });
  });

  // Esc — закрыть; Tab — focus-trap внутри активной модалки
  document.addEventListener('keydown', function(e){
    if (e.key === 'Escape'){ closeAnyModal(); return; }
    if (e.key !== 'Tab') return;
    const modal = document.querySelector('.modal.active');
    if (!modal) return;
    const focusables = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
  });

  // Рубрики: «Подработка» / «Вахта» / «Постоянная»
  document.querySelectorAll('.group-btn').forEach(button => {
    button.addEventListener('click', function(){
      if (this.dataset.group === currentGroup) return;
      document.querySelectorAll('.group-btn').forEach(b => b.classList.remove('active'));
      this.classList.add('active');
      currentGroup = this.dataset.group;
      if (currentFilter !== 'all' && currentFilter !== 'fav') currentFilter = 'all';
      buildChips();
      renderJobs();
    });
  });

  // Чипы-фильтры (делегирование: чипы перерисовываются динамически)
  document.getElementById('filters').addEventListener('click', function(e){
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    currentFilter = btn.dataset.filter;
    this.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    renderJobs();
  });

  // Поиск по названию/описанию (live)
  document.getElementById('job-search').addEventListener('input', function(e){
    searchQuery = e.target.value.trim();
    renderJobs();
  });

  // Сортировка
  document.getElementById('sort-select').addEventListener('change', function(e){
    sortMode = e.target.value;
    renderJobs();
  });
}
