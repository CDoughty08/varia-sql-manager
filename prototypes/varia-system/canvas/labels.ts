// The texts on the canvas. A text is a picture that the processor draws and the graphics card keeps, so many new ones at
// once cost frames. This layer makes a limited number per frame. The rest follows in the next frames, and `waiting` says
// how many a viewer could already see missing.
import { Container, Text, type TextStyle } from 'pixi.js'

export const perFrame = 24
const sparesKept = 512

interface Shown { readonly sprite: Text; round: number }
interface Wanted { readonly key: string; readonly text: string; readonly x: number; readonly y: number; readonly style: TextStyle; readonly resolution: number }

export class LabelLayer {
  readonly layer = new Container({ isRenderGroup: true })
  private readonly shown = new Map<string, Shown>()
  private readonly spare: Text[] = []
  private missing: Wanted[] = []
  private soon: Wanted[] = []
  private blurred: Wanted[] = []
  private round = 0
  /** Texts that should be on the screen in this frame and are not. */
  waiting = 0

  begin(): void { this.round++; this.missing = []; this.soon = []; this.blurred = [] }

  /** Asks for a text. `visible` is false for one that is only near the screen. */
  want(wanted: Wanted, visible: boolean): void {
    const shown = this.shown.get(wanted.key)
    if (!shown) { (visible ? this.missing : this.soon).push(wanted); return }
    shown.round = this.round
    shown.sprite.position.set(wanted.x, wanted.y)
    if (shown.sprite.resolution !== wanted.resolution || shown.sprite.text !== wanted.text) this.blurred.push(wanted)
  }

  /** Makes the most urgent texts, puts away the ones nobody asked for, and returns whether another frame is needed. */
  end(): boolean {
    for (const [key, { sprite, round }] of this.shown) if (round !== this.round) {
      this.shown.delete(key)
      if (this.spare.length < sparesKept) { sprite.visible = false; this.spare.push(sprite) } else sprite.destroy()
    }
    const all = [...this.missing, ...this.soon, ...this.blurred], now = all.slice(0, perFrame)
    for (const { key, text, x, y, style, resolution } of now) {
      let shown = this.shown.get(key)
      if (!shown) {
        const sprite = this.spare.pop() ?? this.layer.addChild(new Text({ text: '', style, roundPixels: true }))
        shown = { sprite, round: this.round }
        this.shown.set(key, shown)
      }
      const { sprite } = shown
      if (sprite.style !== style) sprite.style = style
      if (sprite.text !== text) sprite.text = text
      if (sprite.resolution !== resolution) sprite.resolution = resolution
      sprite.position.set(x, y)
      sprite.visible = true
    }
    this.waiting = Math.max(0, this.missing.length - perFrame)
    return all.length > now.length
  }

  keys(): string[] { return [...this.shown.keys()] }
}
