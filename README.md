# CINEDRIVE

[Русский](#русский) · [English](#english)

## Русский

**CINEDRIVE Native** — нативное приложение для просмотра фильмов и сериалов на центральном экране
BMW iDrive 7 (головное устройство MGU). Без браузера, Chromium, WebView и HTML: интерфейс рисуется
через протокол рендерера mgu-render, видео декодирует отдельный нативный плеер.

Что умеет: каталог TMDB (главная, фильмы, сериалы, мультфильмы, фильтр по году, жанру, рейтингу и стране), поиск с экранной клавиатурой,
карточка с актёрами, сезонами и сериями, поиск раздач через ваш парсер с указанием озвучки («Смотреть» открывает список), просмотр через ваш
TorrServer (http или https) во встроенном плеере, «Продолжить», закладки и история, настройки, режим
движения, отправка отчёта об ошибке разработчику («Сообщить разработчику»: сначала предпросмотр, отправка
только после вашего «Отправить»).

### Статус: экспериментальная версия 0.1.7

> **Версии 0.1.5, 0.1.6 и 0.1.7 на автомобиле не проверены.** По сообщению владельца, на 0.1.3 в машине фильм с https
> TorrServer открывается и появляется картинка, но она стоит на месте, время скачет на секунду туда и
> обратно, звука фильма нет. В 0.1.5 путь звука сделан заново; проверено это только на компьютере
> (0.1.4 не выпускалась, её изменения вошли в 0.1.5).
> Объяснение про DNS из 0.1.2 для этой машины не подтвердилось, почему не работала 0.1.1 — неизвестно.
> Остальное тоже: версия собрана и проверена только на компьютере
> (эмулятор, Docker, тестовые серверы-заглушки). Как она поведёт себя на головном устройстве —
> датчики стоянки, звук через динамики, аппаратное декодирование, сеть, установка через Store —
> никто ещё не измерял. Всё, что зависит от машины, написано по документации платформы и при
> сомнении выключается (нет картинки, программное декодирование, сообщение об ошибке).
> Ставьте на свой риск и настраивайте только на стоянке.

Известные ограничения и изменения: [CHANGELOG.md](CHANGELOG.md), текущее состояние: [STATUS.md](STATUS.md).
Что проверить владельцу автомобиля: [docs/CAR_TEST_PLAN.md](docs/CAR_TEST_PLAN.md). На ноутбуке весь путь
от мастера до просмотра с настоящим плеером проходит (25 шагов в Docker); на автомобиле не проверено
ничего, в том числе картинка на дисплее, звук в динамиках, аппаратное декодирование и датчик стоянки.

### Что нужно

**Контент не входит в приложение.** В нём нет источников, адресов серверов и учётных данных — все
поля по умолчанию пустые. Ключ TMDB для каталога встроен в сервис (с версии 0.1.1), вводить его не
нужно. Нужно своё:

- **парсер**: Jackett, JacRed или Prowlarr (адрес и ключ API, если нужен) — для поиска раздач;
- **TorrServer** (адрес, логин и пароль, если включены) — для воспроизведения.

Головное устройство должно видеть эти серверы по сети.

### Установка через MGU Store

1. В MGU Store добавьте источник **`usbkrapal/cinedrive`** в режиме **Releases**. Официальный
   источник Store не отключайте: из него приходят mgu-uplink, mgu-render и mgu-deploy.
2. Установите **CINEDRIVE**. Store сам поставит сервис `cinedrive-d` (каталог, настройки, поиск и
   плеер).
3. Перезагрузите головное устройство один раз, когда Store попросит.
4. Откройте CINEDRIVE: мастер первого запуска попросит парсер и TorrServer.

Подробно (обновление, откат, удаление): [docs/INSTALL.md](docs/INSTALL.md). Ни один из этих шагов
на автомобиле ещё не проверялся.

### Воспроизведение в движении

Настройка «Воспроизведение в движении» (Настройки → Видеоплеер):

- **«Пауза»** (по умолчанию) — когда машина едет, видео и звук ставятся на паузу;
- **«Только звук»** — картинка скрывается, звук продолжается;
- **«Видео в движении (для пассажиров)»** — только после того, как вы прочитаете и примете
  соглашение (экран согласия открывается только на стоянке). Режим включается при следующей
  остановке и не включается на ходу (как блокировка в RideTube). Отменить согласие или выключить
  режим можно в любой момент.

В режиме для пассажиров поиск и настройки доступны и на ходу; в «Пауза» и «Только звук» на ходу они закрыты.
С 0.1.3 текст соглашения новый (версия 2): согласие, данное в 0.1.2, нужно принять заново (на стоянке).
С 0.1.5 фильм идёт на весь экран, в режиме для пассажиров и в движении. Значки автомобиля вверху экрана при этом
закрыты, водитель должен следить за приборной панелью; касание экрана показывает их. Поэтому соглашение снова новое
(версия 3), его нужно принять заново на стоянке. Отключается в «Настройки → Видеоплеер → Видео на весь экран».

Если скорость или положение селектора неизвестны или устарели, приложение считает, что машина едет.
Водитель не должен смотреть видео во время движения; соблюдайте правила дорожного движения. Как эти
сигналы ведут себя в реальной машине, **не проверено**.

### Разработка

Нужны Node.js (любой ≥ 8.16.2; на машине — 8.16.2), Python 3, Docker (для `test/node8.sh` и нативного
кода).

```sh
python3 tools/fetch_kit.py      # один раз: закреплённый и проверенный по SHA-256 kit в .kit/
npm test                        # все тесты на текущем Node
sh test/node8.sh                # все тесты на настоящем Node 8.16.2 (Docker)
npm run emu                     # эмулятор: http://localhost:8077/
sh tests/e2e/run_docker.sh      # сквозной прогон с настоящим плеером (Docker, заглушки серверов)
```

Как устроено: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), решения: [docs/adr/](docs/adr/),
план: [docs/ROADMAP.md](docs/ROADMAP.md), правила для разработчиков: [CLAUDE.md](CLAUDE.md),
снимки экрана из эмулятора: [docs/screenshots/](docs/screenshots/).

Лицензия: MIT ([LICENSE](LICENSE)); сторонние компоненты (FFmpeg LGPL-2.1 в плеере, заголовки Intel MSDK MIT,
шрифт Inter OFL-1.1): [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); LGPL-файлы плеера (исходники FFmpeg, строка
configure, объектные файлы) публикуются в каждом релизе.
Продукт использует TMDB API, но не одобрен и не сертифицирован TMDB.

## English

**CINEDRIVE Native** is a native movie and TV app for the BMW iDrive 7 centre display (MGU head
unit). No browser, Chromium, WebView or HTML: the UI is drawn through the mgu-render renderer protocol
and video is decoded by a separate native player.

It offers a TMDB catalogue (home, movies, series, cartoons, a filter by year, genre, rating and country), search with an on-screen keyboard,
details with cast, seasons and episodes, source search through your parser («Смотреть» opens the list, with the
dubbing of each source), playback through your TorrServer (http or https) in the built-in player, continue watching,
bookmarks, history, settings, a driving mode, and error reports to the developer (preview first; sent only
after you press «Отправить»).

### Status: experimental 0.1.7

> **0.1.7 has not been run on a car, and neither has 0.1.5.** The owner ran 0.1.6 on the car (human report, recorded in
> CHANGELOG.md "0.1.7"): film sound in sync for every codec but about half a second of silence at every change of the
> sound file, some catalogue tiles stayed empty, «Отправить отчёт» was missing in Diagnostics; 0.1.7 is the answer to
> that report and has not been on a car. The owner reported that with 0.1.3 a film from an https TorrServer
> opens on the car and a picture appears, but it stands still, the shown time jumps back and forth by a
> second and there is no film sound. 0.1.5 has a new sound path, tested only on a laptop (0.1.4 was
> never published; its changes are part of 0.1.5). The 0.1.2
> DNS explanation was not confirmed for this car, and why 0.1.1 failed is unknown.
> Everything else is unverified too: the code was built and tested only on a laptop (emulator,
> Docker, mock servers). Its behaviour on the head unit (park signals, car audio, hardware decoding,
> network, Store install) has not been measured. Everything car-specific is written to the
> documented platform facts and fails safe (no picture, software decode, an error message). Install
> at your own risk and set it up only while parked.

Changes and known limitations: [CHANGELOG.md](CHANGELOG.md); current state: [STATUS.md](STATUS.md).
What a car owner should check: [docs/CAR_TEST_PLAN.md](docs/CAR_TEST_PLAN.md) (Russian). On a laptop the
whole path from the wizard to playback with the real player passes (25 steps in Docker); nothing is
verified on a car, including the picture on the display, speaker audio, hardware decode and the park
gate.

### Requirements

**No content is included.** The app ships with no sources, server addresses or credentials; every
such field is empty by default. The TMDB key for the catalogue is built into the service (since
0.1.1); you do not enter one. You need your own:

- **parser**: Jackett, JacRed or Prowlarr (address and API key if needed) to find sources;
- **TorrServer** (address, login and password if enabled) for playback.

The head unit must be able to reach these servers.

### Install through the MGU Store

1. In the MGU Store add the source **`usbkrapal/cinedrive`** in **Releases** mode. Keep the official
   Store source: it provides mgu-uplink, mgu-render and mgu-deploy.
2. Install **CINEDRIVE**. The Store installs the `cinedrive-d` service (catalogue, settings, search,
   player) as a dependency.
3. Restart the head unit once when the Store asks.
4. Open CINEDRIVE: the first-run wizard asks for the parser and the TorrServer.

Details (update, rollback, uninstall): [docs/INSTALL.md](docs/INSTALL.md). None of these steps has
been tried on a car yet.

### Playback while driving

Setting «Воспроизведение в движении» (Settings → «Видеоплеер»; the English UI is partial and shows
some labels in Russian):

- **Pause** (default): video and sound pause while the car moves;
- **Audio only**: the picture is hidden, sound goes on;
- **Video while driving (for passengers)**: only after you read and accept the agreement (the consent
  page opens only while parked). The mode arms at the next stop and never while moving (like the
  RideTube drive lock). You can revoke the consent or switch the mode off at any time.

In the passenger mode Search and Settings also work while moving; in Pause and Audio only they stay blocked.
Since 0.1.3 the agreement has a new version (2): a consent given in 0.1.2 must be accepted again (parked).
Since 0.1.5 the film is full screen, in the passenger mode also while moving. It covers the car's icons at the top of
the screen, so the driver must rely on the instrument cluster; a touch shows them. The agreement is therefore new again
(version 3) and must be accepted again while parked. Off switch: Settings → «Видеоплеер» → «Видео на весь экран».

Unknown or stale speed or gear selector values count as driving. The driver must not watch video while
driving; obey traffic law. How these signals behave in a real car is **not verified**.

### Development

Requires Node.js (any ≥ 8.16.2; the car runs 8.16.2), Python 3, and Docker for `test/node8.sh` and
native code.

```sh
python3 tools/fetch_kit.py      # once: pinned, SHA-256-verified kit in .kit/
npm test                        # whole suite on the current Node
sh test/node8.sh                # whole suite on real Node 8.16.2 (Docker)
npm run emu                     # emulator at http://localhost:8077/
sh tests/e2e/run_docker.sh      # end-to-end run with the real player (Docker, mock servers)
```

Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), decisions: [docs/adr/](docs/adr/), plan:
[docs/ROADMAP.md](docs/ROADMAP.md), working rules: [CLAUDE.md](CLAUDE.md), emulator screenshots:
[docs/screenshots/](docs/screenshots/).

Licence: MIT ([LICENSE](LICENSE)); third-party components (FFmpeg LGPL-2.1 in the player, Intel MSDK headers MIT,
Inter OFL-1.1): [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); the player's LGPL files are assets of each release.
This product uses the TMDB API but is not endorsed or certified by TMDB.
