/** 会话导览和只读检索。仅在读取指定详情时返回完整正文。 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";
import { z } from "zod";
import { MEMORY_SCOPES, type MemoryScope, type MemoryType } from "../types/memory.js";

const entryPath = /^(?:cases|details|principles)\/[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*\.md$/;
const scopeType = z.enum(MEMORY_SCOPES);
// 旧版手写 YAML 中的纯数字或布尔关键词可能没有引号。
const textValue = z.union([z.string(), z.number().finite(), z.boolean()]).transform(String);
const entryType = z.object({
  filePath: z.string().regex(entryPath),
  summary: textValue,
  keywords: z.array(textValue).default([]),
  scope: scopeType.optional(),
  // 时间仅用于浏览排序，旧格式的异常值不应导致条目从检索中消失。
  updatedAt: z.string().optional().catch(undefined),
});
type Entry = z.infer<typeof entryType>;
type Hit = Pick<Entry, "filePath" | "summary" | "scope">;
type LookupScope = MemoryScope | "shared" | "personalOrLegacy";
type BrowseOptions = { query?: string; offset?: number; limit?: number };

function page<T>(items: T[], options: BrowseOptions) {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0) || 0);
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 20) || 20));
  return { total: items.length, results: items.slice(offset, offset + limit) };
}

function allowed(scope: Entry["scope"], required: LookupScope): boolean {
  if (required === "personalOrLegacy") return scope === undefined || scope === "personal";
  return required === "shared"
    ? scope === undefined || scope === "personal" || scope === "guide"
    : scope === required;
}

function updateTime(entry: Entry): number {
  const time = Date.parse(entry.updatedAt ?? "");
  return Number.isNaN(time) ? -Infinity : time;
}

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
  const start = /^\uFEFF?---[ \t]*\r?\n/.exec(raw);
  if (!start) return undefined;
  const body = raw.slice(start[0].length);
  const end = /^---[ \t]*\r?$/m.exec(body);
  if (!end) throw new Error("记忆文件头未闭合。");
  const parsed = yaml.load(body.slice(0, end.index), { schema: yaml.JSON_SCHEMA });
  if (parsed === undefined) return undefined;
  return z.object({ scope: scopeType.optional() }).parse(parsed).scope;
}

export class MemoryLookup {
  constructor(private readonly dir: string) {}

  /** 只接受内部固定文件和通过 entryPath 校验的相对路径。目录软链也必须拒绝。 */
  private async localFile(relative: string): Promise<string | null> {
    try {
      if ((await lstat(this.dir)).isSymbolicLink()) return null;
      const file = join(await realpath(this.dir), relative);
      if (await realpath(file) !== file) return null;
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.nlink !== 1 || await realpath(file) !== file) return null;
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
    if (raw === null) return entries; // 尚未初始化。空文件则属于损坏的注册表。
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

  /** 只有所有者浏览全库时可省略范围。模型检索时索引和文件头都必须在允许范围内。 */
  private async checkedFile(entry: Entry, required?: LookupScope) {
    if (required && entry.scope && !allowed(entry.scope, required)) return null;
    const raw = await this.localFile(entry.filePath);
    if (raw === null) return null;
    try {
      const scope = headerScope(raw) ?? entry.scope;
      if (required && !allowed(scope, required)) return null;
      return { raw, scope };
    } catch {
      return null;
    }
  }

  /** 指定已注册的路径即显式请求原文，包含历史修订和来源。 */
  async read(filePath: string, requiredScope?: LookupScope): Promise<string | null> {
    if (!entryPath.test(filePath)) return null;
    const entry = (await this.entries()).get(filePath);
    if (!entry) return null;
    if (requiredScope === undefined) return this.localFile(filePath);
    return (await this.checkedFile(entry, requiredScope))?.raw ?? null;
  }

  /** 全库接口只用于本地所有者的查看页面，模型工具须用 read(path, "shared")。 */
  async readLibrary(filePath: string): Promise<string | null> {
    if (!entryPath.test(filePath)) return null;
    const entry = (await this.entries()).get(filePath);
    return entry ? (await this.checkedFile(entry))?.raw ?? null : null;
  }

  private async browseEntries(text = "", required?: MemoryScope) {
    const query = normalize(text).trim();
    const candidates = [...(await this.entries()).values()].filter(entry =>
      !query || normalize(entry.summary).includes(query) ||
      entry.keywords.some(key => normalize(key).includes(query)));
    const matches: Entry[] = [];
    // 批量核对文件和归属，限制同一时刻打开的文件数，不保留正文。
    const batchSize = 8;
    for (let i = 0; i < candidates.length; i += batchSize) {
      await Promise.all(candidates.slice(i, i + batchSize).map(async entry => {
        const file = await this.checkedFile(entry, required);
        if (file) matches.push({ ...entry, scope: file.scope });
      }));
    }
    return matches.sort((a, b) => updateTime(b) - updateTime(a) || a.filePath.localeCompare(b.filePath));
  }

  async browse(options: BrowseOptions & { scope: MemoryScope }) {
    const scope = scopeType.parse(options.scope);
    const matches = await this.browseEntries(options.query, scope);
    return page(matches.map(entry => ({ ...entry, scope })), options);
  }

  /** 全库包含历史与未分类记录。搜索结果先统计各类别数量，再按类别分页。 */
  async browseLibrary(options: BrowseOptions & { type?: MemoryType } = {}) {
    const counts: Record<MemoryType, number> = { principles: 0, cases: 0, details: 0 };
    const results: (Entry & { type: MemoryType })[] = [];
    for (const entry of await this.browseEntries(options.query)) {
      // entryPath 已校验三种合法目录，旧条目不一定保存 type。
      const type = entry.filePath.split("/")[0] as MemoryType;
      counts[type]++;
      if (options.type === undefined || options.type === type) results.push({ ...entry, type });
    }
    return { ...page(results, options), counts };
  }

  async search(
    query: string,
    options: { limit?: number; includeHistory?: boolean; scope?: LookupScope } = {},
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
      if (options.scope) {
        if (options.scope === "history" && !options.includeHistory) continue;
        const file = await this.checkedFile(entry, options.scope);
        if (!file) continue;
        results.push({ filePath, summary, scope: file.scope });
        if (results.length >= limit) break;
        continue;
      }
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
