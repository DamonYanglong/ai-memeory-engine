# 在 Codex 中使用雾杉

Codex 可以通过本地 MCP 服务读取和保存记忆。DSH 原生插件与它共用同一个目录即可。下方配置适合手动接入，仓库的安装向导目前面向 Claude Code。

## 注册服务

已有旧服务时，按[升级步骤](../README.md#从-ai-memory-engine-升级)更新表名及其环境变量子表，保留 `args` 和 `MEMORY_DIR` 的绝对路径。

按[构建步骤](../README.md#从源码构建)编译引擎。将以下条目合并到 `~/.codex/config.toml`。如果已有同名服务，更新原条目，保留其余设置。

~~~toml
[mcp_servers.mistcedar]
command = "node"
args = ["/home/you/tools/mistcedar/dist/adapters/claude-code/mcp-server.js"]

[mcp_servers.mistcedar.env]
MEMORY_DIR = "/home/you/ai-memory/memory"
~~~

将两个路径替换为本机绝对路径。Windows 可使用 `D:/tools/mistcedar/dist/adapters/claude-code/mcp-server.js` 和 `D:/memory`。服务入口虽然位于 `claude-code` 目录，但使用标准 MCP stdio 协议。图形客户端找不到 Node 时，可把 `command` 改成 Node 可执行文件的绝对路径。

开启新会话，先让 Codex 调用 `get_memory_stats`，然后使用 `search_memory` 查找已知关键词。若返回空库，检查 `MEMORY_DIR` 是否指向包含 `.meta/registry.yaml` 的目录。参阅 [Codex MCP 文档](https://developers.openai.com/codex/mcp/) 和[工具清单](claude-code.md)。

## 可选的会话导览和候选提示

只使用 MCP 时，模型按需调用工具。还希望自动加载导览和检查中文偏好时，可在支持 [Codex Hooks](https://developers.openai.com/codex/hooks/) 的环境中把以下事件合并到 `~/.codex/hooks.json`。示例使用 POSIX Shell 语法，需替换引擎路径和记忆路径。按宿主提示检查并信任你认可的命令。

~~~json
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
    ]
  }
}
~~~

- `SessionStart` 加载 `GUIDE.md`。导览不存在或为空时，会把完整 `MEMORY.md` 交给宿主。只想按需检索时可省略该事件。
- `UserPromptSubmit` 通过[输入转换脚本](../config/codex-scan-shim.sh)读取用户原文，命中时输出候选提示。模型决定是否调用 `scan_message` 入队。仅命中规则不会保存正式记忆。
- 需要回顾时，可让模型调用 `get_extract_prompt`，核对本轮用户原文后按需使用 `store_memory`。队列按主机区分，注意保留其他会话的候选。

原有 `Stop` 钩子若仅打印提取提示，不应据此认定模型已经保存。以工具返回值和新会话检索结果为准。若已用其他客户端同步记忆，不必增加第二套推送钩子。

## 数据和停用

记忆、候选和导览可能进入模型上下文。请使用可信目录，避免写入敏感信息。多机配置见[同步说明](claude-code.md#可选的多机-git-同步)。

停用时移除本服务和相关 Hook 条目，保留其他配置和记忆文件。若只修改 GitHub 仓库名，服务路径与记忆目录均可保持不变。
