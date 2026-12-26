import { z } from 'zod'
import { isCommandId, type CommandId } from './catalog'
import { KeySpecError, parseKeySpec, platforms, type Platform, type ResolvedRule } from './keybindings'
import { scopeIds, scopeKinds, type ScopeKind } from './scopes'
import { sameChords, scopeOfRule } from './shortcut-rules'
import { boundedRecord } from '../zod-bounds'

/**
 * The user's shortcuts file, `<userData>/shortcuts.json`, which only main reads and writes. Bindings are additions and
 * removals over the catalogue and the scheme (`effectiveRules`). Records this build does not understand (a command,
 * scope, member, key or gesture it does not know) move to `unknown` and are written back verbatim, so a downgrade or a
 * file from a newer build loses nothing.
 */
export const shortcutLimits = {
  /** The file's size in UTF-8 bytes. */
  fileBytes: 128 * 1024,
  bindings: 1024,
  key: 64,
  command: 128,
  scheme: 32,
  gestures: 64,
  gestureId: 64,
  gestureChoice: 32,
  unknown: 256,
  /** One unknown record's size as JSON, in UTF-8 bytes. */
  unknownBytes: 1024
} as const

export const shortcutFileVersion = 1

export interface ShortcutBinding {
  readonly command: CommandId
  /** A key spec as `parseKeySpec` reads it, with the platform-neutral `mod` where recording wrote one. */
  readonly key: string
  /**
   * Where an addition works, one of the presets; absent is Global. On a removal, the scope of the one default it removes, for a
   * command that has the key in two; absent removes the key wherever the command has it.
   */
  readonly scope?: ScopeKind
  /** Removes the catalogue or scheme binding of `command` to `key` instead of adding one. */
  readonly remove?: true
  /** Applies only on this platform; entries for another platform are kept and not applied. */
  readonly platform?: Platform
}
export interface ShortcutFile {
  readonly version: typeof shortcutFileVersion
  readonly scheme: string
  readonly bindings: readonly ShortcutBinding[]
  readonly gestures: Readonly<Record<string, string>>
  readonly unknown: readonly unknown[]
}
export const emptyShortcutFile: ShortcutFile = Object.freeze({ version: shortcutFileVersion, scheme: 'default', bindings: Object.freeze([]), gestures: Object.freeze({}), unknown: Object.freeze([]) })

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
const jsonBytes = (value: unknown) => { try { return utf8Bytes(JSON.stringify(value) ?? '') } catch { return Infinity } }
/** Every key spec in a binding must parse on every platform, so a file moves between machines unchanged. */
const keyParses = (key: string) => platforms.every(platform => { try { parseKeySpec(key, platform); return true } catch (error) { if (error instanceof KeySpecError) return false; throw error } })

const keySchema = z.string().min(1).max(shortcutLimits.key).refine(keyParses, 'not a key this build knows')
const bindingFields = {
  command: z.string().max(shortcutLimits.command).refine(isCommandId, 'not a command this build knows'),
  key: keySchema,
  platform: z.enum(platforms).optional()
}
const additionSchema = z.strictObject({ ...bindingFields, scope: z.enum(scopeIds).optional() })
const removalSchema = z.strictObject({ ...bindingFields, scope: z.enum(scopeKinds).optional(), remove: z.literal(true) })
export const shortcutBindingSchema = z.union([additionSchema, removalSchema])
const gestureIdPattern = new RegExp(`^[a-z][A-Za-z0-9.]{0,${shortcutLimits.gestureId - 1}}$`)
/** `Object.prototype`'s names (`constructor`, `toString`, ...) are refused too, so no `in` or `obj.hasOwnProperty` check ever mistakes one for a gesture. */
const prototypeNames: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype))
const isGestureIdText = (id: string) => gestureIdPattern.test(id) && !prototypeNames.has(id)
const gestureChoicePattern = new RegExp(`^[a-z][A-Za-z0-9]{0,${shortcutLimits.gestureChoice - 1}}$`)
const unknownRecordSchema = z.custom<unknown>(value => value !== undefined && jsonBytes(value) <= shortcutLimits.unknownBytes, `an unknown record is limited to ${shortcutLimits.unknownBytes} bytes`)

/** The file as this build writes it: strict, with every limit. */
export const shortcutFileSchema = z.strictObject({
  version: z.literal(shortcutFileVersion),
  scheme: z.string().regex(/^[a-z][A-Za-z0-9]*$/).max(shortcutLimits.scheme),
  bindings: z.array(shortcutBindingSchema).max(shortcutLimits.bindings),
  gestures: boundedRecord(z.record(z.string().regex(gestureIdPattern).refine(isGestureIdText, 'not a gesture id'), z.string().regex(gestureChoicePattern)), shortcutLimits.gestures, `at most ${shortcutLimits.gestures} gestures`),
  unknown: z.array(unknownRecordSchema).max(shortcutLimits.unknown)
})

export type ShortcutReadResult =
  | { readonly ok: true; readonly file: ShortcutFile; readonly problems: readonly string[] }
  /** `newer`: a later version, which this build must leave alone; `invalid`: not a shortcuts file; `size`: too large. */
  | { readonly ok: false; readonly error: 'invalid' | 'newer' | 'size' }

export interface ShortcutReadOptions {
  /** The gesture catalogue's ids and their choices; without it every well-formed gesture is kept as is. */
  readonly gestures?: ReadonlyMap<string, readonly string[]>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
/** A binding this build cannot apply but a later one might: right shape and size, unknown content. */
function isForeignBinding(value: Record<string, unknown>): boolean {
  return typeof value.command === 'string' && value.command.length <= shortcutLimits.command && typeof value.key === 'string' && value.key.length >= 1 &&
    value.key.length <= shortcutLimits.key && (value.scope === undefined || typeof value.scope === 'string') && (value.platform === undefined || typeof value.platform === 'string')
}

/**
 * Reads a parsed shortcuts file, entry by entry: valid entries are kept, records this build does not understand move
 * to `unknown`, and malformed ones are dropped and reported in `problems` (fixed wording, never file content), so main
 * can salvage a damaged file. The whole file fails only when it is not an object, is a later version, or breaks a limit
 * on its size. Never throws.
 */
export function readShortcutFile(raw: unknown, options: ShortcutReadOptions = {}): ShortcutReadResult {
  // Reading what this read wrote must change nothing, or main would bump the revision (and refuse a save as STALE) on a
  // file it just wrote. Near the caps, which record keeps the last place in `unknown` or among the gestures can depend on
  // records a damaged file loses, so read the result again until it settles (one more read in practice).
  let result = readOnce(raw, options)
  for (let pass = 0; result.ok && pass < 3; pass++) {
    const next = readOnce(result.file, options)
    if (!next.ok || JSON.stringify(next.file) === JSON.stringify(result.file)) break
    result = { ok: true, file: next.file, problems: [...result.problems, ...next.problems] }
  }
  return result
}

function readOnce(raw: unknown, options: ShortcutReadOptions): ShortcutReadResult {
  if (!isRecord(raw)) return { ok: false, error: 'invalid' }
  if (typeof raw.version === 'number' && raw.version > shortcutFileVersion) return { ok: false, error: 'newer' }
  if (raw.version !== shortcutFileVersion) return { ok: false, error: 'invalid' }
  const problems: string[] = []
  const unknown: unknown[] = []
  /** Records this read moved to `unknown` (not those the file already kept there), by their index in `unknown`. */
  const moved: { index: number; what: string }[] = []
  const keepUnknown = (value: unknown, what: string, move = true): boolean => {
    if (unknown.length >= shortcutLimits.unknown) { problems.push(`${what} was dropped: the file keeps at most ${shortcutLimits.unknown} unknown records.`); return false }
    if (!unknownRecordSchema.safeParse(value).success) { problems.push(`${what} was dropped: an unknown record is limited to ${shortcutLimits.unknownBytes} bytes.`); return false }
    if (move) moved.push({ index: unknown.length, what })
    unknown.push(value)
    return true
  }
  /** The original index of each record the file kept in `unknown`, which hold its first places in order. */
  const kept: number[] = []
  /**
   * Keeps a restored record the bindings or gestures cap left no room for in `unknown`, at its original place among the
   * file's kept records. The file kept it, so it outranks a record this read moved there: when `unknown` is full the last
   * moved one is dropped instead.
   */
  const keepRestored = (value: unknown, index: number) => {
    const what = `Unknown record ${index + 1}`
    if (unknown.length >= shortcutLimits.unknown && moved.length) {
      const last = moved.pop()!
      unknown.splice(last.index, 1)
      problems.push(`${last.what} was dropped: the file keeps at most ${shortcutLimits.unknown} unknown records.`)
    }
    if (unknown.length >= shortcutLimits.unknown) { problems.push(`${what} was dropped: the file keeps at most ${shortcutLimits.unknown} unknown records.`); return }
    if (!unknownRecordSchema.safeParse(value).success) { problems.push(`${what} was dropped: an unknown record is limited to ${shortcutLimits.unknownBytes} bytes.`); return }
    const at = kept.filter(original => original < index).length
    unknown.splice(at, 0, value)
    kept.splice(at, 0, index)
    for (const record of moved) if (record.index >= at) record.index++
  }
  // An earlier or older build kept these for a build that understands them: a binding that now parses and a gesture choice
  // now offered go back where they belong (after the file's own entries, in their order), so a downgrade and an upgrade
  // lose nothing. The rest stay verbatim, and so does a record the bindings or gestures cap leaves no room for: it is not
  // damage, and dropping it would lose it on the next write. The file's own entries are counted first, so such a record
  // keeps its place in `unknown`.
  const bindingReads = Array.isArray(raw.bindings) ? raw.bindings.map(value => shortcutBindingSchema.safeParse(value)) : []
  const ownBindings = Math.min(bindingReads.filter(parsed => parsed.success).length, shortcutLimits.bindings)
  const offered = (id: string, choice: string) => !options.gestures || options.gestures.get(id)?.includes(choice) === true
  /** The file's own gestures that stay live (a choice this build does not offer moves to `unknown` instead). */
  const ownGestureIds = new Set(isRecord(raw.gestures) ? Object.entries(raw.gestures).filter(([id, choice]) =>
    isGestureIdText(id) && typeof choice === 'string' && gestureChoicePattern.test(choice) && offered(id, choice)).map(([id]) => id) : [])
  const ownGestures = Math.min(ownGestureIds.size, shortcutLimits.gestures)
  /** The file's own well-formed gestures with a choice this build does not offer: each moves to `unknown` while it has room. */
  const unofferedGestures = options.gestures && isRecord(raw.gestures) ? Object.entries(raw.gestures).filter(([id, choice]) =>
    isGestureIdText(id) && typeof choice === 'string' && gestureChoicePattern.test(choice) && !offered(id, choice)).length : 0
  const rawUnknown = Array.isArray(raw.unknown) ? raw.unknown : []
  const kinds = rawUnknown.map(value => {
    const binding = isRecord(value) ? shortcutBindingSchema.safeParse(value) : undefined
    if (binding?.success) return { kind: 'binding' as const, binding: binding.data as ShortcutBinding }
    if (options.gestures && isRecord(value) && Object.keys(value).length === 2 && typeof value.gesture === 'string' && typeof value.choice === 'string' &&
      isGestureIdText(value.gesture) && options.gestures.get(value.gesture)?.includes(value.choice)) return { kind: 'gesture' as const, id: value.gesture, choice: value.choice }
    return { kind: 'other' as const }
  })
  const bindingRoom = Math.max(0, shortcutLimits.bindings - ownBindings)
  const restorableBindings = kinds.filter(item => item.kind === 'binding').length
  const restorableGestures = new Set(kinds.flatMap(item => item.kind === 'gesture' && !ownGestureIds.has(item.id) ? [item.id] : [])).size
  // How many restored gestures fit. An unoffered own choice stays live when `unknown` is full, taking a gesture slot, and
  // every restored gesture that does not fit stays in `unknown`, filling it further: settle both together, so reading the
  // file this read writes decides the same way (a restore that later found no room would change the file on every read).
  const others = kinds.filter(item => item.kind === 'other').length + Math.max(0, restorableBindings - bindingRoom)
  let gestureRoom = Math.min(restorableGestures, Math.max(0, shortcutLimits.gestures - ownGestures))
  for (let settled = false; !settled;) {
    const keptCount = Math.min(shortcutLimits.unknown, others + restorableGestures - gestureRoom)
    const live = Math.max(0, unofferedGestures - (shortcutLimits.unknown - keptCount))
    const room = Math.min(restorableGestures, Math.max(0, shortcutLimits.gestures - ownGestures - live))
    settled = room >= gestureRoom
    gestureRoom = Math.min(gestureRoom, room)
  }
  const restoredGestureIds = new Set<string>()
  const restoredBindings: { binding: ShortcutBinding; value: unknown; index: number }[] = []
  const restoredGestures: { id: string; choice: string; value: unknown; index: number }[] = []
  rawUnknown.forEach((value, index) => {
    const item = kinds[index]
    if (item.kind === 'binding' && restoredBindings.length < bindingRoom) { restoredBindings.push({ binding: item.binding, value, index }); return }
    if (item.kind === 'gesture') {
      // The file's own setting (or an earlier restored one) wins over one kept for later, which is dropped below.
      const shadowed = ownGestureIds.has(item.id) || restoredGestureIds.has(item.id)
      if (shadowed || restoredGestureIds.size < gestureRoom) {
        if (!shadowed) restoredGestureIds.add(item.id)
        restoredGestures.push({ id: item.id, choice: item.choice, value, index })
        return
      }
    }
    if (keepUnknown(value, `Unknown record ${index + 1}`, false)) kept.push(index)
  })
  if (raw.unknown !== undefined && !Array.isArray(raw.unknown)) problems.push('The unknown records were dropped: they were not a list.')

  let scheme = 'default'
  if (raw.scheme !== undefined) {
    if (shortcutFileSchema.shape.scheme.safeParse(raw.scheme).success) scheme = raw.scheme as string
    else problems.push('The scheme was reset to the default: it was not a scheme name.')
  }

  const bindings: ShortcutBinding[] = []
  /** Foreign bindings move to `unknown` after the gestures: an unoffered choice the room above counted on goes first. */
  const foreign: { value: unknown; what: string }[] = []
  if (Array.isArray(raw.bindings)) raw.bindings.forEach((value, index) => {
    const what = `Shortcut ${index + 1}`
    const parsed = bindingReads[index]
    if (parsed.success) {
      if (bindings.length < shortcutLimits.bindings) bindings.push(parsed.data as ShortcutBinding)
      else problems.push(`${what} was dropped: the file keeps at most ${shortcutLimits.bindings} shortcuts.`)
    } else if (isRecord(value) && isForeignBinding(value)) foreign.push({ value, what })
    else problems.push(`${what} was dropped: it is not a shortcut.`)
  })
  else if (raw.bindings !== undefined) problems.push('The shortcuts were dropped: they were not a list.')
  // Counted above, so these fit; should one not, it stays in `unknown` rather than being lost.
  restoredBindings.forEach(({ binding, value, index }) => {
    if (bindings.length < shortcutLimits.bindings) bindings.push(binding)
    else keepRestored(value, index)
  })

  const gestures: Record<string, string> = Object.create(null)
  if (isRecord(raw.gestures)) Object.entries(raw.gestures).forEach(([id, choice], index) => {
    const what = `Gesture ${index + 1}`
    if (!isGestureIdText(id) || typeof choice !== 'string' || !gestureChoicePattern.test(choice)) { problems.push(`${what} was dropped: it is not a gesture setting.`); return }
    const choices = options.gestures?.get(id)
    // A choice this build does not offer moves to `unknown`; when that is full it stays here, where no view applies it.
    if (options.gestures && !choices?.includes(choice) && unknown.length < shortcutLimits.unknown) keepUnknown({ gesture: id, choice }, what)
    else if (Object.keys(gestures).length >= shortcutLimits.gestures) problems.push(`${what} was dropped: the file keeps at most ${shortcutLimits.gestures} gestures.`)
    else gestures[id] = choice
  })
  else if (raw.gestures !== undefined) problems.push('The gesture settings were dropped: they were not an object.')
  // The file's own setting wins over one kept for later. Counted above, so these fit; should one not, it goes back to its
  // place in `unknown`, ahead of a record this read moved there.
  restoredGestures.forEach(({ id, choice, value, index }) => {
    if (Object.hasOwn(gestures, id)) {
      // An own choice this build does not offer stayed live only because `unknown` was full, so the record it shadows
      // has nowhere to go. Losing it is damage, not a setting replacing it: report it, so main salvages the file (#383).
      // Making room by dropping a record this read moved would cost another setting on every later read.
      if (!offered(id, gestures[id])) problems.push(`Unknown record ${index + 1} was dropped: the file keeps at most ${shortcutLimits.unknown} unknown records.`)
      return
    }
    if (Object.keys(gestures).length < shortcutLimits.gestures) gestures[id] = choice
    else keepRestored(value, index)
  })

  foreign.forEach(({ value, what }) => keepUnknown(value, what))
  for (const key of Object.keys(raw)) if (!['version', 'scheme', 'bindings', 'gestures', 'unknown'].includes(key)) keepUnknown({ [key]: raw[key] }, 'A member this build does not know')
  let file: ShortcutFile = { version: shortcutFileVersion, scheme, bindings, gestures: { ...gestures }, unknown }
  // Moving records to `unknown` wraps each in a few bytes, so a file just under the limit can come out over it: a file that
  // loads must also save. The records this read moved go first, last moved first, so the file's own entries stay.
  while (!shortcutFileFits(file) && moved.length) {
    const { index, what } = moved.pop()!
    problems.push(`${what} was dropped: keeping it would make the file larger than ${shortcutLimits.fileBytes / 1024} KiB.`)
    file = { ...file, unknown: file.unknown.filter((_, at) => at !== index) }
  }
  if (!shortcutFileFits(file)) return { ok: false, error: 'size' }
  return { ok: true, file, problems }
}

/**
 * The file's text as main writes it, or undefined when it is over `shortcutLimits.fileBytes`. It is indented for hand
 * edits when that fits and compact when only that fits, so the limit measures the same form on read (the raw bytes) and
 * on write: a compact file near the limit that loads can also be saved.
 */
export function shortcutFileText(file: ShortcutFile): string | undefined {
  const form = shortcutFileForm(file)
  // No newline after the compact form: a hand-written file at the limit may end without one.
  return form === 'pretty' ? JSON.stringify(file, null, 2) + '\n' : form === 'compact' ? JSON.stringify(file) : undefined
}
/** Whether `shortcutFileText` has a form that fits, without building it. */
const shortcutFileFits = (file: ShortcutFile): boolean => shortcutFileForm(file) !== undefined
/**
 * Which form fits. The compact text is about the size of what was read; the indented size is counted by walking the
 * value with an early stop, since indentation grows with depth (a deeply nested unknown record under its 1 KiB limit
 * indents to half a megabyte) and building that text on every read would stall main.
 */
function shortcutFileForm(file: ShortcutFile): 'pretty' | 'compact' | undefined {
  const compact = utf8Bytes(JSON.stringify(file))
  if (compact > shortcutLimits.fileBytes) return undefined
  return prettyBytesWithin(file, shortcutLimits.fileBytes) ? 'pretty' : 'compact'
}
/** Whether `JSON.stringify(value, null, 2)` is at most `limit` UTF-8 bytes, for plain JSON values; stops once over. */
function prettyBytesWithin(value: unknown, limit: number): boolean {
  let total = 0
  const add = (bytes: number) => (total += bytes) <= limit
  const walk = (node: unknown, depth: number): boolean => {
    if (Array.isArray(node)) {
      if (!node.length) return add(2)
      if (!add(4 + 2 * depth)) return false // "[\n" (2), then "\n" + indent + "]" (2 + 2 * depth)
      for (let index = 0; index < node.length; index++) {
        const item = node[index]
        if (!add(2 * (depth + 1) + (index ? 2 : 0))) return false // indent, and ",\n" before every item but the first
        if (!walk(item === undefined || typeof item === 'function' || typeof item === 'symbol' ? null : item, depth + 1)) return false
      }
      return true
    }
    if (node !== null && typeof node === 'object') {
      const entries = Object.entries(node).filter(([, item]) => item !== undefined && typeof item !== 'function' && typeof item !== 'symbol')
      if (!entries.length) return add(2)
      if (!add(4 + 2 * depth)) return false
      for (let index = 0; index < entries.length; index++) {
        const [key, item] = entries[index]
        if (!add(2 * (depth + 1) + (index ? 2 : 0) + utf8Bytes(JSON.stringify(key)) + 2)) return false // indent, key and ": "
        if (!walk(item, depth + 1)) return false
      }
      return true
    }
    return add(utf8Bytes(JSON.stringify(node) ?? 'null'))
  }
  // The text ends with a newline.
  return walk(value, 0) && add(1)
}

/** Parses and reads the file's text: `size` when it is over `shortcutLimits.fileBytes`, `invalid` when it is not JSON. */
export function parseShortcutText(text: string, options: ShortcutReadOptions = {}): ShortcutReadResult {
  if (text.length > shortcutLimits.fileBytes || utf8Bytes(text) > shortcutLimits.fileBytes) return { ok: false, error: 'size' }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { ok: false, error: 'invalid' } }
  return readShortcutFile(raw, options)
}

/** Whether `binding` applies on `platform`. */
export const bindingApplies = (binding: Pick<ShortcutBinding, 'platform'>, platform: Platform): boolean => binding.platform === undefined || binding.platform === platform
/** Whether the removal `binding`, whose key parses to `chords`, takes out `rule`. */
export const removesRule = (binding: Pick<ShortcutBinding, 'command' | 'scope'>, chords: readonly string[], rule: ResolvedRule): boolean =>
  rule.command === binding.command && sameChords(rule.chords, chords) && (binding.scope === undefined || scopeOfRule(rule).id === binding.scope)
