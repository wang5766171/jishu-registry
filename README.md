# jishu-registry

[jishu-hub](https://github.com/wang5766171/jishu-hub) 插件市场「扩展生态」读的 pi 扩展清单。

- 清单每天自动更新一次，GitHub 和 [Gitee](https://gitee.com/wangzwa/jishu-registry) 各一份，内容相同。
- 数据来自 npm 上的公开元数据：带 `pi-package` 关键字的包，附最近一周的下载量、仓库地址、最近发布时间、能否作为 pi 扩展安装。这里只有清单，不含任何扩展包的内容。
- 机枢默认从 Gitee 取，取不到时改从 GitHub 取。

## 定时任务

- 工作流：`.github/workflows/update-registry.yml`（GitHub Actions，Linux）。每天 UTC 21:00（北京时间次日 05:00）定时跑一次，也支持手动触发（workflow_dispatch）。
- 脚本：`scripts/update-registry.mjs`（Node 20+，无第三方依赖）。
- 做的事：npm 官方源搜索 `keywords:pi-package` 翻到底 → 逐包取 manifest 判定类别与可装性（从 npmmirror 镜像取，同一份 npm 数据；api.npmjs.org 对单 IP 限流严，元数据放镜像取更快）→ 查最近一周下载量（官方 api.npmjs.org，批量接口一次 128 个以内、带 `@` 的包单个查；官方对 IP 限流紧，脚本带令牌桶限速与 429 冷却，全量一趟约 30~60 分钟）→ 按下载量排序 → 写两份清单。
- 推送：有变化才提交（commit 推 GitHub master，同一提交推 Gitee master，令牌 `GITEE_TOKEN` 只从 Actions secrets 引用）；清单没变不提交。
- 推 Gitee 走 git（credential helper 从 `GITEE_TOKEN` 环境变量注入，错误信息里不会出现令牌）。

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
| `downloads` | number | 最近一周下载量 |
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
├── .github/workflows/update-registry.yml   ← 定时任务工作流
├── scripts/update-registry.mjs      ← 清单生成脚本
└── lists/
    ├── popular.json                 ← 常用清单（前 300）
    └── all.json                     ← 全量清单
```
