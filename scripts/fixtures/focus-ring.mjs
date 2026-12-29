/**
 * How many of the first 6 pixels from the middle of each edge of an element have focusBorder's color: its focus ring as
 * drawn, less what covers it.
 */
export async function focusRingSides(page, element) {
  const box = await element.boundingBox()
  const left = Math.round(box.x), top = Math.round(box.y), right = Math.round(box.x + box.width), bottom = Math.round(box.y + box.height)
  const image = await page.screenshot({ scale: 'css', clip: { x: left, y: top, width: right - left, height: bottom - top } })
  return page.evaluate(async image => {
    const probe = document.body.appendChild(document.createElement('span'))
    probe.style.color = 'var(--varia-focusBorder)'
    const rgb = getComputedStyle(probe).color.match(/\d+/g).slice(0, 3).map(Number)
    probe.remove()
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), char => char.charCodeAt(0))])), { width, height } = bitmap
    const context = new OffscreenCanvas(width, height).getContext('2d')
    context.drawImage(bitmap, 0, 0)
    const ring = (x, y, w, h) => {
      const { data } = context.getImageData(x, y, w, h)
      return Array.from({ length: 6 }, (_, at) => rgb.every((value, index) => Math.abs(data[at * 4 + index] - value) <= 8)).filter(Boolean).length
    }
    const x = width >> 1, y = height >> 1
    return { left: ring(0, y, 6, 1), right: ring(width - 6, y, 6, 1), top: ring(x, 0, 1, 6), bottom: ring(x, height - 6, 1, 6) }
  }, image.toString('base64'))
}
