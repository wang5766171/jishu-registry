#!/usr/bin/env node
/**
 * 分片数据采集（工作流 matrix 每个分片一个 runner / 一个 IP）。
 *
 * 为什么要分片：官方下载量接口 api.npmjs.org 对 GitHub Actions 的 IP 段在网络层直接丢连接
 * （实测两轮：单 IP 每小时几百个预算；换 20 个全新分片 IP 也全部被丢），下载量改用
 * npmmirror 镜像的统计接口（语义变化记在决策清单 E(需求15)-7，README 字段表有标注）。
 * 分片照旧保留：搜索翻页（registry 429 限流）和 5000+ 包的逐包处理分摊到 20 个 runner，
 * 全程 ~10 分钟跑完；产物经 artifact 交给 finalize 合并、排序、写清单、推送。
 *
 * 用法：node scripts/collect-shard.mjs --shard 0 --shards 20 --out /tmp/shard-0.json
 *   可选 --limit K（小样本验证：只搜前 K 个）、--max-pages P
 *
 * 产物 JSON：{ shard, shards, searchedAt, candidates: [已判定的候选], unresolved: [...] }
 * candidate：{name, version, description, date, keywords, repository,
 *             downloads?, categories, installable, pending, unpublished?}
 * downloads 缺失的条目由 finalize 补查；unpublished 的被 finalize 丢弃。
 */

import { writeFileSync } from "node:fs";
import {
  NPM_MIRROR,
  fetchDownloads,
  getJson,
  judgeManifest,
  mapLimit,
  searchAllPackages,
  stats,
} from "./lib.mjs";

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
  if (!Number.isFinite(n) || n < 0) {
    console.error(`--${name} 需要一个非负整数参数`);
    process.exit(2);
  }
  return n;
}

const shard = optNum("shard");
const shards = optNum("shards");
const out = opt("out");
const limit = optNum("limit") ?? 0;
const maxPages = optNum("max-pages") ?? undefined;

if (shard === null || shards === null || !out) {
  console.error("用法：node scripts/collect-shard.mjs --shard <i> --shards <N> --out <文件> [--limit K] [--max-pages P]");
  process.exit(2);
}
if (shards < 1 || shard < 0 || shard >= shards) {
  console.error(`shard 必须在 0..${shards - 1}`);
  process.exit(2);
}

const t0 = Date.now();
console.log(`== 分片 ${shard}/${shards} 采集 ${new Date().toISOString()} ==`);

/** 包名 → 分片号（FNV-1a，确定性：同一名字永远归同一片，与搜索顺序无关） */
function hashShard(name, n) {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % n;
}

// 1. 搜索（每片都全量搜一遍；按下标的切片会因为搜索顺序漂移而覆盖不齐，
//    实测 20 片并集只有 3954/5250——改按包名哈希认领：每个名字全局只属一片，覆盖稳定）
const candidates = await searchAllPackages({ limit, maxPages });
console.log(`step1 搜索：共 ${candidates.length} 个候选（本轮 limit=${limit || "无"}）`);
const slice = candidates.filter((c) => hashShard(c.name, shards) === shard);
const scopedCount = slice.filter((c) => c.name.startsWith("@")).length;
console.log(`step2 本片：${slice.length} 个（scope ${scopedCount}）`);

// 2. 下载量（镜像统计接口，快且不限量）
const fetched = await fetchDownloads(slice.map((c) => c.name));
for (const c of slice) {
  if (fetched.downloads.has(c.name)) c.downloads = fetched.downloads.get(c.name);
  // 没拿到的留给 finalize 补查（unresolved 集合在产物里也带上）
}

// 3. manifest 判定（npmmirror 镜像 /latest，同一份 npm 数据）
let unpublished = 0;
let manifestFailed = 0;
await mapLimit(slice, 6, async (c, i) => {
  const { status, json, failed } = await getJson(`${NPM_MIRROR}/${encodeURIComponent(c.name)}/latest`, { retries: 3 });
  if ((i + 1) % 100 === 0) console.log(`  manifest ${i + 1}/${slice.length}（冷却 ${stats.cooldowns} 次）`);
  if (status === 404) {
    c.unpublished = true;
    unpublished++;
    return;
  }
  if (failed || !json) {
    manifestFailed++;
    c.categories = [];
    c.installable = false; // 拉不到证据按没有入口处理，finalize 不列；下次运行自愈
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
console.log(`step3 manifest 判定完成：已下架 ${unpublished}、失败 ${manifestFailed}、冷却 ${stats.cooldowns} 次`);

const payload = {
  shard,
  shards,
  searchedAt: new Date().toISOString(),
  count: slice.length,
  unresolved: [...fetched.unresolved],
  candidates: slice,
};
writeFileSync(out, JSON.stringify(payload), "utf8");
console.log(
  `written: ${out}（${slice.length} 个候选；unresolved ${fetched.unresolved.size}；耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`,
);
console.log("RESULT: ok");
