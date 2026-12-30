// Preloads and caches the PixiJS SsisCanvasEngine module so opening a package mounts the canvas synchronously.
import type { SsisCanvasEngine } from './SsisCanvasEngine'

export type SsisCanvasEngineClass = typeof SsisCanvasEngine

let cachedEngine: SsisCanvasEngineClass | undefined
let pendingLoad: Promise<SsisCanvasEngineClass> | undefined

/** Returns the cached engine constructor if already loaded, avoiding an async tick on package open/reopen. */
export function getLoadedCanvasEngine(): SsisCanvasEngineClass | undefined {
  return cachedEngine
}

/** Loads the canvas engine module once (deduplicated across concurrent callers) and caches the constructor. */
export function loadCanvasEngine(): Promise<SsisCanvasEngineClass> {
  if (cachedEngine) return Promise.resolve(cachedEngine)
  if (!pendingLoad) {
    pendingLoad = import('./SsisCanvasEngine').then(mod => {
      cachedEngine = mod.SsisCanvasEngine
      return cachedEngine
    }, err => {
      pendingLoad = undefined
      throw err
    })
  }
  return pendingLoad
}

/** Warms the canvas engine chunk in the background (e.g. as soon as an SSIS solution opens). */
export function preloadCanvasEngine(): void {
  if (cachedEngine || pendingLoad) return
  void loadCanvasEngine().catch(() => {})
}

/** Test-only hook to clear the cached constructor between isolated module-mock tests. */
export function resetCanvasEngineLoaderForTests(): void {
  cachedEngine = undefined
  pendingLoad = undefined
}
