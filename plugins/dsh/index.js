import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { registerAgent } from './agent.js'
import { libraryDirectory, registerViewer } from './viewer.js'

export const name = 'ai-memory-engine'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config = {}) {
  const dir = libraryDirectory(config)
  ctx.inject(['connection'], child => registerViewer(child, dir))
  registerAgent(ctx, dir, createUserMessage, config.gitSync === true)
}
