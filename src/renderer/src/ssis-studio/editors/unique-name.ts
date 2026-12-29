/** `prefix` with the first number from `from` on that gives a name not in use. */
export function uniqueName(prefix: string, from: number, used: Iterable<string>): string {
  const taken = new Set([...used].map(name => name.trim().toLowerCase()))
  let number = from
  while (taken.has(`${prefix}${number}`.toLowerCase())) number += 1
  return `${prefix}${number}`
}
