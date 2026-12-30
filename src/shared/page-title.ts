/** Keep the subject intact, even when a server, database or object name contains the same separator. */
export const pageTitleSeparator = ' - '
export const pageTitle = (page: string, subject: string, ...details: string[]) => [page, subject, ...details].join(pageTitleSeparator)

export const gitDiffTitle = 'Git Diff'
export const recentDeadlocksTitle = 'Recent Deadlocks'
