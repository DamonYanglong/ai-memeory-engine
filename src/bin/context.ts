#!/usr/bin/env node

/** SessionStart 短导览；--query 供没有记忆 MCP 的客户端按需检索。 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { MemoryLookup } from "../core/retrieval/index.js";

async function main() {
  const { values } = parseArgs({
    options: {
      zcode: { type: "boolean" },
      query: { type: "string" },
      history: { type: "boolean" },
    },
  });
  const lookup = new MemoryLookup(process.env.MEMORY_DIR ?? join(process.cwd(), "memory"));
  const text = values.query === undefined
    ? await lookup.guide()
    : JSON.stringify(await lookup.search(values.query, { includeHistory: values.history }));
  process.stdout.write(values.zcode
    ? JSON.stringify({ additionalContext: text || "记忆库为空，暂无跨会话记忆。" })
    : text);
}

main().catch(() => {
  console.error("无法读取记忆，请检查参数、记忆目录和注册表。");
  process.exitCode = 1;
});
