import type { SettingDef } from './types'

/**
 * Environment pages. Later environment settings (documents, AutoRecover, the status bar) get area files of their own.
 */
export const environmentSettings = [
  {
    key: 'environment.fonts.editorFontSize', page: 'environment.fontsAndColors', group: 'Text Editor', label: 'Size', type: 'integer', min: 8, max: 72, default: 13, unit: 'px',
    // SSMS 21 and 22 run on the Visual Studio 2022 shell, whose editor default could not be verified from Microsoft's docs.
    ssmsDefault: '10 pt Consolas (SSMS 18–20; SSMS 22 not verified)', keywords: ['font', 'zoom', 'text size'],
    description: 'The query editor\'s font size, in CSS pixels.'
  },
  {
    key: 'environment.reduceMotionWithSystem', page: 'environment.general', label: 'Reduce motion when the system asks', type: 'boolean', default: false, varia: true,
    keywords: ['motion', 'animation', 'reduced motion', 'accessibility', 'spinner', 'transition', 'prefers-reduced-motion'],
    description: 'Follows the operating system\'s reduced-motion preference: while the system asks for reduced motion, menus, dialogs and hover fills appear at once, and spinners and the live dot stop. Off, every animation plays whatever the system asks.'
  },
  {
    key: 'environment.layout.panelTabs', page: 'environment.general', label: 'Show panel tabs', type: 'boolean', default: false, varia: true, hidden: true,
    keywords: ['panel', 'tab', 'dock', 'header', 'drag'],
    description: 'Window › Panel Tabs: a panel that is alone in its dock group shows its tab, which can be dragged to dock the panel elsewhere. Without it such a panel shows no tab and moves through its ⋯ menu. Panels that share a group always show their tabs.'
  },
  {
    key: 'environment.statusBar.memoryNerdMetrics', page: 'environment.general', label: 'Show nerd metrics in the Memory panel', type: 'boolean', default: false, varia: true, hidden: true,
    keywords: ['memory', 'status bar', 'compression', 'heap', 'nerd'],
    description: 'Whether the status bar\'s Memory panel opens its Nerd metrics section: what results hold as read and in memory, the largest results, the page codec\'s counters, the managed heap and what the Search Objects index holds. The section\'s heading opens and closes it, and Varia remembers the choice.'
  }
] as const satisfies readonly SettingDef[]
