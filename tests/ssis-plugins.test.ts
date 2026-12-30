import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import {
  formatShortSha256,
  pluginSlugPattern,
  ssisPluginsInstallSchema,
  ssisPluginsPinSchema,
  ssisPluginsProbeToolsSchema,
  ssisPluginsRemoveSchema,
  type SsisPluginEntry,
  type SsisPluginsSnapshot
} from '../src/shared/ssis-studio/plugins'
import { dialogWindowKind, dialogWindowKinds, dialogWindowName } from '../src/shared/popouts'
import { SsisPluginsService, registerSsisStudioPluginsIpc } from '../src/main/ssis-studio/plugins'
import PluginManagerModal from '../src/renderer/src/ssis-studio/PluginManagerModal'

const samplePlugin: SsisPluginEntry = {
  id: 'acme-bq-cli',
  version: '1.2.0',
  displayName: 'Acme BigQuery CLI Task',
  description: 'Runs BigQuery CLI exports natively via clean-room ManagedDTS facade.',
  creationNames: ['Acme.Tasks.BigQueryCliTask', 'Acme.Tasks.BigQueryLoadTask'],
  entryAssembly: 'Acme.BigQueryCliTask.dll',
  bundleSha256: 'a'.repeat(64),
  entryAssemblySha256: 'b'.repeat(64),
  supportedOs: ['win32', 'linux', 'darwin'],
  isSupportedOnCurrentOs: true,
  integrityStatus: 'verified',
  pinStatus: 'pinned',
  signatureStatus: 'verified',
  publisher: 'Acme ETL Labs',
  ilPortability: {
    assemblyName: 'Acme.BigQueryCliTask',
    isPureIl: true,
    isCrossPlatformCompatible: true,
    hasDynamicReflectionWarnings: false,
    findings: [],
    referencedDtsTypes: ['Microsoft.SqlServer.Dts.Runtime.Task', 'Microsoft.SqlServer.Dts.Runtime.Variables']
  },
  externalTools: [
    { name: 'bq', command: 'bq', probeArgs: ['version'], minVersion: '2.0.50' },
    { name: 'python3', command: 'python3', probeArgs: ['--version'], minVersion: '3.10.0' }
  ],
  externalToolProbes: [
    { name: 'bq', command: 'bq', available: true, status: 'available', detectedVersion: '2.1.12', minVersion: '2.0.50', meetsMinVersion: true },
    { name: 'python3', command: 'python3', available: false, status: 'missing', minVersion: '3.10.0', error: 'Executable python3 not found on PATH.' }
  ]
}

describe('SSIS Cross-Platform Plugins (Phase 8E)', () => {
  it('validates plugin slug patterns and strict zod IPC schemas', () => {
    expect(pluginSlugPattern.test('acme-bq-cli')).toBe(true)
    expect(pluginSlugPattern.test('1.2.0-rc.1')).toBe(true)
    expect(ssisPluginsRemoveSchema.parse({ id: 'acme-bq-cli', version: '1.2.0' })).toEqual({ id: 'acme-bq-cli', version: '1.2.0' })
    expect(ssisPluginsPinSchema.parse({ id: 'acme-bq-cli', version: '1.2.0' })).toEqual({ id: 'acme-bq-cli', version: '1.2.0' })
    expect(ssisPluginsInstallSchema.parse({ pinToWorkspace: true })).toEqual({ pinToWorkspace: true })
    expect(ssisPluginsProbeToolsSchema.parse({})).toEqual({})
    expect(ssisPluginsProbeToolsSchema.parse({ id: 'acme-bq-cli', version: '1.2.0', timeoutMs: 3000 })).toEqual({ id: 'acme-bq-cli', version: '1.2.0', timeoutMs: 3000 })

    // Reject path traversal, uppercase, trailing dots, unknown fields, and half-specified id/version.
    for (const bad of ['../evil', 'UPPER', 'a..b', 'trailing.', '-leading', '', 'a'.repeat(65)]) {
      expect(() => ssisPluginsRemoveSchema.parse({ id: bad, version: '1.0.0' })).toThrow()
      expect(() => ssisPluginsPinSchema.parse({ id: 'good', version: bad })).toThrow()
    }
    expect(() => ssisPluginsInstallSchema.parse({ archivePath: '/etc/passwd' })).toThrow()
    expect(() => ssisPluginsProbeToolsSchema.parse({ id: 'acme-bq-cli' })).toThrow()
    expect(() => ssisPluginsProbeToolsSchema.parse({ timeoutMs: 99_999 })).toThrow()
    expect(formatShortSha256('abcdef0123456789' + '0'.repeat(44) + '9876')).toBe('abcdef012345…9876')
  })

  it('registers ssisPlugins dialog window kind and preload bridges', () => {
    expect(dialogWindowKinds.ssisPlugins).toBeDefined()
    const frameName = `varia-dialog-ssisPlugins-${crypto.randomUUID()}`
    expect(dialogWindowName.test(frameName)).toBe(true)
    expect(dialogWindowKind(frameName)).toBe('ssisPlugins')

    const preload = readFileSync('src/preload/index.ts', 'utf8')
    for (const channel of [
      'varia:ssis-studio-plugins-list',
      'varia:ssis-studio-plugins-install',
      'varia:ssis-studio-plugins-remove',
      'varia:ssis-studio-plugins-pin',
      'varia:ssis-studio-plugins-probe-tools'
    ]) {
      expect(preload, channel).toContain(channel)
    }
  })

  it('enforces Workspace Trust on install, pin, and probeTools while allowing read-only list in Restricted Mode', async () => {
    let trustedWorkspace = false
    const invokeBackend = vi.fn(async (method: string) => {
      if (method === 'ssisStudio.plugins.list') {
        return { storeRoot: '/home/user/.varia/ssis-plugins', currentOs: 'linux', plugins: [samplePlugin] }
      }
      if (method === 'ssisStudio.plugins.install') {
        return { plugin: samplePlugin }
      }
      if (method === 'ssisStudio.plugins.pin') {
        return { plugin: samplePlugin }
      }
      if (method === 'ssisStudio.plugins.probeTools') {
        return { results: [{ id: samplePlugin.id, version: samplePlugin.version, tools: samplePlugin.externalToolProbes }] }
      }
      if (method === 'ssisStudio.plugins.remove') {
        return { id: samplePlugin.id, version: samplePlugin.version, removed: true }
      }
      throw new Error(`Unexpected method ${method}`)
    })

    const tempDir = mkdtempSync(join(tmpdir(), 'varia-plugin-test-'))
    const archiveFile = join(tempDir, 'acme-bq-cli-1.2.0.varia-ssis-pkg.zip')
    writeFileSync(archiveFile, 'PK\x03\x04mock')
    try {
      const pickArchivePath = vi.fn(async () => archiveFile)
      const service = new SsisPluginsService({
        session: {
          invokeBackend: invokeBackend as never,
          getActiveWorkspaceRoot: () => '/workspaces/etl'
        },
        trust: { isTrusted: async () => trustedWorkspace },
        pickArchivePath
      })

      // Register IPC handlers and verify trusted() sender check + Workspace Trust gate.
      const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>()
      registerSsisStudioPluginsIpc({
        ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never) } },
        trusted: event => (event as unknown) === 'TRUSTED_SENDER',
        plugins: service
      })

      // Untrusted IPC sender is refused on every channel.
      for (const ch of handlers.keys()) {
        const res = await handlers.get(ch)!('UNTRUSTED_SENDER', {}) as { ok: boolean; error?: string }
        expect(res.ok, ch).toBe(false)
        expect(res.error).toContain('Untrusted IPC sender')
      }

      // Read-only list succeeds even when workspace is in Restricted Mode.
      const listUntrusted = await handlers.get('varia:ssis-studio-plugins-list')!('TRUSTED_SENDER', {}) as { ok: boolean; value: SsisPluginsSnapshot }
      expect(listUntrusted.ok).toBe(true)
      expect(listUntrusted.value.workspaceTrusted).toBe(false)
      expect(listUntrusted.value.plugins).toHaveLength(1)

      // Install, pin, and probeTools fail closed in Restricted Mode (without opening file picker or calling backend).
      const installUntrusted = await handlers.get('varia:ssis-studio-plugins-install')!('TRUSTED_SENDER', { pinToWorkspace: true }) as { ok: boolean; code?: string }
      expect(installUntrusted.ok).toBe(false)
      expect(installUntrusted.code).toBe('SSIS_UNTRUSTED_WORKSPACE')
      expect(pickArchivePath).not.toHaveBeenCalled()

      const pinUntrusted = await handlers.get('varia:ssis-studio-plugins-pin')!('TRUSTED_SENDER', { id: 'acme-bq-cli', version: '1.2.0' }) as { ok: boolean; code?: string }
      expect(pinUntrusted.ok).toBe(false)
      expect(pinUntrusted.code).toBe('SSIS_UNTRUSTED_WORKSPACE')

      const probeUntrusted = await handlers.get('varia:ssis-studio-plugins-probe-tools')!('TRUSTED_SENDER', {}) as { ok: boolean; code?: string }
      expect(probeUntrusted.ok).toBe(false)
      expect(probeUntrusted.code).toBe('SSIS_UNTRUSTED_WORKSPACE')

      // Remove in Restricted Mode must NOT pass workspaceRoot or workspaceTrusted:true to backend (never mutates untrusted lockfile).
      const removeUntrusted = await handlers.get('varia:ssis-studio-plugins-remove')!('TRUSTED_SENDER', { id: 'acme-bq-cli', version: '1.2.0' }) as { ok: boolean; value: { removed: boolean } }
      expect(removeUntrusted.ok).toBe(true)
      expect(invokeBackend).toHaveBeenLastCalledWith('ssisStudio.plugins.remove', {
        id: 'acme-bq-cli',
        version: '1.2.0',
        workspaceTrusted: false
      })

      // Once workspace is trusted, install, pin, probeTools, and remove all succeed via Varia.Backend RPC.
      trustedWorkspace = true
      const installTrusted = await handlers.get('varia:ssis-studio-plugins-install')!('TRUSTED_SENDER', { pinToWorkspace: true }) as { ok: boolean; value: { plugin: SsisPluginEntry } }
      expect(installTrusted.ok).toBe(true)
      expect(pickArchivePath).toHaveBeenCalledTimes(1)
      expect(installTrusted.value.plugin.id).toBe('acme-bq-cli')

      const pinTrusted = await handlers.get('varia:ssis-studio-plugins-pin')!('TRUSTED_SENDER', { id: 'acme-bq-cli', version: '1.2.0' }) as { ok: boolean }
      expect(pinTrusted.ok).toBe(true)

      const probeTrusted = await handlers.get('varia:ssis-studio-plugins-probe-tools')!('TRUSTED_SENDER', { id: 'acme-bq-cli', version: '1.2.0' }) as { ok: boolean }
      expect(probeTrusted.ok).toBe(true)

      const removeTrusted = await handlers.get('varia:ssis-studio-plugins-remove')!('TRUSTED_SENDER', { id: 'acme-bq-cli', version: '1.2.0' }) as { ok: boolean; value: { removed: boolean } }
      expect(removeTrusted.ok).toBe(true)
      expect(removeTrusted.value.removed).toBe(true)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('renders PluginManagerModal cleanly in both Trusted and Restricted Mode using zero raw hex/rgb/hsl colors', () => {
    const modalSource = readFileSync('src/renderer/src/ssis-studio/PluginManagerModal.tsx', 'utf8')
    expect(modalSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/)

    const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
    const pluginCssStart = styles.indexOf('/* ── SSIS Cross-Platform Plugins Modal (Phase 8E)')
    expect(pluginCssStart).toBeGreaterThan(-1)
    const pluginCss = styles.slice(pluginCssStart)
    expect(pluginCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/)

    const trustedHtml = renderToStaticMarkup(createElement(PluginManagerModal, {
      snapshot: {
        storeRoot: '/home/user/.varia/ssis-plugins',
        currentOs: 'win32',
        workspaceTrusted: true,
        hasWorkspace: true,
        plugins: [samplePlugin]
      },
      busy: false,
      onRefresh: async () => {},
      onInstall: async () => samplePlugin,
      onPin: async () => samplePlugin,
      onRemove: async () => {},
      onProbeTools: async () => {},
      onClose: () => {}
    }))
    expect(trustedHtml).toContain('Acme BigQuery CLI Task')
    expect(trustedHtml).toContain('Pinned (.varia/plugins.lock.json)')
    expect(trustedHtml).toContain('Pure-IL Verified')
    expect(trustedHtml).toContain('Pure-IL verified')
    expect(trustedHtml).toContain('Available v2.1.12')
    expect(trustedHtml).not.toContain('Restricted Mode — plugin execution')

    const restrictedHtml = renderToStaticMarkup(createElement(PluginManagerModal, {
      snapshot: {
        storeRoot: '/home/user/.varia/ssis-plugins',
        currentOs: 'linux',
        workspaceTrusted: false,
        hasWorkspace: true,
        plugins: [samplePlugin]
      },
      busy: false,
      onRefresh: async () => {},
      onInstall: async () => samplePlugin,
      onPin: async () => samplePlugin,
      onRemove: async () => {},
      onProbeTools: async () => {},
      onTrustWorkspace: () => {},
      onClose: () => {}
    }))
    expect(restrictedHtml).toContain('Restricted Mode — plugin execution')
    expect(restrictedHtml).toContain('Blocked (Restricted Mode)')
    expect(restrictedHtml).toContain('Trust folder')

    // Self-signed plugin renders warn badge without trusting attacker-chosen publisher name;
    // tampered plugin renders Blocked (unverified) tool status.
    const selfSignedTampered: SsisPluginEntry = {
      ...samplePlugin,
      id: 'untrusted-pub',
      signatureStatus: 'selfSigned',
      publisher: 'Spoofed Microsoft Corp',
      integrityStatus: 'tampered',
      externalToolProbes: [
        { name: 'bq', command: 'bq', available: false, status: 'blockedUnverified', error: 'Tampered bundle' }
      ]
    }
    const selfSignedHtml = renderToStaticMarkup(createElement(PluginManagerModal, {
      snapshot: {
        storeRoot: '/home/user/.varia/ssis-plugins',
        currentOs: 'linux',
        workspaceTrusted: true,
        hasWorkspace: true,
        plugins: [selfSignedTampered]
      },
      busy: false,
      onRefresh: async () => {},
      onInstall: async () => samplePlugin,
      onPin: async () => samplePlugin,
      onRemove: async () => {},
      onProbeTools: async () => {},
      onClose: () => {}
    }))
    expect(selfSignedHtml).toContain('Self-signed (unverified key)')
    expect(selfSignedHtml).not.toContain('Spoofed Microsoft Corp')
    expect(selfSignedHtml).toContain('Blocked (unverified)')

    // >6 IL findings displays first 6 plus a "+N more" overflow indicator.
    const manyFindingsPlugin: SsisPluginEntry = {
      ...samplePlugin,
      id: 'many-il-findings',
      ilPortability: {
        ...samplePlugin.ilPortability,
        isCrossPlatformCompatible: false,
        findings: Array.from({ length: 9 }, (_, i) => ({
          kind: 'pinvoke',
          severity: 'blocker',
          symbol: `NativeApi.Call${i + 1}`,
          message: `Blocked P/Invoke call #${i + 1}`
        }))
      }
    }
    const overflowHtml = renderToStaticMarkup(createElement(PluginManagerModal, {
      snapshot: {
        storeRoot: '/home/user/.varia/ssis-plugins',
        currentOs: 'linux',
        workspaceTrusted: true,
        hasWorkspace: true,
        plugins: [manyFindingsPlugin]
      },
      busy: false,
      onRefresh: async () => {},
      onInstall: async () => samplePlugin,
      onPin: async () => samplePlugin,
      onRemove: async () => {},
      onProbeTools: async () => {},
      onClose: () => {}
    }))
    expect(overflowHtml).toContain('NativeApi.Call6')
    expect(overflowHtml).not.toContain('NativeApi.Call7')
    expect(overflowHtml).toContain('+3 more')
  })
})
