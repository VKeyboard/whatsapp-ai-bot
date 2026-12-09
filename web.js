// Public website for Omni (the bot). Served by the same Render service as the WhatsApp bot.
// Additive and self-contained: every route is wrapped so a website error can never take the bot down.
import crypto from 'crypto';

const FB_PROJECT = process.env.FB_PROJECT || 'omnilens-5bd41';
const SECRET = process.env.OTP_SECRET || 'omni-dev-secret';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const SITE = process.env.SITE_NAME || 'Omni';
const OWNER = 'Ahmed El King';

const b64u = (b) => Buffer.from(b).toString('base64url');
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

function cookieGet(req, name) {
  const c = req.headers.cookie || '';
  for (const part of c.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}
function sessionFrom(req) {
  const raw = cookieGet(req, 'omni_sess');
  if (!raw) return null;
  const [body, mac] = raw.split('.');
  if (!body || !mac) return null;
  const good = sign(body);
  if (good.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(mac))) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); if (o.exp < Date.now()) return null; return o; } catch { return null; }
}
const mkSession = (o) => b64u(JSON.stringify({ ...o, exp: Date.now() + 30 * 864e5 })) + '.' + sign(b64u(JSON.stringify({ ...o, exp: Date.now() + 30 * 864e5 })));

function readBody(req, limit = 8192) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > limit) { req.destroy(); resolve({}); } });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
const digits = (s) => String(s || '').replace(/\D/g, '');

// ---- Firestore (REST, service-account token provided by index.js)
const docUrl = (path) => `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/${path}`;
const docId = (s) => encodeURIComponent(s).replace(/%/g, '_').slice(0, 1400);

export function createWeb({ token, sendText, isConnected }) {
  async function fsGet(path) {
    const r = await fetch(docUrl(path), { headers: { Authorization: 'Bearer ' + await token() } });
    if (r.status === 404) return null;
    const j = await r.json();
    const v = j?.fields?.v?.stringValue;
    return v ? JSON.parse(v) : null;
  }
  async function fsSet(path, obj) {
    const r = await fetch(docUrl(path), {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { v: { stringValue: JSON.stringify(obj) } } }),
    });
    if (!r.ok) throw new Error('fs ' + r.status);
  }

  const hash = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');

  async function findUser(email) {
    return await fsGet(`web_users/${docId('email:' + String(email).toLowerCase())}`);
  }

  async function upsertUser(email, rec) {
    await fsSet(`web_users/${docId('email:' + String(email).toLowerCase())}`, rec);
    return rec;
  }

  async function googleUser(idToken) {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
    const j = await r.json();
    if (!j || !j.email) return { error: 'google_token_invalid' };
    if (GOOGLE_CLIENT_ID && j.aud !== GOOGLE_CLIENT_ID) return { error: 'google_audience_mismatch' };
    if (String(j.email_verified) === 'false') return { error: 'email_not_verified' };
    let u = await findUser(j.email);
    if (!u) u = await upsertUser(j.email, { email: j.email, name: j.name || '', provider: 'google', createdAt: Date.now() });
    return { user: u };
  }

  // ---------- pages ----------
  const css = `
:root{--bg:#0b0c10;--card:#14161d;--line:#232734;--tx:#e9ecf2;--mut:#9aa3b2;--acc:#6c8cff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;justify-content:space-between;padding:18px 22px;border-bottom:1px solid var(--line);position:sticky;top:0;background:rgba(11,12,16,.9);backdrop-filter:blur(6px)}
.brand{font-weight:700;font-size:19px;letter-spacing:.3px}
nav a{margin-inline-start:18px;color:var(--tx);font-size:14px;opacity:.85}
main{max-width:760px;margin:0 auto;padding:44px 22px 80px}
h1{font-size:34px;line-height:1.25;margin:0 0 14px}
h2{font-size:20px;margin:34px 0 10px}
p{color:var(--mut)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px;margin:18px 0}
label{display:block;font-size:13px;color:var(--mut);margin:12px 0 6px}
input{width:100%;padding:12px 13px;border-radius:10px;border:1px solid var(--line);background:#0e1016;color:var(--tx);font-size:15px}
button{cursor:pointer;border:0;border-radius:10px;padding:12px 18px;font-size:15px;font-weight:600;background:var(--acc);color:#0b0c10;margin-top:14px}
button.ghost{background:transparent;color:var(--tx);border:1px solid var(--line)}
.btnrow{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.mut{color:var(--mut);font-size:14px}
.err{color:#ff8080;font-size:14px;min-height:20px}
.ok{color:#7ce0a0;font-size:14px;min-height:20px}
footer{border-top:1px solid var(--line);padding:22px;text-align:center;color:var(--mut);font-size:13px}
footer a{color:var(--mut);margin:0 8px}
ul{color:var(--mut)}`;

  const page = (title, body, opts = {}) => `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${SITE}</title><style>${css}</style></head><body>
<header><div class="brand"><a href="/" style="color:inherit">${SITE}</a></div>
<nav>${opts.user ? `<a href="/app">Dashboard</a><a href="/signout">Sign out</a>` : `<a href="/signin">Sign in</a>`}<a href="/terms">Terms of Use</a><a href="/privacy">Privacy Policy</a><a href="/contact">Contact Us</a></nav></header>
<main>${body}</main>
<footer>${SITE} is built by ${OWNER}. <a href="/terms">Terms</a> <a href="/privacy">Privacy</a> <a href="/contact">Contact</a></footer>
</body></html>`;

  const home = (user) => page(SITE, `
<h1>An AI assistant that lives in your WhatsApp.</h1>
<p>${SITE} talks with you by text, answers voice notes with voice, and can call you. One model, one assistant, everywhere you already chat.</p>
<div class="card"><div class="btnrow">
${user ? `<a href="/app"><button>Open dashboard</button></a>` : `<a href="/signin"><button>Get started</button></a><a href="/signin"><button class="ghost">Sign in</button></a>`}
</div></div>
<h2>What it does</h2>
<ul><li>Text chat in any language, with real answers from a live model.</li><li>Voice notes: send one, get a spoken reply back.</li><li>Voice calls: the assistant picks up and talks.</li><li>Pick from 30 voices, or just say "change your voice".</li><li>Browses the web, reads files, writes and edits video.</li></ul>
<h2>How to connect</h2>
<p>Sign in, enter your WhatsApp number, and the bot sends you a confirmation message. No invite codes, no fees.</p>`, { user });

  const signin = (user, msg) => page('Sign in', `
<h1>Sign in</h1>
<div class="card">
  ${GOOGLE_CLIENT_ID ? `<div id="gbtn"></div><p class="mut" style="text-align:center;margin:14px 0">or</p>` : ''}
  <form id="f">
    <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
    <label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" required>
    <div class="btnrow"><button type="submit">Sign in</button><button type="button" class="ghost" id="create">Create account</button></div>
    <div class="err" id="e">${msg || ''}</div>
  </form>
</div>
<p class="mut">New here? Create an account with your email, or use Google. ${GOOGLE_CLIENT_ID ? '' : 'Google sign-in is enabled once the site is linked to the Google client.'}</p>
<script>
const $=(i)=>document.getElementById(i);
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return r.json();}
$('f').addEventListener('submit',async(ev)=>{ev.preventDefault();$('e').textContent='';
  const j=await post('/api/login',{email:$('email').value,password:$('pw').value});
  if(j.ok){location.href='/app';}else{$('e').textContent=j.error||'Sign in failed';}});
$('create').addEventListener('click',async()=>{$('e').textContent='';
  const j=await post('/api/signup',{email:$('email').value,password:$('pw').value});
  if(j.ok){location.href='/app';}else{$('e').textContent=j.error||'Could not create the account';}});
${GOOGLE_CLIENT_ID ? `
function gInit(){google.accounts.id.initialize({client_id:${JSON.stringify(GOOGLE_CLIENT_ID)},callback:async(resp)=>{
  const j=await post('/api/google',{credential:resp.credential});
  if(j.ok){location.href=j.needsConnect?'/app?welcome=1':'/app';}else{$('e').textContent=j.error||'Google sign-in failed';}}});
  google.accounts.id.renderButton(document.getElementById('gbtn'),{theme:'filled_black',size:'large',text:'continue_with',width:320});}
` : ''}
</script>${GOOGLE_CLIENT_ID ? '<script src="https://accounts.google.com/gsi/client" onload="gInit()" async defer></script>' : ''}`, { user });

  const app = (user, welcome) => page('Dashboard', `
<h1>Hi${user.name ? ', ' + String(user.name).split(' ')[0] : ''}.</h1>
<p class="mut">Signed in as ${user.email}${user.provider === 'google' ? ' (Google)' : ''}</p>
${welcome ? `<div class="card"><b>One more step.</b><p class="mut">Connect Google tools and GitHub so ${SITE} can work with your files and code. Ask it in WhatsApp any time.</p></div>` : ''}
<h2>Connect WhatsApp</h2>
<div class="card">
  <p class="mut">Enter the WhatsApp number you want ${SITE} on. The bot will send a confirmation message to that number.</p>
  <label for="ph">WhatsApp number (with country code)</label><input id="ph" inputmode="tel" placeholder="201234567890" value="${user.phone || ''}">
  <div class="btnrow"><button id="go">Connect</button></div>
  <div class="ok" id="s">${user.phone ? 'Connected: +' + user.phone : ''}</div>
  <div class="err" id="e"></div>
</div>
<h2>What you can ask</h2>
<ul><li>"Reply by voice" / "change your voice"</li><li>"Call me"</li><li>"Make a video about ..."</li><li>"Search the web for ..."</li></ul>`, { user });

  const terms = (user) => page('Terms of Use', `<h1>Terms of Use</h1>
<p>Last updated: December 9, 2026.</p>
<h2>1. The service</h2><p>${SITE} is a personal AI assistant that works through WhatsApp and this website. It is provided free of charge, as is, with no guarantee of uninterrupted availability.</p>
<h2>2. Your account</h2><p>You are responsible for activity under your account and for keeping your password private. One account per person.</p>
<h2>3. Acceptable use</h2><p>Do not use ${SITE} to break the law, to harass anyone, to send spam, or to attempt to disrupt the service. Automated or bulk messaging through the bot is not allowed.</p>
<h2>4. Your content</h2><p>You keep ownership of what you send. You give ${SITE} permission to process it only to answer you and to keep the service working.</p>
<h2>5. AI limits</h2><p>Answers come from an AI model and can be wrong. Check anything important before you rely on it.</p>
<h2>6. Changes</h2><p>These terms may change. Continuing to use ${SITE} after a change means you accept the new version.</p>
<h2>7. Contact</h2><p>Questions: use the <a href="/contact">contact page</a>.</p>`, { user });

  const privacy = (user) => page('Privacy Policy', `<h1>Privacy Policy</h1>
<p>Last updated: December 9, 2026.</p>
<h2>What we collect</h2><ul><li>Your email address and a password hash, or your Google account email if you sign in with Google.</li><li>The WhatsApp number you connect, and your messages with the bot.</li><li>Basic technical logs needed to keep the service running.</li></ul>
<h2>How we use it</h2><p>To answer you, to remember your preferences (such as your chosen voice), and to keep the service secure. We do not sell your data and we do not use it for advertising.</p>
<h2>Who processes it</h2><p>Messages are processed by the AI model that powers ${SITE} and stored in a private database. Only the operator can access the database.</p>
<h2>Retention</h2><p>Chat history and preferences are kept while your account exists. Ask us to delete your data and we remove it.</p>
<h2>Your choices</h2><p>You can stop using ${SITE} at any time and ask for deletion through the <a href="/contact">contact page</a>.</p>`, { user });

  const contact = (user) => page('Contact Us', `<h1>Contact Us</h1>
<p>Questions, problems, or a request to delete your data? Send a message and it reaches the operator directly.</p>
<div class="card"><form id="f">
  <label for="em">Your email</label><input id="em" type="email" value="${user ? user.email : ''}" required>
  <label for="ms">Message</label><input id="ms" required>
  <div class="btnrow"><button type="submit">Send</button></div>
  <div class="ok" id="s"></div><div class="err" id="e"></div>
</form></div>
<script>document.getElementById('f').addEventListener('submit',async(ev)=>{ev.preventDefault();
 const r=await fetch('/api/contact',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:document.getElementById('em').value,message:document.getElementById('ms').value})});
 const j=await r.json();document.getElementById('s').textContent=j.ok?'Sent. Thank you.':'';document.getElementById('e').textContent=j.ok?'':(j.error||'Could not send');});</script>`, { user });


  const callHtml = () => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Call · ${SITE}</title>
<style>body{margin:0;background:#0b0c10;color:#e9ecf2;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;flex-direction:column;gap:18px;padding:24px;text-align:center}
h1{font-size:24px;margin:0}.mut{color:#9aa3b2;font-size:14px;max-width:420px}
button{cursor:pointer;border:0;border-radius:999px;padding:16px 30px;font-size:17px;font-weight:600;background:#6c8cff;color:#0b0c10}
button.end{background:#ff6c6c}button:disabled{opacity:.5}
#dot{width:12px;height:12px;border-radius:50%;background:#4a5162;display:inline-block;margin-inline-end:8px;vertical-align:middle}
#dot.on{background:#7ce0a0;animation:p 1.2s infinite}@keyframes p{50%{opacity:.35}}
#tx{min-height:44px;color:#c7cddb;font-size:15px;max-width:520px}</style></head><body>
<h1><span id="dot"></span>${SITE} call</h1>
<p class="mut" id="st">Tap Start and allow the microphone. Talk normally, ${SITE} hears you and answers.</p>
<div id="tx"></div>
<button id="go">Start call</button>
<script>
var ws=null,ctx=null,mic=null,proc=null,play=null,next=0,on=false;
var go=document.getElementById('go'),st=document.getElementById('st'),dot=document.getElementById('dot'),tx=document.getElementById('tx');
function b64ToI16(b64){var bin=atob(b64),n=bin.length>>1,out=new Int16Array(n);for(var i=0;i<n;i++){out[i]=(bin.charCodeAt(i*2)|(bin.charCodeAt(i*2+1)<<8))<<16>>16;}return out;}
function playPcm(i16){ if(!play) return; var f=new Float32Array(i16.length); for(var i=0;i<i16.length;i++) f[i]=i16[i]/32768;
  var buf=play.createBuffer(1,f.length,24000); buf.copyToChannel(f,0);
  var src=play.createBufferSource(); src.buffer=buf; src.connect(play.destination);
  var t=Math.max(play.currentTime+0.02,next); src.start(t); next=t+buf.duration; }
function downsample(inRate,data){ if(inRate===16000) return data; var ratio=inRate/16000, n=Math.floor(data.length/ratio), out=new Int16Array(n);
  for(var i=0;i<n;i++){ var s=Math.round(i*ratio), v=data[s]*32767; out[i]=v>32767?32767:(v<-32768?-32768:v); } return out; }
function start(){ if(on) return; on=true; go.textContent='Connecting...'; go.disabled=true;
  play=new (window.AudioContext||window.webkitAudioContext)({sampleRate:24000});
  ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/callws');
  ws.binaryType='arraybuffer';
  ws.onmessage=function(ev){ try{ var m=JSON.parse(ev.data);
    if(m.type==='ready'){ st.textContent='Connected. Talk now.'; dot.className='on'; go.textContent='End call'; go.disabled=false; go.className='end'; }
    else if(m.type==='audio'){ playPcm(b64ToI16(m.data)); }
    else if(m.type==='text'){ tx.textContent=m.text; }
    else if(m.type==='error'){ st.textContent = m.error==='busy' ? 'Line busy, try again in a minute.' : 'Could not start the call.'; stop(); }
  }catch(e){} };
  ws.onclose=function(){ if(on) { st.textContent='Call ended.'; stop(); } };
  navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}}).then(function(stream){
    mic=stream; ctx=new (window.AudioContext||window.webkitAudioContext)(); var src=ctx.createMediaStreamSource(stream);
    proc=ctx.createScriptProcessor(4096,1,1);
    proc.onaudioprocess=function(e){ if(!ws||ws.readyState!==1) return; var d=e.inputBuffer.getChannelData(0); var i16=downsample(ctx.sampleRate,d); ws.send(i16.buffer); };
    src.connect(proc); proc.connect(ctx.destination);
    st.textContent='Ringing...';
  }).catch(function(){ st.textContent='Microphone blocked. Allow the mic and reload.'; stop(); });
}
function stop(){ on=false; try{ws&&ws.send(JSON.stringify({type:'end'}));}catch(e){} try{ws&&ws.close();}catch(e){}
  try{mic&&mic.getTracks().forEach(function(t){t.stop();});}catch(e){} try{proc&&proc.disconnect();}catch(e){}
  try{ctx&&ctx.close();}catch(e){} try{play&&play.close();}catch(e){}
  ws=null;mic=null;proc=null;ctx=null;play=null;next=0;dot.className='';go.textContent='Start call';go.disabled=false;go.className=''; }
go.onclick=function(){ if(on) stop(); else start(); };
</script></body></html>`;

  const send = (res, code, body, headers = {}) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(body);
  };
  const json = (res, code, o, headers = {}) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json');
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(JSON.stringify(o));
  };
  const sessCookie = (s) => ({ 'Set-Cookie': `omni_sess=${encodeURIComponent(s)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${process.env.NODE_ENV === 'production' ? '' : ''}` });

  async function handle(req, res, u) {
    const p = u.pathname;
    const user = sessionFrom(req);
    if (req.method === 'GET') {
      if (p === '/') return send(res, 200, home(user));
      if (p === '/signin') return send(res, 200, signin(user, u.searchParams.get('e')));
      if (p === '/app') {
        if (!user) return send(res, 302, '', { Location: '/signin' });
        const rec = (await findUser(user.email)) || { email: user.email };
        return send(res, 200, app({ ...user, ...rec }, u.searchParams.get('welcome')));
      }
      if (p === '/call') return send(res, 200, callHtml());
      if (p === '/terms') return send(res, 200, terms(user));
      if (p === '/privacy') return send(res, 200, privacy(user));
      if (p === '/contact') return send(res, 200, contact(user));
      if (p === '/signout') return send(res, 302, '', { Location: '/', 'Set-Cookie': 'omni_sess=; Path=/; Max-Age=0' });
      return false;
    }
    if (req.method === 'POST') {
      if (p === '/api/signup') {
        const b = await readBody(req);
        const email = String(b.email || '').trim().toLowerCase();
        const pw = String(b.password || '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { ok: false, error: 'Enter a valid email address' });
        if (pw.length < 8) return json(res, 400, { ok: false, error: 'Use at least 8 characters for the password' });
        if (await findUser(email)) return json(res, 409, { ok: false, error: 'That email already has an account. Sign in instead.' });
        const salt = crypto.randomBytes(16).toString('hex');
        await upsertUser(email, { email, salt, hash: hash(pw, salt), provider: 'email', createdAt: Date.now() });
        return json(res, 200, { ok: true }, sessCookie(mkSession({ email, name: '' })));
      }
      if (p === '/api/login') {
        const b = await readBody(req);
        const email = String(b.email || '').trim().toLowerCase();
        const u2 = await findUser(email);
        if (!u2 || !u2.salt) return json(res, 401, { ok: false, error: 'No account with that email and password' });
        const h = hash(String(b.password || ''), u2.salt);
        if (h.length !== u2.hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(u2.hash))) return json(res, 401, { ok: false, error: 'Wrong email or password' });
        return json(res, 200, { ok: true }, sessCookie(mkSession({ email, name: u2.name || '' })));
      }
      if (p === '/api/google') {
        if (!GOOGLE_CLIENT_ID) return json(res, 400, { ok: false, error: 'Google sign-in is not configured yet' });
        const b = await readBody(req);
        const g = await googleUser(b.credential || '');
        if (g.error) return json(res, 401, { ok: false, error: 'Google sign-in failed' });
        return json(res, 200, { ok: true, needsConnect: !g.user.phone }, sessCookie(mkSession({ email: g.user.email, name: g.user.name || '' })));
      }
      if (p === '/api/connect') {
        if (!user) return json(res, 401, { ok: false, error: 'Sign in first' });
        const b = await readBody(req);
        const phone = digits(b.phone);
        if (!/^\d{8,15}$/.test(phone)) return json(res, 400, { ok: false, error: 'Enter the number with its country code, digits only' });
        if (!isConnected()) return json(res, 503, { ok: false, error: 'The bot is reconnecting. Try again in a moment.' });
        const rec = (await findUser(user.email)) || { email: user.email };
        try {
          await sendText(phone, `تم ربط رقمك بأومني ✅\nأنا مساعدك الذكي على واتساب. اكتب لي أي حاجة، أو ابعت رسالة صوتية وأرد عليك بالصوت.`);
        } catch (e) {
          return json(res, 502, { ok: false, error: 'Could not message that number. Check the country code.' });
        }
        await upsertUser(user.email, { ...rec, phone, connectedAt: Date.now() });
        return json(res, 200, { ok: true, phone });
      }
      if (p === '/api/contact') {
        const b = await readBody(req);
        const email = String(b.email || '').slice(0, 200);
        const message = String(b.message || '').slice(0, 4000);
        if (!email || !message) return json(res, 400, { ok: false, error: 'Email and message are required' });
        await fsSet(`web_contact/${docId(Date.now() + ':' + email)}`, { email, message, at: Date.now() });
        return json(res, 200, { ok: true });
      }
    }
    return false;
  }

  return {
    handle: async (req, res, u) => {
      try { return await handle(req, res, u); }
      catch (e) { console.error('web ' + (e && e.message)); try { res.statusCode = 500; res.end('Something went wrong. Try again.'); } catch {} return true; }
    },
  };
}
