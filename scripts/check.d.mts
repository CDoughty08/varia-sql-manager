/** Types for scripts/check.mjs, which tests/idle-waits.test.ts imports. */
import type { ChildProcess } from 'node:child_process'

export type CheckNode = string | { all: CheckNode[] } | { chain: CheckNode[] } | { gate: CheckNode, then: CheckNode }
export const needsBackend: string[]
export const steps: Record<string, string>
export function sharedCompilation(env?: Record<string, string | undefined>): string
export function plan(options: { cpus: number, build?: boolean, skip?: string[], platform?: NodeJS.Platform }): CheckNode
export const running: Set<{ name: string, started: number, output: Buffer[], child: ChildProcess }>
export function run(name: string, command: string, write?: (text: string) => void, env?: Record<string, string>): Promise<{ name: string, code: number, seconds: number }>
export function flushRunning(write?: (text: string) => void): void
export const skippable: Readonly<Record<string, string>>
export function parseSkip(value?: string): string[]
export function parseScope(value?: string): 'full' | 'os'
export function skippedNote(layout: CheckNode, skip: readonly string[]): string
export function cpuBudget(env?: Record<string, string | undefined>, machine?: number): number
export const checkStarted: number
export function vitestWorkers(cpus: number): Record<'vitest' | 'vitest (Release backend)', number>
