/**
 * 五个活动任务模块 —— 全部基于页面上下文请求，彼此独立、可单独开关。
 *
 * 任务清单（来自活动需求）：
 *   1) 浏览三个热搜（打开停留几秒退出）
 *   2) 发帖（带话题标签，可配）
 *   3) 签到（超话列表可配）
 *   4) 转发（固定帖 mid 列表可配）
 *   5) 浏览超话帖（翻几下返回）
 *
 * 每个函数签名统一：async (page, opt) => 结果对象
 *   opt.log: 日志函数；opt.dryRun: true=只预览不执行写操作
 * 写操作（发帖/签到/转发）在 dryRun 下不真正发出。
 */
const {
  ORIGIN, pageFetch, pagePost, browseUrl, sleep, randGap, safeStr,
} = require('./browser');

/** 热搜榜接口（移动端 realtimehot）。返回 [{ word, url/scheme }] */
const HOTSEARCH_API = ORIGIN + '/api/container/getIndex?containerid=106003type%3D25&t=3&disable_hot=1&filter_type=realtimehot';
/** 关注超话列表（翻页） */
const FOLLOW_API = ORIGIN + '/api/container/getIndex?containerid=100803_-_followsuper';
// 关注超话列表最大翻页数：此接口单页约 10 个，且只认 since_id 游标（不认 page）。
// 关注超话多时目标可能排很后面，旧版写死 5 页导致拉不到→签到失败。默认 20 页够用，可配。
const DEFAULT_MAX_LIST_PAGES = 20;

/** 从热搜响应里提取词条（兼容多种卡片结构），返回 [{ word, url }] */
function extractHotWords(data) {
  const out = [];
  const cards = (data && data.data && data.data.cards) || [];
  for (const card of cards) {
    const group = card.card_group || (card.card_items || []);
    for (const item of group) {
      const word = (item && (item.desc || item.title_sub || item.word)) || '';
      // 热搜条目通常有 scheme 或 url；置顶项 desc 常为"置顶"
      let url = '';
      if (item && item.scheme) url = item.scheme;
      else if (item && item.url) url = item.url;
      if (!word || String(word).trim() === '置顶') continue;
      out.push({ word: String(word).trim(), url: String(url || '') });
    }
  }
  // 去重
  const seen = new Set();
  return out.filter(x => {
    if (seen.has(x.word)) return false;
    seen.add(x.word); return true;
  });
}

/** 解析 containerid（兼容标准 = 与 URL 编码 %3D 两种格式） */
function parseCid(s) {
  const str = String(s || '');
  // 兼容 cid 新格式「100808 + 字母数字混合」(如梓渝 100808b605a0014c09819072d77e8e4798710b)
  let m = str.match(/containerid=(100808[0-9a-z]+)/i) || str.match(/containerid%3D(100808[0-9a-z]+)/i);
  if (!m) m = str.match(/(100808[0-9a-z]{6,})/i);
  return m ? m[1] : '';
}

/** 从关注超话列表提取 [{name, cid, scheme, canCheckin}]（翻页） */
function extractTopics(data) {
  const out = [];
  const cards = (data && data.data && data.data.cards) || [];
  const seen = new Set();
  for (const card of cards) {
    // 兼容两种卡片结构：card_group 内的 item，以及 card 本身就是超话卡片
    const items = [];
    if (Array.isArray(card.card_group)) items.push(...card.card_group);
    if (card.title_sub) items.push(card);
    for (const item of items) {
      if (!item || !item.title_sub) continue;
      const name = String(item.title_sub).trim();
      if (seen.has(name)) continue;
      const btns = Array.isArray(item.buttons) ? item.buttons : [];

      // 按钮文案多字段兼容（name/title/text），签到 scheme 优先用带签名的按钮 scheme
      let canCheckin = false, scheme = '';
      let status = '未知';
      for (const btn of btns) {
        const nm = String((btn && (btn.name || btn.title || btn.text)) || '');
        if (nm === '签到' || (nm.indexOf('签到') !== -1 && nm.indexOf('已') === -1)) {
          canCheckin = true;
          scheme = String((btn && (btn.scheme || btn.url)) || '');
          status = '可签到';
          break;
        }
        if (nm.indexOf('已签') !== -1 || nm.indexOf('明日再来') !== -1) {
          status = '已签到';
          break;
        }
      }

      const cardScheme = String(item.scheme || '');
      // cid：卡片 scheme → 按钮 scheme → item.containerid/id 兜底
      let cid = parseCid(cardScheme) || parseCid(scheme) ||
                parseCid(item.containerid || item.id);
      // 没有按钮但卡片 scheme 像签到入口：保底当作可签到（scheme 就是入口）
      if (!canCheckin && status === '未知' && /containerid(%3D|=)100808[0-9a-z]+/i.test(cardScheme)) {
        canCheckin = true;
        scheme = cardScheme;
        status = '可签到(保底)';
      }

      const gotoScheme = scheme || cardScheme; // 签到 scheme：按钮的优先（带签名）
      seen.add(name);
      out.push({ name, cid, scheme: gotoScheme, canCheckin, status });
    }
  }
  return out;
}

/** 分页拉取关注超话全量（since_id 游标翻页；此接口不认 page） */
async function fetchAllTopics(page, log = () => {}, opt = {}) {
  const maxPages = Number.isFinite(opt.maxPages) ? Math.max(1, opt.maxPages) : DEFAULT_MAX_LIST_PAGES;
  const all = [];
  const seen = new Set();
  let sinceId = '';
  let emptyStreak = 0; // 连续空页计数：容忍偶发空页，避免目标超话在更后面却被提前截断
  for (let pg = 1; pg <= maxPages; pg++) {
    const url = FOLLOW_API + (sinceId ? '&since_id=' + encodeURIComponent(sinceId) : '');
    const r = await pageFetch(page, url);
    if (!r.data || r.data.ok !== 1) {
      if (pg === 1) log(`  ⚠️ 关注超话列表拉取失败（HTTP ${r.status || '无'}）`);
      break;
    }
    const ts = extractTopics(r.data);
    if (!ts.length) {
      emptyStreak += 1;
      if (emptyStreak >= 2) break; // 连续两页空才停
    } else {
      emptyStreak = 0;
    }
    for (const t of ts) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      all.push(t);
    }
    // 下一页游标：取 data.cardlistInfo.since_id，空 = 到底；游标不变 = 防死循环
    const nextSince = String(
      (r.data.data && r.data.data.cardlistInfo && r.data.data.cardlistInfo.since_id) || ''
    );
    if (!nextSince || nextSince === sinceId) break;
    sinceId = nextSince;
    await sleep(randGap(400, 800));
  }
  return all;
}

/**
 * 从「单条微博链接」直接提取 mid —— 支持用户以后直接配这种链接：
 *   https://weibo.com/8010704459/5374687947260799
 *   https://m.weibo.cn/detail/5374687947260799
 *   https://m.weibo.cn/status/5374687947260799
 *   或纯数字 mid
 * 返回 mid 字符串；解析不出返回空串。
 */
function extractMid(x) {
  const s = String(x || '').trim();
  if (/^\d+$/.test(s)) return s;                                   // 纯数字 mid
  const m1 = s.match(/weibo\.com\/\d+\/(\d+)/);                    // weibo.com/uid/mid
  const m2 = s.match(/\/(?:detail|status)\/(\d+)/);                // m.weibo.cn/detail|status/mid
  const m3 = s.match(/[?&]id=(\d+)/);                              // ?id=mid
  return (m1 || m2 || m3 || [])[1] || '';
}

/** 超话名匹配：精确；* 前缀表示模糊 */
function nameMatch(name, list) {
  const arr = (list || []).map(s => String(s).trim()).filter(Boolean);
  if (!arr.length) return true;
  const n = String(name || '').trim();
  return arr.some(a => a.startsWith('*') ? n.includes(a.slice(1)) : n === a);
}

/**
 * 任务1：浏览三个热搜（真实打开热搜榜 → 点词条 → 停留几秒 → 返回）
 *
 * 实测：直接打开 https://weibo.com/p/106003type=25&t=3&disable_hot=1&filter_type=realtimehot
 *       会跳到 m.weibo.cn 并渲染真实热搜榜；词条是 .main-text.m-text-cut，
 *       点击后跳到话题页 search?...q=#词条# —— 这才是真正的"浏览热搜"。
 *       （纯 API containerid=106003type=25 会返回 -100，不可用。）
 *
 * opt.hotCount: 浏览条数（默认3）
 * opt.hotPageUrl: 热搜榜页面地址（默认上面那条，可配）
 * opt.hotWords: 可选，指定词条；配了就不从榜单抓，直接按词打开话题页
 * opt.stayMs: 每条停留毫秒
 */
const DEFAULT_HOT_PAGE = 'https://weibo.com/p/106003type=25&t=3&disable_hot=1&filter_type=realtimehot';

async function browseHotSearch(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const n = Number.isFinite(opt.hotCount) ? Math.max(0, opt.hotCount) : 3;
  const res = { task: '浏览热搜', ok: false, items: [], error: '' };
  const hotPage = String(opt.hotPageUrl || DEFAULT_HOT_PAGE).trim();

  // 指定了词条就直接用；否则打开热搜榜抓前 N 个词条
  const specified = (opt.hotWords || []).map(s => String(s).trim()).filter(Boolean);
  let words = specified.slice(0, n);

  if (!words.length) {
    // 打开热搜榜页面，提取词条
    const resp = await page.goto(hotPage, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
    await sleep(3000);
    const realWords = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.main-text.m-text-cut'))
        .map(e => (e.innerText || '').trim().replace(/\s+/g, ' '))
        .filter(Boolean)
    ).catch(() => []);
    // 去重
    const seen = new Set();
    words = realWords.filter(w => { if (seen.has(w)) return false; seen.add(w); return true; }).slice(0, n);
    log(`  热搜榜 HTTP ${resp ? resp.status() : '?'}，抓到词条 ${realWords.length} 个，取前 ${words.length} 个`);
  } else {
    log(`  热搜词来自配置: ${words.join(' / ')}`);
  }

  if (!words.length) {
    res.error = '热搜榜没抓到词条（可配 hotWords 指定）';
    log(`  ⚠️ ${res.error}`);
    return res;
  }

  if (dryRun) {
    res.items = words.map(w => ({ word: w, dryRun: true }));
    res.ok = true;
    log(`  DRY-RUN 将浏览热搜: ${words.join(' / ')}`);
    return res;
  }

  for (const word of words) {
    try {
      const url = ORIGIN + '/search?containerid=' + encodeURIComponent('100103type=1&t=10&q=#' + word + '#');
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // 活动规则：点击热搜词浏览满 10s 才计数。这里按实际经过时间兜底，
      // 保证每条至少停留 stayMs（下限 10 秒），期间滚动模拟真人浏览。
      const stayMs = Math.max(10000, opt.stayMs || 10000);
      const started = Date.now();
      let loops = 0;
      while (Date.now() - started < stayMs) {
        await page.evaluate((i) => window.scrollBy(0, 280 + (i % 3) * 160), loops).catch(() => {});
        loops++;
        await sleep(randGap(700, 1200));
      }
      res.items.push({ word, ok: true, status: 200, stayedMs: Date.now() - started });
      log(`    ✅ 浏览热搜「${word}」停留 ${((Date.now() - started) / 1000).toFixed(1)}s → ${page.url().slice(0, 60)}`);
    } catch (e) {
      res.items.push({ word, ok: false, error: safeStr(e.message || e, 100) });
      log(`    ❌ 浏览热搜「${word}」失败: ${safeStr(e.message || e, 100)}`);
    }
    await sleep(randGap(800, 1600));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

/**
 * 搜索超话拿完整 cid（containerid=100808xxxxxxxx32位）
 * 用于发帖归入超话；关注列表里的 id 常被截断，必须走搜索拿全。
 */
async function findSuperTopicCid(page, name, log = () => {}) {
  const q = String(name || '').trim();
  if (!q) return null;
  const url = ORIGIN + '/api/container/getIndex?containerid=' +
    encodeURIComponent('100103type=1&q=') + encodeURIComponent(q);
  const r = await pageFetch(page, url);
  const cards = (r.data && r.data.data && r.data.data.cards) || [];
  for (const c of cards) {
    const j = JSON.stringify(c);
    const m = j.match(/100808[a-f0-9]{24,32}/g);
    if (m && m.length) {
      // 取出现在次数最多或第一个完整 32 位 id
      const full = m.find(x => x.length >= 32) || m[0];
      log(`  超话「${q}」cid = ${full}`);
      return full;
    }
  }
  return null;
}

/**
 * 任务2：发帖（带话题标签 + 归入指定超话）
 * opt.postTopicTags: 话题标签数组，如 ['#微博年度星光人物#','#我担全肯定#']，拼在正文前
 * opt.postSuperTopic: 要归入的超话名（如"微博年度推荐"）。配了就自动搜 cid、加超话标+topic_id。
 * opt.postSuperCid: 也可直接给定完整 cid（100808...），优先于按名字搜索。
 * opt.postTexts: 文案池（随机抽1条）；opt.postFixed: 固定前缀词；opt.postN: 发帖条数
 */
async function postStatus(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const n = Number.isFinite(opt.postN) ? Math.max(0, opt.postN) : 1;
  const tags = (opt.postTopicTags || []).map(s => String(s).trim()).filter(Boolean);
  const texts = (opt.postTexts || []).map(s => String(s).trim()).filter(Boolean);
  const fixed = String(opt.postFixed || '').trim();
  const superTopic = String(opt.postSuperTopic || '').trim();
  // variants：每条帖子单独指定话题/文案，按序取（用于一条话题一个帖）
  const superTagFirst = !!opt.postSuperTagFirst; // 超话标放正文最前（默认放末尾）
  const variants = (opt.postVariants || []).map(v => ({
    tags: ((v && v.tags) || []).map(s => String(s).trim()).filter(Boolean),
    text: String((v && v.text) || '').trim(),
    texts: ((v && v.texts) || []).map(s => String(s).trim()).filter(Boolean),
    fixed: String((v && v.fixed) || '').trim(),
    // 单条变体可覆盖全局 superTagFirst（用于某条帖保持超话标在末尾）
    superTagFirst: (v && v.superTagFirst === undefined) ? null : !!v.superTagFirst,
  })).filter(v => v.tags.length || v.text || v.texts.length || v.fixed);
  const res = { task: '发帖', ok: false, items: [], error: '' };

  // 归入超话：拿到完整 cid
  let cid = String(opt.postSuperCid || '').trim();
  if (superTopic && !cid) cid = await findSuperTopicCid(page, superTopic, log) || '';
  if (superTopic && !cid) log(`  ⚠️ 未找到超话「${superTopic}」的 cid，将以普通微博发帖`);

  const body = (i) => {
    const superTag = superTopic ? `#${superTopic}[超话]#` : '';
    // 当前帖的超话标位置：变体级覆盖 > 全局配置
    let tagFirst = superTagFirst;
    if (variants.length) {
      const vf = variants[i % variants.length].superTagFirst;
      if (vf !== null) tagFirst = vf;
    }
    const parts = [];
    if (tagFirst && superTag) parts.push(superTag); // 超话标最前
    if (variants.length) {
      // 有 variants：第 i 条用第 i 个变体（超出则循环），一条一个话题
      const v = variants[i % variants.length];
      if (v.tags.length) parts.push(v.tags.join(' '));
      if (v.fixed) parts.push(v.fixed);
      const line = v.text ? v.text : (v.texts.length ? v.texts[Math.floor(Math.random() * v.texts.length)] : '');
      if (line) parts.push(line);
    } else {
      const pick = texts.length ? texts[Math.floor(Math.random() * texts.length)] : '';
      if (tags.length) parts.push(tags.join(' '));       // 话题标签在前
      if (fixed) parts.push(fixed);
      if (pick) parts.push(pick);
    }
    if (!tagFirst && superTag) parts.push(superTag); // 默认放末尾
    return parts.join(' ');
  };

  const params = (i) => {
    const p = { content: body(i), visible: '0' };
    if (cid) {
      p.topic_id = `1022:${cid}`;
      p.containerid = `230283${cid.replace(/^100808/, '')}`;
    }
    return p;
  };

  if (dryRun) {
    for (let i = 0; i < n; i++) log(`  DRY-RUN 将发帖${superTopic ? '到「' + superTopic + '」' : ''}: ${body(i).slice(0, 100)}`);
    res.items = Array.from({ length: n }, (_, i) => ({ dryRun: true, text: body(i), cid }));
    res.ok = true;
    return res;
  }

  for (let i = 0; i < n; i++) {
    const p = params(i);
    const pr = await pagePost(page, ORIGIN + '/api/statuses/update', p);
    const ok = !!(pr.data && pr.data.ok === 1);
    const id = String(((pr.data || {}).data || {}).id || '');
    res.items.push({ ok, content: p.content, id, cid, error: ok ? '' : safeStr(pr.data || pr.raw || pr.error, 150) });
    log(`  ${ok ? '✅ 发帖成功' : '❌ 发帖失败'}${superTopic ? '「' + superTopic + '」' : ''} (${i + 1}/${n}): ${p.content.slice(0, 60)}${ok ? '' : ' | ' + safeStr(pr.data || pr.raw, 100)}`);
    if (i < n - 1) await sleep(randGap(opt.gapMinMs || 3000, opt.gapMaxMs || 8000));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

/**
 * 任务3：签到（超话列表可配）
 * opt.signTopics: 要签到的超话名数组。为空=签全部已关注且可签的。
 *   支持 * 前缀模糊。签到走「关注超话列表」里的 scheme（页面上下文）。
 */
async function checkinTopics(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const want = (opt.signTopics || []).map(s => String(s).trim()).filter(Boolean);
  const res = { task: '签到', ok: false, items: [], error: '' };

  const all = await fetchAllTopics(page, log, { maxPages: opt.listMaxPages });
  // 【诊断日志】把实际拉到的超话名 + 白名单 + 命中结果打出来，一眼定位"签到失败"原因
  log(`  [诊断] 本次拉到关注超话 ${all.length} 个 → [${all.map(t => t.name).join('、')}]`);
  log(`  [诊断] 签到白名单 = [${want.join('、') || '空(签全部)'}]`);
  log(`  关注超话共 ${all.length} 个，可签到 ${all.filter(t => t.canCheckin).length} 个`);
  const targets = all.filter(t => t.canCheckin && nameMatch(t.name, want));
  log(`  命中待签 ${targets.length} 个${want.length ? '（白名单: ' + want.join(',') + '）' : ''}`);
  // 命中但不可签的，单独打状态，便于判断是"已签过"还是"字段没识别"
  for (const t of all.filter(x => want.length && nameMatch(x.name, want) && !x.canCheckin)) {
    log(`  [诊断] 「${t.name}」命中白名单但状态=${t.status || '未知'}（已签过或按钮字段异常，不会重复签）`);
  }

  if (!targets.length) {
    res.error = '没有命中可签到的超话';
    log(`  ⚠️ ${res.error}`);
    return res;
  }

  if (dryRun) {
    res.items = targets.map(t => ({ name: t.name, dryRun: true }));
    res.ok = true;
    log(`  DRY-RUN 将签到: ${targets.map(t => t.name).join(' / ')}`);
    return res;
  }

  for (const t of targets) {
    const url = t.scheme && /^https?:\/\//.test(t.scheme) ? t.scheme : (ORIGIN + t.scheme);
    const r = await pageFetch(page, url);
    const ok = !!(r.data && r.data.ok === 1);
    res.items.push({ name: t.name, ok, error: ok ? '' : safeStr(r.data || r.raw || r.error, 120) });
    log(`  ${ok ? '✅ 签到成功' : '❌ 签到失败'}「${t.name}」${ok ? '' : ': ' + safeStr(r.data || r.raw, 100)}`);
    await sleep(randGap(opt.gapMinMs || 1000, opt.gapMaxMs || 2500));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

/**
 * 从「源微博链接」解析出里面的目标帖 mid（可配置，用户定时更新源链接即可）。
 *
 * 源微博正文形如：
 *   评论转发任务…颗粒：<a href="https://weibo.com/8010704459/5374687947260799">网页链接</a>
 *   椰子渝<a href="...">… 洛洛<a href="...">… 猫绒眠<a href="...">…
 *   👉微博之夜任务流程：<a href="...">
 * 规则：抓正文 HTML 里所有 weibo.com/<uid>/<mid> 链接，排除含「任务流程/流程/说明」的段落，
 *       按出现顺序取前 max 条，并尽量保留链接前的昵称作备注。
 *
 * @param page 页面上下文（已登录）
 * @param sourceUrl 源微博链接（PC weibo.com 或 m.weibo.cn 均可）
 * @param opt { max: 取几条(默认4), excludeKeywords: 排除词, log }
 * @returns { ok, mids:[{mid,label,url}], error }
 */
async function parseSourceMids(page, sourceUrl, opt = {}) {
  const log = opt.log || (() => {});
  const max = Number.isFinite(opt.max) ? Math.max(0, opt.max) : 4;
  const exclude = opt.excludeKeywords || ['任务流程', '流程', '任务说明', '说明'];
  const res = { ok: false, mids: [], error: '' };

  // 从链接里提取微博 id：weibo.com/uid/MID 或 m.weibo.cn/detail/MID 或 ?id=MID
  let id = '';
  const m1 = String(sourceUrl || '').match(/weibo\.com\/\d+\/(\d+)/);
  const m2 = String(sourceUrl || '').match(/[?&]id=(\d+)/);
  const m3 = String(sourceUrl || '').match(/\/detail\/(\d+)/);
  id = (m1 || m2 || m3 || [])[1] || '';
  if (!id) {
    res.error = '源链接里解析不出微博 id: ' + String(sourceUrl).slice(0, 80);
    return res;
  }

  const r = await pageFetch(page, ORIGIN + '/statuses/show?id=' + id);
  const d = r.data && r.data.data;
  if (!d || !d.text) {
    res.error = '源微博拉取失败: ' + safeStr(r.data || r.raw || r.error, 120);
    log(`  ⚠️ ${res.error}`);
    return res;
  }

  const html = String(d.text);
  // 用正则抓「标签前的昵称 + <a ... href="weibo.com/uid/mid">」，跳到下一个 <br />
  const re = /([^<>Br]{0,12})<a[^>]+href="https?:\/\/weibo\.com\/\d+\/(\d+)"[^>]*>/gi;
  const seen = new Set();
  let match;
  while ((match = re.exec(html)) !== null) {
    const label = String(match[1] || '').replace(/[：:\s\u00a0]/g, '').trim();
    const mid = match[2];
    // 排除「任务流程」类说明帖：看该 <a> 往前一段文本
    const ctx = html.slice(Math.max(0, match.index - 20), match.index);
    if (exclude.some(k => ctx.includes(k) || label.includes(k))) continue;
    if (seen.has(mid)) continue;
    seen.add(mid);
    res.mids.push({ mid, label, url: `https://weibo.com/${d.user ? d.user.id : ''}/${mid}` });
  }

  if (!res.mids.length) {
    res.error = '源微博正文里没解析到目标帖链接';
    log(`  ⚠️ ${res.error}`);
    return res;
  }
  res.mids = res.mids.slice(0, max);
  res.ok = true;
  log(`  源微博解析到 ${res.mids.length} 条目标帖: ${res.mids.map(x => x.label ? x.label + '(' + x.mid + ')' : x.mid).join(' / ')}`);
  return res;
}

/**
 * 任务4：转发固定帖（mid 列表可配，或从源微博链接自动解析）
 * opt.repostMids: 手动固定 mid 数组（优先级最高）
 * opt.repostSourceUrl: 源微博链接；配了就自动解析其中的 mid（配合 parseSourceMids）
 * opt.repostMax: 从源链接最多取几条（默认4）
 * opt.repostText / opt.repostTexts: 转发文案（固定或随机池）
 */
async function repostFixed(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const res = { task: '转发固定帖', ok: false, items: [], error: '' };

  // 目标 mid：手动列表优先（可直接放 weibo.com/uid/mid 链接）；否则从源链接解析
  // 不去重：同一链接重复填几次就转发几次；randomSuffix 让每次文案带不同后缀，避免判重
  const manualMids = (opt.repostMids || []).map(extractMid).filter(Boolean);
  let targets = manualMids.map(m => ({ mid: m, label: '' }));
  if (!targets.length && opt.repostSourceUrl) {
    const parsed = await parseSourceMids(page, opt.repostSourceUrl, { max: opt.repostMax || 4, log });
    if (!parsed.ok) { res.error = parsed.error; return res; }
    targets = parsed.mids;
  }

  if (!targets.length) {
    res.error = '未配置固定转发帖（repostMids 或 repostSourceUrl）';
    log(`  ⚠️ ${res.error}`);
    return res;
  }

  const fixed = String(opt.repostText || '').trim();
  const texts = (opt.repostTexts || []).map(s => String(s).trim()).filter(Boolean);
  const suffixes = (opt.randomSuffix || []).map(x => String(x)).filter(Boolean);
  let suffixIdx = 0;
  const body = () => {
    let s = fixed || (texts.length ? texts[Math.floor(Math.random() * texts.length)] : '');
    if (suffixes.length) s += ' ' + suffixes[suffixIdx++ % suffixes.length];
    return s;
  };

  if (dryRun) {
    res.items = targets.map(t => ({ mid: t.mid, label: t.label, text: body(), dryRun: true }));
    res.ok = true;
    log(`  DRY-RUN 将转发 ${targets.length} 条: ${targets.map(t => t.label ? t.label + '(' + t.mid + ')' : t.mid).join(', ')}`);
    return res;
  }

  for (const t of targets) {
    const mid = t.mid;
    const content = body();
    const params = { id: mid, mid, content, visible: '0' };
    const rp = await pagePost(page, ORIGIN + '/api/statuses/repost', params);
    const ok = !!(rp.data && rp.data.ok === 1);
    res.items.push({ mid, label: t.label, ok, content, error: ok ? '' : safeStr(rp.data || rp.raw || rp.error, 150) });
    log(`  ${ok ? '✅ 转发成功' : '❌ 转发失败'} ${t.label || ''} mid=${mid}${ok ? '' : ': ' + safeStr(rp.data || rp.raw, 100)}`);
    await sleep(randGap(opt.gapMinMs || 3000, opt.gapMaxMs || 8000));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

/**
 * 任务5：浏览超话帖（翻几下返回）
 * opt.browseTopicNames: 指定超话名（数组）；为空=取关注超话前几条
 * opt.browseCount: 浏览几个超话（默认3）
 * opt.postsPerTopic: 每个超话翻几帖（默认2）
 */
const DEFAULT_COMMUNITY_URL = 'https://m.weibo.cn/p/tabbar?containerid=100803_-_superstargroup&page_type=tabbar';

async function browseSuperPosts(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const res = { task: '浏览超话帖', ok: false, items: [], error: '' };
  const communityUrl = String(opt.communityUrl || DEFAULT_COMMUNITY_URL).trim();
  // 活动规则：在「超话社区页」浏览超话帖满 10 条算 1 次，需完成 3 次。
  const rounds = Math.max(1, Number.isFinite(opt.browseRounds) ? opt.browseRounds : 3);
  const perRound = Math.max(1, Number.isFinite(opt.browseCount) ? opt.browseCount : 10);
  const stayPerPost = Math.max(250, Number.isFinite(opt.stayMs) ? opt.stayMs : 700);

  if (dryRun) {
    res.items = Array.from({ length: rounds }, (_, i) => ({ round: i + 1, posts: perRound, dryRun: true }));
    res.ok = true;
    log(`  DRY-RUN 将在超话社区页浏览 ${rounds} 轮 × 每轮 ${perRound} 条`);
    return res;
  }

  for (let r = 0; r < rounds; r++) {
    try {
      const resp = await page.goto(communityUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(randGap(2200, 3200));
      // 逐条滚动浏览：每滚一屏约覆盖数条帖子卡片，累计滚动步数 ≈ 帖子条数。
      let viewed = 0;
      let scrolls = 0;
      while (viewed < perRound) {
        await page.evaluate(() => window.scrollBy(0, 260 + Math.floor(Math.random() * 160))).catch(() => {});
        scrolls++;
        viewed = Math.min(perRound, Math.floor(scrolls * 0.8) + 2); // 粗略换算覆盖条数
        await sleep(randGap(stayPerPost, stayPerPost + 500));
        // 到底部就拉回顶部继续，保证能累计浏览条数
        const atBottom = await page.evaluate(() => window.scrollY + window.innerHeight >= document.body.scrollHeight - 120).catch(() => false);
        if (atBottom) {
          await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
          await sleep(randGap(900, 1600));
        }
      }
      const title = await page.title().catch(() => '');
      res.items.push({ round: r + 1, ok: true, status: resp ? resp.status() : 0, posts: perRound, page: title });
      log(`    ✅ 第 ${r + 1}/${rounds} 轮：超话社区页滚动浏览约 ${perRound} 条（HTTP ${resp ? resp.status() : '?'}，页面「${title}」）`);
    } catch (e) {
      res.items.push({ round: r + 1, ok: false, error: safeStr(e.message || e, 120) });
      log(`    ❌ 第 ${r + 1}/${rounds} 轮浏览超话社区失败: ${safeStr(e.message || e, 100)}`);
    }
    await sleep(randGap(1200, 2200));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

/**
 * 任务6：评论固定帖（与转发共用同一源微博链接解析出的 4 条目标帖）
 * opt.commentMids: 手动固定 mid 数组（优先级最高）
 * opt.commentSourceUrl / opt.commentMax: 源链接解析（默认4条）
 * opt.commentText / opt.commentTexts: 评论文案（固定或随机池）
 */
async function commentFixed(page, opt = {}) {
  const log = opt.log || (() => {});
  const dryRun = !!opt.dryRun;
  const res = { task: '评论固定帖', ok: false, items: [], error: '' };

  // 不去重：同一链接重复填几次就评论几次；randomSuffix 让每次文案带不同后缀，避免判重
  const manualMids = (opt.commentMids || []).map(extractMid).filter(Boolean);
  let targets = manualMids.map(m => ({ mid: m, label: '' }));
  if (!targets.length && opt.commentSourceUrl) {
    const parsed = await parseSourceMids(page, opt.commentSourceUrl, { max: opt.commentMax || 4, log });
    if (!parsed.ok) { res.error = parsed.error; return res; }
    targets = parsed.mids;
  }
  if (!targets.length) {
    res.error = '未配置评论帖（commentMids 或 commentSourceUrl）';
    log(`  ⚠️ ${res.error}`);
    return res;
  }

  const fixed = String(opt.commentText || '').trim();
  const texts = (opt.commentTexts || []).map(s => String(s).trim()).filter(Boolean);
  const suffixes = (opt.randomSuffix || []).map(x => String(x)).filter(Boolean);
  let suffixIdx = 0;
  const body = () => {
    let s = fixed || (texts.length ? texts[Math.floor(Math.random() * texts.length)] : '');
    if (suffixes.length) s += ' ' + suffixes[suffixIdx++ % suffixes.length];
    return s;
  };

  if (dryRun) {
    res.items = targets.map(t => ({ mid: t.mid, label: t.label, text: body(), dryRun: true }));
    res.ok = true;
    log(`  DRY-RUN 将评论 ${targets.length} 条: ${targets.map(t => t.label ? t.label + '(' + t.mid + ')' : t.mid).join(', ')}`);
    return res;
  }

  for (const t of targets) {
    const mid = t.mid;
    const content = body();
    const cr = await pagePost(page, ORIGIN + '/api/comments/create', { id: mid, mid, content });
    const ok = !!(cr.data && cr.data.ok === 1);
    res.items.push({ mid, label: t.label, ok, content, error: ok ? '' : safeStr(cr.data || cr.raw || cr.error, 150) });
    log(`  ${ok ? '✅ 评论成功' : '❌ 评论失败'} ${t.label || ''} mid=${mid}${ok ? '' : ': ' + safeStr(cr.data || cr.raw, 100)}`);
    await sleep(randGap(opt.gapMinMs || 3000, opt.gapMaxMs || 8000));
  }
  res.ok = res.items.some(x => x.ok);
  return res;
}

module.exports = {
  browseHotSearch, postStatus, checkinTopics, repostFixed, browseSuperPosts, commentFixed,
  // 导出工具便于测试
  extractHotWords, extractTopics, fetchAllTopics, nameMatch, parseSourceMids, extractMid, HOTSEARCH_API,
};
