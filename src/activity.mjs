const hidden = '[已隐藏]'
const secretKey = /password|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential/i

export function redact(text) {
  return text
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s"']+/gi, '$1' + hidden)
    .replace(/(\b(?:[\w-]*(?:password|passphrase|token|secret|cookie|api[_-]?key|authorization|credential))["']?\s*(?:[=:]\s*|\s+))("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1' + hidden)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, hidden)
}

function describe(value) {
  if (value == null) return
  const raw = typeof value === 'string' ? value : JSON.stringify(value, (key, entry) =>
    secretKey.test(key) ? hidden : entry, 2)
  const clean = redact(raw)
  return clean.length > 50000 ? clean.slice(0, 50000) + '\n…内容已截断' : clean
}

const tools = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'webSearch', 'imageView', 'imageGeneration', 'subAgentActivity'])
const labels = {
  commandExecution: '执行命令', fileChange: '文件变更', webSearch: '网络搜索', imageView: '查看图片',
  imageGeneration: '生成图片', userMessage: '用户请求', agentMessage: '回复', plan: '执行计划',
  subAgentActivity: '子智能体', approval: '请求授权', error: '执行错误'
}

export function activity(item) {
  const { type, status, exitCode, cwd, startedAtMs, completedAtMs, durationMs } = item
  const output = describe(item.aggregatedOutput ?? item.error ?? item.result ?? item.contentItems ?? item.agentsStates)
  let issue
  if (['denied', 'declined', 'rejected'].includes(status) ||
      /access (?:is )?denied|permission denied|operation not permitted|权限不足|拒绝访问|权限被拒绝/i.test(output ?? '')) issue = '权限拒绝'
  else if (/\b(?:ENOENT|ENOTDIR|EISDIR|EROFS)\b|no such file or directory|找不到指定的文件/i.test(output ?? '')) issue = '文件访问异常'
  else if (type === 'commandExecution' && (status === 'failed' || exitCode != null && exitCode !== 0)) issue = '命令失败'
  else if (status === 'failed' || item.success === false || item.error) issue = type === 'error' ? '执行失败' : '工具失败'
  const args = type === 'commandExecution' ? { command: item.command } :
    item.arguments ?? item.query ?? item.path ?? item.prompt ?? item.changes?.map(change => change.path)
  const label = labels[type] ?? [item.server ?? item.namespace, item.tool].filter(Boolean).join(' · ')
  return { type, tool: tools.has(type), label, customLabel: !labels[type],
    status, exitCode, startedAtMs, completedAtMs, durationMs, cwd, args: describe(args), output, issue }
}

export function trace(turn) {
  return turn.items.map(item => {
    const type = { agent: 'agentMessage', user: 'userMessage' }[item.role] ?? item.kind ?? item.role
    const data = item.activity ?? activity({ type, status: item.status })
    return { id: item.id, ...data, role: item.role, issue: data.issue ?? item.issue, output: data.output || item.output,
      files: item.files?.map(file => ({ ...file, diff: redact(file.diff) })),
      text: describe(item.text ?? item.label) }
  })
}
