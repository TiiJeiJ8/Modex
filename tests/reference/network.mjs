import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { networkInterfaces, homedir } from 'node:os'
import { join } from 'node:path'
import { DisplayError } from '../../src/rpc.mjs'

export const dataDirectory = process.env.MODEX_CONFIG_DIR || join(process.env.LOCALAPPDATA || homedir(), 'Modex')
const configFile = join(dataDirectory, 'network.json')
const defaultAddress = '0.0.0.0'
export const isLocal = address => address === '127.0.0.1'

export function accessAddresses(address) {
  return address === defaultAddress ? addresses().slice(1) : [address]
}

function defaultRoutes() {
  const routes = new Map()
  if (process.platform === 'win32') {
    try {
      const table = execFileSync('route.exe', ['print', '-4'], { windowsHide: true, timeout: 1500, encoding: 'utf8' })
      for (const row of table.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+\S+\s+([\d.]+)\s+(\d+)/gm)) {
        routes.set(row[1], Number(row[2]))
      }
    } catch {}
  }
  return routes
}

const routes = defaultRoutes()

function adapters() {
  const cards = []
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    const virtual = /vpn|virtual|vethernet|hyper-v|vmware|wsl|docker|tailscale|zerotier|gamelan|wireguard|tun\d|tap-/i.test(name)
    for (const { family, address } of entries) {
      if (family !== 'IPv4' || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) continue
      cards.push({ address, name, virtual, metric: routes.get(address) ?? Infinity })
    }
  }
  cards.sort((a, b) => Number(a.virtual) - Number(b.virtual) || a.metric - b.metric)
  return Object.fromEntries(cards.map(card => [card.address, card.name]))
}

function addresses() {
  return [defaultAddress, '127.0.0.1', ...Object.keys(adapters())]
}

export async function network(override) {
  let configured = defaultAddress
  try {
    const saved = JSON.parse(await readFile(configFile, 'utf8'))
    if (addresses().includes(saved?.address)) configured = saved.address
    else if (saved?.address !== '127.0.0.0') {
      configured = '127.0.0.1'
      console.warn('保存的地址在本机不可用，已回退到 127.0.0.1。')
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      configured = '127.0.0.1'
      console.warn('无法读取网络设置，已回退到 127.0.0.1。')
    }
  }
  const requested = override ?? configured
  if (!addresses().includes(requested)) throw new Error('--lan 需要 0.0.0.0、本机局域网 IPv4 或 127.0.0.1。')
  return {
    requested,
    info() {
      return { configured, requested, override: override !== undefined, addresses: addresses(), adapters: adapters() }
    },
    async save(address) {
      if (!addresses().includes(address)) throw new DisplayError('请选择本机可用的 IPv4 地址。')
      const temp = configFile + '.' + randomUUID()
      try {
        await mkdir(dataDirectory, { recursive: true })
        await writeFile(temp, JSON.stringify({ address }), { flag: 'wx', mode: 0o600 })
        await rename(temp, configFile)
        configured = address
      } catch {
        await unlink(temp).catch(() => {})
        throw new DisplayError('网络设置保存失败，请检查电脑上的目录权限。')
      }
    }
  }
}
