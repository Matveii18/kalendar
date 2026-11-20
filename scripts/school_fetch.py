"""Скачивает расписание класса с сайта колледжа и отправляет его в Supabase (функция school).

Запускается из GitHub Actions (.github/workflows/school.yml): сайт колледжа не пускает серверы Supabase.
Логин и пароль берутся из секретов GitHub. Логи репозитория открыты всем, поэтому
скрипт печатает только служебные сообщения и количество уроков, без содержимого страниц.
"""

import http.cookiejar
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://osp2.stadt-koeln.de"
FUNC = "https://iqxlgaefulwklbsmecym.supabase.co/functions/v1/school"

school = (os.environ.get("COLLEGE_SCHOOL") or "175031").strip()
user = (os.environ.get("COLLEGE_USER") or "").strip()
password = os.environ.get("COLLEGE_PASSWORD") or ""
class_name = (os.environ.get("COLLEGE_CLASS") or "2659").strip()
token = (os.environ.get("SCHOOL_PUSH_TOKEN") or "").strip()
if not (user and password and token):
    print("Секреты COLLEGE_USER, COLLEGE_PASSWORD и SCHOOL_PUSH_TOKEN ещё не добавлены в GitHub")
    sys.exit(0)
force = os.environ.get("FORCE") == "1"


def call_func(method, data=None):
    req = urllib.request.Request(
        FUNC + ("?due" if method == "GET" else ""),
        data=json.dumps(data).encode() if data is not None else None,
        method=method,
        headers={"x-school-token": token, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


if not force and not call_func("GET").get("due"):
    print("По графику проверять пока рано")
    sys.exit(0)

jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
opener.addheaders = [("User-Agent", "Mozilla/5.0 (Kalendar schedule check)")]


def get(path, referer=None):
    # Страницы расписания сайт отдаёт только внутри рамки, то есть с адресом страницы-родителя
    # в заголовке Referer; без него перекидывает на страницу с кнопкой Schülerplan
    req = urllib.request.Request(BASE + path, headers={"Referer": BASE + referer} if referer else {})
    with opener.open(req, timeout=30) as r:
        final = r.geturl()
        if "login.php" in final:
            raise SystemExit(f"Сайт колледжа не пустил на {path}: проверь логин и пароль в секретах GitHub")
        if path.startswith("/untis/") and "/untis/" not in final:
            raise SystemExit(f"Сайт колледжа не отдал страницу расписания {path.rsplit('/', 1)[-1]}, а перекинул на {urllib.parse.urlparse(final).path}")
        return r.read().decode("cp1252")


# Сайт колледжа иногда минуту-другую не отвечает. Пробуем несколько раз, а если он так и не ответил,
# завершаемся без ошибки: через 5 минут запуск повторится, и GitHub не шлёт письмо о сбое.
for attempt in range(3):
    try:
        opener.open(BASE + "/login.php", timeout=30).read()
        break
    except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
        print(f"Сайт колледжа не ответил (попытка {attempt + 1} из 3): {getattr(e, 'reason', e)}", flush=True)
        if attempt < 2:
            time.sleep(15)
else:
    print("::warning::Сайт колледжа сейчас недоступен, проверка будет при следующем запуске")
    sys.exit(0)
form = urllib.parse.urlencode({"schulnummer": school, "benutzername": user, "passwort": password}).encode()
with opener.open(BASE + "/process.php", data=form, timeout=30) as r:
    r.read()
    after_login = r.geturl()
if "login.php" in after_login:
    # Сайт возвращает на вход с флагами ошибок в адресе (там же и пароль, поэтому адрес не печатаем)
    q = urllib.parse.parse_qs(urllib.parse.urlparse(after_login).query)
    hidden = {"pw", "hash", "hash2", "benutzername", "passwort"}
    flags = {k: v[0] for k, v in q.items() if k not in hidden}
    print("Вход не удался, ответ сайта:", ", ".join(f"{k}={v}" for k, v in flags.items()) or "без пояснений", flush=True)
    print("Номер школы в секретах:", "задан" if os.environ.get("COLLEGE_SCHOOL") else "не задан, взят 175031",
          f"(цифр: {sum(c.isdigit() for c in school)})", flush=True)
    raise SystemExit("Сайт колледжа не принял логин и пароль из секретов GitHub")
get("/schueler.php", referer="/intern.php")  # кнопка Schülerplan

folder = f"/untis/{school}/schueler"
frameset = f"{folder}/default.htm"
get(frameset, referer="/schueler.php")
nav = get(f"{folder}/frames/navbar.htm", referer=frameset)

classes = re.search(r"var\s+classes\s*=\s*\[([^\]]*)\]", nav)
names = re.findall(r"""["']([^"']*)["']""", classes.group(1)) if classes else []
if class_name not in names:
    # Сведения для разбора: список классов не секретный, страницу целиком не печатаем
    print(f"Страница навигации: {len(nav)} символов, классов найдено: {len(names)}", flush=True)
    print("Первые классы:", ", ".join(names[:8]) or "—", flush=True)
    print("Есть ли в странице 'classes':", "да" if "classes" in nav else "нет",
          "| заголовок:", (re.search(r"<title>(.*?)</title>", nav, re.S | re.I) or [None, "—"])[1].strip()[:60], flush=True)
    raise SystemExit(f"Класс {class_name} не найден на сайте")
page = f"c{names.index(class_name) + 1:05d}.htm"

week_select = re.search(r'<select[^>]*name\s*=\s*"?week"?[^>]*>(.*?)</select>', nav, re.S | re.I)
weeks = re.findall(r'<option[^>]*value\s*=\s*"?(\d+)"?', week_select.group(1), re.I) if week_select else []
if not weeks:
    raise SystemExit("На сайте не нашлось ни одной недели")

pages = [{"week": w, "html": get(f"{folder}/{w}/c/{page}", referer=frameset)} for w in weeks]
result = call_func("POST", {"nav": nav, "pages": pages})
if not result.get("ok"):
    raise SystemExit(f"Supabase не принял расписание: {result.get('error')}")

for w in result.get("weeks", []):
    print(f"Неделя с {w['monday']}: уроков {w['lessons']}{', есть изменения' if w['changed'] else ''}, отменённых записей {w.get('cancelled', 0)}, замен {w.get('replaced', 0)}")
