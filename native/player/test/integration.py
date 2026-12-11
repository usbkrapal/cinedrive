#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Integration tests for cinedrive-playerd (PoC). Runs inside Docker (see run_docker.sh).

Drives the real binary over its control socket, reads the MGVF frame file and the ADTS audio
files it writes, serves clips over a local HTTP/1.1 Range server (loopback, started here), and
checks process RSS and open file descriptors through /proc. Python 3 stdlib only.

    python3 -I integration.py --bin build/cinedrive-playerd --media /tmp/cd-media [-k NAME]
"""
import argparse
import base64
from array import array
import http.server
import json
import os
import re
import shutil
import socket
import socketserver
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback

ARGS = None
TESTS = []


def test(fn):
    TESTS.append(fn)
    return fn


class Fail(Exception):
    pass


def check(cond, msg):
    if not cond:
        raise Fail(msg)


# --------------------------------------------------------------------------------------------
# player process + control client


class JsonConn:
    """A plain JSON-lines client (used for player-ctl.sock, Core's side)."""

    def __init__(self, path):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.events = []
        self.closed = False
        self.cv = threading.Condition()
        self.next_id = 1
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        buf = b''
        while True:
            try:
                chunk = self.sock.recv(65536)
            except OSError:
                chunk = b''
            if not chunk:
                with self.cv:
                    self.closed = True
                    self.cv.notify_all()
                return
            buf += chunk
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                with self.cv:
                    self.events.append(json.loads(line.decode('utf-8')))
                    self.cv.notify_all()

    def send_raw(self, data):
        self.sock.sendall(data)

    def wait(self, pred, timeout=10, what='event'):
        deadline = time.time() + timeout
        with self.cv:
            while True:
                for e in self.events:
                    if pred(e):
                        return e
                left = deadline - time.time()
                if left <= 0:
                    raise Fail('ctl: timeout waiting for %s; events %r' % (what, self.events[-4:]))
                self.cv.wait(left)

    def cmd(self, name, timeout=10, **fields):
        cid = self.next_id
        self.next_id += 1
        msg = {'id': cid, 'cmd': name}
        msg.update(fields)
        self.send_raw((json.dumps(msg) + '\n').encode())
        return self.wait(lambda e: e.get('ev') == 'reply' and e.get('id') == cid, timeout, 'reply to ' + name)

    def hello(self):
        r = self.cmd('hello', proto=1, app='cinedrive-core')
        check(r['ok'], 'ctl hello failed: %r' % r)
        return self.wait(lambda e: e.get('ev') == 'hello', 5, 'ctl hello event')

    def close(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.sock.close()


def new_token():
    return os.urandom(16).hex()


class Player:
    def __init__(self, extra=(), peer_uid=None, env=None, before_start=None, local_files=True):
        self.tmp = tempfile.mkdtemp(prefix='cd-it-')
        self.sock_path = os.path.join(self.tmp, 'player.sock')
        self.ctl_path = os.path.join(self.tmp, 'player-ctl.sock')
        self.ctl = None
        self.mgvf = os.path.join(self.tmp, 'mgu-video-test')
        self.media = os.path.join(self.tmp, 'media')
        os.mkdir(self.media)
        self.log_path = os.path.join(self.tmp, 'player.log')
        self.log = open(self.log_path, 'wb')
        cmd = [ARGS.bin, '--socket', self.sock_path, '--ctl-socket', self.ctl_path, '--mgvf', self.mgvf,
               '--media-dir', self.media,
               '--low-mem-mb', '0']  # the test machine's free memory must not change the queue cap
        if local_files:
            cmd += ['--allow-local-files']
        if peer_uid is not None:
            cmd += ['--peer-uid', str(peer_uid)]
        cmd += list(extra)
        if before_start:
            before_start(self)
        penv = dict(os.environ)
        penv.update(env or {})
        self.proc = subprocess.Popen(cmd, stdout=self.log, stderr=self.log, env=penv)
        deadline = time.time() + 5
        while not (os.path.exists(self.sock_path) and os.path.exists(self.ctl_path)):
            check(self.proc.poll() is None, 'player exited at start')
            check(time.time() < deadline, 'socket did not appear')
            time.sleep(0.02)
        self.events = []
        self.cv = threading.Condition()
        self.next_id = 1
        self.conn = None

    def connect(self, hello=True):
        self.conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.conn.connect(self.sock_path)
        self.closed = False
        self.reader = threading.Thread(target=self._read, args=(self.conn,), daemon=True)
        self.reader.start()
        if hello:
            r = self.cmd('hello', proto=1, app='integration-test')
            check(r['ok'], 'hello failed: %r' % r)
        return self

    def _read(self, conn):
        buf = b''
        while True:
            try:
                chunk = conn.recv(65536)
            except OSError:
                chunk = b''
            if not chunk:
                with self.cv:
                    self.closed = True
                    self.cv.notify_all()
                return
            buf += chunk
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                ev = json.loads(line.decode('utf-8'))
                ev['_t'] = time.time()
                ev['_m'] = time.monotonic()  # the wall clock of a Docker VM may step
                with self.cv:
                    self.events.append(ev)
                    self.cv.notify_all()

    def ctl_conn(self):
        if self.ctl is None or self.ctl.closed:
            self.ctl = JsonConn(self.ctl_path)
            self.ctl.hello()
        return self.ctl

    def session(self, url, auth=None, ttl_ms=None, audio_tag=None):
        """Core's half: session.open on player-ctl.sock. Returns the token."""
        tok = new_token()
        args = {'session': tok, 'url': url, 'title': 'FIXTURE title'}
        if auth is not None:
            args['auth'] = auth
        if audio_tag is not None:
            args['audioTag'] = audio_tag
        if ttl_ms is not None:
            args['ttlMs'] = ttl_ms
        r = self.ctl_conn().cmd('session.open', **args)
        check(r['ok'], 'session.open failed: %r' % r)
        return tok

    def open(self, url, auth=None, timeout=10, **fields):
        """Core opens a session for url, then the UI opens the player with the token."""
        return self.cmd('open', timeout=timeout, session=self.session(url, auth), **fields)

    def drop(self):
        """Closes the client side for real (a blocked recv in the reader would keep the fd alive)."""
        try:
            self.conn.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.conn.close()
        with self.cv:
            self.cv.wait_for(lambda: self.closed, 3)

    def send_raw(self, data):
        self.conn.sendall(data)

    def cmd(self, name, timeout=10, **fields):
        cid = self.next_id
        self.next_id += 1
        msg = {'id': cid, 'cmd': name}
        msg.update(fields)
        self.send_raw((json.dumps(msg) + '\n').encode())
        return self.wait(lambda e: e.get('ev') == 'reply' and e.get('id') == cid, timeout, 'reply to ' + name)

    def wait(self, pred, timeout=10, what='event', start=0):
        deadline = time.time() + timeout
        with self.cv:
            while True:
                for e in self.events[start:]:
                    if pred(e):
                        return e
                left = deadline - time.time()
                if left <= 0:
                    raise Fail('timeout waiting for %s; last events: %s' % (what, [
                        {k: v for k, v in e.items() if k not in ('_t', '_m')} for e in self.events[-6:]]))
                self.cv.wait(left)

    def wait_state(self, name, timeout=15, start=0):
        return self.wait(lambda e: e.get('ev') == 'state' and e.get('state') == name, timeout, 'state ' + name, start)

    def mark(self):
        with self.cv:
            return len(self.events)

    def status(self):
        r = self.cmd('status')
        check(r['ok'], 'status failed')
        return r['data']

    def header(self):
        with open(self.mgvf, 'rb') as f:
            raw = f.read(64)
        if len(raw) < 64:  # created, not configured yet (no frame written)
            raw = b'\0' * 64
        words = struct.unpack('<16I', raw)
        return {'magic': words[0], 'version': words[1], 'w': words[2], 'h': words[3], 'seq': words[4],
                'slot': words[5], 'nslot': words[6], 'matrix': words[7], 'range': words[8], 'rest': words[9:]}

    def frame(self):
        h = self.header()
        fsz = h['w'] * h['h'] * 3 // 2
        with open(self.mgvf, 'rb') as f:
            f.seek(64 + h['slot'] * fsz)
            return h, f.read(fsz)

    def proc_status(self, key):
        with open('/proc/%d/status' % self.proc.pid) as f:
            for line in f:
                if line.startswith(key + ':'):
                    return int(line.split()[1])
        return -1

    def fds(self):
        d = '/proc/%d/fd' % self.proc.pid
        out = []
        for n in os.listdir(d):
            try:
                out.append(os.readlink(os.path.join(d, n)))
            except OSError:
                pass
        return out

    def logtext(self):
        self.log.flush()
        with open(self.log_path, 'rb') as f:
            return f.read().decode('utf-8', 'replace')

    def close(self):
        try:
            if self.conn and not self.closed:
                self.cmd('quit', timeout=5)
        except Exception:
            pass
        try:
            self.proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        if self.conn:
            self.conn.close()
        if self.ctl:
            self.ctl.close()
        self.log.close()
        rc = self.proc.returncode
        if os.environ.get('CD_KEEP_TMP') != '1':
            shutil.rmtree(self.tmp, ignore_errors=True)
        return rc


def media(name):
    return os.path.join(ARGS.media, name)


def mad(a, b, w, h, x0=0, y0=0, bw=None, bh=None, step=2):
    """Mean absolute difference of a w-wide plane region (sampled)."""
    bw = bw or w
    bh = bh or h
    tot = n = 0
    for y in range(y0, y0 + bh, step):
        row = y * w
        for x in range(x0, x0 + bw, step):
            tot += abs(a[row + x] - b[row + x])
            n += 1
    return tot / n


def plane_checks(frame, ref, w, h):
    """Returns (whole-Y MAD, worst 160x144 block Y MAD, U MAD, V MAD)."""
    y_mad = mad(frame, ref, w, h)
    worst = 0
    for by in range(0, h, 144):
        for bx in range(0, w, 160):
            worst = max(worst, mad(frame, ref, w, h, bx, by, 160, 144, 4))
    off = w * h
    cw, ch = w // 2, h // 2
    u_mad = mad(frame[off:], ref[off:], cw, ch)
    v_mad = mad(frame[off + cw * ch:], ref[off + cw * ch:], cw, ch)
    return y_mad, worst, u_mad, v_mad


def read_ref(name):
    with open(media(name), 'rb') as f:
        return f.read()


def adts_packets(path):
    """The ADTS frames of a file as a list of byte strings. Fails on bad sync or a partial frame."""
    return adts_frames(path, True)


def adts_frames(path, packets=False):
    """Parses an ADTS file; returns (frames, sample_rate_index, channels). Fails on bad sync."""
    with open(path, 'rb') as f:
        data = f.read()
    i = frames = 0
    out = []
    sfi = ch = None
    while i + 7 <= len(data):
        check(data[i] == 0xFF and (data[i + 1] & 0xF6) == 0xF0, 'ADTS sync lost at byte %d' % i)
        sfi = (data[i + 2] >> 2) & 0xF
        ch = ((data[i + 2] & 1) << 2) | (data[i + 3] >> 6)
        flen = ((data[i + 3] & 3) << 11) | (data[i + 4] << 3) | (data[i + 5] >> 5)
        check(flen >= 7, 'bad ADTS frame length')
        out.append(data[i:i + flen])
        i += flen
        frames += 1
    check(i == len(data), 'ADTS file ends inside a frame')
    if packets:
        return out
    return frames, sfi, ch


# --------------------------------------------------------------------------------------------
# local HTTP/1.1 Range server (loopback only, started by the tests)


class RangeServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class RangeHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def do_GET(self):
        srv = self.server
        srv.requests.append({'path': self.path, 'range': self.headers.get('Range'),
                             'auth': self.headers.get('Authorization'), 'host': self.headers.get('Host')})
        if srv.need_auth and self.headers.get('Authorization') != srv.need_auth:
            self.send_response(401)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        if srv.hdr_delay:  # TorrServer: no header until the piece of this offset is downloaded
            rng0 = self.headers.get('Range') or 'bytes=0-'
            delay = srv.hdr_delay(int(rng0.replace('bytes=', '').partition('-')[0] or 0))
            if delay is None:  # never: hold the connection open without a byte
                srv.held += 1
                deadline = time.time() + 600
                while time.time() < deadline and not srv.stopping:
                    time.sleep(0.1)
                return
            time.sleep(delay)
        if time.time() < srv.down_until:  # simulated outage after the drop
            self.send_response(503)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        path = self.path.split('?', 1)[0]
        if path.endswith('/fixture_over_maxsize.mkv'):  # TorrServer: file larger than MaxSize -> 403
            self.send_response(403)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        fpath = srv.files.get(path)
        if not fpath:
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        size = os.path.getsize(fpath)
        start, end = 0, size - 1
        rng = self.headers.get('Range')
        if rng:
            a, _, b = rng.replace('bytes=', '').partition('-')
            start = int(a)
            if b:
                end = min(int(b), size - 1)
            elif srv.cap:  # legal: a 206 may cover less than the open-ended range asked for
                end = min(size - 1, start + srv.cap - 1)
            if start >= size:
                self.send_response(416)
                self.send_header('Content-Range', 'bytes */%d' % size)
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            self.send_response(206)
            self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, size))
        else:
            self.send_response(200)
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        sent = 0
        with open(fpath, 'rb') as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                if srv.hold_after is not None and sent >= srv.hold_after:  # the link goes silent, still open
                    while not srv.stopping:
                        time.sleep(0.05)
                    return
                chunk = f.read(min(65536, left, max(4096, int(srv.rate / 20)) if srv.rate else 65536))
                if not chunk:
                    break
                if srv.drop_after is not None and not srv.dropped and sent + len(chunk) > srv.drop_after:
                    srv.dropped = True
                    srv.down_until = time.time() + srv.down_for
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    return
                try:
                    self.wfile.write(chunk)
                except OSError:
                    return
                if srv.rate:  # slow link: bytes per second
                    time.sleep(len(chunk) / srv.rate)
                sent += len(chunk)
                left -= len(chunk)


def start_server(files, need_auth=None, drop_after=None, down_for=0, cap=None, hdr_delay=None, rate=None, hold_after=None):
    srv = RangeServer(('127.0.0.1', 0), RangeHandler)
    srv.cap = cap
    srv.hdr_delay = hdr_delay  # fn(offset) -> seconds before the header, None = never
    srv.held = 0
    srv.stopping = False
    srv.rate = rate
    srv.hold_after = hold_after
    srv.files = files
    srv.requests = []
    srv.need_auth = need_auth
    srv.drop_after = drop_after
    srv.dropped = False
    srv.down_for = down_for
    srv.down_until = 0
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, 'http://127.0.0.1:%d' % srv.server_address[1]


def audio_cut(p, **fields):
    r = p.cmd('audioCut', **fields)
    check(r['ok'], 'audioCut %r: %r' % (fields, r))
    return r['data']


def wait_eof(p):
    """Waits until the demuxer has read the whole clip."""
    deadline = time.time() + 15
    while not p.status()['queue']['eof']:
        check(time.time() < deadline, 'input not read to its end')
        time.sleep(0.02)


def cut_fails(p, err, detail=None, **fields):
    r = p.cmd('audioCut', **fields)
    check(not r['ok'] and r['err'] == err and r.get('detail') == detail, 'expected %s/%s: %r' % (err, detail, r))


# --------------------------------------------------------------------------------------------
# tests


@test
def control_protocol_validation():
    p = Player().connect(hello=False)
    try:
        r = p.cmd('status')
        check(r['err'] == 'hello_required', 'commands before hello must fail: %r' % r)
        p.send_raw(b'{"cmd":\n')
        r = p.wait(lambda e: e.get('ev') == 'reply' and e.get('err') == 'bad_json', 5, 'bad_json')
        check(r['id'] is None, 'bad_json reply has no id')
        p.send_raw(b'{"id":-1,"cmd":"status"}\n')
        p.wait(lambda e: e.get('err') == 'bad_request' and e.get('detail') == 'id', 5, 'bad id')
        r = p.cmd('hello', proto=1)
        check(r['ok'], 'hello')
        hello = p.wait(lambda e: e.get('ev') == 'hello', 5)
        check(hello['proto'] == 1 and 'sw' in hello['caps'] and 'audio_cut' in hello['caps'], 'hello event %r' % hello)
        check(p.cmd('audioCut')['err'] == 'bad_state', 'audioCut in Idle')
        check(p.cmd('rebuffer')['err'] == 'bad_state', 'rebuffer in Idle')
        check('audio_quiet' in hello['caps'], 'quiet switch capability: %r' % hello)
        for bad in ({'aheadMs': -1}, {'aheadMs': 5001}, {'minMs': -1}, {'minMs': 60001}, {'minMs': '3'},
                    {'quietFromMs': 1000}, {'quietFromMs': 1000, 'quietToMs': 2000}, {'holeMs': 500},
                    {'quietFromMs': 2000, 'quietToMs': 1000, 'holeMs': 500}, {'quietFromMs': -1, 'quietToMs': 1, 'holeMs': 1},
                    {'quietFromMs': 0, 'quietToMs': 1, 'holeMs': 60001}, {'quietFromMs': 0, 'quietToMs': 1, 'holeMs': '5'}):
            check(p.cmd('audioCut', **bad)['err'] == 'bad_request', 'audioCut %r' % bad)
        check(p.cmd('frobnicate')['err'] == 'unknown_cmd', 'unknown_cmd')
        check(p.cmd('play')['err'] == 'bad_state', 'play in Idle is bad_state')
        check(p.cmd('seek')['err'] == 'bad_request', 'seek needs ms or deltaMs')
        check(p.cmd('seek', ms=1, deltaMs=1)['err'] == 'bad_request', 'seek takes one of ms/deltaMs')
        check(p.cmd('seek', ms=-5)['err'] == 'bad_request', 'negative ms')
        check(p.cmd('seek', ms=1.5)['err'] == 'bad_request', 'fractional ms')
        check(p.cmd('open', url=media('fixture_h264_aac_720p.mp4'))['err'] == 'bad_request', 'no url on player.sock')
        check(p.cmd('open')['err'] == 'bad_request', 'open needs a session')
        check(p.cmd('open', session='FIXTURE')['err'] == 'bad_request', 'malformed token')
        check(p.cmd('open', session=new_token())['err'] == 'bad_session', 'unknown token')
        tok = p.session('/x')
        check(p.cmd('open', session=tok, startMs='0')['err'] == 'bad_request', 'startMs type')
        check(p.cmd('open', session=tok, audioRoute='sink')['err'] == 'bad_request', 'audioRoute enum')
        check(p.cmd('audioOut', on=True, route='media_sink')['err'] == 'bad_state', 'audioOut needs a pcm session')
        check(p.cmd('carCard', fromMs=0)['err'] == 'bad_state', 'carCard needs a session')
        check(p.cmd('offset', ms=900)['err'] == 'bad_request', 'offset range')
        check(p.cmd('video')['err'] == 'bad_request', 'video needs on')
        check(p.cmd('selectAudio', track=1)['err'] == 'not_implemented', 'selectAudio')
        st = p.status()
        check(st['state'] == 'Idle', 'still Idle after rejected commands')
        # a second client is refused while the first is connected
        s2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s2.connect(p.sock_path)
        s2.settimeout(3)
        check(s2.recv(10) == b'', 'second client must be closed')
        s2.close()
        # a line over 64 KiB closes the connection
        p.send_raw(b'{"cmd":"status","pad":"' + b'a' * 70000 + b'"}\n')
        with p.cv:
            p.cv.wait_for(lambda: p.closed, 5)
        check(p.closed, 'oversized line must close the connection')
        check(p.proc.poll() is None, 'player survives a bad client')
        p.connect()
        check(p.status()['state'] == 'Idle', 'reconnect works')
        # 0.1.7: audioRoute pcm is accepted (PLAYER_CLIENT.md §2.0)
        r = p.cmd('open', session=p.session('/nonexistent/fixture.mkv'), audioRoute='pcm')
        check(r['ok'], 'pcm route accepted: %r' % r)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def peer_uid_is_checked():
    p = Player(peer_uid=os.geteuid() + 4242)
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(p.sock_path)
        s.settimeout(3)
        try:
            s.sendall(b'{"cmd":"hello","proto":1}\n')
            got = s.recv(100)
        except (ConnectionResetError, BrokenPipeError):
            got = b''
        check(got == b'', 'wrong peer uid must be closed without a reply')
        s.close()
        check(oct(os.stat(p.sock_path).st_mode & 0o777) == '0o600', 'socket mode 0600')
    finally:
        p.proc.terminate()
        p.close()


@test
def proto_mismatch_closes():
    p = Player().connect(hello=False)
    try:
        p.send_raw(b'{"cmd":"hello","proto":2}\n')
        e = p.wait(lambda e: e.get('ev') == 'error', 5)
        check(e['code'] == 'proto', 'proto error')
        with p.cv:
            p.cv.wait_for(lambda: p.closed, 5)
        check(p.closed, 'closed after proto mismatch')
        check(p.proc.poll() is None, 'player keeps running')
        p.connect()
    finally:
        check(p.close() == 0, 'clean exit')


def play_file_checks(p, url, container, vstart=0):
    """The main local-file flow: Ready, first frame, fps, pause, seek, end, stop.

    vstart: media time of the first video frame. The MKV fixture is remuxed from the MP4 with
    ffmpeg, which shifts video by the AAC priming (21 ms) to avoid negative timestamps."""
    m = p.mark()
    r = p.open(url, autoplay=False)
    check(r['ok'], 'open: %r' % r)
    info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
    check(info['container'] == container, 'container %r' % info['container'])
    check(info['video']['codec'] == 'h264' and info['video']['w'] == 1280 and info['video']['h'] == 720, 'video info %r' % info['video'])
    check(abs(info['video']['fps'] - 30) < 0.1, 'fps %r' % info['video']['fps'])
    check(abs(info['durationMs'] - 10000) < 200, 'duration %r' % info['durationMs'])
    check(len(info['audio']) == 1 and info['audio'][0]['codec'] == 'aac' and info['audio'][0]['selected'], 'audio %r' % info['audio'])
    for s in ('Resolving', 'Connecting', 'Buffering', 'Ready'):
        p.wait_state(s, 15, m)
    check(not os.path.exists(p.mgvf) or p.header()['seq'] == 0, 'no frames while video is off')
    cut_fails(p, 'bad_state')  # files are cut only while playing

    # video on -> first frame at once (Ready)
    p.cmd('video', on=True)
    deadline = time.time() + 10
    while time.time() < deadline and (not os.path.exists(p.mgvf) or p.header()['seq'] < 1):
        time.sleep(0.02)
    h, frame = p.frame()
    check(h['magic'] == 0x4656474d and h['version'] == 1, 'MGVF magic/version')
    check((h['w'], h['h'], h['nslot']) == (1280, 720, 3), 'geometry %r' % h)
    check(h['matrix'] == 1 and h['range'] == 0, 'BT.709 limited from the stream: %r' % h)
    check(h['rest'] == (0,) * 7, 'reserved words zero')
    check(h['seq'] >= 1 and h['slot'] == h['seq'] % 3, 'slot follows seq: %r' % h)
    check(os.path.getsize(p.mgvf) == 64 + 3 * 1280 * 720 * 3 // 2, 'file size')
    vev = p.wait(lambda e: e.get('ev') == 'video', 5, 'video event', m)
    check(vev['w'] == 1280 and vev['matrix'] == 'bt709' and vev['path'] == p.mgvf, 'video event %r' % vev)
    time.sleep(0.5)
    check(p.header()['seq'] == h['seq'], 'Ready shows one frame and waits')
    ref0, ref5 = read_ref('ref_testsrc2_720p_f0.yuv'), read_ref('ref_testsrc2_720p_5s.yuv')
    good = plane_checks(frame, ref0, 1280, 720)
    other = plane_checks(frame, ref5, 1280, 720)
    print('    first frame vs testsrc2 t=0: Y %.2f, worst block %.2f, U %.2f, V %.2f; vs t=5s: worst block %.2f'
          % (good[0], good[1], good[2], good[3], other[1]))
    check(good[0] < 3 and good[1] < 8 and good[2] < 3 and good[3] < 3, 'first frame matches the pattern at t=0')
    check(other[1] > good[1] + 5, 'the pixel check tells t=0 from t=5 s')

    # play: seq advances at ~30 fps
    m = p.mark()
    p.cmd('play')
    p.wait_state('Playing', 5, m)
    wait_eof(p)
    afile = audio_cut(p, aheadMs=0)
    check(0 <= afile['startMs'] + 10 and afile['startMs'] <= 300, 'sound from the start of the film: %r' % afile)
    check(os.path.dirname(os.path.dirname(afile['path'])) == p.media, 'file under the media dir: %r' % afile)
    check(oct(os.stat(afile['path']).st_mode & 0o777) == '0o644', 'audio file mode 0644')
    check(oct(os.stat(os.path.dirname(afile['path'])).st_mode & 0o777) == '0o711', 'session dir mode 0711')
    check(afile['final'] and afile['untilMs'] >= 9900, 'whole clip read: sound to the end: %r' % afile)
    time.sleep(0.3)
    s0, t0 = p.header()['seq'], time.time()
    time.sleep(2.0)
    s1, t1 = p.header()['seq'], time.time()
    fps = (s1 - s0) / (t1 - t0)
    print('    measured %.1f frames/s while playing' % fps)
    check(26 <= fps <= 34, 'frames at ~30 fps, got %.1f' % fps)
    times = [e for e in p.events[m:] if e.get('ev') == 'time']
    check(len(times) >= 4, 'time events while playing')
    check(all(b['posMs'] >= a['posMs'] for a, b in zip(times, times[1:])), 'time increases')

    # pause: seq stops, position frozen
    m = p.mark()
    p.cmd('pause')
    p.wait_state('Paused', 5, m)
    time.sleep(0.2)
    s0, pos0 = p.header()['seq'], p.status()['posMs']
    time.sleep(1.0)
    check(p.header()['seq'] == s0, 'pause stops frames')
    check(p.status()['posMs'] == pos0, 'pause freezes the clock')

    # seek while paused: target frame shown at once, position moves
    m = p.mark()
    m_seek = m
    r = p.cmd('seek', ms=5000 + vstart)
    check(r['ok'], 'seek reply')
    p.wait_state('Seeking', 5, m)
    p.wait_state('Buffering', 10, m)
    p.wait_state('Paused', 10, m)
    st = p.status()
    check(abs(st['posMs'] - 5000 - vstart) <= 40, 'position after seek %r' % st['posMs'])
    check(p.header()['seq'] > s0, 'seek shows the target frame while paused')
    h, frame = p.frame()
    at5 = plane_checks(frame, ref5, 1280, 720)
    print('    frame after seek vs testsrc2 t=5s: Y %.2f, worst block %.2f' % (at5[0], at5[1]))
    check(at5[1] < 8, 'frame after seek is the t=5 s picture')
    cut_fails(p, 'bad_state')
    m = p.mark()
    p.cmd('play')
    p.wait_state('Playing', 5, m)
    af = audio_cut(p, aheadMs=0)
    check(4990 + vstart <= af['startMs'] <= 5400, 'audio restarts at the seek point: %r' % af)
    check(af['fileId'] > afile['fileId'], 'file ids only go up')
    p.cmd('pause')
    base = p.status()['posMs']

    # relative seek and play to the end
    m = p.mark()
    p.cmd('seek', deltaMs=2000)
    p.wait_state('Paused', 10, m)
    check(abs(p.status()['posMs'] - base - 2000) <= 40, 'relative seek')
    m = p.mark()
    p.cmd('play')
    p.wait_state('Playing', 5, m)
    wait_eof(p)
    fin = audio_cut(p, aheadMs=0)
    check(fin['final'] and fin['untilMs'] >= 9900, 'audio until the end %r' % fin)
    p.wait_state('Ended', 10, m)
    st = p.status()
    check(st['frames']['shown'] > 50 and st['frames']['dropped'] < 10, 'frames %r' % st['frames'])
    check(p.cmd('play')['err'] == 'bad_state', 'play in Ended is bad_state')
    # files and frames of this session
    files = sorted(os.listdir(os.path.dirname(fin['path'])))
    check(files == sorted(os.path.basename(x['path']) for x in (af, fin)), 'the newest two files are kept: %r' % files)
    n, sfi, ch = adts_frames(fin['path'])
    check(sfi == 3 and ch == 2, 'ADTS 48 kHz stereo')
    print('    ADTS frames after the last seek: %d (%.2f s of audio from %d ms)' % (n, n * 1024 / 48000.0, fin['startMs']))
    check(abs(n * 1024 / 48.0 - (fin['untilMs'] - fin['startMs'])) < 25, 'the file holds startMs..untilMs')
    return afile


@test
def local_mp4_full_flow():
    p = Player().connect()
    try:
        afile = play_file_checks(p, media('fixture_h264_aac_720p.mp4'), 'mov')
        sdir = os.path.dirname(afile['path'])
        m = p.mark()
        p.cmd('stop')
        p.wait_state('Idle', 5, m)
        fds = p.fds()
        check(not any(f == p.mgvf or f.startswith(p.media) or 'fixture' in f for f in fds),
              'stop releases files, open fds: %r' % fds)
        check(not os.path.exists(sdir), 'session audio dir removed')
        check(os.path.exists(p.mgvf), 'MGVF file is kept after stop (ARCHITECTURE: renderer keeps the last frame)')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def no_container_duration():
    """A stream without a container duration: info and time leave durationMs out (the UI contract only
    allows a value >= 0, a -1 would make the client drop every info/time event); status says null."""
    p = Player().connect()
    try:
        m = p.mark()
        r = p.open(media('fixture_no_duration.mkv'), autoplay=True)
        check(r['ok'], 'open: %r' % r)
        info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
        check('durationMs' not in info, 'info without durationMs: %r' % info.get('durationMs'))
        check(len(info['audio']) == 1 and info['video']['codec'] == 'h264', 'tracks still reported %r' % info)
        p.wait_state('Playing', 15, m)
        t = p.wait(lambda e: e.get('ev') == 'time' and e.get('posMs', 0) > 0, 5, 'time event', m)
        check('durationMs' not in t and t['posMs'] >= 0, 'time without durationMs: %r' % t)
        st = p.status()
        check(st['durationMs'] is None, 'status durationMs null: %r' % st['durationMs'])
        m = p.mark()
        p.cmd('stop')
        p.wait_state('Idle', 5, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def local_mkv_full_flow():
    p = Player().connect()
    try:
        play_file_checks(p, media('fixture_h264_aac_720p.mkv'), 'matroska', vstart=21)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def autoplay_and_audio_rotation():
    """Autoplay, then a new file every 2 s of film: ids go up, together they cover the film to its end."""
    p = Player(extra=['--buffer-ms', '2000', '--vq-max-ms', '3000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mkv'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 10, m)
        files = [audio_cut(p, aheadMs=0, minMs=1000)]
        while not files[-1]['final']:
            time.sleep(1.5)
            files.append(audio_cut(p, aheadMs=0, minMs=1000))
            on_disk = sorted(os.listdir(os.path.dirname(files[-1]['path'])))
            check(on_disk == sorted(os.path.basename(x['path']) for x in files[-2:]), 'newest two on disk: %r' % on_disk)
        print('    files: %s' % ' '.join('%d..%d' % (x['startMs'], x['untilMs']) for x in files))
        ids = [x['fileId'] for x in files]
        check(len(files) >= 3 and ids == sorted(set(ids)), 'file ids increase: %r' % ids)
        check(all(b['startMs'] < a['untilMs'] < b['untilMs'] for a, b in zip(files, files[1:])), 'no sound missing between files')
        check(files[-1]['untilMs'] >= 9900, 'sound to the end of the film')
        p.wait_state('Ended', 15, m)
        check(not [e for e in p.events if e.get('ev') in ('audioFile', 'audioAppend')], 'no growing files any more')
    finally:
        check(p.close() == 0, 'clean exit')


def fixture_id3(title='FIXTURE Фильм', cover=b'\xff\xd8FIXTURE-not-a-picture\xff\xd9', pad=0):
    """An ID3v2.3 tag as Core makes it (packages/core/id3_tag.js): TIT2 in UTF-16, APIC front cover."""
    def frame(fid, body):
        return fid + struct.pack('>IH', len(body), 0) + body
    body = frame(b'TIT2', b'\x01\xff\xfe' + title.encode('utf-16-le'))
    body += frame(b'APIC', b'\x00image/jpeg\x00\x03\x00' + cover) + b'\x00' * pad
    n = len(body)
    return b'ID3\x03\x00\x00' + bytes([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]) + body


def adts_split(data):
    """The ADTS frames of bytes (via a temporary file and adts_packets)."""
    with tempfile.NamedTemporaryFile(suffix='.aac') as fh:
        fh.write(data)
        fh.flush()
        return adts_packets(fh.name)


def id3_split(data):
    """(tag bytes, the rest) of a file that starts with an ID3v2 tag."""
    check(data[:3] == b'ID3', 'tag first')
    n = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]
    return data[:10 + n], data[10 + n:]


@test
def audio_tag_in_front_of_every_file():
    """session.open audioTag: each cut file is the tag (padding dropped, TPE1 "start / length" added), then exactly the
    ADTS frames the same cut has without a tag; tagBytes says how long the tag is. A bad tag is refused."""
    p = Player(extra=['--buffer-ms', '2000', '--vq-max-ms', '3000']).connect()
    try:
        bad = [base64.b64encode(b'ID3\x04' + fixture_id3()[4:]).decode(), 'not base64!', base64.b64encode(b'x' * 41000).decode(),
               base64.b64encode(fixture_id3()[:-1]).decode()]
        for b in bad:
            r = p.ctl_conn().cmd('session.open', session=new_token(), url=media('fixture_h264_aac_720p.mkv'), audioTag=b)
            check(not r['ok'] and r['err'] == 'bad_request' and r.get('detail') == 'audioTag', 'refused: %r' % r)
        tag = fixture_id3(pad=5)
        plain = {}
        for with_tag in (False, True):
            m = p.mark()
            tok = p.session(media('fixture_h264_aac_720p.mkv'), audio_tag=base64.b64encode(tag).decode() if with_tag else None)
            r = p.cmd('open', session=tok)
            check(r['ok'], 'open: %r' % r)
            p.wait_state('Playing', 10, m)
            f = audio_cut(p, aheadMs=0, minMs=1000)
            with open(f['path'], 'rb') as fh:
                data = fh.read()
            if not with_tag:
                check('tagBytes' not in f and data[:3] != b'ID3', 'no tag without audioTag')
                plain = adts_split(data)
                continue
            t, rest = id3_split(data)
            check(f['tagBytes'] == len(t) and f['bytes'] == len(rest), 'sizes: %r tag %d rest %d' % (f, len(t), len(rest)))
            check(t[10:len(tag) - 5] == tag[10:-5], 'the frames of Core\'s tag, its padding dropped')
            tpe1 = t[len(tag) - 5:]
            check(tpe1[:4] == b'TPE1' and tpe1[10:11] == b'\x00', 'TPE1 added: %r' % tpe1)
            text = tpe1[11:].decode('latin-1')
            check(re.match(r'^0:0\d / 0:1\d$', text) is not None, 'start / length of a 10 s clip: %r' % text)
            # both cuts start near 0:00; where they overlap, frame for frame the same bytes
            mine = adts_split(rest)
            check(len(mine) > 20 and mine[0] in plain, 'plain ADTS after the tag, frames of the same film')
            k = plain.index(mine[0])
            n = min(len(mine), len(plain) - k)
            check(n > 20 and mine[:n] == plain[k:k + n], 'the sound is the same bytes as without a tag (%d frames)' % n)
        p.cmd('stop')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def colour_matrix_and_size_cap():
    p = Player().connect()
    try:
        for name, want in (('fixture_h264_sd_601.mkv', (640, 360, 0)), ('fixture_h264_1080p.mp4', (1280, 720, 1))):
            m = p.mark()
            p.open(media(name), autoplay=False)
            p.cmd('video', on=True)
            p.wait_state('Ready', 10, m)
            v = p.wait(lambda e: e.get('ev') == 'video', 10, 'video', m)
            h = p.header()
            check((h['w'], h['h'], h['matrix']) == want, '%s -> %r' % (name, h))
            check((v['w'], v['h']) == want[:2], 'video event size')
            check(h['range'] == 0 and v['range'] == 'limited', '%s is limited range: %r' % (name, h))
        # full range through the scaler: header, event and pixels agree
        m = p.mark()
        p.open(media('fixture_h264_1080p_fullrange.mp4'), autoplay=False)
        p.cmd('video', on=True)
        p.wait_state('Ready', 10, m)
        v = p.wait(lambda e: e.get('ev') == 'video', 10, 'video', m)
        deadline = time.time() + 5  # the video event comes just before the pixels: wait for the frame
        while time.time() < deadline and p.status()['frames']['shown'] < 1:
            time.sleep(0.02)
        h, frame = p.frame()
        ys = frame[:h['w'] * h['h']]
        lo, hi = min(ys), max(ys)
        print('    1080p full range scaled to %dx%d: header range %d, event %s, Y %d..%d' % (h['w'], h['h'], h['range'], v['range'], lo, hi))
        check((h['w'], h['h']) == (1280, 720), 'scaled')
        check(h['range'] == 1 and v['range'] == 'full', 'full range flagged: %r %r' % (h, v))
        # ffmpeg's own full-range 1280x720 bilinear scale of this frame spans 16..228; squeezed to
        # limited range it is 30..212 (measured in the dev image).
        check(lo <= 20 and hi >= 222, 'pixels stay full range (not squeezed to 16..235): %d..%d' % (lo, hi))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def unsupported_codecs():
    p = Player().connect()
    try:
        for name, code, detail in (('fixture_hevc_aac.mkv', 'unsupported_video_codec', 'hevc'),
                                   ('fixture_h264_10bit.mkv', 'unsupported_video_codec', 'h264 yuv420p10le'),
                                   ('fixture_h264_alac.mp4', 'unsupported_audio_codec', 'alac')):
            m = p.mark()
            p.open(media(name))
            info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
            err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
            check(err['code'] == code and err['detail'] == detail and err['retriable'] is False, '%s -> %r' % (name, err))
            check(info['seq'] < err['seq'], 'info comes before the error')
            p.wait_state('Error', 5, m)
            check(not os.listdir(p.media), 'no audio before the refusal')
            check(p.cmd('play')['err'] == 'bad_state', 'play in Error is bad_state')
            m = p.mark()
            p.cmd('stop')
            p.wait_state('Idle', 5, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def corrupt_inputs():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_garbage.mp4'))
        err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
        check(err['code'] == 'bad_media', 'garbage -> bad_media: %r' % err)
        p.wait_state('Error', 5, m)
        m = p.mark()
        p.open(media('does_not_exist.mkv'))
        err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
        check(err['code'] == 'source_gone', 'missing file -> source_gone: %r' % err)
        # damaged in the middle: keeps going to the end, no crash
        m = p.mark()
        p.open(media('fixture_damaged.mkv'), startMs=3000)
        p.cmd('video', on=True)
        p.wait_state('Playing', 10, m)
        p.wait(lambda e: e.get('ev') == 'state' and e.get('state') in ('Ended', 'Error'), 15, 'end', m)
        st = p.status()
        print('    damaged clip: state %s, frames %r' % (st['state'], st['frames']))
        check(p.proc.poll() is None, 'player alive after damaged input')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def http_range_playback():
    files = {'/stream/fixture.mp4': media('fixture_moov_end.mp4')}
    srv, base = start_server(files)
    p = Player().connect()
    try:
        url = base + '/stream/fixture.mp4?link=FIXTUREHASH&index=1&play'
        m = p.mark()
        p.open(url)
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        s0 = p.header()['seq']
        time.sleep(1.5)
        check(p.header()['seq'] > s0 + 30, 'frames advance over HTTP')
        ranges = [r['range'] for r in srv.requests]
        size = os.path.getsize(media('fixture_moov_end.mp4'))
        check(all(r and r.startswith('bytes=') for r in ranges), 'every request has a Range: %r' % ranges)
        offs = [int(r[6:].split('-')[0]) for r in ranges]
        check(any(o > size // 2 for o in offs), 'moov at the end read through a tail Range: %r' % offs)
        n0 = len(srv.requests)
        m = p.mark()
        p.cmd('seek', ms=500)  # backwards: needs a new Range request
        p.wait_state('Playing', 10, m)
        check(abs(p.status()['posMs'] - 500) < 600, 'position after HTTP seek')
        check(len(srv.requests) > n0, 'seek made a new Range request')
        p.wait_state('Ended', 10, m)
        log = p.logtext()
        check('127.0.0.1' in log and 'FIXTUREHASH' not in log and '/stream/' not in log, 'log shows the host only')
    finally:
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def http_errors_and_auth():
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, need_auth='Basic ZmFrZXVzZXI6ZmFrZXBhc3M=')  # fakeuser:fakepass
    p = Player().connect()
    try:
        good = {'user': 'fakeuser', 'password': 'fakepass'}
        for url, auth, code in ((base + '/a.mkv', None, 'auth'),
                                (base + '/a.mkv', {'user': 'fakeuser', 'password': 'wrong'}, 'auth'),
                                (base + '/missing.mkv', good, 'source_gone'),
                                (base + '/fixture_over_maxsize.mkv', good, 'source_refused')):  # 403 is not auth (spec-3)
            m = p.mark()
            p.open(url, auth=auth)
            err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
            check(err['code'] == code, '%s -> %r' % (code, err))
            p.wait_state('Error', 5, m)
        m = p.mark()
        p.open(base + '/a.mkv', auth=good, autoplay=False)
        p.wait_state('Ready', 15, m)
        check(srv.requests[-1]['auth'] == 'Basic ZmFrZXVzZXI6ZmFrZXBhc3M=', 'Basic auth from the session fields')
        log = p.logtext()
        check('fakepass' not in log and 'ZmFrZXVz' not in log and 'fakeuser' not in log, 'no credentials in the log')
    finally:
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def http_reconnect_after_drop():
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, drop_after=1500000, down_for=2.5)
    p = Player(extra=['--net-retry-ms', '20000', '--vq-max-ms', '6000']).connect()
    try:
        m = p.mark()
        p.open(base + '/a.mkv')
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        lost = p.wait(lambda e: e.get('ev') == 'flags' and e['flags']['reconnecting'], 15, 'reconnecting flag', m)
        back = p.wait(lambda e: e.get('ev') == 'flags' and not e['flags']['reconnecting'] and e['seq'] > lost['seq'], 15, 'link back', m)
        print('    link dropped by the server, back after %.2f s' % (back['_t'] - lost['_t']))
        p.wait_state('Ended', 20, m)
        check(srv.dropped, 'the server did drop the connection')
        resumed = [r for r in srv.requests if r['range'] and r['range'] != 'bytes=0-']
        check(resumed, 'reconnect asks for the missing range')
        check(p.status()['frames']['shown'] > 200, 'played through: %r' % p.status()['frames'])
    finally:
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def http_link_down_gives_network_error():
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files)
    port = srv.server_address[1]
    srv.shutdown()
    srv.server_close()
    p = Player(extra=['--net-retry-ms', '2500']).connect()
    try:
        m = p.mark()
        t0 = time.time()
        p.open('http://127.0.0.1:%d/a.mkv' % port)
        err = p.wait(lambda e: e.get('ev') == 'error', 15, 'error', m)
        check(err['code'] == 'network' and err['retriable'] is True, 'network error: %r' % err)
        check(1.5 < time.time() - t0 < 8, 'gave up after the retry budget')
    finally:
        check(p.close() == 0, 'clean exit')


def progress_events(p, start=0):
    with p.cv:
        return [e for e in p.events[start:] if e.get('ev') == 'progress']


@test
def http_slow_headers_still_play():
    """TorrServer sends no header until the piece is there (cold start): 30 s without a byte, then
    data. The first-header wait (60 s) is not the 15 s idle timeout: the session must play, and the
    UI gets `progress` {stage: connecting} at most twice a second meanwhile."""
    files = {'/stream/fixture.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, hdr_delay=lambda off: 30.0 if off == 0 else 0)
    p = Player().connect()
    try:
        m = p.mark()
        t0 = time.time()
        p.open(base + '/stream/fixture.mkv?link=FIXTUREHASH&index=1&play')
        p.cmd('video', on=True)
        p.wait_state('Playing', 50, m)
        waited = time.time() - t0
        check(waited >= 29, 'the header really came late (%.1f s)' % waited)
        check(not [e for e in p.events[m:] if e.get('ev') == 'error'], 'no error while waiting')
        prog = [e for e in progress_events(p, m) if e['stage'] == 'connecting']
        check(len(prog) >= 20, 'progress while connecting: %d events' % len(prog))
        gaps = [b['_t'] - a['_t'] for a, b in zip(prog, prog[1:])]
        check(min(gaps) > 0.3, 'at most ~2 progress events per second: min gap %.3f s' % min(gaps))
        check(all(e['attempt'] == 1 for e in prog), 'one request, no retry: %r' % [e['attempt'] for e in prog][:5])
        check(prog[-1]['waitedMs'] >= 25000 and prog[-1]['waitedMs'] > prog[0]['waitedMs'], 'waitedMs grows: %r' % prog[-1])
        check(all(set(e) >= {'stage', 'attempt', 'waitedMs', 'bytes'} for e in prog), 'progress fields %r' % prog[0])
        s0 = p.header()['seq']
        time.sleep(1.0)
        check(p.header()['seq'] > s0 + 15, 'frames advance after the slow header')
        print('    header after %.1f s, %d progress events, last %r' % (
            waited, len(prog), {k: v for k, v in prog[-1].items() if k not in ('_t', 'seq')}))
    finally:
        check(p.close() == 0, 'clean exit')
        srv.stopping = True
        srv.shutdown()


@test
def http_never_headers_gives_network_error():
    """A server that accepts and never answers: Error network, detail "no_headers head 0", within
    the open cap (shortened here: --open-timeout-ms 8000, --http-header-ms 3000; 120 s / 60 s by
    default). Every attempt is logged with reason and offset; the control socket keeps answering."""
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, hdr_delay=lambda off: None)
    p = Player(extra=['--open-timeout-ms', '8000', '--http-header-ms', '3000']).connect()
    try:
        m = p.mark()
        t0 = time.time()
        p.open(base + '/a.mkv')
        time.sleep(1.0)
        t1 = time.time()
        st = p.ctl_conn().cmd('status')
        check(st['ok'] and time.time() - t1 < 1.0, 'ctl status answers while connecting')
        check(st['data']['state'] == 'Resolving' and st['data']['version'], 'ctl status %r' % st['data'])
        err = p.wait(lambda e: e.get('ev') == 'error', 20, 'error', m)
        took = time.time() - t0
        check(err['code'] == 'network' and err['retriable'] is True, 'network error: %r' % err)
        check(err['detail'] == 'no_headers head 0', 'detail: %r' % err['detail'])
        check(7 < took < 12, 'within the open cap: %.1f s' % took)
        p.wait_state('Error', 5, m)
        log = p.logtext()
        check('net: attempt 1 to 127.0.0.1 at 0 (head) failed: no_headers' in log, 'attempt logged')
        check('net: giving up on 127.0.0.1' in log, 'give-up logged')
        check(srv.held >= 2, 'retried within the cap: %d requests' % srv.held)
        print('    error after %.1f s, %d attempts: %r' % (took, srv.held, err['detail']))
    finally:
        check(p.close() == 0, 'clean exit')
        srv.stopping = True
        srv.shutdown()


@test
def http_tail_budget_kept_across_rereads():
    """moov at the end, the tail never answers (cold mp4 tail): FFmpeg reads the tail again after a
    failed read; the retry budget belongs to the outage, so the session fails once, fast."""
    path = media('fixture_moov_end.mp4')
    size = os.path.getsize(path)
    files = {'/m.mp4': path}
    srv, base = start_server(files, hdr_delay=lambda off: None if off > size // 2 else 0)
    p = Player(extra=['--net-retry-ms', '4000', '--http-header-ms', '1500', '--open-timeout-ms', '60000']).connect()
    try:
        m = p.mark()
        t0 = time.time()
        p.open(base + '/m.mp4')
        err = p.wait(lambda e: e.get('ev') == 'error', 30, 'error', m)
        took = time.time() - t0
        check(err['code'] == 'network', 'network error: %r' % err)
        check(err['detail'].startswith('no_headers tail '), 'tail detail: %r' % err['detail'])
        check(took < 9, 'one budget, not one per re-read: %.1f s' % took)
        tail = [r for r in srv.requests if r['range'] and int(r['range'][6:].split('-')[0]) > size // 2]
        print('    tail failed after %.1f s, %d tail requests: %r' % (took, len(tail), err['detail']))
    finally:
        check(p.close() == 0, 'clean exit')
        srv.stopping = True
        srv.shutdown()


@test
def progress_buffering_and_reconnecting():
    """progress {stage: buffering, percent} while filling, {stage: reconnecting} during an outage."""
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, drop_after=1500000, down_for=2.5)
    p = Player(extra=['--net-retry-ms', '20000', '--vq-max-ms', '6000']).connect()
    try:
        m = p.mark()
        p.open(base + '/a.mkv')
        p.wait_state('Playing', 15, m)
        p.wait(lambda e: e.get('ev') == 'flags' and not e['flags']['reconnecting'] and
               any(x.get('ev') == 'flags' and x['flags']['reconnecting'] for x in p.events[m:]), 20, 'outage over', m)
        stages = [e['stage'] for e in progress_events(p, m)]
        check('reconnecting' in stages, 'reconnecting progress: %r' % stages)
        rec = [e for e in progress_events(p, m) if e['stage'] == 'reconnecting']
        check(all(e['attempt'] >= 1 and e['waitedMs'] >= 0 for e in rec), 'reconnecting fields %r' % rec[:2])
        buf = [e for e in progress_events(p, m) if e['stage'] == 'buffering']
        check(all(0 <= e['percent'] <= 99 for e in buf), 'buffering percent %r' % buf[:3])
        print('    progress stages: %s' % ' '.join(sorted(set(stages))))
    finally:
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def progress_buffering_percent():
    """A slow link (~1.5x the clip's bitrate): progress {stage: buffering} with a percent that grows."""
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    srv, base = start_server(files, rate=550000)
    p = Player().connect()
    try:
        m = p.mark()
        p.open(base + '/a.mkv')
        p.wait_state('Playing', 30, m)
        buf = [e for e in progress_events(p, m) if e['stage'] == 'buffering']
        check(len(buf) >= 3, 'buffering progress: %r' % [(e['stage'], e.get('percent')) for e in progress_events(p, m)])
        pcts = [e['percent'] for e in buf]
        check(all(0 <= x <= 99 for x in pcts) and pcts[-1] > pcts[0], 'percent grows: %r' % pcts)
        check(buf[-1]['bytes'] > buf[0]['bytes'] > 0, 'bytes grow')
        print('    buffering percent %s' % pcts)
    finally:
        check(p.close() == 0, 'clean exit')
        srv.stopping = True
        srv.shutdown()


@test
def memory_stays_bounded():
    big = media('fixture_big_30s.mkv')
    size_mb = os.path.getsize(big) / 1048576.0
    for extra, cap, limit in (([], 192 * 1048576, 320),
                              (['--vq-max-bytes', str(64 * 1048576)], 64 * 1048576, 320),
                              (['--vq-max-bytes', str(16 * 1048576)], 16 * 1048576, 160),
                              (['--vq-max-bytes', str(4 * 1048576)], 4 * 1048576, 160)):
        p = Player(extra=extra).connect()
        try:
            m = p.mark()
            p.open(big, autoplay=False)
            p.cmd('video', on=True)
            p.wait_state('Ready', 20, m)
            time.sleep(2.5)  # an unbounded demuxer would read the whole file now
            st = p.status()
            q = st['queue']
            check(q['bytes'] <= cap + 2 * 1048576, 'queue bytes %d over cap %d' % (q['bytes'], cap))
            check(q['capBytes'] == cap and q['ms'] <= 300000 + 200, 'queue %r' % q)
            m = p.mark()
            p.cmd('play')
            p.wait_state('Playing', 5, m)
            disk = 0
            for _ in range(4):
                c = audio_cut(p, minMs=0)
                sdir = os.path.dirname(c['path'])
                disk = max(disk, sum(os.path.getsize(os.path.join(sdir, n)) for n in os.listdir(sdir)) / 1048576.0)
                time.sleep(1)
            hwm = p.proc_status('VmHWM') / 1024.0
            st = p.status()
            print('    file %.0f MiB, vq cap %d MiB: queue %.1f MiB / %d ms, peak RSS %.1f MiB, audio files %.2f MiB, shown %d'
                  % (size_mb, cap // 1048576, st['queue']['bytes'] / 1048576.0, st['queue']['ms'], hwm, disk, st['frames']['shown']))
            check(st['queue']['bytes'] <= cap + 2 * 1048576, 'queue stays capped while playing')
            if ARGS.sanitized:
                print('    (ASan build: RSS bounds not checked, queue caps still checked)')
                continue
            check(hwm + disk < limit, 'peak RSS %.1f MiB + files %.2f MiB under %d MiB' % (hwm, disk, limit))
            if limit == 160:
                check(hwm < size_mb, 'peak RSS below the file size')
        finally:
            check(p.close() == 0, 'clean exit')


@test
def suspend_resume_and_timeout():
    p = Player(extra=['--suspend-timeout-ms', '1500']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 10, m)
        m = p.mark()
        check(p.cmd('suspend')['ok'], 'suspend')
        p.wait_state('Suspended', 5, m)
        time.sleep(0.2)
        s0 = p.header()['seq']
        time.sleep(0.5)
        check(p.header()['seq'] == s0, 'no frames while suspended')
        check(p.cmd('play')['err'] == 'bad_state', 'play from Suspended needs resume first')
        m = p.mark()
        check(p.cmd('resume')['ok'], 'resume')
        p.wait_state('Paused', 5, m)
        m = p.mark()
        p.cmd('play')
        p.wait_state('Playing', 5, m)
        m = p.mark()
        p.cmd('suspend')
        p.wait_state('Suspended', 5, m)
        e = p.wait_state('Idle', 5, m)
        check(e.get('reason') == 'suspend_timeout', 'timeout releases the session: %r' % e)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def client_loss_fail_safe():
    p = Player(extra=['--orphan-ms', '1500']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 10, m)
        p.drop()
        time.sleep(0.4)
        p.events = []
        p.connect()
        st = p.status()
        check(st['state'] == 'Paused' and st['videoOn'] is False, 'disconnect -> video off + paused: %r' % st['state'])
        p.drop()
        time.sleep(2.5)
        p.events = []
        p.connect()
        check(p.status()['state'] == 'Idle', 'no client for --orphan-ms -> session stopped')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_clock_reanchors():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 10, m)
        pos = p.status()['posMs']
        mono = int(time.clock_gettime(time.CLOCK_MONOTONIC) * 1000)
        r = p.cmd('clock', elapsedMs=pos + 800, monoMs=mono)
        check(r['data']['applied'] and 600 <= r['data']['driftMs'] <= 820, 'applied with its drift: %r' % r)
        after = p.status()['posMs']
        check(700 <= after - pos <= 1000, 'clock re-anchored by +0.8 s: %d -> %d' % (pos, after))
        r = p.cmd('clock', elapsedMs=p.status()['posMs'] + 1500, monoMs=mono_ms())
        check(r['data'].get('why') == 'far' and r['data']['driftMs'] > 1000, 'more than 1 s off is refused: %r' % r)
        p.cmd('seek', ms=2000)  # a new record after the seek: smaller readings count again
        p.wait_state('Playing', 10, p.mark() - 1)
        pos = p.status()['posMs']
        mono = int(time.clock_gettime(time.CLOCK_MONOTONIC) * 1000)
        p.cmd('clock', elapsedMs=pos + 50, monoMs=mono)
        check(abs(p.status()['posMs'] - pos) < 100, 'drift under 120 ms is ignored')
    finally:
        check(p.close() == 0, 'clean exit')

def wait_frame_after(p, seq0, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if os.path.exists(p.mgvf) and p.header()['seq'] > seq0:
            return True
        time.sleep(0.01)
    return False


def seq_now(p):
    return p.header()['seq'] if os.path.exists(p.mgvf) else 0


def mono_ms():
    return int(time.clock_gettime(time.CLOCK_MONOTONIC) * 1000)


@test
def video_on_mid_play():
    """Parked after driving: video goes on while audio plays. Keyframes only at 0 and 10 s."""
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_20s_gop10s.mp4'))
        p.wait_state('Playing', 15, m)
        time.sleep(2.5)
        # 1) video on at ~3 s, 7 s before the next keyframe
        m = p.mark()
        s0 = seq_now(p)
        p.cmd('video', on=True)
        check(wait_frame_after(p, s0), 'a frame is shown after video on mid-play')
        st = p.status()
        d = st['frames']['lastShownMs'] - st['posMs']
        print('    video on at %d ms: first frame %d ms, %+d ms from the clock' % (st['posMs'], st['frames']['lastShownMs'], d))
        check(abs(d) <= 300, 'the frame shown is the current one, not the next keyframe: %r' % st['frames'])
        s1 = p.header()['seq']
        time.sleep(1.0)
        fps = p.header()['seq'] - s1
        check(fps >= 20, 'frames keep coming: %d in 1 s' % fps)
        evs = p.events[m:]
        check(not any(e.get('ev') == 'state' for e in evs), 'no state change (no spurious Buffering): %r'
              % [e.get('state') for e in evs if e.get('ev') == 'state'])
        wait_eof(p)
        c = audio_cut(p, aheadMs=0)
        n = adts_frames(c['path'])[0]
        check(c['startMs'] - c['posMs'] < 40 and c['untilMs'] >= 19900, 'sound goes on over the video resync: %r' % c)
        check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25, 'no packet twice or missing after the re-read: %d' % n)
        # 2) paused: video off and on shows the current frame again
        m = p.mark()
        p.cmd('pause')
        p.wait_state('Paused', 5, m)
        p.cmd('video', on=False)
        time.sleep(0.3)
        s0 = seq_now(p)
        p.cmd('video', on=True)
        check(wait_frame_after(p, s0), 'paused: video on shows a frame')
        st = p.status()
        check(abs(st['frames']['lastShownMs'] - st['posMs']) <= 60, 'paused: frame at the position %r / %d'
              % (st['frames'], st['posMs']))
        # 3) after the last keyframe (12.5 s, the clip ends at 20 s with no later keyframe)
        m = p.mark()
        p.cmd('video', on=False)
        p.cmd('play')
        p.wait_state('Playing', 5, m)
        p.cmd('seek', ms=12500)
        time.sleep(0.5)
        deadline = time.time() + 10
        while time.time() < deadline:
            time.sleep(0.3)
            if p.status()['state'] == 'Playing':
                break
        m = p.mark()
        s0 = seq_now(p)
        shown0 = p.status()['frames']['shown']
        p.cmd('video', on=True)
        check(wait_frame_after(p, s0), 'a frame is shown with no later keyframe')
        st = p.status()
        d = st['frames']['lastShownMs'] - st['posMs']
        print('    video on at %d ms (last keyframe 10 s): first frame %+d ms from the clock' % (st['posMs'], d))
        check(abs(d) <= 300, 'current frame after the last keyframe: %r' % st['frames'])
        p.wait_state('Ended', 15, m)
        shown = p.status()['frames']['shown'] - shown0
        print('    frames shown from there to the end: %d' % shown)
        check(shown >= 100, 'plays on to the end with video: %d frames' % shown)
        check(not any(e.get('ev') == 'state' and e.get('state') == 'Buffering' for e in p.events[m:]),
              'no Buffering caused by video on')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_files_deleted_behind_position():
    """Sound more than 5 s behind the position leaves the store; only the newest two files stay."""
    p = Player(extra=['--vq-max-ms', '4000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_20s_gop10s.mp4'))
        p.wait_state('Playing', 15, m)
        cuts = []
        for _ in range(4):
            cuts.append(audio_cut(p, minMs=500))
            time.sleep(2.2)
        st = p.status()
        print('    at %d ms: store %r' % (st['posMs'], st['audio']))
        check(st['posMs'] > 8000 and 5000 < st['audio']['storeMs'] - st['audio']['leadMs'] < 5600, 'kept 5 s behind: %r' % st['audio'])
        check([os.path.exists(c['path']) for c in cuts] == [False, False, True, True], 'newest two files kept')
        check(st['audio']['files'] == 2 and st['audio']['bytes'] == cuts[2]['bytes'] + cuts[3]['bytes'], 'status.audio %r' % st['audio'])
    finally:
        check(p.close() == 0, 'clean exit')


@test
def http_short_206_responses():
    """A server may answer "bytes=N-" with a smaller range: the player must ask again, not stop."""
    files = {'/a.mkv': media('fixture_h264_aac_720p.mkv')}
    cap = 512 * 1024
    srv, base = start_server(files, cap=cap)
    p = Player().connect()
    try:
        m = p.mark()
        p.open(base + '/a.mkv')
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        p.wait(lambda e: e.get('ev') == 'state' and e.get('state') in ('Ended', 'Error'), 25, 'end', m)
        st = p.status()
        errs = [e for e in p.events[m:] if e.get('ev') == 'error']
        size = os.path.getsize(media('fixture_h264_aac_720p.mkv'))
        print('    %d requests for %d bytes with %d KiB per response: state %s at %d ms, shown %d'
              % (len(srv.requests), size, cap // 1024, st['state'], st['posMs'], st['frames']['shown']))
        check(not errs and st['state'] == 'Ended', 'no error: %r' % errs)
        check(st['posMs'] >= 9500 and st['frames']['shown'] > 250, 'played to the end: %r' % st)
        check(len(srv.requests) >= size // cap, 'asked again after each short response')
    finally:
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def slow_dns_does_not_block_control():
    if not ARGS.dns_shim:
        print('    (no --dns-shim: skipped)')
        return
    env = {'LD_PRELOAD': os.path.abspath(ARGS.dns_shim)}
    if ARGS.sanitized:
        env['ASAN_OPTIONS'] = 'verify_asan_link_order=0'
    p = Player(env=env).connect()
    try:
        url = 'http://media.fixture-slow-dns.invalid:8090/a.mkv'
        m = p.mark()
        p.open(url)
        p.wait_state('Resolving', 5, m)
        time.sleep(0.5)
        t0 = time.time()
        r = p.cmd('stop', timeout=5)
        dt = time.time() - t0
        print('    stop during a hung DNS lookup answered in %.2f s' % dt)
        check(r['ok'] and dt < 1.5, 'stop is not blocked by DNS: %r in %.2f s' % (r, dt))
        p.wait_state('Idle', 3, m)
        check(p.status()['state'] == 'Idle', 'control socket still answers')
        # a new open during a hung lookup replaces the session at once, too
        m = p.mark()
        p.open(url)
        p.wait_state('Resolving', 5, m)
        t0 = time.time()
        r = p.open(media('fixture_h264_aac_720p.mp4'), autoplay=False, timeout=5)
        check(r['ok'] and time.time() - t0 < 1.5, 'open replaces a session stuck in DNS')
        p.wait_state('Ready', 10, m)
        # the lookup times out on its own (10 s) and fails as a retriable network problem: not
        # waited for here; the log must not show the URL path
        check('/a.mkv' not in p.logtext(), 'log shows the host only')
    finally:
        check(p.close() == 0, 'clean exit')


class FakeDns:
    """FAKE DNS server (FIXTURE) on loopback UDP: A answers for the names in `table`, NXDOMAIN for
    anything else. Stands in for the mgu-uplink lease's DNS servers."""

    def __init__(self, table):
        self.table = {k.lower(): v for k, v in table.items()}
        self.queries = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(('127.0.0.1', 0))
        self.sock.settimeout(0.1)
        self.port = self.sock.getsockname()[1]
        self.stop = False
        self.th = threading.Thread(target=self._run, daemon=True)
        self.th.start()

    def _run(self):
        while not self.stop:
            try:
                q, peer = self.sock.recvfrom(512)
            except socket.timeout:
                continue
            except OSError:
                return
            off, labels = 12, []
            while off < len(q) and q[off]:
                labels.append(q[off + 1:off + 1 + q[off]].decode('ascii', 'replace'))
                off += 1 + q[off]
            name = '.'.join(labels).lower()
            self.queries.append(name)
            qend = off + 5
            addr = self.table.get(name)
            flags = 0x8180 if addr else 0x8183
            resp = q[:2] + struct.pack('>HHHHH', flags, 1, 1 if addr else 0, 0, 0) + q[12:qend]
            if addr:
                resp += struct.pack('>HHHIH', 0xC00C, 1, 1, 60, 4) + socket.inet_aton(addr)
            self.sock.sendto(resp, peer)

    def close(self):
        self.stop = True
        self.th.join(2)
        self.sock.close()


@test
def lease_dns_resolves_stream_host():
    """mgu-uplink: the head unit's system resolver answers no internet names, so a TorrServer
    configured by host name is looked up through the lease's dns servers (docs/PLAYER.md §4.1).
    With the slow-DNS shim the name is one getaddrinfo would hang on: the lease path must not
    touch the system resolver at all."""
    files = {'/stream/fixture.mp4': media('fixture_h264_aac_720p.mp4')}
    srv, base = start_server(files)
    port = srv.server_address[1]
    name = 'media.fixture-slow-dns.invalid' if ARGS.dns_shim else 'media.fixture-lease.invalid'
    dns = FakeDns({name: '127.0.0.1'})
    env = {}
    if ARGS.dns_shim:
        env['LD_PRELOAD'] = os.path.abspath(ARGS.dns_shim)
        if ARGS.sanitized:
            env['ASAN_OPTIONS'] = 'verify_asan_link_order=0'
    tmp = tempfile.mkdtemp(prefix='cd-lease-')
    lease = os.path.join(tmp, 'lease.json')
    with open(lease, 'w') as f:  # FIXTURE lease, shaped like /run/mgu-uplink/lease.json
        json.dump({'interface': 'vethuplink', 'ip': '192.0.2.50', 'prefix': 24, 'router': '192.0.2.1',
                   'dns': ['2001:db8::53', '127.0.0.1:%d' % dns.port], 'leaseSeconds': 3600,
                   'updated': '2026-01-01T00:00:00Z'}, f, indent=2)
    p = Player(extra=['--dns-lease', lease, '--net-retry-ms', '1500'], env=env).connect()
    try:
        url = 'http://%s:%d/stream/fixture.mp4?link=FIXTUREHASH&index=1&play' % (name, port)
        m = p.mark()
        t0 = time.time()
        p.open(url)
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        print('    playing via lease DNS in %.2f s' % (time.time() - t0))
        check(name in dns.queries, 'asked the lease server: %r' % dns.queries)
        check(srv.requests and all(r['host'] == '%s:%d' % (name, port) for r in srv.requests),
              'Host header keeps the name: %r' % [r['host'] for r in srv.requests])
        s0 = p.header()['seq']
        time.sleep(1.0)
        check(p.header()['seq'] > s0 + 15, 'frames advance')
        # a seek reconnects: the cached answer is used, no new query
        nq = len(dns.queries)
        m = p.mark()
        p.cmd('seek', ms=200)
        p.wait_state('Playing', 10, m)
        check(len(dns.queries) == nq, 'cached lease answer on reconnect: %r' % dns.queries)
        p.cmd('stop')
        # a name the lease server does not know: NXDOMAIN, the system resolver as the last try, then
        # the retriable network error
        m = p.mark()
        p.open('http://missing.fixture-lease.invalid:%d/stream/fixture.mp4' % port)
        err = p.wait(lambda e: e.get('ev') == 'error', 30, 'error', m)
        check(err['code'] == 'network', 'unknown name -> network: %r' % err)
        check('missing.fixture-lease.invalid' in dns.queries, 'asked the lease server for it')
        log = p.logtext()
        check("no address from the uplink lease's DNS (no such name)" in log, 'lease miss logged')
        check('via the uplink lease' in log, 'lease answer logged')
        check('/stream/fixture.mp4' not in log and 'FIXTUREHASH' not in log, 'log shows the host only')
    finally:
        check(p.close() == 0, 'clean exit')
        dns.close()
        srv.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)


@test
def bad_options_and_frame_file_checks():
    for bad in (['--peer-uid', 'abc'], ['--peer-uid', ''], ['--peer-uid', '-1'], ['--orphan-ms', '-5'],
                ['--threads', '9'], ['--vq-max-ms', '10x'], ['--suspend-timeout-ms'], ['--max-size', '640x360x'],
                ['--dns-lease'], ['--dns-lease', 'x' * 600]):
        r = subprocess.run([ARGS.bin, '--socket', '/nonexistent/x.sock'] + bad, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
        check(r.returncode == 2, '%r must exit 2, got %d' % (bad, r.returncode))
    # an existing frame file readable by others is refused (somebody else could have planted it)

    def plant(pl):
        with open(pl.mgvf, 'wb') as f:
            f.write(b'\0' * 64)
        os.chmod(pl.mgvf, 0o644)
    p = Player(before_start=plant).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
        check(err['code'] == 'internal' and err['detail'] == 'mgvf_open', 'world-readable frame file refused: %r' % err)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_file_failure_is_an_error():
    """A file that cannot be made or written is an audioCut error; the film goes on and a later cut works."""
    def film_goes_on(p, m):
        st = p.status()
        time.sleep(0.5)
        check(p.status()['posMs'] - st['posMs'] > 400, 'the film goes on')
        check(not [e for e in p.events[m:] if e.get('ev') == 'error'], 'no session error')

    p = Player().connect()
    try:  # the session dir vanished
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        sdir = os.path.dirname(audio_cut(p)['path'])
        os.rename(sdir, sdir + '.gone')
        cut_fails(p, 'internal', 'audio_file')
        film_goes_on(p, m)
        os.rename(sdir + '.gone', sdir)
        audio_cut(p)
    finally:
        check(p.close() == 0, 'clean exit')

    p = Player(before_start=lambda pl: os.rmdir(pl.media)).connect()
    try:  # no media dir at open; made later
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        cut_fails(p, 'internal', 'audio_file')
        film_goes_on(p, m)
        os.mkdir(p.media)
        audio_cut(p)
    finally:
        check(p.close() == 0, 'clean exit')

    full = tempfile.mkdtemp(prefix='cd-full-', dir='/dev/shm')
    p = Player(extra=['--media-dir', full]).connect()
    try:  # a full tmpfs (Docker's small /dev/shm): ENOSPC
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        with open(os.path.join(full, 'filler'), 'wb', buffering=0) as f:
            try:
                for _ in range(16384):  # at most 1 GiB
                    f.write(b'x' * 65536)
                raise Fail('/dev/shm is too large to fill')
            except OSError:
                pass
        cut_fails(p, 'internal', 'audio_write')
        check([n for _, _, fs in os.walk(full) for n in fs] == ['filler'], 'no partial file left')
        film_goes_on(p, m)
        os.unlink(os.path.join(full, 'filler'))
        audio_cut(p)
    finally:
        check(p.close() == 0, 'clean exit')
        shutil.rmtree(full, ignore_errors=True)


@test
def cut_is_complete_and_starts_at_position():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        for ahead in (0, 200, 1500):
            c = audio_cut(p, aheadMs=ahead)
            mono = mono_ms()
            size = os.path.getsize(c['path'])
            n = adts_frames(c['path'])[0]
            check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25, '%d frames for %r' % (n, c))
            check(abs(c['startMs'] - c['posMs'] - ahead) <= 32, 'starts at the asked position: %r' % c)
            check(abs(c['dueMonoMs'] - mono - (c['startMs'] - p.status()['posMs'])) < 60, 'dueMonoMs: %r at %d' % (c, mono))
            check(size == c['bytes'] and c['final'] is True, 'bytes / final %r' % c)
            time.sleep(2)
            check(os.path.getsize(c['path']) == size, 'the file never grows')
    finally:
        check(p.close() == 0, 'clean exit')


def he_signalled(src, dst, ext_sfi):
    """The same MKV with an explicit HE-AAC AudioSpecificConfig (AOT 5, core rate, then LC), same size."""
    with open(src, 'rb') as f:
        data = f.read()
    i = data.index(b'\x63\xa2\x85', data.index(b'A_AAC')) + 3  # CodecPrivate, 5 bytes
    old = int.from_bytes(data[i:i + 5], 'big') >> 24
    core, ch = old >> 7 & 15, old >> 3 & 15
    check(old >> 11 == 2 and ch == 2, 'fixture ASC is LC stereo: %x' % old)
    asc = (5 << 20 | core << 16 | ch << 12 | ext_sfi << 8 | 2 << 3) << 15  # 25 of 40 bits
    with open(dst, 'wb') as f:
        f.write(data[:i] + (asc & (1 << 40) - 1).to_bytes(5, 'big') + data[i + 5:])


@test
def aac_sample_rates():
    """The release FFmpeg gives AAC no frame length, and in TS a time only to the first frame of a PES."""
    he = [tempfile.mktemp(prefix='cd-he-', suffix='.mkv') for _ in range(2)]
    he_signalled(media('fixture_aac_24000.mkv'), he[0], 3)
    he_signalled(media('fixture_aac_22050.mkv'), he[1], 4)
    clips = [(media('fixture_h264_aac_720p.ts'), 48000)] + [(media('fixture_aac_%d.%s' % (r, c)), r) for r in (32000, 24000, 22050) for c in ('mkv', 'ts')]
    try:
        for path, rate in clips + [(he[0], 24000), (he[1], 22050)]:
            p = Player().connect()
            try:
                m = p.mark()
                p.open(path)
                p.wait_state('Playing', 15, m)
                wait_eof(p)
                c = audio_cut(p)
                n, sfi, _ = adts_frames(c['path'])
                print('    %s: %d frames, %d..%d ms' % (os.path.basename(path), n, c['startMs'], c['untilMs']))
                check(sfi == {48000: 3, 32000: 5, 24000: 6, 22050: 7}[rate], 'core rate in ADTS: %d' % sfi)
                check(c['final'] and c['untilMs'] > (29500 if rate < 48000 else 9800), 'one cut up to the end of the sound: %r' % c)
                check(abs(n * 1024000.0 / rate - (c['untilMs'] - c['startMs'])) < 60, '%d frames for %r' % (n, c))
            finally:
                check(p.close() == 0, 'clean exit')
    finally:
        for f in he:
            os.unlink(f)


def open_tracks(p, path, want, **fields):
    """Opens path; want: the expected place of the selected track in info.audio, or an error (code, detail)."""
    m = p.mark()
    r = p.open(path, **fields)
    check(r['ok'], 'open: %r' % r)
    info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
    sel = [i for i, a in enumerate(info['audio']) if a['selected']]
    if isinstance(want, tuple):
        err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
        check((err['code'], err['detail']) == want and not sel, '%r: %r, selected %r' % (fields, err, sel))
    else:
        check(sel == [want], '%s %r: selected %r, expected %d' % (os.path.basename(path), fields, sel, want))
        p.wait_state('Playing', 15, m)
        with p.cv:
            opened = [e for e in p.events[m:] if e.get('ev') == 'state' and e['state'] == 'Resolving']
        check(len(opened) == 1, 'one session')
    return info


@test
def track_titles_in_info():
    p = Player().connect()
    try:
        info = open_tracks(p, media('fixture_tracks.mkv'), 0)
        print('    info: ' + json.dumps({k: v for k, v in info.items() if k not in ('_t', '_m')}))  # ASCII: Ubuntu's python in a C locale
        a = info['audio']
        check([x['lang'] for x in a] == ['eng', 'rus', 'rus', 'rus', 'rus', 'ger', ''], 'languages: %r' % a)
        check([x['codec'] for x in a] == ['aac', 'ac3'] + ['aac'] * 5, 'codecs: %r' % a)
        check([x['playable'] for x in a] == [True] * 7 and [x['transcode'] for x in a] == [False, True] + [False] * 5,
              'playable, AC-3 turned into AAC: %r' % a)
        check([x.get('title') for x in a[:3]] == ['Original', 'Дубляж 5.1', 'Комментарии режиссёра'], 'titles: %r' % a)
        check(a[4]['title'] == 'Дубляж [FIXTURE]' and 'title' not in a[5] and a[6]['title'] == 'Без языка', 'titles: %r' % a)
        n = len(a[3]['title'].encode())
        check(a[3]['title'].startswith('Профессиональный многоголосый') and 118 <= n <= 120, 'long title: %d bytes %r' % (n, a[3]))
        check(info['subs'] == [], 'no subtitles offered')
        a = open_tracks(p, media('fixture_tracks.mp4'), 0)['audio']
        check([x.get('title') for x in a] == [None, 'Дубляж FIXTURE', None], 'MP4 handler names: %r' % a)
        a = open_tracks(p, media('fixture_tracks_40.mkv'), 0)['audio']
        check(len(a) == 40 and all(x['title'].startswith('%d Проф' % i) and 118 <= len(x['title'].encode()) <= 120 for i, x in enumerate(a)), '40 tracks: %r' % a)
        a = open_tracks(p, media('fixture_tracks_62.mkv'), 0)['audio']
        check(len(a) == 62 and all(x['title'].startswith('%d "' % i) and len(x['title']) == 40 for i, x in enumerate(a)), '62 tracks, shorter titles: %r' % a)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_langs_pick_the_track():
    mkv, mp4, only = media('fixture_tracks.mkv'), media('fixture_tracks.mp4'), media('fixture_tracks_commentary.mkv')
    untagged = tempfile.mktemp(prefix='cd-nolang-', suffix='.mkv')
    with open(mkv, 'rb') as f:
        data = f.read()
    lang = b'\x22\xb5\x9c\x83'  # the Language element becomes a Void one
    check(data.count(lang + b'rus') == 4, 'fixture language tags')
    with open(untagged, 'wb') as f:
        f.write(data.replace(lang + b'rus', b'\xec\x85' + b'\0' * 5))
    p = Player().connect()
    try:
        hello = p.wait(lambda e: e.get('ev') == 'hello', 5, 'hello')
        check('audio_langs' in hello['caps'], 'capability: %r' % hello)
        open_tracks(p, mkv, 4, audioLangs=['rus'])            # the AAC dubbing: not AC-3, not the commentary
        open_tracks(p, mkv, 4, audioLangs=['ja', 'ru-RU', 'en'])
        open_tracks(p, mkv, 0, audioLangs=['en', 'ru'])
        open_tracks(p, mkv, 5, audioLangs=['de'], audioTrack='auto')
        open_tracks(p, mkv, 0, audioLangs=['ja'])             # no such track: the first AAC one
        open_tracks(p, mkv, 0, audioLangs=['und'])
        open_tracks(p, mkv, 0, audioLangs=[])
        open_tracks(p, mkv, 2, audioLangs=['en'], audioTrack=2)  # a named track wins, also a commentary
        open_tracks(p, mp4, 1, audioLangs=['ru'])
        open_tracks(p, mp4, 2, audioLangs=['uk'])             # Ukrainian is AC-3 only: turned into AAC (0.1.6)
        a = open_tracks(p, untagged, 0, audioLangs=['ru'])['audio']
        check([x['lang'] for x in a[:5]] == ['eng'] * 5, 'Matroska: no Language element means English: %r' % a)
        open_tracks(p, only, 1)                               # an old app: the first AAC track, as before
        open_tracks(p, only, 0, audioLangs=['en'])            # the AC-3 track, never the AAC commentary
        open_tracks(p, only, 0, audioLangs=[])
        open_tracks(p, only, 1, audioTrack=1, audioLangs=['en'])
        open_tracks(p, media('fixture_h264_ac3.mkv'), 0, audioLangs=['ru'])
        open_tracks(p, media('fixture_h264_ac3.mkv'), 0)     # an old app: no AAC, the track that can be turned into AAC
        open_tracks(p, media('fixture_h264_alac.mp4'), ('unsupported_audio_codec', 'alac'), audioLangs=['ru'])
        tok = p.session(mkv)
        for bad in ('ru', {}, [1], [''], ['r'], ['ru', None], ['x' * 17], ['ru'] * 9, [['ru']], ['р' * 2]):
            r = p.cmd('open', session=tok, audioLangs=bad)
            check(r.get('err') == 'bad_request' and r.get('detail') == 'audioLangs', '%r -> %r' % (bad, r))
        check(p.cmd('open', session=tok)['ok'], 'a refused open does not use up the token')
    finally:
        check(p.close() == 0, 'clean exit')
        os.unlink(untagged)


@test
def quick_relative_seeks_add_up():
    """+10 s pressed five times while the first seek still runs: +50 s, not +10 s."""
    srv, base = start_server({'/a.mkv': media('fixture_noise_60s.mkv')}, hdr_delay=lambda off: 0.4 if off else 0)
    for video in (True, False):
        p = Player(extra=['--vq-max-ms', '4000']).connect()
        try:
            m = p.mark()
            p.open(base + '/a.mkv')
            p.cmd('video', on=video)
            p.wait_state('Playing', 15, m)
            m = p.mark()
            pos = p.status()['posMs']
            for _ in range(5):
                p.cmd('seek', deltaMs=10000)
            p.wait_state('Playing', 20, m)
            now = p.status()['posMs']
            print('    video %s: %d -> %d' % (video, pos, now))
            check(49900 <= now - pos <= 51500, 'five +10 s presses: %d -> %d' % (pos, now))
            for _ in range(3):
                m = p.mark()
                p.cmd('seek', deltaMs=-10000)
                time.sleep(0.1)
            p.wait_state('Playing', 20, m)
            check(-30100 <= p.status()['posMs'] - now <= -27000, 'three -10 s presses: %d -> %d' % (now, p.status()['posMs']))
        finally:
            check(p.close() == 0, 'clean exit')
    srv.stopping = True
    srv.shutdown()


@test
def consecutive_cuts_join():
    p = Player(extra=['--vq-max-ms', '9000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 15, m)
        a = audio_cut(p)
        time.sleep(3)
        b = audio_cut(p)
        check(not a['final'] and a['untilMs'] < b['untilMs'], 'both cut mid-film %r %r' % (a, b))
        pa, pb = adts_packets(a['path']), adts_packets(b['path'])
        check(len(set(pa)) == len(pa), 'fixture packets are all different')
        k = pa.index(pb[0])
        check(abs(k * 1024 / 48.0 - (b['startMs'] - a['startMs'])) < 25, 'same film time, same packet (%d)' % k)
        check(pa[k:] == pb[:len(pa) - k] and len(pb) > len(pa) - k, 'the overlap is identical and goes on')
        print('    overlap of %d packets identical' % (len(pa) - k))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def cut_after_seek_between_keyframes():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_20s_gop10s.mp4'), startMs=6000)  # keyframes at 0 and 10 s
        p.wait_state('Playing', 15, m)
        old = audio_cut(p, aheadMs=0)
        check(5990 <= old['startMs'] <= 6300, 'resume between keyframes: %r' % old)
        for on, ms in ((False, 14000), (False, 3000), (True, 17000), (True, 7000)):
            p.cmd('video', on=on)
            m = p.mark()
            p.cmd('seek', ms=ms)
            p.wait_state('Playing', 10, m)
            r = p.cmd('clock', elapsedMs=100, monoMs=mono_ms(), fileId=old['fileId'])
            check(r['data'] == {'applied': False, 'why': 'file'}, 'ticks of a file from before the seek: %r' % r)
            check(os.path.exists(old['path']), 'MediaPlayer may still read the newest file after a seek')
            c = audio_cut(p, aheadMs=0)
            check(abs(c['startMs'] - c['posMs']) <= 32 and ms - 10 <= c['startMs'] < ms + 400, 'seek to %d: %r' % (ms, c))
            n = adts_frames(c['path'])[0]
            check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25, 'contiguous after the seek: %d' % n)
            old = c
    finally:
        check(p.close() == 0, 'clean exit')


@test
def cut_errors():
    p = Player(extra=['--vq-max-ms', '4000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 15, m)
        cut_fails(p, 'short_audio', minMs=20000)
        cut_fails(p, 'no_audio', 'ahead', aheadMs=5000)
        p.cmd('pause')
        cut_fails(p, 'bad_state')
        m = p.mark()
        p.open(media('fixture_h264_sd_601.mkv'))
        p.wait_state('Playing', 15, m)
        cut_fails(p, 'no_audio', 'none')
    finally:
        check(p.close() == 0, 'clean exit')
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_audio_6s_of_30s.mkv'), startMs=4000)
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        c = audio_cut(p, minMs=60000)
        check(c['final'] and 5900 <= c['untilMs'] <= 6100, 'minMs does not apply at the end: %r' % c)
        m = p.mark()
        p.cmd('seek', ms=8000)
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        cut_fails(p, 'no_audio', 'end')
        # a hole at 8..16 s: the file ends there (MediaPlayer would play on right across it)
        m = p.mark()
        p.open(media('fixture_audio_hole_8_16.mkv'), startMs=4000)
        p.wait_state('Playing', 15, m)
        c = audio_cut(p, minMs=1000)
        check(not c['final'] and 7900 <= c['untilMs'] <= 8100, 'a cut never spans a hole: %r' % c)
        cut_fails(p, 'short_audio', minMs=10000)
        m = p.mark()
        p.cmd('seek', ms=10000)
        p.wait_state('Playing', 15, m)
        cut_fails(p, 'no_audio', 'ahead')
        m = p.mark()
        p.cmd('seek', ms=17000)
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        check(audio_cut(p)['final'], 'sound after the hole')
    finally:
        check(p.close() == 0, 'clean exit')


# Quiet switch (docs/PLAYER.md §4.3): the synthetic clips have noise with 1.5 s of digital silence at 8.0-9.5 s.
QUIET_FROM, QUIET_TO = 8000, 9500


def quiet_cut(p, hole, **fields):
    t0 = time.time()
    c = audio_cut(p, holeMs=hole, **fields)
    c['_askMs'] = int((time.time() - t0) * 1000)
    return c


def check_quiet_cut(p, c, hole, what):
    """The car's silent switch time [switchMs, switchMs + hole] lies in the silent stretch; the numbers agree."""
    check('switchMs' in c and 'quietWhy' not in c, '%s: a quiet switch: %r' % (what, c))
    check(c['startMs'] - c['switchMs'] == hole, '%s: the cut starts holeMs after the switch: %r' % (what, c))
    check(c['dueMonoMs'] - c['switchDueMonoMs'] == hole, '%s: switchDueMonoMs: %r' % (what, c))
    # one AAC frame (21 ms) of tolerance at each edge: the encoder smears a hard edge over a frame or two
    check(QUIET_FROM - 50 <= c['switchMs'] and c['switchMs'] + hole <= QUIET_TO + 50,
          '%s: switch time %d..%d outside the silence %d..%d: %r' % (what, c['switchMs'], c['switchMs'] + hole, QUIET_FROM, QUIET_TO, c))
    # the latest quiet window (ties go to the later switch): an edge of AC-3 turned into AAC is smeared further (two
    # codecs, a few frames)
    check(c['switchMs'] + hole >= QUIET_TO - 250, '%s: the latest quiet window: %r' % (what, c))
    check(c['quietDb'] <= -40, '%s: silence is far below the average: %r' % (what, c))
    check(c['untilMs'] > 20000 and os.path.getsize(c['path']) == c['bytes'], '%s: the rest of the sound: %r' % (what, c))
    print('    %s: switch at %d ms (silence %d..%d), %d dB, reply after %d ms' % (what, c['switchMs'], QUIET_FROM, QUIET_TO, c['quietDb'], c['_askMs']))


@test
def quiet_switch_falls_in_silence():
    """audioCut with quietFromMs/quietToMs/holeMs: copied AAC and AC-3 turned into AAC (§4.3a) alike."""
    for name, transcoded in (('fixture_quiet_8s.mkv', False), ('fixture_quiet_8s_ac3.mkv', True)):
        p = Player().connect()
        try:
            m = p.mark()
            p.open(media(name))
            p.wait_state('Playing', 15, m)
            if transcoded:
                wait_transcoded(p)
            else:
                wait_eof(p)
            pos = p.status()['posMs']
            check(pos < 5000, 'the clip plays from its start: %d' % pos)
            c = quiet_cut(p, 500, aheadMs=300, minMs=7500, quietFromMs=pos + 1500, quietToMs=pos + 15000)
            check_quiet_cut(p, c, 500, name)
            mono = mono_ms()
            check(abs(c['switchDueMonoMs'] - mono - (c['switchMs'] - p.status()['posMs'])) < 80,
                  'switchDueMonoMs is when the clock reaches switchMs: %r at %d' % (c, mono))
            n = adts_frames(c['path'])[0]
            check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25, 'a whole file from startMs: %d frames, %r' % (n, c))
            # holeMs is clamped to 50..3000; a range that ends before the silence finds a louder place
            c = quiet_cut(p, 10, quietFromMs=QUIET_FROM - 1000, quietToMs=QUIET_FROM + 2000)
            check(c['startMs'] - c['switchMs'] == 50 and QUIET_FROM - 50 <= c['switchMs'] and c['switchMs'] + 50 <= QUIET_TO + 50,
                  'holeMs 10 -> 50: %r' % c)
            c = quiet_cut(p, 9000, quietFromMs=QUIET_FROM - 2500, quietToMs=QUIET_FROM - 1500)
            check(c['startMs'] - c['switchMs'] == 3000 and c['quietDb'] > -40, 'holeMs 9000 -> 3000, no silence there: %r' % c)
        finally:
            check(p.close() == 0, 'clean exit')


@test
def quiet_switch_falls_back_to_a_plain_cut():
    """No quiet window to look at: the plain cut at position + aheadMs, never an error; without the args the old reply."""
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_quiet_8s.mkv'))
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        pos = p.status()['posMs']
        # a range in the past, or beyond the stored sound minus minMs: plain cut
        for args in ({'quietFromMs': 0, 'quietToMs': max(0, pos - 100)}, {'quietFromMs': 38000, 'quietToMs': 39000}):
            c = audio_cut(p, aheadMs=1500, minMs=3000, holeMs=500, **args)
            check(c.get('quietWhy') == 'range' and 'switchMs' not in c and 'switchDueMonoMs' not in c and 'quietDb' not in c,
                  'fallback reply %r for %r' % (c, args))
            check(abs(c['startMs'] - c['posMs'] - 1500) <= 32, 'the plain cut at position + aheadMs: %r' % c)
        c = audio_cut(p, aheadMs=200)
        check(not [k for k in ('switchMs', 'switchDueMonoMs', 'quietDb', 'quietWhy') if k in c], 'no quiet fields unasked: %r' % c)
        # a film without sound stays no_audio/none
        m = p.mark()
        p.open(media('fixture_h264_sd_601.mkv'))
        p.wait_state('Playing', 15, m)
        cut_fails(p, 'no_audio', 'none', quietFromMs=1000, quietToMs=2000, holeMs=500)
    finally:
        check(p.close() == 0, 'clean exit')
    # even the earliest switch would leave less than minMs of the sound read so far: short_audio (the UI rotates later,
    # with a longer file), the plain ask still works
    p = Player(extra=['--vq-max-ms', '6000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 15, m)
        time.sleep(1)
        pos = p.status()['posMs']
        cut_fails(p, 'short_audio', aheadMs=200, minMs=7500, quietFromMs=pos + 1500, quietToMs=pos + 3000, holeMs=500)
        audio_cut(p, aheadMs=200, minMs=1000)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def cut_bytes_capped():
    """--cut-max-bytes: a cut ends early (capped, never final) and the next cut goes on from there."""
    p = Player(extra=['--cut-max-bytes', '65536']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        c = audio_cut(p, minMs=1000)
        check(c['bytes'] <= 65536 and c['capped'] is True and not c['final'], 'capped cut %r' % c)
        check(os.path.getsize(c['path']) == c['bytes'] and c['untilMs'] - c['startMs'] >= 3000, 'about 4 s of 128k AAC: %r' % c)
        st = p.status()
        check(st['audio']['storeMs'] > 50000, 'the store keeps the rest: %r' % st['audio'])
    finally:
        check(p.close() == 0, 'clean exit')


@test
def cut_stale_when_the_state_changes():
    if not ARGS.dns_shim:
        print('    skipped: no --dns-shim')
        return
    arm = tempfile.mktemp(prefix='cd-arm-')
    env = {'LD_PRELOAD': os.path.abspath(ARGS.dns_shim), 'FAKE_WRITE_HANG_ARM': arm, 'FAKE_WRITE_HANG_MS': '3000'}
    if ARGS.sanitized:
        env['ASAN_OPTIONS'] = 'verify_asan_link_order=0'
    p = Player(env=env).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'), startMs=8500)
        p.wait_state('Playing', 15, m)
        open(arm, 'w').close()
        cut_fails(p, 'bad_state', 'stale')  # the film ends while the file is being written
        os.unlink(arm)
        check(not [n for _, _, fs in os.walk(p.media) for n in fs], 'the stale file is removed')
    finally:
        if os.path.exists(arm):
            os.unlink(arm)
        check(p.close() == 0, 'clean exit')


def run_clock(p, secs, reading, every, file_id=None):
    """Feeds reading(t) as MediaPlayer time with fresh stamps; returns (real ms, film ms, frames shown)."""
    s0, t0 = p.status(), mono_ms()
    back = 0
    last = s0['posMs']
    fields = {} if file_id is None else {'fileId': file_id}
    n = 0
    while mono_ms() - t0 < secs * 1000:
        mono = mono_ms()
        p.cmd('clock', elapsedMs=max(0, int(reading(mono - t0, n))), monoMs=mono, **fields)
        n += 1
        time.sleep(every)
        pos = p.status()['posMs']
        back = max(back, last - pos)
        last = pos
    s1, t1 = p.status(), mono_ms()
    return t1 - t0, s1['posMs'] - s0['posMs'], s1['frames']['shown'] - s0['frames']['shown'], back


@test
def frozen_clock_never_holds_picture():
    """The car, 0.1.3: MediaPlayer stopped at ~2 s and its frozen time, stamped fresh, held the picture."""
    for video in (True, False):
        p = Player().connect()
        try:
            m = p.mark()
            p.open(media('fixture_noise_60s.mkv'))
            p.cmd('video', on=video)
            p.wait_state('Playing', 15, m)
            c = audio_cut(p, aheadMs=0)
            for fid in (c['fileId'], None):
                base = p.status()['posMs'] - (c['startMs'] if fid else 0)
                real, film, shown, back = run_clock(p, 10, lambda t, n: base, 0.5, fid)
                print('    video %s, fileId %s: film %d ms in %d ms, %d frames, largest step back %d ms'
                      % ('on' if video else 'off', fid, film, real, shown, back))
                check(abs(film - real) <= 0.03 * real, 'position follows real time: %d in %d' % (film, real))
                check(back == 0, 'the position never goes back')
                check(shown >= 270 if video else shown == 0, 'frames: %d' % shown)
            st = p.status()['clock']
            check(st['repeat'] >= 30 and st['backMs'] == 0 and st['ignored'] == st['repeat'], 'counters %r' % st)
        finally:
            check(p.close() == 0, 'clean exit')


@test
def slow_and_wild_clock():
    for video in (True, False):
        p = Player().connect()
        try:
            m = p.mark()
            p.open(media('fixture_noise_60s.mkv'))
            p.cmd('video', on=video)
            p.wait_state('Playing', 15, m)
            for name, every, reading in (('half speed', 0.2, lambda t, n: t / 2),
                                         ('too fast', 0.2, lambda t, n: t * 1.3),
                                         ('jumps', 0.2, lambda t, n: t + (5000 if n % 2 else -5000)),
                                         ('back and forth', 0.6, lambda t, n: t + 600 - 500 * (n % 2))):
                c = audio_cut(p, aheadMs=0)
                b0 = p.status()['clock']['backMs']
                real, film, shown, back = run_clock(p, 8, reading, every, c['fileId'])
                st = p.status()['clock']
                print('    video %s, %s: held %d ms of %d, %r' % ('on' if video else 'off', name, real - film, real, st))
                check(film - real <= 1500 + 60, '%s: one file pulls the film ahead at most 1.5 s: %d' % (name, film - real))
                check(real - film <= 1500 + 60, '%s: one file holds the film at most 1.5 s: %d' % (name, real - film))
                check(st['backMs'] - b0 <= 1500 and (name in ('jumps', 'too fast') or st['backMs'] - b0 >= 900), 'backMs %d, %r' % (b0, st))
                check(shown >= 150 if video else shown == 0, 'frames: %d' % shown)
            check(st['far'] > 0 and st['budget'] > 0, 'far and budget were used: %r' % st)
        finally:
            check(p.close() == 0, 'clean exit')


@test
def slow_link_soft_start_and_rebuffer_rules():
    """A link slower than the film: after 8 s of Buffering 5 s of picture is enough."""
    path = media('fixture_h264_aac_720p.mkv')
    rate = 0.8 * os.path.getsize(path) / 10
    for hold in (None, int(0.65 * os.path.getsize(path))):
        srv, base = start_server({'/a.mkv': path}, rate=rate if hold is None else None, hold_after=hold)
        p = Player().connect()
        try:
            m = p.mark()
            p.open(base + '/a.mkv')
            b = p.wait_state('Buffering', 10, m)
            e = p.wait_state('Playing', 15, m)
            waited = [x['waitedMs'] for x in progress_events(p, m) if x['stage'] == 'buffering']
            print('    %s: playing after %.2f s of Buffering (wall clock %.2f s, last waitedMs %d)'
                  % ('slow link' if hold is None else 'silent link', e['_m'] - b['_m'], e['_t'] - b['_t'], waited[-1]))
            check(7.5 <= e['_m'] - b['_m'] <= 9.5, 'soft start after 8 s')
            if hold is None:
                m = p.mark()
                r = p.cmd('rebuffer')
                check(r['ok'] and r['data'] == {'applied': True}, 'rebuffer with a short queue: %r' % r)
                s = p.wait_state('Buffering', 5, m)
                check(s['reason'] == 'audio_low', 'reason %r' % s)
                check(p.cmd('rebuffer')['err'] == 'bad_state', 'rebuffer while Buffering')
                cut_fails(p, 'bad_state')
                p.wait_state('Playing', 12, m)
                deadline = time.time() + 10
                while not p.status()['queue']['eof'] and time.time() < deadline:
                    time.sleep(0.1)
                check(p.cmd('rebuffer')['data'] == {'applied': False}, 'nothing left to wait for at the end of input')
        finally:
            srv.stopping = True
            check(p.close() == 0, 'clean exit')
            srv.shutdown()
    p = Player(extra=['--vq-max-ms', '6000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.wait_state('Playing', 10, m)
        check(p.cmd('rebuffer')['data'] == {'applied': False}, 'not needed with a full queue')
        p.cmd('pause')
        check(p.cmd('rebuffer')['err'] == 'bad_state', 'rebuffer while Paused')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_short_or_with_a_hole_never_sticks():
    for name, start, where in (('fixture_audio_6s_of_30s.mkv', 0, 'early end'), ('fixture_audio_hole_8_16.mkv', 4000, 'hole')):
        srv, base = start_server({'/a.mkv': media(name)}, rate=1.4 * os.path.getsize(media(name)) / 30)
        p = Player().connect()
        try:
            m = p.mark()
            p.open(base + '/a.mkv', startMs=start)
            b = p.wait_state('Buffering', 20, m)
            e = p.wait_state('Playing', 15, m)
            print('    %s: playing after %.1f s of Buffering' % (where, e['_m'] - b['_m']))
            check(e['_m'] - b['_m'] <= 9.5, 'not stuck in Buffering')
            time.sleep(6)
            st = p.status()
            check(st['state'] == 'Playing' and st['posMs'] >= start + 5500, 'plays on without sound: %r' % st['posMs'])
        finally:
            srv.stopping = True
            check(p.close() == 0, 'clean exit')
            srv.shutdown()


@test
def audio_store_cap_never_stops_the_picture():
    p = Player(extra=['--audio-max-bytes', '65536', '--vq-max-ms', '30000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_noise_60s.mkv'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 5, m)
        time.sleep(4)
        st = p.status()
        check(st['audio']['storeBytes'] <= 65536 + 2048, 'store capped: %r' % st['audio'])
        check(st['state'] == 'Playing' and st['frames']['shown'] > 90 and st['queue']['ms'] >= 9000, 'picture goes on: %r' % st)
        check(not [e for e in p.events[m:] if e.get('reason') == 'underrun'], 'no underrun')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def low_memory_cap():
    info = tempfile.mktemp(prefix='cd-meminfo-')

    def mem(kb):
        with open(info + '.new', 'w') as f:
            f.write('MemTotal: 4000000 kB\nMemFree: 1 kB\nMemAvailable: %d kB\n' % kb)
        os.rename(info + '.new', info)

    def wait_cap(p, mib):
        deadline = time.time() + 7
        while p.status()['queue']['capBytes'] != mib * 1048576 and time.time() < deadline:
            time.sleep(0.1)
        check(p.status()['queue']['capBytes'] == mib * 1048576, 'cap %d MiB: %r' % (mib, p.status()['queue']))
    p = Player(extra=['--low-mem-mb', '600', '--meminfo', info]).connect()
    try:
        m = p.mark()
        p.open(media('fixture_big_30s.mkv'))  # no such file: counts as low
        p.wait_state('Playing', 15, m)
        wait_cap(p, 16)
        check(p.status()['queue']['bytes'] <= 18 * 1048576, 'queue under the low cap')
        mem(650 * 1024)  # above 600 MB, but not by MEM_HYST_MB (100): the cap stays
        time.sleep(6)
        check(p.status()['queue']['capBytes'] == 16 * 1048576, 'hysteresis on the way up: %r' % p.status()['queue'])
        mem(800 * 1024)
        wait_cap(p, 64)
        mem(1550 * 1024)  # above 1500 MB, but not by 100: stays at 64
        time.sleep(6)
        check(p.status()['queue']['capBytes'] == 64 * 1048576, 'hysteresis at the middle step: %r' % p.status()['queue'])
        mem(2000 * 1024)
        wait_cap(p, 192)
        mem(1400 * 1024)  # below 1500 MB: down at once
        wait_cap(p, 64)
        mem(500 * 1024)
        wait_cap(p, 16)
        mem(2000 * 1024)
        wait_cap(p, 192)
    finally:
        if os.path.exists(info):
            os.unlink(info)
        check(p.close() == 0, 'clean exit')


@test
def seek_cut_stop_stress():
    """Seeks, cuts, video toggles and stops without waiting (memory errors show in the sanitizer run)."""
    p = Player(extra=['--buffer-ms', '100']).connect()
    try:
        cuts = 0
        for i in range(12):
            m = p.mark()
            p.open(media('fixture_h264_aac_20s_gop10s.mp4'))
            p.wait_state('Playing', 15, m)
            for k in range(25):
                p.send_raw(b'{"cmd":"video","on":%s}\n{"cmd":"seek","ms":%d}\n' % (b'true' if k % 3 else b'false', (k * 3700 + i) % 19000))
                time.sleep(0.002 * (k % 12))
                for _ in range(2):
                    r = p.cmd('audioCut', minMs=0, aheadMs=0)
                    if r['ok']:
                        cuts += 1
                        check(abs(r['data']['startMs'] - r['data']['posMs']) <= 520, 'cut at the position: %r' % r)
                        adts_frames(r['data']['path'])
                    else:
                        check(r['err'] in ('bad_state', 'no_audio'), 'cut: %r' % r)
            check(p.cmd('stop')['ok'], 'stop')
            check(not os.listdir(p.media), 'no files after stop')
        print('    %d cuts' % cuts)
        check(cuts > 20, 'some cuts hit Playing: %d' % cuts)
    finally:
        check(p.close() == 0, 'clean exit')

# --------------------------------------------------------------------------------------------
# release 0.1.0 additions: Core sessions, decoder caps, MSDK loop (FAKE library), TS, modes


@test
def ctl_sessions():
    """player-ctl.sock: Core's hello, session.open checks, single use, expiry, revoke, status."""
    p = Player(local_files=False).connect()
    try:
        c = JsonConn(p.ctl_path)
        c.send_raw(b'{"id":1,"cmd":"status"}\n')
        e = c.wait(lambda e: e.get('ev') == 'error', 5, 'proto error before hello')
        check(e['code'] == 'proto', 'ctl: command before hello closes: %r' % e)
        with c.cv:
            c.cv.wait_for(lambda: c.closed, 5)
        check(c.closed, 'ctl closed after a command before hello')
        ctl = p.ctl_conn()
        hello = [x for x in ctl.events if x.get('ev') == 'hello'][0]
        check('sessions' in hello['caps'] and hello['codecs']['h264'] in ('sw', 'hw'), 'ctl hello %r' % hello)
        check(hello['codecs']['hevc'] == 'none' and hello['hw']['ok'] is False, 'no MSDK here: %r' % hello)
        # a second Core client is refused
        s2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s2.connect(p.ctl_path)
        s2.settimeout(3)
        check(s2.recv(10) == b'', 'second ctl client closed')
        s2.close()
        tok = new_token()
        bad = (({'session': 'FIXTURE', 'url': 'http://media.test/a'}, 'bad_request', 'session'),
               ({'session': tok.upper(), 'url': 'http://media.test/a'}, 'bad_request', 'session'),
               ({'session': tok, 'url': 'http://fakeuser:fakepass@media.test/a'}, 'bad_url', 'userinfo'),
               ({'session': tok, 'url': 'https://media.test/a'}, 'bad_url', 'https_unsupported'),
               ({'session': tok, 'url': 'ftp://media.test/a'}, 'bad_url', 'scheme'),
               ({'session': tok, 'url': media('fixture_h264_aac_720p.mp4')}, 'bad_url', 'scheme'),
               ({'session': tok, 'url': 'http://media.test/' + 'x' * 2100}, 'bad_request', 'url'),
               ({'session': tok, 'url': 'http://media.test/a', 'auth': {'user': 'fake:user', 'password': 'x'}}, 'bad_request', 'auth'),
               ({'session': tok, 'url': 'http://media.test/a', 'auth': {'user': 'fakeuser'}}, 'bad_request', 'auth'),
               ({'session': tok, 'url': 'http://media.test/a', 'auth': 'fakeuser:fakepass'}, 'bad_request', 'auth'),
               ({'session': tok, 'url': 'http://media.test/a', 'ttlMs': 600001}, 'bad_request', 'ttlMs'))
        for args, err, detail in bad:
            r = ctl.cmd('session.open', **args)
            check(not r['ok'] and r['err'] == err and r.get('detail') == detail, '%r -> %r' % (args, r))
        check(ctl.cmd('status')['data']['sessions'] == 0, 'refused sessions are not stored')
        # URL schemes are case-insensitive (RFC 3986; spec-5): an upper-case HTTP:// is accepted
        utok = new_token()
        r = ctl.cmd('session.open', session=utok, url='HTTP://media.test/a')
        check(r['ok'], 'upper-case scheme accepted %r' % r)
        check(ctl.cmd('session.revoke', session=utok)['data']['revoked'] is True, 'upper-case session revoked')
        r = ctl.cmd('session.open', session=new_token(), url='HTTPS://media.test/a')
        check(not r['ok'] and r['err'] == 'bad_url' and r.get('detail') == 'https_unsupported', 'HTTPS:// %r' % r)
        # single use: the second open with the same token is refused
        srv, base = start_server({'/a.mkv': media('fixture_h264_aac_720p.mkv')})
        tok = p.session(base + '/a.mkv?link=FIXTUREHASH&index=1&play', auth={'user': 'fakeuser', 'password': 'fakepass'})
        st = ctl.cmd('status')['data']
        check(st['sessions'] == 1 and st['state'] == 'Idle' and st['codecs']['h264'] in ('sw', 'hw'), 'ctl status %r' % st)
        m = p.mark()
        check(p.cmd('open', session=tok, autoplay=False)['ok'], 'open with a fresh token')
        p.wait_state('Ready', 15, m)
        check(srv.requests[-1]['auth'] == 'Basic ZmFrZXVzZXI6ZmFrZXBhc3M=', 'credentials from the session reach the server')
        check(p.cmd('open', session=tok)['err'] == 'bad_session', 'a token works once')
        check(ctl.cmd('status')['data']['sessions'] == 0, 'used tokens are dropped')
        # expiry
        tok = p.session(base + '/a.mkv', ttl_ms=1000)
        time.sleep(1.3)
        check(p.cmd('open', session=tok)['err'] == 'bad_session', 'expired token refused')
        # revoke
        tok = p.session(base + '/a.mkv')
        r = ctl.cmd('session.revoke', session=tok)
        check(r['ok'] and r['data']['revoked'] is True, 'revoke %r' % r)
        check(ctl.cmd('session.revoke', session=tok)['data']['revoked'] is False, 'second revoke: nothing there')
        check(p.cmd('open', session=tok)['err'] == 'bad_session', 'revoked token refused')
        check(p.cmd('status')['data']['state'] == 'Ready', 'refused opens leave the running session alone')
        check(ctl.cmd('frobnicate')['err'] == 'unknown_cmd', 'ctl unknown_cmd')
        log = p.logtext()
        for secret in ('fakepass', 'fakeuser', 'ZmFrZXVz', 'FIXTUREHASH', 'FIXTURE title', '/a.mkv'):
            check(secret not in log, 'log must not contain %r' % secret)
        srv.shutdown()
    finally:
        check(p.close() == 0, 'clean exit')


@test
def ctl_peer_uid_is_checked():
    p = Player(extra=['--ctl-peer-uid', str(os.geteuid() + 4242), '--ctl-socket-mode', '0660'])
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(p.ctl_path)
        s.settimeout(3)
        try:
            s.sendall(b'{"cmd":"hello","proto":1}\n')
            got = s.recv(100)
        except (ConnectionResetError, BrokenPipeError):
            got = b''
        check(got == b'', 'wrong Core uid must be closed without a reply')
        s.close()
        check(oct(os.stat(p.ctl_path).st_mode & 0o777) == '0o660', 'ctl socket mode 0660')
        check(oct(os.stat(p.sock_path).st_mode & 0o777) == '0o600', 'ui socket mode 0600')
    finally:
        p.proc.terminate()
        p.close()


def play_through(p, name, min_frames=30, seek_ms=None, timeout=30):
    """open -> Ready -> video on -> play -> (seek) -> Ended; returns (info, frames shown, status)."""
    m = p.mark()
    r = p.open(media(name), autoplay=False)
    check(r['ok'], 'open %r' % r)
    info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
    p.wait_state('Ready', 15, m)
    p.cmd('video', on=True)
    check(wait_frame_after(p, 0), 'first frame')
    p.cmd('play')
    if seek_ms is not None:
        time.sleep(0.5)
        m2 = p.mark()
        check(p.cmd('seek', ms=seek_ms)['ok'], 'seek')
        p.wait_state('Playing', 10, m2)
    p.wait_state('Ended', timeout, m)
    st = p.status()
    return info, st['frames']['shown'], st


@test
def mpegts_playback():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.ts'))
        p.wait_state('Playing', 15, m)
        wait_eof(p)
        c = audio_cut(p)
        n = adts_frames(c['path'])[0]
        check(c['final'] and abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 30, 'TS audio: %d frames, %r' % (n, c))
        info, shown, st = play_through(p, 'fixture_h264_aac_720p.ts')
        check(info['container'] == 'mpegts' and info['video']['codec'] == 'h264', 'TS info %r' % info)
        check(info['audio'] and info['audio'][0]['codec'] == 'aac', 'TS audio %r' % info['audio'])
        check(shown >= 250, 'TS frames shown: %d' % shown)
        check(st['decoder'] == 'sw' and st['flags']['degraded'] is False,
              'software-only machine is not "degraded": %r %r' % (st['decoder'], st['flags']))
        print('    mpegts: %d frames shown, decoder %s' % (shown, st['decoder']))
    finally:
        check(p.close() == 0, 'clean exit')


def fake_msdk_player(env=None, extra=()):
    lib = os.path.abspath(ARGS.fake_msdk)
    tmp = tempfile.mkdtemp(prefix='cd-msdk-')
    node = os.path.join(tmp, 'renderD128-fake')
    open(node, 'w').close()
    cfg = os.path.join(tmp, 'plugins.cfg')
    with open(cfg, 'w') as f:  # FIXTURE plugins.cfg pointing at the FAKE library
        f.write('[HEVC_Decoder_33a61c0b4c27454ca8d85dde757c6f8e]\nGUID = 33a61c0b4c27454ca8d85dde757c6f8e\n'
                'PluginVersion = 1\nPath = %s\n' % lib)
    stats = os.path.join(tmp, 'stats.txt')
    penv = {'FAKE_MSDK_STATS': stats}
    penv.update(env or {})
    p = Player(env=penv, extra=['--mfx-lib', lib, '--va-lib', lib, '--va-drm-lib', lib, '--dri-node', node,
                                '--msdk-plugins-cfg', cfg] + list(extra))
    p.msdk_stats = stats
    return p


def msdk_stats(p):
    try:
        with open(p.msdk_stats) as f:
            return f.read()
    except OSError:
        return ''


@test
def msdk_hardware_path_fake():
    """The MSDK loop against the FAKE library: caps, frames, pixels, seek (Reset), drain, close."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    p = fake_msdk_player().connect()
    try:
        hello = [e for e in p.events if e.get('ev') == 'hello'][0]
        check(hello['codecs'] == {'h264': 'hw', 'hevc': 'none'} and 'msdk' in hello['caps'], 'hello %r' % hello)
        check(hello['hw']['ok'] and hello['hw']['api'] == '1.24', 'hw %r' % hello['hw'])
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'), autoplay=False)
        info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
        check(info['video']['decoder'] == 'hw', 'info decoder %r' % info['video'])
        p.wait_state('Ready', 15, m)
        p.cmd('video', on=True)
        check(wait_frame_after(p, 0), 'first hardware frame')
        st = p.status()
        check(st['decoder'] == 'hw' and st['flags']['degraded'] is False, 'not degraded on hw: %r' % st['flags'])
        h, frame = p.frame()
        good = plane_checks(frame, read_ref('ref_testsrc2_720p_f0.yuv'), 1280, 720)
        print('    fake-MSDK first frame vs testsrc2 t=0: Y %.2f, worst block %.2f, U %.2f, V %.2f' % good)
        check(good[0] < 3 and good[1] < 8 and good[2] < 3 and good[3] < 3, 'NV12 -> I420 conversion is right')
        m = p.mark()
        p.cmd('play')
        p.wait_state('Playing', 5, m)
        time.sleep(1.0)
        check(p.cmd('seek', ms=5000)['ok'], 'seek')
        p.wait_state('Seeking', 5, m)
        p.wait_state('Ended', 20, m)
        st = p.status()
        check(st['frames']['shown'] >= 120, 'frames shown %r' % st['frames'])
        p.cmd('stop')
        p.wait_state('Idle', 5, m)
        stats = msdk_stats(p)
        print('    fake MSDK: ' + stats.strip().replace('\n', ' | '))
        check('session h264' in stats and 'resets=0' not in stats and 'moresurf=1' in stats, 'loop used reset/more_surface: %r' % stats)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def msdk_failure_falls_back_to_software():
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    # 1) init fails at probe: software, reason reported
    p = fake_msdk_player(env={'FAKE_MSDK_FAIL': 'init'}).connect()
    try:
        hello = [e for e in p.events if e.get('ev') == 'hello'][0]
        check(hello['codecs']['h264'] == 'sw' and hello['hw'] == {'ok': False, 'reason': 'mfx_init', 'api': '0.0', 'openTimeouts': 0}, 'hello %r' % hello)
    finally:
        check(p.close() == 0, 'clean exit')
    # 2) the device fails mid-stream: software takes over, playback goes on to the end
    p = fake_msdk_player(env={'FAKE_MSDK_FAIL_AFTER': '40'}).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        p.cmd('video', on=True)
        fl = p.wait(lambda e: e.get('ev') == 'flags' and e['flags']['degraded'], 15, 'degraded flag', m)
        st = p.status()
        check(st['decoder'] == 'sw', 'software after the failure: %r' % st['decoder'])
        p.wait_state('Ended', 20, m)
        st = p.status()
        check(st['frames']['shown'] >= 150, 'playback continued in software: %r' % st['frames'])
        check(not [e for e in p.events[m:] if e.get('ev') == 'error'], 'no error event')
        print('    hw failed after 40 frames, %d frames shown in total' % st['frames']['shown'])
        del fl
    finally:
        check(p.close() == 0, 'clean exit')


@test
def msdk_stuck_open_falls_back_to_software():
    """The hardware open never returns (wedged driver, FAKE hook): after the watchdog the session
    decodes in software, flags.degraded with status.degradedReason hw_timeout; later opens skip the
    hardware; hello/status report hw.openTimeouts."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    arm = tempfile.mktemp(prefix='cd-hang-')
    p = fake_msdk_player(env={'FAKE_MSDK_HANG': 'init', 'FAKE_MSDK_HANG_ARM': arm, 'FAKE_MSDK_HANG_MS': '20000'},
                         extra=['--hw-open-timeout-ms', '2000']).connect()
    open(arm, 'w').close()  # armed after the start-up probe
    try:
        m = p.mark()
        t0 = time.time()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.cmd('video', on=True)
        p.wait(lambda e: e.get('ev') == 'flags' and e['flags']['degraded'], 15, 'degraded flag', m)
        p.wait_state('Playing', 15, m)
        took = time.time() - t0
        check(1.8 < took < 10, 'watchdog then software: %.1f s' % took)
        st = p.status()
        check(st['decoder'] == 'sw' and st['degradedReason'] == 'hw_timeout', 'status %r' % {k: st[k] for k in ('decoder', 'degradedReason', 'flags')})
        check(st['hw']['openTimeouts'] == 1 and st['version'], 'status hw %r' % st['hw'])
        ctl = p.ctl_conn().cmd('status')['data']
        check(ctl['decoder'] == 'sw' and ctl['degraded'] is True and ctl['degradedReason'] == 'hw_timeout', 'ctl status %r' % ctl)
        check(ctl['hw']['openTimeouts'] == 1 and ctl['version'], 'ctl hw %r' % ctl)
        check(ctl['codecs'] == {'h264': 'sw', 'hevc': 'none'} and 'msdk' not in ctl['caps'] and ctl['hw']['ok'] is False
              and ctl['hw']['reason'] == 'hw_timeout', 'caps follow the disabled hardware: %r' % ctl)
        check(wait_frame_after(p, 0), 'software frames')
        log = p.logtext()
        check('did not return within 2000 ms' in log, 'watchdog logged')
        # the next session goes straight to software (the stuck call may still hold the device)
        m = p.mark()
        t0 = time.time()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        check(time.time() - t0 < 5, 'no second watchdog wait')
        check(p.status()['degradedReason'] == 'hw_timeout', 'still degraded: hw_timeout')
        print('    hardware open abandoned after 2 s, software played; second open %.1f s' % (time.time() - t0))
    finally:
        check(p.close() == 0, 'clean exit')
        os.unlink(arm)


@test
def stuck_teardown_does_not_block_control():
    """The decoder close never returns (FAKE MFXClose hang): stop answers after the bounded join
    (--stop-timeout-ms), the UI sees Idle, Core's session.open answers, a new session plays."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    arm = tempfile.mktemp(prefix='cd-hang-')
    p = fake_msdk_player(env={'FAKE_MSDK_HANG': 'close', 'FAKE_MSDK_HANG_ARM': arm, 'FAKE_MSDK_HANG_MS': '20000'},
                         extra=['--stop-timeout-ms', '1500']).connect()
    open(arm, 'w').close()  # armed after the start-up probe
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        check(p.status()['decoder'] == 'hw', 'hardware session')
        m = p.mark()
        t0 = time.time()
        r = p.cmd('stop', timeout=10)
        took = time.time() - t0
        check(r['ok'], 'stop ok: %r' % r)
        check(1.3 < took < 4, 'bounded stop: %.1f s' % took)
        p.wait_state('Idle', 3, m)
        t1 = time.time()
        tok = p.session(media('fixture_h264_aac_720p.mp4'))
        check(time.time() - t1 < 1, 'session.open answers at once')
        m = p.mark()
        r = p.cmd('open', session=tok)
        check(r['ok'], 'open on the fresh player: %r' % r)
        p.wait_state('Playing', 15, m)
        st = p.status()
        check(st['state'] == 'Playing', 'fresh player plays')
        check(st['decoder'] == 'sw' and st['codecs']['h264'] == 'sw', 'not back to the wedged driver: %r' % st)
        log = p.logtext()
        check('did not stop within 1500 ms' in log, 'bounded join logged')
        check('fake_msdk: close hangs' in log, 'the FAKE close hung: %s' % log[-600:])
        check('abandoned to the reaper' in log and 'fresh player in place' in log, 'abandon logged')
        print('    stop answered after %.1f s with the teardown stuck; new session plays' % took)
    finally:
        check(p.close() == 0, 'clean exit')
        os.unlink(arm)


def hang_player(what, hang_ms, extra=(), env=None, armed=False):
    """FAKE MSDK player whose next `what` call hangs once; p.arm() arms it (armed: before the start)."""
    arm = tempfile.mktemp(prefix='cd-hang-')
    if armed:
        open(arm, 'w').close()
    e = {'FAKE_MSDK_HANG': what, 'FAKE_MSDK_HANG_ARM': arm, 'FAKE_MSDK_HANG_MS': str(hang_ms)}
    e.update(env or {})
    p = fake_msdk_player(env=e, extra=extra).connect()
    p.arm = lambda: open(arm, 'w').close()
    return p


def wait_log(p, text, timeout):
    deadline = time.time() + timeout
    while text not in p.logtext():
        check(time.time() < deadline, 'log line %r; log ends %s' % (text, p.logtext()[-800:]))
        time.sleep(0.05)


@test
def msdk_stuck_probe_starts_in_software():
    """The driver already hangs in the start-up probe: the sockets still come up after the watchdog,
    software only, and quit does not wait for the stuck thread."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    p = hang_player('init', 20000, extra=['--hw-open-timeout-ms', '1500'], armed=True)
    try:
        hello = [e for e in p.events if e.get('ev') == 'hello'][0]
        check(hello['codecs'] == {'h264': 'sw', 'hevc': 'none'} and 'msdk' not in hello['caps'], 'hello %r' % hello)
        check(hello['hw']['ok'] is False and hello['hw']['reason'] == 'probe_timeout' and hello['hw']['openTimeouts'] == 1, 'hw %r' % hello['hw'])
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        p.cmd('video', on=True)
        check(wait_frame_after(p, 0), 'software frames')
    finally:
        t0 = time.time()
        check(p.close() == 0, 'clean exit')
        check(time.time() - t0 < 5, 'quit with the probe still stuck: %.1f s' % (time.time() - t0))


@test
def msdk_stuck_open_drops_hevc():
    """HEVC has no software path: once hardware is off, caps and preflight say so (Core stops offering it)."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    p = hang_player('init', 20000, extra=['--hw-open-timeout-ms', '1000'], env={'FAKE_MSDK_HEVC': '1'})
    try:
        check(p.status()['codecs'] == {'h264': 'hw', 'hevc': 'hw'}, 'probe found both')
        p.arm()
        m = p.mark()
        p.open(media('fixture_hevc_aac.mkv'))
        err = p.wait(lambda e: e.get('ev') == 'error', 15, 'error', m)
        check(err['code'] == 'decoder_init' and err['detail'] == 'hw_timeout', 'first open: %r' % err)
        st = p.ctl_conn().cmd('status')['data']
        check(st['codecs'] == {'h264': 'sw', 'hevc': 'none'} and 'hevc' not in st['caps'] and 'msdk' not in st['caps'], 'caps now: %r' % st)
        m = p.mark()
        p.open(media('fixture_hevc_aac.mkv'))
        err = p.wait(lambda e: e.get('ev') == 'error', 15, 'error', m)
        check(err['code'] == 'unsupported_video_codec' and err['detail'] == 'hevc', 'next open: %r' % err)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def msdk_late_open_is_closed():
    """The hung hardware open returns after the watchdog: the helper closes that session while the
    software session plays on (lifetime code, meant for the ASan run)."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    p = hang_player('init', 4000, extra=['--hw-open-timeout-ms', '1000'])
    p.arm()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 15, m)
        wait_log(p, 'an abandoned hardware open returned after the watchdog (ok); closed', 10)
        s0 = seq_now(p)
        check(wait_frame_after(p, s0), 'still playing')
        check(p.status()['decoder'] == 'sw', 'software stays')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def abandoned_session_is_freed_when_it_ends():
    """A hung MFXClose (teardown) or DecodeFrameAsync (vout) that returns after the bounded stop: the
    reaper frees the old player while a fresh one plays (lifetime code, meant for the ASan run)."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    for what in ('close', 'decode'):
        p = hang_player(what, 5000, extra=['--stop-timeout-ms', '1000'])
        try:
            m = p.mark()
            p.open(media('fixture_h264_aac_720p.mp4'))
            p.cmd('video', on=True)
            p.wait_state('Playing', 15, m)
            check(wait_frame_after(p, 0) and p.status()['decoder'] == 'hw', 'hardware session')
            p.arm()
            if what == 'decode':
                wait_log(p, 'fake_msdk: decode hangs', 3)
            check(p.cmd('stop')['ok'], 'stop')
            check('abandoned to the reaper' in p.logtext(), what + ': abandoned')
            check(os.listdir(p.media) == [], 'audio files of the abandoned session are gone: %r' % os.listdir(p.media))
            m = p.mark()
            check(p.open(media('fixture_h264_aac_720p.mp4'))['ok'], 'open')
            p.cmd('video', on=True)
            p.wait_state('Playing', 15, m)
            check(p.status()['degradedReason'] == 'hw_timeout', 'software after the abandoned hardware session')
            wait_log(p, 'an abandoned session finally ended; freed', 10)
            check(wait_frame_after(p, seq_now(p)), 'the fresh player plays on')
            check(len(os.listdir(p.media)) == 1, 'its audio files are untouched')
            check(not [e for e in p.events[m:] if e.get('ev') == 'error'], 'no error')
        finally:
            check(p.close() == 0, 'clean exit')
        print('    %s: abandoned, then freed while the next session played' % what)


@test
def msdk_stop_during_open():
    """Stop (Back) while the hardware opens: quiet, no software fallback; the next open waits for the
    one helper, then uses hardware if it came back in time, else software within the same timeout."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    for hang, limit, dec in ((3000, 10000, 'hw'), (20000, 3000, 'sw')):
        p = hang_player('init', hang, extra=['--hw-open-timeout-ms', str(limit)])
        p.arm()
        try:
            m = p.mark()
            p.open(media('fixture_h264_aac_720p.mp4'))
            wait_log(p, 'fake_msdk: init hangs', 10)
            t0 = time.time()
            check(p.cmd('stop')['ok'], 'stop')
            check(time.time() - t0 < 1, 'stop ends the wait')
            p.wait_state('Idle', 3, m)
            check('software fallback' not in p.logtext(), 'no software open during the stop')
            check(not [e for e in p.events[m:] if e.get('ev') == 'error' or (e.get('ev') == 'flags' and e['flags']['degraded'])], 'quiet stop')
            m = p.mark()
            p.open(media('fixture_h264_aac_720p.mp4'))
            p.wait_state('Playing', 15, m)
            took = time.time() - t0
            st = p.status()
            check(st['decoder'] == dec and st['hw']['openTimeouts'] == (0 if dec == 'hw' else 1), 'second open: %r %r' % (st['decoder'], st['hw']))
            check(1.5 < took < 8, 'second open took %.1f s' % took)
        finally:
            check(p.close() == 0, 'clean exit')


@test
def abandoned_sessions_restart_the_process():
    """Two abandoned sessions stuck at the same time: exit code 3 (the supervisor starts a clean
    process). One that ended in between does not count. The FAKE pread shim sticks the demux thread."""
    if not ARGS.dns_shim:
        print('    (no --dns-shim: skipped)')
        return
    arm = tempfile.mktemp(prefix='cd-pread-')
    env = {'LD_PRELOAD': os.path.abspath(ARGS.dns_shim), 'FAKE_PREAD_HANG_ARM': arm, 'FAKE_PREAD_HANG_MS': '4000'}
    if ARGS.sanitized:
        env['ASAN_OPTIONS'] = 'verify_asan_link_order=0'
    p = Player(env=env, extra=['--stop-timeout-ms', '500']).connect()
    open(arm, 'w').close()

    def open_stuck(n):
        check(p.open(media('fixture_h264_aac_720p.mp4'))['ok'], 'open %d' % n)
        deadline = time.time() + 5
        while p.logtext().count('fake_pread: hangs') < n:
            check(time.time() < deadline, 'demux %d stuck in pread: %s' % (n, p.logtext()[-400:]))
            time.sleep(0.02)
    try:
        open_stuck(1)
        check(p.cmd('stop')['ok'], 'stop 1')
        wait_log(p, 'an abandoned session finally ended; freed', 10)
        open_stuck(2)
        check(p.cmd('stop')['ok'], 'stop 2: one stuck session, still alive')
        open_stuck(3)
        p.send_raw(b'{"id":9000,"cmd":"stop"}\n')
        rc = p.proc.wait(timeout=5)
        check(rc == 3, 'exit code %r' % rc)
        check('2 abandoned sessions still stuck: exiting' in p.logtext(), 'logged')
    finally:
        os.unlink(arm)
        p.close()


@test
def msdk_drain_returns_a_full_dpb():
    """End of stream with video on: MSDK may hold a whole DPB (16 frames, more than the 8-frame
    output FIFO). The drain must hand out every frame over several calls and reach Ended."""
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: skipped)')
        return
    p = fake_msdk_player(env={'FAKE_MSDK_DPB': '16'}).connect()
    try:
        info, shown, st = play_through(p, 'fixture_h264_aac_720p.mp4', timeout=25)
        check(st['state'] == 'Ended' and st['decoder'] == 'hw', 'ended on hw: %r %r' % (st['state'], st['decoder']))
        check(st['frames']['lastShownMs'] >= 9700, 'frames from the drain shown: last %r' % st['frames'])
        check(st['frames']['decoded'] >= 290, 'every frame came out of the decoder: %r' % st['frames'])
        p.cmd('stop')
        stats = msdk_stats(p)
        print('    DPB 16: %d shown, %d decoded, last %d ms; %s' % (shown, st['frames']['decoded'],
              st['frames']['lastShownMs'], stats.strip()))
        check('frames=300' in stats, 'the fake decoded all 300 frames: %r' % stats)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def hevc_gate():
    """HEVC: refused without a hardware path; plays on the FAKE HEVC plugin; --sw-hevc opens software."""
    p = Player(extra=['--sw-hevc']).connect()
    try:
        hello = [e for e in p.events if e.get('ev') == 'hello'][0]
        check(hello['codecs']['hevc'] == 'sw' and 'hevc' in hello['caps'], 'sw-hevc hello %r' % hello)
        info, shown, st = play_through(p, 'fixture_hevc_aac.mkv', timeout=40)
        check(info['video']['codec'] == 'hevc' and shown >= 30 and st['decoder'] == 'sw', 'sw hevc: %d %r' % (shown, st['decoder']))
    finally:
        check(p.close() == 0, 'clean exit')
    if not ARGS.fake_msdk:
        print('    (no --fake-msdk: hw part skipped)')
        return
    p = fake_msdk_player(env={'FAKE_MSDK_HEVC': '1'}).connect()
    try:
        hello = [e for e in p.events if e.get('ev') == 'hello'][0]
        check(hello['codecs'] == {'h264': 'hw', 'hevc': 'hw'}, 'hevc plugin found: %r' % hello)
        info, shown, st = play_through(p, 'fixture_hevc_aac.mkv', timeout=40)
        check(shown >= 30 and st['decoder'] == 'hw', 'hw hevc: %d %r' % (shown, st['decoder']))
        p.cmd('stop')
        check('session hevc' in msdk_stats(p), 'HEVC went through the plugin session')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def driving_mode_audio_only_and_idle_close():
    """ADR-0020 «Только звук»: video off keeps sound and the clock going; the decoder closes after
    --idle-close-ms; video on (parked again) shows the current frame. «Пауза» = pause + video off."""
    p = Player(extra=['--idle-close-ms', '1000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_20s_gop10s.mp4'))
        p.wait_state('Playing', 15, m)
        p.cmd('video', on=True)
        check(wait_frame_after(p, 0), 'frames while parked')
        # car moves, mode audioOnly: UI sends video off
        m = p.mark()
        p.cmd('video', on=False)
        time.sleep(0.2)
        s0, pos0 = seq_now(p), p.status()['posMs']
        time.sleep(1.6)
        st = p.status()
        check(seq_now(p) == s0, 'no frames while video is off')
        check(st['state'] == 'Playing' and st['posMs'] - pos0 >= 1400, 'clock runs on (sound plays): %r' % st['posMs'])
        check(st['decoderOpen'] is False and st['flags']['videoGated'], 'decoder closed after idle: %r' % st)
        c = audio_cut(p, aheadMs=0)
        check(abs(c['startMs'] - st['posMs']) < 200 and c['untilMs'] >= 19900, 'sound goes on with video off: %r' % c)
        # parked again
        m = p.mark()
        p.cmd('video', on=True)
        check(wait_frame_after(p, s0, 5), 'frame after video on')
        st = p.status()
        check(st['decoderOpen'] and abs(st['frames']['lastShownMs'] - st['posMs']) < 300, 'current frame: %r' % st['frames'])
        check(not [e for e in p.events[m:] if e.get('ev') == 'state'], 'no state change for the video gate')
        # mode «Пауза»: pause + video off; parked: video on shows the paused frame, play resumes
        m = p.mark()
        p.cmd('pause')
        p.cmd('video', on=False)
        p.wait_state('Paused', 5, m)
        pos = p.status()['posMs']
        time.sleep(0.5)
        check(p.status()['posMs'] == pos, 'paused while driving')
        s1 = seq_now(p)
        p.cmd('video', on=True)
        check(wait_frame_after(p, s1, 5), 'paused frame back when parked')
        p.cmd('play')
        p.wait_state('Playing', 5, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def clock_with_file_id_and_audio_player():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 10, m)
        af = audio_cut(p, aheadMs=0)
        pos = p.status()['posMs']
        # MediaPlayer reports the time inside the file: media = startMs + elapsed
        r = p.cmd('clock', elapsedMs=pos + 900 - af['startMs'], monoMs=mono_ms(), fileId=af['fileId'])
        check(r['ok'] and r['data']['applied'] is True, 'clock with fileId applied %r' % r)
        after = p.status()['posMs']
        check(800 <= after - pos <= 1100, 'file-relative clock re-anchored: %d -> %d' % (pos, after))
        r = p.cmd('clock', elapsedMs=0, monoMs=mono_ms(), fileId=af['fileId'] + 999)
        check(r['data'] == {'applied': False, 'why': 'file'} and abs(p.status()['posMs'] - after) < 300, 'unknown fileId ignored')
        check(p.cmd('clock', elapsedMs=0, monoMs=mono_ms(), fileId=-1)['err'] == 'bad_request', 'fileId range')
        # monoMs must be CLOCK_MONOTONIC at the tick: another clock (Date.now()) or a tick stuck in a
        # queue must not move the master clock
        pos = p.status()['posMs']
        for mono, what in ((int(time.time() * 1000), 'Date.now()-style monoMs'),
                           (mono_ms() + 5000, 'tick from the future'),
                           (mono_ms() - 5000, 'tick 5 s old'),
                           (0, 'monoMs 0')):
            r = p.cmd('clock', elapsedMs=pos + 1500 - af['startMs'], monoMs=mono, fileId=af['fileId'])
            check(r['ok'] and r['data'] == {'applied': False, 'why': 'time'}, '%s ignored: %r' % (what, r))
        check(abs(p.status()['posMs'] - pos) < 300, 'bad monoMs left the clock alone')
        r = p.cmd('clock', elapsedMs=0, monoMs=mono_ms(), fileId=af['fileId'])
        check(r['data'].get('why') == 'repeat', 'an older reading than the last one is a repeat: %r' % r)
        time.sleep(2)
        r = p.cmd('clock', elapsedMs=p.status()['posMs'] - 1500 - af['startMs'], monoMs=mono_ms() - 1500, fileId=af['fileId'])
        check(r['data']['applied'] is True and abs(r['data']['driftMs']) < 120, 'a 1.5 s old tick is still used: %r' % r)
        st = p.status()
        check(st['clock']['applied'] >= 1 and st['clock']['ignored'] >= 1, 'clock counters %r' % st['clock'])
        p.cmd('pause')
        r = p.cmd('clock', elapsedMs=9000, monoMs=mono_ms(), fileId=af['fileId'])
        check(r['data'] == {'applied': False, 'why': 'state'}, 'not Playing: %r' % r)
        check(st['audioPlayer'] is None, 'no MediaPlayer state yet')
        check(p.cmd('audioPlayer', state='playing')['ok'], 'audioPlayer playing')
        check(p.status()['audioPlayer'] == 'playing', 'recorded')
        check(p.cmd('audioPlayer', state='weird')['err'] == 'bad_request', 'audioPlayer state checked')
    finally:
        check(p.close() == 0, 'clean exit')


# --------------------------------------------------------------------------------------------
# non-AAC sound turned into AAC (docs/PLAYER.md §4.3a)

FFMPEG = shutil.which('ffmpeg')  # the dev image has it (to measure); Ubuntu 18.04's test image has not
SYNC_MAX_MS = 40


def bursts(period, until_ms, first=2000):
    """Film times (ms) of the fixture bursts (gen_media.sh burst())."""
    return [t for t in range(first, int(until_ms), period)]


def heard_onsets(path, start_ms):
    """Film times (ms) where the bursts of an ADTS file start to be heard, its first sample at start_ms.
    Decoded by FFmpeg's AAC decoder like any player (no priming skipped). None without ffmpeg."""
    if not FFMPEG:
        return None
    raw = subprocess.run([FFMPEG, '-hide_banner', '-loglevel', 'error', '-i', path, '-ac', '1', '-ar', '16000',
                          '-f', 's16le', '-'], stdout=subprocess.PIPE, check=True).stdout
    a = array('h')
    a.frombytes(raw)
    peak = max(max(a), -min(a)) if len(a) else 0
    check(peak > 1000, 'the bursts are heard (peak %d)' % peak)
    thr, quiet, last, out = peak * 0.1, 1600, -1600, []  # bursts differ by channel and part: 0.15..1 of the peak
    for i, v in enumerate(a):
        if v > thr or -v > thr:
            if i - last >= quiet:
                out.append(start_ms + i / 16.0)
            last = i
    return out


def keep_cut(c, period, what, skip):
    """No ffmpeg here (Ubuntu 18.04): the cut file and how to check it go to --keep-cuts, measured later in
    the dev image (--measure-kept), so the glibc 2.27 run's sound is checked too (test_release.sh)."""
    if not ARGS.keep_cuts:
        return
    os.makedirs(ARGS.keep_cuts, exist_ok=True)
    name = 'cut-%04d.aac' % len([n for n in os.listdir(ARGS.keep_cuts) if n.endswith('.aac')])
    shutil.copyfile(c['path'], os.path.join(ARGS.keep_cuts, name))
    with open(os.path.join(ARGS.keep_cuts, 'cuts.jsonl'), 'a') as f:
        f.write(json.dumps({'file': name, 'cut': {k: c[k] for k in ('startMs', 'untilMs')}, 'period': period,
                            'what': what, 'skip': list(skip)}) + '\n')


def measure_kept(d):
    """--measure-kept: the sync check of cuts kept by a run without ffmpeg."""
    n = bad = 0
    with open(os.path.join(d, 'cuts.jsonl')) as f:
        for line in f:
            k = json.loads(line)
            c = dict(k['cut'], path=os.path.join(d, k['file']))
            n += 1
            try:
                report_sync(k['what'], sync_errors(c, k['period'], k['what'], tuple(k['skip'])))
            except Fail as e:
                bad += 1
                print('FAIL %s: %s' % (k['what'], e))
    print('kept cuts measured: %d, fail %d' % (n, bad))
    return 1 if bad or not n else 0


def sync_errors(c, period, what, skip=()):
    """Every burst inside the cut is heard within SYNC_MAX_MS of its film time; returns the errors (ms)."""
    heard = heard_onsets(c['path'], c['startMs'])
    if heard is None:
        keep_cut(c, period, what, skip)
        return []
    want = [t for t in bursts(period, c['untilMs'] - 80) if t >= c['startMs'] + 30 and t not in skip]
    check(want, '%s: a burst in the cut %r' % (what, c))
    errs = []
    for t in want:
        near = min(heard, key=lambda h: abs(h - t)) if heard else None
        check(near is not None and abs(near - t) <= SYNC_MAX_MS, '%s: burst at %d ms heard at %r (cut %r)' % (what, t, near, c))
        errs.append(near - t)
    every = bursts(period, c['untilMs'] + period)
    extra = [h for h in heard if min(abs(h - t) for t in want) > 200 and not any(abs(h - t) < 200 for t in skip)
             and h > c['startMs'] + 80  # a burst cut in its middle at the start
             # a burst cut at the end (left out of `want`): heard on time is right
             and not (h > c['untilMs'] - 80 - SYNC_MAX_MS and any(abs(h - t) <= SYNC_MAX_MS for t in every))]
    check(not extra, '%s: sound where there was none: %r' % (what, extra))
    return errs


def report_sync(what, errs):
    if errs:
        print('    %-30s %2d bursts, offset %+.1f .. %+.1f ms' % (what, len(errs), min(errs), max(errs)))
    else:
        print('    %-30s (no ffmpeg here: sync not measured%s)' % (what, ', cut kept' if ARGS.keep_cuts else ''))


def wait_transcoded(p, timeout=30):
    """The whole input is read and turned into AAC."""
    deadline = time.time() + timeout
    while True:
        st = p.status()
        if st['queue']['eof'] and st['transcode'] and st['transcode']['done']:
            return st
        check(time.time() < deadline, 'not turned into AAC in time: %r' % st['transcode'])
        time.sleep(0.05)


@test
def transcode_codecs_sync():
    clips = (('fixture_sync_ac3.mkv', 'ac3', 6), ('fixture_sync_ac3.ts', 'ac3', 6), ('fixture_sync_eac3.mkv', 'eac3', 6),
             ('fixture_sync_eac3.mp4', 'eac3', 6), ('fixture_sync_dts.mkv', 'dts', 6), ('fixture_sync_truehd.mkv', 'truehd', 6),
             ('fixture_sync_mp3.mkv', 'mp3', 2), ('fixture_sync_mp2.mkv', 'mp2', 2), ('fixture_sync_opus.mkv', 'opus', 6),
             ('fixture_sync_vorbis.mkv', 'vorbis', 6), ('fixture_sync_flac.mkv', 'flac', 6), ('fixture_sync_pcm16.mkv', 'pcm_s16le', 2),
             ('fixture_sync_pcm24.mkv', 'pcm_s24le', 6), ('fixture_sync_mp3_44k.mp4', 'mp3', 2), ('fixture_sync_aac_pce.mkv', 'aac', 6))
    p = Player().connect()
    try:
        hello = p.wait(lambda e: e.get('ev') == 'hello', 5, 'hello')
        check('audio_transcode' in hello['caps'], 'capability: %r' % hello['caps'])
        for name, codec, ch in clips:
            m = p.mark()
            p.open(media(name))
            info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
            a = info['audio'][0]
            check((a['codec'], a['channels'], a['playable'], a['transcode'], a['selected']) == (codec, ch, True, True, True),
                  '%s: %r' % (name, a))
            p.wait_state('Playing', 15, m)
            st = wait_transcoded(p)
            t = st['transcode']
            check(t['errors'] == 0 and t['failures'] == 0 and t['dropped'] == 0 and t['restarts'] == 0, '%s: %r' % (name, t))
            c = audio_cut(p, aheadMs=0)
            n, sfi, chn = adts_frames(c['path'])
            check(sfi == 3 and chn == 2 and c['final'], '%s: AAC-LC 48 kHz stereo to the end: %d %d %r' % (name, sfi, chn, c))
            check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25 and c['untilMs'] >= 11900, '%s: %d frames %r' % (name, n, c))
            check(abs(c['startMs'] - c['posMs']) <= 32, '%s: starts at the position %r' % (name, c))
            rate = (c['bytes'] - 7 * n) * 8 / ((c['untilMs'] - c['startMs']) / 1000.0)
            check(rate < 200000, '%s: %d bit/s (160k at most; the silence between the bursts takes far less)' % (name, rate))
            report_sync('%s (%s)' % (name, t['codec']), sync_errors(c, 3000, name))
            m = p.mark()
            p.cmd('stop')
            p.wait_state('Idle', 5, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def audio_tag_on_transcoded_sound():
    """session.open audioTag on an AC-3 track: the cut of the made AAC is the tag, then plain AAC-LC 48 kHz stereo ADTS
    frames; tagBytes is not part of bytes, and startMs/untilMs follow the frames only. The frames after the tag are the
    same bytes as the made AAC of an open without a tag. Two opens may start their cut a few frames apart (one 426 ms,
    the next 362 ms on the desk), so the frames are lined up by startMs before they are compared."""
    p = Player().connect()
    try:
        tag = fixture_id3(pad=5)
        cuts = {}
        for with_tag in (False, True):
            m = p.mark()
            tok = p.session(media('fixture_sync_ac3.mkv'), audio_tag=base64.b64encode(tag).decode() if with_tag else None)
            r = p.cmd('open', session=tok)
            check(r['ok'], 'open: %r' % r)
            p.wait_state('Playing', 15, m)
            wait_transcoded(p)
            f = audio_cut(p, aheadMs=0)
            with open(f['path'], 'rb') as fh:
                data = fh.read()
            if not with_tag:
                check('tagBytes' not in f and data[:3] != b'ID3', 'no tag without audioTag')
            else:
                t, data = id3_split(data)
                check(f['tagBytes'] == len(t) and t[10:len(tag) - 5] == tag[10:-5], 'Core\'s tag in front: %r' % f)
                text = t[len(tag) - 5 + 11:].decode('latin-1')
                check(re.match(r'^0:0\d / 0:1\d$', text) is not None, 'TPE1 start / length: %r' % text)
            frames = adts_split(data)
            check(f['bytes'] == len(data) and len(frames) > 100, 'bytes are the sound only: %r (%d)' % (f, len(data)))
            check(abs(len(frames) * 1024 / 48.0 - (f['untilMs'] - f['startMs'])) < 25, 'times from the frames: %r' % f)
            h = frames[0]
            check(h[2] >> 6 == 1 and (h[2] >> 2) & 0xF == 3 and (((h[2] & 1) << 2) | (h[3] >> 6)) == 2, 'AAC-LC 48 kHz stereo after the tag')
            cuts[with_tag] = (f['startMs'], frames)
            m = p.mark()
            p.cmd('stop')
            p.wait_state('Idle', 5, m)
        (s0, plain), (s1, mine) = cuts[False], cuts[True]
        k = int(round((s1 - s0) * 48 / 1024.0))
        check(abs((s1 - s0) - k * 1024 / 48.0) < 2, 'cut starts %d and %d ms are whole frames apart' % (s0, s1))
        a, b = (plain[k:], mine) if k >= 0 else (plain, mine[-k:])
        n = min(len(a), len(b))
        check(n > 100, 'the two cuts overlap: %d frames (starts %d, %d ms)' % (n, s0, s1))
        diff = [i for i in range(n) if a[i] != b[i]]
        check(not diff, 'the tag leaves the made AAC unchanged: %d of %d frames differ, first at %r (starts %d, %d ms)'
              % (len(diff), n, diff[:1], s0, s1))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_track_choice_seek_switch():
    path = media('fixture_sync_tracks.mkv')
    p = Player().connect()
    try:
        a = open_tracks(p, path, 1, audioLangs=['ru'])['audio']   # a Russian AC-3 beats an English AAC
        check([x['transcode'] for x in a] == [False, True, True] and all(x['playable'] for x in a), 'tracks: %r' % a)
        open_tracks(p, path, 0, audioLangs=['en'])
        open_tracks(p, path, 0)                                   # an old app: the AAC track
        open_tracks(p, path, 1, audioLangs=['de', 'ru'])
        m = p.mark()
        p.open(path, audioLangs=['ru'])
        p.wait_state('Playing', 15, m)
        errs = []
        for ms in (10000, 21300, 4700, 27000, 13100):
            m = p.mark()
            p.cmd('seek', ms=ms)
            p.wait_state('Playing', 10, m)
            time.sleep(0.3)
            c = audio_cut(p, aheadMs=0)
            check(abs(c['startMs'] - c['posMs']) <= 32 and ms - 10 <= c['startMs'] < ms + 600, 'seek to %d: %r' % (ms, c))
            errs += sync_errors(c, 3000, 'seek %d' % ms)
        report_sync('AC-3 after 5 seeks', errs)
        st = p.status()
        check(st['transcode']['restarts'] == 0 and st['transcode']['errors'] == 0, 'a seek is a reset, not a jump: %r' % st['transcode'])
        # a switch: a new session with the other track from the same place (as the UI does)
        for track, what in ((2, 'switch to DTS'), (0, 'switch to AAC (copied)'), (1, 'switch back to AC-3')):
            pos = p.status()['posMs']
            m = p.mark()
            p.open(path, audioTrack=track, startMs=pos)
            p.wait_state('Playing', 15, m)
            time.sleep(0.3)
            c = audio_cut(p, aheadMs=1000)
            check(pos - 50 <= c['startMs'] <= pos + 2500, '%s at %d: %r' % (what, pos, c))
            report_sync(what, sync_errors(c, 3000, what))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_holes_and_layout_change():
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_sync_ac3_holes.mkv'))
        p.wait_state('Playing', 15, m)
        st = wait_transcoded(p)['transcode']
        check(st['gaps'] >= 1 and 900 <= st['gapMs'] <= 1200 and st['restarts'] == 1, '1 s filled, 5 s a new chain: %r' % st)
        c = audio_cut(p, aheadMs=0)
        check(not c['final'] and 17900 <= c['untilMs'] <= 18100, 'the cut ends at the 5 s hole: %r' % c)
        report_sync('across a filled 1 s hole', sync_errors(c, 3000, 'hole', skip=(8000,)))
        m = p.mark()
        p.cmd('seek', ms=23300)
        p.wait_state('Playing', 10, m)
        wait_transcoded(p)
        c = audio_cut(p, aheadMs=0)
        check(c['final'] and 23200 <= c['startMs'] <= 23500, 'after the hole: %r' % c)
        report_sync('after a 5 s hole', sync_errors(c, 3000, 'after hole'))
        m = p.mark()
        p.open(media('fixture_sync_ac3_layout.ts'))
        p.wait_state('Playing', 15, m)
        wait_transcoded(p)
        c = audio_cut(p, aheadMs=0)
        check(c['final'] and c['untilMs'] >= 19900, 'one cut across the change of layout: %r' % c)
        report_sync('AC-3 2.0 -> 5.1 in TS', sync_errors(c, 3000, 'layout'))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_slow_link_and_rebuffer():
    path = media('fixture_sync_ac3_30s.mkv')
    srv, base = start_server({'/a.mkv': path}, rate=0.8 * os.path.getsize(path) / 30)
    p = Player().connect()
    try:
        m = p.mark()
        p.open(base + '/a.mkv')
        p.wait_state('Buffering', 10, m)
        p.wait_state('Playing', 15, m)
        c = audio_cut(p, aheadMs=0)
        report_sync('slow link, soft start', sync_errors(c, 3000, 'soft start'))
        m = p.mark()
        r = p.cmd('rebuffer')
        check(r['ok'] and r['data'] == {'applied': True}, 'rebuffer: %r' % r)
        check(p.wait_state('Buffering', 5, m)['reason'] == 'audio_low', 'audio_low')
        p.wait_state('Playing', 15, m)
        c = audio_cut(p, aheadMs=500)
        report_sync('after rebuffering', sync_errors(c, 3000, 'rebuffer'))
        check(p.status()['transcode']['dropped'] == 0, 'nothing dropped')
    finally:
        srv.stopping = True
        check(p.close() == 0, 'clean exit')
        srv.shutdown()


@test
def transcode_sync_check_cut_end():
    """sync_errors itself: a burst heard on time just before the cut's end is not 'sound where there was none'
    (it is left out of the bursts that must be heard), sound far from any burst still is."""
    global heard_onsets
    real = heard_onsets
    try:
        heard_onsets = lambda path, start: [23003.0, 26020.75]  # noqa: E731 - the end burst heard +20 ms
        check(len(sync_errors({'path': '-', 'startMs': 22000, 'untilMs': 26050}, 3000, 'end burst')) == 1, 'one burst')
        heard_onsets = lambda path, start: [23003.0, 25500.0]  # noqa: E731
        try:
            sync_errors({'path': '-', 'startMs': 22000, 'untilMs': 26050}, 3000, 'stray')
        except Fail:
            pass
        else:
            check(False, 'sound far from any burst is still reported')
    finally:
        heard_onsets = real


@test
def transcode_ambisonic_opus():
    """Opus mapping family 2 (first-order ambisonics): libswresample refuses the layout; its W channel plays."""
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_sync_opus_ambisonic.mkv'))
        info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
        a = info['audio'][0]
        check((a['codec'], a['channels'], a['playable'], a['transcode']) == ('opus', 4, True, True), 'info: %r' % a)
        p.wait_state('Playing', 15, m)
        t = wait_transcoded(p)['transcode']
        check(t['failures'] == 0 and t['errors'] == 0 and t['packets'] > 400, 'turned into AAC: %r' % t)
        c = audio_cut(p, aheadMs=0)
        check(c['final'] and c['untilMs'] >= 11900, 'to the end: %r' % c)
        report_sync('Opus ambisonic (W)', sync_errors(c, 3000, 'ambisonic'))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_refused_track_reported():
    """A track whose every packet the decoder refuses (it never gave any sound) ends in unsupported_audio_codec,
    which the UI answers by going back to the track before; not a silent film."""
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_broken_mp2.mkv'))
        info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
        check(info['audio'][0]['playable'] and info['audio'][0]['transcode'], 'looks playable: %r' % info['audio'])
        e = p.wait(lambda e: e.get('ev') == 'error', 20, 'error', m)
        # the detail is the codec's name, as for a codec refused at the start: the UI names it
        check((e['code'], e.get('detail')) == ('unsupported_audio_codec', 'mp2'), 'error: %r' % e)
        p.wait_state('Error', 5, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_start_time():
    """Open, seek and switch on a transcoded track do not wait for 10 s of encoded sound: from 5 s of it the
    queued compressed sound counts (docs/PLAYER.md §4.3a). Times are the desk's (CLOCK_MONOTONIC)."""
    path = media('fixture_sync_tracks.mkv')
    p = Player().connect()
    try:
        times = {}
        for track, what in ((0, 'aac'), (1, 'ac3'), (2, 'dts')):
            got, leads = [], []
            for _ in range(3):
                m = p.mark()
                t0 = time.monotonic()
                p.open(path, audioTrack=track)
                p.wait_state('Playing', 15, m)
                got.append((time.monotonic() - t0) * 1000)
                leads.append(p.status()['audio']['leadMs'])
                if what != 'aac':
                    check(5000 <= leads[-1], '%s: at least 5 s of AAC at the start: %r' % (what, leads))
                m = p.mark()
                t0 = time.monotonic()
                p.cmd('seek', ms=12000)
                p.wait_state('Playing', 10, m)
                got.append((time.monotonic() - t0) * 1000)
                c = audio_cut(p, aheadMs=0)
                check(c['untilMs'] - c['startMs'] >= 3000, '%s: a first cut of >= 3 s right away: %r' % (what, c))
            times[what] = sorted(got)[len(got) // 2]
            print('    %-4s open/seek to Playing: median %.0f ms (%s); AAC made at the start %s ms'
                  % (what, times[what], ' '.join('%.0f' % g for g in got), leads))
            if what != 'aac':
                # Playing came well before 10 s of AAC existed (the status poll right after it may see a little more)
                check(min(leads) < 9000, '%s: the start waited for 10 s of encoded sound: %r' % (what, leads))
    finally:
        check(p.close() == 0, 'clean exit')


@test
def transcode_long_film_timeline():
    """20 minutes of AC-3 5.1: read ahead 10 minutes, one cut of them, every burst on time (no drift); the end too."""
    p = Player(extra=['--vq-max-ms', '600000', '--audio-max-bytes', str(64 << 20), '--vq-max-bytes', str(128 << 20)]).connect()
    try:
        m = p.mark()
        p.open(media('fixture_sync_ac3_20min.mkv'))
        p.wait_state('Playing', 15, m)
        deadline = time.time() + 120
        while p.status()['audio']['leadMs'] < 580000:
            check(time.time() < deadline, 'ten minutes not read ahead: %r' % p.status()['audio'])
            time.sleep(0.2)
        c = audio_cut(p, aheadMs=0)
        check(c['untilMs'] - c['startMs'] >= 570000, 'one cut of about ten minutes: %r' % c)
        n = adts_frames(c['path'])[0]
        check(abs(n * 1024 / 48.0 - (c['untilMs'] - c['startMs'])) < 25, 'frames %d for %r' % (n, c))
        errs = sync_errors(c, 10000, 'long')
        report_sync('first 10 min of 20', errs)
        if errs:
            check(abs(errs[-1] - errs[0]) <= 5, 'no drift over ten minutes: %.1f -> %.1f ms' % (errs[0], errs[-1]))
        m = p.mark()
        p.cmd('seek', ms=1140000)
        p.wait_state('Playing', 15, m)
        wait_transcoded(p, 60)
        c = audio_cut(p, aheadMs=0)
        check(c['final'] and c['untilMs'] >= 1199900, 'to the end of the film: %r' % c)
        report_sync('last minute of 20', sync_errors(c, 10000, 'end'))
        rss = p.proc_status('VmRSS')
        print('    RSS with 10 min of picture and sound read ahead: %d MB' % (rss // 1024))
    finally:
        check(p.close() == 0, 'clean exit')


def proc_cpu_s(pid, thread=None):
    """CPU seconds of the process, or of its thread with that name (comm)."""
    path = '/proc/%d/stat' % pid
    if thread:
        for tid in os.listdir('/proc/%d/task' % pid):
            with open('/proc/%d/task/%s/comm' % (pid, tid)) as f:
                if f.read().strip() == thread:
                    path = '/proc/%d/task/%s/stat' % (pid, tid)
                    break
        else:
            return 0.0
    with open(path) as f:
        fields = f.read().rsplit(')', 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / float(os.sysconf('SC_CLK_TCK'))


@test
def transcode_real_time_play():
    """Real-time play of the 20-minute AC-3 film with the picture off (CD_PLAYER_PLAY_S seconds, default 40):
    a file every 20 s as the UI rotates them, each in sync; CPU of the whole player and RSS."""
    secs = min(int(os.environ.get('CD_PLAYER_PLAY_S', '40')), 1170)  # the film is 1200 s: it must still be playing
    p = Player().connect()
    try:
        m = p.mark()
        p.open(media('fixture_sync_ac3_20min.mkv'))
        p.wait_state('Playing', 15, m)
        cpu0, acpu0, t0, rss, errs, cuts = proc_cpu_s(p.proc.pid), proc_cpu_s(p.proc.pid, 'cd-audio'), mono_ms(), 0, [], 0
        nxt = t0
        while mono_ms() - t0 < secs * 1000:
            if mono_ms() >= nxt:
                c = audio_cut(p, aheadMs=1500, minMs=3000)
                check(abs(c['startMs'] - c['posMs'] - 1500) <= 32, 'rotation cut %r' % c)
                if c['untilMs'] - c['startMs'] > 11000:
                    errs += sync_errors(c, 10000, 'rotation %d' % cuts)
                cuts += 1
                nxt += 20000
            rss = max(rss, p.proc_status('VmRSS'))
            time.sleep(0.5)
        cpu, wall = proc_cpu_s(p.proc.pid) - cpu0, (mono_ms() - t0) / 1000.0
        acpu = proc_cpu_s(p.proc.pid, 'cd-audio') - acpu0
        st = p.status()
        report_sync('%d s real time, %d cuts' % (secs, cuts), errs)
        print('    player CPU %.2f s in %.0f s = %.0f s per hour of film (one core), of it the audio thread %.0f s; max RSS %d MB'
              % (cpu, wall, cpu / wall * 3600, acpu / wall * 3600, rss // 1024))
        check(st['state'] == 'Playing' and st['transcode']['dropped'] == 0 and st['transcode']['errors'] == 0, 'status %r' % st)
    finally:
        check(p.close() == 0, 'clean exit')


# --------------------------------------------------------------------------------------------
# 0.1.7 PCM film sound (PLAYER_CLIENT.md §2.0, docs/PLAYER.md §4.3b) against test/fake_asound.c (a real-time FAKE
# libasound) and, once, against the real alsa-lib with a `type file` device

PCM_SYNC_MAX_MS = 40


def pcm_player(extra=(), env=None, gid=True, lib=None, test=True, local_files=True):
    """A player with --pcm-test --pcm-lib FAKE; the fake's lock dir, raw output and log in the player's temp dir."""
    e = dict(env or {})

    def setup(p):
        p.lockdir = os.path.join(p.tmp, 'smartx')
        os.mkdir(p.lockdir)
        p.aout = os.path.join(p.tmp, 'asound.raw')
        p.alog = os.path.join(p.tmp, 'asound.jsonl')
        e.setdefault('FAKE_ASOUND_LOCKDIR', p.lockdir)
        e.setdefault('FAKE_ASOUND_OUT', p.aout)
        e.setdefault('FAKE_ASOUND_LOG', p.alog)
    args = []
    if test:
        check(lib or ARGS.fake_asound, 'this test needs --fake-asound (build/fake_asound/libasound.so.2)')
        args += ['--pcm-test', '--pcm-lib', lib or ARGS.fake_asound]
    if gid:
        args += ['--smartx-gid', str(os.getegid())]
    return Player(extra=args + list(extra), env=e, before_start=setup, local_files=local_files)


def alog(p):
    out = []
    if os.path.exists(p.alog):
        with open(p.alog) as f:
            for line in f:
                out.append(json.loads(line))
    return out


def aout(p):
    a = array('h')
    if os.path.exists(p.aout):
        with open(p.aout, 'rb') as f:
            a.frombytes(f.read())
    return a


def ao_wait(p, state, timeout=10, start=0):
    return p.wait(lambda e: e.get('ev') == 'audioOut' and e.get('state') == state, timeout, 'audioOut ' + state, start)


def ao_on(p, route='media_sink'):
    r = p.cmd('audioOut', on=True, route=route)
    check(r['ok'], 'audioOut on: %r' % r)
    return r['data']['state']


def pcm_open(p, path, timeout=10, **fields):
    r = p.open(path, audioRoute='pcm', timeout=timeout, **fields)
    check(r['ok'], 'open pcm: %r' % r)
    return r


def segments(log, ppm=0.0):
    """Stretches the fake device consumed without a break: (t0, first OUT frame, end OUT frame, rate)."""
    rate = 48000.0 * (1 + ppm / 1e6)
    segs, cur = [], None
    for ev in log:
        if ev['ev'] == 'start':
            cur = (ev['t'], ev['consumed'])
        elif ev['ev'] in ('drop', 'recover', 'prepare', 'xrun', 'close') and cur:
            if ev['consumed'] > cur[1]:
                segs.append((cur[0], cur[1], ev['consumed'], rate))
            cur = None
    if cur:
        segs.append((cur[0], cur[1], 1 << 62, rate))
    return segs


def frame_time(segs, idx):
    """CLOCK_MONOTONIC time the device consumed OUT frame idx, and that segment's first frame."""
    for t0, c0, c1, rate in segs:
        if c0 <= idx < c1:
            return t0 + (idx - c0) / rate, c0
    return None, None


def out_onsets(a, quiet=4800):
    """OUT frame indexes where a burst starts in channel 0 (>= 100 ms of quiet before it)."""
    left = a[0::2]
    if not len(left):
        return []
    peak = max(max(left), -min(left))
    check(peak > 1000, 'the bursts are heard (peak %d)' % peak)
    thr, last, out = peak * 0.15, -quiet, []
    for i, v in enumerate(left):
        if v > thr or -v > thr:
            if i - last >= quiet:
                out.append(i)
            last = i
    return out


def pos_at(p, t):
    """The player's posMs at CLOCK_MONOTONIC t, interpolated between two `time` events with no state change
    between them; None when t is not inside such a pair."""
    prev = None
    for e in p.events:
        if e.get('ev') == 'state':
            prev = None
            continue
        if e.get('ev') != 'time':
            continue
        if prev is not None and prev['_m'] <= t <= e['_m'] and e['_m'] > prev['_m']:
            return prev['posMs'] + (t - prev['_m']) * (e['posMs'] - prev['posMs']) / (e['_m'] - prev['_m'])
        prev = e
    return None


def burst_sync(p, period=3000, first=2000, ppm=0.0, edge=480):
    """For every burst the fake device played: the player's clock when it was heard minus the burst's film time."""
    segs = segments(alog(p), ppm)
    errs = []
    for idx in out_onsets(aout(p)):
        t, c0 = frame_time(segs, idx)
        if t is None or idx - c0 < edge:
            continue  # at the very start of a stretch: maybe a burst cut in its middle
        pos = pos_at(p, t)
        if pos is None:
            continue
        want = first + round((pos - first) / float(period)) * period
        errs.append(pos - want)
    return errs


def report_pcm_sync(what, errs):
    if errs:
        print('    %-34s %2d bursts, clock - heard %+.1f .. %+.1f ms' % (what, len(errs), min(errs), max(errs)))
    else:
        print('    %-34s no burst measured' % what)


def wait_pos(p, ms, timeout=15):
    deadline = time.time() + timeout
    while True:
        st = p.status()
        if st['state'] == 'Playing' and st['posMs'] >= ms:
            return st
        check(time.time() < deadline, 'position %d not reached: %s %d' % (ms, st['state'], st['posMs']))
        time.sleep(0.05)


def wait_written(p, frames, timeout=10):
    deadline = time.time() + timeout
    while True:
        st = p.status()
        if st['pcm'] and st['pcm']['writtenFrames'] >= frames:
            return st
        check(time.time() < deadline, 'not written: %r' % (st['pcm'],))
        time.sleep(0.05)


@test
def pcm_open_write():
    """hello caps and member; open pcm; audioOut on media_sink: opening -> ready -> playing, 48000 frames/s, the
    8 channels are copies of L/R, the lock made 0660, `pcm: open` and `pcm: stats` in the log, status pcm."""
    p = pcm_player().connect()
    try:
        hello = p.wait(lambda e: e.get('ev') == 'hello', 5)
        check('pcm_out' in hello['caps'] and 'car_card' in hello['caps'], 'caps %r' % hello['caps'])
        check(hello['pcm'] == {'ok': True, 'reason': None, 'routes': ['media_sink', 'carlife'], 'smartxGid': os.getegid()},
              'hello pcm %r' % hello['pcm'])
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        p.cmd('video', on=True)
        check(ao_on(p) == 'opening', 'reply opening')
        o = ao_wait(p, 'opening', 10, m)
        r = ao_wait(p, 'ready', 10, m)
        check(o['route'] == 'media_sink' and o['device'] == 'smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL',
              'opening %r' % o)
        check(r['bufferMs'] == 160 and r['periodMs'] == 40, 'ready %r' % r)
        check(r['lock']['state'] == 'made' and r['lock']['mode'] == '0660' and r['lock']['gid'] == os.getegid(), 'lock %r' % r['lock'])
        lock = os.path.join(p.lockdir, 'smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock')
        check(oct(os.stat(lock).st_mode & 0o777) == '0o660', 'our new lock got 0660')
        ao_wait(p, 'playing', 10, m)
        st0 = wait_written(p, 48000)
        t0 = time.monotonic()
        time.sleep(3)
        st1 = p.status()
        rate = (st1['pcm']['writtenFrames'] - st0['pcm']['writtenFrames']) / (time.monotonic() - t0)
        print('    written %.0f frames/s' % rate)
        check(45600 <= rate <= 50400, 'about 48000 frames/s: %.0f' % rate)
        pc = st1['pcm']
        check(st1['route'] == 'pcm' and pc['on'] and pc['state'] == 'playing' and pc['clock'] == 'pcm' and pc['opens'] == 1
              and pc['xruns'] == 0 and pc['stalls'] == 0 and pc['bufferMs'] == 160 and pc['delayMs'] <= 170
              and pc['lock'] == {'state': 'made', 'gid': os.getegid(), 'mode': '0660'}, 'status pcm %r' % pc)
        check(st1['transcode']['codec'] == 'aac', 'AAC decoded too: %r' % st1['transcode'])
        a = aout(p)
        check(len(a) > 2 * 48000 and max(a) > 1000, 'noise heard')
        wait_log(p, 'pcm: stats written=', 12)
        log = p.logtext()
        check('pcm: open route=media_sink device=smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL ch=8 '
              'buffer_ms=160 period_ms=40 lock=made gid=%d' % os.getegid() in log, 'open log line')
        p.cmd('stop')
        closes = [e for e in alog(p) if e['ev'] == 'close']
        check(closes and closes[-1]['pairMismatch'] == 0, 'every pair a copy of L/R: %r' % closes)
        check(alog(p)[0]['dev'] == 'smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL', 'device')
        params = [e for e in alog(p) if e['ev'] == 'params']
        check(params[0]['ch'] == 8 and params[0]['soft'] == 0, 'media_sink: 8 channels, no soft resample: %r' % params)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_clock_follows_audio():
    """A device clock 2 % fast / slow: after 20 s the film position is 20.4 / 19.6 s; every 500 ms the clock is
    within 30 ms of the heard film time."""
    for ppm in (20000, -20000):
        p = pcm_player(env={'FAKE_ASOUND_PPM': str(ppm)}).connect()
        try:
            m = p.mark()
            pcm_open(p, media('fixture_noise_60s.mkv'), autoplay=False)
            p.cmd('video', on=True)
            p.wait_state('Ready', 10, m)
            ao_on(p)
            ao_wait(p, 'ready', 10, m)
            p.cmd('play')
            pl = ao_wait(p, 'playing', 10, m)
            t0 = pl['_m']
            diffs = []
            segs = None
            while time.monotonic() - t0 < 20:
                time.sleep(0.5)
                t1 = time.monotonic()
                st = p.status()
                t2 = time.monotonic()
                segs = segs or segments(alog(p), ppm)
                tm = (t1 + t2) / 2
                t, c0 = segs[0][0], segs[0][1]
                heard = (tm - t) * segs[0][3] / 48.0  # film ms of the frame heard now (the start was film 0)
                diffs.append(st['posMs'] - heard)
            st = p.status()
            el = time.monotonic() - t0
            want = el * 1000 * (1 + ppm / 1e6)
            print('    ppm %+d: %.2f s of wall clock -> position %d ms (want %.0f), clock - heard %+.1f .. %+.1f ms, snaps %d'
                  % (ppm, el, st['posMs'], want, min(diffs), max(diffs), st['pcm']['snaps']))
            check(abs(st['posMs'] - want) <= 60, 'position follows the device: %d vs %.0f' % (st['posMs'], want))
            med = sorted(diffs)[len(diffs) // 2]
            check(abs(med) <= 30 and max(abs(d - med) for d in diffs) <= 30, 'within 30 ms of the heard film time: %r' % diffs)
            check(st['frames']['shown'] > 400, 'picture on')
        finally:
            check(p.close() == 0, 'clean exit')


@test
def pcm_no_snaps():
    """A device whose position moves in 64 ms steps: 55 s of steady play without a snap or an xrun; memory and CPU."""
    p = pcm_player(env={'FAKE_ASOUND_GRANULE_MS': '64'}).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        p.cmd('video', on=True)
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        c0, a0, w0, t0, rss = proc_cpu_s(p.proc.pid, 'cd-pcm'), proc_cpu_s(p.proc.pid, 'cd-audio'), proc_cpu_s(p.proc.pid), time.monotonic(), 0
        while time.monotonic() - t0 < 55:
            time.sleep(1)
            rss = max(rss, p.proc_status('VmRSS'))
        el = time.monotonic() - t0
        st = p.status()
        pc = st['pcm']
        print('    55 s, 64 ms steps: snaps %d, xruns %d, drift %d ms; CPU per hour of film: writer %.0f s, decoder %.0f s, '
              'player %.0f s; max RSS %d MB' % (pc['snaps'], pc['xruns'], pc['driftMs'],
                                                (proc_cpu_s(p.proc.pid, 'cd-pcm') - c0) / el * 3600,
                                                (proc_cpu_s(p.proc.pid, 'cd-audio') - a0) / el * 3600,
                                                (proc_cpu_s(p.proc.pid) - w0) / el * 3600, rss // 1024))
        check(pc['snaps'] == 0 and pc['xruns'] == 0 and pc['starves'] == 0 and pc['stalls'] == 0, 'steady: %r' % pc)
        check(st['state'] == 'Playing' and abs(pc['driftMs']) < 80, 'status %r' % pc)
    finally:
        check(p.close() == 0, 'clean exit')


PCM_SYNC_CLIPS = (('fixture_sync_tracks.mkv', {'audioTrack': 0}, 'aac'), ('fixture_sync_ac3.mkv', {}, 'ac3'),
                  ('fixture_sync_dts.mkv', {}, 'dca'), ('fixture_sync_eac3.mkv', {}, 'eac3'),
                  ('fixture_sync_truehd.mkv', {}, 'truehd'), ('fixture_sync_opus.mkv', {}, 'opus'),
                  ('fixture_sync_flac.mkv', {}, 'flac'), ('fixture_sync_pcm16.mkv', {}, 'pcm_s16le'))


@test
def pcm_av_sync_codecs():
    """Every common codec through PCM: each burst is heard when the player's clock (which the picture follows) says its
    film time, at the start, after 5 seeks, after pause/resume and after a video resync."""
    allerr = []
    for name, fields, codec in PCM_SYNC_CLIPS:
        p = pcm_player().connect()
        try:
            m = p.mark()
            pcm_open(p, media(name), **fields)
            p.cmd('video', on=True)
            ao_on(p)
            ao_wait(p, 'playing', 10, m)
            check(p.status()['transcode']['codec'] == codec, '%s decoded' % codec)
            wait_pos(p, 2400)
            for target, until in ((4600, 5400), (7700, 8400), (1500, 2400), (10600, 11400), (4000, 5400)):
                m = p.mark()
                p.cmd('seek', ms=target)
                p.wait_state('Playing', 10, m)
                wait_pos(p, until)
            p.cmd('pause')
            time.sleep(1)
            p.cmd('play')
            wait_pos(p, 6000)
            p.cmd('video', on=False)
            time.sleep(0.3)
            p.cmd('video', on=True)
            wait_pos(p, 8400)
            errs = burst_sync(p)
            report_pcm_sync(codec, errs)
            check(len(errs) >= 6, '%s: bursts measured: %r' % (codec, errs))  # 7 bursts are played
            check(all(abs(x) <= PCM_SYNC_MAX_MS for x in errs), '%s: in sync: %r' % (codec, errs))
            allerr += errs
            st = p.status()['pcm']
            check(st['stalls'] == 0 and st['opens'] == 1, '%s: one open, no stall: %r' % (codec, st))
        except Exception:
            print('    player log (tail):\n' + p.logtext()[-4000:])
            raise
        finally:
            check(p.close() == 0, 'clean exit')
    report_pcm_sync('all codecs', allerr)


@test
def pcm_seek_long_gop():
    """A seek 9 s past a keyframe (10 s GOP): Playing in under 2 s, the first sound heard is the target (+-25 ms);
    the keyframe-to-target pre-roll never filled the ring."""
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_sync_gop10s.mkv'))
        p.cmd('video', on=True)
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        wait_pos(p, 1000)
        n0 = len(aout(p)) // 2
        m = p.mark()
        t0 = time.monotonic()
        p.cmd('seek', ms=19000)
        e = p.wait_state('Playing', 10, m)
        print('    Playing %.2f s after the seek to 19 s' % (e['_m'] - t0))
        check(e['_m'] - t0 < 2.0, 'Playing in under 2 s')
        wait_pos(p, 20600)
        segs = segments(alog(p))
        a = aout(p)
        ons = [i for i in out_onsets(a) if i >= n0]
        # the stretch after the seek: its first frame is film 19000; the burst at 20000 is 1000 ms later
        after = [s for s in segs if s[1] >= n0]
        check(after and ons, 'sound after the seek: %r %r' % (after, ons))
        c0 = after[0][1]
        first = [i for i in ons if i >= c0][0]
        off = (first - c0) / 48.0
        print('    burst at 20.000 s heard %.1f ms after the first sample (want 1000)' % off)
        check(abs(off - 1000) <= 25, 'first sample at the target +-25 ms: %.1f' % off)
    finally:
        check(p.close() == 0, 'clean exit')


def free_clock_checks(p, m, what):
    """Seek and a slow link's underrun: Playing again each time, no error event."""
    p.wait_state('Playing', 20, m)
    m2 = p.mark()
    p.cmd('seek', ms=3000)
    p.wait_state('Playing', 20, m2)
    m3 = p.mark()
    s = p.wait(lambda e: e.get('ev') == 'state' and e.get('state') in ('Buffering', 'Ended'), 30, 'underrun', m3)
    if s['state'] == 'Buffering':
        p.wait(lambda e: e.get('ev') == 'state' and e.get('state') in ('Playing', 'Ended'), 20, 'back', m3)
    check(not [e for e in p.events[m:] if e.get('ev') == 'error'], '%s: no error event' % what)


@test
def pcm_gate_never_on_and_open_fail():
    """Nobody takes the sound (the gate never on; every open fails): the film starts, seeks and comes back from an
    underrun on the free clock; a failed open is tried again no sooner than 5 s."""
    path = media('fixture_h264_aac_720p.mkv')
    for what, env, on in (('gate never on', {}, False), ('open fails', {'FAKE_ASOUND_OPEN_MEDIASINK': 'fail:-2'}, True)):
        srv, base = start_server({'/a.mkv': path}, rate=0.85 * os.path.getsize(path) / 10)
        p = pcm_player(env=env).connect()
        try:
            m = p.mark()
            pcm_open(p, base + '/a.mkv')
            p.cmd('video', on=True)
            if on:
                ao_on(p)
                f = ao_wait(p, 'failed', 10, m)
                check(f['reason'] == 'device_open' and f['err'] == -2, 'failed %r' % f)
            free_clock_checks(p, m, what)
            st = p.status()
            check(st['pcm']['clock'] == 'mono', 'free clock: %r' % st['pcm'])
            if on:
                fails = [e['t'] for e in alog(p) if e['ev'] == 'open_fail']
                gaps = [b - a for a, b in zip(fails, fails[1:])]
                print('    %s: %d opens tried, %s s apart' % (what, len(fails), ['%.2f' % g for g in gaps]))
                check(len(fails) >= 2 and all(g >= 4.9 for g in gaps), 'retry no sooner than 5 s: %r' % gaps)
            else:
                check(not alog(p) and st['pcm']['opens'] == 0, 'nothing opened')
        finally:
            srv.stopping = True
            check(p.close() == 0, 'clean exit')
            srv.shutdown()


@test
def pcm_start_together():
    """The gate on before play: the first sound heard is the start position (+-25 ms). A slow open (800 ms) at an
    autoplay open is waited for by the start hold: Playing only after `ready`, the first sound again the start."""
    for slow in (False, True):
        p = pcm_player(env={'FAKE_ASOUND_OPEN_DELAY_MS': '800'} if slow else {}).connect()
        try:
            m = p.mark()
            if slow:
                pcm_open(p, media('fixture_sync_gop10s.mkv'), startMs=1500)
                ao_on(p)
            else:
                pcm_open(p, media('fixture_sync_gop10s.mkv'), startMs=1500, autoplay=False)
                p.wait_state('Ready', 10, m)
                ao_on(p)
                ao_wait(p, 'ready', 10, m)
                p.cmd('play')
            p.cmd('video', on=True)
            pl = p.wait_state('Playing', 10, m)
            rd = ao_wait(p, 'ready', 10, m)
            check(rd['_m'] <= pl['_m'] + 0.05, 'Playing after the device was ready (%.3f, %.3f)' % (rd['_m'], pl['_m']))
            wait_pos(p, 2400)
            segs = segments(alog(p))
            c0 = segs[0][1]
            first = out_onsets(aout(p))[0]
            off = (first - c0) / 48.0
            print('    %s: burst at 2.000 s heard %.1f ms after the first sample (want 500)' % ('slow open' if slow else 'gate first', off))
            check(abs(off - 500) <= 25, 'first sample at the start +-25 ms: %.1f' % off)
        finally:
            check(p.close() == 0, 'clean exit')


@test
def pcm_pause_seek_drop_refill():
    """Pause: dropped within 50 ms, nothing consumed while Paused, the device stays open through 30 s; resume: the
    first sound is the frozen position (+-25 ms)."""
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_sync_gop10s.mkv'))
        p.cmd('video', on=True)
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        wait_pos(p, 4400)
        t0 = time.monotonic()
        p.cmd('pause')
        frozen = p.status()['posMs']
        ao_wait(p, 'paused', 5, m)
        drops = [e for e in alog(p) if e['ev'] == 'drop' and e['t'] >= t0 - 0.01]
        check(drops and drops[0]['t'] - t0 <= 0.05, 'dropped within 50 ms: %r' % (drops[:1],))
        n0 = len(aout(p)) // 2
        time.sleep(30)
        st = p.status()
        check(st['state'] == 'Paused' and st['pcm']['state'] == 'paused' and st['pcm']['opens'] == 1, 'still open %r' % st['pcm'])
        check(not [e for e in alog(p) if e['ev'] in ('close', 'start') and e['t'] > t0], 'no close, no start while Paused')
        check(len(aout(p)) // 2 == n0, 'nothing consumed while Paused')
        m = p.mark()
        p.cmd('play')
        ao_wait(p, 'playing', 5, m)
        wait_pos(p, 5600)
        segs = [s for s in segments(alog(p)) if s[1] >= n0]
        c0 = segs[0][1]
        first = [i for i in out_onsets(aout(p)) if i >= c0][0]
        off = (first - c0) / 48.0
        print('    paused at %d ms for 30 s; burst at 5.000 s heard %.1f ms after the first sample (want %d)' % (frozen, off, 5000 - frozen))
        check(abs(off - (5000 - frozen)) <= 25, 'resumed at the frozen position +-25 ms')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_xrun_recover():
    """An xrun every 3 s: recovered and filled again, the device and the film go on."""
    p = pcm_player(env={'FAKE_ASOUND_XRUN_EVERY_MS': '3000'}).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        st0, t0 = p.status(), time.monotonic()
        time.sleep(10)
        st = p.status()
        pc = st['pcm']
        adv = st['posMs'] - st0['posMs']
        print('    10 s: %d xruns, position +%d ms, written %d frames' % (pc['xruns'], adv, pc['writtenFrames'] - st0['pcm']['writtenFrames']))
        check(pc['xruns'] >= 2 and pc['recoverFails'] == 0 and pc['state'] == 'playing' and pc['opens'] == 1, 'recovered: %r' % pc)
        check(st['state'] == 'Playing' and abs(adv - (time.monotonic() - t0) * 1000) < 400, 'the film goes on: +%d' % adv)
        check(not [e for e in p.events[m:] if e.get('ev') == 'audioOut' and e['state'] == 'failed'], 'no failed event')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_open_hang():
    """An open that never returns: failed open_timeout within 5.5 s, the picture goes on, stop returns within the stop
    timeout, PCM is off for the process (hello without pcm_out)."""
    p = pcm_player(env={'FAKE_ASOUND_OPEN_MEDIASINK': 'hang', 'FAKE_ASOUND_HANG_MS': '120000'}).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        p.cmd('video', on=True)
        t0 = time.monotonic()
        ao_on(p)
        f = ao_wait(p, 'failed', 8, m)
        print('    failed %s after %.2f s' % (f['reason'], f['_m'] - t0))
        check(f['reason'] == 'open_timeout' and f['_m'] - t0 <= 5.5, 'open_timeout within 5.5 s: %r' % f)
        st0 = p.status()
        time.sleep(1)
        st = p.status()
        check(st['state'] == 'Playing' and st['posMs'] - st0['posMs'] > 800 and st['frames']['shown'] > st0['frames']['shown'],
              'the picture goes on')
        t1 = time.monotonic()
        r = p.cmd('stop', timeout=10)
        check(r['ok'] and time.monotonic() - t1 < 4, 'stop within the stop timeout: %.2f s' % (time.monotonic() - t1))
        p.cmd('hello', proto=1)
        h = p.wait(lambda e: e.get('ev') == 'hello' and e['_m'] > t1, 5)
        check('pcm_out' not in h['caps'] and h['pcm']['ok'] is False and h['pcm']['reason'] == 'open_timeout', 'hello %r' % h)
        m = p.mark()
        pcm_open(p, media('fixture_h264_aac_720p.mp4'))
        check(ao_on(p) == 'failed', 'a new session: failed at once')
        check(ao_wait(p, 'failed', 5, m)['reason'] == 'open_timeout', 'reason kept')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_write_hang():
    """A write that blocks for 4 s: failed alsa_stuck within 2.5 s, the picture goes on; when the call comes back late
    the clock does not move; stop works."""
    p = pcm_player(env={'FAKE_ASOUND_HANG_WRITE_AT_MS': '2000', 'FAKE_ASOUND_HANG_MS': '4000'}).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        p.cmd('video', on=True)
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        f = ao_wait(p, 'failed', 8, m)
        hang = [e for e in alog(p) if e['ev'] == 'hang']
        check(hang, 'the fake write hung')
        print('    failed %s %.2f s after the write hung' % (f['reason'], f['_m'] - hang[0]['t']))
        check(f['reason'] == 'alsa_stuck' and f['_m'] - hang[0]['t'] <= 2.5, 'alsa_stuck within 2.5 s: %r' % f)
        samples = []
        while time.monotonic() < hang[0]['t'] + 5.5:
            st = p.status()
            samples.append((time.monotonic(), st['posMs']))
            time.sleep(0.1)
        check([e for e in alog(p) if e['ev'] == 'hang_end'], 'the call came back')
        rates = [(b[1] - a[1]) / ((b[0] - a[0]) * 1000) for a, b in zip(samples, samples[1:])]
        check(all(0.5 < r < 1.5 for r in rates), 'the clock runs on, no jump at the late return: %r' % rates)
        st = p.status()
        check(st['state'] == 'Playing' and st['pcm']['clock'] == 'mono', 'free clock: %r' % st['pcm'])
        t1 = time.monotonic()
        check(p.cmd('stop')['ok'] and time.monotonic() - t1 < 4, 'stop')
        check(not [e for e in alog(p) if e['ev'] in ('open',) and e['t'] > f['_m']], 'never opened again')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_hang_at_stop():
    """A libasound call that never returns while a stop waits (the tick's watchdog cannot fire then): an open that
    hangs and a stop before the open timeout, and a close that hangs at stop. Either way the abandoned session switches
    PCM off for the process: hello has no pcm_out and the next session's audioOut on fails at once with the reason,
    no second hang."""
    cases = (('open', {'FAKE_ASOUND_OPEN_MEDIASINK': 'hang', 'FAKE_ASOUND_HANG_MS': '120000'}, 'open_timeout'),
             ('close', {'FAKE_ASOUND_HANG_CLOSE': '1', 'FAKE_ASOUND_HANG_MS': '120000'}, 'alsa_stuck'))
    for what, env, why in cases:
        p = pcm_player(env=env).connect()
        try:
            m = p.mark()
            pcm_open(p, media('fixture_noise_60s.mkv'))
            p.cmd('video', on=True)
            ao_on(p)
            if what == 'open':
                p.wait(lambda e: e.get('ev') == 'audioOut' and e.get('state') == 'opening', 5, 'opening', m)
                time.sleep(1)
                check(not [e for e in p.events[m:] if e.get('ev') == 'audioOut' and e.get('state') == 'failed'],
                      'stopped before the open timeout')
            else:
                ao_wait(p, 'playing', 10, m)
            t1 = time.monotonic()
            r = p.cmd('stop', timeout=10)
            print('    %s hang: stop answered after %.2f s' % (what, time.monotonic() - t1))
            check(r['ok'] and time.monotonic() - t1 < 4, 'stop within the stop timeout: %.2f s' % (time.monotonic() - t1))
            check([e for e in alog(p) if e['ev'] == 'hang' and e.get('call') == what], 'the fake %s hung' % what)
            check('PCM off for this process (%s)' % why in p.logtext(), 'the wedge switched PCM off: %s' % p.logtext()[-600:])
            p.cmd('hello', proto=1)
            h = p.wait(lambda e: e.get('ev') == 'hello' and e['_m'] > t1, 5)
            check('pcm_out' not in h['caps'] and h['pcm']['ok'] is False and h['pcm']['reason'] == why, 'hello %r' % h)
            m = p.mark()
            n_open = len([e for e in alog(p) if e['ev'] in ('open', 'hang') and e.get('call', 'open') == 'open'])
            pcm_open(p, media('fixture_h264_aac_720p.mp4'))
            check(ao_on(p) == 'failed', 'a new session: failed at once')
            check(ao_wait(p, 'failed', 5, m)['reason'] == why, 'reason kept')
            time.sleep(0.5)
            check(len([e for e in alog(p) if e['ev'] in ('open', 'hang') and e.get('call', 'open') == 'open']) == n_open,
                  'the device was not opened again')
            check(p.cmd('stop', timeout=10)['ok'], 'the second stop')
        finally:
            check(p.close() == 0, 'clean exit')


@test
def pcm_stale_open_outcome():
    """The gate goes off, or to the other route, during a slow open: the outcome of that open is nobody's answer.
    No ready after the off reply; a failure of the old route is never reported under the new route's name."""
    p = pcm_player(env={'FAKE_ASOUND_OPEN_DELAY_MS': '800', 'FAKE_ASOUND_OPEN_MEDIASINK': 'fail:-16'}).connect()
    try:
        pcm_open(p, media('fixture_noise_60s.mkv'))
        # off during the open: no ready / failed after the off reply
        m = p.mark()
        ao_on(p, 'media_sink')
        p.wait(lambda e: e.get('ev') == 'audioOut' and e.get('state') == 'opening', 5, 'opening', m)
        r = p.cmd('audioOut', on=False)
        check(r['ok'] and r['data']['state'] == 'off', 'off: %r' % r)
        m2 = p.mark()
        time.sleep(1.5)
        late = [e for e in p.events[m2:] if e.get('ev') == 'audioOut' and e.get('state') in ('ready', 'failed', 'playing')]
        check(not late, 'nothing after the off reply: %r' % late)
        st = p.status()
        check(st['pcm']['state'] == 'off', 'status off: %r' % st['pcm'])
        # media_sink (fails busy, slowly) and then carlife at once: no failed tagged carlife from media_sink's open
        m = p.mark()
        ao_on(p, 'media_sink')
        p.wait(lambda e: e.get('ev') == 'audioOut' and e.get('state') == 'opening' and e.get('route') == 'media_sink',
               5, 'opening media_sink', m)
        ao_on(p, 'carlife')
        ready = ao_wait(p, 'ready', 8, m)
        check(ready['route'] == 'carlife', 'ready on carlife: %r' % ready)
        evs = [e for e in p.events[m:] if e.get('ev') == 'audioOut']
        for e in evs:
            check(e['route'] in ('media_sink', 'carlife'), 'route named: %r' % e)
        check(not [e for e in evs if e['state'] == 'failed'], 'the stale media_sink failure is not reported: %r' % evs)
        check(p.cmd('stop')['ok'], 'stop')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_on_after_end_or_error():
    """audioOut on in Ended is refused at once (bad_state state): the writer opens nothing there, so an `opening` reply
    would never get an event. A normal stop with an open device ends with event off."""
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_h264_aac_720p.mp4'))
        ao_on(p)
        ao_wait(p, 'ready', 10, m)
        r = p.cmd('stop')
        check(r['ok'], 'stop')
        off = [e for e in p.events[m:] if e.get('ev') == 'audioOut' and e.get('state') == 'off']
        check(off and off[-1]['route'] == 'media_sink', 'event off at stop: %r' % off)
        m = p.mark()
        pcm_open(p, media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 15, m)
        check(p.cmd('seek', ms=9500)['ok'], 'seek near the end')
        p.wait_state('Ended', 15, m)
        r = p.cmd('audioOut', on=True, route='media_sink')
        check(not r['ok'] and r['err'] == 'bad_state' and r.get('detail') == 'state', 'refused: %r' % r)
        check(p.status()['pcm']['state'] != 'opening', 'status not opening')
        check(p.cmd('stop')['ok'], 'stop')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_stall():
    """The device stops taking sound: lost stalled, closed; audioOut on opens it again."""
    p = pcm_player(env={'FAKE_ASOUND_STALL_AT_MS': '3000'}).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        lost = ao_wait(p, 'lost', 10, m)
        check(lost['reason'] == 'stalled', 'lost %r' % lost)
        st = p.status()
        check(st['pcm']['stalls'] == 1 and not st['pcm']['on'] and st['pcm']['state'] == 'lost' and st['state'] == 'Playing',
              'closed, the film goes on: %r' % st['pcm'])
        check([e for e in alog(p) if e['ev'] == 'close'], 'device closed')
        m = p.mark()
        ao_on(p)
        ao_wait(p, 'playing', 10, m)
        time.sleep(1)
        check(p.status()['pcm']['opens'] == 2, 'opened again')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_gate_orphan_disconnect():
    """audioOut off closes (idempotent), on opens again; a UI disconnect turns the gate off; the orphan stop."""
    p = pcm_player(extra=['--orphan-ms', '1500']).connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_noise_60s.mkv'))
        ao_on(p, 'carlife')
        r = ao_wait(p, 'ready', 10, m)
        check(r['route'] == 'carlife' and r['device'] == 'plug:smartx:CarLifeMedia_CF_48_STEREO', 'carlife %r' % r)
        ao_wait(p, 'playing', 10, m)
        params = [e for e in alog(p) if e['ev'] == 'params']
        check(params[-1]['ch'] == 2 and params[-1]['soft'] == 1, 'carlife: 2 channels, soft resample')
        time.sleep(1)
        m = p.mark()
        r = p.cmd('audioOut', on=False)
        check(r['ok'] and r['data']['state'] == 'off' and r['data']['writtenMs'] > 500 and r['data']['xruns'] == 0, 'off %r' % r)
        ao_wait(p, 'off', 5, m)
        check(p.cmd('audioOut', on=False)['data']['state'] == 'off', 'off twice')
        check([e for e in alog(p) if e['ev'] == 'close'], 'closed')
        st = p.status()
        check(st['state'] == 'Playing' and st['pcm']['clock'] == 'mono' and not st['pcm']['on'], 'free clock %r' % st['pcm'])
        m = p.mark()
        ao_on(p, 'media_sink')
        ao_wait(p, 'playing', 10, m)
        n = len([e for e in alog(p) if e['ev'] == 'close'])
        p.drop()
        time.sleep(0.5)
        check(len([e for e in alog(p) if e['ev'] == 'close']) == n + 1, 'UI disconnect: gate off')
        p.events = []
        p.connect()
        st = p.status()
        check(st['state'] == 'Paused' and not st['pcm']['on'], 'paused, gate off: %r' % st['pcm'])
        p.drop()
        time.sleep(2.5)
        p.events = []
        p.connect()
        check(p.status()['state'] == 'Idle', 'orphan stop')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_lib_missing_and_env():
    """No libasound (or one without a symbol, or a changed loader environment): no pcm_out, hello says why; a pcm
    session plays without sound and audioOut says failed with that reason."""
    cases = (('alsa_load', ['--pcm-test', '--pcm-lib', '/nonexistent/fixture/libasound.so.2'], {}),
             ('alsa_symbols', ['--pcm-test', '--pcm-lib', ARGS.fake_asound_nosym], {}),
             ('env', [], {'LD_LIBRARY_PATH': '/nonexistent/fixture'}))
    for why, args, env in cases:
        p = Player(extra=args, env=env).connect()
        try:
            h = p.wait(lambda e: e.get('ev') == 'hello', 5)
            check('pcm_out' not in h['caps'] and h['pcm']['ok'] is False and h['pcm']['reason'] == why
                  and h['pcm']['smartxGid'] is None, '%s: hello %r' % (why, h))
            m = p.mark()
            pcm_open(p, media('fixture_h264_aac_720p.mp4'))
            p.wait_state('Playing', 10, m)
            check(ao_on(p) == 'failed', 'reply failed')
            f = ao_wait(p, 'failed', 5, m)
            check(f['reason'] == why, '%s: event %r' % (why, f))
            time.sleep(1)
            check(p.status()['state'] == 'Playing', 'plays without sound')
        finally:
            check(p.close() == 0, 'clean exit')


@test
def pcm_route_names():
    """Only the route enum; test options only with --pcm-test."""
    for bad in (['--pcm-lib', '/x'], ['--pcm-test-device', 'cdtest'], ['--pcm-test', '--pcm-test-device', 'a b'],
                ['--pcm-test', '--pcm-test-device', 'x/y'], ['--pcm-latency-ms', '10'], ['--pcm-ring-ms', '20000'],
                ['--smartx-gid', '-1'], ['--smartx-gid', 'mgu_alsa'], ['--pcm-start-hold-ms', '6000'], ['--pcm-gid', '5'],
                ['--pcm-fake'], ['--pcm-idle-ms', '5']):
        r = subprocess.run([ARGS.bin, '--socket', '/nonexistent/x.sock'] + bad, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
        check(r.returncode == 2, '%r must exit 2, got %d' % (bad, r.returncode))
    p = pcm_player().connect()
    try:
        check(p.cmd('audioOut', on=True, route='media_sink')['err'] == 'bad_state', 'no session')
        check(p.cmd('audioOut', on=True, route='media_sink').get('detail') == 'route', 'detail route')
        m = p.mark()
        pcm_open(p, media('fixture_h264_aac_720p.mp4'))
        for args in ({'on': True}, {'on': True, 'route': 'sink'}, {'on': True, 'route': 'plug:smartx:CarLifeMedia_CF_48_STEREO'},
                     {'on': True, 'route': ''}, {'on': True, 'route': 5}, {'on': 'yes', 'route': 'carlife'}, {'route': 'carlife'}):
            r = p.cmd('audioOut', **args)
            check(not r['ok'] and r['err'] == 'bad_request', '%r: %r' % (args, r))
        for old in ('pcmOut', 'pcmOff', 'audioCard'):
            check(p.cmd(old)['err'] == 'unknown_cmd', old)
        check(p.cmd('open', session=new_token(), audioRoute='sink')['err'] == 'bad_request', 'audioRoute enum')
        check(not [e for e in alog(p) if e['ev'] == 'open'], 'nothing opened')
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_no_audio_track():
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_h264_sd_601.mkv'))
        p.wait_state('Playing', 10, m)
        check(ao_on(p) == 'none', 'reply none')
        ao_wait(p, 'none', 5, m)
        check(not alog(p), 'nothing opened')
        m = p.mark()
        pcm_open(p, media('fixture_h264_sd_601.mkv'))
        ao_on(p)  # before Resolving is done: the event comes when the tracks are known
        ao_wait(p, 'none', 10, m)
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_mode_guards():
    """In a pcm session the cut route answers bad_state route and clock why route; a mediaplayer session has no
    audioOut and status route mediaplayer."""
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 10, m)
        for cmd, args in (('audioCut', {}), ('rebuffer', {})):
            r = p.cmd(cmd, **args)
            check(r['err'] == 'bad_state' and r.get('detail') == 'route', '%s: %r' % (cmd, r))
        r = p.cmd('clock', elapsedMs=1000, monoMs=mono_ms())
        check(r['ok'] and r['data']['applied'] is False and r['data']['why'] == 'route', 'clock %r' % r)
        st = p.status()
        check(st['route'] == 'pcm' and st['pcm']['state'] == 'off' and st['clock']['route'] == 1, 'status %r' % st['pcm'])
        check(not os.listdir(p.media) or all(not n.startswith('a-') for d in os.listdir(p.media)
                                             for n in os.listdir(os.path.join(p.media, d))), 'no audio files')
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'))
        p.wait_state('Playing', 10, m)
        st = p.status()
        check(st['route'] == 'mediaplayer' and st['pcm'] is None, 'mediaplayer status %r' % st['route'])
        r = p.cmd('audioOut', on=True, route='media_sink')
        check(r['err'] == 'bad_state' and r['detail'] == 'route', 'audioOut in a mediaplayer session %r' % r)
        audio_cut(p)
    finally:
        check(p.close() == 0, 'clean exit')


def ffprobe_secs(path):
    ffp = shutil.which('ffprobe')
    if not ffp:
        return None
    out = subprocess.run([ffp, '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path],
                         stdout=subprocess.PIPE, check=True).stdout
    return float(out.strip())


@test
def car_card():
    """carCard: the tag first, then one silent frame repeated; its length; digital silence; a new card replaces the
    old; cut to 0 bytes and removed at stop and at the orphan stop (also while a reader has it open)."""
    p = pcm_player(extra=['--orphan-ms', '1000']).connect()
    try:
        check(p.cmd('carCard', fromMs=0)['err'] == 'bad_state', 'Idle')
        tag = fixture_id3()
        m = p.mark()
        p.cmd('open', session=p.session(media('fixture_h264_aac_720p.mp4'), audio_tag=base64.b64encode(tag).decode()),
              audioRoute='pcm')
        p.wait_state('Playing', 10, m)
        check(p.cmd('carCard')['err'] == 'bad_request' and p.cmd('carCard', fromMs=-1)['err'] == 'bad_request', 'fromMs')
        r = p.cmd('carCard', fromMs=2000)
        check(r['ok'], 'carCard %r' % r)
        c = r['data']
        check(c['lenMs'] == 60000 and not c['capped'] and c['path'].endswith('/card-1.aac'), 'reply %r' % c)
        st = os.stat(c['path'])
        check(oct(st.st_mode & 0o777) == '0o644' and st.st_size == c['bytes'] + c['tagBytes'], 'file %r' % c)
        with open(c['path'], 'rb') as f:
            data = f.read()
        t, rest = id3_split(data)
        check(len(t) == c['tagBytes'] and b'TIT2' in t and b'TPE1' in t, 'the tag first')
        frames = adts_split(rest)
        check(len(frames) == 2813 and len(set(frames)) == 1 and len(frames[0]) <= 64, 'one frame x 2813: %d' % len(frames))
        secs = ffprobe_secs(c['path'])
        if secs is not None:
            print('    card: %d bytes, ffprobe %.2f s' % (st.st_size, secs))
            check(abs(secs - 60.0) < 0.2, 'ffprobe length %.2f' % secs)
        if FFMPEG:
            raw = subprocess.run([FFMPEG, '-hide_banner', '-loglevel', 'error', '-i', c['path'], '-f', 's16le', '-'],
                                 stdout=subprocess.PIPE, check=True).stdout
            check(len(raw) > 48000 * 4 * 59 and raw.count(0) == len(raw), 'digital silence')
        r2 = p.cmd('carCard', fromMs=0)['data']
        check(r2['path'].endswith('/card-2.aac') and not os.path.exists(c['path']), 'replaced')
        fh = open(r2['path'], 'rb')
        p.cmd('stop')
        check(os.fstat(fh.fileno()).st_size == 0 and not os.path.exists(r2['path']), 'cut and removed at stop')
        fh.close()
        m = p.mark()
        pcm_open(p, media('fixture_no_duration.mkv'))
        p.wait_state('Playing', 10, m)
        c = p.cmd('carCard', fromMs=1000)['data']
        check(c['lenMs'] == 3600000 and c['capped'] and c['tagBytes'] == 0, 'no duration: 60 min %r' % c)
        fh = open(c['path'], 'rb')
        p.drop()
        time.sleep(2)
        check(os.fstat(fh.fileno()).st_size == 0 and not os.path.exists(c['path']), 'cut and removed at the orphan stop')
        fh.close()
        p.events = []
        p.connect()
    finally:
        check(p.close() == 0, 'clean exit')


@test
def pcm_memory():
    """20 minutes of AC-3 read 300 s ahead through PCM: the compressed queue and the ring stay within their caps."""
    p = pcm_player().connect()
    try:
        m = p.mark()
        pcm_open(p, media('fixture_sync_ac3_20min.mkv'))
        ao_on(p)
        ao_wait(p, 'playing', 15, m)
        deadline = time.time() + 60
        while p.status()['transcode']['queued'] == 0 or p.status()['queue']['ms'] < 280000:
            check(time.time() < deadline, 'read ahead: %r' % p.status()['queue'])
            time.sleep(0.5)
        st = p.status()
        rss = p.proc_status('VmRSS')
        print('    300 s read ahead: compressed sound %d KB queued, ring %d ms ahead, RSS %d MB'
              % (st['transcode']['queuedBytes'] // 1024, st['pcm']['ringMs'], rss // 1024))
        check(st['transcode']['queuedBytes'] <= 32 << 20 and st['pcm']['ringMs'] <= 3300, 'caps %r' % st['transcode'])
        if not ARGS.sanitized:
            check(rss < 200 * 1024, 'RSS %d KB' % rss)
    finally:
        check(p.close() == 0, 'clean exit')


ASOUND_CONF = '''pcm.cdtest {
    type file
    slave.pcm { type null }
    file "%s"
    format "raw"
}
'''


def real_libasound():
    for d in ('/usr/lib/x86_64-linux-gnu', '/usr/lib', '/lib/x86_64-linux-gnu'):
        if os.path.exists(os.path.join(d, 'libasound.so.2')):
            return os.path.join(d, 'libasound.so.2')
    return None


@test
def pcm_real_alsa_lib():
    """ABI only: the real alsa-lib (not the fake) with a `type file` device: what it writes is the decoded film sound,
    8 channels (pairs copied) for media_sink and 2 for carlife."""
    lib = real_libasound()
    if not lib:
        print('    no libasound.so.2 here: skipped')
        return
    for route, ch in (('media_sink', 8), ('carlife', 2)):
        def conf(pl):
            with open(os.path.join(pl.tmp, 'asound.conf'), 'w') as f:
                f.write(ASOUND_CONF % os.path.join(pl.tmp, 'cd.raw'))
            os.mkdir(os.path.join(pl.tmp, 'smartx'))
            for name in ('smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock',
                         'smartx_CarLifeMedia_CF_48_STEREO_p.lock'):  # the locks SmartX would have
                fp = os.path.join(pl.tmp, 'smartx', name)
                open(fp, 'w').close()
                os.chmod(fp, 0o660)
        env = {}
        p = Player(extra=['--pcm-test', '--pcm-test-device', 'cdtest', '--smartx-gid', str(os.getegid())], env=env,
                   before_start=lambda pl: (conf(pl), env.update({'ALSA_CONFIG_PATH': os.path.join(pl.tmp, 'asound.conf'),
                                                                 'FAKE_ASOUND_LOCKDIR': os.path.join(pl.tmp, 'smartx')})))
        try:
            h = p.connect().wait(lambda e: e.get('ev') == 'hello', 5)
            check(h['pcm']['ok'], 'the real libasound loaded: %r' % h['pcm'])
            m = p.mark()
            pcm_open(p, media('fixture_h264_aac_720p.mp4'), autoplay=False)
            p.wait_state('Ready', 10, m)
            ao_on(p, route)
            r = ao_wait(p, 'ready', 10, m)
            check(r['device'] == 'cdtest' and r['lock']['state'] in ('ok', 'foreign'), 'ready %r' % r)
            p.cmd('play')
            time.sleep(1.5)
            p.cmd('audioOut', on=False)
            ao_wait(p, 'off', 5, m)
            with open(os.path.join(p.tmp, 'cd.raw'), 'rb') as f:
                raw = f.read()
            a = array('h')
            a.frombytes(raw[:len(raw) // (2 * ch) * 2 * ch])
            frames = len(a) // ch
            rms = (sum(x * x for x in a[0:ch * 48000:ch]) / max(1, min(frames, 48000))) ** 0.5
            same = all(a[i * ch + c] == a[i * ch + (c & 1)] for i in range(0, min(frames, 20000), 7) for c in range(ch))
            print('    %s: %d bytes, %d frames of %d channels, RMS %.0f' % (route, len(raw), frames, ch, rms))
            check(len(raw) % (2 * ch) == 0 and frames >= 24000 and rms > 1000 and same, '%s: the decoded tone' % route)
        finally:
            check(p.close() == 0, 'clean exit')


def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument('--bin')
    ap.add_argument('--media')
    ap.add_argument('--keep-cuts', default='', help='without ffmpeg: keep the cut files to be measured elsewhere')
    ap.add_argument('--measure-kept', default='', help='only measure the cuts a --keep-cuts run kept')
    ap.add_argument('-k', default='')
    ap.add_argument('--sanitized', action='store_true', help='ASan/UBSan build: skip RSS limits')
    ap.add_argument('--dns-shim', default='', help='test-only LD_PRELOAD getaddrinfo shim (fake_slow_dns)')
    ap.add_argument('--fake-msdk', default='', help='test-only FAKE MSDK + libva library (fake_msdk)')
    ap.add_argument('--fake-asound', default='', help='test-only FAKE libasound.so.2 (fake_asound)')
    ap.add_argument('--fake-asound-nosym', default='', help='the FAKE libasound without snd_pcm_delay')
    ARGS = ap.parse_args()
    if ARGS.measure_kept:
        return measure_kept(ARGS.measure_kept)
    if not ARGS.bin or not ARGS.media:
        ap.error('--bin and --media are required')
    ARGS.bin = os.path.abspath(ARGS.bin)
    for k in ('fake_asound', 'fake_asound_nosym'):
        if getattr(ARGS, k):
            setattr(ARGS, k, os.path.abspath(getattr(ARGS, k)))
    passed = failed = 0
    t_all = time.time()
    for fn in TESTS:
        if ARGS.k and ARGS.k not in fn.__name__:
            continue
        t0 = time.time()
        try:
            fn()
            passed += 1
            print('ok   %-34s %.1fs' % (fn.__name__, time.time() - t0))
        except Exception as e:  # noqa: BLE001 - report every failure kind
            failed += 1
            print('FAIL %-34s %.1fs: %s' % (fn.__name__, time.time() - t0, e))
            if not isinstance(e, Fail):
                traceback.print_exc()
        sys.stdout.flush()
    print('integration: pass %d, fail %d (%.1fs)' % (passed, failed, time.time() - t_all))
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
