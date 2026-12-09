// Browser voice call: mic <-> Gemini Live over one WebSocket. Free, no third party, no phone network.
// Used when a real WhatsApp call cannot carry audio: the bot sends a link, the page opens a live call.
import { WebSocketServer } from 'ws';
import { LiveSession, MODEL } from './live.js';

const CALL_SYSTEM = `انت "أومني" في مكالمة صوتية حقيقية مع المستخدم. اتكلم مصري بسيط وودود، جمل قصيرة، واسمع كلامه ورد عليه.
متعملش مقاطعة، وخليك سريع. لو سألك تعمل حاجة متقدرش عليها، قول بصراحة إنك مش قادر عليها دلوقتي.
انت من تطوير أحمد الملك.`;

export function attachCall({ server, key, maxSessions = 2 }) {
  if (!key) return null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  let active = 0;

  server.on('upgrade', (req, socket, head) => {
    try {
      const u = new URL(req.url, 'http://x');
      if (u.pathname !== '/callws') return;
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } catch (e) { console.error('upgrade ' + e.message); }
  });

  wss.on('connection', async (ws) => {
    if (active >= maxSessions) {
      try { ws.send(JSON.stringify({ type: 'error', error: 'busy' })); ws.close(); } catch {}
      return;
    }
    active++;
    let s = null, done = false;
    const end = (why) => {
      if (done) return;
      done = true; active--;
      if (why) console.log('call page end ' + why);
      try { s?.close(); } catch {}
      try { ws.close(); } catch {}
    };
    ws.on('close', () => end('client_close'));
    ws.on('error', () => end('client_error'));
    try {
      s = new LiveSession({ key, model: MODEL, voice: 'Puck', system: CALL_SYSTEM });
      s.onEvent = (e) => {
        try {
          if (e.audio?.length) ws.send(JSON.stringify({ type: 'audio', data: e.audio.toString('base64') }));
          else if (e.text) ws.send(JSON.stringify({ type: 'text', text: e.text }));
        } catch {}
      };
      await s.connect();
      try { ws.send(JSON.stringify({ type: 'ready' })); } catch {}
      const g = await s.turn({ text: 'المستخدم فتح المكالمة. رحب بيه في جملة واحدة قصيرة واسأله يحب يساعد في ايه.' });
      if (g.audio?.length) { try { ws.send(JSON.stringify({ type: 'audio', data: g.audio.toString('base64') })); } catch {} }
      if (g.text) { try { ws.send(JSON.stringify({ type: 'text', text: g.text })); } catch {} }
      console.log('call page ready');
    } catch (e) {
      console.error('call page ' + e.message);
      try { ws.send(JSON.stringify({ type: 'error', error: 'setup_failed' })); } catch {}
      end('setup_failed');
      return;
    }
    ws.on('message', (buf) => {
      try {
        const txt = buf.toString('utf8', 0, Math.min(buf.length, 1));
        if (txt === '{') {
          const m = JSON.parse(buf.toString('utf8'));
          if (m.type === 'end') return end('client_end');
          return;
        }
        s.streamAudio(buf);
      } catch (e) { console.error('call page audio ' + e.message); }
    });
  });

  return { close: () => { try { wss.close(); } catch {} } };
}
