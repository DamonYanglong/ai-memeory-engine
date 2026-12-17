#!/usr/bin/env node

/**
 * 提取 Prompt CLI — Stop Hook 调用
 * @author longfei5
 * @date 2026/3/12
 *
 * 读取候选队列，如果有候选项则输出提取 Prompt。
 * 宿主模型收到后执行记忆提取流程。
 * 队列为空时静默退出。
 */

import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../core/storage/fs-utils.js";
import { isCandidateText } from "../core/extractor/patterns.js";
import { CandidateQueue } from "../core/storage/candidate-queue.js";
import { buildExtractPrompt } from "../core/extractor/prompts.js";

const memoryDir = process.env.MEMORY_DIR ?? join(process.cwd(), "memory");
const queue = new CandidateQueue(memoryDir);

async function main() {
  const items = (await queue.getAll()).filter((item) => isCandidateText(item.matchedText));

  if (items.length === 0) {
    process.exit(0);
  }

  // Stop 可能反复触发。缓存摘要，不保存原文，也不清空跨会话的候选队列。
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const marker = join(tmpdir(), "ai-memory-review-" + hash(resolve(memoryDir)));
  const fingerprint = hash(JSON.stringify(items));
  if ((await readFile(marker, "utf8").catch(() => "")) === fingerprint) return;
  console.log(buildExtractPrompt(items));
  await writeFileAtomic(marker, fingerprint);
}

main().catch(() => process.exit(0));
