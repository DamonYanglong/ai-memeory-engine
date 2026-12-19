import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { Storage } from "../src/core/storage/index.js";
import { GitSync } from "../src/core/sync/git-sync.js";
import { registerAgent } from "../plugins/dsh/agent.js";

it("显式开启同步时，首轮拉取既有库，保存后另一台机器能拉取新偏好", async () => {
  const root = await mkdtemp(join(tmpdir(), "dsh-memory-sync-"));
  const original = join(root, "first");
  const dir = join(root, "desktop");
  const remote = join(root, "remote.git");
  const signal = new AbortController().signal;
  try {
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    for (const role of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv("GIT_" + role + "_NAME", "test");
      vi.stubEnv("GIT_" + role + "_EMAIL", "test@example.invalid");
    }
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "--bare", "-b", "main", remote);
    const db = new Storage(original);
    const first = new GitSync(original);
    await db.store({ summary: "提交说明用中文", detail: "提交说明用中文", keywords: ["提交说明"],
      confidence: 1, type: "principles", trigger: "preference" });
    expect((await first.init(remote)).action).toBe("init");
    git("clone", remote, dir);
    await db.store({ summary: "默认包管理器用 pnpm", detail: "默认包管理器用 pnpm", keywords: ["包管理器"],
      confidence: 1, type: "principles", trigger: "preference" });
    expect((await first.push()).action).toBe("pushed");

    const agent = { session: { header: { id: "desktop-session", cwd: dir } } };
    const events = new Map<string, Function>();
    const tools = new Map<string, Function>();
    registerAgent({
      logger: { warn: vi.fn() },
      systemPrompt: { section: vi.fn() },
      on: (name: string, handler: Function) => events.set(name, handler),
      tools: { register: ({ name, execute }: { name: string; execute: Function }) => tools.set(name, execute) },
    }, dir, (message: object) => message, true);
    const messages = [{ id: "m", source: { kind: "user" }, content: [{ type: "text",
      text: "包管理器是什么？\n我偏好用表格比较差异" }] }];
    const response = await events.get("agent/pre-step")!({ agent, messages, turn: 1, signal },
      async () => ({ kind: "enter", messages }));
    expect(JSON.stringify(response.messages)).toContain("pnpm");
    const result = await tools.get("ame_save")!({ candidate: 1, keywords: ["表格"] }, { agent, signal });
    expect(JSON.parse(result).status).toBe("success");
    await events.get("agent/turn-stopping")!({ agent, signal });
    expect((await first.pull()).action).toBe("pulled");
    expect((await db.search(["表格"]))[0]?.summary).toBe("我偏好用表格比较差异");
    expect((await db.getStats()).total).toBe(3);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
