#!/usr/bin/env node
/**
 * jishu-registry 清单日更脚本（Node >= 20，无第三方依赖）。
 *
 * 做四件事（02-详细设计与实施方案 §2.1）：
 *   1. 在 npm 官方源上把带 `pi-package` 关键字的包翻到底（搜索接口每页 250 条）；
 *   2. 每个包取 manifest（/<name>/latest）：说明、最新版本、最近发布时间、仓库地址、
 *      类别（extension / skill / prompt / theme，看包自己怎么声明的——package.json 的 `pi`
 *      key 显式声明，约定目录 extensions/ skills/ prompts/ themes/ 或 keywords 辅助关键字）、
 *      能不能装（有没有 pi 扩展的入口）；
 *   3. 取每个包最近一周下载量（api.npmjs.org 批量一次最多 128 个、实际按 100 个/URL 长度切批；
 *      带 @ 的包批量接口不支持，逐个查）；
 *   4. 按下载量从多到少排好，写「常用清单」（前 300，lists/popular.json）和
 *      「全量清单」（lists/all.json）。
 *
 * 装不了的（没有 pi 扩展入口、已下架）不列进清单（确认67）。
 * 清单和上次相比没变化就不写文件——工作流据此跳过提交（不刷空提交）。
 * meta.generatedAt 只在清单真正变化时更新，因此它 = 数据最后一次变化的时刻，
 * 机枢读它来判断「清单 N 天没更新」。
 *
 * 判定口径（三档）：
 *   a. manifest 有 `pi` key → 按 pi.extensions/skills/prompts/themes 判定（权威）；
 *   b. 无 `pi` key → 按 keywords 里的 pi-extension / pi-skill / pi-prompt / pi-theme 辅助判定；
 *   c. 都没有 → 仅对下载量前 300 的候选查 jsDelivr 文件树确认约定目录；其余判为装不了。
 * manifest 拉取重试 3 次仍失败、或 jsDelivr 网络失败的，按「没有入口」处理（下次运行自愈）。
 *
 * 结束时打印 RESULT: changed 或 RESULT: unchanged，供工作流判断是否提交。
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/* 小样本验证用：node scripts/update-registry.mjs --max-pages 2 --limit 200 */
const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return null;
  const v = Number(argv[i + 1]);
  if (!Number.isFinite(v) || v <= 0) {
    console.error(`--${name} 需要一个正整数参数`);
    process.exit(2);
  }
  return v;
}
const MAX_PAGES_OPT = opt("max-pages"); // 限制搜索页数（小样本验证用）
const LIMIT_OPT = opt("limit"); // 限制候选包数（小样本验证用）

const NPM_REGISTRY = "https://registry.npmjs.org";
const NPM_MIRROR = "https://registry.npmmirror.com"; // manifest 从镜像取（同一份 npm 数据，限速宽松）；下载量必须官方（镜像的统计是自己的 CDN 流量，语义不同）
const NPM_SEARCH = `${NPM_REGISTRY}/-/v1/search`;
const NPM_DOWNLOADS = "https://api.npmjs.org/downloads/point/last-week";
const JSDELIVR_API = "https://data.jsdelivr.com/v1/packages/npm";
const KEYWORD = "pi-package";
const SEARCH_PAGE_SIZE = 250;
const SEARCH_MAX_PAGES = 40; // npm 搜索接口的 from+size 上限约 10000（ES），40 页 × 250 封顶
const SEARCH_PAGE_DELAY_MS = 150;
const SEARCH_NO_NEW_PAGES = 2; // 连续两页无新增就认定翻到底（total 估算值偏大，不能拿它当终止条件）
const POPULAR_COUNT = 300;
const DOWNLOAD_BATCH_MAX = 100; // 批量下载量每批包数（接口上限 128，留余量防 URL 超长）
const DOWNLOAD_BATCH_URL_MAX = 3000; // 批量 URL 字符数上限
const LIST_DIR = "lists";

const UA = "jishu-registry-updater/1.0 (+https://github.com/wang5766171/jishu-registry)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* —— 按域名的令牌桶限速：api.npmjs.org 对 CI 的 IP 限得很紧（实测 429 风暴把速率压到 0.9 请求/秒），
   并发重试风暴只会更糟；把每个域的请求排成匀速队列，遇 429 全域冷却并自适应降速 —— */
const HOST_LIMITS = {
  "api.npmjs.org": 1.5, // 下载量接口限得很紧（实测持续 429），起步 1.5 请求/秒，自适应降
  "registry.npmjs.org": 8, // 只剩搜索翻页用
  "registry.npmmirror.com": 12, // 镜像宽松
  "data.jsdelivr.com": 10,
};
const HOST_RATE_FLOOR = 0.8; // 降速下限（请求/秒）
const buckets = new Map(); // host -> {tokens, last, rate, cooldownUntil}
let cooldownCount = 0;

function bucketFor(host) {
  let b = buckets.get(host);
  if (!b) {
    b = { rate: HOST_LIMITS[host] ?? 10, tokens: 2, last: Date.now(), cooldownUntil: 0 };
    buckets.set(host, b);
  }
  return b;
}

async function rateGate(host) {
  const b = bucketFor(host);
  for (;;) {
    const now = Date.now();
    if (now < b.cooldownUntil) {
      await sleep(b.cooldownUntil - now);
      continue;
    }
    const elapsed = (now - b.last) / 1000;
    b.tokens = Math.min(b.rate, b.tokens + elapsed * b.rate);
    b.last = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return;
    }
    await sleep(Math.ceil(((1 - b.tokens) / b.rate) * 1000));
  }
}

function noteBackoff(host, status) {
  const b = bucketFor(host);
  b.cooldownUntil = Date.now() + 15000; // 全域冷却：这个域的所有在途/后续请求都等 15s
  b.rate = Math.max(HOST_RATE_FLOOR, b.rate * 0.7); // 自适应降速
  cooldownCount++;
  if (cooldownCount <= 5 || cooldownCount % 25 === 0) {
    console.log(`  限流冷却 #${cooldownCount}: ${host} HTTP ${status}，全域冷却 15s、降速到 ${b.rate.toFixed(2)}/s`);
  }
}

/** 有限并发 map，保持输入顺序。 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/** 带 429/5xx 退避与重试的 GET。returns { status, json, failed } */
async function getJson(url, { retries = 3, timeoutMs = 30000 } = {}) {
  const host = new URL(url).host;
  let lastErr = null;
  let lastStatus = 0;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await rateGate(host);
    try {
      const res = await fetch(url, {
        headers: { "user-agent": UA, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;
      if (res.status === 404) return { status: 404, json: null, failed: false };
      if (res.status === 429 || res.status >= 500) {
        noteBackoff(host, res.status);
        lastErr = new Error(`HTTP ${res.status}`);
        await sleep(1000 * 3 ** attempt);
        continue;
      }
      if (!res.ok) return { status: res.status, json: null, failed: true };
      const json = await res.json();
      return { status: res.status, json, failed: false };
    } catch (err) {
      lastErr = err;
      lastStatus = 0;
      if (attempt < retries) await sleep(1000 * 3 ** attempt);
    }
  }
  return { status: lastStatus, json: null, failed: true, error: lastErr?.message ?? String(lastErr) };
}

/* ---------------------------------------------------------------- 第 1 步：搜索翻页 */

async function searchAllPackages() {
  const found = new Map(); // name -> {name, version, description, date, keywords, links}
  const text = encodeURIComponent(`keywords:${KEYWORD}`);
  const maxPages = MAX_PAGES_OPT ?? SEARCH_MAX_PAGES;
  let noNewStreak = 0;
  for (let from = 0; from < maxPages * SEARCH_PAGE_SIZE; from += SEARCH_PAGE_SIZE) {
    const { json, failed, error } = await getJson(
      `${NPM_SEARCH}?text=${text}&size=${SEARCH_PAGE_SIZE}&from=${from}`,
      { retries: 4 },
    );
    if (failed || !json) throw new Error(`npm 搜索翻页失败（from=${from}）：${error ?? "无响应"}`);
    const objects = json.objects ?? [];
    // 判断要在插入 found 之前做——插入后所有包名都已在 found 里，判断就永远为真了
    const allSeen =
      objects.length > 0 && objects.every((o) => !o.package || found.has(o.package.name));
    for (const o of objects) {
      const p = o.package;
      if (p && !found.has(p.name)) {
        found.set(p.name, {
          name: p.name,
          version: p.version,
          description: typeof p.description === "string" ? p.description : "",
          date: typeof p.date === "string" ? p.date : "",
          keywords: Array.isArray(p.keywords) ? p.keywords : [],
          repository: typeof p.links?.repository === "string" ? p.links.repository : "",
        });
      }
    }
    console.log(
      `search: from=${from} got ${objects.length}（${allSeen ? "本页全是已取过的包" : "有新增"}、累计 ${found.size}，total 估算=${json.total ?? "?"}）`,
    );
    if (LIMIT_OPT && found.size >= LIMIT_OPT) break;
    if (objects.length < SEARCH_PAGE_SIZE) break;
    // 本页拿到的包全都是插入前就已取过的 → 视作无新增
    noNewStreak = allSeen ? noNewStreak + 1 : 0;
    if (noNewStreak >= SEARCH_NO_NEW_PAGES) {
      console.log(`search: 连续 ${SEARCH_NO_NEW_PAGES} 页无新增，翻到底（接口实际可取 ${found.size} 个，total 是估算值）`);
      break;
    }
    await sleep(SEARCH_PAGE_DELAY_MS);
  }
  const all = [...found.values()];
  return LIMIT_OPT ? all.slice(0, LIMIT_OPT) : all;
}

/* ---------------------------------------------------------------- 第 3 步：下载量 */

function isScoped(name) {
  return name.startsWith("@");
}

async function fetchDownloads(names) {
  const downloads = new Map();
  const plain = names.filter((n) => !isScoped(n));
  const scoped = names.filter(isScoped);

  // 非 scope 包：批量（接口一次最多 128 个；按包数与 URL 长度切批）——与 scope 单查共用同一域名，
  // 令牌桶统一排队
  const batches = [];
  let cur = [];
  let urlLen = 0;
  for (const n of plain) {
    const addLen = n.length + 1;
    if (cur.length >= DOWNLOAD_BATCH_MAX || urlLen + addLen > DOWNLOAD_BATCH_URL_MAX) {
      batches.push(cur);
      cur = [];
      urlLen = 0;
    }
    cur.push(n);
    urlLen += addLen;
  }
  if (cur.length) batches.push(cur);

  await mapLimit(batches, 4, async (batch, bi) => {
    const { json } = await getJson(`${NPM_DOWNLOADS}/${batch.join(",")}`, { retries: 3 });
    if (json && json.downloads) {
      for (const [pkg, info] of Object.entries(json.downloads)) {
        downloads.set(pkg, info && typeof info.downloads === "number" ? info.downloads : 0);
      }
    } else if (json === null) {
      console.log(`downloads: 批量第 ${bi + 1} 批失败（404/错误），本批记 0`);
    }
  });

  // scope 包：只能单个查
  let scopedDone = 0;
  await mapLimit(scoped, 6, async (name) => {
    const { json } = await getJson(`${NPM_DOWNLOADS}/${name}`, { retries: 3 });
    downloads.set(name, json && typeof json.downloads === "number" ? json.downloads : 0);
    scopedDone++;
    if (scopedDone % 500 === 0) {
      console.log(`  downloads: scoped ${scopedDone}/${scoped.length}（冷却 ${cooldownCount} 次，速率 ${bucketFor("api.npmjs.org").rate.toFixed(2)}/s）`);
    }
  });
  console.log(`step2 完成：非 scope ${plain.length} 个（${batches.length} 批）、scope ${scoped.length} 个单个查；冷却 ${cooldownCount} 次`);

  return downloads;
}

/* ---------------------------------------------------------------- 第 2 步：manifest 判定 */

const RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"];
const CATEGORY_BY_KEY = {
  extensions: "extension",
  skills: "skill",
  prompts: "prompt",
  themes: "theme",
};
const KEYWORD_CATEGORIES = {
  "pi-extension": "extension",
  "pi-skill": "skill",
  "pi-prompt": "prompt",
  "pi-theme": "theme",
};

function normalizeRepository(repo) {
  let url = "";
  if (typeof repo === "string") url = repo;
  else if (Array.isArray(repo)) repo = repo[0];
  if (repo && typeof repo === "object" && typeof repo.url === "string") url = repo.url;
  if (!url) return "";
  url = url.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/^ssh:\/\/git@/, "https://");
  url = url.replace(/\.git$/, "");
  if (/^github\.com\//.test(url)) url = `https://${url}`;
  return url;
}

/** 对单个 manifest 做类别与可装性判定。返回 { categories, installable, piDeclared, pending } */
function judgeManifest(manifest) {
  const pi = manifest && typeof manifest === "object" ? manifest.pi : undefined;
  if (pi && typeof pi === "object" && !Array.isArray(pi)) {
    const categories = [];
    for (const key of RESOURCE_KEYS) {
      const v = pi[key];
      const declared = Array.isArray(v) ? v.length > 0 : typeof v === "string" && v.length > 0;
      if (declared) categories.push(CATEGORY_BY_KEY[key]);
    }
    return { categories, installable: categories.length > 0, piDeclared: true, pending: false };
  }
  const kws = Array.isArray(manifest?.keywords) ? manifest.keywords : [];
  const categories = [];
  for (const kw of kws) {
    const cat = KEYWORD_CATEGORIES[kw];
    if (cat && !categories.includes(cat)) categories.push(cat);
  }
  if (categories.length > 0) {
    return { categories, installable: true, piDeclared: false, pending: false };
  }
  // 无 pi key、无辅助关键字 → 需查文件树确认约定目录
  return { categories: [], installable: false, piDeclared: false, pending: true };
}

async function judgeByFileTree(name, version) {
  const enc = isScoped(name) ? name : encodeURIComponent(name);
  const { status, json } = await getJson(`${JSDELIVR_API}/${enc}@${version}`, { retries: 2 });
  if (status === 404) return { categories: [], installable: false, by: "jsdelivr-404" };
  if (!json || !Array.isArray(json.files)) return { categories: [], installable: false, by: "jsdelivr-error" };
  const dirs = new Set(json.files.filter((f) => f.type === "directory").map((f) => f.name));
  const categories = [];
  for (const key of RESOURCE_KEYS) {
    if (dirs.has(key)) {
      const cat = CATEGORY_BY_KEY[key];
      if (!categories.includes(cat)) categories.push(cat);
    }
  }
  return { categories, installable: categories.length > 0, by: "jsdelivr" };
}

/* ---------------------------------------------------------------- 比较与输出 */

function readOldPackages(relPath) {
  try {
    const old = execFileSync("git", ["show", `HEAD:${relPath}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const parsed = JSON.parse(old);
    return Array.isArray(parsed.packages) ? parsed.packages : null;
  } catch {
    return null; // 首次运行（或文件不在 HEAD）
  }
}

function packageEntry(p) {
  const entry = {
    name: p.name,
    description: p.description,
    version: p.version,
    releasedAt: p.date,
    categories: p.categories,
    downloads: p.downloads,
  };
  const repo = normalizeRepository(p.manifestRepository ?? p.repository);
  if (repo) entry.repository = repo;
  return entry;
}

/* ---------------------------------------------------------------- 主流程 */

async function main() {
  const t0 = Date.now();
  console.log(`== jishu-registry 更新开始 ${new Date().toISOString()} ==`);

  // 1. 搜索翻页
  const candidates = await searchAllPackages();
  console.log(`step1 搜索：共 ${candidates.length} 个带 ${KEYWORD} 关键字的包`);

  // 2. 下载量
  console.log("step2 下载量：批量查非 scope、单个查 scope 包…");
  const downloads = await fetchDownloads(candidates.map((c) => c.name));
  for (const c of candidates) c.downloads = downloads.get(c.name) ?? 0;

  // 3. manifest 逐包判定
  const scopedCount = candidates.filter((c) => isScoped(c.name)).length;
  console.log(`step2 详情：非 scope ${candidates.length - scopedCount}、scope ${scopedCount}`);
  console.log("step3 manifest 判定（镜像 /latest，并发 12）…");
  let unpublished = 0;
  let manifestFailed = 0;
  await mapLimit(candidates, 12, async (c, i) => {
    const { status, json, failed } = await getJson(`${NPM_MIRROR}/${encodeURIComponent(c.name)}/latest`, { retries: 3 });
    if ((i + 1) % 500 === 0) {
      console.log(`  manifest ${i + 1}/${candidates.length}（冷却 ${cooldownCount} 次，镜像速率 ${bucketFor("registry.npmmirror.com").rate.toFixed(2)}/s）`);
    }
    if (status === 404) {
      c.unpublished = true;
      unpublished++;
      return;
    }
    if (failed || !json) {
      manifestFailed++;
      c.categories = [];
      c.installable = false; // 拉不到证据按没有入口处理，下次运行自愈
      c.pending = false;
      return;
    }
    c.manifestRepository = json.repository;
    if (typeof json.description === "string" && json.description && !c.description) c.description = json.description;
    if (typeof json.version === "string" && json.version) c.version = json.version;
    const judged = judgeManifest(json);
    c.categories = judged.categories;
    c.installable = judged.installable;
    c.pending = judged.pending;
  });
  console.log(`step3 完成：已下架 ${unpublished}，manifest 拉取失败 ${manifestFailed}`);

  // 4. 排序（下载量降序，同数按名字升序保证可重复），去掉已下架
  const alive = candidates.filter((c) => !c.unpublished);
  alive.sort((a, b) => b.downloads - a.downloads || a.name.localeCompare(b.name));

  // 5. 排序后前 300 中仍 pending 的，查 jsDelivr 文件树确认约定目录
  const pendingTop = alive.slice(0, POPULAR_COUNT).filter((c) => c.pending);
  if (pendingTop.length) {
    console.log(`step5 jsDelivr 文件树判定（前 ${POPULAR_COUNT} 中 pending ${pendingTop.length} 个）…`);
    let jdDone = 0;
    await mapLimit(pendingTop, 8, async (c) => {
      const r = await judgeByFileTree(c.name, c.version);
      jdDone++;
      if (jdDone % 25 === 0) console.log(`  jsdelivr ${jdDone}/${pendingTop.length}`);
      c.categories = r.categories;
      c.installable = r.installable;
      c.pending = false;
    });
  }
  const restPending = alive.filter((c) => c.pending).length;
  if (restPending) console.log(`step5 前 ${POPULAR_COUNT} 之外的 pending ${restPending} 个按无入口处理（不查文件树）`);

  const listed = alive.filter((c) => c.installable);
  console.log(`step4 排序与筛选：可列 ${listed.length} / 未下架 ${alive.length} / 搜索到 ${candidates.length}`);

  // 6. 生成两份清单
  const packages = listed.map(packageEntry);
  const popular = packages.slice(0, POPULAR_COUNT);
  const nowIso = new Date().toISOString();
  const meta = {
    generatedAt: nowIso,
    source: `${NPM_SEARCH}?text=keywords:${KEYWORD}`,
    keyword: KEYWORD,
    downloadsWindow: "last-week",
    sortOrder: "downloads desc",
    counts: {
      searched: candidates.length,
      unpublished,
      listed: listed.length,
      popular: popular.length,
    },
  };

  mkdirSync(LIST_DIR, { recursive: true });
  const oldPackages = readOldPackages(`${LIST_DIR}/all.json`);
  const changed = JSON.stringify(oldPackages) !== JSON.stringify(packages);

  if (!changed) {
    console.log(`RESULT: unchanged（清单与上次一致，不写文件、不提交）`);
    console.log(`== 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s ==`);
    return;
  }

  writeJson(`${LIST_DIR}/all.json`, { meta: { ...meta, total: listed.length }, packages });
  writeJson(`${LIST_DIR}/popular.json`, {
    meta: { ...meta, total: popular.length, popularOf: listed.length },
    packages: popular,
  });
  console.log(
    `written: ${LIST_DIR}/all.json（${packages.length} 条）、${LIST_DIR}/popular.json（${popular.length} 条），` +
      `meta.generatedAt=${nowIso}`,
  );
  console.log(`RESULT: changed`);
  console.log(`== 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s ==`);
}

function writeJson(relPath, data) {
  writeFileSync(path.join(process.cwd(), relPath), JSON.stringify(data) + "\n", "utf8");
}

main().catch((err) => {
  console.error("FAILED:", err?.stack ?? err);
  process.exit(1);
});
