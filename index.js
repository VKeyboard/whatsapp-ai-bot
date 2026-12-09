import http from 'http';
import pino from 'pino';
import crypto from 'crypto';
import fs from 'fs';
import QRCode from 'qrcode';
import makeWASocket, { DisconnectReason, initAuthCreds, BufferJSON, fetchLatestBaileysVersion, useMultiFileAuthState, Browsers, downloadMediaMessage, proto } from 'baileys';
import { Brain } from './ai.js';
import { MODEL, VOICES } from './live.js';
import { resample24to16 } from './media.js';
import { createWeb } from './web.js';
import { attachCall } from './call.js';

process.on('uncaughtException', (e) => { console.error('UNCAUGHT ' + ((e && e.stack) || e)); });
process.on('unhandledRejection', (e) => { console.error('UNHANDLED ' + ((e && e.stack) || e)); });

// OmniLens sign-in bot + Omni assistant. The OTP API below is used by the OmniLens app and must keep working.
const { SUPABASE_URL, SUPABASE_KEY, PAIR_PHONE, ADMIN_TOKEN, GEMINI_KEY } = process.env;
const SECOND_PHONE = (process.env.SECOND_PHONE || '249125032366').replace(/\D/g, '');
const PAIR_NOW = process.env.PAIR_NOW !== '0';
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'warn' });
const FB_PROJECT = process.env.FB_PROJECT || 'omnilens-5bd41';
const CALL_URL = process.env.CALL_URL || (process.env.RENDER_EXTERNAL_URL || 'https://whatsapp-ai-bot-ny9e.onrender.com') + '/call';
const AI_ON = !!GEMINI_KEY;
const brain = AI_ON ? new Brain({ key: GEMINI_KEY, model: MODEL, logger }) : null;
let SA = null; try { if (process.env.FIREBASE_SA) SA = JSON.parse(Buffer.from(process.env.FIREBASE_SA, /^\s*\{/.test(process.env.FIREBASE_SA) ? 'utf8' : 'base64').toString('utf8')); } catch (e) { console.error('SA parse', e.message); }
let fbTok = { t: '', exp: 0 };
async function fbToken(force) {
  if (!force && fbTok.t && Date.now() < fbTok.exp - 60000) return fbTok.t;
  const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT' }), claim = b64({ iss: SA.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(SA.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }) });
  const j = await r.json(); if (!j.access_token) throw new Error('token ' + (j.error || r.status));
  fbTok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return fbTok.t;
}
// ---- WhatsApp session persistence in Firestore (collection bot_auth), survives restarts/redeploys
const FS_BASE = () => `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/bot_auth`;
const fsId = (k) => encodeURIComponent(k).replace(/%/g, '_').slice(0, 1400);
async function fsGet(k) { const r = await fetch(`${FS_BASE()}/${fsId(k)}`, { headers: { Authorization: 'Bearer ' + await fbToken() } }); if (r.status === 404) return null; const j = await r.json(); const v = j?.fields?.v?.stringValue; return v ? JSON.parse(v, BufferJSON.reviver) : null; }
async function fsSet(k, v) { const r = await fetch(`${FS_BASE()}/${fsId(k)}`, { method: 'PATCH', headers: { Authorization: 'Bearer ' + await fbToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { v: { stringValue: JSON.stringify(v, BufferJSON.replacer) } } }) }); if (!r.ok) throw new Error('fsSet ' + r.status); }
async function fsDel(k) { await fetch(`${FS_BASE()}/${fsId(k)}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + await fbToken() } }); }
async function useFsAuth(prefix = '') {
  const creds = (await fsGet(prefix + 'creds')) || initAuthCreds();
  return { state: { creds, keys: {
    get: async (type, ids) => { const d = {}; await Promise.all(ids.map(async id => { let v = await fsGet(`${prefix}${type}-${id}`); if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v); d[id] = v; })); return d; },
    set: async data => { const t = []; for (const c in data) for (const id in data[c]) { const v = data[c][id]; t.push(v ? fsSet(`${prefix}${c}-${id}`, v) : fsDel(`${prefix}${c}-${id}`)); } await Promise.all(t); } } },
    saveCreds: () => fsSet(prefix + 'creds', creds) };
}
// ---- per-user preferences (voice choice) so a choice survives restarts and redeploys
const PU_BASE = () => `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/bot_users`;
async function prefGet(jid) { try { const r = await fetch(`${PU_BASE()}/${fsId(jid)}`, { headers: { Authorization: 'Bearer ' + await fbToken() } }); if (r.status === 404) return null; const j = await r.json(); const v = j?.fields?.v?.stringValue; return v ? JSON.parse(v) : null; } catch { return null; } }
async function prefSet(jid, o) { try { await fetch(`${PU_BASE()}/${fsId(jid)}`, { method: 'PATCH', headers: { Authorization: 'Bearer ' + await fbToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { v: { stringValue: JSON.stringify(o) } } }) }); } catch (e) { console.error('pref ' + e.message); } }

// ---- fallback session storage in Supabase (table wa_auth: key text primary key, value text)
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

let curSock = null, lastQR = null, status = 'starting', pairCode = null, callMgr = null, secondSock = null, secondStatus = 'idle', callFailures = 0;

async function start() {
  const { state, saveCreds } = SA ? await useFsAuth() : SUPABASE_URL ? await useDbAuth() : await useMultiFileAuthState('./auth');
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false });
  curSock = sock;
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', (ev) => { onMessages(ev, sock).catch(e => console.error('upsert', e.message)); });
  sock.ev.on('call', (ev) => { try { console.log('call ev ' + JSON.stringify(ev).slice(0, 400)); const c = (ev && ev[0]) || {}; if (c.status === 'offer' && c.from) sock.sendMessage(c.from, { text: 'وصلتني مكالمتك. مكالمات واتساب نفسها مش بتوصل صوتي، بس افتح اللينك ده وهنتكلم فورًا:\n' + CALL_URL }).catch(() => {}); } catch {} });
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) { lastQR = qr; status = 'waiting_for_scan';
      if (PAIR_PHONE && !state.creds.registered && !pairCode) { try { pairCode = await sock.requestPairingCode(PAIR_PHONE); status = 'waiting_for_pair_code'; } catch (e) { console.error('pair', e.message); } }
    }
    if (connection === 'open') { status = 'connected'; lastQR = null; pairCode = null; console.log('connected'); attachVoip(sock).catch(e => console.error('voip', e.message)); }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode; status = 'closed:' + code;
      if (code === DisconnectReason.loggedOut) { if (SA) await fsDel('creds'); else if (SUPABASE_URL) await dbDel('creds'); else (await import('fs')).rmSync('./auth', { recursive: true, force: true }); console.log('logged out'); }
      setTimeout(start, 3000);
    }
  });
}

// ---------------- Omni assistant (one Gemini Live session per person) ----------------
const onlyDigits = (s) => String(s || '').replace(/[^\d]/g, '');
const norm = (s) => String(s || '').toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/[ًٌٍَُِّْ]/g, '').trim();

async function onMessages({ messages, type }, sock) {
  if (type !== 'notify') return;
  for (const m of messages) {
    try { await handleMessage(m, sock); } catch (e) { console.error('message', e.message); }
  }
}

async function handleMessage(m, sock) {
  const send = (payload) => sock.sendMessage(m.key.remoteJid, payload);
  if (!m?.message || m.key.fromMe) return;
  const jid = m.key.remoteJid || '';
  if (!jid || /@(g\.us|broadcast|newsletter)$/.test(jid) || jid === 'status@broadcast') return;
  const msg = m.message;
  console.log('msg in ' + jid + ' audio=' + !!msg.audioMessage);
  if (msg.protocolMessage || msg.reactionMessage || msg.senderKeyDistributionMessage || msg.pollUpdateMessage) return;
  const text = (msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.videoMessage?.caption || '').trim();
  const audioMsg = msg.audioMessage;
  if (!text && !audioMsg) return;
  if (!brain) { if (text) await send({ text: 'المساعد مش متاح دلوقتي.' }); return; }

  const u = brain.state(jid);
  if (!u.loaded) { u.loaded = true; prefGet(jid).then(p => { if (p && p.voice && VOICES.includes(p.voice)) u.voice = p.voice; }).catch(() => {}); }
  const t = norm(text);
  // seen: mark the incoming message read straight away
  try { await sock.readMessages([m.key]); } catch (e) { console.error('read ' + e.message); }
  const willBeVoice = brain.getMode(jid) === 'voice';
  // presence only while a reply is really being produced: recording for a voice reply, typing for text
  try { await sock.sendPresenceUpdate(willBeVoice ? 'recording' : 'composing', jid); } catch {}

  // commands
  if (t && /(غير|بدل|تغيير|عايز|ممكن)\s*(صوتك|الصوت)|صوت\s*(تاني|تانى|جديد|مختلف)|change\s+(your\s+)?voice|different\s+voice|voice\s+change/.test(t)) {
    try {
      const { voice: nv, label } = await brain.setVoice(jid, null);
      prefSet(jid, { voice: nv });
      await send({ text: `اتغير صوتي. دلوقتي اسمه ${label}.` });
    } catch (e) { await send({ text: 'مقدرتش أغير الصوت دلوقتي، جرب تاني.' }); }
    return;
  }
  if (t && /(رد عليا بالصوت|رد بالصوت|بالصوت|voice reply)/.test(t) && t.length < 30) {
    brain.setMode(jid, 'voice');
    await send({ text: 'تمام، هرد عليك بصوت من دلوقتي. لو عايز نص اكتب "رد بالكتابة".' });
    return;
  }
  if (t && /(اتصل بيا|اتصل بي|اتصل عليا|كلمني|كلمنى|مكالمة|مكالمه|call me|ring me|voice call)/i.test(t) && t.length < 60) {
    await send({ text: `مكالمة واتساب نفسها مش بتشتغل عندي، بس الكلام الصوتي الحقيقي بيشتغل من اللينك ده (افتحه واتكلم عادي):\n${CALL_URL}` });
    return;
  }
  if (t && /(رد بالكتابة|رد عليا بالكتابة|بالكتابة|text reply)/.test(t) && t.length < 30) {
    brain.setMode(jid, 'text');
    await send({ text: 'تمام، هرد عليك كتابة.' });
    return;
  }
  if (t && /^(اتصل بيا|كلمني|اعمل مكالمة|call me)$/.test(t)) {
    const ok = await placeCall(jid, sock);
    if (!ok) await send({ text: 'المكالمات لسه مش متاحة، بس أقدر أرد عليك بصوت هنا.' });
    return;
  }

  let audioBuf = null;
  if (audioMsg) {
    try { audioBuf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }); }
    catch (e) { console.error('download', e.message); }
    if (!audioBuf) { await send({ text: 'مقدرتش أسمع الرسالة، ابعتها تاني.' }); return; }
  }

  const wantVoice = brain.getMode(jid) === 'voice';
  try { await sock.sendPresenceUpdate(wantVoice ? 'recording' : 'composing', jid); } catch {}
  let res;
  try {
    res = await brain.ask(jid, { text: audioBuf ? '' : text, audioBuf, ext: '.ogg', wantVoice });
  } catch (e) {
    console.error('ask', e.message);
    brain.close(jid);
    await send({ text: 'حصلت مشكلة في الرد، جرب تاني بعد لحظة.' });
    return;
  }
  try { await sock.sendPresenceUpdate('paused', jid); } catch {}
  if (audioMsg && m.key.id) { try { await sock.sendReceipt(jid, undefined, [m.key.id], 'played'); } catch (e) { console.error('played ' + e.message); } }
  if (res.audio && wantVoice) {
    await send({ audio: res.audio, mimetype: 'audio/ogg; codecs=opus', ptt: true });
  } else if (res.text) {
    await send({ text: res.text });
  } else {
    await send({ text: 'معلش، مفهمتش. جرب تقولها بطريقة تانية.' });
  }
}

// ---------------- WhatsApp voice calls (baileys-voip, new in Baileys 7.2.0) ----------------
async function attachVoip(sock) {
  if (sock.__callMgr) return;
  let voip;
  try { voip = await import('baileys-voip'); } catch (e) { console.error('voip import', e.message); return; }
  try { const ndc = await import('node-datachannel'); console.log('ndc loaded ' + (typeof (ndc.default || ndc).PeerConnection === 'function' ? 'ok' : 'no-peerconnection')); } catch (e) { console.error('ndc load failed: ' + e.message); }
  try {
    // Relay leg: WhatsApp's media relay bind is the step that failed on 2026-12-09 (relay_bind_failed).
    // Give it a longer window and one retry before the call is lost.
    let dial = null;
    try {
      const baseDial = voip.createNodeDatachannelDialer({
        timeoutMs: 20000,
        onSendStats: (st) => { try { console.log('relay send packets=' + st.sentPackets + ' bytes=' + st.sentBytes + ' shed=' + st.shedAll + ' maxBacklog=' + st.maxBacklog); } catch {} },
      });
      dial = (endpoint, events) => {
        console.log('relay dial ' + JSON.stringify({ ip: endpoint && endpoint.ip, port: endpoint && endpoint.port }));
        return baseDial(endpoint, events).catch((e) => {
          console.error('relay dial failed: ' + (e && e.message) + ' - retrying once');
          return baseDial(endpoint, events);
        });
      };
    } catch (e) { console.error('dialer ' + e.message); }
    const mgr = voip.createCallManager(sock, dial ? { dialRelay: dial } : {});
    sock.__callMgr = mgr;
    if (sock === curSock) callMgr = mgr;
    mgr.on('error', (e) => console.error('call manager', e.message));
    mgr.on('incoming', async (offer) => {
      try {
        if (offer.isGroup || offer.isVideo) { await offer.reject(); return; }
        if (callFailures > 2) { console.error('calls disabled after ' + callFailures + ' failures'); await offer.reject(); return; }
        const jid = offer.callerPn || offer.caller;
        console.log('incoming call from ' + jid);
        // Prewarm: open the live session and generate the greeting while the call is still connecting,
        // so the assistant speaks as soon as the call is active instead of five seconds later.
        let preS = null, preGreet = null;
        try {
          preS = brain.sessionFor(jid);
          preGreet = preS.turn({ text: 'المستخدم اتصل بيك. قول ترحيب قصير جدا في جملة واحدة واسأله يحب يساعد في ايه.' });
          preGreet.catch(() => {});
        } catch (e) { console.error('prewarm ' + e.message); }
        const call = await offer.accept();
        try { call.on('stateChange', (f, t) => { const fs = f && f.status, ts = t && t.status; console.log('call state ' + fs + ' -> ' + ts + (String(ts) === String(voip.CallStatus.Ended) ? ' endReason=' + JSON.stringify(call.state && call.state.endReason) : '')); }); } catch (e) { console.error('statehook ' + e.message); }
        console.log('accepted, waiting active');
        await voip.entersState(call, voip.CallStatus.Active, 30000);
        console.log('call active');
        await bridgeCall(voip, call, jid, preS, preGreet);
      } catch (e) { console.error('incoming call ' + e.message); }
    });
    console.log('voip ready');
  } catch (e) { console.error('voip init', e.message); }
}

async function placeCall(jid, sock = curSock) {
  const mgr = sock?.__callMgr;
  if (!mgr || !brain) return false;
  try {
    const voip = await import('baileys-voip');
    const call = await mgr.place(jid);
    await voip.entersState(call, voip.CallStatus.Active, 45000);
    await bridgeCall(voip, call, jid);
    return true;
  } catch (e) { console.error('place call', e.message); return false; }
}

async function bridgeCall(voip, call, jid, preS, preGreet) {
  console.log('bridge start ' + jid);
  const { PassThrough } = await import('stream');
  const s = preS || brain.sessionFor(jid);
  const player = voip.createAudioPlayer();
  call.subscribe(player);
  const out = new PassThrough();
  player.play(voip.createAudioResource(out, { inputType: voip.StreamType.Raw }));
  // Continuous 60ms frame clock: WhatsApp drops a call that stops sending media, so silence fills the gaps.
  const silence = Buffer.alloc(1920);
  const q = [];
  let frameBuf = Buffer.alloc(0), txFrames = 0, rxFrames = 0, tick = null;
  const push = (pcm) => {
    if (!pcm || !pcm.length) return;
    frameBuf = Buffer.concat([frameBuf, pcm]);
    while (frameBuf.length >= 1920) { if (q.length < 1000) q.push(frameBuf.subarray(0, 1920)); frameBuf = frameBuf.subarray(1920); }
  };
  tick = setInterval(() => {
    if (!alive) { try { clearInterval(tick); } catch {} return; }
    try {
      const f = q.shift() || silence;
      out.write(f); txFrames++;
      if (txFrames % 100 === 0) console.log('tx frames=' + txFrames + ' queued=' + q.length + ' rx frames=' + rxFrames);
    } catch (e) { console.error('tx ' + e.message); }
  }, 60);
  let alive = true;
  const stop = () => { if (!alive) return; alive = false; s.onEvent = null; try { clearInterval(tick); } catch {} try { player.stop?.(); } catch {} try { console.log('call end reason=' + JSON.stringify(call.state && call.state.endReason) + ' tx=' + txFrames + ' rx=' + rxFrames); } catch {} try { out.end(); } catch {} };
  out.on('error', (e) => console.error('out stream ' + e.message));
  player.on?.('error', (e) => console.error('player ' + e.message));
  try { player.on('stateChange', (f, t) => console.log('player ' + (f && f.status) + ' -> ' + (t && t.status))); } catch {}
  call.on?.('error', (e) => console.error('call ' + e.message));
  callFailures++;
  try {
    const g = preGreet ? await preGreet : await s.turn({ text: 'المستخدم اتصل بيك. قول ترحيب قصير جدا في جملة واحدة واسأله يحب يساعد في ايه.' });
    console.log('greet ok text=' + (g.text || '').slice(0, 60) + ' pcm=' + (g.audio?.length || 0));
    if (g.audio?.length) push(resample24to16(g.audio));
  } catch (e) { console.error('greet ' + e.message); }
  s.onEvent = ({ audio }) => { if (audio?.length) push(resample24to16(audio)); };
  try {
    const recv = call.receiver.subscribe(call.peer || jid);
    recv.on('error', (e) => console.error('recv stream ' + e.message));
    recv.on('data', (chunk) => { rxFrames++; try { s.streamAudio(chunk); } catch {} });
    console.log('receiver ok');
  } catch (e) { console.error('receiver ' + e.message); }
  call.on?.('stateChange', (_from, to) => { const st = to && (to.status || to); if (String(st) === 'ended') stop(); });
  call.once?.('close', stop);
}

// ---- OTP API for the app's phone sign-in (shared-secret protected)
const OTP_SECRET = process.env.OTP_SECRET || '';
const otpUrl = (id) => `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/otp/${id}`;
const otpId = (phone) => crypto.createHash('sha256').update('id:' + phone).digest('hex').slice(0, 40);
const otpHash = (phone, code) => crypto.createHash('sha256').update(`${phone}:${code}:${OTP_SECRET}`).digest('hex');
async function otpGet(phone) { const r = await fetch(otpUrl(otpId(phone)), { headers: { Authorization: 'Bearer ' + await fbToken() } }); if (r.status === 404) return null; const j = await r.json(); const v = j?.fields?.v?.stringValue; return v ? JSON.parse(v) : null; }
async function otpSet(phone, o) { const r = await fetch(otpUrl(otpId(phone)), { method: 'PATCH', headers: { Authorization: 'Bearer ' + await fbToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { v: { stringValue: JSON.stringify(o) } } }) }); if (!r.ok) throw new Error('otpSet ' + r.status); }
async function otpDel(phone) { await fetch(otpUrl(otpId(phone)), { method: 'DELETE', headers: { Authorization: 'Bearer ' + await fbToken() } }); }
const sentMem = new Map(), knownWa = new Set();
const OTP_TTL = 600000, OTP_COOLDOWN = 60000, OTP_MAX_ATTEMPTS = 5;
async function readBody(req) { let b = ''; for await (const c of req) { b += c; if (b.length > 4096) break; } try { return JSON.parse(b || '{}'); } catch { return {}; } }
const jsonOut = (res, code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
async function otpApi(req, res, path) {
  const key = String(req.headers['x-api-key'] || '');
  const a = Buffer.from(key), b = Buffer.from(OTP_SECRET);
  if (!OTP_SECRET || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return jsonOut(res, 401, { ok: false, error: 'unauthorized' });
  if (req.method !== 'POST') return jsonOut(res, 405, { ok: false, error: 'method_not_allowed' });
  if (!SA) return jsonOut(res, 503, { ok: false, error: 'storage_unavailable' });
  const body = await readBody(req);
  const phone = '+' + onlyDigits(body.phone);
  if (!/^\+\d{8,15}$/.test(phone)) return jsonOut(res, 400, { ok: false, error: 'invalid_phone' });
  try {
    const now = Date.now();
    if (path === '/otp/send') {
      if (!curSock || status !== 'connected') return jsonOut(res, 503, { ok: false, error: 'bot_not_connected' });
      const jid = phone.slice(1) + '@s.whatsapp.net';
      const lastMem = sentMem.get(phone) || 0;
      if (now - lastMem < OTP_COOLDOWN) return jsonOut(res, 429, { ok: false, error: 'cooldown', retry_after: Math.ceil((OTP_COOLDOWN - (now - lastMem)) / 1000) });
      const [cur, exists] = await Promise.all([
        otpGet(phone),
        knownWa.has(phone) ? true : curSock.onWhatsApp(jid).then(r => !!r?.[0]?.exists).catch(() => true),
      ]);
      if (cur && now - cur.sentAt < OTP_COOLDOWN) return jsonOut(res, 429, { ok: false, error: 'cooldown', retry_after: Math.ceil((OTP_COOLDOWN - (now - cur.sentAt)) / 1000) });
      if (!exists) return jsonOut(res, 422, { ok: false, error: 'not_on_whatsapp' });
      knownWa.add(phone);
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      sentMem.set(phone, now);
      const [sent, stored] = await Promise.allSettled([
        curSock.sendMessage(jid, { text: `رمز التحقق الخاص بك في تطبيق OmniLens هو: ${code}\nالرمز صالح لمدة 10 دقائق. لا تشاركه مع أي شخص.` }),
        otpSet(phone, { h: otpHash(phone, code), exp: now + OTP_TTL, attempts: 0, sentAt: now }),
      ]);
      if (sent.status === 'rejected' || stored.status === 'rejected') {
        sentMem.delete(phone); otpDel(phone).catch(() => {});
        console.error('otp send', sent.reason?.message || stored.reason?.message);
        return jsonOut(res, 502, { ok: false, error: 'send_failed' });
      }
      return jsonOut(res, 200, { ok: true, expires_in: OTP_TTL / 1000, resend_after: OTP_COOLDOWN / 1000 });
    }
    const cur = await otpGet(phone);
    if (path === '/otp/verify') {
      const code = onlyDigits(body.code);
      if (!cur) return jsonOut(res, 200, { ok: false, error: 'no_code' });
      if (now > cur.exp) { await otpDel(phone); return jsonOut(res, 200, { ok: false, error: 'expired' }); }
      if (cur.attempts >= OTP_MAX_ATTEMPTS) return jsonOut(res, 200, { ok: false, error: 'too_many_attempts', attempts_left: 0 });
      const good = code.length === 6 && crypto.timingSafeEqual(Buffer.from(otpHash(phone, code)), Buffer.from(cur.h));
      if (good) { await otpDel(phone); return jsonOut(res, 200, { ok: true }); }
      cur.attempts++; await otpSet(phone, cur);
      return jsonOut(res, 200, { ok: false, error: cur.attempts >= OTP_MAX_ATTEMPTS ? 'too_many_attempts' : 'invalid', attempts_left: Math.max(0, OTP_MAX_ATTEMPTS - cur.attempts) });
    }
    return jsonOut(res, 404, { ok: false, error: 'not_found' });
  } catch (e) { console.error('otp', e.message); return jsonOut(res, 502, { ok: false, error: 'send_failed' }); }
}
// keep the Google access token warm so the first code of the hour does not pay for a token fetch
if (SA) { fbToken().catch(() => {}); setInterval(() => fbToken(true).catch(() => {}), 40 * 60000); }
const web = createWeb({
  token: fbToken,
  sendText: async (phone, text) => { if (!curSock || status !== 'connected') throw new Error('bot_offline'); await curSock.sendMessage(phone.slice(1) + '@s.whatsapp.net', { text }); },
  isConnected: () => status === 'connected' && !!curSock,
});
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/otp/')) return otpApi(req, res, u.pathname);
  if (u.pathname === '/pair' && u.searchParams.get('t') === ADMIN_TOKEN) {
    try { const ph = onlyDigits(u.searchParams.get('phone') || ''); if (!curSock || curSock.authState.creds.registered) throw new Error('not in pairing state: ' + status); res.end(await curSock.requestPairingCode(ph)); }
    catch (e) { res.statusCode = 500; res.end('error: ' + e.message); }
    return; }
  if (u.pathname === '/qr' && u.searchParams.get('t') === ADMIN_TOKEN) {
    if (!lastQR) { res.end(`status: ${status}${pairCode ? ' pair code: ' + pairCode : ''}`); return; }
    res.setHeader('Content-Type', 'image/png'); res.end(await QRCode.toBuffer(lastQR, { scale: 8 })); return; }
  if (u.pathname === '/health') return jsonOut(res, 200, { status, second: secondStatus, ai: AI_ON, model: MODEL, voices: VOICES.length, voip: !!callMgr, callFailures });
  try { if (await web.handle(req, res, u)) return; } catch (e) { console.error('web route ' + e.message); }
  res.end('ok ' + status);
});
server.listen(PORT);
let callPage = null;
try { callPage = attachCall({ server, key: GEMINI_KEY }); console.log('call page ' + (callPage ? 'ready' : 'off')); } catch (e) { console.error('call page init ' + e.message); }
start();
startSecond();
const SELF_URL = process.env.RENDER_EXTERNAL_URL || 'https://whatsapp-ai-bot-ny9e.onrender.com';
setInterval(() => { fetch(SELF_URL + '/health').catch(() => {}); }, 5 * 60000).unref?.();


// ---------------- second number: Omni assistant line, kept separate from the OmniLens OTP line ----------------
async function startSecond() {
  if (!SECOND_PHONE) return;
  const prefix = 'b2-';
  let state, saveCreds;
  try {
    if (SA) ({ state, saveCreds } = await useFsAuth(prefix));
    else if (SUPABASE_URL) ({ state, saveCreds } = await useDbAuth(prefix));
    else ({ state, saveCreds } = await useMultiFileAuthState('./auth-' + SECOND_PHONE));
  } catch (e) { console.error('second auth', e.message); return; }
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({ version, auth: state, logger, browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false });
  secondSock = sock;
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('messages.upsert', (ev) => { onMessages(ev, sock).catch(e => console.error('upsert2', e.message)); });
  sock.ev.on('call', (ev) => { try { console.log('call ev ' + JSON.stringify(ev).slice(0, 400)); const c = (ev && ev[0]) || {}; if (c.status === 'offer' && c.from) sock.sendMessage(c.from, { text: 'وصلتني مكالمتك. مكالمات واتساب نفسها مش بتوصل صوتي، بس افتح اللينك ده وهنتكلم فورًا:\n' + CALL_URL }).catch(() => {}); } catch {} });
  let asked = false;
  const ask = async () => {
    if (!PAIR_NOW || asked || state.creds.registered || secondStatus === 'connected') return;
    asked = true;
    try { const code = await sock.requestPairingCode(SECOND_PHONE); console.log('PAIRCODE ' + SECOND_PHONE + ' ' + code + ' at ' + new Date().toISOString()); }
    catch (e) { console.error('paircode ' + e.message); asked = false; }
  };
  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered) { secondStatus = 'waiting_for_pair_code'; if (PAIR_NOW) await ask(); }
    if (connection === 'open') { secondStatus = 'connected'; console.log('second connected ' + SECOND_PHONE); attachVoip(sock).catch(e => console.error('voip2', e.message)); }
    if (connection === 'close') {
      secondStatus = 'closed:' + lastDisconnect?.error?.output?.statusCode;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) { try { await fsDel(prefix + 'creds'); } catch {} }
      setTimeout(startSecond, 5000);
    }
  });
  // one code only: a new request invalidates the previous code while he is typing it
}
