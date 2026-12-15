import { expect, it, vi } from 'vitest'
import { commandIds } from '../src/shared/commands/catalog'
import { contextMenuIds } from '../src/shared/commands/menus'

const reads = vi.hoisted(() => ({ count: 0 }))
vi.mock(import('../src/shared/commands/catalog'), async importOriginal => {
  const catalog = await importOriginal()
  return {
    ...catalog,
    commandDescriptor: (id: Parameters<typeof catalog.commandDescriptor>[0]) => {
      reads.count++
      return catalog.commandDescriptor(id)
    }
  }
})

it('initializes menu membership with at most one catalog pass per context tree plus fixed setup passes', () => {
  expect(reads.count).toBeGreaterThan(0)
  expect(reads.count).toBeLessThanOrEqual(commandIds.length * (contextMenuIds.length + 6))
})
