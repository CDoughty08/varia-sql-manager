import type { SettingDef } from './types'

/**
 * SSIS Studio settings: authoring, scripting, packaging, and local runtime controls for Integration Services solutions
 * inside Varia. Kept in its own file so later SSIS Studio PRs add settings without touching other areas.
 */
export const ssisStudioSettings = [
  {
    key: 'ssisStudio.enabled', page: 'integrationServices.general', group: 'SSIS Studio', label: 'Enable SSIS Studio workspace', type: 'boolean', default: true, varia: true,
    keywords: ['ssis', 'studio', 'workspace', 'switcher', 'dtsx', 'dtproj', 'ispac', 'etl'],
    description: 'Shows the SQL Workbench and SSIS Studio workspace switcher in the title bar so you can design, script, build, and deploy Integration Services solutions alongside live SQL connections.'
  }
] as const satisfies readonly SettingDef[]
