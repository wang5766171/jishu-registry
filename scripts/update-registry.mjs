#!/usr/bin/env node
/**
 * jishu-registry 清单生成（finalize 步）。Node >= 20，无第三方依赖。
 *
 * 两种模式：
 *   1. --downloads-dir <目录>：合并 collect-shard.mjs 的分片产物（候选已带判定结果和下载量），
 *      补少量缺下载量的，排序、jsDelivr 前 300、写清单——工作流用；
 *   2. 无参数（可加 --limit / --max-pages）：单机全流程（搜索 → 下载量 → manifest 判定），本地小样本用。
 *
 * 产出：「常用清单」（前 300，lists/popular.json）和「全量清单」（lists/all.json），
 * 按周下载量从多到少排（同数按名字升序）。装不了的（没有 pi 扩展入口、已下架）不列（确认67）。
 * 清单和上次相比没变化就不写文件——工作流据此跳过提交（不刷空提交）。
 * meta.generatedAt 只在清单真正变化时更新，因此它 = 数据最后一次变化的时刻，
 * 机枢读它来判断「清单 N 天没更新」。
 *
 * 结束时打印 RESULT: changed 或 RESULT: unchanged，供工作流判断是否提交。
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  NPM_MIRROR,
  POPULAR_COUNT,
  fetchDownloads,
  getJson,
  judgeByFileTree,
  judgeManifest,
  mapLimit,
  normalizeRepository,
  searchAllPackages,
  stats,
} from "./lib.mjs";

const LIST_DIR = "lists";

/* CLI：--downloads-dir <目录>（分片产物所在，工作流用）；--limit K / --max-pages P（本地小样本） */
const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return null;
  return argv[i + 1];
}
function optNum(name) {
  const v = opt(name);
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`--${name} 需要一个正整数参数`);
    process.exit(2);
  }
  return n;
}
const DOWNLOADS_DIR = opt("downloads-dir");
const LIMIT_OPT = optNum("limit");
const MAX_PAGES_OPT = optNum("max-pages");

/* ---------------------------------------------------------------- 分片产物合并 */

function mergeShardArtifacts(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  if (!files.length) throw new Error(`${dir} 里没有 .json 产物`);
  const downloads = new Map();
  const unresolved = new Set();
  const candidates = new Map(); // name -> candidate（同名的以先见者为准）
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
    } catch (err) {
      throw new Error(`读分片产物失败 ${f}: ${err.message}`);
    }
    for (const [name, n] of Object.entries(data.downloads ?? {})) {
      if (!downloads.has(name)) downloads.set(name, n);
    }
    for (const name of data.unresolved ?? []) {
      if (!downloads.has(name)) unresolved.add(name);
    }
    for (const c of data.candidates ?? []) {
      if (!candidates.has(c.name)) candidates.set(c.name, c);
      // 下载量随候选对象一起在产物里（collect-shard 的产物自包含）；未下架且没数值的算 unresolved
      if (typeof c.downloads === "number") {
        if (!downloads.has(c.name)) downloads.set(c.name, c.downloads);
      } else if (c.unpublished !== true) {
        unresolved.add(c.name);
      }
    }
  }
  return { downloads, unresolved, candidates: [...candidates.values()], files: files.length };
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
  console.log(`== jishu-registry 清单生成 ${new Date().toISOString()} ==`);

  let candidates;
  let downloads = new Map();
  let unresolvedCount = 0;
  if (DOWNLOADS_DIR) {
    const merged = mergeShardArtifacts(DOWNLOADS_DIR);
    downloads = merged.downloads;
    candidates = merged.candidates;
    console.log(
      `step1 分片产物合并：${merged.files} 个文件 → ${candidates.length} 个候选、${downloads.size} 条下载量、unresolved ${merged.unresolved.size}`,
    );
    // 需要补查的：分片里没拿到值的（unresolved）＋ 搜索漂移导致产物里完全没有的。
    // ≤600 个才补（分片间小漂移通常 0 ~ 几个）；多了记 0 等下次运行自愈。
    const toPatch = [
      ...new Set([
        ...merged.unresolved,
        ...candidates.filter((c) => !downloads.has(c.name)).map((c) => c.name),
      ]),
    ];
    if (toPatch.length) {
      console.log(`step1b 需补查 ${toPatch.length} 个${toPatch.length > 600 ? "（超过 600，不补、记 0 等下次自愈）" : ""}`);
      if (toPatch.length <= 600) {
        const patched = await fetchDownloads(toPatch);
        for (const [k, v] of patched.downloads) downloads.set(k, v);
        unresolvedCount = patched.unresolved.size;
        if (unresolvedCount) console.log(`step1b 补查后仍未拿到 ${unresolvedCount} 个，记 0（下次运行自愈）`);
      } else {
        unresolvedCount = toPatch.length;
      }
    }
    for (const c of candidates) c.downloads = downloads.get(c.name) ?? 0;
  } else {
    // 单机全流程（本地小样本验证用）
    candidates = await searchAllPackages({ maxPages: MAX_PAGES_OPT ?? undefined, limit: LIMIT_OPT ?? 0 });
    console.log(`step1 搜索：共 ${candidates.length} 个候选`);
    const fetched = await fetchDownloads(candidates.map((c) => c.name));
    downloads = fetched.downloads;
    unresolvedCount = fetched.unresolved.size;
    for (const c of candidates) c.downloads = downloads.get(c.name) ?? 0;
    if (unresolvedCount) console.log(`step1 未拿到 ${unresolvedCount} 个，记 0`);
    console.log("step2 manifest 判定（镜像 /latest）…");
    let unpublished1 = 0;
    await mapLimit(candidates, 6, async (c) => {
      const { status, json, failed } = await fetchManifest(c.name);
      if (status === 404) {
        c.unpublished = true;
        unpublished1++;
        return;
      }
      if (failed || !json) {
        c.categories = [];
        c.installable = false;
        c.pending = false;
        return;
      }
      if (typeof json.description === "string" && json.description && !c.description) c.description = json.description;
      if (typeof json.version === "string" && json.version) c.version = json.version;
      if (json.repository) c.manifestRepository = json.repository;
      const judged = judgeManifest(json);
      c.categories = judged.categories;
      c.installable = judged.installable;
      c.pending = judged.pending;
    });
    console.log(`step2 完成：已下架 ${unpublished1}，冷却 ${stats.cooldowns} 次`);
  }

  // 已下架的不进任何统计和清单
  const unpublished = candidates.filter((c) => c.unpublished).length;
  const alive = candidates.filter((c) => !c.unpublished);

  // 3. 排序（下载量降序，同数按名字升序保证可重复）
  alive.sort((a, b) => b.downloads - a.downloads || a.name.localeCompare(b.name));

  // 4. 排序后前 300 中仍 pending 的，查 jsDelivr 文件树确认约定目录
  const pendingTop = alive.slice(0, POPULAR_COUNT).filter((c) => c.pending);
  if (pendingTop.length) {
    console.log(`step3 jsDelivr 文件树判定（前 ${POPULAR_COUNT} 中 pending ${pendingTop.length} 个）…`);
    await mapLimit(pendingTop, 8, async (c, i) => {
      const r = await judgeByFileTree(c.name, c.version);
      if ((i + 1) % 25 === 0) console.log(`  jsdelivr ${i + 1}/${pendingTop.length}`);
      c.categories = r.categories;
      c.installable = r.installable;
      c.pending = false;
    });
  }
  const restPending = alive.filter((c) => c.pending).length;
  if (restPending) console.log(`step3 前 ${POPULAR_COUNT} 之外的 pending ${restPending} 个按无入口处理（不查文件树）`);

  const listed = alive.filter((c) => c.installable);
  console.log(`step4 排序与筛选：可列 ${listed.length} / 未下架 ${alive.length} / 候选 ${candidates.length}`);

  // 5. 生成两份清单
  const packages = listed.map(packageEntry);
  const popular = packages.slice(0, POPULAR_COUNT);
  const nowIso = new Date().toISOString();
  const meta = {
    generatedAt: nowIso,
    source: "https://registry.npmjs.org/-/v1/search?text=keywords:pi-package",
    keyword: "pi-package",
    downloadsSource: "https://registry.npmmirror.com/downloads/point/last-week（镜像统计，以国内流量为主，非 npm 官方全球统计）",
    downloadsWindow: "last-week",
    sortOrder: "downloads desc",
    counts: {
      searched: candidates.length,
      unpublished,
      listed: listed.length,
      popular: popular.length,
      downloadsUnresolved: unresolvedCount,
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

async function fetchManifest(name) {
  return getJson(`${NPM_MIRROR}/${encodeURIComponent(name)}/latest`, { retries: 3 });
}

main().catch((err) => {
  console.error("FAILED:", err?.stack ?? err);
  process.exit(1);
});
