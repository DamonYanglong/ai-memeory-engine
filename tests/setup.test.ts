/**
 * Setup 配置策略单元测试
 * @author longfei5
 * @date 2026/3/12
 *
 * 测试 claude-code.ts 的纯逻辑函数：配置生成、合并、plan/apply 端到端。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  buildMcpConfig,
  buildHooksConfig,
  buildClaudeMdSnippet,
  hasMemorySection,
  mergeMcpToClaudeJson,
  mergeHooksToSettings,
} from "../src/setup/claude-code.js";
import type { SetupConfig } from "../src/setup/types.js";

const makeConfig = (overrides?: Partial<SetupConfig>): SetupConfig => ({
  tool: "claude-code",
  memoryDir: resolve("/home/user/memory"),
  engineDir: resolve("/home/user/mistcedar"),
  ...overrides,
});

describe("buildMcpConfig", () => {
  it("生成正确的 MCP 注册结构", () => {
    const config = makeConfig();
    const result = buildMcpConfig(config);

    expect(result).toEqual({
      command: "node",
      args: [join(config.engineDir, "dist", "adapters", "claude-code", "mcp-server.js")],
      env: { MEMORY_DIR: config.memoryDir },
    });
  });

  it("路径使用 config 中的绝对路径", () => {
    const config = makeConfig({
      engineDir: resolve("/opt/engine"),
      memoryDir: resolve("/data/mem"),
    });
    const result = buildMcpConfig(config);

    expect((result.args as string[])[0]).toBe(
      resolve("/opt/engine/dist/adapters/claude-code/mcp-server.js"),
    );
    expect((result.env as Record<string, string>).MEMORY_DIR).toBe(resolve("/data/mem"));
  });
});

describe("buildHooksConfig", () => {
  it("静态示例与向导使用同样的 Hook 结构及输入转换命令", async () => {
    const config = makeConfig({ engineDir: "/path/to/mistcedar", memoryDir: "/path/to/memory" });
    const hooks = JSON.parse(await readFile("config/claude-code-hooks.json", "utf8"));
    const mcp = JSON.parse(await readFile("config/claude-code-mcp.json", "utf8"));
    expect(hooks.hooks).toEqual(buildHooksConfig(config));
    const server = mcp.mcpServers.mistcedar;
    expect(server.env.MEMORY_DIR).toBe(config.memoryDir);
    expect(server.args).toEqual([config.engineDir + "/dist/adapters/claude-code/mcp-server.js"]);
    expect(mcp["//"]).toContain("~/.claude.json");
  });

  it("生成包含 SessionStart/UserPromptSubmit/Stop 的 hooks 格式", () => {
    const config = makeConfig({ engineDir: resolve("/home/user/my tools/mistcedar") });
    const engine = config.engineDir.replaceAll("\\", "/");
    const result = buildHooksConfig(config);

    expect(result).toHaveProperty("SessionStart");
    expect(result).toHaveProperty("UserPromptSubmit");
    expect(result).toHaveProperty("Stop");

    // SessionStart — 优先导览，旧库回退交给 context.js
    const sessionEntries = result.SessionStart as Array<Record<string, unknown>>;
    expect(sessionEntries).toHaveLength(1);
    const sessionHooks = sessionEntries[0].hooks as Array<Record<string, unknown>>;
    expect(sessionHooks[0].type).toBe("command");
    expect(sessionHooks[0].command).toContain(`"${engine}/dist/bin/context.js"`);
    expect(sessionHooks[0].command).not.toContain("cat ");

    // UserPromptSubmit
    const upsEntries = result.UserPromptSubmit as Array<Record<string, unknown>>;
    expect(upsEntries).toHaveLength(1);
    const upsHooks = upsEntries[0].hooks as Array<Record<string, unknown>>;
    expect(upsHooks[0].type).toBe("command");
    expect(upsHooks[0].command).toBe(
      `USER_PROMPT="$(sh "${engine}/config/codex-scan-shim.sh")" node "${engine}/dist/bin/scan.js"`,
    );

    // Stop
    const stopEntries = result.Stop as Array<Record<string, unknown>>;
    expect(stopEntries).toHaveLength(1);
    const stopHooks = stopEntries[0].hooks as Array<Record<string, unknown>>;
    expect(stopHooks[0].type).toBe("command");
    expect(stopHooks[0].command).toContain("extract-prompt.js");
    expect(stopHooks[0].command).toContain("MEMORY_DIR");
    // 第二个 Stop 钩子：提取后推送同步
    expect(stopHooks[1].type).toBe("command");
    expect(stopHooks[1].command).toContain("mem-sync.js");
    expect(stopHooks[1].command).toContain("push");
  });
});

describe("buildClaudeMdSnippet / hasMemorySection", () => {
  it("生成包含记忆目录路径的提示段落", () => {
    const config = makeConfig();
    const snippet = buildClaudeMdSnippet(config);

    expect(snippet).toContain(join(config.memoryDir, "MEMORY.md"));
    expect(snippet).toContain("mistcedar MCP Server");
    expect(snippet).toContain("<!-- mistcedar -->");
    expect(snippet).not.toContain("ai-memory-engine");
  });

  it("hasMemorySection 检测已注入的标记", () => {
    const config = makeConfig();
    const snippet = buildClaudeMdSnippet(config);

    expect(hasMemorySection(snippet)).toBe(true);
    expect(hasMemorySection("# 全局规则\n<!-- ai-memory-engine -->\n## AI 记忆库")).toBe(true);
    expect(hasMemorySection("# 普通 CLAUDE.md 内容")).toBe(false);
  });
});

describe("mergeMcpToClaudeJson", () => {
  it("空配置时创建 mcpServers 结构", () => {
    const config = makeConfig();
    const { merged, warnings } = mergeMcpToClaudeJson({}, buildMcpConfig(config));

    expect(warnings).toHaveLength(0);
    expect(merged.mcpServers).toEqual({ mistcedar: buildMcpConfig(config) });
  });

  it("检测到旧服务时保留全部原配置，提示单独迁移，避免重复注册", () => {
    const existing = {
      mcpServers: {
        "ai-memory-engine": { command: "old" },
        "other-server": { command: "other" },
      },
    };
    const config = makeConfig();
    const { merged, warnings } = mergeMcpToClaudeJson(existing, buildMcpConfig(config));

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("mcpServers");
    expect(warnings[0]).toContain("node scripts/migrate-mistcedar.mjs --apply");
    expect(merged.mcpServers).toEqual({
      "ai-memory-engine": { command: "old" },
      "other-server": { command: "other" },
    });
  });

  it("保留自定义的 mistcedar，两个名称同时存在时也不自动合并或删除", () => {
    for (const servers of [
      { mistcedar: { command: "custom" } },
      { mistcedar: { command: "custom" }, "ai-memory-engine": { command: "old" } },
    ]) {
      const before = JSON.stringify(servers);
      const { merged, warnings } = mergeMcpToClaudeJson({ mcpServers: servers }, buildMcpConfig(makeConfig()));
      expect(JSON.stringify(merged.mcpServers)).toBe(before);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("mcpServers");
    }
  });

  it("保留 .claude.json 中的其他字段", () => {
    const existing = {
      numStartups: 100,
      installMethod: "native",
    };
    const config = makeConfig();
    const { merged } = mergeMcpToClaudeJson(existing, buildMcpConfig(config));

    expect(merged.numStartups).toBe(100);
    expect(merged.installMethod).toBe("native");
  });
});

describe("mergeHooksToSettings", () => {
  it.each(["mistcedar", "custom engine"])("重复安装 %s 不增加条目，也不覆盖已有命令", (name) => {
    const initial = buildHooksConfig(makeConfig({ engineDir: resolve("/tools", name) }));
    const first = mergeHooksToSettings({}, initial);
    const before = JSON.stringify(first.merged);
    const second = mergeHooksToSettings(first.merged, buildHooksConfig(makeConfig()));
    expect(second.warnings).toHaveLength(3);
    expect(JSON.stringify(second.merged)).toBe(before);
  });

  it("保留旧 Windows 引擎命令，其他程序的同名脚本仍可共存", () => {
    const existing = { hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "D:\\tools\\mistcedar\\dist\\bin\\scan.js"' }] }],
      SessionStart: [{ hooks: [{ type: "command", command: 'node "/other/dist/bin/context.js"' }] }],
    } };
    const { merged, warnings } = mergeHooksToSettings(existing, buildHooksConfig(makeConfig()));
    const hooks = merged.hooks as Record<string, unknown[]>;
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.SessionStart).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("UserPromptSubmit");
  });

  it("空配置时创建 hooks 结构（含 SessionStart）", () => {
    const config = makeConfig();
    const { merged, warnings } = mergeHooksToSettings({}, buildHooksConfig(config));

    expect(warnings).toHaveLength(0);
    expect(merged.hooks).toBeDefined();
    const hooks = merged.hooks as Record<string, unknown[]>;
    expect(hooks.SessionStart).toHaveLength(1);
    expect(hooks.UserPromptSubmit).toHaveLength(1);
    expect(hooks.Stop).toHaveLength(1);
  });

  it("已有其他 hooks 时追加不覆盖", () => {
    const existing = {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: "echo hello" }] },
        ],
        SessionStart: [
          { hooks: [{ type: "command", command: "echo start" }] },
        ],
      },
    };
    const config = makeConfig();
    const { merged, warnings } = mergeHooksToSettings(existing, buildHooksConfig(config));

    expect(warnings).toHaveLength(0);
    const hooks = merged.hooks as Record<string, unknown[]>;
    // UserPromptSubmit 应有 2 条（原有 1 + 新增 1）
    expect(hooks.UserPromptSubmit).toHaveLength(2);
    // SessionStart 应有 2 条（原有 1 + 新增 1，原有不含 ai-memory）
    expect(hooks.SessionStart).toHaveLength(2);
    // Stop 新增 1 条
    expect(hooks.Stop).toHaveLength(1);
  });

  it.each(["ai-memory-engine", "ai-memeory-engine", "mistcedar"])("保留 %s 目录已有的 hooks", (dir) => {
    const existing = {
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: "command",
                command: `node "/path/to/${dir}/dist/bin/scan.js"`,
              },
            ],
          },
        ],
      },
    };
    const config = makeConfig();
    const { merged, warnings } = mergeHooksToSettings(existing, buildHooksConfig(config));

    // UserPromptSubmit 应被跳过
    expect(warnings.some((w) => w.includes("UserPromptSubmit"))).toBe(true);
    // Stop 不受影响，应正常添加
    const hooks = merged.hooks as Record<string, unknown[]>;
    expect(hooks.UserPromptSubmit).toHaveLength(1); // 没追加
    expect(hooks.Stop).toHaveLength(1); // 正常添加
  });

  it("保留 settings.json 中的其他字段", () => {
    const existing = {
      env: { API_KEY: "xxx" },
      enableAllProjectMcpServers: true,
    };
    const config = makeConfig();
    const { merged } = mergeHooksToSettings(existing, buildHooksConfig(config));

    expect((merged.env as Record<string, string>).API_KEY).toBe("xxx");
    expect(merged.enableAllProjectMcpServers).toBe(true);
  });
});

describe("plan / apply 端到端", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "ai-memory-setup-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("MCP 合并后 JSON 可正确序列化", () => {
    const config = makeConfig();
    const { merged } = mergeMcpToClaudeJson(
      { existingKey: "value" },
      buildMcpConfig(config),
    );

    const json = JSON.stringify(merged, null, 2);
    const parsed = JSON.parse(json);

    expect(parsed.existingKey).toBe("value");
    expect(parsed.mcpServers.mistcedar).toBeDefined();
  });

  it("Hooks 合并后包含 SessionStart", () => {
    const config = makeConfig();
    const { merged } = mergeHooksToSettings(
      { existingKey: "value" },
      buildHooksConfig(config),
    );

    const json = JSON.stringify(merged, null, 2);
    const parsed = JSON.parse(json);

    expect(parsed.existingKey).toBe("value");
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.UserPromptSubmit).toHaveLength(1);
    expect(parsed.hooks.Stop).toHaveLength(1);
  });

  it("模拟完整写入流程：MCP → .claude.json，Hooks → settings.json，CLAUDE.md 追加", async () => {
    const claudeJsonPath = join(tmpDir, ".claude.json");
    const settingsDir = join(tmpDir, ".claude");
    const settingsPath = join(settingsDir, "settings.json");
    const claudeMdPath = join(settingsDir, "CLAUDE.md");
    const commandsDir = join(settingsDir, "commands");

    // 模拟已有 .claude.json
    await writeFile(
      claudeJsonPath,
      JSON.stringify({ numStartups: 10, mcpServers: { other: { command: "x" } } }),
      "utf-8",
    );

    // 模拟已有 settings.json
    await mkdir(settingsDir, { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({ env: { KEY: "val" } }),
      "utf-8",
    );

    // 模拟已有 CLAUDE.md
    await writeFile(claudeMdPath, "# 全局规则\n\n原有内容", "utf-8");

    // 读取 → 合并 → 写入
    const existingClaudeJson = JSON.parse(await readFile(claudeJsonPath, "utf-8"));
    const existingSettings = JSON.parse(await readFile(settingsPath, "utf-8"));
    const config = makeConfig();

    const { merged: mergedClaudeJson } = mergeMcpToClaudeJson(
      existingClaudeJson,
      buildMcpConfig(config),
    );
    const { merged: mergedSettings } = mergeHooksToSettings(
      existingSettings,
      buildHooksConfig(config),
    );

    await writeFile(claudeJsonPath, JSON.stringify(mergedClaudeJson, null, 2), "utf-8");
    await writeFile(settingsPath, JSON.stringify(mergedSettings, null, 2), "utf-8");

    // 追加 CLAUDE.md
    const snippet = buildClaudeMdSnippet(config);
    const existingMd = await readFile(claudeMdPath, "utf-8");
    await writeFile(claudeMdPath, existingMd.trimEnd() + "\n" + snippet, "utf-8");

    // 验证 .claude.json
    const resultClaudeJson = JSON.parse(await readFile(claudeJsonPath, "utf-8"));
    expect(resultClaudeJson.numStartups).toBe(10);
    expect(resultClaudeJson.mcpServers.mistcedar.command).toBe("node");
    expect(resultClaudeJson.mcpServers.other.command).toBe("x");
    expect(resultClaudeJson.hooks).toBeUndefined();

    // 验证 settings.json
    const resultSettings = JSON.parse(await readFile(settingsPath, "utf-8"));
    expect(resultSettings.env.KEY).toBe("val");
    expect(resultSettings.hooks.SessionStart).toHaveLength(1);
    expect(resultSettings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(resultSettings.hooks.Stop).toHaveLength(1);
    expect(resultSettings.mcpServers).toBeUndefined();

    // 验证 CLAUDE.md
    const resultMd = await readFile(claudeMdPath, "utf-8");
    expect(resultMd).toContain("# 全局规则");
    expect(resultMd).toContain("原有内容");
    expect(hasMemorySection(resultMd)).toBe(true);
    expect(resultMd).toContain(join(config.memoryDir, "MEMORY.md"));

    // 模拟 Skill 复制
    await mkdir(commandsDir, { recursive: true });
    const skillContent = "# /mem-reflect";
    await writeFile(join(commandsDir, "mem-reflect.md"), skillContent);
    expect(existsSync(join(commandsDir, "mem-reflect.md"))).toBe(true);
  });

  it("CLAUDE.md 已有记忆标记时不重复注入", () => {
    const config = makeConfig();
    const snippet = buildClaudeMdSnippet(config);
    const existingWithMemory = "# 规则\n" + snippet;

    expect(hasMemorySection(existingWithMemory)).toBe(true);
  });
});
