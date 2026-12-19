import { createHash } from 'node:crypto'
import { Storage } from '../../src/core/storage/index.ts'
import { MemoryLookup } from '../../src/core/retrieval/index.ts'
import { isCandidateText, scanMessage } from '../../src/core/extractor/patterns.ts'
import { withLibraryWrite } from './guard.js'

const privateText = /password|secret|api[ _-]?key|token|Bearer\s|验证码|银行卡|身份证|手机号码|密码|密钥|私钥|口令|凭据|令牌|工作目录|https?:|@|[\\/]|[0-9]{7,}|[A-Za-z0-9_-]{24,}|(?:\d+\.){3}\d+/i
const credential = /(?:密码|密钥|凭据|令牌|验证码|口令|私钥|token|api[ _-]?key|password|secret)\s*['"]?\s*(?:[:：=]|是|为)\s*\S|Bearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY|(?:sk-|ghp_)[A-Za-z0-9_-]{12,}/i
const noRead = /(?:(?:不要|别|禁止|不用|勿|无需|无须|不准|不许|不必|没让你|不允许).{0,10}(?:调用|用|读|参考|查|检索|搜索|回忆|看|加载|召回)|忽略|跳过|禁用).{0,10}(?:记忆|历史|记录|环境|知识|过去的对话)/
const noSave = /(?:别|勿|禁止|无需|无须|不准|不许|不允许|不(?:要|必|用|需))(?:再|要|自动|长期|永久|把.{0,20})?(?:保存|记|存|写入|入库)|不要把.*(?:记|存)|不入库|本轮|此次|临时|只在|仅限|只限|本项目|这个仓库|当前项目|仅对|不要长期|示例[:：]|例如[:：]|举个例子/
const lookupRequest = /^(?:请|麻烦)?(?:帮我|给我|你)?(?:查|搜|检索|读取|参考|调用|回忆|召回|看看|翻看)/
const category = { preference: 'principles', user_correction: 'details', experience: 'cases' }
const choices = { 保留原记忆: 'keep', 替换原记忆: 'replace', 两条都保留: 'coexist' }
const skip = reason => ({ status: 'skipped', reason })

// Candidate text is a complete user-authored statement. The model may select it
// and its keywords, never substitute an instruction, a path or its own prose.
export function candidates(text) {
  if (!text || text.length > 2000 || noSave.test(text) || privateText.test(text) || /~~~|```/.test(text)) return []
  const result = []
  for (const line of new Set(text.split(/\r?\n/).map(s => s.trim()))) {
    const explicit = /^(?:请)?(?:记住|记得|帮我记住|记一下)[：:，, ]\s*(.+)$/.exec(line)
    const summary = explicit?.[1].trim() ?? line
    if (summary.length < 2 || summary.length > 180 || !isCandidateText(summary) ||
        /^[#>{<"“「『\[]|[?\u0000-\u001f？]/u.test(summary)) continue
    const signal = scanMessage(summary).find(x => x.patternType !== 'confirmation')
    if (!explicit && (!signal || /项目|仓库|业务|上线|部署|客户|以下|下面|提示词|有人说|[“”「」"]/u.test(summary))) continue
    const trigger = signal?.patternType === 'correction' ? 'user_correction'
      : signal?.patternType === 'experience' ? 'experience' : 'preference'
    result.push({ summary, type: category[trigger], trigger, confidence: explicit ? 1 : signal.confidence })
    if (result.length === 4) break
  }
  return result
}

export function startReview(text) {
  const match = /^(保留原记忆|替换原记忆|两条都保留)\s+([0-9a-f]{8})[。.!！]?$/i.exec(text)
  const scopes = new Set(['shared'])
  // 只有以查询请求开头的分句才能扩展范围，避免仅提及功能名称就开放权限。
  for (const clause of text.split(/[，,。；;！？!?\n]/)) {
    const request = clause.trim()
    if (!lookupRequest.test(request)) continue
    if (/项目记忆|项目知识|项目的记忆/.test(request)) scopes.add('project')
    if (/本机环境|环境记忆|环境配置/.test(request)) scopes.add('environment')
    if (/历史记忆|历史记录|旧版记忆|已过期的记忆/.test(request)) scopes.add('history')
  }
  if (noRead.test(text)) scopes.clear()
  return {
    scopes, hits: new Map(), pending: new Set(), used: new Set(),
    decision: match && { choice: choices[match[1]], id: match[2].toLowerCase() },
    candidates: match || !scopes.size ? [] : candidates(text)
  }
}

export function recallQuery(text) {
  if (!text || text.length > 512 || privateText.test(text) || noRead.test(text)) return ''
  return text.replace(/([a-zA-Z0-9_-]+)/g, ' $1 ').split(/[\s，,。、;；？?！!：:]+/)
    .filter(term => term.length >= 2 && !/^(?:the|an|in|to|is|it|of|on|and|or|for|请问|可以|帮我|好的|谢谢|你好|什么|怎么|这个|那个)$/i.test(term))
    .join(' ')
}

function keywordsFor(statement, words) {
  if (!Array.isArray(words) || !words.length || words.length > 3 ||
      !words.every(w => typeof w === 'string' && /^[a-zA-Z0-9\u4e00-\u9fff]{2,15}$/u.test(w) &&
        statement.includes(w) && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(w))) return null
  return [...new Set(words)]
}

export function createLibrary(dir) {
  const lookup = new MemoryLookup(dir)
  const storage = new Storage(dir)

  async function search(review, query, scope = 'shared', limit = 5) {
    if (!review.scopes.has(scope) || typeof query !== 'string' || !query.trim() || query.length > 1024) return { results: [] }
    const matches = await lookup.search(query, { scope, limit, includeHistory: scope === 'history' })
    const results = matches.results.filter(hit => !credential.test(hit.summary) && !credential.test(hit.filePath)
      && !/密码|密钥|私钥|验证码|银行卡|身份证|手机号码/.test(hit.summary))
    for (const item of results) review.hits.set(item.filePath, scope)
    return { results }
  }

  async function read(review, filePath) {
    const scope = review.hits.get(filePath)
    if (!scope) return { markdown: null }
    const markdown = await lookup.read(filePath, scope)
    return { markdown: markdown && !credential.test(markdown) ? markdown : null }
  }

  // Bind an adjudication to this conversation and both versions. Old conflicts
  // from another adapter are left to that adapter. No extra copy of the body.
  async function token(session, existing, incoming) {
    const raw = await lookup.read(existing.filePath, 'personalOrLegacy')
    if (!raw || credential.test(raw) || credential.test(existing.summary)) throw new Error('incompatible scope')
    const side = x => [x.filePath, x.summary, x.keywords]
    return createHash('sha256').update(JSON.stringify([session, side(existing), side(incoming), raw])).digest('hex')
  }

  function save(review, args, session, signal) {
    const number = args.candidate
    const item = Number.isInteger(number) && review.candidates[number - 1]
    if (!item || review.used.has(number)) return skip('没有对应的用户候选或已处理。')
    const keywords = keywordsFor(item.summary, args.keywords)
    if (!keywords) return skip('请选取原句中的 1 至 3 个关键词，每词 2 至 15 个汉字或英文字母、数字。')
    const candidate = { ...item, scope: 'personal', detail: item.summary, keywords }
    return withLibraryWrite(dir, signal, async () => {
      if (review.used.has(number)) return skip('已处理。')
      const registry = await storage.fileManager.loadRegistry()
      if (registry.entries.some(e => (!e.scope || e.scope === 'personal') && e.summary === item.summary)) {
        review.used.add(number)
        return skip('duplicate')
      }
      await storage.initialize()
      signal.throwIfAborted()
      const result = await storage.store(candidate, (old, next) => token(session, old, next))
      review.used.add(number)
      if (result.status !== 'conflict') return result
      const { conflictId, existing, incoming } = result
      review.pending.add(conflictId)
      return { status: 'conflict', conflictId, existing, incoming,
        choices: Object.keys(choices).map(choice => choice + ' ' + conflictId.slice(0, 8)) }
    })
  }

  async function pendingChoice(review, session) {
    if (!review.decision) return null
    const matches = (await storage.listPendingConflicts()).filter(c =>
      c.reviewToken && c.conflictId.startsWith(review.decision.id))
    if (matches.length !== 1) return null
    const { conflictId, existing, incoming, reviewToken } = matches[0]
    if (await token(session, existing, incoming) !== reviewToken) return null
    review.pending.add(conflictId)
    return { conflictId, relation: 'contradicts', choice: review.decision.choice }
  }

  function resolve(review, { conflictId, relation }, session, signal) {
    return withLibraryWrite(dir, signal, async () => {
      if (!review.pending.has(conflictId)) return skip('本次对话没有对应的待裁决记忆。')
      const conflict = await storage.conflictDetector.getConflict(conflictId)
      if (!conflict?.reviewToken) return skip('冲突已处理或由其他客户端管理。')
      const { existing, incoming, reviewToken } = conflict
      if (reviewToken !== await token(session, existing, incoming)) return skip('原记忆已更改，请重新核对。')
      const choice = review.decision?.choice
      if (choice ? relation !== 'contradicts' : !['duplicates', 'supplements', 'unrelated'].includes(relation)) {
        return skip('有矛盾时须由用户明确选择保留、替换或共存。')
      }
      const type = (choice === 'replace' ? existing : incoming).filePath.split('/')[0]
      const candidate = { scope: 'personal', type, summary: incoming.summary, detail: incoming.summary,
        trigger: Object.keys(category).find(k => category[k] === type), keywords: incoming.keywords, confidence: 1 }
      signal.throwIfAborted()
      const result = await storage.resolveConflict(conflictId, choice ?? 'keep', candidate, relation)
      review.pending.delete(conflictId)
      return result
    })
  }
  return { search, read, save, resolve, pendingChoice }
}
