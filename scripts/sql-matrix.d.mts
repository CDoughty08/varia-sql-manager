export interface SqlMatrixOptions { versions: string[], suites: string[], all: boolean, build: boolean, keep: boolean, serial: boolean, committed: boolean, distro: string | null, inWsl: boolean }
export const images: Record<'2017' | '2019' | '2022' | '2025', string>
export const defaultVersions: string[]
export const defaultSuites: string[]
export function portOf(version: string): number
export function containerOf(version: string): string
export function parseArgs(argv: string[]): SqlMatrixOptions
export function password(): string
export function runArgs(version: string): string[]
export function testArgs(options: SqlMatrixOptions): string[]
export function testEnv(base: Record<string, string | undefined>, version: string, secret: string): Record<string, string | undefined>
export function poll(options: { signsIn: () => boolean, running: () => boolean | null, stop: { stopped: boolean }, timeoutMs: number, wait?: (ms: number) => Promise<void>, now?: () => number }): Promise<'up' | 'exited' | 'timeout' | 'stopped'>
export function keptHint(tool: string, options: SqlMatrixOptions): string
