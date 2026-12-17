import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage/index.js";
import type { CandidateMemory } from "../src/core/types/memory.js";

describe("跨会话记忆的归属与恢复", () => {
  let dir: string;
  let storage: Storage;
  const note: CandidateMemory = {
    type: "principles", trigger: "preference", summary: "交付之前回读",
    detail: "检查最终显示", keywords: ["review", "preview"], confidence: 0.95,
  };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scoped-"));
    storage = new Storage(dir);
    await storage.initialize();
  });
  afterEach(async () => { await rm(dir, {recursive:true,force:true}); });

  it("新偏好默认归入个人偏好，显式分类在丢失聚合文件后可还原", async () => {
    await storage.store(note);
    await storage.store({...note,scope:"history",summary:"旧方法",keywords:["old"]});
    for (let i=0; i<2; i++) {
      const index=await storage.indexManager.readIndex();
      expect(index).toMatch(/## 个人偏好\s+- 交付之前回读/);
      expect(index).toMatch(/## 历史记录\s+- 旧方法/);
      if (i===0) {
        await rm(join(dir, "MEMORY.md"));
        await rm(join(dir, ".meta/registry.yaml"));
        await storage.rebuild();
      }
    }
  });

  it("旧格式能提取正文和后附修订，保留可读标题", async () => {
    await writeFile(join(dir, "details/legacy.md"), "---\nname: demo\ndescription: old detail\n---\n## 说明\nprevious\n## 最新规则\ncorrected\n");
    const content=await storage.fileManager.readMemoryFile("details/legacy.md");
    expect(content?.title).toBe("old detail");
    expect(content?.body).toContain("corrected");
    await writeFile(join(dir, "details/later.md"),"# old\n\n## 要点\ncurrent\n## 来源\nnext\n## 修订\nnewer");
    expect((await storage.fileManager.readMemoryFile("details/later.md"))?.body).toContain("newer");
  });

  it("缺失注册表时同名文件仍需裁决，不可静默覆盖",async()=>{
    const path=join(dir, "principles/review-preview.md");
    await writeFile(path, "# 原文");
    expect((await storage.store(note)).status).toBe("conflict");
    expect(await readFile(path, "utf8")).toBe("# 原文");
  });

  it("补充关键词在重建后仍然存在，替换后索引只显示最新摘要",async()=>{
    await storage.store(note);
    const next={...note,keywords:["review","preview","age"]};
    const x=await storage.store(next);
    if(x.status!=="conflict") throw Error("expected conflict");
    await storage.resolveConflict(x.conflictId,"keep",next,"supplements");
    await storage.rebuild();
    expect((await storage.fileManager.loadRegistry()).entries[0].keywords).toContain("age");
    const y=await storage.store(note);
    if(y.status!=="conflict") throw Error("expected conflict");
    await storage.resolveConflict(y.conflictId,"replace",{...note,summary:"新摘要",scope:"guide"},"contradicts");
    const index=await storage.indexManager.readIndex();
    expect(index).toMatch(/## 操作指南\s+- 新摘要/);
    expect(index).not.toContain(note.summary);
  });

  it("索引和同名范围改变后由重建统一修复，且不会误删手写说明",async()=>{
    await storage.store(note);
    const file=join(dir,"principles/review-preview.md");
    const before=await readFile(file,"utf8");
    await writeFile(file,before.replace("scope: personal","scope: history").replace(note.summary,"另一版"));
    const index=await storage.indexManager.readIndex();
    await storage.indexManager.writeIndex("# Catalog\n手写说明\n"+index);
    await storage.rebuild();
    const next=await storage.indexManager.readIndex();
    expect(next).toContain("手写说明");
    expect(next).toMatch(/## 历史记录\s+- 另一版/);
    expect(next).not.toContain(note.summary);
    await storage.rebuild();
    expect(await storage.indexManager.readIndex()).toBe(next);
  });

  it("历史不能抢占个人偏好的冲突裁决", async () => {
    await storage.store({...note, scope:"history", keywords:["review","preview","old"]});
    expect((await storage.store(note)).status).toBe("success");
    const clash=await storage.store({...note,keywords:["review","preview","new"]});
    if(clash.status!=="conflict") throw Error("expected conflict");
    expect(clash.existing.filePath).toBe("principles/review-preview.md");
  });

  it("补充反链不能抹去原文手写链接、备注或后续章节", async () => {
    await storage.store(note);
    const file=join(dir,"principles/review-preview.md");
    const manual="- [related](../details/original.md)\n手写备注";
    await writeFile(file,(await readFile(file,"utf8")).replace("（暂无）",manual)+"\n## 后记\n结束");
    const result=await storage.store({...note, keywords:["review","preview","x","y","z"]});
    expect(result.status).toBe("success");
    const content=await readFile(file,"utf8");
    expect(content).toContain(manual);
    expect(content).toContain("结束");
    if (result.status !== "success") throw Error("expected new memory");
    expect(content).toContain("(" + result.filePath.split("/").pop() + ")");
  });

  it("未收到替换或补充内容时保留待裁决冲突", async () => {
    await storage.store(note);
    const c=await storage.store(note);
    if(c.status!=="conflict") throw Error("expected conflict");
    for (const relation of ["supplements","contradicts","unrelated"] as const) {
      await expect(storage.resolveConflict(c.conflictId,"replace",undefined,relation)).rejects.toThrow();
      expect(await storage.conflictDetector.listPendingConflicts()).toHaveLength(1);
    }
  });

  it("Stop 过滤掉无内容的片段，同一批候选只提示一次，不清空队列", async () => {
    const tsx=createRequire(import.meta.url).resolve("tsx/cli");
    const run=()=>execFileSync(process.execPath,[tsx,"src/bin/extract-prompt.ts"],{
      env:{...process.env,MEMORY_DIR:dir,TMPDIR:dir},encoding:"utf8",
    });
    const item={pattern:"sample",matchedText:"错了",confidence:0.9,suggestedType:"details" as const,capturedAt:new Date().toISOString()};
    await storage.appendCandidate(item);
    expect(run()).toBe("");
    await storage.appendCandidate({...item,matchedText:"我偏好先给结论"});
    expect(run()).toContain("先给结论");
    expect(run()).toBe("");
    expect(await storage.getCandidateQueue()).toHaveLength(2);
    await storage.appendCandidate({...item,matchedText:"我偏好短回答"});
    expect(run()).toContain("短回答");
  },15000);
});
