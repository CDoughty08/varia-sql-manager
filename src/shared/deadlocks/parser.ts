import {
  deadlockLimits,
  type DeadlockEdge,
  type DeadlockFrame,
  type DeadlockGraph,
  type DeadlockProcess,
  type DeadlockResource,
  type DeadlockResourceKind
} from './schema.ts'

export type DeadlockParseResult =
  | { readonly ok: true; readonly graph: DeadlockGraph; readonly deadlockCount?: number; readonly deadlockIndex?: number }
  | { readonly ok: false; readonly error: string }

interface XmlElement {
  readonly name: string
  readonly attrs: Record<string, string>
  readonly children: XmlElement[]
  text: string
}

const dtdPattern = /<!\s*(?:DOCTYPE|ENTITY)\b/i

/** Quickly identifies a deadlock graph XML document from its root tag (used for .xml sniffing). */
export function isDeadlockXml(text: string): boolean {
  if (!text || text.length > deadlockLimits.xmlChars) return false
  if (dtdPattern.test(text)) return false
  const space = /[ \t\r\n]*/y
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0
  while (true) {
    space.lastIndex = at
    space.test(text)
    at = space.lastIndex
    const end = text.startsWith('<!--', at) ? '-->' : text.startsWith('<?', at) ? '?>' : undefined
    if (!end) break
    const next = text.indexOf(end, at + 2)
    if (next < 0) return false
    at = next + end.length
  }
  return /^<(?:deadlock-list|deadlock)(?=[\s/>])/i.test(text.slice(at, at + 32))
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|(lt|gt|amp|quot|apos));/g, (match, hex, dec, named) => {
    if (named === 'lt') return '<'
    if (named === 'gt') return '>'
    if (named === 'amp') return '&'
    if (named === 'quot') return '"'
    if (named === 'apos') return '\''
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match
    return String.fromCodePoint(code)
  })
}

function boundText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max - 1) + '…'
}

function parseIntOpt(value: string | undefined, min = -2_147_483_648, max = 2_147_483_647): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!/^-?\d+$/.test(trimmed)) return undefined
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined
}

interface XmlSpan {
  readonly start: number
  end: number
}

interface DeadlockListMeta {
  readonly spans: XmlSpan[]
  materializedIndex?: number
}

type SafeXmlParseResult =
  | {
    readonly ok: true
    readonly root: XmlElement
    readonly deadlockLists?: ReadonlyMap<XmlElement, DeadlockListMeta>
  }
  | { readonly ok: false; readonly error: string }

function skipXmlTagAttributes(xml: string, start: number): { ok: true; pos: number; selfClosing: boolean } | { ok: false; error: string } {
  const len = xml.length
  let pos = start
  while (pos < len) {
    while (pos < len && /\s/.test(xml[pos])) pos++
    if (pos >= len) return { ok: false, error: 'Unexpected end of XML inside opening tag.' }
    if (xml[pos] === '>') return { ok: true, pos: pos + 1, selfClosing: false }
    if (xml[pos] === '/' && xml[pos + 1] === '>') return { ok: true, pos: pos + 2, selfClosing: true }
    const attrStart = pos
    while (pos < len && !/[\s=/>]/.test(xml[pos])) pos++
    if (pos === attrStart) return { ok: false, error: 'Malformed XML attribute.' }
    while (pos < len && /\s/.test(xml[pos])) pos++
    if (xml[pos] !== '=') return { ok: false, error: `Expected '=' after attribute ${xml.slice(attrStart, pos)}.` }
    pos++
    while (pos < len && /\s/.test(xml[pos])) pos++
    const quote = xml[pos]
    if (quote !== '"' && quote !== '\'') return { ok: false, error: `Expected quoted value for attribute ${xml.slice(attrStart, pos)}.` }
    pos++
    const valEnd = xml.indexOf(quote, pos)
    if (valEnd < 0) return { ok: false, error: 'Unterminated attribute value.' }
    pos = valEnd + 1
  }
  return { ok: false, error: 'Unexpected end of XML inside opening tag.' }
}

/**
 * Safe, bounded, XXE-hardened XML parser for SQL Server deadlock graphs.
 * Prohibits DOCTYPE/ENTITY declarations, never resolves external resources, enforces
 * character/depth/element caps, and expands only the 5 standard XML predefined/numeric entities.
 * When `targetDeadlockIndex` is set and a `<deadlock-list>` is encountered, skips non-selected
 * `<deadlock>` siblings without allocating elements or charging them against the 20,000-element cap
 * (still validating DTD/XXE prohibition, tag balance, and nesting depth across the entire document).
 */
function parseSafeXml(xml: string, targetDeadlockIndex?: number): SafeXmlParseResult {
  if (xml.length === 0) return { ok: false, error: 'The deadlock XML is empty.' }
  if (xml.length > deadlockLimits.xmlChars) {
    return { ok: false, error: `Deadlock XML exceeds the ${deadlockLimits.xmlChars.toLocaleString('en-US')}-character limit.` }
  }
  if (dtdPattern.test(xml)) {
    return { ok: false, error: 'XML DOCTYPE and entity declarations are prohibited in deadlock graphs.' }
  }

  let pos = xml.charCodeAt(0) === 0xfeff ? 1 : 0
  const len = xml.length
  const depthStack: string[] = []
  const elemStack: XmlElement[] = []
  let root: XmlElement | undefined
  let elementCount = 0
  let skipDepth = -1
  let activeSkipSpan: XmlSpan | undefined
  const deadlockLists = new Map<XmlElement, DeadlockListMeta>()

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt < 0) {
      if (skipDepth < 0 && elemStack.length > 0) {
        const chunk = xml.slice(pos)
        if (chunk.trim()) elemStack[elemStack.length - 1].text += decodeXmlEntities(chunk)
      }
      break
    }
    if (lt > pos && skipDepth < 0 && elemStack.length > 0) {
      const chunk = xml.slice(pos, lt)
      if (chunk) elemStack[elemStack.length - 1].text += decodeXmlEntities(chunk)
    }
    pos = lt
    if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4)
      if (end < 0) return { ok: false, error: 'Unterminated XML comment.' }
      pos = end + 3
      continue
    }
    if (xml.startsWith('<?', pos)) {
      const end = xml.indexOf('?>', pos + 2)
      if (end < 0) return { ok: false, error: 'Unterminated XML processing instruction.' }
      pos = end + 2
      continue
    }
    if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9)
      if (end < 0) return { ok: false, error: 'Unterminated CDATA section.' }
      if (skipDepth < 0 && elemStack.length > 0) elemStack[elemStack.length - 1].text += xml.slice(pos + 9, end)
      pos = end + 3
      continue
    }
    if (xml.startsWith('<!', pos)) {
      return { ok: false, error: 'XML DOCTYPE and markup declarations are prohibited in deadlock graphs.' }
    }
    if (xml.startsWith('</', pos)) {
      const gt = xml.indexOf('>', pos + 2)
      if (gt < 0) return { ok: false, error: 'Malformed closing XML tag.' }
      const closeName = xml.slice(pos + 2, gt).trim()
      const expected = depthStack.pop()
      if (!expected || expected !== closeName) {
        return { ok: false, error: `Mismatched XML closing tag </${closeName}>.` }
      }
      pos = gt + 1
      if (skipDepth >= 0) {
        if (depthStack.length < skipDepth) {
          if (activeSkipSpan) activeSkipSpan.end = pos
          activeSkipSpan = undefined
          skipDepth = -1
        }
      } else {
        elemStack.pop()
      }
      continue
    }

    // Opening or self-closing tag
    const tagStart = pos
    pos++ // skip '<'
    const nameStart = pos
    while (pos < len && !/[\s/>]/.test(xml[pos])) pos++
    const tagName = xml.slice(nameStart, pos)
    if (!tagName || !/^[A-Za-z_][\w.:-]*$/.test(tagName)) {
      return { ok: false, error: 'Malformed XML element name.' }
    }
    if (depthStack.length >= deadlockLimits.maxDepth) {
      return { ok: false, error: `Deadlock XML exceeds the ${deadlockLimits.maxDepth}-level nesting depth limit.` }
    }

    if (skipDepth >= 0) {
      const skipped = skipXmlTagAttributes(xml, pos)
      if (!skipped.ok) return skipped
      pos = skipped.pos
      if (!skipped.selfClosing) depthStack.push(tagName)
      continue
    }

    const parentElem = elemStack.length > 0 ? elemStack[elemStack.length - 1] : undefined
    const parentListMeta = targetDeadlockIndex !== undefined && parentElem ? deadlockLists.get(parentElem) : undefined
    if (parentListMeta !== undefined && localName(tagName) === 'deadlock') {
      const siblingIndex = parentListMeta.spans.length
      if (siblingIndex !== targetDeadlockIndex) {
        const skipped = skipXmlTagAttributes(xml, pos)
        if (!skipped.ok) return skipped
        pos = skipped.pos
        if (skipped.selfClosing) {
          parentListMeta.spans.push({ start: tagStart, end: pos })
        } else {
          depthStack.push(tagName)
          skipDepth = depthStack.length
          const span: XmlSpan = { start: tagStart, end: -1 }
          parentListMeta.spans.push(span)
          activeSkipSpan = span
        }
        continue
      }
      parentListMeta.spans.push({ start: tagStart, end: -1 })
      parentListMeta.materializedIndex = siblingIndex
    }

    if (++elementCount > deadlockLimits.maxElements) {
      return { ok: false, error: `Deadlock XML exceeds the ${deadlockLimits.maxElements.toLocaleString('en-US')}-element limit.` }
    }

    const attrs: Record<string, string> = Object.create(null)
    let selfClosing = false
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos])) pos++
      if (pos >= len) return { ok: false, error: 'Unexpected end of XML inside opening tag.' }
      if (xml[pos] === '>') { pos++; break }
      if (xml[pos] === '/' && xml[pos + 1] === '>') { selfClosing = true; pos += 2; break }
      const attrStart = pos
      while (pos < len && !/[\s=/>]/.test(xml[pos])) pos++
      const attrName = xml.slice(attrStart, pos)
      if (!attrName) return { ok: false, error: 'Malformed XML attribute.' }
      while (pos < len && /\s/.test(xml[pos])) pos++
      if (xml[pos] !== '=') return { ok: false, error: `Expected '=' after attribute ${attrName}.` }
      pos++
      while (pos < len && /\s/.test(xml[pos])) pos++
      const quote = xml[pos]
      if (quote !== '"' && quote !== '\'') return { ok: false, error: `Expected quoted value for attribute ${attrName}.` }
      pos++
      const valStart = pos
      const valEnd = xml.indexOf(quote, valStart)
      if (valEnd < 0) return { ok: false, error: `Unterminated attribute value for ${attrName}.` }
      if (!(attrName in attrs)) attrs[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd))
      pos = valEnd + 1
    }

    const elem: XmlElement = { name: tagName, attrs, children: [], text: '' }
    if (depthStack.length === 0) {
      if (root) return { ok: false, error: 'Multiple root elements in deadlock XML.' }
      root = elem
    } else {
      elemStack[elemStack.length - 1].children.push(elem)
    }
    if (!selfClosing) {
      depthStack.push(tagName)
      elemStack.push(elem)
      if (targetDeadlockIndex !== undefined && localName(tagName) === 'deadlock-list') {
        deadlockLists.set(elem, { spans: [] })
      }
    }
  }

  if (depthStack.length > 0) return { ok: false, error: `Unclosed XML element <${depthStack[depthStack.length - 1]}>.` }
  if (!root) return { ok: false, error: 'No XML root element found.' }
  return {
    ok: true,
    root,
    ...(deadlockLists.size > 0 ? { deadlockLists } : {})
  }
}

function localName(name: string): string {
  const colon = name.indexOf(':')
  return (colon >= 0 ? name.slice(colon + 1) : name).toLowerCase()
}

type DeadlockLocateResult =
  | { readonly kind: 'element'; readonly deadlock: XmlElement; readonly deadlockCount: number; readonly selectedIndex: number }
  | { readonly kind: 'span'; readonly span: XmlSpan; readonly deadlockCount: number; readonly selectedIndex: number }
  | { readonly kind: 'xml'; readonly xml: string }

function findDeadlockRoot(
  root: XmlElement,
  allowUnwrap: boolean,
  requestedIndex: number,
  parsed: Extract<SafeXmlParseResult, { ok: true }>
): DeadlockLocateResult | undefined {
  const name = localName(root.name)
  if (name === 'deadlock') return { kind: 'element', deadlock: root, deadlockCount: 1, selectedIndex: 0 }
  if (name === 'deadlock-list') {
    const meta = parsed.deadlockLists?.get(root)
    if (meta && meta.spans.length > 0) {
      const total = meta.spans.length
      if (meta.materializedIndex !== undefined) {
        const chosen = root.children.find(child => localName(child.name) === 'deadlock')
        if (chosen) return { kind: 'element', deadlock: chosen, deadlockCount: total, selectedIndex: meta.materializedIndex }
      }
      const clamped = Math.max(0, Math.min(requestedIndex, total - 1))
      return { kind: 'span', span: meta.spans[clamped], deadlockCount: total, selectedIndex: clamped }
    }
    const deadlocks = root.children.filter(child => localName(child.name) === 'deadlock')
    if (deadlocks.length === 0) return undefined
    const clamped = Math.max(0, Math.min(requestedIndex, deadlocks.length - 1))
    return { kind: 'element', deadlock: deadlocks[clamped], deadlockCount: deadlocks.length, selectedIndex: clamped }
  }
  // XE xml_deadlock_report event wrapper: <event name="xml_deadlock_report"><data name="xml_report"><value><deadlock>...
  if (allowUnwrap && name === 'event') {
    for (const data of root.children) {
      if (localName(data.name) !== 'data') continue
      const dataName = data.attrs.name?.trim().toLowerCase()
      if (dataName && dataName !== 'xml_report') continue
      const val = data.children.find(c => localName(c.name) === 'value')
      if (!val) continue
      const nested = val.children.find(c => localName(c.name) === 'deadlock' || localName(c.name) === 'deadlock-list')
      if (nested) return findDeadlockRoot(nested, false, requestedIndex, parsed)
      const trimmed = val.text.trim()
      if (trimmed.startsWith('<') && /<deadlock(?:-list)?(?=[\s/>])/i.test(trimmed)) return { kind: 'xml', xml: trimmed }
    }
  }
  return undefined
}

function classifyResourceKind(rawKind: string): DeadlockResourceKind {
  const k = rawKind.toLowerCase()
  if (k === 'keylock') return 'keylock'
  if (k === 'pagelock') return 'pagelock'
  if (k === 'objectlock') return 'objectlock'
  if (k === 'hoblock' || k === 'hobtlock') return 'hoblock'
  if (k === 'ridlock') return 'ridlock'
  if (k === 'exchangeevent' || k === 'exchangelock') return 'exchangelock'
  if (k === 'metadatalock') return 'metadatalock'
  if (k === 'applicationlock') return 'applicationlock'
  if (k === 'threadpool') return 'threadpool'
  return 'other'
}

export function resourceKindLabel(kind: DeadlockResourceKind, rawKind?: string): string {
  switch (kind) {
    case 'keylock': return 'Key Lock'
    case 'pagelock': return 'Page Lock'
    case 'objectlock': return 'Object Lock'
    case 'hoblock': return 'HoBT Lock'
    case 'ridlock': return 'RID Lock'
    case 'exchangelock': return 'Exchange'
    case 'metadatalock': return 'Metadata Lock'
    case 'applicationlock': return 'App Lock'
    case 'threadpool': return 'Threadpool'
    default: return rawKind || 'Lock Resource'
  }
}

function buildResourceDisplay(kind: DeadlockResourceKind, rawKind: string, attrs: Record<string, string>): { displayName: string; detail?: string } {
  const objectName = boundText(attrs.objectname, deadlockLimits.maxTextFieldChars)
  const indexName = boundText(attrs.indexname, deadlockLimits.maxTextFieldChars)
  const hobtId = boundText(attrs.hobtid, 64)
  const fileId = boundText(attrs.fileid, 32)
  const pageId = boundText(attrs.pageid, 32)
  const subresource = boundText(attrs.subresource, 128)
  const dbId = attrs.dbid
  const nodeId = boundText(attrs.nodeId ?? attrs.nodeid, 64)

  let displayName = objectName || ''
  if (displayName && indexName) displayName = `${displayName} (${indexName})`
  else if (!displayName && indexName) displayName = indexName
  else if (!displayName && kind === 'exchangelock') displayName = nodeId ? `Exchange Node ${nodeId}` : 'Parallel Exchange'
  else if (!displayName && fileId && pageId) displayName = `Page ${fileId}:${pageId}`
  else if (!displayName && hobtId) displayName = `HoBT ${hobtId}`
  else if (!displayName && subresource) displayName = subresource
  else if (!displayName) displayName = resourceKindLabel(kind, rawKind)

  const parts: string[] = [resourceKindLabel(kind, rawKind)]
  if (fileId && pageId) parts.push(`Page ${fileId}:${pageId}`)
  else if (hobtId) parts.push(`HoBT ${hobtId}`)
  if (subresource) parts.push(subresource)
  if (dbId) parts.push(`DB ${dbId}`)
  return {
    displayName: boundText(displayName, deadlockLimits.maxTextFieldChars) ?? 'Resource',
    detail: boundText(parts.join(' · '), deadlockLimits.maxTextFieldChars)
  }
}

/** Parses SQL Server deadlock XML (.xdl, `<deadlock-list>`, `<deadlock>`, or XE `xml_deadlock_report`).
 *  When `<deadlock-list>` contains multiple `<deadlock>` elements, parses the one at `deadlockIndex` (default 0)
 *  and adds a notice reporting the total count. */
export function parseDeadlockXml(xml: string, deadlockIndex = 0): DeadlockParseResult {
  return parseDeadlockXmlInternal(xml, true, deadlockIndex)
}

function parseDeadlockXmlInternal(xml: string, allowUnwrap: boolean, requestedIndex: number): DeadlockParseResult {
  const normalizedIndex = Math.max(0, Math.trunc(requestedIndex) || 0)
  const parsed = parseSafeXml(xml, normalizedIndex)
  if (!parsed.ok) return parsed

  const located = findDeadlockRoot(parsed.root, allowUnwrap, normalizedIndex, parsed)
  if (!located) {
    return { ok: false, error: 'XML does not contain a <deadlock> or <deadlock-list> element.' }
  }
  if (located.kind === 'xml') {
    return parseDeadlockXmlInternal(located.xml, false, normalizedIndex)
  }

  let deadlock: XmlElement
  if (located.kind === 'span') {
    const sub = parseSafeXml(xml.slice(located.span.start, located.span.end))
    if (!sub.ok) return sub
    deadlock = sub.root
  } else {
    deadlock = located.deadlock
  }

  const deadlockCount = located.deadlockCount
  const selectedIndex = located.selectedIndex
  const notices: string[] = []
  let truncated = false
  const addInfoNotice = (msg: string) => {
    if (notices.length < deadlockLimits.maxNotices && !notices.includes(msg)) notices.push(msg)
  }
  const addNotice = (msg: string) => {
    truncated = true
    addInfoNotice(msg)
  }
  if (deadlockCount > 1) {
    addInfoNotice(selectedIndex === 0
      ? `This file contains ${deadlockCount} deadlocks; showing the first (1 of ${deadlockCount}).`
      : `This file contains ${deadlockCount} deadlocks; showing ${selectedIndex + 1} of ${deadlockCount}.`)
  }

  const victimSet = new Set<string>()
  if (deadlock.attrs.victim) {
    const v = boundText(deadlock.attrs.victim, deadlockLimits.maxIdChars)
    if (v) victimSet.add(v)
  }
  for (const child of deadlock.children) {
    if (localName(child.name) === 'victim-list') {
      for (const vp of child.children) {
        if (localName(vp.name) === 'victimprocess' && vp.attrs.id) {
          const v = boundText(vp.attrs.id, deadlockLimits.maxIdChars)
          if (v && victimSet.size < deadlockLimits.maxProcesses) victimSet.add(v)
        }
      }
    }
  }

  const processes: DeadlockProcess[] = []
  const processList = deadlock.children.find(c => localName(c.name) === 'process-list')
  if (processList) {
    for (const proc of processList.children) {
      if (localName(proc.name) !== 'process') continue
      if (processes.length >= deadlockLimits.maxProcesses) {
        addNotice(`Process list capped at ${deadlockLimits.maxProcesses} processes.`)
        break
      }
      const id = boundText(proc.attrs.id, deadlockLimits.maxIdChars) ?? `process-${processes.length + 1}`
      const frames: DeadlockFrame[] = []
      let inputBuffer: string | undefined

      for (const sub of proc.children) {
        const subName = localName(sub.name)
        if (subName === 'executionstack') {
          for (const frame of sub.children) {
            if (localName(frame.name) !== 'frame') continue
            if (frames.length >= deadlockLimits.maxFrames) {
              addNotice(`Execution stack capped at ${deadlockLimits.maxFrames} frames for ${id}.`)
              break
            }
            const line = parseIntOpt(frame.attrs.line, 0, 2_147_483_647)
            const stmtStart = parseIntOpt(frame.attrs.stmtstart, -1, 2_147_483_647)
            const stmtEnd = parseIntOpt(frame.attrs.stmtend, -1, 2_147_483_647)
            const f: DeadlockFrame = {
              ...(boundText(frame.attrs.procname, deadlockLimits.maxTextFieldChars) ? { procName: boundText(frame.attrs.procname, deadlockLimits.maxTextFieldChars) } : {}),
              ...(line !== undefined ? { line } : {}),
              ...(stmtStart !== undefined ? { stmtStart } : {}),
              ...(stmtEnd !== undefined ? { stmtEnd } : {}),
              ...(boundText(frame.attrs.sqlhandle, deadlockLimits.maxTextFieldChars) ? { sqlHandle: boundText(frame.attrs.sqlhandle, deadlockLimits.maxTextFieldChars) } : {}),
              ...(boundText(frame.text, deadlockLimits.maxFrameTextChars) ? { text: boundText(frame.text, deadlockLimits.maxFrameTextChars) } : {})
            }
            frames.push(f)
          }
        } else if (subName === 'inputbuf') {
          inputBuffer = boundText(sub.text, deadlockLimits.maxInputBufferChars)
        }
      }

      const spid = parseIntOpt(proc.attrs.spid, -32_768, 32_767)
      const ecid = parseIntOpt(proc.attrs.ecid, 0, 2_147_483_647)
      const taskPriority = parseIntOpt(proc.attrs.taskpriority, -1000, 1000)
      const logUsed = parseIntOpt(proc.attrs.logused, 0, Number.MAX_SAFE_INTEGER)
      const waitTimeMs = parseIntOpt(proc.attrs.waittime, 0, Number.MAX_SAFE_INTEGER)
      const priority = parseIntOpt(proc.attrs.priority, -1000, 1000)
      const tranCount = parseIntOpt(proc.attrs.trancount, 0, 2_147_483_647)
      const hostPid = parseIntOpt(proc.attrs.hostpid, -2_147_483_648, 2_147_483_647)
      const currentDb = parseIntOpt(proc.attrs.currentdb, 0, 2_147_483_647)

      processes.push({
        id,
        ...(spid !== undefined ? { spid } : {}),
        ...(ecid !== undefined ? { ecid } : {}),
        isVictim: victimSet.has(id),
        ...(taskPriority !== undefined ? { taskPriority } : {}),
        ...(logUsed !== undefined ? { logUsed } : {}),
        ...(boundText(proc.attrs.waitresource, deadlockLimits.maxTextFieldChars) ? { waitResource: boundText(proc.attrs.waitresource, deadlockLimits.maxTextFieldChars) } : {}),
        ...(waitTimeMs !== undefined ? { waitTimeMs } : {}),
        ...(boundText(proc.attrs.ownerId ?? proc.attrs.ownerid, deadlockLimits.maxTextFieldChars) ? { ownerId: boundText(proc.attrs.ownerId ?? proc.attrs.ownerid, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.transactionname, deadlockLimits.maxTextFieldChars) ? { transactionName: boundText(proc.attrs.transactionname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.lasttranstarted, deadlockLimits.maxTextFieldChars) ? { lastTranStarted: boundText(proc.attrs.lasttranstarted, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.XDES ?? proc.attrs.xdes, deadlockLimits.maxTextFieldChars) ? { xdes: boundText(proc.attrs.XDES ?? proc.attrs.xdes, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.lockMode ?? proc.attrs.lockmode, deadlockLimits.maxTextFieldChars) ? { lockMode: boundText(proc.attrs.lockMode ?? proc.attrs.lockmode, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.status, deadlockLimits.maxTextFieldChars) ? { status: boundText(proc.attrs.status, deadlockLimits.maxTextFieldChars) } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(tranCount !== undefined ? { tranCount } : {}),
        ...(boundText(proc.attrs.clientapp, deadlockLimits.maxTextFieldChars) ? { clientApp: boundText(proc.attrs.clientapp, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.hostname, deadlockLimits.maxTextFieldChars) ? { hostName: boundText(proc.attrs.hostname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(hostPid !== undefined ? { hostPid } : {}),
        ...(boundText(proc.attrs.loginname, deadlockLimits.maxTextFieldChars) ? { loginName: boundText(proc.attrs.loginname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.isolationlevel, deadlockLimits.maxTextFieldChars) ? { isolationLevel: boundText(proc.attrs.isolationlevel, deadlockLimits.maxTextFieldChars) } : {}),
        ...(currentDb !== undefined ? { currentDb } : {}),
        ...(boundText(proc.attrs.currentdbname, deadlockLimits.maxTextFieldChars) ? { currentDbName: boundText(proc.attrs.currentdbname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.lastbatchstarted, deadlockLimits.maxTextFieldChars) ? { lastBatchStarted: boundText(proc.attrs.lastbatchstarted, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(proc.attrs.lastbatchcompleted, deadlockLimits.maxTextFieldChars) ? { lastBatchCompleted: boundText(proc.attrs.lastbatchcompleted, deadlockLimits.maxTextFieldChars) } : {}),
        ...(inputBuffer ? { inputBuffer } : {}),
        frames
      })
    }
  }

  const resources: DeadlockResource[] = []
  const edges: DeadlockEdge[] = []
  const resourceList = deadlock.children.find(c => localName(c.name) === 'resource-list')
  if (resourceList) {
    for (const res of resourceList.children) {
      if (resources.length >= deadlockLimits.maxResources) {
        addNotice(`Resource list capped at ${deadlockLimits.maxResources} resources.`)
        break
      }
      const resId = `res-${resources.length}`
      const rawKind = boundText(res.name, 128) ?? 'resource'
      const kind = classifyResourceKind(rawKind)
      const { displayName, detail } = buildResourceDisplay(kind, rawKind, res.attrs)
      const dbId = parseIntOpt(res.attrs.dbid, 0, 2_147_483_647)

      resources.push({
        id: resId,
        kind,
        rawKind,
        displayName,
        ...(detail ? { detail } : {}),
        ...(boundText(res.attrs.objectname, deadlockLimits.maxTextFieldChars) ? { objectName: boundText(res.attrs.objectname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(boundText(res.attrs.indexname, deadlockLimits.maxTextFieldChars) ? { indexName: boundText(res.attrs.indexname, deadlockLimits.maxTextFieldChars) } : {}),
        ...(dbId !== undefined ? { dbId } : {}),
        ...(boundText(res.attrs.hobtid, 64) ? { hobtId: boundText(res.attrs.hobtid, 64) } : {}),
        ...(boundText(res.attrs.associatedObjectId ?? res.attrs.associatedobjectid, 64) ? { associatedObjectId: boundText(res.attrs.associatedObjectId ?? res.attrs.associatedobjectid, 64) } : {}),
        ...(boundText(res.attrs.fileid, 32) ? { fileId: boundText(res.attrs.fileid, 32) } : {}),
        ...(boundText(res.attrs.pageid, 32) ? { pageId: boundText(res.attrs.pageid, 32) } : {}),
        ...(boundText(res.attrs.subresource, 128) ? { subresource: boundText(res.attrs.subresource, 128) } : {}),
        ...(boundText(res.attrs.lockPartition ?? res.attrs.lockpartition, 64) ? { lockPartition: boundText(res.attrs.lockPartition ?? res.attrs.lockpartition, 64) } : {}),
        ...(boundText(res.attrs.mode, 32) ? { mode: boundText(res.attrs.mode, 32) } : {})
      })

      for (const group of res.children) {
        const groupName = localName(group.name)
        if (groupName === 'owner-list') {
          for (const owner of group.children) {
            if (localName(owner.name) !== 'owner') continue
            const processId = boundText(owner.attrs.id, deadlockLimits.maxIdChars)
            if (!processId) continue
            if (edges.length >= deadlockLimits.maxEdges) {
              addNotice(`Lock edge list capped at ${deadlockLimits.maxEdges} edges.`)
              break
            }
            edges.push({
              id: `edge-${edges.length}`,
              kind: 'owner',
              processId,
              resourceId: resId,
              mode: boundText(owner.attrs.mode, 32) ?? boundText(res.attrs.mode, 32) ?? '?',
              ...(boundText(owner.attrs.requestType ?? owner.attrs.requesttype, 32) ? { requestType: boundText(owner.attrs.requestType ?? owner.attrs.requesttype, 32) } : {})
            })
          }
        } else if (groupName === 'waiter-list') {
          for (const waiter of group.children) {
            if (localName(waiter.name) !== 'waiter') continue
            const processId = boundText(waiter.attrs.id, deadlockLimits.maxIdChars)
            if (!processId) continue
            if (edges.length >= deadlockLimits.maxEdges) {
              addNotice(`Lock edge list capped at ${deadlockLimits.maxEdges} edges.`)
              break
            }
            edges.push({
              id: `edge-${edges.length}`,
              kind: 'waiter',
              processId,
              resourceId: resId,
              mode: boundText(waiter.attrs.mode, 32) ?? '?',
              ...(boundText(waiter.attrs.requestType ?? waiter.attrs.requesttype, 32) ? { requestType: boundText(waiter.attrs.requestType ?? waiter.attrs.requesttype, 32) } : {})
            })
          }
        }
      }
    }
  }

  return {
    ok: true,
    graph: {
      victimIds: [...victimSet],
      processes,
      resources,
      edges,
      notices,
      ...(truncated ? { truncated: true } : {})
    },
    deadlockCount,
    deadlockIndex: selectedIndex
  }
}

export type LabeledProcess = DeadlockProcess & { readonly title: string }

/** Keep graph order and process IDs intact. A parallel query has one session but multiple execution contexts. */
export function labelProcesses(processes: readonly DeadlockProcess[]): readonly LabeledProcess[] {
  const counts = new Map<number, number>()
  for (const { spid } of processes) {
    if (spid !== undefined) counts.set(spid, (counts.get(spid) ?? 0) + 1)
  }
  return processes.map(process => {
    const { spid, ecid, id } = process
    let title = id
    if (spid !== undefined) {
      title = `SPID ${spid}`
      if (counts.get(spid)! > 1) title += ecid === undefined ? ` (${id})` : ` (ECID ${ecid})`
    }
    return { ...process, title }
  })
}

/** Concise one-line summary for list rows or tooltips. */
export function summarizeDeadlockGraph(graph: DeadlockGraph): string {
  const processes = labelProcesses(graph.processes)
  const victims = processes.filter(p => p.isVictim)
  const survivors = processes.filter(p => !p.isVictim)
  const spidOf = (p: LabeledProcess) => p.title
  const head = victims.length > 0
    ? `${victims.map(spidOf).join(', ')} (victim)` + (survivors.length ? ` vs ${survivors.slice(0, 3).map(spidOf).join(', ')}` : '')
    : processes.slice(0, 4).map(spidOf).join(' vs ') || 'Deadlock'
  const firstRes = graph.resources[0]
  return firstRes ? `${head} · ${firstRes.displayName}` : head
}

/** Markdown/plain summary for Copy Graph Summary. */
export function formatDeadlockSummary(graph: DeadlockGraph, timestampUtc?: string): string {
  const lines: string[] = []
  lines.push('# Deadlock Graph Summary')
  if (timestampUtc) lines.push(`Timestamp (UTC): ${timestampUtc}`)
  const processes = labelProcesses(graph.processes)
  const victims = processes.filter(p => p.isVictim)
  lines.push(`Processes: ${processes.length} · Resources: ${graph.resources.length} · Victims: ${victims.map(v => v.title).join(', ') || 'None'}`)
  lines.push('')
  lines.push('## Processes')
  const procById = new Map(processes.map(p => [p.id, p]))
  const resById = new Map(graph.resources.map(r => [r.id, r]))
  for (const p of processes) {
    const label = p.title
    const tag = p.isVictim ? ' [VICTIM]' : ''
    const meta = [
      p.loginName && `Login: ${p.loginName}`,
      p.hostName && `Host: ${p.hostName}`,
      p.clientApp && `App: ${p.clientApp}`,
      p.isolationLevel && `Isolation: ${p.isolationLevel}`,
      p.transactionName && `Tran: ${p.transactionName}`,
      p.waitTimeMs !== undefined && `Wait: ${p.waitTimeMs} ms`
    ].filter(Boolean).join(' | ')
    lines.push(`- ${label}${tag}${meta ? ` — ${meta}` : ''}`)
    if (p.inputBuffer) lines.push(`  SQL: ${p.inputBuffer.replace(/\s+/g, ' ').slice(0, 240)}`)
  }
  lines.push('')
  lines.push('## Lock Matrix')
  for (const edge of graph.edges) {
    const p = procById.get(edge.processId)
    const r = resById.get(edge.resourceId)
    const pLabel = p ? `${p.title}${p.isVictim ? ' [VICTIM]' : ''}` : edge.processId
    const rLabel = r?.displayName ?? edge.resourceId
    const role = edge.kind === 'owner' ? 'OWNS' : 'WAITS'
    lines.push(`- ${pLabel} ${role} (${edge.mode}${edge.requestType ? ` / ${edge.requestType}` : ''}) on ${rLabel}`)
  }
  return lines.join('\n')
}
