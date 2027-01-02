import type { DraftAnnotation } from './types/draft.js'

export const messageLimit = 16000

export function referenceMarker(prefix: string, name: string) {
  return prefix + (/\s/.test(name) ? '"' + name + '"' : name)
}

export function* referenceRanges(text: string, markers: Iterable<string>, bodyStart = 0) {
  const ordered = [...markers].sort((left, right) => right.length - left.length)
  if (!ordered.length) return
  const tokens = /(?:^|[\s，。！？、；：（【“‘(])[@$]/gu
  tokens.lastIndex = Math.max(0, bodyStart - 1)
  while (tokens.exec(text)) {
    const start = tokens.lastIndex - 1
    const marker = ordered.find(value => text.startsWith(value, start) &&
      /^(?:$|[\s，。！？、；：）】”’,!?;:)\]}]|\.(?:\s|$))/u.test(text.slice(start + value.length)))
    if (!marker) continue
    tokens.lastIndex = start + marker.length
    yield { marker, start, end: tokens.lastIndex }
  }
}

export function annotationHeader(annotations: readonly DraftAnnotation[] = []) {
  if (!annotations.length) return ''
  // Escape literal tags in excerpts so they cannot split the JSON envelope.
  const data = JSON.stringify(annotations).replaceAll('<', '\\u003c')
  return '# Response annotations:\n' +
    'Each item contains text selected from an earlier Codex response and may include a user comment. ' +
    'Use the selections as context and address the comments in order. Refer to each with ' +
    '`:codex-annotation{index="N" id="ID"}` using its one-based array position and exact id (omit id if absent).\n' +
    '<response-annotations>\n' + data + '\n</response-annotations>\n\n'
}

export function excessCharacters(text: string, headerLength: number) {
  return Math.max(0, text.length + headerLength - messageLimit)
}
