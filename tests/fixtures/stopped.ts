import { expect } from 'vitest'

/** A run the user stopped: its message has the stop icon in the warning colour and is no alarm. */
export function expectStopped(html: string, message: string): void {
  const box = html.slice(html.indexOf('data-tone="warning"'), html.indexOf(message) + message.length)
  expect(box).toMatch(/^data-tone="warning"/)
  expect(box).toContain('codicon-stop-circle')
  expect(box).toContain('role="status"')
  expect(html).not.toContain('role="alert"')
}
