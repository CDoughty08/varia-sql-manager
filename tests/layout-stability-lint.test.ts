import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (...parts: string[]) => readFileSync(join(...parts), 'utf8')

function sliceBetween(source: string, startMarker: string, endMarker: string, label: string): string {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start >= 0 ? start + startMarker.length : 0)
  expect(start, `${label}: missing start marker ${startMarker}`).toBeGreaterThan(-1)
  expect(end, `${label}: missing end marker ${endMarker}`).toBeGreaterThan(start)
  return source.slice(start + startMarker.length, end)
}

describe('layout stability lint (zero-shift feedback invariant)', () => {
  it('mounts no conditional alert or banner JSX between AppTitleBar and .workspace-stack in App.tsx', () => {
    const appSrc = read('src', 'renderer', 'src', 'App.tsx')
    const between = sliceBetween(appSrc, '<AppTitleBar', '<div className="workspace-stack">', 'App.tsx')
    expect(between).not.toMatch(/<BackendBanner|<ThemeNotice|<GlobalErrorBanners|className="[^"]*global-error|role="alert"|role="status"/)
  })

  it('mounts no conditional flow-level banners, errors, or notices above .ssis-designer-body in PackageDesignerTab.tsx', () => {
    const pkgSrc = read('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'PackageDesignerTab.tsx')
    const between = sliceBetween(pkgSrc, '<RunBar', '<div className="ssis-designer-body">', 'PackageDesignerTab.tsx')
    expect(between).not.toMatch(/className="[^"]*(?:ssis-designer-error|ssis-start-notice|ssis-selection-bar)|role="alert"|role="status"/)
    // AttachDebuggerBanner must live inside RunBar's debuggerBanner prop, never as a sibling below RunBar.
    const afterRunBar = sliceBetween(pkgSrc, '<RunBar', '<div className="ssis-designer-body">', 'PackageDesignerTab.tsx')
    expect(afterRunBar).toContain('debuggerBanner=')
    const runBarEnd = afterRunBar.lastIndexOf('/>')
    expect(afterRunBar.slice(runBarEnd + 2)).not.toContain('AttachDebuggerBanner')
  })

  it('mounts no conditional flow-level banners, errors, or notices above .ssis-df-body in DataFlowView.tsx', () => {
    const dfSrc = read('src', 'renderer', 'src', 'ssis-studio', 'canvas', 'DataFlowView.tsx')
    const between = sliceBetween(dfSrc, 'className="ssis-df-bar"', '<div className="ssis-df-body">', 'DataFlowView.tsx')
    // Exclude the explicit user-opened Metadata Refresh form drawer; nothing else above .ssis-df-body may mount alerts/notices.
    const outsideRefreshDrawer = between.replace(/\{refreshOpen && <section className="ssis-df-refresh-drawer"[\s\S]*?<\/section>\}/, '')
    expect(outsideRefreshDrawer).not.toMatch(/className="[^"]*(?:ssis-designer-error|ssis-df-refresh-notice|ssis-selection-bar)|role="alert"|role="status"/)
  })

  it('mounts no flow-level QuerySizeWarning above Monaco in EditorArea.tsx', () => {
    const editorAreaSrc = read('src', 'renderer', 'src', 'editor-groups', 'EditorArea.tsx')
    expect(editorAreaSrc).not.toContain('<QuerySizeWarning')
  })

  it('keeps zero thick left-edge accent stripes on floating feedback chrome in styles.css', () => {
    const css = read('src', 'renderer', 'src', 'styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const selector of ['.toast', '.state-chip-popover', '.ssis-selection-hud', '.ssis-inline-rename-error']) {
      const ruleMatches = [...css.matchAll(new RegExp(`\\${selector}(?:[\\.\\[][^\\{]*)?\\s*\\{([^}]*)\\}`, 'g'))]
      expect(ruleMatches.length, `${selector} rules present`).toBeGreaterThan(0)
      for (const [, body] of ruleMatches) {
        expect(body, `${selector} must not use a thick left accent border`).not.toMatch(/border-left(?:-width)?\s*:\s*(?:[2-9]|\d{2,})px/)
      }
    }
  })
})
