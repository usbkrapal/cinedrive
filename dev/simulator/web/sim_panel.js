// SPDX-License-Identifier: MIT
'use strict';
// Simulator page: the sound the emulated car player gives, the «car» panel and the help text. The kit's own panel
// sections stay behind «Для разработчика».
(function () {
    const sim = window.cdSim, stage = document.getElementById('stage');
    const send = m => { if (window.cdSimSend) window.cdSimSend(m); };
    const $ = id => document.getElementById(id);

    /* ---------------- sound: each file the car's player opened, from and until the moments it was heard ---------------- */
    const snd = sim.sound = { files: 0, late: 0, lateMs: 0, gap: null, gaps: [], decodeMs: 0, playing: false, muted: false, error: null };
    const bufs = new Map();               // n -> Promise<AudioBuffer>
    const AC = window.AudioContext || window.webkitAudioContext;
    let ac = null, gain = null, now = null;       // now: {n, src}
    function audio() {
        if (ac || !AC) return ac;
        ac = new AC({ sampleRate: 48000, latencyHint: 'playback' });
        gain = ac.createGain(); gain.connect(ac.destination);
        sim.audio = { ctx: ac, gain: gain };
        return ac;
    }
    /** page time (performance.now) -> the context time that is heard then */
    function at(ms) {
        const o = ac.getOutputTimestamp ? ac.getOutputTimestamp() : null;
        if (o && o.performanceTime > 0 && o.contextTime > 0) return o.contextTime + (ms - o.performanceTime) / 1000;
        return ac.currentTime + (ms - performance.now()) / 1000 - (ac.outputLatency || ac.baseLatency || 0);
    }
    function load(n) {
        if (!bufs.has(n)) {
            const t = performance.now();
            bufs.set(n, fetch('/sim/sound/' + n, { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
                .then(b => new Promise((res, rej) => audio().decodeAudioData(b, res, rej)))
                .then(b => { snd.files++; snd.decodeMs = Math.round(performance.now() - t); return b; }));
            bufs.get(n).catch(e => { snd.error = String(e && e.message || e); });
            if (bufs.size > 8) bufs.delete(bufs.keys().next().value);
        }
        return bufs.get(n);
    }
    function stopAt(server) {
        if (!now) return;
        const x = now;
        now = null; snd.playing = false;
        x.until = server;
        if (x.src) try { x.src.stop(Math.max(0, at(sim.clock.due(server)))); } catch (e) { /* ended */ }
    }
    function play(m) {
        stopAt(m.at);
        const x = now = { n: m.n, at: m.at, src: null, until: null };
        snd.playing = true;
        if (typeof m.gap === 'number' && m.gap < 1000) {       // longer: a pause or a seek, not a file change
            snd.gap = Math.round(m.gap); snd.gaps.push(snd.gap); if (snd.gaps.length > 100) snd.gaps.shift(); }
        load(m.n).then(b => {
            if (ac.state !== 'running') { x.wait = () => start(b); return; }
            start(b);
        }).catch(() => {});
        function start(b) {
            x.wait = null;
            if (now !== x && x.until === null) return;
            const src = ac.createBufferSource(), begin = at(sim.clock.due(m.at)), from = at(sim.clock.due(m.at + m.pos));
            const t = Math.max(ac.currentTime + 0.005, from);
            if (t - from > 0.01) { snd.late++; snd.lateMs = Math.round((t - from) * 1000); }
            if (t - begin >= b.duration) return;
            src.buffer = b; src.connect(gain);
            src.start(t, t - begin);
            x.src = src; x.t0 = x.t = t; x.pos = t - begin; x.rate = 1;
            if (x.until !== null) src.stop(Math.max(t, at(sim.clock.due(x.until))));
        }
    }
    // the server's clock and the Mac's sound clock differ a little: the playing file is kept on its place by its speed
    setInterval(() => {
        const x = now;
        if (!x || !x.src || !ac || ac.state !== 'running') return;
        const t = ac.currentTime;
        x.pos += (t - x.t) * x.rate; x.t = t;
        const err = t - at(sim.clock.due(x.at)) - x.pos;         // > 0: the sound is behind
        snd.errMs = Math.round(err * 1000);
        x.rate = t < x.t0 ? 1 : 1 + Math.max(-0.04, Math.min(0.04, err));
        x.src.playbackRate.value = x.rate;
    }, 250);
    function wake() {
        if (!audio()) return;
        if (ac.state !== 'running') ac.resume().then(() => { if (now && now.wait) now.wait(); show(); });
    }
    ['pointerdown', 'keydown'].forEach(e => document.addEventListener(e, wake, true));

    /* ---------------- panel ---------------- */
    const state = { car: { net: 'on' }, info: {}, speed: 0, gear: 'P' };
    const panel = $('panel'), box = document.createElement('div');
    box.id = 'sim';
    box.innerHTML =
        '<section><h2>Машина</h2>' +
        '<div class="row"><button id="s-park">Стоим (P)</button><button id="s-drive">Едем 50 км/ч</button></div>' +
        '<label class="row">Скорость <input id="s-speed" type="range" min="0" max="200" value="0"><output id="s-kmh">0 км/ч</output></label>' +
        '<label class="row">Передача <select id="s-gear"><option>P</option><option>R</option><option>N</option><option value="D1">D</option></select></label></section>' +
        '<section><h2>События</h2><div class="btns">' +
        '<button id="s-camera" aria-pressed="false">Камера</button><button id="s-call" aria-pressed="false">Звонок</button>' +
        '<button id="s-popup" aria-pressed="false">Окно BMW</button><button id="s-mute" aria-pressed="false">Без звука</button></div>' +
        '<label class="row">Интернет <select id="s-net"><option value="on">есть</option><option value="slow">медленный, 2 Мбит/с</option><option value="off">нет</option></select></label></section>' +
        '<section><h2>Управление</h2><div class="sim-help">' +
        'Мышь: касание экрана<br><kbd>[</kbd> <kbd>]</kbd> или колесо мыши: крутить iDrive<br><kbd>←</kbd> <kbd>↑</kbd> <kbd>→</kbd> <kbd>↓</kbd>: наклон<br>' +
        '<kbd>Enter</kbd>: нажать, держать 1 с: назад<br><kbd>Backspace</kbd>: кнопка BACK (закрывает приложение)<br><kbd>O</kbd>: открыть снова, <kbd>H</kbd>: HOME</div></section>' +
        '<section><h2>Состояние</h2><div id="s-state" class="sim-help"></div><label class="row"><input id="s-dev" type="checkbox"> Для разработчика</label></section>';
    panel.insertBefore(box, panel.firstChild);
    $('legend').hidden = true;
    const over = document.createElement('button');
    over.id = 'sim-over'; over.hidden = true;
    stage.appendChild(over);

    function vehicle(speed, gear) {
        state.speed = speed; state.gear = gear;
        $('s-speed').value = speed; $('s-kmh').textContent = speed + ' км/ч'; $('s-gear').value = gear;
        send({ t: 'sig', mode: 'manual', v: { speed: speed, gear: gear } });
    }
    const focus = () => stage.focus({ preventScroll: true });      // the keys go back to the car's screen
    $('s-park').onclick = () => { vehicle(0, 'P'); focus(); };
    $('s-drive').onclick = () => { vehicle(50, 'D1'); focus(); };
    $('s-speed').oninput = e => vehicle(Number(e.target.value), state.gear);
    $('s-speed').onchange = focus;
    $('s-gear').onchange = e => { vehicle(state.speed, e.target.value); focus(); };
    ['camera', 'call', 'popup'].forEach(k => { $('s-' + k).onclick = () => { send({ t: 'sim', k: k, on: !state.car[k] }); focus(); }; });
    over.onclick = () => { if (!state.car.camera) send({ t: 'sim', k: state.car.call ? 'call' : 'popup', on: false }); focus(); };
    $('s-mute').onclick = () => { snd.muted = !snd.muted; wake(); if (gain) gain.gain.value = snd.muted ? 0 : 1; show(); focus(); };
    $('s-net').onchange = e => { send({ t: 'sim', k: 'net', v: e.target.value }); focus(); };
    $('s-dev').onchange = e => { document.body.classList.toggle('sim-dev', e.target.checked); $('legend').hidden = !e.target.checked; window.dispatchEvent(new Event('resize')); focus(); };

    const KEY = { none: 'TMDB: ключа нет, каталог пуст. Как дать ключ: README симулятора.', invalid: 'TMDB: ключ не подошёл по формату, каталог пуст.', env: 'TMDB: ключ есть.', package: 'TMDB: ключ из пакета.', demo: 'Демо: вымышленный каталог и тестовый фильм.' };
    function show() {
        const c = state.car, i = state.info, v = sim.video;
        ['camera', 'call', 'popup'].forEach(k => $('s-' + k).setAttribute('aria-pressed', String(!!c[k])));
        $('s-mute').setAttribute('aria-pressed', String(snd.muted));
        if (document.activeElement !== $('s-net')) $('s-net').value = c.net;
        over.hidden = !(c.camera || c.call || c.popup);
        over.className = c.camera ? 'camera' : 'popup';
        over.textContent = c.camera ? 'Камера заднего вида (имитация)' : c.call ? 'Входящий звонок (имитация). Нажмите, чтобы завершить' : 'Сообщение BMW (имитация). Нажмите, чтобы закрыть';
        const lines = ['CINEDRIVE ' + (i.version || '') + '. ' + (KEY[i.key] || '')];
        lines.push('Картинка: ' + (v.fps ? v.fps + ' кадр/с, ' + v.size : 'фильм не идёт'));
        lines.push('Звук: ' + (!AC ? 'браузер не умеет' : !ac || ac.state !== 'running' ? 'щёлкните по странице, чтобы включить' : snd.muted ? 'выключен кнопкой' : snd.playing ? 'идёт' : 'тишина') +
            (snd.gap === null ? '' : '; последний перерыв ' + snd.gap + ' мс'));
        if (snd.error) lines.push('Ошибка звука: ' + snd.error);
        if (c.netError) lines.push('Сеть не переключилась: ' + c.netError);
        if (i.film && i.key !== 'demo') lines.push('Тестовый фильм: парсер JacRed и TorrServer ' + i.film);
        const el = $('s-state'), text = lines.join('\n');
        if (el.textContent !== text) el.textContent = text;
    }
    setInterval(show, 1000);

    sim.event = m => {
        if (m.seen) sim.clock.mark(m.seen);
        if (m.k === 'car') { state.car = m.car; state.info = m.info; show(); }
        else if (m.k === 'open') load(m.n);
        else if (m.k === 'play') play(m);
        else if (m.k === 'stop') stopAt(m.at);
    };
    // another page (or a reload) keeps the car's speed and gear: the kit's hidden sliders know them
    setTimeout(() => { const s = $('sig-speed'), g = $('sig-gear'); if (s && g) { state.speed = Number(s.value); state.gear = g.value; $('s-speed').value = s.value; $('s-kmh').textContent = s.value + ' км/ч'; $('s-gear').value = g.value; } }, 1500);

    // the kit page knows the keys by their Latin letters: the same keys in a Russian layout
    const LATIN = { BracketLeft: '[', BracketRight: ']', KeyH: 'h', KeyO: 'o' };
    document.addEventListener('keydown', e => {
        const k = LATIN[e.code];
        if (!k || e.key.toLowerCase() === k || e.metaKey || e.ctrlKey || e.altKey) return;
        e.stopImmediatePropagation(); e.preventDefault();
        e.target.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: '', bubbles: true, cancelable: true }));
    }, true);
    show();
}());
