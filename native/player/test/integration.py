#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Integration tests for cinedrive-playerd (PoC). Runs inside Docker (see run_docker.sh).

Drives the real binary over its control socket, reads the MGVF frame file and the ADTS audio
files it writes, serves clips over a local HTTP/1.1 Range server (loopback, started here), and
checks process RSS and open file descriptors through /proc. Python 3 stdlib only.

    python3 -I integration.py --bin build/cinedrive-playerd --media /tmp/cd-media [-k NAME]
"""
import argparse
import http.server
import json
import os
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
               '--media-dir', self.media]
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
                with self.cv:
                    self.events.append(ev)
                    self.cv.notify_all()

    def ctl_conn(self):
        if self.ctl is None or self.ctl.closed:
            self.ctl = JsonConn(self.ctl_path)
            self.ctl.hello()
        return self.ctl

    def session(self, url, auth=None, ttl_ms=None):
        """Core's half: session.open on player-ctl.sock. Returns the token."""
        tok = new_token()
        args = {'session': tok, 'url': url, 'title': 'FIXTURE title'}
        if auth is not None:
            args['auth'] = auth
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
                        {k: v for k, v in e.items() if k != '_t'} for e in self.events[-6:]]))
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


def adts_frames(path):
    """Parses an ADTS file; returns (frames, sample_rate_index, channels). Fails on bad sync."""
    with open(path, 'rb') as f:
        data = f.read()
    i = frames = 0
    sfi = ch = None
    while i + 7 <= len(data):
        check(data[i] == 0xFF and (data[i + 1] & 0xF6) == 0xF0, 'ADTS sync lost at byte %d' % i)
        sfi = (data[i + 2] >> 2) & 0xF
        ch = ((data[i + 2] & 1) << 2) | (data[i + 3] >> 6)
        flen = ((data[i + 3] & 3) << 11) | (data[i + 4] << 3) | (data[i + 5] >> 5)
        check(flen >= 7, 'bad ADTS frame length')
        i += flen
        frames += 1
    check(i == len(data), 'ADTS file ends inside a frame')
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
                chunk = f.read(min(65536, left))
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


def start_server(files, need_auth=None, drop_after=None, down_for=0, cap=None, hdr_delay=None, rate=None):
    srv = RangeServer(('127.0.0.1', 0), RangeHandler)
    srv.cap = cap
    srv.hdr_delay = hdr_delay  # fn(offset) -> seconds before the header, None = never
    srv.held = 0
    srv.stopping = False
    srv.rate = rate
    srv.files = files
    srv.requests = []
    srv.need_auth = need_auth
    srv.drop_after = drop_after
    srv.dropped = False
    srv.down_for = down_for
    srv.down_until = 0
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, 'http://127.0.0.1:%d' % srv.server_address[1]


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
        check(hello['proto'] == 1 and 'sw' in hello['caps'], 'hello event %r' % hello)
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
        check(p.cmd('open', session=tok, audioRoute='pcm')['err'] == 'not_implemented', 'pcm route')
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
    afile = p.wait(lambda e: e.get('ev') == 'audioFile', 10, 'audioFile', m)
    # MP4 AAC has encoder priming (edit list): the first packet may start a few ms before 0.
    check(-100 < afile['startMs'] <= 0 and os.path.dirname(os.path.dirname(afile['path'])) == p.media, 'audioFile %r' % afile)
    check(oct(os.stat(afile['path']).st_mode & 0o777) == '0o644', 'audio file mode 0644')
    check(oct(os.stat(os.path.dirname(afile['path'])).st_mode & 0o777) == '0o711', 'session dir mode 0711')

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
    af = p.wait(lambda e: e.get('ev') == 'audioFile', 5, 'new audio file after seek', m)
    check(4000 <= af['startMs'] <= 5000, 'audio restarts at the seek point: %r' % af['startMs'])

    # relative seek and play to the end
    m = p.mark()
    p.cmd('seek', deltaMs=2000)
    p.wait_state('Paused', 10, m)
    check(abs(p.status()['posMs'] - 7000 - vstart) <= 40, 'relative seek')
    m = p.mark()
    p.cmd('play')
    p.wait_state('Ended', 10, m)
    fin = p.wait(lambda e: e.get('ev') == 'audioAppend' and e.get('final'), 5, 'final audioAppend', m_seek)
    check(fin['untilMs'] >= 9900, 'audio until the end %r' % fin)
    st = p.status()
    check(st['frames']['shown'] > 50 and st['frames']['dropped'] < 10, 'frames %r' % st['frames'])
    check(p.cmd('play')['err'] == 'bad_state', 'play in Ended is bad_state')
    # files and frames of this session
    files = [os.path.join(os.path.dirname(af['path']), n) for n in os.listdir(os.path.dirname(af['path']))]
    total = 0
    for fp in files:
        n, sfi, ch = adts_frames(fp)
        check(sfi == 3 and ch == 2, 'ADTS 48 kHz stereo')
        total += n
    print('    ADTS frames after the last seek: %d (%.2f s of audio)' % (total, total * 1024 / 48000.0))
    check(abs(total * 1024 / 48000.0 - 3.0) < 0.3, 'audio after the last seek (7 s) covers the last ~3 s')
    check(len(files) == 1, 'older audio files were deleted at the seek: %r' % files)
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
    p = Player(extra=['--audio-chunk-ms', '3000', '--buffer-ms', '2000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mkv'))
        p.cmd('video', on=True)
        p.wait_state('Playing', 10, m)
        p.wait_state('Ended', 15, m)
        files = [e for e in p.events[m:] if e.get('ev') == 'audioFile']
        starts = [f['startMs'] for f in files]
        print('    audio files start at %r' % starts)
        check(len(files) >= 3, 'rotation makes several files')
        check(all(abs(s - 3000 * i) < 100 for i, s in enumerate(starts)), 'files start every ~3 s')
        ids = [f['fileId'] for f in files]
        check(ids == sorted(ids) and len(set(ids)) == len(ids), 'file ids increase')
        closed = [e for e in p.events[m:] if e.get('ev') == 'audioAppend' and e.get('closed')]
        check(len(closed) == len(files), 'every file is closed once')
        total = sum(adts_frames(f['path'])[0] for f in files if os.path.exists(f['path']))
        present = [f for f in files if os.path.exists(f['path'])]
        print('    %d of %d files still present (deletion behind the position: audio_files_deleted_behind_position)'
              % (len(present), len(files)))
        check(total > 0, 'ADTS files are valid')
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
                                   ('fixture_h264_ac3.mkv', 'unsupported_audio_codec', 'ac3')):
            m = p.mark()
            p.open(media(name))
            info = p.wait(lambda e: e.get('ev') == 'info', 10, 'info', m)
            err = p.wait(lambda e: e.get('ev') == 'error', 10, 'error', m)
            check(err['code'] == code and err['detail'] == detail and err['retriable'] is False, '%s -> %r' % (name, err))
            check(info['seq'] < err['seq'], 'info comes before the error')
            p.wait_state('Error', 5, m)
            check(not any(e.get('ev') == 'audioFile' for e in p.events[m:]), 'no audio before the refusal')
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
    p = Player(extra=['--net-retry-ms', '20000']).connect()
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
    p = Player(extra=['--net-retry-ms', '20000']).connect()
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
    for extra, cap in (([], 16 * 1048576), (['--vq-max-bytes', str(4 * 1048576)], 4 * 1048576)):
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
            check(q['ms'] <= 6000 + 200, 'queue ms %r' % q['ms'])
            m = p.mark()
            p.cmd('play')
            time.sleep(4)
            hwm = p.proc_status('VmHWM') / 1024.0
            st = p.status()
            print('    file %.0f MiB, vq cap %d MiB: queue %.1f MiB / %d ms, peak RSS %.1f MiB, shown %d'
                  % (size_mb, cap // 1048576, st['queue']['bytes'] / 1048576.0, st['queue']['ms'], hwm, st['frames']['shown']))
            check(st['queue']['bytes'] <= cap + 2 * 1048576, 'queue stays capped while playing')
            if ARGS.sanitized:
                print('    (ASan build: RSS bounds not checked, queue caps still checked)')
                continue
            check(hwm < 160, 'peak RSS %.1f MiB under the 160 MiB target (PLAYER_RESEARCH §5.4)' % hwm)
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
        p.cmd('clock', elapsedMs=pos + 1000, monoMs=mono)
        after = p.status()['posMs']
        check(900 <= after - pos <= 1200, 'clock re-anchored by +1 s: %d -> %d' % (pos, after))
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
        check(not any(e.get('ev') == 'audioFile' for e in evs), 'audio is not restarted by the video resync')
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
        p.cmd('clock', elapsedMs=12500, monoMs=mono_ms())
        deadline = time.time() + 10
        while time.time() < deadline:  # the jump may underrun once: wait until playing again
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
    p = Player(extra=['--audio-chunk-ms', '3000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_20s_gop10s.mp4'))
        p.wait_state('Playing', 15, m)
        p.wait(lambda e: e.get('ev') == 'audioAppend' and e.get('closed'), 10, 'first file closed', m)
        p.cmd('clock', elapsedMs=15000, monoMs=mono_ms())  # jump the clock: files fall behind
        time.sleep(1.5)
        pos = p.status()['posMs']
        files = {e['fileId']: e for e in p.events[m:] if e.get('ev') == 'audioFile'}
        until = {}
        for e in p.events[m:]:
            if e.get('ev') == 'audioAppend' and e.get('closed'):
                until[e['fileId']] = e['untilMs']
        gone = [i for i in files if i in until and until[i] + 10000 < pos - 300]
        kept = [i for i in files if i not in until or until[i] + 10000 > pos + 300]
        print('    position %d ms: files ending before %d ms %r, later %r' % (pos, pos - 10000, gone, kept))
        check(gone and kept, 'both kinds of files exist: gone %r kept %r' % (gone, kept))
        check(all(not os.path.exists(files[i]['path']) for i in gone), 'files ending > 10 s behind are deleted')
        check(all(os.path.exists(files[i]['path']) for i in kept), 'files within 10 s / ahead are kept')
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
    p = Player(extra=['--audio-chunk-ms', '1000']).connect()
    try:
        m = p.mark()
        p.open(media('fixture_h264_aac_720p.mp4'), autoplay=False)
        p.wait_state('Ready', 15, m)
        af = p.wait(lambda e: e.get('ev') == 'audioFile', 5, 'audioFile', m)
        sdir = os.path.dirname(af['path'])
        os.rename(sdir, sdir + '.gone')  # the session dir vanished (tmpfs gone...): new files cannot be made
        p.cmd('play')
        err = p.wait(lambda e: e.get('ev') == 'error', 15, 'error', m)
        check(err['code'] == 'internal' and err['detail'] in ('audio_file', 'audio_write'), 'audio failure surfaces: %r' % err)
        p.wait_state('Error', 5, m)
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
        info, shown, st = play_through(p, 'fixture_h264_aac_720p.ts')
        check(info['container'] == 'mpegts' and info['video']['codec'] == 'h264', 'TS info %r' % info)
        check(info['audio'] and info['audio'][0]['codec'] == 'aac', 'TS audio %r' % info['audio'])
        check(shown >= 250, 'TS frames shown: %d' % shown)
        check(st['decoder'] == 'sw' and st['flags']['degraded'] is False,
              'software-only machine is not "degraded": %r %r' % (st['decoder'], st['flags']))
        afs = [e for e in p.events if e.get('ev') == 'audioFile']
        check(afs, 'TS audio files written')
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
        check([e for e in p.events[m:] if e.get('ev') == 'audioAppend'], 'audio files keep growing')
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
        af = p.wait(lambda e: e.get('ev') == 'audioFile', 5, 'audioFile', m)
        pos = p.status()['posMs']
        # MediaPlayer reports the time inside the file: media = startMs + elapsed
        r = p.cmd('clock', elapsedMs=pos + 1500 - af['startMs'], monoMs=mono_ms(), fileId=af['fileId'])
        check(r['ok'] and r['data']['applied'] is True, 'clock with fileId applied %r' % r)
        after = p.status()['posMs']
        check(1300 <= after - pos <= 1700, 'file-relative clock re-anchored: %d -> %d' % (pos, after))
        r = p.cmd('clock', elapsedMs=0, monoMs=mono_ms(), fileId=af['fileId'] + 999)
        check(r['data']['applied'] is False and abs(p.status()['posMs'] - after) < 300, 'unknown fileId ignored')
        check(p.cmd('clock', elapsedMs=0, monoMs=mono_ms(), fileId=-1)['err'] == 'bad_request', 'fileId range')
        # monoMs must be CLOCK_MONOTONIC at the tick: another clock (Date.now()) or a tick stuck in a
        # queue must not move the master clock
        pos = p.status()['posMs']
        for mono, what in ((int(time.time() * 1000), 'Date.now()-style monoMs'),
                           (mono_ms() + 5000, 'tick from the future'),
                           (mono_ms() - 5000, 'tick 5 s old'),
                           (0, 'monoMs 0')):
            r = p.cmd('clock', elapsedMs=pos + 1500 - af['startMs'], monoMs=mono, fileId=af['fileId'])
            check(r['ok'] and r['data']['applied'] is False, '%s ignored: %r' % (what, r))
        check(abs(p.status()['posMs'] - pos) < 300, 'bad monoMs left the clock alone')
        r = p.cmd('clock', elapsedMs=p.status()['posMs'] - af['startMs'], monoMs=mono_ms() - 1500, fileId=af['fileId'])
        check(r['data']['applied'] is True, 'a 1.5 s old tick is still used: %r' % r)
        st = p.status()
        check(st['clock']['applied'] >= 1 and st['clock']['ignored'] >= 1, 'clock counters %r' % st['clock'])
        check(st['audioPlayer'] is None, 'no MediaPlayer state yet')
        check(p.cmd('audioPlayer', state='playing')['ok'], 'audioPlayer playing')
        check(p.status()['audioPlayer'] == 'playing', 'recorded')
        check(p.cmd('audioPlayer', state='weird')['err'] == 'bad_request', 'audioPlayer state checked')
    finally:
        check(p.close() == 0, 'clean exit')


def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument('--bin', required=True)
    ap.add_argument('--media', required=True)
    ap.add_argument('-k', default='')
    ap.add_argument('--sanitized', action='store_true', help='ASan/UBSan build: skip RSS limits')
    ap.add_argument('--dns-shim', default='', help='test-only LD_PRELOAD getaddrinfo shim (fake_slow_dns)')
    ap.add_argument('--fake-msdk', default='', help='test-only FAKE MSDK + libva library (fake_msdk)')
    ARGS = ap.parse_args()
    ARGS.bin = os.path.abspath(ARGS.bin)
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
