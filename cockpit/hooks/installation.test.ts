import type { EngineInterface, SessionInfo } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { readInstallation } from './installation'
import { outputKey } from './shell'

function mixedCaseCheckout(platform: SessionInfo['platform'], repo: string) {
  const files = new Map([
    [`${repo}/Cockpit/.claude-plugin/plugin.json`, JSON.stringify({ version: '1.0.9' })],
    [`${repo}/.claude-plugin/marketplace.json`, JSON.stringify({ plugins: [{ name: 'cockpit', source: './cockpit' }] })],
    [`${repo}/.git/HEAD`, 'ref: refs/heads/feature'],
    [`${repo}/.git/refs/heads/feature`, '1234567' + 'a'.repeat(33)],
  ])
  return readInstallation({
    plugin: { root: `${repo}/Cockpit` },
    fs: {
      read: async (path: string) => {
        const content = files.get(outputKey(path))
        if (content === undefined) throw new Error('File unavailable')
        return content
      },
      stat: async (path: string) => {
        if (outputKey(path) !== `${repo}/.git`) throw new Error('File unavailable')
        return { kind: 'dir' }
      },
    },
    session: { info: async () => ({ platform, transcriptPath: '' }) },
  } as unknown as EngineInterface)
}

test('checkout casing is ignored on Windows while other platforms require an exact source path', async () => {
  expect(await mixedCaseCheckout('windows', 'C:/checkout')).toEqual({ title: 'Cockpit 1.0.9 · dev', footer: 'Cockpit 1.0.9 · dev · feature @ 1234567' })
  expect(await mixedCaseCheckout('linux', '/checkout')).toEqual({ title: 'Cockpit 1.0.9', footer: 'Cockpit 1.0.9' })
})
