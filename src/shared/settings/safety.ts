import type { SettingDef } from './types'

export const safetySettings = [
  {
    key: 'queryExecution.safety.enabled',
    page: 'queryExecution.safety',
    group: 'Environment guardrails',
    label: 'Confirm risky statements before executing',
    type: 'boolean',
    default: true,
    applies: 'nextExecution',
    keywords: ['safety', 'guardrails', 'production', 'staging', 'prompt', 'delete', 'drop', 'truncate'],
    description: 'Before executing a query on a connected server or BigQuery project, classifies every statement and asks for confirmation when a statement matches the active environment\'s safety policy.'
  },
  {
    key: 'queryExecution.safety.productionPrompt',
    page: 'queryExecution.safety',
    group: 'Environment guardrails',
    label: 'Production Connections',
    type: 'enum',
    default: 'preset',
    values: [
      { value: 'preset', label: 'Recommended' },
      { value: 'destructiveOnly', label: 'Destructive DDL and unparsed only' },
      { value: 'allWrites', label: 'Every write statement' },
      { value: 'off', label: 'Off' }
    ],
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['production', 'prod', 'safety', 'guardrails'],
    description: 'Which statement classes ask for confirmation before executing on connections tagged Production. Recommended asks before unscoped DML, destructive DDL, dynamic SQL and statements that could not be parsed.'
  },
  {
    key: 'queryExecution.safety.stagingPrompt',
    page: 'queryExecution.safety',
    group: 'Environment guardrails',
    label: 'Staging Connections',
    type: 'enum',
    default: 'preset',
    values: [
      { value: 'preset', label: 'Destructive DDL only (Default)' },
      { value: 'productionLike', label: 'Recommended for Production' },
      { value: 'allWrites', label: 'Every write statement' },
      { value: 'off', label: 'Off' }
    ],
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['staging', 'safety', 'guardrails'],
    description: 'Which statement classes ask for confirmation before executing on connections tagged Staging. Recommended for Production asks before unscoped DML, destructive DDL, dynamic SQL and statements that could not be parsed.'
  },
  {
    key: 'queryExecution.safety.nonProdPrompt',
    page: 'queryExecution.safety',
    group: 'Environment guardrails',
    label: 'Test, Development, and Untagged Connections',
    type: 'enum',
    default: 'off',
    values: [
      { value: 'off', label: 'Off (Default)' },
      { value: 'destructiveOnly', label: 'Destructive DDL and unparsed only' },
      { value: 'productionLike', label: 'Recommended for Production' },
      { value: 'allWrites', label: 'Every write statement' }
    ],
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['test', 'development', 'dev', 'safety', 'guardrails'],
    description: 'Which statement classes ask for confirmation on connections tagged Test, Development, or with no environment label. Recommended for Production asks before unscoped DML, destructive DDL, dynamic SQL and statements that could not be parsed.'
  },
  {
    key: 'queryExecution.safety.customEnvironmentRules',
    page: 'queryExecution.safety',
    group: 'Environment guardrails',
    label: 'Custom Rules by Environment Tag',
    type: 'text',
    default: '',
    maxLength: 2048,
    format: 'environmentRules',
    patternHint: 'enter rules on one line, separated by semicolons',
    placeholder: 'QA=allWrites; Sandbox=off',
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['custom', 'environment', 'tag', 'qa', 'safety', 'categories'],
    description: 'Use each tag only once, with one preset or a comma-separated list of categories. Prod and Production count as the same tag. For example, QA=destructiveDdl,dmlUnscoped; Training=productionLike. Names ignore case. Categories are dmlScoped, dmlUnscoped, destructiveDdl, dynamicSql, otherWrite and unparsed. Presets are productionLike, destructiveOnly, allWrites, preset and off. Invalid rules fall back to the usual settings for that tag.'
  },
  {
    key: 'queryExecution.safety.exemptTempObjects',
    page: 'queryExecution.safety',
    group: 'Confirmation options',
    label: 'Exempt local temporary tables (#temp) and table variables (@table)',
    type: 'boolean',
    default: true,
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['temp', 'tempdb', 'table variable', 'local', 'global'],
    description: 'Skips confirmation prompts for unscoped DML or DROP/TRUNCATE targeting only session-local #temp tables or @table variables. Global ##temp tables remain guarded, and Read-Only tab lock always blocks all writes.'
  },
  {
    key: 'queryExecution.safety.confirmDatabaseNameOnProd',
    page: 'queryExecution.safety',
    group: 'Confirmation options',
    label: 'Require typing the name to drop a database or truncate on Production',
    type: 'boolean',
    default: false,
    enabledBy: 'queryExecution.safety.enabled',
    applies: 'nextExecution',
    keywords: ['production', 'drop database', 'truncate', 'type name', 'confirm'],
    description: 'When turned on, executing DROP DATABASE or TRUNCATE on a Production connection requires typing the active database or BigQuery project name to enable Run Anyway.'
  },
  {
    key: 'queryExecution.safety.allowDeclareInReadOnly',
    page: 'queryExecution.safety',
    group: 'Read-Only mode',
    label: 'Allow local DECLARE variables in Read-Only mode',
    type: 'boolean',
    default: false,
    applies: 'nextExecution',
    keywords: ['read-only', 'readonly', 'lock', 'declare', 'variables'],
    description: 'Allows DECLARE and local @variable assignments (SQL Server) or DECLARE script variables (BigQuery) when executing in a Read-Only locked tab. Off by default for strict SELECT and safe session SET enforcement.'
  }
] as const satisfies readonly SettingDef[]
