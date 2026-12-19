import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryLookup } from "../src/core/retrieval/index.js";

describe("MemoryLookup.browse", () => {
  let dir: string;
  let lookup: MemoryLookup;
  const project = { scope: "project" } as const;
  const entry = {
    ...project, filePath: "details/a.md", summary: "文档排版", keywords: ["Layout"],
    updatedAt: "2026-04-04T08:00:00+08:00",
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "memory-browse-"));
    for (const sub of [".meta", "details"]) await mkdir(join(dir, sub));
    lookup = new MemoryLookup(dir);
  });

  afterEach(async () => rm(dir, { recursive: true, force: true }));

  async function registry(entries: object[]) {
    await writeFile(join(dir, ".meta/registry.yaml"), JSON.stringify({ entries }));
  }

  it("按真实更新时间倒序，对摘要和关键词做不区分大小写的子串匹配，不暴露正文", async () => {
    const later = { ...entry, filePath: "details/b.md", summary: "API 设计",
      keywords: ["interface"], updatedAt: "2026-04-04T01:00:00Z" };
    await registry([{ ...entry, hitCount: 123 }, later]);
    for (const item of [entry, later]) await writeFile(join(dir, item.filePath), "仅正文有此词");
    const before = await readFile(join(dir, ".meta/registry.yaml"), "utf8");
    expect(await lookup.browse(project)).toEqual({ total: 2, results: [later, entry] });
    expect(await lookup.browse({ ...project, query: "  aYo " })).toEqual({ total: 1, results: [entry] });
    expect(await lookup.browse({ ...project, query: "pi 设" })).toEqual({ total: 1, results: [later] });
    expect(await lookup.browse({ ...project, query: "正文" })).toEqual({ total: 0, results: [] });
    expect(await readFile(join(dir, ".meta/registry.yaml"), "utf8")).toBe(before);
  });

  it("先排除缺失文件与越界路径，再分页，默认 20 条且最多 50 条", async () => {
    const rows = Array.from({ length: 53 }, (_, i) => ({
      ...entry, filePath: "details/" + i + ".md", updatedAt: new Date(i * 1000).toISOString(),
    }));
    await registry([...rows, entry, { ...entry, filePath: "details/../README.md" }]);
    await writeFile(join(dir, "README.md"), "# 说明");
    await Promise.all(rows.map(row => writeFile(join(dir, row.filePath), "# 详情")));
    const sorted = rows.reverse();
    expect(await lookup.browse(project)).toEqual({ total: 53, results: sorted.slice(0, 20) });
    expect(await lookup.browse({ ...project, offset: 2, limit: 999 }))
      .toEqual({ total: 53, results: sorted.slice(2, 52) });
    expect(await lookup.browse({ ...project, offset: 53 })).toEqual({ total: 53, results: [] });
  });

  it("范围必填，隐藏未注册、归属不明、文件头损坏或与索引冲突的条目", async () => {
    const legacy = { filePath: "details/legacy.md", summary: "历史格式", updatedAt: 123 };
    const personal = { ...entry, filePath: "details/personal.md", scope: "personal" };
    await registry([entry, personal, legacy, { ...entry, filePath: "details/broken.md" },
      { ...legacy, filePath: "details/unknown.md" }]);
    await writeFile(join(dir, entry.filePath), "---\nscope: history\n---\n# 已废弃");
    await writeFile(join(dir, personal.filePath), "# 私人");
    await writeFile(join(dir, legacy.filePath), "---\nscope: project\n---\n# 旧条目");
    await writeFile(join(dir, "details/broken.md"), "---\nscope: [\n---\n# 损坏");
    await writeFile(join(dir, "details/unknown.md"), "# 未分类");
    await writeFile(join(dir, "details/unregistered.md"), "---\nscope: project\n---\n# 未注册");
    // @ts-expect-error 运行时也不能缺省范围
    await expect(lookup.browse({})).rejects.toThrow();
    expect(await lookup.browse(project)).toEqual({ total: 1, results: [{
      ...project, filePath: legacy.filePath, summary: legacy.summary, keywords: [],
    }] });
    expect(await lookup.browse({ scope: "personal" })).toEqual({ total: 1, results: [personal] });
    // 原有非限定检索仍然允许未分类的旧文件。
    expect((await lookup.search("历史格式")).results).toEqual([{
      ...project, filePath: legacy.filePath, summary: legacy.summary,
    }, { scope: undefined, filePath: "details/unknown.md", summary: legacy.summary }]);
    expect((await lookup.search("历史格式", project)).results.map(r => r.filePath)).toEqual([legacy.filePath]);
    expect((await lookup.search("文档", project)).results).toEqual([]);
    expect(await lookup.read(legacy.filePath)).toContain("旧条目");
    expect(await lookup.read(legacy.filePath, "project")).toContain("旧条目");
    expect(await lookup.read(legacy.filePath, "personal")).toBeNull();
    expect(await lookup.read(personal.filePath, "personal")).toBe("# 私人");
    expect(await lookup.read(personal.filePath, "project")).toBeNull();
    expect(await lookup.read(entry.filePath)).toContain("已废弃");
    for (const path of [entry.filePath, "details/broken.md", "details/unknown.md", "details/unregistered.md"]) {
      expect(await lookup.read(path, "project")).toBeNull();
    }
  });

  it("不跟随记忆目录的软链", async () => {
    await registry([{ ...entry, filePath: "cases/a.md" }]);
    await writeFile(join(dir, entry.filePath), "# 仅供测试");
    await symlink(join(dir, "details"), join(dir, "cases"), "junction");
    expect(await lookup.browse(project)).toEqual({ total: 0, results: [] });
    expect(await lookup.read("cases/a.md", "project")).toBeNull();
  });

  it("所有者全库保留旧库、历史及所有合法归属，搜索先统计类别再分页", async () => {
    for (const sub of ["principles", "cases"]) await mkdir(join(dir, sub));
    const rows = [
      { filePath: "principles/legacy.md", summary: "规范细节", keywords: ["API", 123] },
      { filePath: "cases/history.md", summary: "历史 API", scope: "history" },
      { filePath: "principles/personal.md", summary: "API 个人偏好", scope: "personal" },
      { filePath: "cases/guide.md", summary: "操作指南", scope: "guide" },
      { filePath: "details/env.md", summary: "API 配置" },
      { filePath: "details/project.md", summary: "API 项目", scope: "project" },
    ].map((row, i) => ({ ...row, updatedAt: new Date(i * 1000).toISOString() }));
    await registry([...rows, { ...entry, summary: "API 缺失" }]);
    for (const row of rows) await writeFile(join(dir, row.filePath), "# 详情");
    const env = rows[4];
    const raw = "---\nscope: environment\n---\n# 本机原文\n";
    await writeFile(join(dir, env.filePath), raw);
    const library = await lookup.browseLibrary();
    expect(library.total).toBe(6);
    expect(library.counts).toEqual({ principles: 2, cases: 2, details: 2 });
    expect(library.results.map(item => item.scope)).toEqual([
      "project", "environment", "guide", "personal", "history", undefined,
    ]);
    expect(library.results[1]).toEqual({ ...env, type: "details", scope: "environment", keywords: [] });
    expect(await lookup.readLibrary(env.filePath)).toBe(raw);
    expect(await lookup.readLibrary(rows[1].filePath)).toBe("# 详情");
    expect(await lookup.readLibrary(entry.filePath)).toBeNull();
    expect(await lookup.browseLibrary({ query: "api", type: "principles", offset: 1, limit: 1 }))
      .toEqual({
        counts: { principles: 2, cases: 1, details: 2 }, total: 2,
        results: [{ ...rows[0], keywords: ["API", "123"], type: "principles" }],
      });
    expect((await lookup.browseLibrary({ query: "本机原文" })).total).toBe(0);
  });

  it("缺少注册表时是空库，空文件或格式错误时报错且不泄露内容", async () => {
    expect(await lookup.browseLibrary()).toEqual({
      total: 0, counts: { principles: 0, cases: 0, details: 0 }, results: [],
    });
    for (const text of ["", "entries: [private", "entries: private"]) {
      await writeFile(join(dir, ".meta/registry.yaml"), text);
      await expect(lookup.browseLibrary()).rejects.toThrow(/^记忆注册表格式异常，请检查 \.meta\/registry\.yaml。$/);
      await expect(lookup.readLibrary(entry.filePath)).rejects.toThrow("记忆注册表格式异常");
    }
  });
});
