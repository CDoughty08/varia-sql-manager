/** The longest name of a project or a solution. */
export const maxSsisProjectNameChars = 128

/** Why `name`, already trimmed, cannot name a project or a solution; undefined when it can. The form and the IPC schema share it. */
export function ssisProjectNameProblem(name: string): string | undefined {
  if (!name) return 'Enter a name.'
  if (name.length > maxSsisProjectNameChars) return `Name cannot be longer than ${maxSsisProjectNameChars} characters.`
  if (/[\\/:*?"<>|]/.test(name)) return 'Name cannot contain \\ / : * ? " < > or |.'
  if (/[\u0000-\u001f]/.test(name)) return 'Name cannot contain control characters.'
  if (/[. ]$/.test(name)) return 'Name cannot end with a dot or space.'
  if (/^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\.|$)/i.test(name)) return 'Name uses a reserved Windows device name.'
  if (name.toLowerCase() === '.git') return 'Name cannot be .git.'
  return undefined
}
