import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { normalizeProxyServer, proxySignInLimits, type ProxySignInState } from '../../../shared/network'

/** What the section says about where the sign-in is kept, and whether it is for the proxy the routes use now (`server`:
 *  the Proxy server, normalized, when a route goes to it; undefined for the proxies the system names). */
export function proxySignInStatus(state: ProxySignInState | undefined, server?: string): string {
  if (!state) return ''
  if (state.kept === 'none') return state.locked ? 'A saved proxy sign-in cannot be read until the operating system\'s key store is unlocked. Remove deletes it.' : 'No proxy sign-in.'
  const at = state.proxy ? ` at ${state.proxy}` : ''
  const kept = state.kept === 'saved' ? `Saved for ${state.user}${at}, protected by the operating system.`
    : state.canSave ? `Kept for ${state.user}${at} until Varia SQL Manager quits: it could not be saved.`
    : `Kept for ${state.user}${at} until Varia SQL Manager quits: the operating system has no key store to protect a saved sign-in.`
  if (server === state.proxy) return kept
  return server !== undefined
    ? `${kept} It is not sent to ${server}, which Proxy server names now: save the sign-in again for it.`
    : `${kept} It answers only ${state.proxy}, which no route uses now: save the sign-in again for the system's proxies.`
}

/** Whether a blank password keeps the one held: the same user name and proxy. */
export const keepsProxyPassword = (state: ProxySignInState | undefined, user: string, password: string, server: string | undefined): boolean =>
  !!state?.hasPassword && user.trim() === state.user && password === '' && state.proxy === server

/** What Save sends: the proxy the routes use (none for the system's), and the password only when one is typed; main keeps
 *  the held one for the same user name and proxy, and asks again otherwise. */
export const proxySignInSave = (user: string, password: string, server: string | undefined): { user: string; password?: string; proxy?: string } =>
  ({ user: user.trim(), ...password ? { password } : {}, ...server ? { proxy: server } : {} })

/**
 * Options › Environment › Network's Proxy sign-in: a user name and password for a proxy that asks for them, which main keeps
 * apart from settings.json as OS-protected ciphertext (src/main/proxy-credentials.ts). Save and Remove act at once, not on
 * OK, as a password is not a setting; the password never comes back to the page.
 */
export function ProxySignInSection({ server: typed, usesServer }: { readonly server: string; readonly usesServer: boolean }) {
  // The sign-in is saved for the Proxy server as typed (applied on OK or not) when a route goes to it, and goes only to
  // that proxy; otherwise it is for the proxies the system names.
  const server = usesServer ? normalizeProxyServer(typed) : undefined
  // What had focus when Save or Remove ran, given back once it is done (a disabled button drops it); else the user name.
  const focused = useRef<HTMLElement | null>(null)
  const userField = useRef<HTMLInputElement | null>(null)
  const [state, setState] = useState<ProxySignInState>()
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    let live = true
    void window.varia?.proxySignIn?.().then(result => {
      if (!live) return
      if (result.ok) { setState(result.value); setUser(result.value.user); if (result.value.warning) setMessage(result.value.warning) } else setMessage(result.error)
    }, () => {})
    return () => { live = false }
  }, [])
  // A message from an earlier action gives way to what the section says about the Proxy server typed now.
  useEffect(() => { setMessage('') }, [server])
  useEffect(() => {
    if (busy || !focused.current) return
    const target = focused.current
    focused.current = null
    if (target.matches(':disabled')) userField.current?.focus(); else target.focus()
  }, [busy])
  const keepsPassword = keepsProxyPassword(state, user, password, server)
  const run = async (work: () => Promise<{ ok: true; value: ProxySignInState } | { ok: false; error: string }> | undefined) => {
    setBusy(true)
    try {
      const result = await work()
      if (!result) return
      if (result.ok) { setState(result.value); setUser(result.value.user); setPassword(''); setMessage(result.value.warning ?? proxySignInStatus(result.value, server)) } else setMessage(result.error)
    } catch { setMessage('The proxy sign-in could not be changed.') } finally { setBusy(false) }
  }
  // A blank password keeps the one held for this user and proxy; for another proxy main asks for it again.
  const save = () => { if (user.trim()) void run(() => window.varia?.saveProxySignIn?.(proxySignInSave(user, password, server))) }
  // Enter in these fields saves the sign-in rather than submitting Options; the field keeps focus (read-only while busy).
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (!busy) { focused.current = event.currentTarget; save() } } }
  const remember = (event: { currentTarget: HTMLElement }) => { focused.current = event.currentTarget }
  return <section className="options-group" aria-labelledby="proxy-sign-in-heading">
    <div className="options-section-head">
      <h4 className="options-category" id="proxy-sign-in-heading">Proxy sign-in</h4>
      <p className="options-section-description">For a proxy that asks for a user name and password (Basic, NTLM or Negotiate), for BigQuery and Microsoft Entra sign-in. Save and Remove apply at once.</p>
    </div>
    <div className="options-grid">
      <div className="options-form-row">
        <div className="options-row-meta"><div className="options-row-title"><label className="options-label" htmlFor="proxy-sign-in-user">User name</label></div></div>
        <div className="options-row-controls">
          <input id="proxy-sign-in-user" ref={userField} className="ui-field options-control options-text" type="text" spellCheck={false} autoComplete="off" maxLength={proxySignInLimits.userChars}
            placeholder="user or DOMAIN\user" value={user} readOnly={busy} onChange={event => setUser(event.target.value)} onKeyDown={onKeyDown} />
        </div>
      </div>
      <div className="options-form-row">
        <div className="options-row-meta"><div className="options-row-title"><label className="options-label" htmlFor="proxy-sign-in-password">Password</label></div></div>
        <div className="options-row-controls">
          <input id="proxy-sign-in-password" className="ui-field options-control options-text" type="password" autoComplete="new-password" maxLength={proxySignInLimits.passwordChars}
            placeholder={keepsPassword ? (state?.kept === 'saved' ? 'Saved; type to replace' : 'Kept; type to replace') : ''} value={password} readOnly={busy} onChange={event => setPassword(event.target.value)} onKeyDown={onKeyDown} />
        </div>
      </div>
      <div className="options-form-row options-sign-in-actions">
        {/* Only what Save and Remove did is announced: the rest follows each key typed in Proxy server. */}
        <p className="options-hint">{message || proxySignInStatus(state, server)}</p>
        <p className="visually-hidden" role="status">{message}</p>
        <div className="options-row-controls">
          <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={busy || !user.trim()} onClick={event => { remember(event); save() }}>Save sign-in</button>
          <button type="button" className="ui-button" data-control-variant="secondary" data-control-size="dense" disabled={busy || !state || (state.kept === 'none' && !state.locked)} onClick={event => { remember(event); void run(() => window.varia?.removeProxySignIn?.()) }}>Remove</button>
        </div>
      </div>
    </div>
  </section>
}
