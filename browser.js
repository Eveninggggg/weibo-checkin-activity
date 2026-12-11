/**
 * 浏览器核心 · 微博活动任务工程
 *
 * 复用已验证的两条关键结论：
 *   1) Cookie 必须按域拆分注入（.weibo.com / .weibo.cn），否则 SUB 被覆盖 → 误判未登录。
 *   2) 所有读写请求必须从「页面上下文」用页面内 fetch 发起并带 X-XSRF-TOKEN，
 *      纯 Node HTTP 会被风控拦截（403 / errno 100015）。
 *
 * 本模块只负责能力封装，不含任何业务逻辑；每个任务模块自行 open()/close()。
 */
const { chromium } = require('playwright');

const ORIGIN = 'https://m.weibo.cn';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

/** Cookie 域分配规则（与签到工程一致，实测可正常登录） */
const COOKIE_DOMAINS = {
  comOnly: ['SCF', 'ALF', 'SSOLoginState', 'WEIBOCN_FROM', 'MLOGIN'],
  both: ['XSRF-TOKEN', 'WBPSESS'],
};

/** Cookie 字符串 → Playwright cookie 数组（按域正确分配 + 去重） */
function parseCookies(cookieStr) {
  const pairs = String(cookieStr || '')
    .split(';').map(s => s.trim()).filter(Boolean)
    .map(kv => {
      const i = kv.indexOf('=');
      if (i <= 0) return null;
      return { name: kv.slice(0, i).trim(), value: kv.slice(i + 1).trim() };
    }).filter(Boolean);

  const both = new Set(COOKIE_DOMAINS.both);
  const out = [];
  for (const { name, value } of pairs) {
    if (COOKIE_DOMAINS.comOnly.includes(name)) {
      out.push({ name, value, domain: '.weibo.com', path: '/' });
    } else if (both.has(name)) {
      out.push({ name, value, domain: '.weibo.com', path: '/' });
      out.push({ name, value, domain: '.weibo.cn', path: '/' });
    } else {
      out.push({ name, value, domain: '.weibo.cn', path: '/' });
    }
  }
  const seen = new Map();
  for (const c of out) seen.set(`${c.domain}|${c.name}`, c);
  return [...seen.values()];
}

function safeStr(v, max) {
  try {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return String(s == null ? '' : s).slice(0, max || 200);
  } catch (e) {
    return String(v == null ? '' : v).slice(0, max || 200);
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, Math.max(0, ms))); }

/** [min,max] 区间随机毫秒 */
function randGap(min, max) {
  const lo = Math.max(0, Number(min) || 0);
  const hi = Math.max(lo, Number(max) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/**
 * 打开一个已登录的移动端页面上下文。
 * 调用方负责在结束时 ctx.close() / 关闭由 runWithPage 统一管理。
 */
async function openContext(cookieStr, opt = {}) {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const ctx = await browser.newContext({
    userAgent: UA_MOBILE,
    viewport: { width: opt.width || 390, height: opt.height || 844 },
    locale: 'zh-CN',
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await ctx.addCookies(parseCookies(cookieStr));
  const page = await ctx.newPage();
  return { browser, ctx, page };
}

/** 统一包裹：打开→执行 fn→关闭，异常也保证关闭 */
async function runWithPage(cookieStr, fn, opt = {}) {
  const { browser, ctx, page } = await openContext(cookieStr, opt);
  try {
    return await fn(page, ctx);
  } finally {
    await browser.close().catch(() => {});
  }
}

/** 页面上下文 GET（等价真人浏览，返回 JSON） */
async function pageFetch(page, url) {
  return page.evaluate(async (u) => {
    try {
      const r = await fetch(u, {
        credentials: 'include',
        headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' },
      });
      let t = '';
      try { t = await r.text(); } catch (e) { t = ''; }
      if (typeof t !== 'string') t = String(t == null ? '' : t);
      let d = null;
      try { d = JSON.parse(t); } catch (e) { d = null; }
      return { status: r.status, data: d, raw: t.slice(0, 300) };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }, url);
}

/** 页面上下文 POST（带 XSRF-TOKEN，表单编码） */
async function pagePost(page, url, params) {
  return page.evaluate(async ({ u, p }) => {
    try {
      const xsrf = (document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1] || '';
      const r = await fetch(u, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json, text/plain, */*',
          'X-Requested-With': 'XMLHttpRequest',
          'X-XSRF-TOKEN': xsrf,
        },
        body: new URLSearchParams(p).toString(),
      });
      let t = '';
      try { t = await r.text(); } catch (e) { t = ''; }
      let d = null;
      try { d = JSON.parse(t); } catch (e) { d = null; }
      return { status: r.status, data: d, raw: t.slice(0, 300) };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }, { u: url, p: params });
}

/**
 * 真人式浏览一个 URL：打开→停留→滚动若干次→停留→（可选）返回。
 * 用于「浏览热搜」「浏览超话帖」这类需要页面计时的任务。
 */
async function browseUrl(page, url, opt = {}) {
  const stayMs = Number.isFinite(opt.stayMs) ? opt.stayMs : 4000;
  const scrolls = Number.isFinite(opt.scrolls) ? opt.scrolls : 3;
  const log = typeof opt.log === 'function' ? opt.log : () => {};
  const out = { ok: false, url, status: 0, scrolls: 0, error: '' };
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    out.status = resp ? resp.status() : 0;
    await sleep(Math.min(stayMs, 1500));
    for (let i = 0; i < scrolls; i++) {
      await page.evaluate(() => window.scrollBy(0, 500 + Math.floor(Math.random() * 400))).catch(() => {});
      out.scrolls += 1;
      await sleep(randGap(600, 1400));
    }
    await sleep(Math.max(0, stayMs - 1500));
    out.ok = true;
    log(`    浏览 ${url.slice(0, 70)} → HTTP ${out.status}，滚动 ${out.scrolls} 次`);
  } catch (e) {
    out.error = safeStr(e.message || e, 120);
    log(`    ❌ 浏览失败 ${url.slice(0, 70)}: ${out.error}`);
  }
  return out;
}

/** 检测当前页面是否已登录（未登录时任务无意义，直接跳过该账号） */
async function isLoggedIn(page, log = () => {}) {
  try {
    const r = await pageFetch(page, ORIGIN + '/api/config');
    // 实际结构：{ok:1, data:{login:true, uid:...}}；兼容直接 {login:true}
    const login = r && r.data && (r.data.data ? r.data.data.login : r.data.login);
    const uid = r && r.data && r.data.data && r.data.data.uid;
    log(`  登录态检查: ${login ? '已登录 ✅' : '未登录 ❌'}${uid ? ' (uid=' + uid + ')' : ''}`);
    return !!login;
  } catch (e) {
    log(`  登录态检查异常，按已登录继续: ${safeStr(e.message || e, 80)}`);
    return true; // 信号不明时保守继续，避免在接口偶发失败时误跳过
  }
}

module.exports = {
  ORIGIN, UA_MOBILE,
  parseCookies, safeStr, sleep, randGap,
  openContext, runWithPage, pageFetch, pagePost, browseUrl, isLoggedIn,
};
