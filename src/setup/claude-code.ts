/**
 * Claude Code 配置策略
 * @author longfei5
 * @date 2026/3/12
 *
 * 负责生成 MCP Server、Hooks 配置，并将其安全合并到对应的配置文件：
 * - MCP Server → ~/.claude.json（Claude Code 运行时加载）
 * - Hooks → ~/.claude/settings.json（设置文件）
 */

import { readFile, writeFile, copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { homedir } from "node:os";
import type { SetupConfig, SetupPlan, SetupAction, SetupResult } from "./types.js";

/** Claude Code 配置文件路径 */
const CLAUDE_JSON_PATH = join(homedir(), ".claude.json");

/** Claude Code 设置目录 */
const CLAUDE_DIR = join(homedir(), ".claude");
const SETTINGS_PATH = join(CLAUDE_DIR, "settings.json");
const COMMANDS_DIR = join(CLAUDE_DIR, "commands");
const CLAUDE_MD_PATH = join(CLAUDE_DIR, "CLAUDE.md");

// ─── 配置生成 ──────────────────────────────────

/**
 * 生成 MCP Server 注册配置
 */
export function buildMcpConfig(config: SetupConfig): Record<string, unknown> {
  return {
    command: "node",
    args: [join(config.engineDir, "dist/adapters/claude-code/mcp-server.js")],
    env: {
      MEMORY_DIR: config.memoryDir,
    },
  };
}

/** Hook 由 POSIX Shell 执行。保留含空格的路径，避免解释路径中的变量和命令。 */
function shellPath(dir: string, file = ""): string {
  const path = join(dir, file).split(sep).join("/");
  return '"' + path.replace(/["$`\\]/g, "\\$&") + '"';
}

/**
 * 生成 Hooks 配置（符合真实 settings.json 格式）
 *
 * 同步钩子（mem-sync）在 memory 目录不是 git 仓库时自动静默跳过，
 * 未开启多机同步的环境不受影响。
 */
export function buildHooksConfig(
  config: SetupConfig,
): Record<string, unknown[]> {
  const memory = shellPath(config.memoryDir);
  const context = shellPath(config.engineDir, "dist/bin/context.js");
  const memSync = shellPath(config.engineDir, "dist/bin/mem-sync.js");
  const shim = shellPath(config.engineDir, "config/codex-scan-shim.sh");
  const scan = shellPath(config.engineDir, "dist/bin/scan.js");
  const extract = shellPath(config.engineDir, "dist/bin/extract-prompt.js");
  return {
    SessionStart: [
      {
        hooks: [
          {
            type: "command",
            // 先同步远端记忆，再读取导览或旧版索引（; 连接保证同步失败不阻断注入）
            command: `MEMORY_DIR=${memory} node ${memSync} sync --quiet; MEMORY_DIR=${memory} node ${context}`,
          },
        ],
      },
    ],
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: "command",
            command: `USER_PROMPT="$(sh ${shim})" node ${scan}`,
          },
        ],
      },
    ],
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: `MEMORY_DIR=${memory} node ${extract}`,
          },
          {
            type: "command",
            // 提取写入后推送本机新增记忆到远端（无变更时零网络开销）
            command: `MEMORY_DIR=${memory} node ${memSync} push --quiet`,
          },
        ],
      },
    ],
  };
}

// ─── 配置合并 ──────────────────────────────────

/** CLAUDE.md 记忆提示标记（用于检测是否已注入） */
const MEMORY_SECTION_MARKER = "<!-- mistcedar -->";
const LEGACY_SECTION_MARKER = "<!-- ai-memory-engine -->";
const MIGRATION_HINT = "如需迁移，请在雾杉源码仓库根目录运行 node scripts/migrate-mistcedar.mjs --apply";

/**
 * 生成追加到 CLAUDE.md 的记忆提示段落
 */
export function buildClaudeMdSnippet(config: SetupConfig): string {
  return `
${MEMORY_SECTION_MARKER}
## 雾杉 · MistCedar 记忆库

跨会话记忆索引：${join(config.memoryDir, "MEMORY.md")}
记忆详情目录：${config.memoryDir}

先查看已注入的 GUIDE.md 导览，按需查阅 MEMORY.md 或调用 search_memory、read_memory。历史仅供追溯，当前用户要求与适用项目约定优先。
记忆通过 mistcedar MCP Server 管理，使用 store_memory / get_memory_stats 等工具操作。
`;
}

/**
 * 检查 CLAUDE.md 内容是否已包含记忆提示
 */
export function hasMemorySection(content: string): boolean {
  return content.includes(MEMORY_SECTION_MARKER) || content.includes(LEGACY_SECTION_MARKER);
}

/**
 * 将 MCP Server 配置合并到 ~/.claude.json
 */
export function mergeMcpToClaudeJson(
  existing: Record<string, unknown>,
  mcpEntry: Record<string, unknown>,
): { merged: Record<string, unknown>; warnings: string[] } {
  const merged = { ...existing };
  const warnings: string[] = [];

  const mcpServers = { ...(merged.mcpServers as Record<string, unknown> | undefined) };
  if (Object.hasOwn(mcpServers, "ai-memory-engine")) {
    warnings.push(`mcpServers 中已存在旧服务 ai-memory-engine，保留原配置并跳过注册。${MIGRATION_HINT}`);
  } else if (Object.hasOwn(mcpServers, "mistcedar")) {
    warnings.push("mcpServers 中已存在 mistcedar，保留原配置并跳过注册。");
  } else {
    mcpServers.mistcedar = mcpEntry;
  }
  merged.mcpServers = mcpServers;

  return { merged, warnings };
}

/**
 * 将 Hooks 配置合并到 ~/.claude/settings.json
 */
export function mergeHooksToSettings(
  existing: Record<string, unknown>,
  hooksEntries: Record<string, unknown[]>,
): { merged: Record<string, unknown>; warnings: string[] } {
  const merged = { ...existing };
  const warnings: string[] = [];

  const hooks = (merged.hooks ?? {}) as Record<string, unknown[]>;
  for (const [eventType, newEntries] of Object.entries(hooksEntries)) {
    const existingEntries = (hooks[eventType] ?? []) as unknown[];
    if (hasAiMemoryHook(existingEntries)) {
      warnings.push(
        `hooks.${eventType} 中已存在雾杉记忆钩子，跳过`,
      );
    } else {
      hooks[eventType] = [...existingEntries, ...newEntries];
    }
  }
  merged.hooks = hooks;

  return { merged, warnings };
}

/** 识别新旧安装目录，也兼容用户自定义的引擎目录。 */
function hasAiMemoryHook(entries: unknown[]): boolean {
  return entries.some((entry) => {
    const e = entry as Record<string, unknown>;
    const hooks = e.hooks as Array<Record<string, unknown>> | undefined;
    return hooks?.some((h) => {
      const cmd = h.command as string | undefined;
      if (typeof cmd !== "string") return false;
      const path = cmd.replaceAll("\\", "/");
      return /\/dist\/bin\/(?:context|mem-sync|scan|extract-prompt)\.js(?=["'\s;]|$)/i.test(path) &&
        /(?:\b(?:MEMORY_DIR|USER_PROMPT)=|\/(?:mistcedar|ai-memory-engine|ai-memeory-engine)\/)/i.test(path);
    });
  });
}

// ─── 文件读写 ──────────────────────────────────

/** 读取 ~/.claude.json（不存在则返回空对象） */
async function readClaudeJson(): Promise<Record<string, unknown>> {
  if (!existsSync(CLAUDE_JSON_PATH)) {
    return {};
  }
  const content = await readFile(CLAUDE_JSON_PATH, "utf-8");
  return JSON.parse(content) as Record<string, unknown>;
}

/** 读取 ~/.claude/settings.json（不存在则返回空对象） */
async function readSettings(): Promise<Record<string, unknown>> {
  if (!existsSync(SETTINGS_PATH)) {
    return {};
  }
  const content = await readFile(SETTINGS_PATH, "utf-8");
  return JSON.parse(content) as Record<string, unknown>;
}

/** 备份文件，返回备份路径 */
async function backupFile(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) {
    return null;
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
  const backupPath = `${filePath}.backup.${timestamp}`;
  await copyFile(filePath, backupPath);
  return backupPath;
}

// ─── Plan / Apply ──────────────────────────────

/**
 * 计算配置变更计划（不修改文件）
 */
export async function plan(config: SetupConfig): Promise<SetupPlan> {
  const existingClaudeJson = await readClaudeJson();
  const existingSettings = await readSettings();
  const mcpEntry = buildMcpConfig(config);
  const hooksEntries = buildHooksConfig(config);

  const { merged: mergedClaudeJson, warnings: mcpWarnings } =
    mergeMcpToClaudeJson(existingClaudeJson, mcpEntry);
  const { merged: mergedSettings, warnings: hooksWarnings } =
    mergeHooksToSettings(existingSettings, hooksEntries);

  const warnings = [...mcpWarnings, ...hooksWarnings];
  const actions: SetupAction[] = [];
  const skillSource = join(config.engineDir, "config/mem-reflect.md");
  const skillTarget = join(COMMANDS_DIR, "mem-reflect.md");

  // 备份 .claude.json
  if (existsSync(CLAUDE_JSON_PATH)) {
    actions.push({
      type: "backup",
      target: CLAUDE_JSON_PATH,
      description: `备份 ${CLAUDE_JSON_PATH}`,
    });
  }

  // 备份 settings.json
  if (existsSync(SETTINGS_PATH)) {
    actions.push({
      type: "backup",
      target: SETTINGS_PATH,
      description: `备份 ${SETTINGS_PATH}`,
    });
  }

  // MCP
  if (!mcpWarnings.some((w) => w.includes("mcpServers"))) {
    actions.push({
      type: "merge_mcp",
      target: CLAUDE_JSON_PATH,
      description: "注册 mistcedar 到 ~/.claude.json mcpServers",
    });
  }

  // Hooks
  for (const eventType of Object.keys(hooksEntries)) {
    if (!hooksWarnings.some((w) => w.includes(eventType))) {
      actions.push({
        type: "merge_hooks",
        target: SETTINGS_PATH,
        description: `添加 ${eventType} 钩子到 settings.json`,
      });
    }
  }

  // Skill
  if (existsSync(skillTarget)) {
    warnings.push("Skill /mem-reflect 已存在，将覆盖更新");
  }
  actions.push({
    type: "copy_skill",
    target: skillTarget,
    description: "复制 /mem-reflect Skill 到 commands 目录",
  });

  // CLAUDE.md 记忆提示
  const claudeMdSnippet = buildClaudeMdSnippet(config);
  if (existsSync(CLAUDE_MD_PATH)) {
    const existingContent = await readFile(CLAUDE_MD_PATH, "utf-8");
    if (hasMemorySection(existingContent)) {
      const needsHint = existingContent.includes(LEGACY_SECTION_MARKER) &&
        !mcpWarnings.some(warning => warning.includes(MIGRATION_HINT));
      warnings.push("CLAUDE.md 中已存在记忆库提示，跳过。" + (needsHint ? MIGRATION_HINT : ""));
    } else {
      actions.push({
        type: "inject_claude_md",
        target: CLAUDE_MD_PATH,
        description: "在 CLAUDE.md 末尾追加记忆库提示",
      });
    }
  } else {
    actions.push({
      type: "inject_claude_md",
      target: CLAUDE_MD_PATH,
      description: "创建 CLAUDE.md 并写入记忆库提示",
    });
  }

  return {
    actions,
    warnings,
    mergedClaudeJson,
    claudeJsonPath: CLAUDE_JSON_PATH,
    mergedSettings,
    settingsPath: SETTINGS_PATH,
    skillSource,
    skillTarget,
    claudeMdPath: CLAUDE_MD_PATH,
    claudeMdSnippet,
  };
}

/**
 * 执行配置变更
 */
export async function apply(setupPlan: SetupPlan): Promise<SetupResult> {
  const executedActions: string[] = [];
  const backupPaths: string[] = [];

  // 备份 .claude.json
  const claudeJsonBackup = await backupFile(setupPlan.claudeJsonPath);
  if (claudeJsonBackup) {
    backupPaths.push(claudeJsonBackup);
    executedActions.push(`备份: ${claudeJsonBackup}`);
  }

  // 备份 settings.json
  const settingsBackup = await backupFile(setupPlan.settingsPath);
  if (settingsBackup) {
    backupPaths.push(settingsBackup);
    executedActions.push(`备份: ${settingsBackup}`);
  }

  // 写入 .claude.json（MCP Server）
  await writeFile(
    setupPlan.claudeJsonPath,
    JSON.stringify(setupPlan.mergedClaudeJson, null, 2) + "\n",
    "utf-8",
  );
  executedActions.push("写入 ~/.claude.json (MCP Server)");

  // 写入 settings.json（Hooks）
  await mkdir(dirname(setupPlan.settingsPath), { recursive: true });
  await writeFile(
    setupPlan.settingsPath,
    JSON.stringify(setupPlan.mergedSettings, null, 2) + "\n",
    "utf-8",
  );
  executedActions.push("写入 settings.json (Hooks)");

  // 复制 Skill
  await mkdir(dirname(setupPlan.skillTarget), { recursive: true });
  await copyFile(setupPlan.skillSource, setupPlan.skillTarget);
  executedActions.push(`复制 Skill: ${setupPlan.skillTarget}`);

  // 追加 CLAUDE.md 记忆提示
  if (setupPlan.actions.some((a) => a.type === "inject_claude_md")) {
    await mkdir(dirname(setupPlan.claudeMdPath), { recursive: true });
    if (existsSync(setupPlan.claudeMdPath)) {
      const existing = await readFile(setupPlan.claudeMdPath, "utf-8");
      await writeFile(
        setupPlan.claudeMdPath,
        existing.trimEnd() + "\n" + setupPlan.claudeMdSnippet,
        "utf-8",
      );
      executedActions.push("追加记忆库提示到 CLAUDE.md");
    } else {
      await writeFile(
        setupPlan.claudeMdPath,
        setupPlan.claudeMdSnippet.trimStart(),
        "utf-8",
      );
      executedActions.push("创建 CLAUDE.md 并写入记忆库提示");
    }
  }

  return {
    success: true,
    backupPath: backupPaths[0],
    actions: executedActions,
  };
}
