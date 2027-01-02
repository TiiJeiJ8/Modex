import type { FontMetadata, FontMetadataRequest } from './types/font-metadata.js'
declare const self: DedicatedWorkerGlobalScope

// Read the OpenType name and OS/2 tables after the browser has validated the font.
// WOFF2 stores all tables in one Brotli stream, with transformed lengths for glyphs.
function tables(buffer: ArrayBuffer): Map<number, DataView> {
  const view = new DataView(buffer)
  const output = new Map<number, DataView>()
  const count = view.getUint16(4)
  for (let i = 0; i < count; i++) {
    const offset = 12 + i * 16
    const tag = view.getUint32(offset)
    output.set(tag, new DataView(buffer, view.getUint32(offset + 8), view.getUint32(offset + 12)))
  }
  return output
}

async function woffTables(buffer: ArrayBuffer): Promise<Map<number, DataView>> {
  const view = new DataView(buffer)
  let pos = 48
  function length() {
    let value = 0
    for (let i = 0; i < 5; i++) {
      const byte = view.getUint8(pos++)
      value = value * 128 + (byte & 127)
      if (byte < 128) return value
    }
    throw Error('Invalid WOFF2 length')
  }
  const count = view.getUint16(12)
  const wanted = new Map<number, { offset: number, size: number }>()
  let total = 0
  for (let i = 0; i < count; i++) {
    const flags = view.getUint8(pos++)
    const index = flags & 63
    // WOFF2 predefined tags 5 and 6 are name and OS/2.
    let tag = index === 5 ? 0x6e616d65 : index === 6 ? 0x4f532f32 : undefined
    if (index === 63) {
      tag = view.getUint32(pos)
      pos += 4
    }
    const original = length()
    const glyph = index === 10 || index === 11 || tag === 0x676c7966 || tag === 0x6c6f6361
    const transformed = glyph ? flags >> 6 === 0 : flags >> 6 !== 0
    const size = transformed ? length() : original
    if (tag) wanted.set(tag, { offset: total, size })
    total += size
  }
  if (total > 128 * 1024 * 1024) throw Error('Font too large')
  const { BrotliDecompressBuffer } = await import('/vendor/brotli/decode.js')
  const data = BrotliDecompressBuffer(new Uint8Array(buffer, pos, view.getUint32(20)), total)
  const output = new Map<number, DataView>()
  for (const [tag, { offset, size }] of wanted) {
    output.set(tag, new DataView(data.buffer, data.byteOffset + offset, size))
  }
  return output
}

function readNames(table: DataView | undefined, chinese: boolean) {
  const names = new Map<number, { rank: number, value: string }>()
  if (!table) return names
  const count = table.getUint16(2)
  const start = table.getUint16(4)
  const utf16 = new TextDecoder('utf-16be')
  for (let i = 0; i < count; i++) {
    const pos = 6 + 12 * i
    const platform = table.getUint16(pos)
    const language = table.getUint16(pos + 4)
    const id = table.getUint16(pos + 6)
    if (![0, 1, 4, 8, 9, 13, 14, 16].includes(id)) continue
    const size = table.getUint16(pos + 8)
    const offset = start + table.getUint16(pos + 10)
    if (!size || offset + size > table.byteLength) continue
    const rank = platform === 1 ? 0 : chinese && language === 0x804 ? 3 : language === 0x409 ? 2 : 1
    if ((names.get(id)?.rank ?? -1) >= rank) continue
    const bytes = new Uint8Array(table.buffer, table.byteOffset + offset, size)
    const decoder = platform === 1 ? new TextDecoder('macintosh') : utf16
    const value = decoder.decode(bytes).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim()
    if (value) names.set(id, { rank, value })
  }
  return names
}

self.onmessage = async (event: MessageEvent<unknown>) => {
  try {
    const data = event.data
    if (typeof data !== 'object' || data === null || !('buffer' in data) || !(data.buffer instanceof ArrayBuffer)) {
      throw new Error('Invalid font request')
    }
    const request: FontMetadataRequest = { buffer: data.buffer, chinese: 'chinese' in data && data.chinese === true }
    const { buffer, chinese } = request
    const directory = new DataView(buffer).getUint32(0) === 0x774f4632 ? await woffTables(buffer) : tables(buffer)
    const names = readNames(directory.get(0x6e616d65), chinese)
    const name = (id: number) => names.get(id)?.value
    const weight = directory.get(0x4f532f32)?.getUint16(4)
    const info: FontMetadata = { name: name(4) || name(16) || name(1), alias: name(16) || name(1), weight,
      author: name(9) || name(8), copyright: name(0), license: [name(13), name(14)].filter(Boolean).join('\n') }
    self.postMessage(info)
  } catch { self.postMessage({}) }
}
