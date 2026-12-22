# jishu-registry

[jishu-hub](https://github.com/wang5766171/jishu-hub) 插件市场「扩展生态」读的 pi 扩展清单。

- 清单每天自动更新一次，GitHub 和 [Gitee](https://gitee.com/wangzwa/jishu-registry) 各一份，内容相同。
- 数据来自 npm 上的公开元数据：带 `pi-package` 关键字的包，附最近一周的下载量、仓库地址、最近发布时间、能否作为 pi 扩展安装。这里只有清单，不含任何扩展包的内容。
- 机枢默认从 Gitee 取，取不到时改从 GitHub 取。

## 定时任务

- 工作流：`.github/workflows/update-registry.yml`（GitHub Actions，Linux）。每天 UTC 21:00（北京时间次日 05:00）定时跑一次，也支持手动触发（workflow_dispatch）。
- 脚本（Node 20+，无第三方依赖）：`scripts/lib.mjs`（限速 fetch / 搜索翻页 / 下载量 / manifest 判定的共享库）+ `scripts/collect-shard.mjs`（分片采集）+ `scripts/update-registry.mjs`（合并生成清单）。
- 为什么分 20 片跑：搜索翻页（registry 429 限流）和 5000+ 包的逐包处理分摊到 20 个 runner（matrix，各一 IP），全程 ~10 分钟。collect 每片：搜索切片 → 下载量（走 npmmirror 镜像统计接口，0.15s/个；**官方 api.npmjs.org 对 GitHub Actions 的 IP 段在网络层封锁，用不了**——实测两轮，见决策清单 E(需求15)-7，因此 `downloads` 字段的语义是**镜像统计的周下载量（以国内流量为主），不是 npm 官方全球统计**）→ manifest 也从镜像取（同一份 npm 数据）判定类别与可装性；产物经 artifact 汇总。finalize 合并 → 补少量缺下载量的 → 排序 → jsDelivr 文件树判定前 300 里的约定目录包 → 写两份清单。
- 推送：有变化才提交（finalize 里 commit 推 GitHub master，同一提交推 Gitee master）；清单没变不提交。
- 推 Gitee / GitHub 都走 git（credential helper 分别从 `GITEE_TOKEN` / `GITHUB_TOKEN` 环境变量注入，错误信息里不会出现令牌）。

## 清单文件（机枢取这里）

| 文件 | 内容 | 条数 |
|---|---|---|
| `lists/popular.json` | 常用清单（完整字段，按周下载量从多到少的前 300） | ≤ 300 |
| `lists/all.json` | 全量清单（全部能装的包，精简条目） | 动态（搜索到的、能装的） |

机枢取用入口（每次都从这里的 `raw` 走、跟着跳转，不要存跳转后的地址）：

```
https://gitee.com/wangzwa/jishu-registry/raw/master/lists/popular.json
https://gitee.com/wangzwa/jishu-registry/raw/master/lists/all.json
https://raw.githubusercontent.com/wang5766171/jishu-registry/master/lists/popular.json
https://raw.githubusercontent.com/wang5766171/jishu-registry/master/lists/all.json
```

两份文件结构相同：

```json
{
  "meta": {
    "generatedAt": "<ISO 时间 = 数据最后一次变化的时刻，机枢据此算「清单 N 天没更新」>",
    "source": "<npm 搜索接口地址>",
    "keyword": "pi-package",
    "downloadsWindow": "last-week",
    "sortOrder": "downloads desc",
    "counts": { "searched": 0, "unpublished": 0, "listed": 0, "popular": 0 },
    "total": 0
  },
  "packages": [ ... ]
}
```

`packages` 每条的字段集（两份清单一致，`popular.json` 是 `all.json` 排序后的前 300 条）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | npm 包名 |
| `description` | string | 包作者写的说明原文（不翻译） |
| `version` | string | 最新版本 |
| `releasedAt` | string | 最近发布时间（ISO，来自 npm 搜索索引） |
| `categories` | string[] | 类别，取值 `extension` / `skill` / `prompt` / `theme`（看包自己怎么声明的，多类别按 扩展 > 技能 > 提示词 > 主题 排序） |
| `downloads` | number | 最近一周下载量（**npmmirror 镜像统计，以国内流量为主**；官方接口对 Actions IP 段封锁，来源见 `meta.downloadsSource`） |
| `repository` | string | 仓库地址（https 规范化）；没有时不带此字段 |

没有 `npmUrl` 字段——机枢按 `https://www.npmjs.com/package/<name>` 自行拼接。

口径（写死在脚本里）：

- **只收装得了的**：判定顺序 ① manifest 有 `pi` key → 按 `pi.extensions/skills/prompts/themes` 显式声明；② 无 `pi` key → 按 keywords 里的 `pi-extension` / `pi-skill` / `pi-prompt` / `pi-theme` 辅助判定；③ 都没有 → 仅对下载量前 300 的候选查 jsDelivr 文件树确认约定目录（`extensions/` 等四个目录），其余按没有入口处理。已下架（manifest 404）、没有 pi 扩展入口的包不列进清单。
- **排序**：`downloads` 从多到少，相同下载量按 `name` 升序。
- **没变不提交**：脚本生成后与上一次提交比较，一致就不写文件——因此 `meta.generatedAt` 只在数据真正变化时更新，可当作「清单最后一次更新时间」用。
- **不做**：仓库星数、中文说明翻译（第一批不做）。

## 仓库里有什么

```
jishu-registry/
├── README.md                        ← 本文件（清单文件与字段集的接口说明）
├── .github/workflows/update-registry.yml   ← 定时任务工作流（20 分片采集 + finalize）
├── scripts/
│   ├── lib.mjs                      ← 共享库：限速 fetch、搜索翻页、下载量、manifest 判定
│   ├── collect-shard.mjs            ← 分片采集（工作流 matrix 每片一个 runner）
│   └── update-registry.mjs          ← finalize：合并产物、排序、写清单
└── lists/
    ├── popular.json                 ← 常用清单（前 300）
    └── all.json                     ← 全量清单
```
