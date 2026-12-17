/** 会话导览和只读检索。仅在读取指定详情时返回完整正文。 */
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { MEMORY_SCOPES } from "../types/memory.js";

const entryPath = /^(?:cases|details|principles)\/[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*\.md$/;
const scopeType = z.enum(MEMORY_SCOPES);
const entryType = z.object({
  filePath: z.string().regex(entryPath),
  summary: z.string(),
  keywords: z.array(z.string()).default([]),
  scope: scopeType.optional(),
});
type Entry = z.infer<typeof entryType>;
type Hit = Omit<Entry, "keywords">;

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** 多词累加相关度，精确关键词权重更高。适配未分词的中文查询。 */
function relevance(entry: Entry, terms: string[]): number {
  const summary = normalize(entry.summary);
  const keys = entry.keywords.map(normalize);
  let score = 0;
  for (const term of terms) {
    if (keys.includes(term)) score += 3;
    else if (summary.includes(term) || keys.some(k => k.includes(term))) score += 2;
    else if (keys.some(k => k.length >= 2 && /\p{Script=Han}/u.test(k) && term.includes(k))) score++;
  }
  if (score === 0) return 0;
  // 按术语匹配度排序；同等命中时优先展示当前偏好与摘要开头的主题。
  return score * 4 + (entry.scope === "personal" ? 2 : 0) +
    (terms.some((term) => summary.startsWith(term)) ? 1 : 0);
}

/** 旧注册表可能还没有 scope。只解析 YAML 数据，默认不检索历史条目。 */
function headerScope(raw: string): Entry["scope"] {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!header) return undefined;
  const parsed = yaml.load(header[1], { schema: yaml.JSON_SCHEMA });
  return z.object({ scope: scopeType.optional() }).parse(parsed).scope;
}

export class MemoryLookup {
  constructor(private readonly dir: string) {}

  /** 只接受内部固定文件和通过 entryPath 校验的相对路径。目录软链也必须拒绝。 */
  private async localFile(relative: string): Promise<string | null> {
    try {
      const file = join(await realpath(this.dir), relative);
      if (await realpath(file) !== file) return null;
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await fd.stat()).isFile() || await realpath(file) !== file) return null;
        return await fd.readFile("utf8");
      } finally {
        await fd.close();
      }
    } catch {
      return null;
    }
  }

  async guide(): Promise<string> {
    const guide = await this.localFile("GUIDE.md");
    return guide?.trim() ? guide : (await this.localFile("MEMORY.md")) ?? "";
  }

  private async entries(): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>();
    const raw = await this.localFile(".meta/registry.yaml");
    if (!raw) return entries;
    let rows: unknown[];
    try {
      rows = z.object({ entries: z.array(z.unknown()) })
        .parse(yaml.load(raw, { schema: yaml.JSON_SCHEMA })).entries;
    } catch {
      // 不向调用方暴露 YAML 解析错误携带的注册表原文片段。
      throw new Error("记忆注册表格式异常，请检查 .meta/registry.yaml。");
    }
    for (const row of rows) {
      const entry = entryType.safeParse(row);
      if (entry.success) entries.set(entry.data.filePath, entry.data);
    }
    return entries;
  }

  /** 指定已注册的路径即显式请求原文，包含历史修订和来源。 */
  async read(filePath: string): Promise<string | null> {
    if (!entryPath.test(filePath) || !(await this.entries()).has(filePath)) return null;
    return this.localFile(filePath);
  }

  async search(
    query: string,
    options: { limit?: number; includeHistory?: boolean } = {},
  ): Promise<{ results: Hit[]; message?: string }> {
    const limit = Math.max(1, Math.min(20, Math.trunc(options.limit ?? 5) || 5));
    const terms = [...new Set(normalize(query).split(/[\s,;、。]+/).filter(Boolean))];
    if (!terms.length) return { results: [], message: "请输入检索关键词。" };
    const entries = await this.entries();
    const ranked = [...entries.values()]
      .filter(entry => options.includeHistory || entry.scope !== "history")
      .map(entry => ({ entry, score: relevance(entry, terms) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const results: Hit[] = [];
    for (const { entry } of ranked) {
      const { filePath, summary } = entry;
      const raw = await this.localFile(filePath);
      if (raw === null) continue;
      let scope = entry.scope;
      if (!scope) {
        try {
          scope = headerScope(raw);
        } catch {
          continue; // 旧文件头损坏时，无法判定范围，不把历史记录误当作现行规则。
        }
      }
      if (!options.includeHistory && scope === "history") continue;
      results.push({ filePath, summary, scope });
      if (results.length >= limit) break;
    }
    return results.length ? { results } : { results, message: "未找到匹配的记忆。" };
  }
}
