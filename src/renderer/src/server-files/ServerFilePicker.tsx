import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type UIEvent } from 'react'
import { actionLimits, allFilesType, serverFileTypesLabel } from '../../../shared/actions/catalog.ts'
import { explorerLimits } from '../../../shared/explorer/catalog.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import Icon from '../Icon'
import {
  defaultTags, formatFree, formatModified, formatSize, pickerMessages, pickerRows, pickerScrollTop, pickerStatus, pickerTreeLabel, selectedFolder, type OpenServerFilePicker, type PickerRow, type ServerFilePickerService
} from './ServerFilePickerService'

const defaultRowHeight = 22
const overscan = 8

/** The open server file picker, if any (ServerFilePickerService.pick opens it from a dialog's "…" button). */
export default function ServerFilePicker() {
  const { serverFiles } = useWorkbench()
  const { open } = useServiceSnapshot(serverFiles)
  return open ? <PickerDialog key={open.id} open={open} service={serverFiles} /> : null
}

type ItemRow = Extract<PickerRow, { type: 'item' }>

/**
 * SSMS's Locate Backup File and its siblings: a "Select the file" tree of the server's drives and default folders with
 * Size and Modified columns, then Selected path, Files of type and File name. Enter on a folder expands it and on a file
 * chooses it; a typed path (or a share) goes there on OK. Escape cancels, and focus returns to the "…" button.
 */
function PickerDialog({ open, service }: { open: OpenServerFilePicker; service: ServerFilePickerService }) {
  const id = useId()
  const treeId = `${id}-tree`
  const treeRef = useRef<HTMLDivElement | null>(null)
  const headRef = useRef<HTMLDivElement | null>(null)
  const [view, setView] = useState({ top: 0, height: 360, rowHeight: defaultRowHeight })
  const rows = useMemo(
    () => pickerRows({ separator: open.separator, roots: open.roots, listings: open.listings, expanded: open.expanded, purpose: open.purpose }),
    [open.separator, open.roots, open.listings, open.expanded, open.purpose]
  )
  const items = useMemo(() => rows.flatMap((row, index) => row.type === 'item' ? [{ row, index }] : []), [rows])
  const active = useMemo(() => items.findIndex(item => item.row.path === open.selected), [items, open.selected])
  const rowId = (index: number) => `${id}-row-${index}`
  const busy = !!open.rootsSlow || !!open.refreshingSlow || rows.some(row => (row.type === 'note' && row.tone === 'busy' && row.slow) || (row.type === 'item' && row.listing?.status === 'ready' && row.listing.refreshing === 'slow'))
  const types = serverFileTypesLabel(open.purpose)

  useLayoutEffect(() => {
    const treeEl = treeRef.current
    if (!treeEl) return
    const measure = () => {
      const measuredRow = headRef.current?.offsetHeight || defaultRowHeight
      const measuredHeight = treeEl.clientHeight > measuredRow ? treeEl.clientHeight - measuredRow : 0
      setView(current => {
        const nextHeight = measuredHeight > 0 ? measuredHeight : current.height
        return current.height === nextHeight && current.rowHeight === measuredRow ? current : { ...current, height: nextHeight, rowHeight: measuredRow }
      })
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    observer?.observe(treeEl)
    return () => observer?.disconnect()
  }, [])

  // The folder already brought into view with its contents: the user's own scrolling stands from then on.
  const revealed = useRef<OpenServerFilePicker['reveal']>(undefined)
  useEffect(() => {
    if (active < 0) return
    const { index, row } = items[active], count = rows.length
    const reveal = !!open.reveal && open.reveal !== revealed.current && open.reveal.path === row.path
    // While it lists, there is not yet anything under it to scroll to.
    if (reveal && row.listing?.status !== 'loading') revealed.current = open.reveal
    const element = treeRef.current
    if (element && element.clientHeight > view.rowHeight) {
      const top = element.scrollTop, next = pickerScrollTop(index, { top, height: element.clientHeight - view.rowHeight, rowHeight: view.rowHeight, count }, reveal)
      if (next === top) return
      element.scrollTop = next
      setView(current => current.top === next ? current : { ...current, top: next })
    } else {
      setView(current => {
        const next = pickerScrollTop(index, { ...current, count }, reveal)
        return next === current.top ? current : { ...current, top: next }
      })
    }
  }, [active, items, rows, open.reveal, view.rowHeight])

  const scroll = (event: UIEvent<HTMLDivElement>) => {
    const top = event.currentTarget.scrollTop
    setView(current => current.top === top ? current : { ...current, top })
  }
  const maxTop = Math.max(0, rows.length * view.rowHeight - view.height)
  const effectiveTop = Math.min(view.top, maxTop)
  useEffect(() => {
    if (treeRef.current && treeRef.current.scrollTop > maxTop) treeRef.current.scrollTop = maxTop
    if (view.top > maxTop) setView(current => current.top <= maxTop ? current : { ...current, top: maxTop })
  }, [view.top, maxTop])
  const first = Math.min(rows.length, Math.max(0, Math.floor(effectiveTop / view.rowHeight) - overscan))
  const last = Math.min(rows.length, Math.max(first, Math.ceil((effectiveTop + view.height) / view.rowHeight) + overscan))
  const activeRowIndex = active >= 0 ? items[active].index : -1
  const activeDescendant = activeRowIndex >= first && activeRowIndex < last ? rowId(activeRowIndex) : undefined

  const move = (to: number) => { const item = items[Math.max(0, Math.min(items.length - 1, to))]; if (item) service.select(item.row.path) }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = active >= 0 ? items[active].row : undefined
    switch (event.key) {
      case 'ArrowDown': move(active + 1); break
      case 'ArrowUp': move(active < 0 ? 0 : active - 1); break
      case 'Home': move(0); break
      case 'End': move(items.length - 1); break
      case 'ArrowRight':
        if (!current?.directory) break
        if (!current.expanded) service.toggle(current.path)
        else if (items[active + 1]?.row.level > current.level) move(active + 1)
        break
      case 'ArrowLeft': {
        if (!current) break
        if (current.directory && current.expanded) { service.toggle(current.path); break }
        const parent = items.slice(0, active).reverse().find(item => item.row.level < current.level)
        if (parent) service.select(parent.row.path)
        break
      }
      case 'Enter':
        // Here rather than SubDialog's OK: a folder opens, and a file is chosen.
        if (!current) break
        if (current.directory) service.toggle(current.path)
        else void service.ok()
        break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return <SubDialog title={open.title} className="server-file-picker" initialFocus={treeId} okDisabled={!open.separator || !!open.busy || (!open.fileName && !open.selected && !open.disconnected)}
    onOk={() => { void service.ok() }} onCancel={() => service.cancel()} status={<span className="server-files-status" role="status">{open.refreshingSlow && <><Icon name="loading" spin />{' '}</>}{pickerStatus(open)}</span>}>
    {open.error
      ? <div className="server-files-banner is-error" role="alert"><Icon name="error" /><span title={open.error.message}>{open.error.message}</span></div>
      : <div className="server-files-banner"><Icon name="info" /><span title={pickerMessages.banner(open.server)}>{pickerMessages.banner(open.server)}</span></div>}
    <span className="server-files-label" id={`${id}-label`}>{pickerTreeLabel(open.purpose)}</span>
    {/* Locate Folder lists folders, which have no size or time: only a drive's free space shows. */}
    <div className={open.purpose === 'folder' ? 'server-files-table folders' : 'server-files-table'}>
      <div ref={treeRef} id={treeId} className="server-files-tree" role="tree" aria-labelledby={`${id}-label`} tabIndex={0} aria-busy={busy || undefined}
        aria-activedescendant={activeDescendant} onKeyDown={keyDown} onScroll={scroll}>
        <div ref={headRef} className="server-files-head" aria-hidden="true"><span>Name</span><span className="server-files-size">Size</span>{open.purpose !== 'folder' && <span className="server-files-modified">Modified</span>}</div>
        {!open.roots && <div className="server-files-row server-files-note" role="none">{open.rootsSlow && <Icon name="loading" spin />}<span>{pickerMessages.listing}</span></div>}
        {open.roots && <div role="none" style={{ paddingTop: first * view.rowHeight, paddingBottom: (rows.length - last) * view.rowHeight }}>
          {rows.slice(first, last).map((row, offset) => {
            const index = first + offset
            return row.type === 'note'
              ? <div key={row.key} className={`server-files-row server-files-note ${row.tone}`} role="none"><span className="server-files-name"><span style={{ width: (row.level - 1) * explorerLimits.indent }} className="server-files-indent" />
                {row.tone === 'busy' && row.slow && <Icon name="loading" spin />}<span className="server-files-text">{row.text}</span></span></div>
              : <Item key={row.path} id={rowId(index)} row={row} selected={row.path === open.selected} times={open.purpose !== 'folder'} service={service} />
          })}
        </div>}
      </div>
    </div>
    <div className="property-row"><label htmlFor={`${id}-selected`}>Selected Path</label><input id={`${id}-selected`} readOnly value={selectedFolder(open) ?? ''} spellCheck={false} /></div>
    {types && <div className="property-row"><label htmlFor={`${id}-types`}>Files of Type</label>
      <select id={`${id}-types`} value={open.allFiles ? 'all' : 'purpose'} onChange={event => service.setAllFiles(event.target.value === 'all')}>
        <option value="purpose">{types}</option><option value="all">{allFilesType}</option>
      </select></div>}
    <div className="property-row"><label htmlFor={`${id}-name`}>{open.purpose === 'folder' ? 'Folder Name' : 'File Name'}</label>
      <input id={`${id}-name`} value={open.fileName} maxLength={actionLimits.serverPath} spellCheck={false} autoComplete="off" onChange={event => service.setFileName(event.target.value)} /></div>
  </SubDialog>
}

const Item = memo(function Item({ id, row, selected, times, service }: { id: string; row: ItemRow; selected: boolean; times: boolean; service: ServerFilePickerService }) {
  const loading = row.listing?.status === 'loading'
  const slow = (row.listing?.status === 'loading' && row.listing.slow) || (row.listing?.status === 'ready' && row.listing.refreshing === 'slow')
  const icon = row.root ? (row.root.kind === 'drive' ? 'drive' : 'folder-library') : row.directory ? (row.expanded ? 'folder-opened' : 'folder') : 'file'
  const tags = row.root ? defaultTags(row.root) : []
  const size = row.root?.freeMb !== undefined ? formatFree(row.root.freeMb) : row.entry?.sizeBytes !== undefined ? formatSize(row.entry.sizeBytes) : ''
  const modified = row.entry?.modified ? formatModified(row.entry.modified) : ''
  const description = [...tags, size, modified && `modified ${modified}`].filter(Boolean).join(', ')
  return <div id={id} className="server-files-row" role="treeitem" aria-level={row.level} aria-selected={selected} aria-expanded={row.directory ? row.expanded : undefined}
    aria-busy={slow || undefined} aria-label={row.name} aria-description={description || undefined} data-path={row.path} title={row.label === row.name ? undefined : row.path}
    onClick={() => service.select(row.path)} onDoubleClick={() => { if (row.directory) service.toggle(row.path); else void service.ok() }}>
    <span className="server-files-name">
      <span style={{ width: (row.level - 1) * explorerLimits.indent }} className="server-files-indent" />
      <span className="server-files-twisty" onClick={event => { if (!row.directory) return; event.stopPropagation(); service.select(row.path); service.toggle(row.path) }}>
        {row.directory && (slow ? <Icon name="loading" spin /> : <Icon name={row.expanded && !loading ? 'chevron-down' : 'chevron-right'} />)}
      </span>
      <Icon name={icon} />
      <bdi className="server-files-text">{row.label}</bdi>
      {tags.map(tag => <span key={tag} className="server-files-tag">{tag}</span>)}
    </span>
    <span className="server-files-size">{size}</span>
    {times && <span className="server-files-modified">{modified}</span>}
  </div>
})
