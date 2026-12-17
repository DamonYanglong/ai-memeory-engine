/**
 * 正则预筛选模式库 + 扫描器
 * @author longfei5
 * @date 2026/3/12
 *
 * 职责：
 * 1. 维护四类正则模式（纠正/偏好/经验/确认）
 * 2. 对用户消息进行实时扫描，输出匹配结果
 *
 * 设计思路：
 * - 零 LLM 开销，纯正则匹配
 * - 在截取片段前排除明显的敏感配置和临时信息，归属由宿主确认
 * - 置信度梯度：纠正 0.85 > 偏好 0.80 > 经验 0.70 > 确认 0.50
 */

import type { MemoryType } from "../types/memory.js";

// ─── 类型定义 ──────────────────────────────────

/** 正则模式的触发类型 */
export type PatternType = "correction" | "preference" | "experience" | "confirmation";

/** 单条正则模式定义 */
export interface PatternRule {
  /** 正则表达式 */
  regex: RegExp;
  /** 模式类型 */
  type: PatternType;
  /** 默认置信度 */
  confidence: number;
  /** 建议的记忆分类 */
  suggestedType: MemoryType;
}

/** 扫描结果 */
export interface ScanMatch {
  /** 匹配的模式类型 */
  patternType: PatternType;
  /** 匹配的正则表达式描述 */
  patternName: string;
  /** 匹配的文本片段 */
  matchedText: string;
  /** 置信度 */
  confidence: number;
  /** 建议的记忆分类 */
  suggestedType: MemoryType;
}

// ─── 正则模式库 ────────────────────────────────

/** 显式纠正模式（高置信度 0.85） */
const CORRECTION_PATTERNS: PatternRule[] = [
  { regex: /不要(用|写|加|搞).{1,30}/g, type: "correction", confidence: 0.85, suggestedType: "details" },
  { regex: /别(用|写|加).{1,30}/g, type: "correction", confidence: 0.85, suggestedType: "details" },
  { regex: /不[,，. ]+用.{1,30}/g, type: "correction", confidence: 0.85, suggestedType: "details" },
  { regex: /(应该|改成|换成|改用).{1,40}/g, type: "correction", confidence: 0.85, suggestedType: "details" },
  { regex: /^(错了|不对|不是这样)[，,。！!：:\s]+[\p{L}\p{N}].{1,49}/gu, type: "correction", confidence: 0.85, suggestedType: "details" },
  { regex: /(不要|别)(自动|主动|直接|擅自).{1,40}/g, type: "correction", confidence: 0.85, suggestedType: "details" },
];

/** 偏好声明模式（高置信度 0.80） */
const PREFERENCE_PATTERNS: PatternRule[] = [
  { regex: /^(用中文|中文回复|用英文|说重点|简洁点|先确认|先问我|不署名|别署名)[。！!]?$/gm, type: "preference", confidence: 0.80, suggestedType: "principles" },
  { regex: /(我习惯|我偏好|我喜欢|以后|今后|默认用).{1,50}/g, type: "preference", confidence: 0.80, suggestedType: "principles" },
  { regex: /(我们|项目|团队)(统一|规范|约定|都)(用|写|采用).{1,40}/g, type: "preference", confidence: 0.80, suggestedType: "principles" },
  { regex: /(必须|一定要|务必).{1,40}/g, type: "preference", confidence: 0.80, suggestedType: "principles" },
  { regex: /(记住|记得)[：:].{1,40}/g, type: "preference", confidence: 0.80, suggestedType: "details" },
];

/** 经验分享模式（中置信度 0.70） */
const EXPERIENCE_PATTERNS: PatternRule[] = [
  { regex: /(上次|之前|以前)(遇到|碰到|踩过).{1,50}/g, type: "experience", confidence: 0.70, suggestedType: "cases" },
  { regex: /(踩过坑|吃过亏).{0,50}/g, type: "experience", confidence: 0.70, suggestedType: "cases" },
  { regex: /(线上|生产)(出过|出现过|遇到过).{1,50}/g, type: "experience", confidence: 0.70, suggestedType: "cases" },
];

/** 确认模式（低置信度 0.50，需结合上文由第 2 层判断） */
const CONFIRMATION_PATTERNS: PatternRule[] = [
  { regex: /^(对|没错|就这样|完美|正确)[。！!,，]?$/g, type: "confirmation", confidence: 0.50, suggestedType: "details" },
  { regex: /^(很好|不错|可以)[。！!,，]?$/g, type: "confirmation", confidence: 0.50, suggestedType: "details" },
];

/** 全部模式 */
const ALL_PATTERNS: PatternRule[] = [
  ...CORRECTION_PATTERNS,
  ...PREFERENCE_PATTERNS,
  ...EXPERIENCE_PATTERNS,
  ...CONFIRMATION_PATTERNS,
];

// 只挡明显不适合自动入队的片段。完整语义和范围仍需宿主复核。
const PRIVATE_CONFIG = [
  /密码|密钥|口令|私钥|令牌|凭据|Bearer\s+|(?:token|password|secret|api[-_ ]?key)\s*["']?\s*[:=：]/i,
  /https?:\/\/|~\/|\/(?:Users|home)\/|[a-z]:\\Users\\/i,
  /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2}\b/,
];
const LOCAL_FACT = /仅本次|这次|仅限本项目|只在本项目|这个项目|本次任务|临时改|已上线|已部署|测试已通过|业务字段|字段含义|业务规则/;

function excluded(text: string): boolean {
  return LOCAL_FACT.test(text) || PRIVATE_CONFIG.some((pattern) => pattern.test(text));
}

const EMPTY_SIGNAL = /^(?:这(?:样|个)?|那(?:样|个)?)?(?:错了|不对|不是这样|应该|改成|改用|换成|不要|必须|以后|记住|记得)$/;

/** 兼容旧队列中的裸纠正词与确认词，只允许有实质内容的候选。 */
export function isCandidateText(text: string): boolean {
  if (typeof text !== "string" || excluded(text)) return false;
  const clean = text.trim().replace(/[\s\p{P}]+$/u, "");
  return clean.length > 0
    && !EMPTY_SIGNAL.test(clean)
    && !/^(对|没错|就这样|完美|正确|很好|不错|可以)$/.test(clean);
}

// ─── 扫描器 ────────────────────────────────────

/**
 * 扫描用户消息，检测记忆信号
 *
 * 对每条用户消息执行全量正则匹配，返回所有命中的模式。
 * 同一消息可能命中多个模式（如同时包含纠正和偏好信号）。
 */
export function scanMessage(message: string): ScanMatch[] {
  const matches = new Map<string, ScanMatch>();
  const lines = message.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n").split(/\r?\n/);

  for (const rawLine of lines) {
    // 在截短片段前检查整行，避免切掉“仅本次”或密钥标记后误判。
    const line = rawLine.trim();
    if (!line || excluded(line)) continue;

    // 同一行同一类型只保留最强信号，不吞掉下一行的独立偏好。
    const best = new Map<PatternType, ScanMatch>();
    for (const pattern of ALL_PATTERNS) {
      if ((best.get(pattern.type)?.confidence ?? 0) >= pattern.confidence) continue;
      for (const match of line.matchAll(pattern.regex)) {
        // 兼容底层的确认信号，Extractor 在入队时剔除。
        const matchedText = match[0].trim();
        if (pattern.type !== "confirmation" && !isCandidateText(matchedText)) continue;
        best.set(pattern.type, {
          patternType: pattern.type,
          patternName: pattern.regex.source,
          matchedText,
          confidence: pattern.confidence,
          suggestedType: pattern.suggestedType,
        });
        break;
      }
    }
    for (const m of best.values()) matches.set(m.patternType + ":" + m.matchedText, m);
  }
  return [...matches.values()];
}

/** 获取全部模式列表（供测试和调试使用） */
export function getAllPatterns(): PatternRule[] {
  return ALL_PATTERNS;
}
