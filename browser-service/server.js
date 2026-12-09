// The bot's own browsing environment: headless Chrome behind a tiny token-protected API.
import http from 'http';
import puppeteer from 'puppeteer-core';

const PORT = process.env.PORT || 7860;
const TOKEN = process.env.BROWSER_TOKEN || '';
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium';

let browser = null, page = null;
async function open() {
  if (browser && browser.connected && page && !page.isClosed()) return page;
  browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-software-rasterizer', '--window-size=1280,900'],
  });
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
  return page;
}

const json = (res, code, o) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
const body = async (req) => { let b = ''; for await (const c of req) { b += c; if (b.length > 200000) break; } try { return JSON.parse(b || '{}'); } catch { return {}; } };
const textOf = (p) => p.evaluate(() => document.body ? document.body.innerText.replace(/\n{3,}/g, '\n\n').slice(0, 20000) : '');

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/health') return json(res, 200, { ok: true, chrome: !!browser?.connected, url: page && !page.isClosed() ? page.url() : null });
  if (TOKEN && req.headers['x-api-key'] !== TOKEN) return json(res, 401, { ok: false, error: 'unauthorized' });
  try {
    if (u.pathname === '/goto') {
      const b = await body(req);
      if (!b.url) return json(res, 400, { ok: false, error: 'url_required' });
      const p = await open();
      await p.goto(b.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await new Promise(r => setTimeout(r, b.wait || 1500));
      return json(res, 200, { ok: true, url: p.url(), title: await p.title(), text: await textOf(p) });
    }
    if (u.pathname === '/read') { const p = await open(); return json(res, 200, { ok: true, url: p.url(), title: await p.title(), text: await textOf(p) }); }
    if (u.pathname === '/click') {
      const b = await body(req); const p = await open();
      if (b.selector) await p.click(b.selector); else if (b.text) { const ok = await p.evaluate((t) => { const el = [...document.querySelectorAll('a,button,[role=button],input')].find(e => (e.innerText || e.value || '').trim().includes(t)); if (el) { el.click(); return true; } return false; }, b.text); if (!ok) return json(res, 404, { ok: false, error: 'not_found' }); }
      await new Promise(r => setTimeout(r, b.wait || 1200));
      return json(res, 200, { ok: true, url: p.url(), text: await textOf(p) });
    }
    if (u.pathname === '/type') {
      const b = await body(req); const p = await open();
      await p.click(b.selector); await p.type(b.selector, String(b.text || ''), { delay: 20 });
      if (b.enter) { await p.keyboard.press('Enter'); await new Promise(r => setTimeout(r, 1500)); }
      return json(res, 200, { ok: true, url: p.url(), text: await textOf(p) });
    }
    if (u.pathname === '/shot') { const p = await open(); const b64 = await p.screenshot({ encoding: 'base64', fullPage: false }); return json(res, 200, { ok: true, url: p.url(), png: b64 }); }
    if (u.pathname === '/js') { const b = await body(req); const p = await open(); const out = await p.evaluate(b.script || 'null'); return json(res, 200, { ok: true, result: out }); }
    if (u.pathname === '/reset') { try { await browser?.close(); } catch {} browser = null; page = null; return json(res, 200, { ok: true }); }
    return json(res, 404, { ok: false, error: 'not_found' });
  } catch (e) { return json(res, 502, { ok: false, error: String(e.message || e).slice(0, 300) }); }
}).listen(PORT, () => console.log('browser service on ' + PORT));
