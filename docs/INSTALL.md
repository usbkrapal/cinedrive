<!-- SPDX-License-Identifier: MIT -->
# CINEDRIVE: установка / Installation

> **Экспериментальная версия 0.1.x (сейчас 0.1.7). Не проверена на автомобиле.** Всё ниже собрано и проверено
> только на ноутбуке (эмулятор) и в Docker. Поведение на головном устройстве (BMW iDrive 7, MGU)
> никто ещё не измерял. Ставьте на свой риск и только на стоянке.
>
> **Experimental 0.1.x. Not verified on a car.** Everything below was built and tested only on a
> laptop (emulator) and in Docker. Nobody has measured it on a head unit yet. Install at your own
> risk, parked.

В комплекте нет контента, серверов и адресов. Ключ TMDB для каталога встроен в сервис (с 0.1.1,
ADR-0026), вводить его не нужно. Всё остальное указываете вы: свой парсер (Jackett, JacRed или
Prowlarr) и свой TorrServer. / Nothing is included: no content, servers or addresses. The TMDB key
for the catalogue is built into the service (since 0.1.1, ADR-0026); you do not enter one. You enter
your own parser and your own TorrServer.

---

## Русский

### Что ставится

| Компонент | Что это |
|---|---|
| **CINEDRIVE** (приложение) | экран, меню, плеер на дисплее; сеть ему не нужна |
| **cinedrive-d** (сервис) | фоновый сервис: Core (каталог, настройки, поиск источников) и плеер. Ставится автоматически как зависимость |
| mgu-uplink ≥ 0.7.3, mgu-render ≥ 0.6.11, mgu-deploy ≥ 0.7.17 | платформа Store; ставятся автоматически |

### Установка

1. В MGU Store добавьте источник **`usbkrapal/cinedrive`** в режиме **Releases** (раздел Releases
   репозитория на GitHub). Официальный источник Store не отключайте: из
   него приходят mgu-uplink, mgu-render и mgu-deploy.
2. Установите **CINEDRIVE**. Store сам поставит сервис `cinedrive-d` и платформенные компоненты.
3. **Перезагрузите головное устройство один раз**, когда Store попросит. Сервисы инструментов
   разрешаются (recmgr) только со следующего запуска. До перезагрузки сервис может быть
   недоступен: каталог не загрузится.
4. Откройте CINEDRIVE. Сервис ждёт, пока приложение получит свой uid, и запускается сам.

### Первый запуск (мастер)

Мастер открывается, пока не настроены ни парсер, ни TorrServer. Шага с ключом TMDB нет (он встроен
с 0.1.1): вы вводите только адреса своего парсера и TorrServer. Всё вводится экранной клавиатурой, на стоянке:

1. Язык.
2. Способ: «Быстро: два адреса» (адрес JacRed и адрес TorrServer), «Пошагово» или «Позже».
3. Парсер: тип (Jackett / JacRed / Prowlarr), адрес, ключ API (если нужен).
4. TorrServer: адрес, логин и пароль (если включены).
5. Воспроизведение: продолжать с места остановки, следующая серия, максимальное качество.

Кнопка «Проверить» в настройках проверяет сохранённую запись. Ключи и пароли хранятся только в
сервисе (`/var/opt/cinedrive-d/state`, доступ только у uid сервиса) и не пишутся в журналы.

**TorrServer по https** (0.1.3): адрес можно указать как `https://…`; видео идёт через ретранслятор в
сервисе (ADR-0029). Проверено на компьютере с настоящим TorrServer, **на автомобиле не проверено**.

**Сообщить разработчику** (0.1.3, ADR-0028): кнопка показывает текст отчёта и отправляет его только после
вашего «Отправить», только на стоянке. Адрес ретранслятора добавляется в сборку; в сборке без него отчётов нет.

**В движении**: по умолчанию видео ставится на паузу. Настройка «Воспроизведение в движении»:
«Пауза» / «Только звук» / «Видео в движении (для пассажиров)» — последний режим только после
вашего согласия и включения на стоянке (ADR-0020). Только в этом режиме поиск и настройки открываются на
ходу. Соглашение в 0.1.3 новой версии: согласие из 0.1.2 нужно принять заново. В 0.1.5 (фильм на весь экран) версия снова новая, 3:
после обновления режим для пассажиров выключен, пока вы не примете соглашение на стоянке. Если скорость или передача неизвестны, система
считает, что машина едет.

### Обновление

Насколько мы понимаем (выведено из других проектов, **на автомобиле не проверено**), Store ставит
новую версию рядом со старой и переключает на неё. Данные должны сохраняться: настройки, ключи,
закладки, история и позиции лежат в `/var/opt/cinedrive-d/state`, а не в папке приложения, и
обновление эту папку не трогает; на автомобиле это **не проверено**. После обновления перезагрузка
обычно не нужна (сервис уже разрешён); если Store попросит — согласитесь.

**С 0.1.6 на 0.1.7:** обновите CINEDRIVE и `cinedrive-d` вместе (версии должны совпадать): звук фильма в 0.1.7
идёт только напрямую из сервиса в звуковую систему машины (поток PCM в SmartX), а не через медиаплеер BMW, и
старое приложение с новым сервисом (или наоборот) останется без звука. Настройки для звука нет и выбирать ничего не
нужно. Если звука нет, на экране плеера написана причина («Нет звука: …»); фильм при этом продолжает идти.
Пришлите отчёт («Диагностика» → «Отправить отчёт», на стоянке): в нём строки `pcm:`, по которым видно, что
произошло. Название и постер на приборах показываются всегда (настройка убрана). На автомобиле 0.1.7 **не
проверена**: слышен ли звук вообще, через какой выход, задержка относительно картинки — всё неизвестно.

**С 0.1.5 на 0.1.6:** обновите CINEDRIVE и `cinedrive-d` вместе (версии должны совпадать). Данные и настройки сохраняются. Новое в 0.1.6: https без остановок (отдельный процесс, настройка «TLS 1.2 для TorrServer», по умолчанию выключена), звук AC3, E-AC3, DTS и другие, постеры в progressive JPEG, а также выключенный по умолчанию эксперимент «Название и постер на приборах (экспериментально)». Плееру 0.1.6 нужна glibc 2.27 ровно (0.1.5 хватало 2.17). На автомобиле 0.1.6 не проверена. Подробности: CHANGELOG.md.

**С 0.1.3 на 0.1.5** (0.1.4 не выпускалась): обновите CINEDRIVE и `cinedrive-d` вместе. Раздел «Аниме» теперь в «Фильтре»
(«Аниме-сериалы»), «Смотреть» открывает список источников и сама ничего не запускает.

### Откат

Если новая версия работает хуже, откатите её в Store, пока предыдущая версия хранится там
(так описывают Store другие проекты; сами мы откат на автомобиле не проверяли). Данные в
`state/` при этом не трогаются; совместимость старой версии с данными новой не проверена.

### Удаление

Удалите в Store сначала **CINEDRIVE**, затем **cinedrive-d** (если он больше ничему не нужен).
Удаляется ли при этом папка данных `/var/opt/cinedrive-d/state`, пока **неизвестно**. Если вы хотите
стереть ключи и пароли, сначала очистите их в «Настройки» (пустое значение удаляет секрет) и
нажмите «Очистить кэш».

### Известные ограничения 0.1.x

- Ничего не проверено на автомобиле: датчик стоянки, звук через динамики, аппаратное декодирование,
  права на файлы и сокеты, монтирование tmpfs, перезапуски сервиса, порядок шагов установки в Store
  (проверка установки написана так, чтобы от него не зависеть).
- Плеер в тестах на ноутбуке воспроизводит: каталог, поиск, источники и просмотр проходят от
  мастера до возобновления после перезапуска сервиса (25 шагов, с настоящим плеером в Docker). На
  автомобиле **не проверено**: картинка на дисплее (op 19, файл кадров), звук в динамиках (с 0.1.7 —
  поток PCM в SmartX; в тестах он пишется в поддельное устройство, его никто не слышит) и синхронизация с картинкой,
  аппаратное декодирование (MSDK проверено только против заглушки; программное декодирование H.264
  может не справляться с нагрузкой процессора), датчик стоянки.
- https TorrServer (ретранслятор в Core): на 0.1.3 в машине фильм открылся, но картинка стояла и звука не
  было (сообщение владельца). Исправление в 0.1.5 на автомобиле не проверялось.
- HEVC и разрешение выше 1080p ограничены. Звук AC3, E-AC3, DTS и другие плеер с 0.1.6 переводит в стерео AAC
  (ADR-0033); в машине это не проверено: нагрузка на процессор, нагрев и громкость неизвестны.
- Интернет для сервиса идёт только через mgu-uplink (uid сервиса 3941 и 3942). У mgu-uplink нет
  своего DNS: в 0.1.1 имена TMDB и парсеров на машине не находились (работали только IP-адреса).
  В 0.1.2 имена ищутся через DNS-серверы mgu-uplink, если есть файл lease. По сообщению владельца, на его
  машине с 0.1.2 Core этот файл не нашёл и имена разрешились системным DNS, так что объяснение 0.1.2 не
  подтвердилось, а причина сбоя 0.1.1 неизвестна. Если
  «Проверить» всё ещё пишет про DNS, убедитесь, что mgu-uplink в сети, или укажите парсер и
  TorrServer по IP-адресу.
- Каталог TMDB не открывается в вашей сети: «Настройки → TMDB → Другой DNS для TMDB» (или кнопка «Попробовать
  другой DNS» на Главной). Помогает, если дело в ответах DNS; не помогает, если заблокирован сам адрес. Свой адрес
  TMDB указать больше нельзя: так ключ не уйдёт на чужой сервер. Сохранённый раньше адрес удаляется.
- Неожиданное падение приложения стирает его папку на устройстве (правило MainApp); поэтому всё
  важное хранится в сервисе.

---

## English

### What gets installed

| Component | What it is |
|---|---|
| **CINEDRIVE** (app) | screens, menus, player on the display; needs no network |
| **cinedrive-d** (tool) | background service: Core (catalogue, settings, source search) and the player. Installed automatically as a dependency |
| mgu-uplink ≥ 0.7.3, mgu-render ≥ 0.6.11, mgu-deploy ≥ 0.7.17 | Store platform, installed automatically |

### Install

1. In MGU Store add the source **`usbkrapal/cinedrive`** as **Releases** (the repository's GitHub
   Releases). Keep the official Store source: it provides mgu-uplink, mgu-render and
   mgu-deploy.
2. Install **CINEDRIVE**. The Store installs the `cinedrive-d` tool and the platform components.
3. **Restart the head unit once** when the Store asks. Tool services are whitelisted by recmgr only
   from the next start. Until then the service may be unavailable and the catalogue will not load.
4. Open CINEDRIVE. The service waits until the app has its uid and then starts by itself.

### First run (wizard)

The wizard opens while no parser and no TorrServer are configured. There is no TMDB key step (the key
is built in since 0.1.1); you only enter your own parser and TorrServer addresses. Everything is typed on the on-screen keyboard, parked:
language; how («quick: two addresses» = a JacRed and a TorrServer address / step by step / later);
parser (type, address, API key); TorrServer (address, login,
password); playback (resume, next episode, maximum quality). «Проверить» (Test) in Settings tests the
saved entry. Keys and passwords live only in the service's state dir (readable only by the service
uid) and are never logged.

**https TorrServer** (0.1.3): you may enter `https://…`; video goes through a relay in the service
(ADR-0029). Tested on a laptop with a real TorrServer, **not verified on a car**.

**Report to the developer** (0.1.3, ADR-0028): the button shows the report text and sends it only after you
press «Отправить», parked only. The relay address is added by the release build; a build without it has no
reports.

**While driving** video pauses by default. The setting offers Pause / Audio only / Video while
driving (for passengers); the last needs your consent and arming while parked (ADR-0020). Only that mode opens Search and Settings
while moving. The agreement has a new version in 0.1.3: accept it again if you consented in 0.1.2. 0.1.5 (full-screen
film) has a new one again, version 3: the passenger mode is off until you accept it while parked. Unknown
speed or gear counts as driving.

### Update

As far as we know (inferred from other projects, **not verified on a car**), the Store installs the
new version next to the old one and switches to it. Your data should be kept: settings, keys,
bookmarks, history and positions are in `/var/opt/cinedrive-d/state`, not in the app folder, and an
update does not touch that folder; this is **not verified on a car**. An update normally needs no
restart; accept one if the Store asks.

**From 0.1.6 to 0.1.7:** update CINEDRIVE and `cinedrive-d` together (the versions must match): in 0.1.7 the film's
sound goes only directly from the service into the car's sound system (one PCM stream into SmartX), not through BMW's
media player, and an old app with a new service (or the other way round) stays silent. There is no sound setting and
nothing to choose. If there is no sound, the player screen names the reason («Нет звука: …»); the film goes on. Send
a report (Diagnostics → «Отправить отчёт», parked): its `pcm:` lines show what happened. Title and poster on the
instrument cluster are always on (the setting is gone). 0.1.7 is **not verified on a car**: whether the sound is
audible at all, through which output, its delay against the picture are all unknown.

**From 0.1.5 to 0.1.6:** update CINEDRIVE and `cinedrive-d` together (the versions must match). Your data and settings are kept. New in 0.1.6: https films without stops (a separate process, setting «TLS 1.2 для TorrServer», off by default), AC3, E-AC3, DTS and other sound, progressive JPEG posters, and the experiment «Название и постер на приборах (экспериментально)», off by default. The 0.1.6 player needs exactly glibc 2.27 (0.1.5 needed 2.17). 0.1.6 was later run on a car by the owner (human report, CHANGELOG.md "0.1.7"); 0.1.7 has not been. Details: CHANGELOG.md.

**From 0.1.3 to 0.1.5** (0.1.4 was never published): update CINEDRIVE and `cinedrive-d` together. «Аниме» is now a preset in
«Фильтр»; «Смотреть» opens the list of sources and starts nothing by itself.

### Rollback

Roll back in the Store while it keeps the previous version (as other Store projects describe it; we
have not tested a rollback on a car). Data in `state/` is not touched; whether an older version reads data written by a newer one is
untested.

### Uninstall

Remove **CINEDRIVE** in the Store, then **cinedrive-d** if nothing else needs it. Whether this deletes
`/var/opt/cinedrive-d/state` is **unknown**. To erase keys and passwords, clear them in Settings first
(an empty value deletes a secret) and use «Очистить кэш» (Clear cache).

### Known limits of 0.1.x

- Nothing is verified on a car: park gate, speaker audio, hardware decode, file and socket
  permissions, the tmpfs mount, service restarts, the order of the Store's install steps (the
  install check is written not to depend on it).
- The player does play in desk tests: catalogue, search, sources and playback run from the wizard to
  resume after a service restart (25 steps, also with the real player in Docker). **Not verified on a
  car**: the picture on the display (op 19, frame file), speaker audio (since 0.1.7 one PCM stream into SmartX;
  the desk tests write it into a FAKE device nobody hears) and A/V sync, hardware decode (MSDK was only tested against a fake;
  software H.264 may exceed the CPU budget), the park-gate signals.
- https TorrServer relay: with 0.1.3 a film opened on the car, but the picture stood still without sound
  (owner report). The fix in 0.1.5 has not been tried on a car.
- HEVC and above-1080p are gated. Since 0.1.6 the player turns AC3, E-AC3, DTS and other sound into stereo AAC
  (ADR-0033); not checked on a car: CPU load, heat and loudness are unknown.
- The service reaches the internet only through mgu-uplink (service uids 3941 and 3942). mgu-uplink
  provides no name resolver, so 0.1.1 could not resolve TMDB and parser host names on the car (only
  IP addresses worked). 0.1.2 resolves names through the uplink's lease DNS when a lease file exists. The owner reported that
  on their car Core found no lease file and names resolved through the system DNS, so the 0.1.2
  explanation was not confirmed and why 0.1.1 failed is unknown. If «Проверить» still shows «DNS», check that mgu-uplink is online, or enter parser and
  TorrServer by IP address.
- TMDB does not open in your network: Settings → TMDB → «Другой DNS для TMDB» (Another DNS for TMDB), or the button on
  Home. It helps when the DNS answers are the problem, not when the address itself is blocked. Your own TMDB address
  can no longer be entered, so the key cannot go to another server; a stored one is removed.
- An unexpected app crash wipes the app folder on the unit (MainApp rule); durable data lives in
  the service.

### For developers

Build and release steps: [release/README.md](../release/README.md). Design: ADR-0024. Car checks (Russian):
[CAR_TEST_PLAN.md](CAR_TEST_PLAN.md). Licences: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md); the
player's LGPL files (FFmpeg source, configure line, relink objects) are assets of every release.
