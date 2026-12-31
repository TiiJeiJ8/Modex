import { DisplayError } from '../../src/rpc.mjs'

const feature = 'default_mode_request_user_input'

// Keep the prefix stable so history, edits and Skill offsets can identify the original body.
export const askPrefix = [
  '# Modex Ask',
  'For this turn, keep the user’s task, language, chosen Skills, their workflow and deliverables. Use native request_user_input cards for decisions throughout the task, including Skill questionnaires normally written as numbered lists.',
  'If the request is just /ask, ask about the most important unresolved decision in context, or clarify the topic first. Otherwise check available facts yourself and ask only for decisions or missing information that matter.',
  'Ask 1–3 independent questions per call with short headers and 2–3 distinct options each. When you have a recommendation, put it first and explain the tradeoff. Allow a custom answer when supported.',
  'Wait for answers before proceeding with dependent work. Follow up with more calls as needed, respecting custom answers and keeping unanswered decisions open. For genuinely open-ended questions or if the tool is unavailable or fails, explain briefly and ask in plain text, then wait.',
  '', ''
].join('\n')

export const noAskPrefix = [
  '# Modex No Ask',
  'For this turn, do not call request_user_input or any other interactive question tool. Do not pause for a questionnaire, including one from a Skill. Preserve the task, language and deliverables.',
  'Check available facts, use reasonable reversible assumptions and state material assumptions in your result. If essential information or authorization is missing, complete independent work and report the blocker. Never infer consent or bypass required approvals.',
  '', ''
].join('\n')

export function questionPrefix(text) {
  if (text.startsWith(askPrefix)) return askPrefix
  if (text.startsWith(noAskPrefix)) return noAskPrefix
}

async function featureState(peer) {
  let cursor
  do {
    const result = await peer.call('experimentalFeature/list', { cursor, limit: 100 })
    const flag = result.data?.find(item => item.name === feature)
    if (flag) return flag
    cursor = result.nextCursor
  } while (cursor)
}

export async function readAskSettings(peer) {
  const [{ config, layers }, flag] = await Promise.all([
    peer.call('config/read', { includeLayers: true }), featureState(peer)
  ]).catch(error => {
    if (error.unsupported) throw new DisplayError('当前服务不支持此提问设置。')
    throw error
  })
  if (typeof flag?.enabled !== 'boolean') throw new DisplayError('当前服务不支持此提问设置。')
  const user = layers?.find(layer => layer.name?.type === 'user')
  const value = user?.config?.features?.[feature]
  // Some runtimes expose the tool registration only in layers, ordered by priority.
  const registration = layers?.find(layer => !layer.disabledReason &&
    typeof layer.config?.tools?.experimental_request_user_input?.enabled === 'boolean')
  const toolDisabled = (config?.tools?.experimental_request_user_input?.enabled ??
    registration?.config?.tools?.experimental_request_user_input?.enabled) === false
  const version = !toolDisabled && !user?.disabledReason && typeof user?.version === 'string' ? user.version : null
  return { configured: typeof value === 'boolean' ? value : null, enabled: flag.enabled, version, toolDisabled }
}

export async function writeAskSettings(peer, value, expectedVersion) {
  if (value !== null && typeof value !== 'boolean') throw new DisplayError('提问设置无效，请重新读取。')
  try {
    await peer.call('config/value/write', {
      keyPath: 'features.' + feature, value, mergeStrategy: 'replace', expectedVersion
    })
  } catch (error) {
    if (error.configConflict) throw new DisplayError('配置已被其他客户端修改，请核对后重试。')
    throw error
  }
}
