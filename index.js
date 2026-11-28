import http from 'http';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, { DisconnectReason, initAuthCreds, BufferJSON, proto, fetchLatestBaileysVersion, useMultiFileAuthState, Browsers } from '@whiskeysockets/baileys';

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

// ---- Gemini
const hist = new Map();
async function ask(jid, text) {
  const h = hist.get(jid) || []; h.push({ role: 'user', parts: [{ text }] });
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents: h.slice(-20) }) });
  const j = await r.json();
  const out = j?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || 'معلش حصلت مشكلة، جرب تاني.';
  h.push({ role: 'model', parts: [{ text: out }] }); hist.set(jid, h.slice(-20));
  return out;
}


// ---- Site builder: Gemini writes HTML, deed.page publishes it (free, no key)
const SITE_RE = /^\s*(\/site|\/موقع|اعمل(?:لي|ي)?\s+(?:لي\s+)?موقع|اعمل\s+موقع|انشئ\s+موقع|أنشئ\s+موقع|make a site|build a site|create a site)\s*[:،-]?\s*(.*)$/is;
const SITE_PROMPT = (d) => `You are a web page generator. Write ONE complete, self-contained HTML5 file.
Rules: Reply with the HTML only, no markdown fences. Inline CSS in <style>. No external fonts, images, scripts or CDNs. Responsive, mobile first, readable contrast, semantic markup. Match the user's language; if Arabic set lang="ar" dir="rtl". Real useful placeholder copy, no lorem ipsum. Accessible.
User request:
${d}`;
async function buildSite(desc) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.SITE_MODEL || 'gemini-2.5-flash'}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: SITE_PROMPT(desc) }] }], generationConfig: { temperature: 0.7, maxOutputTokens: 8192 } }) });
  const j = await r.json();
  let html = (j?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
  html = html.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```$/, '').trim();
  if (!/<html/i.test(html)) throw new Error('gemini: no html (' + (j?.error?.message || r.status) + ')');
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
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      if (m.key.fromMe || !m.message || m.key.remoteJid.endsWith('@g.us') || m.key.remoteJid === 'status@broadcast') continue;
      const text = m.message.conversation || m.message.extendedTextMessage?.text;
      if (!text) continue;
      const sm = text.match(SITE_RE);
      if (sm) {
        const desc = sm[2].trim();
        try {
          if (!desc) { await sock.sendMessage(m.key.remoteJid, { text: 'اكتب وصف الموقع بعد الأمر، مثال: اعمل موقع لمطعم فلافل في الجيزة' }, { quoted: m }); continue; }
          await sock.sendMessage(m.key.remoteJid, { text: 'تمام، بعمل الموقع دلوقتي، ثواني...' }, { quoted: m });
          const url = await buildSite(desc);
          await sock.sendMessage(m.key.remoteJid, { text: 'الموقع جاهز: ' + url }, { quoted: m });
        } catch (e) { console.error('site', e.message); await sock.sendMessage(m.key.remoteJid, { text: 'معلش معرفتش أعمل الموقع دلوقتي، جرب تاني.' }, { quoted: m }); }
        continue;
      }
      try { await sock.sendPresenceUpdate('composing', m.key.remoteJid); await sock.sendMessage(m.key.remoteJid, { text: await ask(m.key.remoteJid, text) }, { quoted: m }); }
      catch (e) { console.error('reply', e.message); }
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
