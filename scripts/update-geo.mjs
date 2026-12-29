#!/usr/bin/env node
/**
 * БЫСТРЫЕ СМЕНЫ — гео-пайплайн из Google-таблиц рекламодателей (без бэкенда).
 *
 * Режим rates («Магнит Доставка», тарифная таблица):
 *   1. Тянет CSV через публичный /export?format=csv&gid=...
 *   2. Парсит: регион, населённый пункт, ставки авто/эвело/вело (день и месяц).
 *      Числа чистятся от пробелов и NBSP. Колонка лимитов («до N» /
 *      «без ограничений») ищется regex по ячейкам строки, а не по индексу.
 *   3. Пишет в jobs.json: cities-вайтлист = ВСЕ города таблицы (шаблон +
 *      per-city overrides покрывают всё — отдельные карточки не плодим),
 *      overrides несут ставки и лимит мест (slots ≤ 15 → бейдж «мест
 *      почти нет» в приложении — авто-пауза протухших городов).
 *   4. Складывает снапшот magnit.json: все ставки + топ для креативов
 *      по формуле «ставка × открытость мест».
 *   5. Дифф со снапшотом: ушли / пришли / изменились → лог + сигнал
 *      (::warning в GitHub Actions). Если таблица не менялась > 30 дней —
 *      предупреждение «возможно, рекламодатель пересоздал файл».
 *
 * Режим cities (таблицы вида «город → наличие», например GEO Самоката):
 * обновляет только вайтлист городов оффера.
 *
 * Запуск локально:  node scripts/update-geo.mjs
 * Расписание:       .github/workflows/update-geo.yml (cron раз в неделю + вручную)
 *
 * Состояние (хэш таблицы + дата последнего изменения) хранится в
 * scripts/geo-state.json и коммитится вместе с jobs.json и magnit.json.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SCRIPT_DIR, '..');

// Пути автодетектятся: песочница держит сайт в download/fast-shifts/,
// GitHub-репо — в корне. Один и тот же скрипт работает в обоих местах.
function firstExisting(paths, what){
  const p = paths.find(existsSync);
  if (!p) throw new Error(`Не найден ${what}: ожидался один из ${paths.join(' | ')}`);
  return p;
}
const JOBS_PATH = firstExisting([
  join(ROOT, 'download', 'fast-shifts', 'jobs.json'),
  join(ROOT, 'jobs.json'),
], 'jobs.json');
const SNAPSHOT_PATH = join(dirname(JOBS_PATH), 'magnit.json');
const STATE_PATH = [
  join(SCRIPT_DIR, 'geo-state.json'),
  join(ROOT, 'scripts', 'geo-state.json'),
].find(existsSync) || join(SCRIPT_DIR, 'geo-state.json');

const STALE_DAYS = 30;
// Нормировка открытости мест: максимальный лимит в таблице («до 300», Москва).
const SLOTS_REF = 300;

/** Конфиг: id оффера -> таблица рекламодателя. Расширяемый: новый оффер = новая вкладка.
 *  sheet  — ссылка на Google-таблицу, открытую «всем по ссылке» (с #gid= вкладки);
 *  mode   — 'rates' (ставки/лимиты) | 'cities' (только список городов);
 *  column — имя колонки с городом для режима cities. Пустая ссылка = оффер пропускается. */
const GEO_CONFIG = {
  magnit: {
    sheet: 'https://docs.google.com/spreadsheets/d/1FkUdMaiLY0Xksntu7CAxpYZMrJ0AuKKYgn7WBTc6pN0#gid=2046525585',
    mode: 'rates',
  },
  samokat: {
    // «Выход на стажировку» — города, где курьер Самоката выходит на стажировку
    sheet: 'https://docs.google.com/spreadsheets/d/1Ip-t0DyDmEhtc74prqcdiAN6fQDB3yHmLB5QLPQIOBM/edit?gid=0#gid=0',
    mode: 'cities',
    column: 'Город',
  },
};

/** Точечные каталожные правки, доехавшие вместе с гео-синком (идемпотентно:
 *  применяется только при отличии значения). Здесь живут правки полей,
 *  не связанных с таблицами рекламодателей, — чтобы не тянуть отдельный
 *  деплой каталога. После того как значение закрепилось в jobs.json,
 *  запись можно удалить. */
const CATALOG_FIXES = {
  // Ozon-склад: оформление по ТК РФ, график 2/2 — постоянная работа,
  // не выдаём её за подработку (ТЗ 3.1, честность выдачи).
  'ozon-warehouse': { kind: 'permanent' },
};

// Контрольные значения из брифа «Магнит Доставки» (на момент ТЗ). Расхождение
// не блокирует обновление, но это звоночек: либо рекламодатель поменял тарифы,
// либо парсер промахнулся по колонкам. Устаревшие значения можно править тут.
// (Паритет с scripts/update-geo.py — контрольные значения одинаковы.)
const SANITY_RATES = {
  "Казань": { autoDay: 6720, ebikeDay: 6000, bikeDay: 5400 },
  "Москва": { autoDay: 9600 },
  "Одинцово": { autoDay: 10800 },
  "Мурино": { autoDay: 9360 },
};

function log(msg){ console.log(msg); }
function warn(msg){
  console.warn('⚠️  ' + msg);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning::${msg}`);
}

/* ---------------- CSV ---------------- */

/** Минимальный CSV-парсер с учётом кавычек. */
function parseCsv(text){
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < text.length; i++){
    const ch = text[i];
    if (inQuotes){
      if (ch === '"'){
        if (text[i + 1] === '"'){ cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ','){ row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r'){
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell.length || row.length){ row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

function csvUrl(sheetUrl){
  const m = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!m) throw new Error('Не похоже на ссылку Google-таблицы: ' + sheetUrl);
  const gid = sheetUrl.match(/[#&?]gid=(\d+)/);
  let url = `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv`;
  if (gid) url += `&gid=${gid[1]}`;
  return url;
}

/* ---------------- нормализация ---------------- */

const CITY_FIXES = {
  'СПб': 'Санкт-Петербург', 'СПБ': 'Санкт-Петербург',
  'Санкт Петербург': 'Санкт-Петербург', 'Москва ': 'Москва',
};
function normalizeCity(raw){
  const c = String(raw || '').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
  return CITY_FIXES[c] || c;
}

/** Число из ячейки: чистим пробелы/NBSP, ждём целое. */
function toInt(raw){
  const s = String(raw ?? '').replace(/[\s\u00a0\u202f]/g, '').trim();
  return /^\d+$/.test(s) ? parseInt(s, 10) : null;
}
/** 6720 -> "6 720" (как в карточках). */
function fmt(n){ return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' '); }

/* ---------------- режим cities: только вайтлист ---------------- */

const RU_CITY_RE = /[а-яёА-ЯЁ-]/;

/** Ищет колонку с городами: по имени из конфига, затем эвристикой. */
function findCityColumn(rows, wanted){
  const header = rows[0].map(h => h.trim().toLowerCase());
  let idx = header.findIndex(h => h === (wanted || 'город').toLowerCase());
  if (idx === -1) idx = header.findIndex(h => h.includes('город') || h.includes('населен'));
  if (idx === -1){
    let best = -1, bestScore = 0;
    rows[0].forEach((_, c) => {
      const vals = rows.slice(1, 60).map(r => (r[c] || '').trim());
      const score = vals.filter(v => v && v.length <= 40 && RU_CITY_RE.test(v)).length;
      if (score > bestScore){ bestScore = score; best = c; }
    });
    if (bestScore >= Math.min(10, rows.length - 1) * 0.5) idx = best;
  }
  return idx;
}

/* ---------------- режим rates: тарифная таблица ---------------- */

/** Колонки тарифов ищем по заголовкам (индексы в таблице могут плыть). */
function rateColumns(header){
  const h = header.map(x => String(x ?? '').trim().toLowerCase());
  const used = [];
  const take = (pred) => {
    const i = h.findIndex((name, idx) => !used.includes(idx) && pred(name));
    if (i !== -1) used.push(i);
    return i;
  };
  // Важно: «эвело» содержит подстроку «вело», поэтому вело-колонки ищем с исключением.
  const cols = {
    city: h.findIndex(n => /населен|город/.test(n)),
    autoDay:    take(n => n.includes('авто') && n.includes('день')),
    autoMonth:  take(n => n.includes('авто')),
    ebikeDay:   take(n => n.includes('эвело') && n.includes('день')),
    ebikeMonth: take(n => n.includes('эвело')),
    bikeDay:    take(n => n.includes('вело') && !n.includes('эвело') && n.includes('день')),
    bikeMonth:  take(n => n.includes('вело') && !n.includes('эвело')),
  };
  return cols;
}

const LIMIT_UNLIM_RE = /без\s*ограничений/i;
const LIMIT_NUM_RE = /до\s*(\d+)/i;

/** Лимит мест ищем regex по ячейкам строки (не по индексу колонки). */
function parseLimit(row){
  for (const cell of row){
    const v = String(cell ?? '').trim();
    if (!v) continue;
    if (LIMIT_UNLIM_RE.test(v)) return { slots: null, limit: 'без ограничений', openness: 1 };
    const m = LIMIT_NUM_RE.exec(v);
    if (m){
      const n = parseInt(m[1], 10);
      return { slots: n, limit: `до ${n}`, openness: Math.min(1, n / SLOTS_REF) };
    }
  }
  // Лимит не указан — считаем город открытым (в снапшоте помечаем limit: null).
  return { slots: null, limit: null, openness: 1 };
}

function parseRatesTable(rows){
  const cols = rateColumns(rows[0]);
  const required = ['city', 'autoDay', 'autoMonth', 'ebikeDay', 'ebikeMonth', 'bikeDay', 'bikeMonth'];
  const missing = required.filter(k => cols[k] === -1);
  if (missing.length){
    throw new Error('не нашли колонки тарифов: ' + missing.join(', ') +
      ' (заголовок: ' + rows[0].map(h => h.trim()).filter(Boolean).join(' / ') + ')');
  }
  const byCity = new Map();
  const dups = [];
  for (const r of rows.slice(1)){
    const city = normalizeCity(r[cols.city]);
    if (!city || /^населенн/i.test(city)) continue;
    if (byCity.has(city)){ dups.push(city); continue; }   // два города с одним именем — берём первый
    const lim = parseLimit(r);
    const rec = {
      region: cols.city > 0 ? String(r[cols.city - 1] || '').trim() : '',
      autoDay: toInt(r[cols.autoDay]),   autoMonth: toInt(r[cols.autoMonth]),
      ebikeDay: toInt(r[cols.ebikeDay]), ebikeMonth: toInt(r[cols.ebikeMonth]),
      bikeDay: toInt(r[cols.bikeDay]),   bikeMonth: toInt(r[cols.bikeMonth]),
      ...lim,
    };
    if (rec.autoDay != null) rec.score = Math.round(rec.autoDay * rec.openness);
    byCity.set(city, rec);
  }
  dups.forEach(d => warn(`В таблице город встречается дважды: «${d}» — взят первый вариант.`));
  return byCity;
}

function varsOf(rec){
  return {
    pay_day: fmt(rec.autoDay), pay_month: fmt(rec.autoMonth),
    pay_ebike: fmt(rec.ebikeDay), pay_bike: fmt(rec.bikeDay),
  };
}

/** Точечные каталожные правки (CATALOG_FIXES): идемпотентно, только при отличии. */
function applyCatalogFixes(byId){
  let changed = false;
  for (const [id, patch] of Object.entries(CATALOG_FIXES)){
    const o = byId[id];
    if (!o){ warn(`каталожная правка: оффер ${id} не найден в jobs.json`); continue; }
    for (const [k, v] of Object.entries(patch)){
      if (o[k] !== v){
        log(`🔧 каталог: ${id}.${k}: ${JSON.stringify(o[k])} → ${JSON.stringify(v)}`);
        o[k] = v;
        changed = true;
      }
    }
  }
  return changed;
}

/* ---------------- основной цикл ---------------- */

async function main(){
  const jobs = JSON.parse(readFileSync(JOBS_PATH, 'utf8'));
  const offers = jobs.offers || [];
  const byId = Object.fromEntries(offers.map(o => [o.id, o]));
  let state = {};
  if (existsSync(STATE_PATH)){
    try { state = JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { state = {}; }
  }

  let jobsChanged = false;
  let configured = 0;

  for (const [id, cfg] of Object.entries(GEO_CONFIG)){
    const offer = byId[id];
    if (!offer){ warn(`Оффер ${id} не найден в jobs.json — проверьте конфиг`); continue; }
    if (offer.active === false){ log(`⏭  ${id}: оффер отключён (active:false) — гео не трогаем`); continue; }
    if (!cfg.sheet){ log(`⏭  ${id}: нет ссылки на таблицу — пропущено (вставьте её в GEO_CONFIG)`); continue; }
    configured++;

    let csv;
    try {
      const res = await fetch(csvUrl(cfg.sheet), { redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      csv = await res.text();
    } catch (e){
      warn(`${id}: не удалось скачать таблицу (${e.message}). Таблица удалена/закрыта? Гео не меняем.`);
      continue;
    }
    if (csv.trim().startsWith('<')){ warn(`${id}: таблица отдала HTML вместо CSV — доступ запрещён. Гео не меняем.`); continue; }

    const rows = parseCsv(csv);
    const now = new Date().toISOString();

    if (cfg.mode === 'rates'){
      let byCity;
      try { byCity = parseRatesTable(rows); }
      catch (e){ warn(`${id}: ${e.message}`); continue; }
      if (!byCity.size){ warn(`${id}: в таблице не нашлось ни одного города — не меняем.`); continue; }

      const cities = Array.from(byCity.keys()).sort((a, b) => a.localeCompare(b, 'ru'));
      const noRate = cities.filter(c => byCity.get(c).autoDay == null);
      if (noRate.length) warn(`${id}: без ставки авто (показывается дефолт шаблона): ${noRate.join(', ')}`);

      // Контрольные значения из брифа: расхождение = тарифы сменились или парсер промахнулся
      for (const [city, expects] of Object.entries(SANITY_RATES)){
        const rec = byCity.get(city);
        if (!rec) continue;
        for (const [k, v] of Object.entries(expects)){
          if (rec[k] != null && rec[k] !== v){
            warn(`${id}: ${city}.${k} = ${rec[k]}, а в брифе было ${v} — рекламодатель поменял тарифы или парсер промахнулся по колонкам.`);
          }
        }
      }

      /* --- overrides: ставки + лимит мест; город = дефолту шаблона — не дублируем --- */
      const sameAsDefault = (vars) => offer.vars &&
        ['pay_day', 'pay_month', 'pay_ebike', 'pay_bike'].every(k => String(offer.vars[k]) === String(vars[k]));
      const overrides = {};
      for (const c of cities){
        const rec = byCity.get(c);
        const vars = varsOf(rec);
        const limited = (rec.slots !== null || rec.limit !== null);
        if (sameAsDefault(vars) && !limited) continue;   // например, Москва = дефолт шаблона
        const ov = { vars, payNum: rec.autoMonth };
        if (rec.slots !== null) ov.slots = rec.slots;
        if (rec.limit !== null) ov.limit = rec.limit;
        overrides[c] = ov;
      }

      /* --- дифф со снапшотом: ушли / пришли / изменились --- */
      if (existsSync(SNAPSHOT_PATH)){
        try {
          const prev = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'));
          const prevRates = prev.rates || {};
          const sig = (r) => JSON.stringify([r.autoDay, r.autoMonth, r.ebikeDay, r.bikeDay, r.slots, r.limit]);
          const gone = Object.keys(prevRates).filter(c => !byCity.has(c));
          const came = cities.filter(c => !prevRates[c]);
          const changed = cities.filter(c => prevRates[c] && sig(prevRates[c]) !== sig(byCity.get(c)));
          if (gone.length)   warn(`${id}: УШЛИ из таблицы (${gone.length}): ${gone.join(', ')} — убраны из вайтлиста, проверьте кампании.`);
          if (came.length)   log(`🆕 ${id}: новые города (${came.length}): ${came.slice(0, 30).join(', ')}${came.length > 30 ? ' …' : ''}`);
          if (changed.length) log(`🔁 ${id}: изменились ставки/лимиты (${changed.length}): ${changed.slice(0, 30).join(', ')}${changed.length > 30 ? ' …' : ''}`);
          if (!gone.length && !came.length && !changed.length) log(`✅ ${id}: дифф со снапшотом пуст — таблица как в прошлый раз.`);
        } catch (e){ log(`${id}: старый снапшот не прочитался (${e.message}) — дифф пропущен.`); }
      } else {
        log(`${id}: снапшота ещё нет — создаём magnit.json (первый запуск).`);
      }

      /* --- контроль «замёрзшей» таблицы: хэш по всем ставкам --- */
      const hashSource = cities.map(c => {
        const r = byCity.get(c);
        return `${c}:${r.autoDay}/${r.autoMonth}/${r.ebikeDay}/${r.bikeDay}/${r.slots ?? '-'}/${r.limit ?? '-'}`;
      }).join('|');
      const hash = createHash('sha256').update(hashSource).digest('hex').slice(0, 16);
      const prev = state[id] || {};
      if (prev.hash === hash && prev.updatedAt){
        const ageDays = (Date.now() - Date.parse(prev.updatedAt)) / 86400000;
        if (ageDays > STALE_DAYS){
          warn(`${id}: таблица не менялась уже ${Math.round(ageDays)} дн. — возможно, рекламодатель пересоздал файл. Проверьте ссылку в брифе оффера!`);
        } else {
          log(`✅ ${id}: ${cities.length} городов, содержимое без изменений (хэш ${hash}).`);
        }
        state[id] = { hash, updatedAt: prev.updatedAt, cities: cities.length };  // дату изменения не сбрасываем
      } else {
        log(`🔄 ${id}: содержимое таблицы изменилось (хэш ${prev.hash || '—'} -> ${hash}).`);
        state[id] = { hash, updatedAt: now, cities: cities.length };
      }

      /* --- jobs.json: вайтлист = ВСЕ города таблицы, overrides = ставки+слоты --- */
      if (JSON.stringify(offer.cities || []) !== JSON.stringify(cities) ||
          JSON.stringify(offer.overrides || {}) !== JSON.stringify(overrides)){
        offer.cities = cities;
        offer.overrides = overrides;
        if (offer.geo !== 'cities') offer.geo = 'cities';
        jobsChanged = true;
        log(`💾 ${id}: jobs.json — ${cities.length} городов, ${Object.keys(overrides).length} overrides.`);
      } else {
        log(`${id}: jobs.json уже актуален.`);
      }

      /* --- снапшот magnit.json + топ для креативов (ставка × открытость) --- */
      const top = cities
        .map(c => ({ city: c, ...byCity.get(c) }))
        .filter(r => r.score !== undefined)
        .sort((a, b) => b.score - a.score || (b.autoDay || 0) - (a.autoDay || 0) || a.city.localeCompare(b.city, 'ru'))
        .slice(0, 15)
        .map((r, i) => ({ rank: i + 1, city: r.city, autoDay: r.autoDay, score: r.score, limit: r.limit }));
      const rates = {};
      for (const c of cities){
        const r = byCity.get(c);
        rates[c] = {
          region: r.region,
          autoDay: r.autoDay, autoMonth: r.autoMonth,
          ebikeDay: r.ebikeDay, ebikeMonth: r.ebikeMonth,
          bikeDay: r.bikeDay, bikeMonth: r.bikeMonth,
          slots: r.slots, limit: r.limit, openness: r.openness, score: r.score ?? null,
        };
      }
      const snapshot = {
        offer: id,
        source: 'Тарифная таблица «Магнит Доставка» (Google Sheets рекламодателя)',
        sheetUrl: cfg.sheet,
        formula: 'score = ставка авто/день × открытость мест; открытость: «без ограничений» = 1, «до N» = N/' + SLOTS_REF + ', лимит не указан = 1',
        updatedAt: now.slice(0, 10),
        cityCount: cities.length,
        cities, rates, top,
      };
      const snapshotJson = JSON.stringify(snapshot, null, 2) + '\n';
      if (!existsSync(SNAPSHOT_PATH) || readFileSync(SNAPSHOT_PATH, 'utf8') !== snapshotJson){
        mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
        writeFileSync(SNAPSHOT_PATH, snapshotJson, 'utf8');
        log(`📸 ${id}: снапшот ${SNAPSHOT_PATH} обновлён.`);
      }
      log(`📊 ${id}: топ для креативов (ставка × открытость):`);
      top.slice(0, 10).forEach(t =>
        log(`   ${String(t.rank).padStart(2)}. ${t.city}: ${t.autoDay} ₽/день (score ${t.score}${t.limit ? ', ' + t.limit : ''})`));
    } else {
      /* --- режим cities: только вайтлист городов --- */
      const col = findCityColumn(rows, cfg.column);
      if (col === -1){ warn(`${id}: не нашли колонку с городами — гео не меняем.`); continue; }
      const fresh = [...new Set(rows.slice(1).map(r => normalizeCity(r[col])).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'ru'));
      if (!fresh.length){ warn(`${id}: колонка пуста — гео не меняем.`); continue; }
      const hash = createHash('sha256').update(fresh.join('|')).digest('hex').slice(0, 16);
      const prev = state[id] || {};
      if (prev.hash === hash && prev.updatedAt){
        const ageDays = (Date.now() - Date.parse(prev.updatedAt)) / 86400000;
        if (ageDays > STALE_DAYS) warn(`${id}: список городов не менялся ${Math.round(ageDays)} дн. — проверьте ссылку на таблицу.`);
        else log(`✅ ${id}: ${fresh.length} городов, без изменений (хэш ${hash}).`);
        state[id] = { hash, updatedAt: prev.updatedAt, cities: fresh.length };
      } else {
        log(`🔄 ${id}: ${offer.cities ? offer.cities.length : 0} -> ${fresh.length} городов (хэш ${hash}).`);
        state[id] = { hash, updatedAt: now, cities: fresh.length };
      }
      if (JSON.stringify(offer.cities || []) !== JSON.stringify(fresh)){
        offer.cities = fresh;
        if (offer.geo !== 'cities') offer.geo = 'cities';
        jobsChanged = true;
      }
    }
  }

  if (configured === 0){
    warn('Ни у одного оффера не настроена ссылка на таблицу — обновлять нечего.');
  }

  // Точечные каталожные правки (вид занятости и пр.) — идемпотентно
  if (applyCatalogFixes(byId)) jobsChanged = true;

  if (jobsChanged){
    jobs.updatedAt = new Date().toISOString().slice(0, 10);
    writeFileSync(JOBS_PATH, JSON.stringify(jobs, null, 2) + '\n', 'utf8');
    log('💾 jobs.json обновлён.');
  } else {
    log('Гео без изменений — jobs.json не трогаем.');
  }
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

main().catch(e => { console.error('❌', e); process.exit(1); });
