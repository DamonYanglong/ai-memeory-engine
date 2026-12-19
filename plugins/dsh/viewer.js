import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { MemoryLookup } from '../../src/core/retrieval/index.ts'

// Resolve once in the host, never from a browser query, session cwd or a model argument.
export function libraryDirectory(config = {}) {
  const dir = config.memoryDir ?? process.env.MEMORY_DIR ?? join(homedir(), 'ai-memory', 'memory')
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw new Error('记忆库需要绝对路径。')
  return normalize(dir)
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

// Exact routes are owner-only in DSH Connection. No file writes or agent calls here.
export function registerViewer(ctx, dir) {
  const lookup = new MemoryLookup(dir)
  ctx.connection.fetch.register({
    path: '/api/ame/memories', methods: ['GET'], requestBody: 'buffered',
    async fetch(request) {
      const params = new URL(request.url).searchParams
      try {
        const file = params.get('file')
        if (file !== null) {
          const markdown = await lookup.readLibrary(file)
          return markdown === null ? json({ error: 'missing' }, 404) : json({ markdown })
        }
        const query = params.get('q') ?? ''
        const type = params.get('type') || undefined
        const offset = Number(params.get('offset') ?? '0')
        if (query.length > 128 || !Number.isSafeInteger(offset) || offset < 0 ||
            (type && !['principles', 'details', 'cases'].includes(type))) {
          return json({ error: 'invalid_query' }, 400)
        }
        return json(await lookup.browseLibrary({ type, query, offset, limit: 20 }))
      } catch {
        return json({ error: 'unavailable' }, 500)
      }
    }
  })
}
