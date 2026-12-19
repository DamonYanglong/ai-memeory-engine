import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage/index.js";
import { validateLibrary, withLibraryWrite } from "../plugins/dsh/guard.js";

describe("DSH 共享记忆写入保护", () => {
  const signal = new AbortController().signal;
  const entry = { filePath: "cases/test.md", type: "cases", summary: "", keywords: ["测试"] };
  let home: string, dir: string, registry: string, queue: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ame-guard-"));
    dir = join(home, "memory");
    registry = join(dir, ".meta/registry.yaml");
    queue = join(dir, ".meta/pending-conflicts.yaml");
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  async function legacy() {
    await new Storage(dir).initialize();
    await writeFile(join(dir, entry.filePath), "旧记忆");
    await writeFile(registry, JSON.stringify({ entries: [entry] }));
  }

  it("只读检查不创建目录，首次写入后可继续保存、发现和裁决冲突", async () => {
    await validateLibrary(dir);
    await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
    const storage = new Storage(dir);
    const save = () => withLibraryWrite(dir, signal, async () => {
      await storage.initialize();
      return storage.store({ type: "principles", trigger: "preference", summary: "偏好",
        detail: "正文", keywords: ["偏好"], confidence: 1 });
    });
    const [first, second] = await Promise.all([save(), save()]);
    expect(first.status).toBe("success");
    expect(second.status).toBe("conflict");
    await withLibraryWrite(dir, signal, () => storage.resolveConflict(second.conflictId, "keep"));
    expect(await storage.listPendingConflicts()).toEqual([]);
  });

  it("允许没有 scope、摘要为空字符串的旧记录，拒绝无效字段和穿越", async () => {
    await legacy();
    await validateLibrary(dir);
    const work = vi.fn();
    for (const change of [{ filePath: "cases/../test.md" }, { filePath: "cases\\test.md" },
      { type: "details" }, { summary: null }, { keywords: [1] }, { scope: "unknown" }]) {
      await writeFile(registry, JSON.stringify({ entries: [{ ...entry, ...change }] }));
      await expect(withLibraryWrite(dir, signal, work)).rejects.toThrow("停止写入");
    }
    expect(work).not.toHaveBeenCalled();
  });

  it("损坏、孤立或重复的登记不降级成空表，不泄露解析上下文", async () => {
    await legacy();
    for (const invalid of ["[private-note", "", "entries: []", JSON.stringify({ entries: [entry, entry] })]) {
      await writeFile(registry, invalid);
      await expect(validateLibrary(dir)).rejects.toThrow(/^记忆库文件、注册表或待裁决记录异常，已停止写入。$/);
    }
    await unlink(registry);
    await expect(validateLibrary(dir)).rejects.toThrow();
    await writeFile(registry, JSON.stringify({ entries: [entry] }));
    await unlink(join(dir, entry.filePath));
    await expect(validateLibrary(dir)).rejects.toThrow();
    await unlink(registry);
    await writeFile(join(dir, "MEMORY.md"), "旧索引");
    await expect(validateLibrary(dir)).rejects.toThrow();
  });

  it("损坏或不安全的待裁决项阻止写入，不清空原记录", async () => {
    await legacy();
    const work = vi.fn();
    const row = { conflictId: "one", existing: entry, incoming: entry, detectedAt: new Date().toISOString() };
    for (const raw of ["[private-data", "conflicts: null", "conflicts: [{}]",
      JSON.stringify({ conflicts: [{ ...row, reviewToken: {} }] }),
      JSON.stringify({ conflicts: [{ ...row, incoming: { ...entry, filePath: "../other.md" } }] })]) {
      await writeFile(queue, raw);
      await expect(withLibraryWrite(dir, signal, work)).rejects.toThrow("停止写入");
      expect(await readFile(queue, "utf8")).toBe(raw);
    }
    expect(work).not.toHaveBeenCalled();
  });

  it("拒绝根目录、元数据目录与分类目录的软链或联接点", async () => {
    const target = join(home, "elsewhere");
    await mkdir(target);
    for (const part of ["", ".meta", "principles", "cases", "details"]) {
      if (part) await mkdir(dir, { recursive: true });
      const path = join(dir, part);
      await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
      await expect(validateLibrary(dir)).rejects.toThrow();
      await unlink(path);
    }
  });

  it("拒绝索引、注册表、冲突表和记忆正文的硬链接", async () => {
    await legacy();
    for (const path of [join(dir, "MEMORY.md"), registry, queue, join(dir, entry.filePath)]) {
      if (path === queue || path.endsWith("MEMORY.md")) await writeFile(path, "conflicts: []");
      const alias = join(home, "other");
      await link(path, alias);
      await expect(validateLibrary(dir)).rejects.toThrow();
      await unlink(alias);
    }
  });

  it("异常释放锁，已取消的排队任务不会进入回调", async () => {
    const controller = new AbortController();
    const work = vi.fn();
    const first = withLibraryWrite(dir, signal, async () => { controller.abort(); throw new Error("失败"); });
    const second = withLibraryWrite(dir, controller.signal, work);
    const result = await Promise.allSettled([first, second]);
    expect(result.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(work).not.toHaveBeenCalled();
    expect(await withLibraryWrite(dir, signal, async () => 42)).toBe(42);
  });

  it("另一进程不能并发写，即便锁看起来过期也不抢占，不释放他人的替换锁", async () => {
    await mkdir(dir);
    const hash = createHash("sha256").update(await realpath(dir)).digest("hex");
    const lock = join(tmpdir(), "dsh-ame-" + hash + ".lock");
    try {
      await withLibraryWrite(dir, signal, async () => {
        await utimes(lock, 0, 0);
        const code = [
          "import { withLibraryWrite } from './plugins/dsh/guard.js'",
          "const signal = new AbortController().signal",
          "await withLibraryWrite(process.argv[1], signal, async () => { throw Error('acquired') })",
          "  .catch(e => { if (!e.message.includes('写锁')) throw e })"
        ].join("\n");
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, dir]);
        await unlink(lock);
        await writeFile(lock, "replacement", { flag: "wx" });
      });
      expect(await readFile(lock, "utf8")).toBe("replacement");
    } finally { await rm(lock, { force: true }); }
  });
});
