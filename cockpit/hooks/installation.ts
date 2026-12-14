import type { EngineInterface } from 'claude-code'
import { outputKey } from './shell'

export type Installation = { title: string; footer?: string }
type Checkout = { branch?: string; commit?: string }

const join = (dir: string, path: string) => /^(?:[\\/]|[a-z]:[\\/])/i.test(path) ? path : `${dir.replace(/[\\/]$/, '')}/${path}`
const oid = (value: string | undefined): value is string => value !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)

async function textFile($: EngineInterface, path: string) {
  try { return (await $.fs.read(path)).trim() } catch { return undefined }
}

async function versionAt($: EngineInterface, root: string) {
  const contents = await textFile($, join(root, '.claude-plugin/plugin.json'))
  if (!contents) return undefined
  try {
    const version: unknown = JSON.parse(contents)?.version
    return typeof version === 'string' && version.trim() ? version.trim() : undefined
  } catch { return undefined }
}

async function listsCheckout($: EngineInterface, dir: string, root: string) {
  const contents = await textFile($, join(dir, '.claude-plugin/marketplace.json'))
  if (!contents) return false
  try {
    const plugins: unknown = JSON.parse(contents)?.plugins
    if (!Array.isArray(plugins)) return false
    const sources = plugins.flatMap(entry => entry?.name === 'cockpit' && typeof entry.source === 'string'
      && entry.source.length > 0 ? [outputKey(join(dir, entry.source))] : [])
    const pluginRoot = outputKey(root)
    if (sources.includes(pluginRoot)) return true
    const foldedRoot = pluginRoot.toLowerCase()
    return sources.some(source => source.toLowerCase() === foldedRoot) && (await $.session.info()).platform === 'windows'
  } catch { return false }
}

async function checkoutAt($: EngineInterface, root: string): Promise<Checkout | undefined> {
  for (let depth = 0, dir = root; depth <= 3; depth++, dir = join(dir, '..')) {
    const marker = join(dir, '.git')
    const stat = await $.fs.stat(marker).catch(() => undefined)
    if (!stat || !await listsCheckout($, dir, root)) continue
    const pointer = stat.kind === 'file' ? /^gitdir:[ \t]*(.+)$/.exec(await textFile($, marker) ?? '')?.[1] : undefined
    if (stat.kind !== 'dir' && !pointer) return {}
    const gitdir = pointer ? join(dir, pointer) : marker
    const head = await textFile($, join(gitdir, 'HEAD'))
    if (oid(head)) return { commit: head.slice(0, 7) }
    const branch = /^ref: refs\/heads\/([^\s\\:]+)$/.exec(head ?? '')?.[1]
    if (!branch || branch.split('/').some(segment => !segment || segment === '.' || segment === '..')) return {}
    const ref = `refs/heads/${branch}`
    const common = pointer ? await textFile($, join(gitdir, 'commondir')) : undefined
    const refs = common ? join(gitdir, common) : gitdir
    const loose = await textFile($, join(refs, ref))
    if (oid(loose)) return { branch, commit: loose.slice(0, 7) }
    const packed = await textFile($, join(refs, 'packed-refs'))
    for (const line of packed?.split(/\r?\n/) ?? []) {
      const [hash, name] = line.split(' ')
      if (name === ref && oid(hash)) return { branch, commit: hash.slice(0, 7) }
    }
    return { branch }
  }
  return undefined
}

export async function readInstallation($: EngineInterface): Promise<Installation> {
  try {
    const root = $.plugin.root
    const version = await versionAt($, root)
    const checkout = await checkoutAt($, root)
    const versionLabel = version ? `Cockpit ${version}` : undefined
    const title = versionLabel ? `${versionLabel}${checkout ? ' · dev' : ''}` : 'Cockpit'
    if (!checkout) return { title, footer: versionLabel }
    const { branch, commit } = checkout
    const label = versionLabel ? title : 'dev'
    const footer = branch ? `${label} · ${branch}` : label
    return { title, footer: commit ? `${footer} @ ${commit}` : footer }
  } catch { return { title: 'Cockpit' } }
}
