// Crisp text rasterization, world pixel-snapping, and label pool helpers shared across Varia's PixiJS canvases.
import { CanvasTextMetrics, Container, Text, TextStyle } from 'pixi.js'
import type { Camera } from '../plans/geometry'
import { LabelPool } from '../plans/labels'

export type MeasureTextWidth = (text: string, style: TextStyle) => number

export interface PixiWorldLike {
  readonly position: { set(x: number, y: number): void }
  readonly scale: { set(x: number, y?: number): void }
}

const defaultMeasureTextWidth: MeasureTextWidth = (text, style) => CanvasTextMetrics.measureText(text, style).width

/**
 * Computes the 2D canvas rasterization resolution for crisp text at any display scale and zoom level.
 * Never clamps `< 1` zoom scales up to `1`: letting the 2D font hinter rasterize directly at
 * `rendererResolution * cameraScale` avoids WebGL bilinear downscaling blur when zoomed out.
 */
export function computeTextResolution(rendererResolution: number, cameraScale: number): number {
  const raw = rendererResolution * cameraScale
  if (!Number.isFinite(raw) || raw <= 0) return 0.25
  return Math.max(0.25, Math.min(4, raw))
}

const zoomResolutionBuckets = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const

/**
 * Quantizes the text rasterization resolution to a small set of coarse buckets during active
 * interactive zooming so wheel/pinch gestures reuse cached label textures instead of re-rasterizing
 * every visible label on every frame. Callers revert to exact `computeTextResolution` once zoom settles.
 */
export function quantizeTextResolution(rendererResolution: number, cameraScale: number): number {
  const exact = computeTextResolution(rendererResolution, cameraScale)
  let best: number = zoomResolutionBuckets[0]
  let bestDelta = Math.abs(exact - best)
  for (let i = 1; i < zoomResolutionBuckets.length; i++) {
    const candidate = zoomResolutionBuckets[i]
    const delta = Math.abs(exact - candidate)
    if (delta < bestDelta) { best = candidate; bestDelta = delta }
  }
  return best
}

/**
 * Applies the camera transform to a Pixi world container while snapping its translation to exact
 * physical device pixels (`Math.round(offset * res) / res`) so thin lines, icons, and labels stay razor-sharp.
 */
export function snapWorldPosition(world: PixiWorldLike, camera: Camera, rendererResolution: number): void {
  const res = Number.isFinite(rendererResolution) && rendererResolution > 0 ? rendererResolution : 1
  world.position.set(Math.round(camera.x * res) / res, Math.round(camera.y * res) / res)
  world.scale.set(camera.scale)
}

/** Creates a bounded `LabelPool<Text>` with `roundPixels: true` attached to `layer`. */
export function createCrispLabelPool(layer: Container, defaultStyle: TextStyle, maxSize = 128): LabelPool<Text> {
  return new LabelPool<Text>(
    () => {
      const sprite = new Text({ text: '', style: defaultStyle, roundPixels: true })
      layer.addChild(sprite)
      return sprite
    },
    sprite => { sprite.visible = false },
    sprite => sprite.destroy(),
    maxSize
  )
}

/**
 * Places a pooled Pixi `Text` sprite cleanly on integer coordinates with `roundPixels: true` and `anchor (0, 0)`.
 * Centered/right-aligned labels compute their left edge using `measureWidth` and `Math.round(...)` instead of
 * fractional anchors so odd-width labels never land on `.5 px` boundaries.
 */
export function placeCrispLabel(
  sprite: Text,
  text: string,
  x: number,
  y: number,
  style: TextStyle,
  textResolution: number,
  anchorX = 0,
  measureWidth: MeasureTextWidth = defaultMeasureTextWidth,
  alpha = 1
): void {
  if (!sprite.roundPixels) sprite.roundPixels = true
  const anchor = (sprite as { anchor?: { x: number; y: number; set(x: number, y?: number): void } }).anchor
  if (anchor && (anchor.x !== 0 || anchor.y !== 0)) anchor.set(0, 0)
  if (sprite.alpha !== alpha) sprite.alpha = alpha
  if (sprite.text !== text) sprite.text = text
  if (sprite.style !== style) sprite.style = style
  if (sprite.resolution !== textResolution) sprite.resolution = textResolution
  const offsetX = anchorX ? measureWidth(text, style) * anchorX : 0
  sprite.position.set(Math.round(x - offsetX), Math.round(y))
  sprite.visible = true
}

/**
 * Pixi 8 keeps a `null` entry in `canvasText._activeTextures` for every released text/style/resolution key,
 * so zooming or live counter updates would otherwise leave unbounded null keys until disposal.
 */
export function prunePixiTextCache(app: { readonly renderer?: unknown }): void {
  const cache = (app.renderer as { canvasText?: { _activeTextures?: Record<string, unknown> | null } } | undefined)?.canvasText?._activeTextures
  if (!cache) return
  for (const key in cache) if (cache[key] === null) delete cache[key]
}
