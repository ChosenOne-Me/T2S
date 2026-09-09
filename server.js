const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const cheerio = require('cheerio');
const robotsParser = require('robots-parser');

const USER_AGENT = 'NovelForgeBot/1.0 (+respectful-research-tool; contact: set-your-contact-email)';
const MIN_REQUEST_GAP_MS = 1500;
let lastRequestAt = 0;

async function politeDelay() {
  const now = Date.now();
  const wait = Math.max(0, MIN_REQUEST_GAP_MS - (now - lastRequestAt));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastRequestAt = Date.now();
}

async function getRobots(origin) {
  try {
    const res = await fetch(origin + '/robots.txt', { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return null;
    const txt = await res.text();
    return robotsParser(origin + '/robots.txt', txt);
  } catch (e) {
    return null;
  }
}

async function isAllowed(url) {
  const u = new URL(url);
  const origin = `${u.protocol}//${u.host}`;
  const robots = await getRobots(origin);
  if (!robots) return { allowed: true, reason: 'robots.txt unavailable — proceeding cautiously' };
  const allowed = robots.isAllowed(url, USER_AGENT);
  return { allowed: allowed !== false, reason: allowed === false ? 'Disallowed by robots.txt' : 'Allowed by robots.txt' };
}

function looksGated(html, status) {
  if (status === 401 || status === 403 || status === 429) return true;
  const lower = html.toLowerCase();
  return (
    lower.includes('captcha') ||
    lower.includes('please log in') ||
    lower.includes('please login') ||
    (lower.includes('cloudflare') && lower.includes('checking your browser')) ||
    lower.includes('access denied')
  );
}

async function fetchPage(url) {
  await politeDelay();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9' },
    redirect: 'follow'
  });
  const html = await res.text();
  return { status: res.status, html };
}

function canHandle(url) {
  try {
    const u = new URL(url);
    return u.host.includes('scribblehub.com');
  } catch {
    return false;
  }
}

async function analyze(url) {
  const permission = await isAllowed(url);
  if (!permission.allowed) return { status: 'blocked', reason: permission.reason };

  const { status, html } = await fetchPage(url);
  if (looksGated(html, status)) {
    return { status: 'manual_import_required', reason: 'Page appears to require login/CAPTCHA or blocked the request. Please paste the content manually.' };
  }
  if (status >= 400) return { status: 'error', reason: `Source returned HTTP ${status}` };

  const $ = cheerio.load(html);
  const title = $('.fic_title').first().text().trim() || $('meta[property="og:title"]').attr('content') || null;
  const author = $('.auth_name_fic').first().text().trim() || null;
  const description = $('.wi_fic_desc').first().text().trim() || null;

  const chapters = [];
  $('.toc_w .toc_a').each((i, el) => {
    const $el = $(el);
    const href = $el.attr('href');
    const chapTitle = $el.find('.toc_a').text().trim() || $el.text().trim();
    if (href) chapters.push({ number: i + 1, title: chapTitle || `Chapter ${i + 1}`, url: href.startsWith('http') ? href : null });
  });

  if (!title && chapters.length === 0) {
    return { status: 'manual_import_required', reason: 'Could not confidently parse this page. Please paste the content manually.' };
  }

  return { status: 'ok', novel: { title, author, description, source: 'ScribbleHub', sourceUrl: url }, chapters };
}

async function getChapter(chapterUrl) {
  const permission = await isAllowed(chapterUrl);
  if (!permission.allowed) return { status: 'blocked', reason: permission.reason };

  const { status, html } = await fetchPage(chapterUrl);
  if (looksGated(html, status)) {
    return { status: 'manual_import_required', reason: 'Chapter page requires login/CAPTCHA, or the request was blocked.' };
  }
  if (status >= 400) return { status: 'error', reason: `Source returned HTTP ${status}` };

  const $ = cheerio.load(html);
  const container = $('.chp_raw').first();
  if (container.length === 0) {
    return { status: 'manual_import_required', reason: 'Chapter body not found — page structure may have changed. Please paste manually.' };
  }

  container.find('script, style, .adv, .ads, iframe').remove();
  const text = container.text().replace(/\n{3,}/g, '\n\n').trim();
  const wordCount = text.split(/\s+/).filter(Boolean).length;

  return { status: 'ok', text, wordCount };
}

async function getMultipleChapters(chapterUrls, onProgress) {
  const results = [];
  for (let i = 0; i < chapterUrls.length; i++) {
    const r = await getChapter(chapterUrls[i]);
    results.push({ url: chapterUrls[i], ...r });
    if (onProgress) onProgress(i + 1, chapterUrls.length);
  }
  return results;
}

const app = express();
app.use(cors());
app.use(express.json());

const adapters = [{ id: 'scribblehub', canHandle, analyze, getChapter, getMultipleChapters }];
function findAdapter(url) { return adapters.find(a => a.canHandle(url)); }

app.post('/api/analyze', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ status: 'error', reason: 'Missing "url" in request body.' });
  const adapter = findAdapter(url);
  if (!adapter) return res.json({ status: 'manual_import_required', reason: 'No adapter available for this source. Please paste the content manually.' });
  try {
    res.json(await adapter.analyze(url));
  } catch (err) {
    console.error('analyze error:', err.message);
    res.status(500).json({ status: 'error', reason: 'Unexpected error while analyzing the URL.' });
  }
});

app.post('/api/chapter', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ status: 'error', reason: 'Missing "url" in request body.' });
  const adapter = findAdapter(url);
  if (!adapter) return res.json({ status: 'manual_import_required', reason: 'No adapter available for this source.' });
  try {
    res.json(await adapter.getChapter(url));
  } catch (err) {
    console.error('chapter fetch error:', err.message);
    res.status(500).json({ status: 'error', reason: 'Unexpected error while fetching the chapter.' });
  }
});

app.post('/api/chapters', async (req, res) => {
  const { urls } = req.body || {};
  if (!Array.isArray(urls) || urls.length === 0) return res.status(400).json({ status: 'error', reason: 'Missing "urls" array in request body.' });
  const adapter = findAdapter(urls[0]);
  if (!adapter) return res.json({ status: 'manual_import_required', reason: 'No adapter available for this source.' });
  try {
    res.json({ status: 'ok', results: await adapter.getMultipleChapters(urls) });
  } catch (err) {
    console.error('chapters fetch error:', err.message);
    res.status(500).json({ status: 'error', reason: 'Unexpected error while fetching chapters.' });
  }
});

app.get('/health', (req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`NovelForge backend listening on http://localhost:${PORT}`));
