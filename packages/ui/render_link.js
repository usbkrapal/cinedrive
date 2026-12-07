// SPDX-License-Identifier: MIT
'use strict';
// The app's connection to mgu-render: the kit's RenderClient (kit/runtime/renderd.js, MIT, shipped in
// the app by the kit build at the kit pin, ADR-0002/ADR-0010) extended with what the retained scene
// needs and the kit client lacks (docs/adr/0011-ui-runtime-and-renderer-link.md):
//   - our own glyph atlases (ATLAS with our ids) and native pictures (IMAGE 10 / DROP_IMAGE 11),
//     tracked per connection: the renderer drops them on a new connection or a new size;
//   - the app area from X_READY (the kit reads only its caps word);
//   - FPS (12); 'renderError' when the renderer answers ERROR (103);
//   - VIDEO (13) / DROP_VIDEO (14), sent again after every PLACE (a new size drops the videos, PROTOCOL.md
//     "Video"); op 19 itself is a draw op (op_writer.video).
// packages/ code must not require the kit (ADR-0010), so apps/cinedrive/main.js passes the class in.
// Kit internals used (pinned kit 9b5e9cf): the methods _write, _reset, _data (checked on the class) and
// the fields ready, native, placement, visible, waiting (checked on each new instance); touch is read by
// UiHost only through the 'touch' event.
const proto = require('./render_proto');

/**
 * @param {Function} RenderClient the kit's class (require('./kit/renderd').RenderClient)
 * @returns {Function} RenderLink class: new RenderLink(appId, log, opts)
 */
const INSTANCE_FIELDS = ['ready', 'native', 'placement', 'visible', 'waiting'];

function createRenderLinkClass(RenderClient) {
    if (typeof RenderClient !== 'function') throw new Error('createRenderLinkClass: RenderClient class required');
    ['_write', '_reset', '_data', '_sendPlace', 'frame', 'place', 'show', 'claim', 'grab', 'connect'].forEach(m => {
        if (typeof RenderClient.prototype[m] !== 'function') throw new Error('kit RenderClient lacks ' + m + ' (kit pin changed? see ADR-0011)');
    });
    class RenderLink extends RenderClient {
        constructor(appId, log, opts) {
            super(appId, log, Object.assign({}, opts || {}, { native: true }));
            INSTANCE_FIELDS.forEach(f => {
                if (!(f in this)) throw new Error('kit RenderClient instance lacks ' + f + ' (kit pin changed? see ADR-0011)');
            });
            this.uploaded = { atlas: new Set(), image: new Set() };
            /** X_READY of this connection (null: an older renderer, upstream dialect) */
            this.xready = null;
            this._scan = { buf: null, broken: false };
            this.counters = { atlasBytes: 0, imageBytes: 0, frames: 0, drops: 0, videos: 0 };
            /** @type {Map<number, string>} video id -> /dev/shm path, re-sent after every PLACE */
            this.videos = new Map();
        }
        _sendPlace() {
            super._sendPlace();
            if (!this.videos || !this.native) return;
            this.videos.forEach((p, id) => this._writeVideo(id, p));
        }
        _writeVideo(id, devPath) {
            try { this._write(proto.encodeVideo(id, devPath)); this.counters.videos++; } catch (e) { this.log.warn('renderd: VIDEO ' + id + ': ' + e.message); }
        }
        /** Names video id's frame file (kept and re-sent after PLACE). @returns {boolean} sent now */
        setVideo(id, devPath) {
            proto.encodeVideo(id, devPath);                 // throws on a bad path before it is kept
            if (this.videos.get(id) === devPath && this.ready) return true;
            this.videos.set(id, devPath);
            if (!this.ready || !this.native || !this.placement) return false;
            this._writeVideo(id, devPath);
            return true;
        }
        hasVideo(id) { return this.videos.has(id); }
        dropVideo(id) {
            if (!this.videos.delete(id)) return false;
            if (this.ready && this.native) this._write(proto.encodeDropVideo(id));
            return true;
        }
        _reset() {
            super._reset();
            if (!this.uploaded) return;               // (called by the base constructor path before ours ran)
            this.uploaded.atlas.clear();
            this.uploaded.image.clear();
            if (!this.ready) { this._scan.buf = null; this._scan.broken = false; this.xready = null; }   // a new connection starts
        }
        _data(d) {
            try {
                proto.parse(this._scan, d).forEach(m => {
                    if (m.type === proto.T.X_READY) this.xready = proto.decodeXReady(m.payload);
                    else if (m.type === proto.T.ERROR) this.emit('renderError');       // the kit client only logs it
                });
            } catch (e) { this.log.warn('renderd: X_READY scan: ' + e.message); }   // (state.broken: no more scanning on this connection)
            return super._data(d);
        }
        hasAtlas(id) { return this.uploaded.atlas.has(id); }
        sendAtlas(id, w, h, alpha) {
            if (!this.ready) return false;
            this._write(proto.encodeAtlas(id, w, h, alpha));
            this.uploaded.atlas.add(id);
            this.counters.atlasBytes += alpha.length;
            return true;
        }
        hasImage(id) { return this.uploaded.image.has(id); }
        sendImage(id, w, h, rgba) {
            if (!this.ready || !this.native) return false;
            this._write(proto.encodeImage(id, w, h, rgba));
            this.uploaded.image.add(id);
            this.counters.imageBytes += rgba.length;
            return true;
        }
        dropImage(id) {
            if (!this.uploaded.image.delete(id) || !this.ready) return false;
            this._write(proto.encodeDropImage(id));
            this.counters.drops++;
            return true;
        }
        setFps(n) { if (this.ready && this.native) this._write(proto.encodeFps(n)); }
        /** Sends draw-op words as a FRAME (resources must be uploaded first: UiHost does). */
        sendFrame(words) {
            const ok = this.frame({ words: () => words });
            if (ok !== false) this.counters.frames++;
            return ok;
        }
    }
    return RenderLink;
}

module.exports = { createRenderLinkClass: createRenderLinkClass };
