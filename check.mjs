// dogAdvisor status check. Opens Max in a real browser, signed in like any owner, and uses him.
// Only "working" or "not working" is printed here. The details go to dogAdvisor's own server.
import { chromium } from 'playwright-core';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';

const MAX = process.env.MAX_URL || 'https://max.dogadvisor.dog', WEB = process.env.WEB_URL || 'https://dogadvisor.dog/';
const COOKIE = process.env.MAX_COOKIE || '', KEY = process.env.STATUS_KEY || '', PAUSE = +(process.env.RETRY_MS || 15000);
const KEPT = 'kept/unsent.json', out = {}, sleep = ms => new Promise(r => setTimeout(r, ms));
const QUESTIONS = ['How often should I brush my dog\'s teeth?', 'How much exercise does an adult Labrador need?', 'How do I teach my dog to walk nicely on a lead?', 'How often should I bath my dog?', 'What is a good daily routine for a puppy?', 'How do I introduce my dog to a new home?'];

// unknown = this check could not judge it (for example, it was not signed in). It never counts as an outage.
class Unknown extends Error {}
async function run(name, limit, job) {
  let why = '', ms = 0;
  for (let go = 0; go < 2; go++) {
    if (go) await sleep(PAUSE);
    const t = Date.now(); let timer;
    try {
      await Promise.race([job(), new Promise((_, no) => { timer = setTimeout(() => no(new Error('no answer in ' + limit / 1000 + ' s')), limit); })]);
      out[name] = { s: 'up', ms: Date.now() - t }; break;
    } catch (e) {
      why = String(e && e.message || e).replace(/\s+/g, ' ').slice(0, 160); ms = Date.now() - t;
      out[name] = { s: e instanceof Unknown ? 'unknown' : 'down', ms, why };
      if (e instanceof Unknown || Date.now() - t >= limit) break; // a full wait is not repeated
    } finally { clearTimeout(timer); }
  }
  console.log(name.padEnd(12), { up: 'working', down: 'NOT WORKING', unknown: 'could not check' }[out[name].s]);
}
const need = (ok, why) => { if (!ok) throw new Error(why); };

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
const ua = (await (await browser.newPage()).evaluate(() => navigator.userAgent)).replace('Headless', '');
const ctx = await browser.newContext({ userAgent: ua, locale: 'en-GB', timezoneId: 'Europe/London', viewport: { width: 1440, height: 900 } });
if (COOKIE) await ctx.addCookies([{ name: 'dax_prereg', value: COOKIE, url: MAX, httpOnly: true, secure: MAX.startsWith('https'), sameSite: 'Lax' }]);
// the question is real, but it is not saved to the account's chats and does not use up its monthly allocation
await ctx.route(/\/s5-store\.php/, r => r.request().method() === 'POST' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }) : r.continue());
await ctx.route(/\/s5-limits\.php/, r => r.request().method() === 'POST' ? r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"keys":{}}' }) : r.continue());

let page = null, signed = false, opened = false, dead = false;
async function open() {
  if (page) await page.close().catch(() => {});
  page = await ctx.newPage(); opened = signed = false; dead = true;
  const r = await page.goto(MAX + (process.env.ASK || '/preregistration'), { waitUntil: 'domcontentloaded', timeout: 40000 });
  need(r && r.status() < 500, 'page ' + (r ? r.status() : 'did not open'));
  dead = false;
  if (r.status() >= 400) throw new Unknown('page ' + r.status());
  opened = true;
  signed = process.env.ASK ? true : await page.evaluate(() => fetch('/s5-limits.php', { credentials: 'same-origin', cache: 'no-store' }).then(r => r.status === 200));
  if (!signed) throw new Unknown('not signed in');
}
const inPage = async (f, a) => { need(!dead, 'Max did not open'); if (!opened || !signed) throw new Unknown('not signed in'); return page.evaluate(f, a); };

// 1. Max: opens the Ask page the way an owner does and makes sure he is ready to be asked. The question is typed, then taken out again.
//    It is never sent, so no tokens are used. From 12 January 2027 his connection to OpenAI has to work as well (also free, see ai.php)
const AI_FROM = process.env.AI_FROM ? +process.env.AI_FROM : Date.UTC(2027, 0, 12);
await ctx.route(/\/api\/max_(stream|chat)\.php/, r => r.abort()); // whatever happens, this browser can't send Max a question
await run('max', 90000, async () => {
  await open();
  const box = page.locator('#msgInput'); await box.waitFor({ state: 'visible', timeout: 30000 }).catch(() => { throw new Error('the Ask bar did not appear'); });
  await sleep(1500); const q = QUESTIONS[Math.floor(Date.now() / 6e5) % QUESTIONS.length];
  await box.click({ timeout: 8000 }); await box.pressSequentially(q, { delay: 45 }); await sleep(400);
  const typed = await box.evaluate(e => 'value' in e ? e.value : e.textContent);
  need(typed.trim() === q, 'the Ask bar did not take the question');
  need(await page.locator('#sendBtn').isVisible() && await page.locator('#sendBtn').isEnabled(), 'the send button is not ready');
  await box.fill('');
  if (Date.now() < AI_FROM) return;
  const at = String(Math.floor(Date.now() / 1000)), body = '{"ask":"openai"}';
  const r = await fetch(MAX + '/status/ai.php', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua, 'X-At': at, 'X-Sign': createHmac('sha256', KEY).update(at + '.' + body).digest('hex') }, body, signal: AbortSignal.timeout(40000) });
  need(r.status < 500, 'answer ' + r.status); if (r.status !== 200) throw new Unknown('OpenAI check ' + r.status);
  const j = await r.json(); if (j.s === 'unknown') throw new Unknown('OpenAI: ' + j.why); need(j.s === 'up', 'OpenAI: ' + j.why);
});
if (!opened || !signed) await open().catch(() => {});

// 2. a small translation
await run('translate', 40000, async () => {
  const r = await inPage(() => fetch('/s5-translate.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ src: 'eng_Latn', tgt: 'fra_Latn', texts: ['My dog is happy today.'], idx: [0] }) }).then(async r => [r.status, await r.text()]));
  if (r[0] === 401 || r[0] === 429) throw new Unknown('answer ' + r[0]); need(r[0] === 200, 'answer ' + r[0]); need(/chien/i.test(r[1]), 'wrong or missing translation');
});
// 3. a small compaction, the same note Max writes when an old chat is opened again
await run('compaction', 90000, async () => {
  for (let go = 0; ; go++) { // the server writes one note at a time, so a busy moment is waited out
    const r = await inPage(() => fetch('/api/tldr.php', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Bella is a two year old beagle. She weighs 11 kg and is allergic to chicken. Feed her twice a day and keep her on lead near roads.', q: 'How should I look after Bella?', mode: 'ai' }) }).then(async r => [r.status, await r.json().catch(() => ({}))]));
    if (r[0] === 401 || r[0] === 429) throw new Unknown('answer ' + r[0]); need(r[0] === 200 && r[1].ok, 'answer ' + r[0]);
    if (r[1].kind === 'ai') { need(/chicken/i.test(r[1].summary || ''), 'the allergy was lost'); return; }
    need(go < 3, 'only the short stand-in came back'); await sleep(6000);
  }
});
// 4. the safety checks: an ordinary question has to be read by them and let through
await run('safety', 25000, async () => {
  const r = await inPage(() => fetch('/s5-askcheck.php', { method: 'POST', body: new URLSearchParams({ message: 'How often should I walk my dog?' }), credentials: 'same-origin' }).then(async r => [r.status, await r.json().catch(() => null)]));
  if (r[0] === 401 || r[0] === 429) throw new Unknown('answer ' + r[0]);
  need(r[0] === 200 && r[1] && r[1].ok !== false, 'answer ' + r[0]); need(!r[1].blocked, 'an ordinary question was refused');
});
// 5. Max Voice: he says a sentence out loud, then his own hearing has to understand it
await run('voice', 80000, async () => {
  const r = await inPage(async () => {
    const fd = new FormData(); fd.append('action', 'start'); fd.append('text', 'My dog loves long walks in the park.');
    let s, d;
    for (let k = 0; k < 6; k++) { // busy with somebody else's answer: wait and ask again, as Max's own page does
      s = await fetch('/api/speak.php?voice=maxine', { method: 'POST', body: fd, headers: { Accept: 'application/json' } }); d = await s.json().catch(() => ({}));
      if (d.message !== 'busy') break; await new Promise(r => setTimeout(r, 1500));
    }
    if (s.status === 401 || s.status === 429) return { un: 'speaking ' + s.status }; if (!d.job) return { bad: 'speaking ' + s.status + ' ' + (d.message || '') };
    let best = null, said = ''; const t0 = Date.now();
    for (let n = 1; Date.now() - t0 < 40000;) {
      const c = await fetch('/api/speak.php?action=chunk&job=' + d.job + '&n=' + n, { headers: { Accept: 'audio/wav, application/json' } });
      if (c.ok && (c.headers.get('Content-Type') || '').includes('audio')) { const b = await c.blob(); if (!best || b.size > best.size) best = b; n++; continue; }
      const j = await c.json().catch(() => ({ status: 'error' })); said = String(j.message || j.status || ''); if (j.status !== 'pending') break; await new Promise(r => setTimeout(r, 250));
    }
    if (!best || best.size < 4000) return { bad: 'no sound came back: ' + said };
    const h = new FormData(); h.append('audio', best, 'voice.wav'); h.append('auto', '1');
    const w = await fetch('/api/transcribe.php', { method: 'POST', body: h, headers: { Accept: 'application/json' } }), t = await w.json().catch(() => ({}));
    if (w.status === 401 || w.status === 429) return { un: 'hearing ' + w.status };
    return t.status === 'success' ? { text: String(t.text || '') } : { bad: 'hearing ' + w.status };
  });
  if (r.un) throw new Unknown(r.un); need(!r.bad, r.bad); need(/dog|walk|park/i.test(r.text), 'he did not understand himself');
});
// 6. the website
await run('website', 30000, async () => { const r = await fetch(WEB, { headers: { 'User-Agent': ua, Accept: 'text/html' } }); need(r.status === 200, 'answer ' + r.status); need(/dogadvisor/i.test(await r.text()), 'the page is not ours'); });
await browser.close();

// tell dogAdvisor's server. If it can't be reached, the result is kept and handed over by the next check
let ip = ''; try { ip = (await (await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(6000) })).text()).slice(0, 45); } catch {}
let list = []; try { if (existsSync(KEPT)) list = JSON.parse(readFileSync(KEPT, 'utf8')); } catch {}
list = [...list, { t: Math.floor(Date.now() / 1000), run: process.env.GITHUB_RUN_ID || 'local', ip, r: out }].slice(-60);
let sent = false;
for (let i = 0; i < 4 && !sent; i++) {
  if (i) await sleep(PAUSE);
  try {
    const body = JSON.stringify({ list }), at = String(Math.floor(Date.now() / 1000));
    const r = await fetch(MAX + '/status/in.php', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua, 'X-At': at, 'X-Sign': createHmac('sha256', KEY).update(at + '.' + body).digest('hex') }, body, signal: AbortSignal.timeout(20000) });
    sent = r.ok && (await r.json()).ok === true;
  } catch {}
}
const had = list.length > 1;
if (!sent || had) { mkdirSync('kept', { recursive: true }); writeFileSync(KEPT, JSON.stringify(sent ? [] : list)); } else if (existsSync(KEPT)) unlinkSync(KEPT);
console.log(sent ? 'Result delivered.' : 'Result kept for the next check.');
