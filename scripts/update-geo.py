#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
БЫСТРЫЕ СМЕНЫ — локальный гео-пайплайн из Google-таблиц рекламодателей.

Питон-побратим scripts/update-geo.mjs (та же логика, те же файлы состояния),
плюс шаг git: обновил каталог — закоммитил — запушил на GitHub.

Что делает:
  1. Тянет CSV таблиц рекламодателей (открытых «всем по ссылке»):
     режим rates («Магнит Доставка»: регион, ставки авто/эвело/вело день
     и месяц, лимиты мест «до N» / «без ограничений») и режим cities
     (таблицы вида «город → наличие», например GEO Самоката).
  2. Переписывает jobs.json: cities-вайтлист = ВСЕ города таблицы
     (шаблон + per-city overrides, отдельные карточки не плодим),
     overrides несут ставки и лимит мест (slots ≤ 15 → бейдж «мест
     почти нет» в приложении — авто-пауза протухших городов).
  3. Складывает снапшот magnit.json: все ставки + топ-15 для креативов
     по формуле «ставка × открытость мест».
  4. Дифф со снапшотом: ушли / пришли / изменились + контроль «замёрзшей»
     таблицы (не менялась > 30 дней — возможно, рекламодатель пересоздал
     файл, проверьте ссылку в брифе оффера).
  5. git add + commit + push — только с флагом --push.

Запуск (на своей машине, из корня клона репозитория fast-shifts):
  python scripts/update-geo.py            # проверить и обновить файлы локально
  python scripts/update-geo.py --push     # обновить + commit + push на GitHub
  python scripts/update-geo.py --dry-run  # только показать, что изменится
  python scripts/update-geo.py --offer magnit --csv magnit.csv
                                          # из локально скачанного CSV
                                          # (если таблица закрыта от интернета)

Требования: Python 3.8+ (только стандартная библиотека) и git с правами на
push в репозиторий (те же учётные данные, что и для обычного `git push`).
После пуша GitHub Pages пересобирает сайт сам (~1-2 минуты), а service
worker отдаёт jobs.json по network-first — пользователи видят свежие
ставки без бампа версии кэша.

Состояние (хэш таблицы + дата последнего изменения) — scripts/geo-state.json,
формат совместим с update-geo.mjs: можно чередовать локальный запуск
и GitHub Actions, даты «замёрзшей» таблицы не сбрасываются.

Новый оффер = новая запись в GEO_CONFIG ниже (ссылка на вкладку + режим).
"""
import argparse
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# Windows-консоль по умолчанию не умеет UTF-8 — чтобы ₽/✅ не роняли вывод.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT = SCRIPT_DIR.parent

STALE_DAYS = 30
# Нормировка открытости мест: максимальный лимит в таблице («до 300», Москва).
SLOTS_REF = 300

# Конфиг: id оффера -> таблица рекламодателя. Расширяемый: новый оффер =
# новая вкладка. sheet — ссылка на Google-таблицу, открытую «всем по ссылке»
# (с #gid= вкладки); mode — 'rates' (ставки/лимиты) | 'cities' (только города);
# column — имя колонки с городом для режима cities. Пустая ссылка = пропуск.
GEO_CONFIG = {
    "magnit": {
        "sheet": "https://docs.google.com/spreadsheets/d/1FkUdMaiLY0Xksntu7CAxpYZMrJ0AuKKYgn7WBTc6pN0#gid=2046525585",
        "mode": "rates",
    },
    "samokat": {
        # «Выход на стажировку» — города, где курьер Самоката выходит на стажировку
        "sheet": "https://docs.google.com/spreadsheets/d/1Ip-t0DyDmEhtc74prqcdiAN6fQDB3yHmLB5QLPQIOBM/edit?gid=0#gid=0",
        "mode": "cities",
        "column": "Город",
    },
}

# Точечные каталожные правки, доехавшие вместе с гео-синком (идемпотентно:
# применяется только при отличии значения). После того как значение
# закрепилось в jobs.json, запись можно удалить.
CATALOG_FIXES = {
    # Ozon-склад: оформление по ТК РФ, график 2/2 — постоянная работа,
    # не выдаём её за подработку (ТЗ 3.1, честность выдачи).
    "ozon-warehouse": {"kind": "permanent"},
}

# Контрольные значения из брифа «Магнит Доставки» (на момент ТЗ). Расхождение
# не блокирует обновление, но это звоночек: либо рекламодатель поменял тарифы,
# либо парсер промахнулся по колонкам. Устаревшие значения можно править тут.
SANITY_RATES = {
    "Казань": {"autoDay": 6720, "ebikeDay": 6000, "bikeDay": 5400},
    "Москва": {"autoDay": 9600},
    "Одинцово": {"autoDay": 10800},
    "Мурино": {"autoDay": 9360},
}

CITY_FIXES = {
    "СПб": "Санкт-Петербург", "СПБ": "Санкт-Петербург",
    "Санкт Петербург": "Санкт-Петербург", "Москва ": "Москва",
}


def log(msg):
    print(msg)


def warn(msg):
    print("⚠️  " + msg, file=sys.stderr)
    if os.environ.get("GITHUB_ACTIONS"):
        print(f"::warning::{msg}")


def die(msg):
    print("❌ " + msg, file=sys.stderr)
    sys.exit(1)


# ---------------- пути (песочница держит сайт в download/fast-shifts/, ----------------
# ---------------- клон репозитория — в корне; работает в обоих местах) ----------------

def first_existing(paths, what):
    for p in paths:
        if p.exists():
            return p
    die(f"Не найден {what}: ожидался один из: " + " | ".join(str(p) for p in paths))


JOBS_PATH = first_existing(
    [ROOT / "download" / "fast-shifts" / "jobs.json", ROOT / "jobs.json"], "jobs.json")
SNAPSHOT_PATH = JOBS_PATH.parent / "magnit.json"
_STATE_CANDIDATES = [SCRIPT_DIR / "geo-state.json", ROOT / "scripts" / "geo-state.json"]
STATE_PATH = next((p for p in _STATE_CANDIDATES if p.exists()), _STATE_CANDIDATES[0])


# ---------------- CSV ----------------

def parse_csv(text, sep=None):
    """Минимальный CSV-парсер с учётом кавычек (как в update-geo.mjs).

    Разделитель автодетектится: Google отдаёт запятую, а CSV из Excel на
    русской локали — точку с запятой (для режима --csv).
    """
    if sep is None:
        first = next((ln for ln in text.splitlines() if ln.strip()), "")
        sep = ";" if first.count(";") > first.count(",") else ","

    rows, row, cell = [], [], ""
    in_quotes = False
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and text[i + 1] == '"':
                    cell += '"'
                    i += 1
                else:
                    in_quotes = False
            else:
                cell += ch
        elif ch == '"':
            in_quotes = True
        elif ch == sep:
            row.append(cell)
            cell = ""
        elif ch in "\n\r":
            if ch == "\r" and i + 1 < n and text[i + 1] == "\n":
                i += 1
            row.append(cell)
            rows.append(row)
            row, cell = [], ""
        else:
            cell += ch
        i += 1
    if cell or row:
        row.append(cell)
        rows.append(row)
    return [r for r in rows if any(c.strip() for c in r)]


def csv_url(sheet_url):
    m = re.search(r"/spreadsheets/d/([a-zA-Z0-9-_]+)", sheet_url)
    if not m:
        raise ValueError("Не похоже на ссылку Google-таблицы: " + sheet_url)
    gid = re.search(r"[#&?]gid=(\d+)", sheet_url)
    url = f"https://docs.google.com/spreadsheets/d/{m.group(1)}/export?format=csv"
    if gid:
        url += f"&gid={gid.group(1)}"
    return url


def fetch(url, timeout=30, retries=2):
    """Скачивает CSV (следование редиректам — по умолчанию), с ретраями."""
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "Mozilla/5.0 (fast-shifts geo updater)"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8-sig", errors="replace")
        except Exception as e:  # noqa: BLE001 — любая сетевая проблема = ретрай
            last_err = e
            if attempt < retries:
                time.sleep(2 * (attempt + 1))
    raise last_err


# ---------------- нормализация ----------------

def normalize_city(raw):
    c = re.sub(r"[\s\u00a0\u202f]+", " ", str(raw if raw is not None else "")).strip()
    return CITY_FIXES.get(c, c)


def to_int(raw):
    s = re.sub(r"[\s\u00a0\u202f]", "", str(raw if raw is not None else "")).strip()
    return int(s) if re.fullmatch(r"\d+", s) else None


def fmt(n):
    """6720 -> '6 720' (как в карточках). None -> 'null' — паритет с JS."""
    if n is None:
        return "null"
    return re.sub(r"\B(?=(\d{3})+(?!\d))", " ", str(n))


def js(v):
    """Значение так, как его напечатал бы JS в шаблонной строке (для хэша)."""
    return "null" if v is None else str(v)


def js_round(x):
    """Math.round из JS (полвверх), а не банковское округление Python."""
    return int(math.floor(x + 0.5))


def to_js_iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def parse_iso(s):
    s = str(s).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def ru_key(s):
    """Приближение сортировки localeCompare('ru') из JS: без регистра,
    ё≈е, пробелы/дефисы не мешают первичному сравнению."""
    t = s.lower().replace("ё", "е")
    primary = re.sub(r"[\s\u00a0\-–—.,()«»'’]+", "", t)
    return (primary, t, s)


# ---------------- режим cities: только вайтлист ----------------

RU_CITY_RE = re.compile(r"[а-яёА-ЯЁ-]")


def find_city_column(rows, wanted):
    """Ищет колонку с городами: по имени из конфига, затем эвристикой."""
    header = [str(h if h is not None else "").strip().lower() for h in rows[0]]
    wanted = (wanted or "город").lower()
    idx = header.index(wanted) if wanted in header else -1
    if idx == -1:
        for i, h in enumerate(header):
            if "город" in h or "населен" in h:
                idx = i
                break
    if idx == -1:
        best, best_score = -1, 0
        for c in range(len(rows[0])):
            vals = [(r[c] if c < len(r) else "").strip() for r in rows[1:60]]
            score = sum(1 for v in vals if v and len(v) <= 40 and RU_CITY_RE.search(v))
            if score > best_score:
                best_score, best = score, c
        if best_score >= min(10, len(rows) - 1) * 0.5:
            idx = best
    return idx


# ---------------- режим rates: тарифная таблица ----------------

def rate_columns(header):
    """Колонки тарифов ищем по заголовкам (индексы в таблице могут плыть)."""
    h = [str(x if x is not None else "").strip().lower() for x in header]
    used = []

    def take(pred):
        for idx, name in enumerate(h):
            if idx not in used and pred(name):
                used.append(idx)
                return idx
        return -1

    def find(pred):
        for idx, name in enumerate(h):
            if pred(name):
                return idx
        return -1

    # Важно: «эвело» содержит подстроку «вело», поэтому вело-колонки ищем с исключением.
    return {
        "city": find(lambda n: re.search(r"населен|город", n)),
        "autoDay":    take(lambda n: "авто" in n and "день" in n),
        "autoMonth":  take(lambda n: "авто" in n),
        "ebikeDay":   take(lambda n: "эвело" in n and "день" in n),
        "ebikeMonth": take(lambda n: "эвело" in n),
        "bikeDay":    take(lambda n: "вело" in n and "эвело" not in n and "день" in n),
        "bikeMonth":  take(lambda n: "вело" in n and "эвело" not in n),
    }


LIMIT_UNLIM_RE = re.compile(r"без\s*ограничений", re.I)
LIMIT_NUM_RE = re.compile(r"до\s*(\d+)", re.I)


def parse_limit(row):
    """Лимит мест ищем regex по ячейкам строки (не по индексу колонки)."""
    for cell in row:
        v = str(cell if cell is not None else "").strip()
        if not v:
            continue
        if LIMIT_UNLIM_RE.search(v):
            return {"slots": None, "limit": "без ограничений", "openness": 1}
        m = LIMIT_NUM_RE.search(v)
        if m:
            n = int(m.group(1))
            return {"slots": n, "limit": f"до {n}", "openness": min(1, n / SLOTS_REF)}
    # Лимит не указан — считаем город открытым (в снапшоте помечаем limit: null).
    return {"slots": None, "limit": None, "openness": 1}


def parse_rates_table(rows):
    cols = rate_columns(rows[0])
    required = ["city", "autoDay", "autoMonth", "ebikeDay",
                "ebikeMonth", "bikeDay", "bikeMonth"]
    missing = [k for k in required if cols[k] == -1]
    if missing:
        raise ValueError(
            "не нашли колонки тарифов: " + ", ".join(missing) +
            " (заголовок: " + " / ".join(
                h.strip() for h in rows[0] if h and h.strip()) + ")")

    by_city, dups = {}, []
    for r in rows[1:]:
        city = normalize_city(r[cols["city"]]) if cols["city"] < len(r) else ""
        if not city or re.match(r"населенн", city, re.I):
            continue
        if city in by_city:
            dups.append(city)      # два города с одним именем — берём первый
            continue

        def cell(key):
            i = cols[key]
            return r[i] if i < len(r) else None

        rec = {
            "region": (str(r[cols["city"] - 1] if r[cols["city"] - 1] is not None else "").strip()
                       if cols["city"] > 0 else ""),
            "autoDay": to_int(cell("autoDay")),   "autoMonth": to_int(cell("autoMonth")),
            "ebikeDay": to_int(cell("ebikeDay")), "ebikeMonth": to_int(cell("ebikeMonth")),
            "bikeDay": to_int(cell("bikeDay")),   "bikeMonth": to_int(cell("bikeMonth")),
            **parse_limit(r),
        }
        if rec["autoDay"] is not None:
            rec["score"] = js_round(rec["autoDay"] * rec["openness"])
        by_city[city] = rec
    for d in dups:
        warn(f"В таблице город встречается дважды: «{d}» — взят первый вариант.")
    return by_city


def vars_of(rec):
    return {
        "pay_day": fmt(rec["autoDay"]), "pay_month": fmt(rec["autoMonth"]),
        "pay_ebike": fmt(rec["ebikeDay"]), "pay_bike": fmt(rec["bikeDay"]),
    }


def apply_catalog_fixes(by_id):
    """Точечные каталожные правки (CATALOG_FIXES): идемпотентно, только при отличии."""
    changed = False
    for oid, patch in CATALOG_FIXES.items():
        o = by_id.get(oid)
        if o is None:
            warn(f"каталожная правка: оффер {oid} не найден в jobs.json")
            continue
        for k, v in patch.items():
            if o.get(k) != v:
                log(f"🔧 каталог: {oid}.{k}: "
                    f"{json.dumps(o.get(k), ensure_ascii=False)} → {json.dumps(v, ensure_ascii=False)}")
                o[k] = v
                changed = True
    return changed


# ---------------- git ----------------

def run_git(args, cwd):
    return subprocess.run(["git", *args], cwd=str(cwd), capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def git_commit_and_push(paths, message):
    """add + commit (только файлы пайплайна) + push. Возвращает True при пуше."""
    top = run_git(["rev-parse", "--show-toplevel"], SCRIPT_DIR)
    if top.returncode != 0:
        warn("это не git-репозиторий — пуш пропущен (обновления сохранены локально)")
        return False
    repo = Path(top.stdout.strip())

    pre = run_git(["diff", "--cached", "--name-only"], repo)
    if pre.stdout.strip():
        warn("в git-индексе уже есть посторонние изменения — в коммит пойдут "
             "только файлы пайплайна: " + ", ".join(pre.stdout.split()))

    rel = []
    for p in paths:
        try:
            rel.append(str(p.resolve().relative_to(repo)))
        except ValueError:
            warn(f"{p} вне репозитория — в коммит не попадёт")

    run_git(["add", *rel], repo)
    if run_git(["diff", "--cached", "--quiet"], repo).returncode == 0:
        log("Git: изменений нет — коммитить нечего.")
        return False

    commit = run_git(["commit", "--only", "-m", message, "--", *rel], repo)
    if commit.returncode != 0:
        warn("git commit не удался: " + (commit.stderr.strip() or commit.stdout.strip()))
        warn("настройте git config user.name / user.email и закоммитьте вручную")
        return False
    log("💾 Git: коммит создан — " + message)

    if not run_git(["remote"], repo).stdout.strip():
        warn("git remote не настроен — запушьте вручную: git push")
        return False
    push = run_git(["push"], repo)
    if push.returncode != 0:
        push = run_git(["push", "origin", "HEAD"], repo)
    if push.returncode != 0:
        warn("git push не удался: " + (push.stderr.strip() or "нет доступа"))
        warn("запушьте вручную: git push (учётные данные GitHub те же, что обычно)")
        return False
    log("🚀 Git: изменения отправлены на GitHub — Pages пересоберёт сайт сам (1-2 мин).")
    return True


# ---------------- основной цикл ----------------

def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser(
        description="Обновление гео офферов «Быстрые смены» из Google-таблиц рекламодателей.")
    ap.add_argument("--push", action="store_true",
                    help="после обновления сделать git commit + push на GitHub")
    ap.add_argument("--dry-run", action="store_true",
                    help="ничего не записывать: только показать, что изменится")
    ap.add_argument("--offer", choices=sorted(GEO_CONFIG),
                    help="обработать только этот оффер (id из GEO_CONFIG)")
    ap.add_argument("--csv", metavar="FILE",
                    help="взять CSV из локального файла вместо скачивания "
                         "(требует --offer; удобно, если таблица закрыта)")
    args = ap.parse_args()
    if args.csv and not args.offer:
        ap.error("--csv требует --offer (к какой таблице применять файл)")
    if args.dry_run and args.push:
        log("Режим --dry-run: пуш не выполняется.")

    jobs = json.loads(JOBS_PATH.read_text(encoding="utf-8"))
    offers = jobs.get("offers") or []
    by_id = {o.get("id"): o for o in offers}
    state = {}
    if STATE_PATH.exists():
        try:
            state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except Exception:
            state = {}

    now = datetime.now(timezone.utc)
    now_iso = to_js_iso(now)

    jobs_changed = False
    snapshot_written = False
    configured = 0
    summary = []

    for oid, cfg in [(k, v) for k, v in GEO_CONFIG.items()
                     if not args.offer or k == args.offer]:
        offer = by_id.get(oid)
        if offer is None:
            warn(f"Оффер {oid} не найден в jobs.json — проверьте конфиг")
            continue
        if offer.get("active") is False:
            log(f"⏭  {oid}: оффер отключён (active:false) — гео не трогаем")
            continue
        use_local_csv = bool(args.csv and args.offer == oid)
        if not cfg.get("sheet") and not use_local_csv:
            log(f"⏭  {oid}: нет ссылки на таблицу — пропущено (вставьте её в GEO_CONFIG)")
            continue
        configured += 1

        try:
            if use_local_csv:
                csv_text = Path(args.csv).read_text(encoding="utf-8-sig")
                log(f"📥 {oid}: читаю локальный CSV {args.csv}")
            else:
                csv_text = fetch(csv_url(cfg["sheet"]))
        except Exception as e:  # noqa: BLE001
            warn(f"{oid}: не удалось получить таблицу ({e}). Таблица удалена/закрыта? Гео не меняем.")
            continue
        if csv_text.lstrip().startswith("<"):
            warn(f"{oid}: таблица отдала HTML вместо CSV — доступ запрещён. Гео не меняем.")
            continue

        rows = parse_csv(csv_text)

        if cfg.get("mode") == "rates":
            try:
                by_city = parse_rates_table(rows)
            except ValueError as e:
                warn(f"{oid}: {e}")
                continue
            if not by_city:
                warn(f"{oid}: в таблице не нашлось ни одного города — не меняем.")
                continue

            sorted_cities = sorted(by_city, key=ru_key)
            # Если набор городов не изменился — сохраняем текущий порядок из
            # jobs.json: меньше шума в git-диффе, хэш состояния совпадает с mjs.
            existing = offer.get("cities") or []
            cities = list(existing) if set(existing) == set(sorted_cities) else sorted_cities

            no_rate = [c for c in cities if by_city[c]["autoDay"] is None]
            if no_rate:
                warn(f"{oid}: без ставки авто (показывается дефолт шаблона): " + ", ".join(no_rate))

            # Контрольные значения из брифа: расхождение = предупреждение.
            for city, expects in SANITY_RATES.items():
                rec = by_city.get(city)
                if rec is None:
                    continue
                for k, v in expects.items():
                    if rec[k] is not None and rec[k] != v:
                        warn(f"{oid}: {city}.{k} = {rec[k]}, а в брифе было {v} — "
                             f"рекламодатель поменял тарифы или парсер промахнулся по колонкам.")

            # --- overrides: ставки + лимит мест; город = дефолту шаблона — не дублируем ---
            template_vars = offer.get("vars") or {}

            def same_as_default(vs):
                return all(str(template_vars.get(k)) == str(vs[k])
                           for k in ("pay_day", "pay_month", "pay_ebike", "pay_bike"))

            overrides = {}
            for c in cities:
                rec = by_city[c]
                vs = vars_of(rec)
                limited = rec["slots"] is not None or rec["limit"] is not None
                if same_as_default(vs) and not limited:
                    continue        # например, Москва = дефолт шаблона
                ov = {"vars": vs, "payNum": rec["autoMonth"]}
                if rec["slots"] is not None:
                    ov["slots"] = rec["slots"]
                if rec["limit"] is not None:
                    ov["limit"] = rec["limit"]
                overrides[c] = ov

            # --- дифф со снапшотом: ушли / пришли / изменились ---
            gone = came = changed = []
            if SNAPSHOT_PATH.exists():
                try:
                    prev = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))
                    prev_rates = prev.get("rates") or {}

                    def sig(r):
                        return (r.get("autoDay"), r.get("autoMonth"), r.get("ebikeDay"),
                                r.get("bikeDay"), r.get("slots"), r.get("limit"))

                    gone = [c for c in prev_rates if c not in by_city]
                    came = [c for c in cities if c not in prev_rates]
                    changed = [c for c in cities
                               if c in prev_rates and sig(prev_rates[c]) != sig(by_city[c])]
                    if gone:
                        warn(f"{oid}: УШЛИ из таблицы ({len(gone)}): " + ", ".join(gone) +
                             " — убраны из вайтлиста, проверьте кампании.")
                    if came:
                        log(f"🆕 {oid}: новые города ({len(came)}): " +
                            ", ".join(came[:30]) + (" …" if len(came) > 30 else ""))
                    if changed:
                        log(f"🔁 {oid}: изменились ставки/лимиты ({len(changed)}): " +
                            ", ".join(changed[:30]) + (" …" if len(changed) > 30 else ""))
                    if not gone and not came and not changed:
                        log(f"✅ {oid}: дифф со снапшотом пуст — таблица как в прошлый раз.")
                except Exception as e:  # noqa: BLE001
                    log(f"{oid}: старый снапшот не прочитался ({e}) — дифф пропущен.")
            else:
                log(f"{oid}: снапшота ещё нет — создаём magnit.json (первый запуск).")

            summary.append(f"{oid}: {len(cities)} городов" +
                           (f", +{len(came)} новых" if came else "") +
                           (f", {len(changed)} изменилось" if changed else "") +
                           (f", {len(gone)} ушли" if gone else ""))

            # --- контроль «замёрзшей» таблицы: хэш по всем ставкам ---
            hash_source = "|".join(
                f"{c}:{js(by_city[c]['autoDay'])}/{js(by_city[c]['autoMonth'])}/"
                f"{js(by_city[c]['ebikeDay'])}/{js(by_city[c]['bikeDay'])}/"
                f"{'-' if by_city[c]['slots'] is None else by_city[c]['slots']}/"
                f"{'-' if by_city[c]['limit'] is None else by_city[c]['limit']}"
                for c in cities)
            hash_ = hashlib.sha256(hash_source.encode("utf-8")).hexdigest()[:16]
            prev_state = state.get(oid) or {}
            if prev_state.get("hash") == hash_ and prev_state.get("updatedAt"):
                age_days = (now - parse_iso(prev_state["updatedAt"])).total_seconds() / 86400
                if age_days > STALE_DAYS:
                    warn(f"{oid}: таблица не менялась уже {round(age_days)} дн. — возможно, "
                         f"рекламодатель пересоздал файл. Проверьте ссылку в брифе оффера!")
                else:
                    log(f"✅ {oid}: {len(cities)} городов, содержимое без изменений (хэш {hash_}).")
                state[oid] = {"hash": hash_, "updatedAt": prev_state["updatedAt"],
                              "cities": len(cities)}   # дату изменения не сбрасываем
            else:
                log(f"🔄 {oid}: содержимое таблицы изменилось "
                    f"(хэш {prev_state.get('hash') or '—'} -> {hash_}).")
                state[oid] = {"hash": hash_, "updatedAt": now_iso, "cities": len(cities)}

            # --- jobs.json: вайтлист = ВСЕ города таблицы, overrides = ставки+слоты ---
            if (offer.get("cities") or []) != cities or (offer.get("overrides") or {}) != overrides:
                offer["cities"] = cities
                offer["overrides"] = overrides
                if offer.get("geo") != "cities":
                    offer["geo"] = "cities"
                jobs_changed = True
                log(f"💾 {oid}: jobs.json — {len(cities)} городов, {len(overrides)} overrides.")
            else:
                log(f"{oid}: jobs.json уже актуален.")

            # --- снапшот magnit.json + топ для креативов (ставка × открытость) ---
            top = sorted(
                (dict(by_city[c], city=c) for c in cities if "score" in by_city[c]),
                key=lambda r: (-r["score"], -(r["autoDay"] or 0), ru_key(r["city"])))[:15]
            top = [{"rank": i + 1, "city": r["city"], "autoDay": r["autoDay"],
                    "score": r["score"], "limit": r["limit"]} for i, r in enumerate(top)]

            rates = {}
            for c in cities:
                r = by_city[c]
                rates[c] = {
                    "region": r["region"],
                    "autoDay": r["autoDay"], "autoMonth": r["autoMonth"],
                    "ebikeDay": r["ebikeDay"], "ebikeMonth": r["ebikeMonth"],
                    "bikeDay": r["bikeDay"], "bikeMonth": r["bikeMonth"],
                    "slots": r["slots"], "limit": r["limit"],
                    "openness": r["openness"], "score": r.get("score"),
                }
            snapshot = {
                "offer": oid,
                "source": "Тарифная таблица «Магнит Доставка» (Google Sheets рекламодателя)",
                "sheetUrl": cfg["sheet"],
                "formula": "score = ставка авто/день × открытость мест; открытость: "
                           "«без ограничений» = 1, «до N» = N/" + str(SLOTS_REF) + ", лимит не указан = 1",
                "updatedAt": now_iso[:10],
                "cityCount": len(cities),
                "cities": cities,
                "rates": rates,
                "top": top,
            }
            if SNAPSHOT_PATH.exists():
                try:
                    prev_snap = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))
                except Exception:
                    prev_snap = None
            else:
                prev_snap = None
            if prev_snap != snapshot:
                if not args.dry_run:
                    write_json(SNAPSHOT_PATH, snapshot)
                snapshot_written = True
                log(f"📸 {oid}: снапшот {SNAPSHOT_PATH.name} обновлён.")
            log(f"📊 {oid}: топ для креативов (ставка × открытость):")
            for t in top[:10]:
                log(f"   {str(t['rank']).rjust(2)}. {t['city']}: {t['autoDay']} ₽/день "
                    f"(score {t['score']}" + (f", {t['limit']}" if t["limit"] else "") + ")")
        else:
            # --- режим cities: только вайтлист городов ---
            col = find_city_column(rows, cfg.get("column"))
            if col == -1:
                warn(f"{oid}: не нашли колонку с городами — гео не меняем.")
                continue
            fresh_set = {normalize_city(r[col] if col < len(r) else "")
                         for r in rows[1:]}
            fresh_set.discard("")
            if not fresh_set:
                warn(f"{oid}: колонка пуста — гео не меняем.")
                continue
            existing = offer.get("cities") or []
            if set(existing) == fresh_set:
                fresh = list(existing)      # порядок не трогаем — меньше диффа
            else:
                fresh = sorted(fresh_set, key=ru_key)
            hash_ = hashlib.sha256("|".join(fresh).encode("utf-8")).hexdigest()[:16]
            prev_state = state.get(oid) or {}
            if prev_state.get("hash") == hash_ and prev_state.get("updatedAt"):
                age_days = (now - parse_iso(prev_state["updatedAt"])).total_seconds() / 86400
                if age_days > STALE_DAYS:
                    warn(f"{oid}: список городов не менялся {round(age_days)} дн. — "
                         f"проверьте ссылку на таблицу.")
                else:
                    log(f"✅ {oid}: {len(fresh)} городов, без изменений (хэш {hash_}).")
                state[oid] = {"hash": hash_, "updatedAt": prev_state["updatedAt"],
                              "cities": len(fresh)}
            else:
                log(f"🔄 {oid}: {len(existing)} -> {len(fresh)} городов (хэш {hash_}).")
                state[oid] = {"hash": hash_, "updatedAt": now_iso, "cities": len(fresh)}
            if (offer.get("cities") or []) != fresh:
                offer["cities"] = fresh
                if offer.get("geo") != "cities":
                    offer["geo"] = "cities"
                jobs_changed = True
            summary.append(f"{oid}: {len(fresh)} городов")

    if configured == 0:
        warn("Ни у одного оффера не настроена ссылка на таблицу — обновлять нечего.")

    # Точечные каталожные правки (вид занятости и пр.) — идемпотентно
    if apply_catalog_fixes(by_id):
        jobs_changed = True

    changed_paths = []
    if jobs_changed:
        jobs["updatedAt"] = now_iso[:10]
        if not args.dry_run:
            write_json(JOBS_PATH, jobs)
        changed_paths.append(JOBS_PATH)
        log("💾 jobs.json обновлён." + (" [dry-run: не записан]" if args.dry_run else ""))
    else:
        log("Гео без изменений — jobs.json не трогаем.")
    if snapshot_written:
        changed_paths.append(SNAPSHOT_PATH)
    # Состояние пишем всегда (как mjs), но в список «изменившихся» попадает,
    # только если содержимое реально отличается — иначе dry-run и git врут.
    state_changed = True
    if STATE_PATH.exists():
        try:
            state_changed = json.loads(STATE_PATH.read_text(encoding="utf-8")) != state
        except Exception:
            state_changed = True
    if not args.dry_run:
        write_json(STATE_PATH, state)
    if state_changed:
        changed_paths.append(STATE_PATH)

    if not args.dry_run:
        log(f"Готово за {datetime.now(timezone.utc).strftime('%H:%M:%S')} UTC. " +
            ("; ".join(summary) if summary else "нечего обновлять"))
    else:
        log("[dry-run] Файлы не записаны. Изменились бы: " +
            (", ".join(str(p.name) for p in changed_paths) if changed_paths else
             "ничего — каталог уже актуален") + "; запустите без --dry-run.")

    if args.push and not args.dry_run:
        message = "chore(geo): обновление из таблиц рекламодателей [python] — " + \
                  ("; ".join(summary) if summary else "без изменений")
        git_commit_and_push(changed_paths, message)
    elif not args.push:
        log("Подсказка: запустите с --push, чтобы сразу закоммитить и отправить на GitHub.")


if __name__ == "__main__":
    main()
