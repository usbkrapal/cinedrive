#!/bin/sh
# SPDX-License-Identifier: MIT
# CINEDRIVE desktop simulator: one command, then use the app in a browser. README.md (Russian) has the details.
#   sh dev/simulator/simulator.sh start [--demo] [--key-package cinedrive-d@X.tgz] [--release DIR] [--code DIR]
#                                       [--player FILE] [--state DIR] [--port N] [--no-open]
#   sh dev/simulator/simulator.sh stop | status | log | reset [--state DIR]
# The TMDB key (CINEDRIVE_TMDB_KEY or the package) goes through a pipe into the container's memory: it is in no
# argument, file, image or log.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
NAME=cinedrive-simulator
CODE=${CINEDRIVE_SIM_CODE:-$HERE/../..}
STATE=${CINEDRIVE_SIM_STATE:-$HOME/CINEDRIVE-simulator}
PORT=${CINEDRIVE_SIM_PORT:-8765}
RELEASE=''; PLAYER=''; KEYPKG=''; MODE=normal; OPEN=1
KEY=${CINEDRIVE_TMDB_KEY:-}
unset CINEDRIVE_TMDB_KEY

die() { echo "$*" >&2; exit 1; }
usage() { die "Команды: simulator.sh start [--demo] [--key-package ФАЙЛ] [--release ПАПКА] [--port N] | stop | status | log | reset"; }
CMD=${1:-}; [ -n "$CMD" ] || usage; shift
while [ $# -gt 0 ]; do
    case $1 in
        --demo) MODE=demo ;;
        --no-open) OPEN='' ;;
        --code|--release|--player|--key-package|--state|--port)
            [ $# -ge 2 ] || die "После $1 нужно значение."
            case $1 in --code) CODE=$2 ;; --release) RELEASE=$2 ;; --player) PLAYER=$2 ;; --key-package) KEYPKG=$2 ;; --state) STATE=$2 ;; --port) PORT=$2 ;; esac
            shift ;;
        *) usage ;;
    esac
    shift
done
case $PORT in ''|*[!0-9]*) die "Порт должен быть числом." ;; esac
[ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "Порт должен быть от 1024 до 65535."
case $STATE in /*) ;; *) STATE=$(pwd)/$STATE ;; esac
URL="http://localhost:$PORT/?panel=bottom"

need_docker() {
    command -v docker >/dev/null 2>&1 || die "Не найден Docker. Установите: brew install docker colima, затем выполните: colima start"
    if [ -z "${DOCKER_HOST:-}" ]; then
        for s in "$HOME/.colima/default/docker.sock" "$HOME/.docker/run/docker.sock" /var/run/docker.sock; do
            if [ -S "$s" ] && DOCKER_HOST="unix://$s" docker version >/dev/null 2>&1; then DOCKER_HOST="unix://$s"; export DOCKER_HOST; break; fi
        done
    fi
    if [ -z "${DOCKER_HOST:-}" ] || ! docker version >/dev/null 2>&1; then
        die "Docker не запущен. Выполните: colima start
и повторите команду."
    fi
    # an empty client config of our own: a leftover Docker Desktop login helper would break public downloads
    DOCKER_CONFIG=$(mktemp -d); export DOCKER_CONFIG
    trap 'rm -rf "$DOCKER_CONFIG"' EXIT
}
running() { [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ]; }
into() { docker exec -i "$NAME" sh -c "$1"; }
pack() { COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -chf - "$@"; }

start() {
    need_docker
    if running; then
        old=$(docker inspect -f '{{index .Config.Labels "cinedrive.port"}}' "$NAME")
        echo "Симулятор уже работает: http://localhost:$old/?panel=bottom"
        echo "Чтобы запустить с другими параметрами, сначала остановите его: simulator.sh stop"
        [ -z "$OPEN" ] || open "http://localhost:$old/?panel=bottom"
        return
    fi
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1 || nc -z ::1 "$PORT" >/dev/null 2>&1; then
        die "Порт $PORT занят другой программой. Запустите с другим портом, например: simulator.sh start --port $((PORT + 1))"
    fi
    [ -f "$CODE/dev/emu.js" ] || die "В папке $CODE нет кода CINEDRIVE (dev/emu.js). Укажите её: --code ПАПКА"
    CODE=$(cd "$CODE" && pwd)
    [ -f "$CODE/.kit/kit/tools/emu.js" ] || die "Не скачан эмулятор. Один раз выполните: python3 \"$CODE/tools/fetch_kit.py\""
    tool=''; app=''
    if [ -n "$RELEASE" ]; then
        for f in "$RELEASE"/cinedrive-d@*.tgz; do tool=$f; done
        for f in "$RELEASE"/cinedrive@*.tgz; do app=$f; done
        [ -f "$tool" ] && [ -f "$app" ] || die "В папке $RELEASE нужны оба файла релиза: cinedrive@X.tgz и cinedrive-d@X.tgz"
    else
        PLAYER=${PLAYER:-$CODE/dist/cinedrive-playerd-x86_64}
        [ -f "$PLAYER" ] || die "Нет плеера $PLAYER. Соберите его (sh native/player/release/build.sh) или укажите: --player ФАЙЛ"
    fi
    [ -z "$KEYPKG" ] || [ -f "$KEYPKG" ] || die "Нет файла $KEYPKG"

    image=$NAME:$(shasum -a 256 "$HERE/Dockerfile" | cut -c1-12)
    if ! docker image inspect "$image" >/dev/null 2>&1; then
        echo "Первый запуск: готовлю образ, это несколько минут и нужен интернет..."
        log=$(mktemp)
        if ! DOCKER_BUILDKIT=0 docker build -t "$image" - < "$HERE/Dockerfile" >"$log" 2>&1; then
            tail -15 "$log" >&2
            die "Образ не собрался. Проверьте интернет и повторите. Весь журнал: $log"
        fi
        rm -f "$log"
    fi

    mkdir -p "$STATE"; chmod 700 "$STATE"
    mark=$(date +%s)-$$; echo "$mark" > "$STATE/.simulator"
    tz=$(readlink /etc/localtime | sed 's|.*/zoneinfo/||') || tz=UTC
    echo "Запускаю..."
    docker run -d --init --name "$NAME" --platform linux/amd64 --label "cinedrive.port=$PORT" --cap-add NET_ADMIN --log-opt max-size=20m \
        -p "127.0.0.1:$PORT:$PORT" --tmpfs /work:exec,size=512m --tmpfs /run:size=512m -v "$STATE:/state" \
        -e CDSIM_PORT="$PORT" -e CDSIM_MODE="$MODE" -e TZ="$tz" "$image" \
        sh -c 'while [ ! -f /work/code/dev/simulator/sim_main.js ] || [ ! -f /work/ready ]; do sleep 0.1; done; exec node /work/code/dev/simulator/sim_main.js' >/dev/null \
        || { docker rm -f "$NAME" >/dev/null 2>&1; die "Docker не смог запустить симулятор."; }
    if [ "$(into 'cat /state/.simulator 2>/dev/null' </dev/null)" != "$mark" ]; then
        docker rm -f "$NAME" >/dev/null
        die "Docker не видит папку $STATE. Выберите папку внутри домашней: --state \"$HOME/CINEDRIVE-simulator\""
    fi
    (cd "$CODE" && pack apps packages services dev tools fixtures tests/contract tests/e2e package.json .kit) | into 'mkdir -p /work/code && tar -xf - -C /work/code && rm -rf /work/code/dev/simulator'
    (cd "$HERE" && pack .) | into 'mkdir -p /work/code/dev/simulator && tar -xf - -C /work/code/dev/simulator'
    if [ -n "$RELEASE" ]; then
        into 'mkdir -p /work/release && tar -xzf - -C /work/release' < "$tool"
        into 'mkdir -p /work/release/app && tar -xzf - -C /work/release/app' < "$app"
    else
        into 'cat > /work/playerd && chmod 755 /work/playerd' < "$PLAYER"
    fi
    if [ -n "$KEY" ]; then printf '%s' "$KEY" | into 'umask 077; cat > /work/key'
    elif [ -n "$KEYPKG" ]; then tar -xzOf "$KEYPKG" files/services/cinedrive-core/tmdb_builtin_key.json 2>/dev/null | into 'umask 077; cat > /work/key' || true; fi
    KEY=''
    into 'touch /work/ready' </dev/null

    i=0
    until curl -fs -m 2 "http://localhost:$PORT/sim/status" 2>/dev/null | grep -q '"running"'; do
        i=$((i + 1))
        if [ $i -ge 120 ] || ! running; then
            docker logs --tail 20 "$NAME" 2>&1 | sed 's/^/  /' >&2
            docker rm -f "$NAME" >/dev/null 2>&1 || true
            die "Симулятор не запустился, выше последние строки журнала."
        fi
        sleep 0.5
    done
    from=$(docker logs "$NAME" 2>&1 | sed -n 's/^\[sim\] TMDB key: //p' | head -1)
    case $from in
        none) echo "Ключа TMDB нет: приложение работает, но каталог будет пуст. Дайте ключ так: --key-package cinedrive-d@X.tgz" ;;
        invalid) echo "Ключ TMDB не подошёл по формату: каталог будет пуст." ;;
    esac
    echo "Готово: $URL"
    echo "Настройки и история: $STATE"
    echo "Остановить: sh \"$HERE/simulator.sh\" stop"
    [ -z "$OPEN" ] || open "$URL"
}

case $CMD in
    start) start ;;
    stop)
        need_docker
        if running; then docker stop -t 10 "$NAME" >/dev/null; docker rm -f "$NAME" >/dev/null 2>&1 || true; echo "Симулятор остановлен."
        else docker rm -f "$NAME" >/dev/null 2>&1 || true; echo "Симулятор не был запущен."; fi ;;
    status) need_docker; if running; then echo "Симулятор работает: http://localhost:$(docker inspect -f '{{index .Config.Labels "cinedrive.port"}}' "$NAME")/?panel=bottom"; else echo "Симулятор остановлен."; fi ;;
    log) need_docker; running || die "Симулятор остановлен."; docker logs --tail 300 "$NAME" ;;
    reset)
        need_docker
        ! running || die "Сначала остановите симулятор: simulator.sh stop"
        [ -f "$STATE/.simulator" ] || die "В $STATE нет данных симулятора."
        rm -rf "$STATE/normal" "$STATE/demo" "$STATE/.simulator"; rmdir "$STATE" 2>/dev/null || true
        echo "Настройки, согласие и история удалены. Следующий запуск будет как первый." ;;
    *) usage ;;
esac
