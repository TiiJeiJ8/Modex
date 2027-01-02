import type { ExceptionCategory, ExceptionInput, Message, Turn } from './types/message.js'

const exceptionLabels: Record<ExceptionCategory, string> = {
  approvalDenied: '授权已拒绝', permissionDenied: '权限不足', fileAccess: '文件访问异常', commandError: '命令执行异常',
  commandExit: '命令非零退出', toolError: '工具调用异常', turnError: '本轮执行失败', interrupted: '执行已中断'
}

export function exceptionOf(item: ExceptionInput, output = item.output ?? '') {
  if (item.issueCategory) return { category: item.issueCategory, label: item.issue || exceptionLabels[item.issueCategory] }
  const type = item.sourceType ?? item.type ?? item.kind
  const failed = item.status === 'failed' || item.success === false || Boolean(item.error) ||
    item.exitCode != null && item.exitCode !== 0
  let category: ExceptionCategory | undefined
  if (['denied', 'declined', 'rejected'].includes(item.status ?? '')) category = 'approvalDenied'
  else if (['interrupted', 'cancelled', 'canceled'].includes(item.status ?? '')) category = 'interrupted'
  else if (failed && /access (?:is )?denied|permission denied|operation not permitted|EACCES|EPERM|权限不足|拒绝访问|权限被拒绝/i.test(output)) category = 'permissionDenied'
  else if (failed && /\b(?:ENOENT|ENOTDIR|EISDIR|EROFS)\b|no such file or directory|找不到指定的文件/i.test(output)) category = 'fileAccess'
  else if (['commandExecution', 'command'].includes(type ?? '') && item.exitCode != null && item.exitCode !== 0) category = 'commandExit'
  else if (['commandExecution', 'command'].includes(type ?? '') && item.status === 'failed') category = 'commandError'
  else if (failed) category = type === 'error' ? 'turnError' : 'toolError'
  return category ? { category, label: exceptionLabels[category] } : undefined
}

export function eventLayer(item: Message) {
  if (item.role === 'decision') return 'decision'
  if (item.image) return 'output'
  if (item.role === 'user' || item.role === 'plan' || item.role === 'agent' && item.phase !== 'commentary') return 'output'
  if (item.kind === 'contextCompaction' || item.role === 'system') return 'system'
  return 'execution'
}

export function isTurnResult(item: Message) {
  return Boolean(item.text?.trim() && (item.role === 'plan' || item.role === 'agent' &&
    (item.phase === 'final_answer' || item.phase == null)))
}

export type TimelineRow = (Message & { group?: undefined, items?: undefined, folded: boolean, aliases?: string[] | undefined }) |
  ({ group: string, items: Message[], folded?: boolean } & { [Field in keyof Message]?: undefined })

export function timelineItems(turn: Turn): TimelineRow[] {
  const final = turn.items.findLast(item => item.role === 'agent' && item.phase === 'final_answer' && item.text?.trim())
  const duplicatePlan = final && turn.items.findLast(item => item.role === 'plan' && item.text === final.text)
  const items = turn.items.filter(item => item !== (duplicatePlan && final))
  const result = items.findLast(isTurnResult)
  const commentary = items.findLast(item => item.role === 'agent' && item.phase === 'commentary' && item.text?.trim())
  const running = turn.status === 'inProgress'
  const keepProgress = running || turn.status !== 'completed' || !result
  const rows: TimelineRow[] = []
  for (const item of items) {
    const layer = eventLayer(item)
    const foldable = layer === 'execution' ||
      !running && (layer === 'decision' || layer === 'system') ||
      item.kind === 'contextCompaction' && item.status !== 'inProgress'
    const group = item.role === 'changes' || item.role === 'tool' && item.kind !== 'contextCompaction'
      ? (item.image ? item.kind : 'tools') : undefined
    const visible = !foldable || item === commentary && keepProgress || running && group
    const previous = rows.at(-1)
    if (group && previous?.group === group && previous.folded === !visible) previous.items!.push(item)
    else rows.push(group ? { group, items: [item], folded: !visible } : { ...item, folded: !visible,
      aliases: item === duplicatePlan && final ? [final.id] : undefined })
  }
  if (rows.some(row => row.folded)) {
    const firstUser = rows.findIndex(row => row.role === 'user')
    const folded = rows.filter(row => row.folded).flatMap(row => row.group !== undefined ? row.items : [row])
    rows.splice(firstUser + 1, 0, { group: 'work', items: folded })
  }
  return rows
}

export function exceptionCounts(items: readonly ExceptionInput[]) {
  const counts = new Map<ExceptionCategory, { category: ExceptionCategory, label: string, count: number }>()
  for (const item of items) {
    const issue = exceptionOf(item)
    if (!issue) continue
    const entry = counts.get(issue.category) ?? { ...issue, count: 0 }
    entry.count++
    counts.set(issue.category, entry)
  }
  return [...counts.values()]
}
