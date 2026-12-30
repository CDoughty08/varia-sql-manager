/** The longest label sent to the renderer, which shows it after the solution's name. */
export const maxFolderLabelLength = 64

/** A file's name and the folders above it, nearest first. On Windows the drive is the outermost. */
const partsOf = (path: string, platform: NodeJS.Platform): readonly string[] =>
  path.split(platform === 'win32' ? /[\\/]+/ : /\/+/).filter(Boolean).reverse()

/**
 * What tells apart open solutions that are shown under one name: the nearest folder above each that no other of them is in,
 * else a folder with the one in it, or a single folder, that no other has at that place, else the file's own name, else its
 * number, one that is no other's label. Undefined for a name used once.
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
    const elsewhere = (own: number, folder: string) =>
      parts.some((list, other) => other !== own && list.slice(1).some(part => part.toLowerCase() === folder.toLowerCase()))
    // Without the drive: that and a folder could be the whole path.
    const pair = (member: number, outer: number, inner: number) => {
      const folder = parts[member]![outer]
      return folder && !(platform === 'win32' && /^[a-z]:$/i.test(folder)) ? `${folder}/${parts[member]![inner]}` : undefined
    }
    const found = members.map((_, own) => {
      const nearest = parts[own]!.slice(1).find(folder => !elsewhere(own, folder))
      if (nearest) return nearest
      for (let i = 2; i < depth; i++) {
        const label = alone(own, member => pair(member, i, i - 1))
        if (label) return label
      }
      for (let i = 1; i < depth; i++) {
        const label = alone(own, member => parts[member]![i])
        if (label) return label
      }
      for (let i = 3; i < depth; i++) for (let j = 1; j < i - 1; j++) {
        const label = alone(own, member => pair(member, i, j))
        if (label) return label
      }
      return alone(own, member => parts[member]![0])
    }).map(label => label && label.length > maxFolderLabelLength ? `${label.slice(0, maxFolderLabelLength - 1)}…` : label)
    const kept = found.map(label => label && found.filter(other => other?.toLowerCase() === label.toLowerCase()).length === 1 ? label : undefined)
    let number = 0
    members.forEach((index, own) => {
      if (!kept[own]) do number++; while (kept.includes(String(number)))
      labels[index] = kept[own] ?? String(number)
    })
  }
  return labels
}
