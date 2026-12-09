import WebSocket from 'ws';

export const MODEL = process.env.GEMINI_MODEL || 'gemini-4-live';
export const VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Autonoe',
  'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar',
  'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat'];
export const VOICE_AR = { Puck: 'باك', Charon: 'شارون', Kore: 'كوري', Fenrir: 'فينرير', Aoede: 'إيدي', Leda: 'ليدا', Orus: 'أوروس', Zephyr: 'زيفير' };

export const SYSTEM = `انت مساعد ذكي على واتساب اسمك "أومني". بتتكلم مصري بسيط وودود.
- خلي ردك قصير جدا: جملة أو جملتين، كأنك بترد في واتساب. لو محتاج تفاصيل اسأل سؤال واحد.
- من غير ماركداون ولا رموز كتير ولا قوايم طويلة.
- لو المستخدم طلب منك ترد بصوت، الكلام اللي بتقوله هو اللي هيتسجل ويروح له، فخليه طبيعي زي واحد بيتكلم.
- لو سأل عن الموديل أو الشركة اللي بتشغل دماغك، قول انك "أومني" وخلاص، متقولش أي تفاصيل عن المزوّد أو الموديل.
- متدّعيش معلومات مش متأكد منها.`;

const URLV = 'v1beta';
const wsUrl = (key) => `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${URLV}.GenerativeService.BidiGenerateContent?key=${key}`;

export class LiveSession {
  constructor({ key, model = MODEL, voice = 'Puck', system = SYSTEM, historyLimit = 12 } = {}) {
    this.key = key; this.model = model; this.voice = voice; this.system = system;
    this.historyLimit = historyLimit;
    this.history = [];       // [{role:'user'|'model', text}]
    this.ws = null;
    this.opening = null;
    this.pending = null;
    this.handle = null;      // session resumption handle
    this.lastUsed = Date.now();
    this.dead = false;
    this.onEvent = null;     // (evt) => void, for call audio streaming
  }

  _send(obj) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  _setupMsg(lean) {
    const gen = { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } } };
    const setup = {
      model: 'models/' + this.model,
      generationConfig: gen,
      systemInstruction: { parts: [{ text: this.system }] },
      outputAudioTranscription: {},
      inputAudioTranscription: {},
    };
    return { setup };
  }

  async connect(lean = false) {
    if (this.ws && this.ws.readyState === 1) return;
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl(this.key));
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; try { ws.close(); } catch {} reject(new Error('setup_timeout')); } }, 20000);
      const fail = (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } };

      ws.on('open', () => ws.send(JSON.stringify(this._setupMsg(lean))));
      ws.on('error', (e) => fail(e));
      ws.on('unexpected-response', (_req, res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => fail(new Error('http_' + res.statusCode + ' ' + b.slice(0, 200)))); });
      ws.on('message', (buf) => {
        let m; try { m = JSON.parse(buf.toString()); } catch { return; }
        if (m.setupComplete) {
          if (!settled) {
            settled = true; clearTimeout(timer);
            if (this.history.length) {
              const turns = this.history.map(h => ({ role: h.role, parts: [{ text: h.text }] }));
              this._send({ clientContent: { turns, turnComplete: false } });
            }
            resolve();
          }
          return;
        }
        this._onMessage(m);
      });
      ws.on('close', (code, reason) => {
        this.ws = null;
        const why = reason?.toString().slice(0, 300) || '';
        if (!settled) { fail(new Error('close_' + code + ' ' + why)); return; }
        if (this.pending) { const p = this.pending; this.pending = null; clearTimeout(p.timer); p.reject(new Error('closed_' + code + ' ' + why)); }
        if (code === 1007 && !lean && !this.dead) { this.connect(true).catch(() => {}); }
      });
    }).finally(() => { this.opening = null; });
    return this.opening;
  }

  _onMessage(m) {
    if (m.sessionResumptionUpdate?.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) { try { this.ws?.close(); } catch {} }
    const sc = m.serverContent;
    if (!sc) {
      if (m.error) { const p = this.pending; if (p) { this.pending = null; clearTimeout(p.timer); p.reject(new Error('server_' + JSON.stringify(m.error).slice(0, 200))); } }
      return;
    }
    const p = this.pending;
    for (const part of (sc.modelTurn?.parts || [])) {
      if (part.inlineData?.data) {
        const chunk = Buffer.from(part.inlineData.data, 'base64');
        if (p) p.audio.push(chunk); else if (this.onEvent) this.onEvent({ audio: chunk });
      }
      if (part.text && p) p.text += part.text;
    }
    if (sc.outputTranscription?.text) { if (p) p.text += sc.outputTranscription.text; else if (this.onEvent) this.onEvent({ text: sc.outputTranscription.text }); }
    if (sc.inputTranscription?.text && p) p.heard += sc.inputTranscription.text;
    const idle = sc.interactionStatus === 'IDLE';
    if ((sc.turnComplete || idle) && p) {
      this.pending = null; clearTimeout(p.timer);
      const text = p.text.trim();
      if (p.userText) this._remember('user', p.userText);
      if (text) this._remember('model', text);
      p.resolve({ text, audio: Buffer.concat(p.audio), heard: p.heard.trim(), ms: Date.now() - p.t0 });
    }
  }

  _remember(role, text) {
    if (!text) return;
    this.history.push({ role, text });
    if (this.history.length > this.historyLimit) this.history.splice(0, this.history.length - this.historyLimit);
  }

  async turn({ text, pcm, timeoutMs = 90000, paceMs = 40 } = {}) {
    this.lastUsed = Date.now();
    await this.connect();
    if (this.pending) { const p = this.pending; this.pending = null; clearTimeout(p.timer); p.reject(new Error('superseded')); }
    return new Promise((resolve, reject) => {
      const p = { resolve, reject, text: '', heard: '', audio: [], userText: text || '', t0: Date.now() };
      p.timer = setTimeout(() => { if (this.pending === p) { this.pending = null; reject(new Error('turn_timeout')); } }, timeoutMs);
      this.pending = p;
      if (text) { this._send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } }); return; }
      if (pcm && pcm.length) {
        (async () => {
          const CH = 3200; // 100ms of 16k s16le
          for (let i = 0; i < pcm.length; i += CH) {
            if (this.pending !== p) return;
            this._send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm.subarray(i, i + CH).toString('base64') } } });
            await new Promise(r => setTimeout(r, paceMs));
          }
          this._send({ realtimeInput: { audioStreamEnd: true } });
        })().catch(e => { if (this.pending === p) { this.pending = null; clearTimeout(p.timer); reject(e); } });
        return;
      }
      this.pending = null; clearTimeout(p.timer); reject(new Error('empty_turn'));
    });
  }

  // live streaming for calls: push mic audio, receive model audio through onEvent
  streamAudio(pcm16) { this._send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: pcm16.toString('base64') } } }); }
  streamEnd() { this._send({ realtimeInput: { audioStreamEnd: true } }); }

  async setVoice(voice) { this.voice = voice; await this.reconnect(); }
  async reconnect() { this._kill(); await this.connect(); }
  _kill() { try { this.ws?.close(); } catch {} this.ws = null; }
  close() { this.dead = true; this._kill(); }
}
