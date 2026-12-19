# 在 Claude Code 中使用雾杉 · MistCedar

Claude Code 通过本地 MCP 服务 `mistcedar` 检索和保存记忆。检索、写文件和检测潜在冲突都在本机完成。是否值得记住、两条内容是否矛盾，由 Claude 结合你的原话判断。

已注册旧服务的用户请先按[升级步骤](../README.md#从-ai-memory-engine-升级)迁移配置，避免同一记忆库被重复注册。

只想按需查询或保存时，完成[手动注册 MCP](#手动注册-mcp)即可。希望新会话自动读取导览、对话中提示可能的偏好时，可使用安装向导或另外配置 Hooks。

## 构建并选定记忆目录

准备 Claude Code CLI 和 npm，建议使用 Node.js 22 或 24。在源码仓库根目录执行以下命令。

```sh
npm ci
npm run build
```

**引擎目录**是包含 `dist/` 和 `config/` 的源码仓库。**记忆目录**单独存放个人数据，建议使用 `~/ai-memory/memory`。如果已经在 DSH、Codex 或其他客户端积累了记忆，先找到原库中的 `.meta/registry.yaml` 和 `MEMORY.md`，选择包含它们的目录。沿用原目录即可，无需复制记录。

MCP 服务和命令行工具从各自进程的 `MEMORY_DIR` 读取路径。未设置时，默认使用**当前工作目录下的 `memory/`**。切换项目后看到空库，先检查各处的绝对路径。MCP 的 `env` 只传给服务进程，Hooks 和终端需要单独配置。

> 记忆和候选以明文存放。导览、检索结果、原文或候选片段可能进入模型请求和会话历史。请勿写入密钥、凭据等敏感信息。为避免同步操作牵涉其他文件，记忆目录应位于代码仓库及其他 Git 工作区之外。

## 使用安装向导

```sh
node dist/bin/setup.js
```

选择 Claude Code，输入记忆目录并检查变更计划。向导默认建议 `~/ai-memory/memory`，目录不存在时可先创建。确认执行后，向导会处理以下用户级文件。

| 文件 | 变更 |
| --- | --- |
| `~/.claude.json` | 向 `mcpServers` 添加 `mistcedar`。已有同名服务或旧服务 `ai-memory-engine` 时跳过 |
| `~/.claude/settings.json` | 追加三个事件的命令。检测到已有的引擎脚本时跳过对应事件，兼容旧版目录和 `mistcedar` |
| `~/.claude/CLAUDE.md` | 添加记忆目录和查阅提示。已存在新旧版标记时跳过 |
| `~/.claude/commands/mem-reflect.md` | 复制手动回顾命令。若有同名文件会覆盖 |

向导在写入前为已有的两个 JSON 文件创建带时间戳的同目录备份。自行修改过的 `CLAUDE.md` 和 `mem-reflect.md` 请另行备份。**重新运行向导可能保留旧路径**，移动仓库或切换记忆库后，逐项检查以上文件。

向导生成的 Hooks 使用 POSIX Shell 语法，并包含 Git 同步命令。Windows 下如果宿主使用 PowerShell 或 cmd 执行命令，建议先手动注册 MCP。只想使用本机文件、已有其他同步程序或尚未确认 Git 目录时，可采用下面不含同步命令的 Hooks。

## 手动注册 MCP

以下示例假定仓库位于 `/home/you/tools/mistcedar`，记忆库位于 `/home/you/ai-memory/memory`。同时替换两处路径。Windows 的 JSON 路径可以写成 `D:/tools/mistcedar` 和 `D:/memory`。宿主找不到 `node` 时，改填 Node 可执行文件的绝对路径。

将下面的服务条目或 [MCP 配置示例](../config/claude-code-mcp.json) 中的服务合并到 `~/.claude.json` 现有的 `mcpServers` 对象，保留其余配置。服务启动时会创建缺少的记忆子目录。

```json
{
  "mcpServers": {
    "mistcedar": {
      "command": "node",
      "args": ["/home/you/tools/mistcedar/dist/adapters/claude-code/mcp-server.js"],
      "env": {
        "MEMORY_DIR": "/home/you/ai-memory/memory"
      }
    }
  }
}
```

重启 Claude Code，让它调用 `get_memory_stats` 查看总数和分类。再让它用 `search_memory` 查一个已有关键词，并用返回的 `filePath` 调用 `read_memory`。新库没有记录时可在确认愿意保存后发送一句「请记住，以后我的提交说明默认用中文」。检查 `store_memory` 是否返回 `success`，再新开会话检索「提交说明」。仅收到模型的口头确认或扫描提示，尚无法验证写入成功。

## 可选的会话 Hooks

以下示例适用于能执行 `sh` 的 POSIX Shell。将三个事件的条目追加到 `~/.claude/settings.json` 的 `hooks` 对象内，各自放入对应的事件数组。若使用向导安装过 Hooks，请更新已有条目，避免同一事件执行两次。

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "MEMORY_DIR=\"/home/you/ai-memory/memory\" node \"/home/you/tools/mistcedar/dist/bin/context.js\""
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "USER_PROMPT=\"$(sh \"/home/you/tools/mistcedar/config/codex-scan-shim.sh\")\" node \"/home/you/tools/mistcedar/dist/bin/scan.js\""
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "MEMORY_DIR=\"/home/you/ai-memory/memory\" node \"/home/you/tools/mistcedar/dist/bin/extract-prompt.js\""
          }
        ]
      }
    ]
  }
}
```

- **会话开始**时，`context.js` 优先输出 `GUIDE.md`。文件缺失或只有空白时，回退到完整 `MEMORY.md`。库较大时，建议把少量稳定约定和常用检索词写进导览。
- **提交消息**时，向导和手动示例都会先调用[输入转换脚本](../config/codex-scan-shim.sh)。脚本优先使用 `USER_PROMPT`，变量为空时从标准输入的 JSON 提取 `prompt`、`user_prompt` 或 `input`。随后 `scan.js` 从 `USER_PROMPT` 读取消息，命中时输出提示，由模型调用 `scan_message` 才会入队。
- **本轮停止**时，`extract-prompt.js` 读取候选并输出审核说明。空队列或本机已提示过的同一批候选会静默跳过。脚本本身不调用模型，宿主如何处理输出会影响自动提取。需要确认时可直接让 Claude 调用 `get_extract_prompt` 并按说明审核。

可在 `~/.claude/CLAUDE.md` 中加一句「会话开始先看记忆导览，需要细节时用 search_memory 和 read_memory 核对。当前要求优先，历史内容仅供追溯。」

### 手动回顾本轮对话

向导已安装 `/mem-reflect`。手动配置时，可将 [命令模板](../config/mem-reflect.md) 复制到 `~/.claude/commands/mem-reflect.md`。新版模板让模型保留未审核候选。若本机的旧模板仍要求调用 `clear_candidate_queue`，请备份自定义内容后更新模板。也可以直接向 Claude 发送以下要求。

> 调用 get_extract_prompt，结合这次对话中的用户原话核对候选。只保存明确、跨项目长期有效且未记录的偏好或纠正。遇到矛盾先询问我，保留未审核的候选，不清空队列。汇报工具实际返回的结果。

候选队列按主机名区分，同一台机器的多次会话可能共用。读取队列时会清理超过七天的候选。审核说明最多列出 16 个去重后的短片段，较长或未展示的条目仍可通过 `get_candidate_queue` 查看。

## 本地导览和检索

以下命令在仓库根目录执行。每次打开新终端都要确认环境变量指向目标库。

```sh
export MEMORY_DIR="$HOME/ai-memory/memory"
node dist/bin/context.js
node dist/bin/context.js --query "提交说明 中文"
node dist/bin/context.js --query "旧版" --history
node dist/bin/context.js --zcode
```

PowerShell 使用 `$env:MEMORY_DIR = Join-Path $HOME 'ai-memory/memory'` 设置目录，后续 `node` 命令相同。普通导览输出纯文本，`--query` 按摘要和关键词返回 JSON，`--history` 将历史记录纳入检索。需要 `additionalContext` 字段的客户端可加 `--zcode`。

| 记忆目录中的文件 | 用途 |
| --- | --- |
| `GUIDE.md` | 可选的简短导览，由用户维护 |
| `MEMORY.md` | 供人查阅的索引，包含摘要和详情链接 |
| `.meta/registry.yaml` | 检索所需的结构化注册表 |
| `.meta/pending-conflicts.yaml` | 待裁决的新旧记忆信息 |
| `.meta/candidates-queue.<host>.yaml` | 本机临时候选队列 |
| `principles/`、`details/`、`cases/` | 分别存放原则偏好、具体细节、案例经验的 Markdown 原文 |

`type` 决定存放目录，`scope` 描述适用范围。新写入默认归为 `personal` 个人偏好。明确整理其他资料时，可指定 `guide` 操作指南、`project` 项目知识、`environment` 本机环境或 `history` 历史记录。分类本身不能隔离用户或项目。

旧库可以继续保留未标记 `scope` 的文件。若导览能看到索引，但搜索没有结果，检查注册表是否存在，条目路径、关键词和对应文件是否齐全。检索只接受三个分类目录内已登记的顶层 Markdown 普通文件，拒绝越界路径和链接。

## MCP 工具速查

| 工具 | 用法 |
| --- | --- |
| `get_memory_stats` | 查看注册总数、按类型统计和最后更新时间 |
| `search_memory` | 传 `query`，多词用空格分隔。`limit` 默认 5，可选 1 至 20。默认不检索历史，追溯时设 `includeHistory: true` |
| `read_memory` | 传命中的相对路径 `filePath`，读取完整原文、修订和来源 |
| `scan_message` | 传用户原文 `message` 和可选 `sessionId`，筛选并追加候选 |
| `get_extract_prompt` | 生成候选审核、补充遗漏和保存的说明，供宿主模型执行 |
| `get_candidate_queue` | 查看当前主机的候选队列 |
| `append_candidate` | 用 `pattern`、`matchedText`、`suggestedType`、`confidence` 手动追加一项 |
| `clear_candidate_queue` | 清空当前主机的整份候选队列，会影响其他会话 |
| `store_memory` | 提交 `type`、`trigger`、`summary`、`detail`、`keywords`、`confidence` 和可选 `scope` |
| `list_pending_conflicts` | 查看待裁决的冲突和对应编号 |
| `resolve_conflict` | 按 `conflictId` 和 `relation` 裁决，按需提供 `choice`、`candidate` |

`store_memory` 返回 `success` 时带有详情路径。置信度低于默认阈值 0.6 时会返回 `skipped`。文件同名或关键词高度重叠时可能返回 `conflict`，此时先保留原记录并核对双方内容。

- 重复用 `duplicates` 跳过，补充用 `supplements` 追加，无关用 `unrelated` 另存。
- 矛盾用 `contradicts`，先征得用户选择，再传 `keep` 保留、`replace` 替换或 `coexist` 共存。
- 补充、另存、替换和共存需要再次提供完整的 `candidate`。跨客户端使用同一库时，在发起冲突的客户端处理。

## 可选的多机 Git 同步

只在**专用的记忆目录**中启用同步。先备份全库，确认目录不处于其他 Git 工作树内，并检查哪些文件可以上传。同步会暂存并提交包括手工修改在内的全部未忽略变更。若记忆目录只是其他仓库的子目录，Git 可能操作上级仓库。不同客户端应避免同时写入、重建或触发同步。

每台机器先设置好 `MEMORY_DIR`，再将下面的 `<git-url>` 替换为同一个可信私有仓库地址。也可以使用各机器均可访问的 Git 裸仓库。

```sh
node dist/bin/mem-sync.js init --remote "<git-url>"
```

`init` 会配置忽略本机候选队列的规则、设置聚合文件的合并方式并提交现有内容。传入 `--remote` 会替换已有的 `origin` 并尝试推送。同步实现选取 Git 列出的首个远端，建议只保留一个记忆库远端。

| 命令 | 行为 |
| --- | --- |
| `node dist/bin/mem-sync.js pull` | 先提交本地变更，再拉取、合并并重建索引 |
| `node dist/bin/mem-sync.js push` | 重建索引、提交并推送，推送失败时尝试合并后重试 |
| `node dist/bin/mem-sync.js sync` | 依次执行拉取和推送 |

可用 `-C "<记忆目录绝对路径>"` 指定本次操作的目录。向导在 `SessionStart` 先运行 `sync --quiet` 再输出导览，在 `Stop` 另行运行 `push --quiet`。手动配置可参考[同步钩子示例](../config/claude-code-hooks.json)，记得替换所有路径。记忆目录不在 Git 工作树内时，这两条同步命令静默跳过。

回合停止时，模型可能还没写入新的候选。若另一台机器马上要使用新记忆，等 `store_memory` 成功后再手动推送，并核对远端提交。排查问题时去掉 `--quiet` 查看输出，同步失败时 CLI 也可能以退出码 0 结束。

**冲突和旧库迁移**需要特别留意。Git 对聚合文件尝试合并，单篇记录发生内容冲突时可能保留本机版本。重建依赖单篇 Markdown 文件头里的分类、摘要、关键词和日期等信息。已有 `scope` 的条目会按归属更新索引，未分类旧文件可保留手工分类。旧文件缺少元数据时，先备份原文、索引和注册表，在独立副本中补全关键词，再检查连续两次重建后路径、分类和原文是否稳定。不要删除原库注册表或用远端同步试验迁移。

## 更新或停用

从源码更新后重新执行 `npm ci` 和 `npm run build`。对照上面的配置更新旧路径，再重启 Claude Code。若旧版 Hook 仍直接读取完整索引，改为调用 `context.js` 才会优先使用导览。若 `UserPromptSubmit` 仅转发 `$USER_PROMPT` 或将 `command` 直接放在事件下，请替换为上面的嵌套结构，确保能处理标准输入中的用户消息。

停用时，仅移除 `~/.claude.json` 中该服务、`~/.claude/settings.json` 中对应命令、全局 `CLAUDE.md` 中的记忆提示和 `mem-reflect.md`。保留记忆目录，其他客户端可以继续使用。

[返回项目首页](../README.md) · [DSH 插件](../plugins/dsh/README.md) · [Codex 接入](codex-integration.md)
