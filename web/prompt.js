export const messageLimit = 16000

export function annotationHeader(annotations = []) {
  if (!annotations.length) return ''
  // Escape literal tags in excerpts so they cannot split the JSON envelope.
  const data = JSON.stringify(annotations).replaceAll('<', '\\u003c')
  return '# Response annotations:\n' +
    'Each item contains text selected from an earlier Codex response and may include a user comment. ' +
    'Use the selections as context and address the comments in order. Refer to each with ' +
    '`:codex-annotation{index="N" id="ID"}` using its one-based array position and exact id (omit id if absent).\n' +
    '<response-annotations>\n' + data + '\n</response-annotations>\n\n'
}

export function excessCharacters(text, headerLength) {
  return Math.max(0, text.length + headerLength - messageLimit)
}
