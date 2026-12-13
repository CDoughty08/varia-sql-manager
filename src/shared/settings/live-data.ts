import { fleetLimits } from '../agent/fleet'
import type { SettingDef } from './types'

/**
 * Environment › Live Data: how live views (the Activity Monitor, SSIS monitoring, Fleet Job Activity) behave while
 * nobody can see them, how much history they keep, and Fleet Job Activity's subscription bounds.
 */
export const liveDataSettings = [
  {
    key: 'liveData.pauseWhenHidden', page: 'environment.liveData', group: 'Hidden views', label: 'Pause live views that are hidden', type: 'boolean', default: true,
    keywords: ['live', 'pause', 'hidden', 'background', 'minimized', 'activity monitor', 'server load'],
    description: 'Pauses queries for tabs hidden by another tab or a maximized group, and for minimized windows. Turn this off to keep those views running. Switching to SSIS Studio alone keeps selected docked views refreshing every 30 seconds or less often, even past the stop delay.'
  },
  {
    key: 'liveData.pauseAfterSeconds', page: 'environment.liveData', group: 'Hidden views', label: 'Pause after hidden for', type: 'integer', min: 1, max: 60, default: 2, unit: 'seconds',
    enabledBy: 'liveData.pauseWhenHidden', keywords: ['live', 'pause', 'hidden', 'delay', 'seconds'],
    description: 'How long a live view stays hidden before its queries stop, so switching tabs for a moment loses no samples.'
  },
  {
    key: 'liveData.stopAfterHiddenMinutes', page: 'environment.liveData', group: 'Hidden views', label: 'Stop after hidden for', type: 'integer', min: 1, max: 60, default: 5, unit: 'minutes',
    enabledBy: 'liveData.pauseWhenHidden', keywords: ['live', 'stop', 'hidden', 'session', 'minutes', 'dormant'],
    description: 'How long a paused, hidden live view keeps its subscription before it ends it and frees what the backend holds for it. Showing the view again starts a new subscription; its history is kept.'
  },
  {
    key: 'liveData.explorerStatus', page: 'environment.liveData', group: 'Object Explorer', label: 'Show live status in Object Explorer', type: 'boolean', default: true,
    keywords: ['live', 'object explorer', 'status', 'chips', 'restoring', 'offline', 'read-only', 'single user', 'agent', 'jobs', 'availability group', 'server load', 'bigquery'],
    description: 'While Object Explorer shows, reads each connected server\'s database states, restore progress, running SQL Server Agent jobs and availability group health every few seconds, on one session of its own per server, and each BigQuery connection\'s running jobs (a free job listing, never a query), and shows them as chips on the nodes. It pauses while Object Explorer or the window is hidden, and never reloads the tree. While it is False, nodes show only what their list said when it loaded.'
  },
  {
    key: 'liveData.historyMinutes', page: 'environment.liveData', group: 'Charts', label: 'Keep chart history for', type: 'integer', min: 5, max: 120, default: 60, unit: 'minutes',
    keywords: ['live', 'history', 'chart', 'minutes', 'memory'],
    description: 'How far back each live view\'s charts reach. History is kept in memory only (at most 7,200 samples a chart, 4 MiB a view and 32 MiB in all; the newest samples are kept), never on disk, and is lost when the window reloads.'
  },
  {
    key: 'liveData.fleetMaxServers', page: 'environment.liveData', group: 'Fleet Job Activity', label: 'Max active servers', type: 'integer',
    min: fleetLimits.minMaxServers, max: fleetLimits.maxServersCap, default: fleetLimits.defaultMaxServers, unit: 'servers',
    keywords: ['live', 'agent', 'fleet', 'jobs', 'servers', 'cap', 'limit', 'budget'],
    description: 'Maximum number of connected Agent-capable SQL Servers that Fleet Job Activity Monitor subscribes to at once (1 to 24, default 16). Additional eligible servers wait as overflow so the live-stream budget stays protected.'
  },
  {
    key: 'liveData.fleetPollIntervalSeconds', page: 'environment.liveData', group: 'Fleet Job Activity', label: 'Poll interval', type: 'integer',
    min: fleetLimits.minPollIntervalMs / 1_000, max: fleetLimits.maxPollIntervalMs / 1_000, default: fleetLimits.defaultPollIntervalMs / 1_000, unit: 'seconds',
    keywords: ['live', 'agent', 'fleet', 'jobs', 'poll', 'interval', 'refresh', 'seconds'],
    description: 'How often Fleet Job Activity Monitor samples each active server\'s jobs (15 to 300 seconds, default 15 seconds). The Agent service probe polls at 30 seconds or slower.'
  }
] as const satisfies readonly SettingDef[]
