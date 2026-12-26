/** A server's name in the parts a narrow place shows apart. */
export interface ServerNameParts {
  /** What names the server: the host's first part with its instance and port ("sql01\SALES,1433"), or the whole name when there is no domain. */
  readonly name: string
  /** The host's domain ("corp.contoso.com"), which servers often share. */
  readonly domain?: string
}

// A host with a domain, an optional protocol before it and an instance or port after it. Each part of an address such as
// 10.0.0.5 matters, so a first part of digits alone has no domain.
const hostWithDomain = /^((?:(?:tcp|lpc|np|admin):)?(?=[^.]*[a-z])[^.\\/,:\s]+)\.([a-z0-9][a-z0-9.-]*)((?:\\[^\\,]+)?(?:,\s*\d+)?)$/i

/** `server` as its own name and its domain: "sql01.corp.contoso.com\SALES" is "sql01\SALES" in "corp.contoso.com". */
export function serverNameParts(server: string): ServerNameParts {
  const match = hostWithDomain.exec(server)
  return match ? { name: match[1] + match[3], domain: match[2] } : { name: server }
}

/** Shorter names are never cut in the middle: every place that shortens them has room for this much. */
const wholeName = 12
/** The end of a name that stays: enough for a cluster node's site and number ("-WEST-01"). */
const keptEnd = 8
/** The least of a host that gives way: less has no room for a letter and the ellipsis. */
const leastStart = 4
/**
 * Where a server's name gives way when it does not fit: after `start`, so its end stays, where names of one cluster differ
 * ("…-WEST-01"). An instance or port stays with the end. `end` is empty for a short name.
 */
export function nameEnds(name: string): { readonly start: string; readonly end: string } {
  const suffix = /[\\,].*$/.exec(name)?.[0] ?? '', host = [...name.slice(0, name.length - suffix.length)]
  if (host.length + suffix.length <= wholeName) return { start: name, end: '' }
  const at = Math.min(host.length, Math.max(host.length - keptEnd, leastStart))
  return { start: host.slice(0, at).join(''), end: host.slice(at).join('') + suffix }
}
