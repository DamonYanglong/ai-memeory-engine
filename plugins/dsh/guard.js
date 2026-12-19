import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { z } from 'zod'
import { MEMORY_SCOPES } from '../../src/core/types/memory.ts'

const categories = ['details', 'cases', 'principles']
const side = z.object({
  filePath: z.string().regex(/^(?:details|cases|principles)\/[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*\.md$/),
  // 旧库允许空摘要。写入新候选时由工具要求非空。
  summary: z.string(),
  keywords: z.array(z.string().trim().min(1))
})
const registry = z.object({
  entries: z.array(side.extend({ type: z.enum(categories), scope: z.enum(MEMORY_SCOPES).optional() }))
})
const pending = z.object({
  conflicts: z.array(z.object({
    conflictId: z.string().trim().min(1), existing: side, incoming: side,
    reviewToken: z.string().min(1).optional(),
    detectedAt: z.union([z.date(), z.string().datetime({ offset: true })])
  }))
})

async function statIfPresent(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function checked(path, directory = false) {
  const stat = await statIfPresent(path)
  if (!stat) return false
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw new Error()
  return true
}

async function rootPath(dir, create = false) {
  if (!isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) throw new Error()
  const path = resolve(dir)
  if (!await checked(path, true)) {
    if (!create) return null
    await mkdir(path, { recursive: true })
    if (!await checked(path, true)) throw new Error()
  }
  return realpath(path)
}

// Storage 的容错读取可能将损坏的 YAML 当成空表。写前独立验证，不重建、不迁移。
export async function validateLibrary(dir) {
  try {
    const root = await rootPath(dir)
    if (!root) return
    const index = join(root, 'MEMORY.md')
    const hasIndex = await checked(index)
    await checked(join(root, 'GUIDE.md'))
    await checked(join(root, '.meta'), true)
    const table = join(root, '.meta', 'registry.yaml')
    const queue = join(root, '.meta', 'pending-conflicts.yaml')
    const hasTable = await checked(table)
    if (!hasTable && hasIndex && (await readFile(index, 'utf8')).trim()) throw new Error()
    const entries = hasTable ? registry.parse(yaml.load(await readFile(table, 'utf8'))).entries : []
    const paths = new Set(entries.map(row => row.filePath))
    if (paths.size !== entries.length || entries.some(row => !row.filePath.startsWith(row.type + '/'))) throw new Error()
    if (await checked(queue)) {
      const { conflicts } = pending.parse(yaml.load(await readFile(queue, 'utf8')))
      if (new Set(conflicts.map(c => c.conflictId)).size !== conflicts.length ||
          conflicts.some(c => !paths.has(c.existing.filePath))) throw new Error()
    }
    for (const type of categories) {
      const folder = join(root, type)
      if (!await checked(folder, true)) continue
      for (const name of await readdir(folder)) {
        if (!await checked(join(folder, name))) throw new Error()
        if (/\.md$/i.test(name) && !paths.delete(type + '/' + name)) throw new Error()
      }
    }
    if (paths.size) throw new Error()
  } catch {
    // YAML 解析错误可能包含原文，文件系统异常可能包含用户路径。
    throw new Error('记忆库文件、注册表或待裁决记录异常，已停止写入。')
  }
}

async function acquire(dir) {
  try {
    const root = await rootPath(dir, true)
    const key = createHash('sha256').update(root).digest('hex')
    const path = join(tmpdir(), 'dsh-ame-' + key + '.lock')
    const handle = await open(path, 'wx', 0o600)
    return async () => {
      try {
        // 仅释放仍与打开的句柄指向同一文件的锁，避免删除后来者的锁。
        const owner = await handle.stat({ bigint: true })
        const current = await statIfPresent(path)
        if (owner.dev === current?.dev && owner.ino === current.ino) await unlink(path)
      } finally {
        await handle.close()
      }
    }
  } catch (error) {
    if (error.code === 'EEXIST') {
      // 超时不能证明写入者已退出，即便是遗留锁也不强行抢占。
      throw new Error('记忆库已有写锁。请稍后重试，若锁长期未释放，请确认写入进程是否已退出。')
    }
    throw new Error('无法安全锁定记忆库，已停止写入。')
  }
}

let writes = Promise.resolve()
export function withLibraryWrite(dir, signal, work) {
  const result = writes.then(async () => {
    signal.throwIfAborted()
    const release = await acquire(dir)
    try {
      await validateLibrary(dir)
      signal.throwIfAborted()
      return await work()
    } finally {
      await release().catch(() => { throw new Error('记忆库写锁未能释放，请核对写入结果。') })
    }
  })
  writes = result.catch(() => {})
  return result
}
