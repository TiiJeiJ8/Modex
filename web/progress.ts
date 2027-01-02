import { t, countLabel, locale } from './i18n.js'
import type { Message, Turn } from './types/message.js'

export interface TurnProgress {
  inline: boolean
  running: boolean
  label: string
  step?: string | undefined
}

export function progressText(node: HTMLElement, label: string) {
  if (node.textContent !== label) node.textContent = label
}

export function duration(ms: number) {
  if (ms < 1000) return ms + t(' 毫秒')
  const seconds = Math.round(ms / 1000)
  return (seconds >= 60 ? Math.floor(seconds / 60) + t(' 分 ') : '') + seconds % 60 + t(' 秒')
}

export function groupKind(item: Message): string | undefined {
  if (item.kind === 'contextCompaction') return
  if (item.role === 'changes') return 'tools'
  if (item.role === 'tool') return ['imageView', 'imageGeneration'].includes(item.kind ?? '') ? item.kind : 'tools'
  return undefined
}

// A turn can keep working between tools. Only its tail owns the progress indicator.
export function turnProgress(turn: Turn | null | undefined, state: string): TurnProgress | undefined {
  if (turn?.status !== 'inProgress') return
  const last = turn.items.at(-1)
  const inline = Boolean(last && groupKind(last) ||
    turn.items.some(item => item.status === 'inProgress' && groupKind(item)))
  if (state === 'waiting' || state === 'approval') {
    return { inline, running: false, label: t(state === 'approval' ? '等待授权' : '等待回答') }
  }
  if (state !== 'active') return
  if (last?.kind === 'contextCompaction' && last.status === 'inProgress') {
    return { inline: false, running: true, label: t('正在压缩上下文') }
  }
  if (!turn.thinking && !inline && last?.role === 'agent' && last.phase !== 'commentary') return
  const step = stepLabel(turn.activeStep)
  const label = turn.thinking ? shortLabel(turn.summary) || t('正在思考') : step || t('正在处理')
  return { inline, running: true, label, step }
}

function shortLabel(value?: string | null) {
  if (!value) return
  const text = value.replace(/\s+/g, ' ').trim()
  const limit = /[\u4e00-\u9fff]/.test(text) ? 32 : 68
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}

function stepLabel(value?: string | null) {
  const step = shortLabel(value)
  if (!step) return
  if (locale !== 'en' && /^(检查|读取|查找|搜索|编辑|修改|更新|修复|创建|生成|整理|分析|验证|测试|运行|构建|打包|安装|审查|核对)/.test(step)) {
    return t('正在') + step
  }
  return step
}

function fileName(path?: string) {
  return path?.split(/[\\/]/).pop()
}

function reading(path?: string) {
  const name = fileName(path)
  if (!path || !name || /^[-$]/.test(path) || !/^[\p{L}\p{N} ._()-]+$/u.test(name)) return t('正在读取文件')
  return shortLabel(t('正在读取 ') + name) ?? t('正在读取文件')
}

// Older snapshots only have a command label. Match the executable and its operation,
// never arbitrary words inside user arguments, output or a script body.
function commandLabel({ action, label = '' }: Pick<Message, 'action' | 'label'>) {
  if (action?.type === 'read') return reading(action.name)
  if (action?.type === 'listFiles') return t('正在列出文件')
  if (action?.type === 'search') return t('正在搜索代码')
  const command = label.trim().replace(/^(npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?/i, '$1 ')
    .replace(/^git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?/i, 'git ')
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:ci|install|i|add)|(?:python\d* -m )?pip\d* install|uv (?:sync|add)|cargo fetch|go mod download|dotnet restore)\b/i.test(command)) return t('正在安装依赖')
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:format|fmt)|(?:npx )?prettier|cargo fmt|go fmt|black|ruff format)\b/i.test(command)) return t('正在格式化代码')
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:dev|serve|start|preview)|(?:npx )?vite(?: dev)?$|python\d* -m http\.server)\b/i.test(command)) return t('正在启动本地服务')
  if (/^(?:curl(?:\.exe)?|wget|Invoke-WebRequest|Invoke-RestMethod|Test-NetConnection|ping|Resolve-DnsName)\b/i.test(command)) return t('正在检查网络连接')
  if (/^(?:(?:npm|pnpm|yarn|bun) (?:typecheck|check-types)|(?:npx )?tsc --noEmit|mypy|pyright)\b/i.test(command)) return t('正在检查类型')
  if (/^(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet|npx playwright) test|node --test|(?:python\d* -m )?pytest|(?:npx )?(?:vitest|jest))\b/i.test(command)) {
    return t('正在运行测试')
  }
  if (/^(?:(?:npm|pnpm|yarn|bun|cargo|go|dotnet) build|cmake --build|make)\b/i.test(command)) return t('正在构建应用')
  if (/^(?:(?:npm|pnpm|yarn|bun) lint|node --check|cargo (?:check|clippy)|(?:npx )?eslint|ruff check|python\d* -m py_compile)\b/i.test(command)) return t('正在检查代码')
  if (/^git status\b/i.test(command)) return t('正在检查工作区')
  if (/^git (?:log|blame|rev-list)\b/i.test(command)) return t('正在查看提交记录')
  if (/^git (?:diff|show)\b/i.test(command)) return t('正在查看更改')
  if (/^git (?:branch|rev-parse|worktree list)\b/i.test(command)) return t('正在查看分支')
  if (/^(?:Copy-Item|cp|copy|robocopy)\b/i.test(command)) return t('正在复制文件')
  if (/^(?:New-Item|mkdir|touch)\b/i.test(command)) return t('正在创建文件或目录')
  if (/^(?:Set-Content|Add-Content|Out-File|apply_patch)\b/i.test(command)) return t('正在编辑文件')
  if (/^(?:Test-Path|Get-Item|stat|Get-FileHash|wc)\b/i.test(command)) return t('正在检查文件')
  if (/^(?:Compress-Archive|tar|zip|7z)\b/i.test(command)) return t('正在处理压缩包')
  if (/^(?:ls|dir|Get-ChildItem|rg --files)\b/i.test(command)) return t('正在列出文件')
  if (/^(?:rg|grep|git grep|Select-String)\b/i.test(command)) return t('正在搜索代码')
  if (/^(?:node|python\d*)\s+['"]?(?:[\w.\-\\/]+[\\/])?(?:check|validate)[-_](?:document[-_])?tables\.(?:[cm]?js|py)\b/i.test(command)) {
    return t('正在检查文档表格')
  }
  const read = /^(?:Get-Content|cat|head|tail)\s+(?:(?:-LiteralPath|-Path|-Raw)\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/i.exec(command)
  if (read) return reading(read[1] || read[2] || read[3])
  return t('正在运行命令')
}

function actionLabel(item: Message): string {
  if (item.role === 'changes') {
    const files = new Set(item.files?.map(file => file.path))
    if (!files.size) return t('正在编辑文件')
    return t('正在编辑 ') + (files.size === 1 ? fileName(item.files![0]!.path) : countLabel(files.size, ' 个文件'))
  }
  if (item.kind === 'command') return commandLabel(item)
  if (item.kind === 'search') return t('正在搜索网络')
  if (item.kind === 'imageGeneration') return t('正在生成图片')
  if (item.kind === 'imageView') return t('正在查看图片')
  if (item.agentTool === 'wait') return t('正在等待子智能体')
  if (item.agentTool === 'spawnAgent' || item.agentTool === 'started') return t('正在启动子智能体')
  if (item.agentTool) return t('正在与子智能体协作')
  const tool = item.label?.split(' · ').at(-1) ?? ''
  if (/^(?:read_file|read_text_file|read_multiple_files)$/i.test(tool)) return t('正在读取文件')
  if (/^(?:list_directory|list_files)$/i.test(tool)) return t('正在列出文件')
  if (/^(?:web_search|search_web|web_search_exa)$/i.test(tool)) return t('正在搜索网络')
  if (/^(?:browser_navigate|browser_snapshot|open_url)$/i.test(tool)) return t('正在查看网页')
  return t('正在调用工具')
}

export function activityHeading(items: readonly Message[], progress: TurnProgress): [string, string] {
  const current = progress.running && items.findLast(item => item.status === 'inProgress')
  if (!current) return ['activity-list', progress.label]
  const icons: Record<string, string> = { command: 'terminal', search: 'search', imageView: 'images', imageGeneration: 'images' }
  const icon = current.role === 'changes' ? 'pencil' : icons[current.kind ?? ''] ?? 'wrench'
  const action = actionLabel(current)
  const generic = action === t('正在运行命令') || action === t('正在调用工具')
  return [icon, shortLabel(current.progress || (generic && progress.step) || action) ?? action]
}
