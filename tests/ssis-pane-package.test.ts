import { expect, it } from 'vitest'
import { panePackagePlace } from '../src/renderer/src/ssis-studio/properties/pane-package'

const documents = [{ id: 'pkg:sales', packageId: 'sales' }, { id: 'pkg:demo', packageId: 'demo' }, { id: 'script:sales', packageId: 'sales' }, { id: 'overview' }]
const main = (active: string, ids = ['overview', 'pkg:demo']) => ({ id: 'g1', documents: ids, active })
const place = (groups: Parameters<typeof panePackagePlace>[2]['groups'], ownWindow = false, activeGroup = '') => panePackagePlace('sales', documents, { groups, activeGroup }, ownWindow)

it('says where the package a pane describes is', () => {
  expect(place([main('pkg:sales', ['pkg:sales', 'pkg:demo'])])).toBe('front')
  // One of its scripts in front is still that package.
  expect(place([main('script:sales', ['script:sales'])])).toBe('front')
  expect(place([main('pkg:demo', ['pkg:sales', 'pkg:demo'])])).toBe('behind')
  const popout = { id: 'g2', documents: ['pkg:sales'], active: 'pkg:sales', windowId: 'w1', activeInWindow: true }
  // The popout has the focus, but the panes stand beside the main window's documents.
  expect(place([main('pkg:demo'), popout], false, 'g2')).toBe('otherWindow')
  expect(place([main('overview'), popout])).toBe('otherWindow')
  expect(place([main('pkg:sales', ['pkg:sales'])], true)).toBe('behind')
  expect(place([main('pkg:demo'), { ...main('pkg:sales', ['pkg:sales']), id: 'g3' }], false, 'g3')).toBe('front')
  expect(place([])).toBe('behind')
})
