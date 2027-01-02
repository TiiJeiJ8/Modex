const tokenPattern = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g

export interface InlinePart {
  type?: 'code' | 'strong' | 'image' | 'link'
  text: string
  target?: string
}

export function* inlineParts(text: string): Generator<InlinePart> {
  let offset = 0
  for (const match of text.matchAll(tokenPattern)) {
    if (match.index > offset) yield { text: text.slice(offset, match.index) }
    const [raw, code, strong, image, label, destination] = match
    if (code !== undefined) yield { type: 'code', text: code }
    else if (strong !== undefined) yield { type: 'strong', text: strong }
    else {
      const target = destination!.trim().replace(/^<(.+)>$/, '$1')
      yield { type: image ? 'image' : 'link', text: label || target, target }
    }
    offset = match.index + raw!.length
  }
  if (offset < text.length) yield { text: text.slice(offset) }
}

export function* linkTargets(text: string): Generator<string> {
  let fenced = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\x60{3}/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || !line.includes('](')) continue
    for (const part of inlineParts(line)) {
      if (part.type === 'strong') yield* linkTargets(part.text)
      if (part.target) yield part.target
    }
  }
}
