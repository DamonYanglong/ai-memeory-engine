import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;
const original = '{"mcp":{"servers":{"ai-memory-engine":{"command":"node","args":["/ai-memory-engine/launcher.js"]}}}}';
const read = (file: string) => readFileSync(join(home, file), "utf8");
const config = ".zcode/cli/config.json";
const backups = ".mistcedar/backups";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mistcedar-migrate-"));
  mkdirSync(join(home, ".zcode/cli"), { recursive: true });
  writeFileSync(join(home, config), original);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/migrate-mistcedar.mjs", ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), DSH_HOME: join(home, ".dsh") },
    encoding: "utf8",
  });
}

it("默认仅预览，应用时备份原文件并保持路径不变，重复执行不再写入", () => {
  const cmd = ".claude/commands/mem-reflect.md";
  mkdirSync(join(home, ".claude/commands"), { recursive: true });
  const instruction = "使用 `ai-memory-engine` 的 `get_extract_prompt`，保留 /ai-memory-engine/";
  writeFileSync(join(home, cmd), instruction);
  expect(run().status).toBe(0);
  expect(read(config)).toBe(original);
  expect(existsSync(join(home, backups))).toBe(false);
  expect(run("--apply").status).toBe(0);
  expect(read(config)).toBe(original.replace("ai-memory-engine", "mistcedar"));
  expect(read(cmd)).toBe(instruction.replace("ai-memory-engine", "mistcedar"));
  const [backup] = readdirSync(join(home, backups));
  expect(read(join(backups, backup, "1-config.json"))).toBe(original);
  expect(read(join(backups, backup, "0-mem-reflect.md"))).toBe(instruction);
  expect(run("--apply").status).toBe(0);
  expect(readdirSync(join(home, backups))).toEqual([backup]);
});

it("额外指定的项目存在冲突时，其他文件也不写入，错误不输出配置正文", () => {
  const other = join(home, ".mcp.json");
  writeFileSync(other, '{"mcpServers":{"mistcedar":{},"ai-memory-engine":{"token":"sample-secret"}}}');
  const result = run("--apply", "--mcp-file", other);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("冲突");
  expect(result.stderr + result.stdout).not.toContain("sample-secret");
  expect(read(config)).toBe(original);
  expect(existsSync(join(home, backups))).toBe(false);
});
