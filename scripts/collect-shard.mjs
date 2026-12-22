#!/usr/bin/env node
/**
 * 分片数据采集（工作流 matrix 每个分片一个 runner / 一个 IP）。
 *
 * 背景：api.npmjs.org 对单 IP 打多了会在网络层丢连接（实测每小时预算只有几百个请求，
 * 超了不是 429 而是直接挂起），一个 runner 扛 5250 个包（62% 是 scope、只能单查）跑不完。
 * 分片后每个 runner 只处理 ~1/20 的包（约 260 个，全部单查、匀速 1.25s/个），几分钟跑完；
 * 判定也在分片做完（manifest 走 npmmirror 镜像，同一份 npm 数据），产物经 artifact 交给
 * finalize 合并、排序、写清单、推送。
 *
 * 用法：node scripts/collect-shard.mjs --shard 0 --shards 20 --out /tmp/shard-0.json
 *   可选 --limit K（小样本验证：只搜前 K 个）、--max-pages P
 *
 * 产物 JSON：{ shard, shards, searchedAt, candidates: [已判定的候选] }
 * candidate：{name, version, description, date, keywords, repository,
 *             downloads?, categories, installable, pending, unpublished?}
 * downloads 缺失/unresolved 的条目由 finalize 补查；unpublished 的被 finalize 丢弃。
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

// 1. 搜索（每个分片都全量搜一遍拿完整名单，按下标切片；各片搜索间隔几秒，集合基本一致）
const candidates = await searchAllPackages({ limit, maxPages });
console.log(`step1 搜索：共 ${candidates.length} 个候选（本轮 limit=${limit || "无"}）`);
const slice = candidates.filter((_, i) => i % shards === shard);
const scopedCount = slice.filter((c) => c.name.startsWith("@")).length;
console.log(`step2 本片：${slice.length} 个（scope ${scopedCount}）`);

// 2. 下载量（api.npmjs.org，全单查、匀速）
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
