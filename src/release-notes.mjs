export function releaseNotes(body) {
  const parts = { 'zh-CN': [], en: [] }
  let language
  for (const line of String(body ?? '').split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) {
      const heading = line.replace(/^#+\s*/, '').trim()
      language = heading === '简体中文' ? 'zh-CN' : heading === 'English' ? 'en' : undefined
    } else if (language) parts[language].push(line)
  }
  return Object.fromEntries(Object.entries(parts).map(([key, lines]) => [key, lines.join('\n').trim().slice(0, 16000)]))
}
