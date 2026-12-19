/** 检索、完整读取和 SessionStart 入口的隔离回归。 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MemoryLookup } from "../src/core/retrieval/index.js";

const tsx = createRequire(import.meta.url).resolve("tsx/cli");

/** 未启用开发者模式的 Windows 通常不允许创建文件软链，改用同样应拒绝的硬链。 */
async function fileLink(target: string, dest: string) {
  try {
    await symlink(target, dest);
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    await link(target, dest);
  }
}

describe("MemoryLookup", () => {
  let dir: string;
  let lookup: MemoryLookup;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "memory-lookup-"));
    for (const sub of [".meta", "details", "principles", "cases"]) await mkdir(join(dir, sub));
    lookup = new MemoryLookup(dir);
  });

  afterEach(async () => rm(dir, { recursive: true, force: true }));

  async function registry(entries: object[]) {
    await writeFile(join(dir, ".meta/registry.yaml"), JSON.stringify({ entries }));
  }

  const current = {
    filePath: "principles/排期.md", summary: "按确认清单创建排期",
    scope: "personal", keywords: ["日程", "schedule"],
  };
  const old = {
    filePath: "cases/旧流程.md", summary: "日程历史排期",
    scope: "history", keywords: ["日程"],
  };

  it("同分时先展示当前个人偏好，多词查询用完整命中优先", async () => {
    const related = {...current, scope: "guide", filePath: "cases/related.md"};
    const noise = {...current, summary: "别的内容", filePath: "cases/noise.md"};
    for (const item of [related, noise, current]) {
      await writeFile(join(dir, item.filePath), "test");
    }
    await registry([related, noise, current]);
    const matches = (await lookup.search("日程 排期")).results;
    expect(matches.map(m => m.filePath)).toEqual([current.filePath, related.filePath, noise.filePath]);
  });

  it("按摘要和关键词共同匹配，历史需显式选择，读取不丢失尾部修订", async () => {
    const raw = "# 标题\n\n## 规范\n\n按确认清单\n\n## 追加纠正\n\n不主动改状态。\n";
    await writeFile(join(dir, current.filePath), raw);
    await writeFile(join(dir, old.filePath), "# 历史排期");
    await registry([old, current]);
    const before = await readFile(join(dir, ".meta/registry.yaml"), "utf8");
    expect((await lookup.search("日程 排期")).results).toEqual([{
      filePath: current.filePath, summary: current.summary, scope: "personal",
    }]);
    expect((await lookup.search("SCHEDULE")).results).toHaveLength(1);
    expect((await lookup.search("日程", { includeHistory: true })).results).toHaveLength(2);
    expect((await lookup.search("无关")).message).toContain("未找到");
    expect((await lookup.search("   ")).results).toEqual([]);
    expect(await lookup.read(current.filePath)).toBe(raw);
    expect(await readFile(join(dir, ".meta/registry.yaml"), "utf8")).toEqual(before);
  });

  it("旧注册表缺少范围时尊重文件头的历史标记", async () => {
    await registry([{ ...old, scope: undefined }]);
    await writeFile(join(dir, old.filePath), "---\nscope: history\n---\n# 仅供追溯\n");
    expect((await lookup.search("日程")).results).toEqual([]);
    expect((await lookup.search("日程", { includeHistory: true })).results[0].scope).toBe("history");
  });

  it("shared 用中文原句匹配未分类旧库、个人偏好和操作指南，保留实际归属", async () => {
    const legacy = { filePath: "cases/旧格式.md", summary: "开始前核对", keywords: ["日程", 2024, true] };
    const guide = { ...current, filePath: "details/指南.md", scope: undefined };
    await registry([current, legacy, guide]);
    await writeFile(join(dir, current.filePath), "# 个人偏好");
    await writeFile(join(dir, legacy.filePath), "# 旧版");
    await writeFile(join(dir, guide.filePath), "---\nscope: guide\n---\n# 操作指南");
    const shared = { scope: "shared" } as const;
    const hits = (await lookup.search("我应该如何处理日程？", shared)).results;
    expect(hits).toHaveLength(3);
    expect(hits.map(item => item.scope)).toEqual(["personal", undefined, "guide"]);
    for (const [file, text] of [[current, "个人偏好"], [legacy, "旧版"], [guide, "操作指南"]] as const) {
      expect(await lookup.read(file.filePath, "shared")).toContain(text);
    }
    expect((await lookup.search("2024", shared)).results[0].filePath).toBe(legacy.filePath);
  });

  it("shared 拒绝注册表或文件头声明的其他范围、非法值及损坏的文件头", async () => {
    const blocked = ["history", "project", "environment", "invalid", "shared", null];
    const rows = blocked.flatMap((scope, i) => [
      { ...current, filePath: "cases/registry-" + i + ".md", scope },
      { ...current, filePath: "cases/header-" + i + ".md" },
    ]);
    const broken = { ...current, filePath: "cases/broken.md", scope: undefined };
    await registry([...rows, broken]);
    for (let i = 0; i < blocked.length; i++) {
      await writeFile(join(dir, rows[i * 2].filePath), "---\nscope: guide\n---\n正文");
      await writeFile(join(dir, rows[i * 2 + 1].filePath),
        "\uFEFF--- \r\nscope: " + blocked[i] + "\r\n--- \r\n正文");
    }
    await writeFile(join(dir, broken.filePath), "---\nscope: history\n无结束标记");
    expect((await lookup.search("日程", { scope: "shared", includeHistory: true })).results).toEqual([]);
    for (const row of [...rows, broken]) expect(await lookup.read(row.filePath, "shared")).toBeNull();
  });

  it("按相关度排序，限制结果条数并跳过不存在的文件", async () => {
    const many = Array.from({ length: 24 }, (_, i) => ({
      ...current, filePath: "details/" + i + ".md", summary: "日程使用", keywords: ["日程"],
    }));
    await Promise.all([...many, current].map(e => writeFile(join(dir, e.filePath), "# 摘要")));
    await registry([...many, current, { ...current, filePath: "cases/missing.md" }]);
    const result = await lookup.search("日程 排期", { limit: 1 });
    expect(result.results.map(r => r.filePath)).toEqual([current.filePath]);
    expect((await lookup.search("日程")).results).toHaveLength(5);
    expect((await lookup.search("日程", { limit: 999 })).results).toHaveLength(20);
    expect((await lookup.search("schedule")).results).toHaveLength(1);
  });

  it("只返回三个目录中已注册的普通 Markdown，拒绝非法路径及目录和文件链接", async () => {
    const paths = [
      "cases/../README.md", "details/嵌套/页.md", "cases/链接.md", "details/页.md",
      "cases/链接.txt", "rules/页.md", "cases/..\\README.md", join(dir, "README.md"),
    ];
    await registry(paths.map(filePath => ({ ...current, filePath })));
    await writeFile(join(dir, "README.md"), "仅作说明");
    await writeFile(join(dir, "cases/链接.txt"), "仅作测试");
    await writeFile(join(dir, "cases/未注册.md"), "未注册");
    await fileLink(join(dir, "README.md"), join(dir, "cases/链接.md"));
    await mkdir(join(dir, "rules/嵌套"), { recursive: true });
    await writeFile(join(dir, "rules/页.md"), "其他规则");
    await writeFile(join(dir, "rules/嵌套/页.md"), "嵌套规则");
    await rm(join(dir, "details"), { recursive: true });
    await symlink(join(dir, "rules"), join(dir, "details"), process.platform === "win32" ? "junction" : "dir");
    for (const key of [...paths, "cases/未注册.md"]) {
      expect(await lookup.read(key)).toBeNull();
      expect(await lookup.read(key, "shared")).toBeNull();
      expect(await lookup.readLibrary(key)).toBeNull();
    }
    expect((await lookup.search("日程")).results).toEqual([]);
    expect((await lookup.browseLibrary()).total).toBe(0);
  });

  it("导览和注册表不跟随链接", async () => {
    await writeFile(join(dir, current.filePath), "不应注入");
    await fileLink(join(dir, current.filePath), join(dir, "GUIDE.md"));
    await writeFile(join(dir, "MEMORY.md"), "旧索引");
    await writeFile(join(dir, "test.yaml"), JSON.stringify({ entries: [current] }));
    await fileLink(join(dir, "test.yaml"), join(dir, ".meta/registry.yaml"));
    expect(await lookup.guide()).toBe("旧索引");
    expect(await lookup.read(current.filePath)).toBeNull();
    expect(await lookup.readLibrary(current.filePath)).toBeNull();
  });

  it("CLI 输出短导览、旧库全文回退及按需查询结果", async () => {
    const context = (...args: string[]) => execFileSync(process.execPath, [
      tsx, resolve("src/bin/context.ts"), ...args,
    ], { encoding: "utf8", env: { ...process.env, MEMORY_DIR: dir } });
    await writeFile(join(dir, "MEMORY.md"), "旧索引\n");
    expect(context()).toBe("旧索引\n");
    await writeFile(join(dir, "GUIDE.md"), "  \n");
    expect(context()).toBe("旧索引\n");
    await writeFile(join(dir, "GUIDE.md"), "短导览\n");
    expect(context()).toBe("短导览\n");
    expect(JSON.parse(context("--zcode"))).toEqual({ additionalContext: "短导览\n" });
    await registry([old]);
    await writeFile(join(dir, old.filePath), "旧流程");
    expect(JSON.parse(context("--query", "日程", "--history")).results[0].filePath).toBe(old.filePath);
  }, 15_000);

  it("MCP 提供只读检索、原文和安全的错误响应", async () => {
    await registry([old, current]);
    const raw = "# 新规则\n\n## 后续纠正\n不主动改状态。\n";
    await writeFile(join(dir, current.filePath), raw);
    await writeFile(join(dir, old.filePath), "历史");
    const client = new Client({ name: "memory-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsx, resolve("src/adapters/claude-code/mcp-server.ts")],
      env: { MEMORY_DIR: dir },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      for (const name of ["search_memory", "read_memory"]) {
        expect(tools.find(t => t.name === name)?.annotations?.readOnlyHint).toBe(true);
      }
      const search = await client.callTool({ name: "search_memory", arguments: { query: "日程" } });
      expect(JSON.stringify(search.content)).toContain(current.filePath);
      expect(JSON.stringify(search.content)).not.toContain(old.filePath);
      const read = (filePath: string) => client.callTool({ name: "read_memory", arguments: { filePath } });
      expect((await read(current.filePath)).content).toEqual([{ type: "text", text: raw }]);
      expect((await read("../README.md")).isError).toBe(true);
      await writeFile(join(dir, ".meta/registry.yaml"), "[invalid-private-data");
      const error = await read(current.filePath);
      expect(error.isError).toBe(true);
      expect(JSON.stringify(error.content)).not.toContain("invalid-private-data");
    } finally {
      await client.close();
    }
  }, 15_000);
});
