// Bounded LRU PixiJS Texture cache for validated component-registered PNG data URIs (PR 3C-6).
// Uses HTMLImageElement (img-src 'self' data:) instead of fetch() to stay strictly compliant with Varia's CSP,
// and owns every ImageSource/Texture lifecycle directly so dispose() and LRU eviction never leak WebGL textures.
import { ImageSource, Texture } from 'pixi.js'
import { isValidExtensionIconDataUrl } from '../../../../shared/ssis-studio/extensions'

export interface DisposableTexture {
  destroy(destroySource?: boolean): void
}

export interface IconImageLike {
  src: string
  decoding?: string
  naturalWidth: number
  naturalHeight: number
  onload: (() => void) | ((ev: Event) => unknown) | null
  onerror: (() => void) | ((ev: Event | string) => unknown) | null
}

type CacheEntry<T extends DisposableTexture> =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly texture: T }
  | { readonly state: 'failed' }

export interface ComponentIconTextureCacheOptions<T extends DisposableTexture = Texture> {
  readonly maxEntries?: number
  readonly onTextureReady?: () => void
  readonly onTextureEvicted?: (texture: T) => void
  readonly createImage?: () => IconImageLike
  readonly createTexture?: (image: IconImageLike) => T
}

export class ComponentIconTextureCache<T extends DisposableTexture = Texture> {
  private readonly entries = new Map<string, CacheEntry<T>>()
  private readonly maxEntries: number
  private readonly onTextureReady: (() => void) | undefined
  private readonly onTextureEvicted: ((texture: T) => void) | undefined
  private readonly createImage: () => IconImageLike
  private readonly createTexture: (image: IconImageLike) => T
  private disposed = false
  private epoch = 0

  constructor(options: ComponentIconTextureCacheOptions<T> = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 128)
    this.onTextureReady = options.onTextureReady
    this.onTextureEvicted = options.onTextureEvicted
    this.createImage = options.createImage ?? (() => new Image())
    this.createTexture = options.createTexture ?? (image => new Texture({
      source: new ImageSource({
        resource: image as HTMLImageElement,
        scaleMode: 'linear'
      })
    }) as unknown as T)
  }

  /**
   * Returns a ready Texture if decoded, or kicks off an async Image decode and returns undefined
   * so the caller seamlessly draws the generic fallback icon until onload triggers a redraw.
   */
  getOrLoad(dataUrl: string | undefined): T | undefined {
    if (this.disposed || !isValidExtensionIconDataUrl(dataUrl)) return undefined

    const existing = this.entries.get(dataUrl)
    if (existing) {
      // Refresh LRU position.
      this.entries.delete(dataUrl)
      this.entries.set(dataUrl, existing)
      return existing.state === 'ready' ? existing.texture : undefined
    }

    this.evictIfNeeded()
    this.entries.set(dataUrl, { state: 'loading' })

    const img = this.createImage()
    const loadEpoch = this.epoch
    img.decoding = 'async'
    img.onload = () => {
      img.onload = null
      img.onerror = null
      if (this.disposed || loadEpoch !== this.epoch) return
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        this.entries.set(dataUrl, { state: 'failed' })
        return
      }
      try {
        const texture = this.createTexture(img)
        if (this.disposed || loadEpoch !== this.epoch) {
          texture.destroy(true)
          return
        }
        // Only store if this URL wasn't evicted while loading.
        if (this.entries.has(dataUrl)) {
          this.entries.delete(dataUrl)
          this.entries.set(dataUrl, { state: 'ready', texture })
          this.onTextureReady?.()
        } else {
          texture.destroy(true)
        }
      } catch {
        if (this.entries.has(dataUrl)) {
          this.entries.set(dataUrl, { state: 'failed' })
        }
      }
    }
    img.onerror = () => {
      img.onload = null
      img.onerror = null
      if (this.disposed || loadEpoch !== this.epoch) return
      if (this.entries.has(dataUrl)) {
        this.entries.set(dataUrl, { state: 'failed' })
      }
    }
    img.src = dataUrl
    return undefined
  }

  get size(): number {
    return this.entries.size
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest?.state === 'ready') {
        try { this.onTextureEvicted?.(oldest.texture) } catch { /* Isolate eviction hook errors. */ }
        try { oldest.texture.destroy(true) } catch { /* Already destroyed. */ }
      }
    }
  }

  /** Destroys GPU textures and invalidates in-flight image decodes across WebGL context release/rehydration without disposing the cache. */
  reset(): void {
    this.epoch++
    for (const entry of this.entries.values()) {
      if (entry.state === 'ready') {
        try { entry.texture.destroy(true) } catch { /* Already destroyed. */ }
      }
    }
    this.entries.clear()
  }

  dispose(): void {
    this.disposed = true
    this.reset()
  }
}
