import http from 'http';
import pino from 'pino';
import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import QRCode from 'qrcode';
import makeWASocket, { DisconnectReason, initAuthCreds, BufferJSON, proto, fetchLatestBaileysVersion, useMultiFileAuthState, Browsers, downloadMediaMessage } from '@whiskeysockets/baileys';

const { SUPABASE_URL, SUPABASE_KEY, GEMINI_API_KEY, PAIR_PHONE, ADMIN_TOKEN } = process.env;
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'warn' });
const SYSTEM = 'انت مساعد ذكاء اصطناعي ودود على واتساب. رد بالعامية المصرية بشكل مختصر ومفيد وواضح. لو المستخدم كلمك بلغة تانية رد بلغته.';

// ---- session storage in Supabase (table wa_auth: key text primary key, value text)
const sb = (path, opt = {}) => fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...opt, headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', ...(opt.headers || {}) } });
async function dbGet(k) { const r = await sb(`wa_auth?key=eq.${encodeURIComponent(k)}&select=value`); const j = await r.json(); return j[0] ? JSON.parse(j[0].value, BufferJSON.reviver) : null; }
async function dbSet(k, v) { await sb('wa_auth', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ key: k, value: JSON.stringify(v, BufferJSON.replacer) }) }); }
async function dbDel(k) { await sb(`wa_auth?key=eq.${encodeURIComponent(k)}`, { method: 'DELETE' }); }
async function useDbAuth() {
  const creds = (await dbGet('creds')) || initAuthCreds();
  return { state: { creds, keys: {
    get: async (type, ids) => { const d = {}; await Promise.all(ids.map(async id => { let v = await dbGet(`${type}-${id}`); if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v); d[id] = v; })); return d; },
    set: async data => { const t = []; for (const c in data) for (const id in data[c]) { const v = data[c][id]; t.push(v ? dbSet(`${c}-${id}`, v) : dbDel(`${c}-${id}`)); } await Promise.all(t); } } },
    saveCreds: () => dbSet('creds', creds) };
}

// ---- Gemini (with model fallback: free-tier quota is per model)
const CHAT_MODELS = (process.env.CHAT_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash,gemini-3.7-flash,gemini-2.5-flash').split(',');
const SITE_MODELS = (process.env.SITE_MODELS || 'gemini-3.8-flash,gemini-3.7-flash,gemini-3.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite').split(',');
async function gen(models, body) {
  let last = 'no model';
  for (const m of models) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY }, body: JSON.stringify(body) });
      const j = await r.json();
      const t = (j?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
      if (t) return t;
      last = `${m}: ${j?.error?.message || r.status}`.slice(0, 200);
      console.error('gemini fail', last);
    } catch (e) { last = `${m}: ${e.message}`; console.error('gemini err', last); }
  }
  throw new Error(last);
}
const hist = new Map();
async function ask(jid, text, voice) {
  const h = hist.get(jid) || []; h.push({ role: 'user', parts: [{ text }] });
  const sys = SYSTEM + (voice ? ' الرد هيتحول لرسالة صوتية، فخليه قصير (جملتين تلاتة) وبدون رموز أو قوائم أو روابط.' : '');
  const out = await gen(CHAT_MODELS, { systemInstruction: { parts: [{ text: sys }] }, contents: h.slice(-20) });
  h.push({ role: 'model', parts: [{ text: out }] }); hist.set(jid, h.slice(-20));
  return out;
}
async function transcribe(buf, mime) {
  if (process.env.GROQ_API_KEY) {
    try {
      const fd = new FormData();
      fd.append('file', new Blob([buf], { type: mime || 'audio/ogg' }), 'voice.ogg');
      fd.append('model', process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo');
      fd.append('response_format', 'text');
      const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY }, body: fd });
      const t = (await r.text()).trim();
      if (r.ok && t) return t;
      console.error('groq stt fail', r.status, t.slice(0, 150));
    } catch (e) { console.error('groq stt err', e.message); }
  }
  return gen(CHAT_MODELS, { contents: [{ parts: [{ text: 'اكتب نص الكلام في المقطع الصوتي حرفيا بنفس اللغة واللهجة، بدون أي إضافة أو شرح. لو مفيش كلام اكتب: [فاضي]' }, { inline_data: { mime_type: mime || 'audio/ogg', data: buf.toString('base64') } }] }] });
}

// ---- Voice reply: Edge neural TTS (free) -> ogg/opus voice note
const TTS_VOICE = process.env.TTS_VOICE || 'ar-EG-SalmaNeural';
async function speak(text) {
  const clean = text.replace(/[*_#`>~\[\]()]/g, ' ').replace(/https?:\/\/\S+/g, '').slice(0, 900);
  const tts = new MsEdgeTTS();
  await tts.setMetadata(TTS_VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const r = tts.toStream(clean); const ch = [];
  for await (const c of (r.audioStream || r)) ch.push(c);
  const mp3 = Buffer.concat(ch);
  if (mp3.length < 500) throw new Error('tts empty');
  return new Promise((res, rej) => {
    const p = spawn(ffmpegPath, ['-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-f', 'ogg', 'pipe:1']);
    const out = []; p.stdout.on('data', d => out.push(d)); p.on('error', rej);
    p.on('close', c => c === 0 ? res(Buffer.concat(out)) : rej(new Error('ffmpeg ' + c)));
    p.stdin.on('error', () => {}); p.stdin.end(mp3);
  });
}

// ---- Site builder: Gemini writes HTML, deed.page publishes it (free, no key)
const SITE_RE = /^\s*(\/site|\/موقع|اعمل(?:لي|ي)?\s+(?:لي\s+)?موقع|اعمل\s+موقع|انشئ\s+موقع|أنشئ\s+موقع|make a site|build a site|create a site)\s*[:،-]?\s*(.*)$/is;
const SITE_PROMPT = (d) => `You are a web page generator. Write ONE complete, self-contained HTML5 file.
Rules: Reply with the HTML only, no markdown fences. Inline CSS in <style>. No external fonts, images, scripts or CDNs. Responsive, mobile first, readable contrast, semantic markup. Match the user's language; if Arabic set lang="ar" dir="rtl". Real useful placeholder copy, no lorem ipsum. Accessible.
User request:
${d}`;
async function buildSite(desc) {
  let html = await gen(SITE_MODELS, { contents: [{ parts: [{ text: SITE_PROMPT(desc) }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 8192 } });
  html = html.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
  if (!/<html/i.test(html)) throw new Error('gemini: no html');
  const slug = 'site-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
  const p = await fetch(`https://deed.page/v1/sites?slug=${slug}&ref=instinct-bot`, { method: 'PUT', headers: { 'X-Client': 'Instinct-SiteBot/1.0', 'Content-Type': 'text/html; charset=utf-8' }, body: html });
  const d = await p.json().catch(() => ({}));
  if (!(p.status === 200 || p.status === 201) || !d.url) throw new Error('publish failed ' + p.status);
  return d.url;
}

// ---- WhatsApp
let curSock = null, lastQR = null, status = 'starting', pairCode = null;
async function start() {
  const { state, saveCreds } = SUPABASE_URL ? await useDbAuth() : await useMultiFileAuthState('./auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger, printQRInTerminal: false, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false });
  curSock = sock;
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) { lastQR = qr; status = 'waiting_for_scan';
      if (PAIR_PHONE && !state.creds.registered && !pairCode) { try { pairCode = await sock.requestPairingCode(PAIR_PHONE); status = 'waiting_for_pair_code'; } catch (e) { console.error('pair', e.message); } } }
    if (connection === 'open') { status = 'connected'; lastQR = null; pairCode = null; console.log('connected'); }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode; status = 'closed:' + code;
      if (code === DisconnectReason.loggedOut) { if (SUPABASE_URL) await dbDel('creds'); else (await import('fs')).rmSync('./auth', { recursive: true, force: true }); console.log('logged out'); }
      setTimeout(start, 3000);
    }
  });
  const flows = new Map(); // jid -> { step, data }
  const QS = ['اسم الموقع أو النشاط إيه؟', 'عايز الشكل والألوان إزاي؟ (مثلا: عصري، غامق، ألوان هادية)', 'إيه المحتوى والأقسام اللي عايزها؟ (مثلا: من نحن، الخدمات، تواصل معنا)'];
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      const jid = m.key.remoteJid;
      if (m.key.fromMe || !m.message || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;
      const say = (text, v) => sock.sendMessage(jid, { text }, { quoted: m });
      let text = m.message.conversation || m.message.extendedTextMessage?.text;
      let voice = false;
      try {
        if (!text && m.message.audioMessage) {
          voice = true;
          await sock.sendPresenceUpdate('recording', jid);
          const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
          text = await transcribe(buf, (m.message.audioMessage.mimetype || 'audio/ogg').split(';')[0]);
          if (!text || text.includes('[فاضي]')) { await say('مسمعتش كلام واضح في الرسالة، ابعتها تاني.'); continue; }
        }
        if (!text) continue;
        const reply = async (t) => {
          if (voice) { try { const ogg = await speak(t); await sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: m }); return; } catch (e) { console.error('tts', e.message); } }
          await say(t);
        };
        // site dialogue
        const fl = flows.get(jid);
        if (fl && /^(الغاء|إلغاء|الغي|cancel)$/i.test(text.trim())) { flows.delete(jid); await reply('تمام، لغيت إنشاء الموقع.'); continue; }
        const sm = !fl && text.match(SITE_RE);
        if (sm || fl) {
          let f = fl;
          if (!f) { f = { step: 0, data: [], intro: (sm[2] || '').trim() }; flows.set(jid, f); await reply('حلو! هسألك كام سؤال سريع قبل ما أبني الموقع (ممكن تقول "تخطي" لأي سؤال، أو "الغاء").\n' + QS[0]); continue; }
          f.data.push(/^(تخطي|skip)$/i.test(text.trim()) ? '' : text.trim()); f.step++;
          if (f.step < QS.length) { await reply(QS[f.step]); continue; }
          flows.delete(jid);
          await reply('تمام، بعمل الموقع دلوقتي، ثواني...');
          const desc = `${f.intro ? 'الفكرة: ' + f.intro + '\n' : ''}اسم الموقع/النشاط: ${f.data[0] || 'اختار اسم مناسب'}\nالشكل والألوان: ${f.data[1] || 'اختار شكل عصري'}\nالمحتوى والأقسام: ${f.data[2] || 'اختار أقسام مناسبة'}`;
          const url = await buildSite(desc);
          await say('الموقع جاهز: ' + url);
          continue;
        }
        await sock.sendPresenceUpdate(voice ? 'recording' : 'composing', jid);
        await reply(await ask(jid, text, voice));
      } catch (e) { console.error('handler', e.message); try { await say('معلش حصلت مشكلة، جرب تاني.'); } catch {} }
    }
  });
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/pair' && u.searchParams.get('t') === ADMIN_TOKEN) {
    try { const ph = (u.searchParams.get('phone') || '').replace(/\D/g, ''); if (!curSock || curSock.authState.creds.registered) throw new Error('not in pairing state: ' + status); res.end(await curSock.requestPairingCode(ph)); }
    catch (e) { res.statusCode = 500; res.end('error: ' + e.message); }
    return; }
  if (u.pathname === '/qr' && u.searchParams.get('t') === ADMIN_TOKEN) {
    if (!lastQR) { res.end(`status: ${status}${pairCode ? ' pair code: ' + pairCode : ''}`); return; }
    res.setHeader('Content-Type', 'image/png'); res.end(await QRCode.toBuffer(lastQR, { scale: 8 })); return; }
  res.end('ok ' + status);
}).listen(PORT);
start();
