#!/usr/bin/env node
/**
 * 微博活动任务工程 · 主入口
 *
 * 任务：①浏览热搜 ②发帖 ③签到 ④转发固定帖 ⑤浏览超话帖（⑥评论固定帖，可选）
 * 运行：
 *   本地：node index.js                       （读 config.json）
 *         node index.js --dry-run             （只预览不写）
 *         node index.js --account 20          （只跑20账号）
 *   云端：环境变量 ACTIVITY_CONFIG = 整个 config 的 JSON 字符串
 *
 * 设计：单账号单浏览器上下文跑完全部任务；每个任务独立 try/catch，互不影响；
 *       Cookie 失效则跳过该账号全部任务。
 */
const fs = require('fs');
const path = require('path');
const {
  runWithPage, pageFetch, isLoggedIn, safeStr, sleep, randGap,
} = require('./lib/browser');
const {
  browseHotSearch, postStatus, checkinTopics, repostFixed, browseSuperPosts, commentFixed,
  parseSourceMids,
} = require('./lib/tasks');

// ---------- 配置读取 ----------
function loadConfig() {
  // 云端：ACTIVITY_CONFIG（JSON 字符串）
  if (process.env.ACTIVITY_CONFIG) {
    try { return JSON.parse(process.env.ACTIVITY_CONFIG); }
    catch (e) { console.error('ACTIVITY_CONFIG 不是合法 JSON:', e.message); process.exit(1); }
  }
  // 本地：config.json
  const p = path.join(__dirname, 'config.json');
  if (!fs.existsSync(p)) {
    console.error('未找到 config.json。请复制 config.example.json 为 config.json 并填写。');
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------- 命令行参数 ----------
function parseArgs() {
  const a = process.argv.slice(2);
  const out = { dryRun: false, account: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--dry-run') out.dryRun = true;
    else if (a[i] === '--account' && a[i + 1]) out.account = a[++i];
  }
  return out;
}

// ---------- 配置字段 → 任务模块参数 映射 ----------
// config.json 用简洁字段名，这里统一转成各任务 opt 期望的名字，集中管理避免错配。
function mapOpts(taskName, c) {
  c = c || {};
  switch (taskName) {
    case 'browseHotSearch':
      return {
        hotCount: c.count, hotWords: c.hotWords, hotPageUrl: c.hotPageUrl,
        stayMs: c.stayMs, scrolls: c.scrolls,
      };
    case 'post':
      return {
        postTopicTags: c.topicTags, postTexts: c.texts, postFixed: c.fixed,
        postVariants: c.variants, postSuperTagFirst: c.superTagFirst,
        postSuperTopic: c.superTopic, postSuperCid: c.superCid,
        postN: c.count, gapMinMs: c.gapMinMs, gapMaxMs: c.gapMaxMs,
      };
    case 'checkin':
      return {
        signTopics: c.topics, gapMinMs: c.gapMinMs, gapMaxMs: c.gapMaxMs,
      };
    case 'repost':
      return {
        repostSourceUrl: c.sourceUrl, repostMids: c.mids, repostMax: c.max,
        repostText: c.text, repostTexts: c.texts, randomSuffix: c.randomSuffix,
        gapMinMs: c.gapMinMs, gapMaxMs: c.gapMaxMs,
      };
    case 'comment':
      return {
        commentSourceUrl: c.sourceUrl, commentMids: c.mids, commentMax: c.max,
        commentText: c.text, commentTexts: c.texts, randomSuffix: c.randomSuffix,
        gapMinMs: c.gapMinMs, gapMaxMs: c.gapMaxMs,
      };
    case 'browseSuperPosts':
      return {
        communityUrl: c.communityUrl, browseRounds: c.rounds,
        browseCount: c.posts, stayMs: c.stayMsPerPost,
        browseTopicNames: c.names, postsPerTopic: c.postsPerTopic,
      };
    default:
      return c;
  }
}

// ---------- 单账号执行全部任务 ----------
async function runAccount(account, cfg, dryRun, log) {
  // 账号级覆盖：account.override 里的字段覆盖全局配置（用于 A/B 分组跑不同任务）
  if (account && account.override) {
    cfg = Object.assign({}, cfg);
    for (const k of Object.keys(account.override)) {
      const v = account.override[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        cfg[k] = Object.assign({}, cfg[k] || {}, v);   // 对象字段浅合并，如 tasks/post
      } else {
        cfg[k] = v;
      }
    }
  }
  const t = cfg.tasks || {};
  const summary = [];
  log(`\n========== 账号「${account.name}」开始 ==========`);

  await runWithPage(account.cookie, async (page) => {
    // 建立上下文：先打开微博域页面（页面内 fetch 需要同源）
    await page.goto('https://m.weibo.cn/p/tabbar?containerid=100803_-_recentvisit&page_type=tabbar', {
      waitUntil: 'domcontentloaded', timeout: 45000,
    }).catch(() => {});
    await sleep(1500);

    // 登录校验：失效则跳过该账号全部任务
    const logged = await isLoggedIn(page, log);
    if (!logged) {
      log(`⏭️ 账号「${account.name}」Cookie 失效，跳过全部任务`);
      summary.push({ task: '登录校验', ok: false, error: 'cookie_expired' });
      return;
    }

    // 任务1：浏览热搜
    if (t.browseHotSearch) {
      try {
        const r = await browseHotSearch(page, { ...mapOpts('browseHotSearch', cfg.browseHotSearch), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 浏览热搜异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '浏览热搜', ok: false, error: safeStr(e.message || e, 120) }); }
    }

    // 任务2：发帖
    if (t.post) {
      try {
        const r = await postStatus(page, { ...mapOpts('post', cfg.post), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 发帖异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '发帖', ok: false, error: safeStr(e.message || e, 120) }); }
    }

    // 任务3：签到
    if (t.checkin) {
      try {
        const r = await checkinTopics(page, { ...mapOpts('checkin', cfg.checkin), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 签到异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '签到', ok: false, error: safeStr(e.message || e, 120) }); }
    }

    // 任务4：转发固定帖（源链接解析）
    if (t.repost) {
      try {
        const r = await repostFixed(page, { ...mapOpts('repost', cfg.repost), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 转发异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '转发固定帖', ok: false, error: safeStr(e.message || e, 120) }); }
    }

    // 任务6：评论固定帖（可选）
    if (t.comment) {
      try {
        const r = await commentFixed(page, { ...mapOpts('comment', cfg.comment), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 评论异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '评论固定帖', ok: false, error: safeStr(e.message || e, 120) }); }
    }

    // 任务5：浏览超话帖（放最后，纯浏览不影响写操作计数）
    if (t.browseSuperPosts) {
      try {
        const r = await browseSuperPosts(page, { ...mapOpts('browseSuperPosts', cfg.browseSuperPosts), dryRun, log });
        summary.push(r);
      } catch (e) { log(`  ❌ 浏览超话帖异常: ${safeStr(e.message || e, 120)}`); summary.push({ task: '浏览超话帖', ok: false, error: safeStr(e.message || e, 120) }); }
    }
  });

  log(`\n----- 账号「${account.name}」汇总 -----`);
  for (const s of summary) {
    const mark = s.ok ? '✅' : (s.error ? '⚠️' : '❌');
    log(`  ${mark} ${s.task}${s.items ? '（' + s.items.length + ' 条）' : ''}${s.error ? ' → ' + s.error : ''}`);
  }
  return { account: account.name, summary };
}

// ---------- 主流程 ----------
async function main() {
  const cfg = loadConfig();
  const args = parseArgs();
  const dryRun = args.dryRun || !!cfg.dryRun;
  let accounts = cfg.accounts || [];
  if (args.account) accounts = accounts.filter(a => a.name === args.account);
  if (!accounts.length) { console.error('没有可运行的账号（检查 accounts 配置或 --account 参数）'); process.exit(1); }

  const log = (...x) => console.log(...x);
  log(`微博活动任务 | ${dryRun ? '🧪 DRY-RUN（只预览不写）' : '🚀 真实执行'} | 账号数 ${accounts.length}`);
  log(`任务开关: ${JSON.stringify(cfg.tasks || {})}`);

  const allSummary = [];
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    if (!acc.cookie || acc.cookie.includes('在这里粘贴')) {
      log(`账号「${acc.name}」未配置 Cookie，跳过`);
      continue;
    }
    try {
      const r = await runAccount(acc, cfg, dryRun, log);
      allSummary.push(r);
    } catch (e) {
      log(`账号「${acc.name}」整体异常，继续下一个: ${safeStr(e.message || e, 150)}`);
      allSummary.push({ account: acc.name, summary: [{ task: '整体', ok: false, error: safeStr(e.message || e, 120) }] });
    }
    if (i < accounts.length - 1) {
      const wait = randGap(cfg.accountGapMinMs || 15000, cfg.accountGapMaxMs || 30000);
      log(`账号间隔等待 ${(wait / 1000).toFixed(1)} 秒…`);
      await sleep(wait);
    }
  }

  log('\n========== 全部完成 ==========');
  for (const r of allSummary) {
    const okN = r.summary.filter(s => s.ok).length;
    log(`  ${r.account}: ${okN}/${r.summary.length} 项成功`);
  }
  if (dryRun) log('\n提示：这是预览模式，未产生任何真实发帖/转发/评论。去掉 --dry-run 并设 dryRun:false 即真实执行。');
}

if (require.main === module) {
  main().catch(e => { console.error('主流程异常:', e); process.exit(1); });
}

module.exports = { runAccount, loadConfig, parseArgs };
