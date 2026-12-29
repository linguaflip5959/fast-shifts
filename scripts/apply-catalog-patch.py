#!/usr/bin/env python3
"""Применяет каталожный патч scripts/patch-payload.json к jobs.json (+ файловые патчи).

Идемпотентен: при повторном запуске без изменений файлы не переписываются.
Запускается workflow .github/workflows/catalog-patch.yml (push по пути патча
или ручной запуск workflow_dispatch). Изменения коммитит catalog-bot.
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JOBS = os.path.join(ROOT, "jobs.json")
PAYLOAD = os.path.join(ROOT, "scripts", "patch-payload.json")

REQUIRED_FIELDS = ("id", "title", "url", "pay")


def fail(msg):
    print("::error::" + msg)
    sys.exit(1)


def main():
    with open(JOBS, encoding="utf-8") as f:
        data = json.load(f)
    with open(PAYLOAD, encoding="utf-8") as f:
        payload = json.load(f)

    offers = data.get("offers", [])
    by_id = {o["id"]: o for o in offers}
    changed = []

    # 1. Флаги активности (быстрое вкл/выкл карточек)
    for oid, active in (payload.get("setActive") or {}).items():
        if oid not in by_id:
            fail(f"setActive: оффер {oid} не найден в jobs.json")
        if by_id[oid].get("active") != active:
            by_id[oid]["active"] = active
            changed.append(f"active={active}: {oid}")

    # 2. Точечные правки полей
    for oid, fields in (payload.get("setFields") or {}).items():
        if oid not in by_id:
            fail(f"setFields: оффер {oid} не найден в jobs.json")
        for k, v in fields.items():
            if by_id[oid].get(k) != v:
                by_id[oid][k] = v
                changed.append(f"{oid}.{k} обновлено")

    # 3. Замена карточек целиком (на месте в списке offers, позиция сохраняется)
    for oid, card in (payload.get("replaceCards") or {}).items():
        if card.get("id") != oid:
            fail(f"replaceCards: id карточки ({card.get('id')}) != ключу ({oid})")
        if oid in by_id:
            if by_id[oid] != card:
                for i, o in enumerate(offers):
                    if o["id"] == oid:
                        offers[i] = card
                        break
                by_id[oid] = card
                changed.append(f"карточка заменена: {oid}")
        else:
            offers.append(card)
            by_id[oid] = card
            changed.append(f"карточка добавлена: {oid}")

    # 4. Вставка новых карточек после заданной
    for item in (payload.get("insertCards") or []):
        card, after = item["card"], item.get("afterId")
        cid = card["id"]
        if cid in by_id:
            if by_id[cid] != card:
                for i, o in enumerate(offers):
                    if o["id"] == cid:
                        offers[i] = card
                        break
                by_id[cid] = card
                changed.append(f"карточка заменена (уже была): {cid}")
            continue
        idx = None
        for i, o in enumerate(offers):
            if o["id"] == after:
                idx = i + 1
                break
        if idx is None:
            idx = len(offers)
            print(f"::warning::{after} не найден — карточка {cid} добавлена в конец")
        offers.insert(idx, card)
        by_id[cid] = card
        changed.append(f"карточка вставлена после {after}: {cid}")

    # 5. Дата обновления каталога
    upd = payload.get("updatedAt")
    if upd and data.get("updatedAt") != upd:
        data["updatedAt"] = upd
        changed.append(f"updatedAt = {upd}")

    # 6. Валидация
    ids = [o["id"] for o in offers]
    if len(ids) != len(set(ids)):
        fail("дубликаты id после патча")
    for o in offers:
        for fld in REQUIRED_FIELDS:
            if not o.get(fld):
                fail(f"оффер {o.get('id')}: пустое поле {fld}")

    # 7. Запись jobs.json (если изменился)
    if changed:
        data["offers"] = offers
        with open(JOBS, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        print("jobs.json обновлён:")
        for c in changed:
            print("  -", c)
    else:
        print("jobs.json: изменений нет")

    # 8. Файловые патчи (точные замены строк)
    for fp in (payload.get("filePatches") or []):
        path = os.path.join(ROOT, fp["path"])
        if not os.path.exists(path):
            print(f"::warning::filePatch: {fp['path']} не найден — пропущен")
            continue
        with open(path, encoding="utf-8") as f:
            text = f.read()
        if fp["replace"] in text:
            print(f"{fp['path']}: уже пропатчен")
            continue
        if fp["find"] not in text:
            print(f"::warning::filePatch: строка-образец не найдена в {fp['path']} — пропущен")
            continue
        text = text.replace(fp["find"], fp["replace"])
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        changed.append(f"filePatch: {fp['path']}")

    if not changed:
        print("Патч уже применён — коммит не нужен.")
    else:
        print(f"Итого изменений: {len(changed)}")


if __name__ == "__main__":
    main()
