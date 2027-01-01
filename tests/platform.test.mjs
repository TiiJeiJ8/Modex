import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, sep } from 'node:path'

const root = 'build/src'
const rules = [
  /\b(?:windows_sys|windows_core|webview2_com|raw_window_handle|wry|winapi|windows)\s*::/,
  /\b(?:os|signal|net|platform)\s*::\s*windows\b/,
  /\b(?:LOCALAPPDATA|APPDATA|USERPROFILE|SystemRoot|COMPUTERNAME)\b/i,
  /\.(?:creation_flags|access_mode|share_mode|custom_flags|as_raw_handle|raw_os_error)\s*\(/,
  /\.(?:exe|dll)\b/i,
  /\b(?:cfg|cfg_attr)!?\s*\([^)]*\bwindows\b/,
  /\\\\\?\\/
]

function violations(file, source) {
  const errors = []
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (line.trimStart().startsWith('//')) continue
    if (file === 'main.rs' && index === 0 && line.includes('windows_subsystem')) continue
    if (rules.some(rule => rule.test(line))) errors.push(file + ':' + (index + 1) + ' ' + line.trim())
  }
  return errors
}

test('Windows APIs and executable names stay in the platform adapter', () => {
  const errors = []
  for (const file of readdirSync(root, { recursive: true })) {
    if (!file.endsWith('.rs') || file.startsWith('platform' + sep)) continue
    errors.push(...violations(file, readFileSync(join(root, file), 'utf8')))
  }
  assert.deepEqual(errors, [])
})

test('platform guard detects direct and indirect Windows imports and runtime assumptions', () => {
  for (const line of ['use windows_sys::Win32;', 'use std::os::windows::io::AsRawHandle;',
    'use crate::platform::windows::paths;', 'env::var_os("LOCALAPPDATA")', 'cmd.creation_flags(0)',
    'let asset = "Modex.exe";', '#[cfg(windows)]']) {
    assert.equal(violations('host.rs', line).length, 1, line)
  }
  assert.deepEqual(violations('host.rs', 'use crate::platform::paths;'), [])
})
