/** jishu-registry 共享库：限速的 fetch、npm 搜索翻页、下载量抓取。无第三方依赖（Node >= 20）。 */

export const NPM_REGISTRY = "https://registry.npmjs.org";
// manifest 和下载量都从镜像取（同一份 npm 数据 / 镜像自己的下载量统计，限速宽松）；
// 官方下载量接口 api.npmjs.org 对 GitHub Actions 的 IP 段在网络层封锁（实测见 lib 头注与决策清单 E(需求15)-7）
export const NPM_MIRROR = "https://registry.npmmirror.com";
export const NPM_SEARCH = `${NPM_REGISTRY}/-/v1/search`;
export const MIRROR_DOWNLOADS = "https://registry.npmmirror.com/downloads/point/last-week";
export const JSDELIVR_API = "https://data.jsdelivr.com/v1/packages/npm";
export const KEYWORD = "pi-package";
export const UA = "jishu-registry-updater/1.0 (+https://github.com/wang5766171/jishu-registry)";

export const SEARCH_PAGE_SIZE = 250;
export const SEARCH_MAX_PAGES = 40; // npm 搜索接口的 from+size 上限约 10000（ES），40 页 × 250 封顶
export const SEARCH_PAGE_DELAY_MS = 150;
export const SEARCH_NO_NEW_PAGES = 2; // 连续两页无新增就认定翻到底（total 是估算值，不能当终止条件）

export const POPULAR_COUNT = 300;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 有限并发 map，保持输入顺序。 */
export async function mapLimit(items, limit, fn) {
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

/* —— 按域名的令牌桶限速：registry.npmjs.org 的搜索翻页、镜像和 jsDelivr 都限速礼貌一点。
   注意 api.npmjs.org（官方下载量接口）不能用：它对 GitHub Actions 的 IP 段在网络层直接丢连接
   （实测两轮：单 IP 每小时几百个预算 + 20 个全新分片 IP 全部被丢，均无 HTTP 响应），
   所以下载量改用 npmmirror 镜像的统计（见 fetchDownloads；字段语义的变化记在决策清单 E(需求15)-7）—— */
const HOST_LIMITS = {
  "registry.npmjs.org": 8, // 只剩搜索翻页用
  "registry.npmmirror.com": 10, // 镜像宽松：manifest + 下载量都走它，仍限速礼貌一点
  "data.jsdelivr.com": 10,
};
const HOST_RATE_FLOOR = 0.8; // 降速下限（请求/秒）
const buckets = new Map(); // host -> {tokens, last, rate, cooldownUntil}
export const stats = { cooldowns: 0 };

function bucketFor(host) {
  let b = buckets.get(host);
  if (!b) {
    b = { rate: HOST_LIMITS[host] ?? 10, tokens: 2, last: Date.now(), cooldownUntil: 0 };
    buckets.set(host, b);
  }
  return b;
}

export function hostRate(host) {
  return bucketFor(host).rate;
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
  stats.cooldowns++;
  if (stats.cooldowns <= 5 || stats.cooldowns % 25 === 0) {
    console.log(`  限流冷却 #${stats.cooldowns}: ${host} HTTP ${status}，全域冷却 15s、降速到 ${b.rate.toFixed(2)}/s`);
  }
}

/** 带 429/5xx 退避与重试的 GET。returns { status, json, failed } */
export async function getJson(url, { retries = 3, timeoutMs = 30000 } = {}) {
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

/* ---------------------------------------------------------------- npm 搜索翻页 */

export function isScoped(name) {
  return name.startsWith("@");
}

/**
 * 把带 KEYWORD 关键字的包翻到底。返回去重后的候选数组：
 * [{name, version, description, date, keywords, repository}]
 */
export async function searchAllPackages({ maxPages = SEARCH_MAX_PAGES, limit = 0 } = {}) {
  const found = new Map(); // name -> {name, version, description, date, keywords, repository}
  const text = encodeURIComponent(`keywords:${KEYWORD}`);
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
    if (limit && found.size >= limit) break;
    if (objects.length < SEARCH_PAGE_SIZE) break;
    // 本页拿到的包全是插入前就已取过的 → 视作无新增
    noNewStreak = allSeen ? noNewStreak + 1 : 0;
    if (noNewStreak >= SEARCH_NO_NEW_PAGES) {
      console.log(`search: 连续 ${SEARCH_NO_NEW_PAGES} 页无新增，翻到底（接口实际可取 ${found.size} 个，total 是估算值）`);
      break;
    }
    await sleep(SEARCH_PAGE_DELAY_MS);
  }
  const all = [...found.values()];
  return limit ? all.slice(0, limit) : all;
}

/* ---------------------------------------------------------------- 下载量 */

/**
 * 取一批包名的最近一周下载量——走 npmmirror 镜像的统计接口（0.15s/个、不限量；
 * 官方 api.npmjs.org 对 GitHub Actions IP 段在网络层封锁，用不了，见 lib 头注）。
 * 注意语义：这是镜像 CDN 的周下载量（以国内流量为主），不是 npm 官方全球统计。
 * 返回 { downloads: Map<name, number>, unresolved: Set<name> }——
 * 404（镜像无数据：0 下载或不存在）记 0；网络/HTTP 错误进 unresolved，调用方补查或记 0。
 */
export async function fetchDownloads(names) {
  const downloads = new Map();
  const unresolved = new Set();
  const all = [...new Set(names)];

  let done = 0;
  await mapLimit(all, 8, async (name) => {
    const { status, json } = await getJson(`${MIRROR_DOWNLOADS}/${name}`, { retries: 3 });
    if (json && typeof json.downloads === "number") downloads.set(name, json.downloads);
    else if (status === 404) downloads.set(name, 0); // 镜像无数据 = 0 下载（不区分不存在与零流量，反正未下架的在清单外）
    else unresolved.add(name);
    done++;
    if (done % 200 === 0) {
      console.log(`  downloads: ${done}/${all.length}（冷却 ${stats.cooldowns} 次）`);
    }
  });

  console.log(`downloads 完成：请求 ${all.length}；拿到 ${downloads.size}、unresolved ${unresolved.size}；冷却 ${stats.cooldowns} 次`);
  return { downloads, unresolved };
}

/* ---------------------------------------------------------------- manifest 判定 */

export const RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes"];
export const CATEGORY_BY_KEY = {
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

export function normalizeRepository(repo) {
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

/** 对单个 manifest 做类别与可装性判定。返回 { categories, installable, pending } */
export function judgeManifest(manifest) {
  const pi = manifest && typeof manifest === "object" ? manifest.pi : undefined;
  if (pi && typeof pi === "object" && !Array.isArray(pi)) {
    const categories = [];
    for (const key of RESOURCE_KEYS) {
      const v = pi[key];
      const declared = Array.isArray(v) ? v.length > 0 : typeof v === "string" && v.length > 0;
      if (declared) categories.push(CATEGORY_BY_KEY[key]);
    }
    return { categories, installable: categories.length > 0, pending: false };
  }
  const kws = Array.isArray(manifest?.keywords) ? manifest.keywords : [];
  const categories = [];
  for (const kw of kws) {
    const cat = KEYWORD_CATEGORIES[kw];
    if (cat && !categories.includes(cat)) categories.push(cat);
  }
  if (categories.length > 0) {
    return { categories, installable: true, pending: false };
  }
  // 无 pi key、无辅助关键字 → 需查文件树确认约定目录
  return { categories: [], installable: false, pending: true };
}

/** jsDelivr 文件树确认约定目录（extensions/ 等四个）。404/失败按无入口。 */
export async function judgeByFileTree(name, version) {
  const enc = isScoped(name) ? name : encodeURIComponent(name);
  const { status, json } = await getJson(`${JSDELIVR_API}/${enc}@${version}`, { retries: 2 });
  if (status === 404) return { categories: [], installable: false };
  if (!json || !Array.isArray(json.files)) return { categories: [], installable: false };
  const dirs = new Set(json.files.filter((f) => f.type === "directory").map((f) => f.name));
  const categories = [];
  for (const key of RESOURCE_KEYS) {
    if (dirs.has(key)) {
      const cat = CATEGORY_BY_KEY[key];
      if (!categories.includes(cat)) categories.push(cat);
    }
  }
  return { categories, installable: categories.length > 0 };
}
