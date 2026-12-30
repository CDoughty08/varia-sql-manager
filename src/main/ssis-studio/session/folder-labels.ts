/** The longest label sent to the renderer, which shows it after the solution's name. */
export const maxFolderLabelLength = 64

/** A file's name and the folders above it, nearest first, without a drive letter. */
function partsOf(path: string, platform: NodeJS.Platform): readonly string[] {
  const parts = path.split(platform === 'win32' ? /[\\/]+/ : /\/+/).filter(Boolean)
  if (platform === 'win32' && /^[A-Za-z]:$/.test(parts[0] ?? '')) parts.shift()
  return parts.reverse()
}

/**
 * What tells apart open solutions that are shown under one name: the nearest folder above each that no other of them has at
 * that place, else two such folders, else the file's own name, else its number among them. Undefined for a name used once.
 * A label for people only: it is short, never a whole path, and nothing accepts it as one.
 */
export function folderLabelsOf(
  open: readonly { readonly name: string; readonly path: string }[],
  platform: NodeJS.Platform = process.platform
): readonly (string | undefined)[] {
  const groups = new Map<string, number[]>()
  open.forEach((item, index) => {
    const key = item.name.toLowerCase()
    groups.set(key, [...groups.get(key) ?? [], index])
  })
  const labels: (string | undefined)[] = open.map(() => undefined)
  for (const members of groups.values()) {
    if (members.length < 2) continue
    const parts = members.map(index => partsOf(open[index]!.path, platform))
    const depth = Math.max(...parts.map(list => list.length))
    const alone = (own: number, of: (member: number) => string | undefined) => {
      const text = of(own)
      return text && members.every((_, other) => other === own || of(other)?.toLowerCase() !== text.toLowerCase()) ? text : undefined
    }
    const found = members.map((_, own) => {
      for (let i = 1; i < depth; i++) {
        const label = alone(own, member => parts[member]![i])
        if (label) return label
      }
      for (let i = 2; i < depth; i++) for (let j = 1; j < i; j++) {
        const label = alone(own, member => parts[member]![i] && `${parts[member]![i]}/${parts[member]![j]}`)
        if (label) return label
      }
      return alone(own, member => parts[member]![0])
    }).map(label => label && label.length > maxFolderLabelLength ? `${label.slice(0, maxFolderLabelLength - 1)}…` : label)
    members.forEach((index, own) => {
      const label = found[own]
      labels[index] = label && found.filter(other => other?.toLowerCase() === label.toLowerCase()).length === 1 ? label : String(own + 1)
    })
  }
  return labels
}
