import { LiveSession, VOICES, VOICE_AR } from './live.js';
import { toPcm16, pcm24ToOgg } from './media.js';

const MAX_IDLE_MS = 10 * 60 * 1000;

export class Brain {
  constructor({ key, model, logger = console } = {}) {
    this.key = key; this.model = model; this.log = logger;
    this.users = new Map();
    this.queues = new Map();
    setInterval(() => this.sweep(), 60000).unref?.();
  }

  state(jid) {
    let u = this.users.get(jid);
    if (!u) { u = { voice: 'Kore', mode: 'text', session: null, last: Date.now(), busy: false }; this.users.set(jid, u); }
    u.last = Date.now();
    return u;
  }

  session(jid) {
    const u = this.state(jid);
    if (!u.session || u.session.dead) u.session = new LiveSession({ key: this.key, model: this.model, voice: u.voice });
    return u.session;
  }

  sweep() {
    const now = Date.now();
    for (const [jid, u] of this.users) {
      if (u.session && !u.busy && now - u.last > MAX_IDLE_MS) { u.session.close(); u.session = null; }
    }
    if (this.users.size > 500) {
      const old = [...this.users.entries()].filter(([, u]) => !u.busy).sort((a, b) => a[1].last - b[1].last).slice(0, 200);
      for (const [jid] of old) this.users.delete(jid);
    }
  }

  // one turn at a time per person: a second message queues instead of cancelling the first
  ask(jid, opts) {
    const prev = this.queues.get(jid) || Promise.resolve();
    const run = prev.then(() => this._ask(jid, opts), () => this._ask(jid, opts));
    this.queues.set(jid, run.then(() => {}, () => {}));
    return run;
  }

  // returns {text, audio, heard} ; audio is ogg/opus when voice wanted
  async _ask(jid, { text, audioBuf, ext, wantVoice }) {
    const u = this.state(jid);
    const s = this.session(jid);
    let pcm = null;
    if (audioBuf && audioBuf.length) pcm = await toPcm16(audioBuf, ext || '.ogg');
    u.busy = true;
    try {
      const res = await s.turn(text ? { text } : { pcm });
      let ogg = null;
      if (wantVoice && res.audio.length) { try { ogg = await pcm24ToOgg(res.audio); } catch (e) { this.log.error?.('ogg', e.message); } }
      return { text: res.text, heard: res.heard, audio: ogg, ms: res.ms };
    } finally { u.busy = false; u.last = Date.now(); }
  }

  async setVoice(jid, name) {
    const u = this.state(jid);
    const v = name || VOICES[(VOICES.indexOf(u.voice) + 1) % VOICES.length];
    u.voice = v;
    const s = this.session(jid);
    await s.setVoice(v);
    return { voice: v, label: VOICE_AR[v] || v };
  }

  setMode(jid, mode) { this.state(jid).mode = mode; }
  getMode(jid) { return this.state(jid).mode; }
  getVoice(jid) { return this.state(jid).voice; }
  sessionFor(jid) { return this.session(jid); }
  close(jid) { const u = this.users.get(jid); if (u?.session) { u.session.close(); u.session = null; } }
}
