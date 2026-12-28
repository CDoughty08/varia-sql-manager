import { useEffect, useId, useRef, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { trapFocus } from '../trap-focus'
import DialogFooter from '../kit/DialogFooter'
import type { DisconnectChoice, DisconnectPrompt, DisconnectPromptServer, DisconnectPromptService, DisconnectPromptTab } from './DisconnectPromptService'

/** Mount once in the main window; the shared service also accepts commands from popouts. */
export default function DisconnectDialog({ service }: { readonly service: DisconnectPromptService }) {
  const prompt = useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot)
  return prompt ? <Prompt prompt={prompt} answer={choice => service.answer(prompt.promptId, choice)} /> : null
}

function Tabs({ tabs, label }: { readonly tabs: readonly DisconnectPromptTab[]; readonly label: string }) {
  return <ul aria-label={label}>{tabs.map(tab => <li key={tab.id}>{tab.name}{tab.dirty ? ' — unsaved changes' : ''}{tab.running ? ' — running' : tab.unsent ? ' — not sent yet' : ''}</li>)}</ul>
}

/** The multi-server and Cross-Engine tabs that lose the server as a target. */
function TargetOf({ server, label }: { readonly server: DisconnectPromptServer; readonly label: string }) {
  const { targetOf } = server
  return targetOf?.length ? <><p>{targetOf.length === 1 ? 'This multi-server tab uses it and stays open:' : 'These multi-server tabs use it and stay open:'}</p><Tabs tabs={targetOf} label={label} /></> : null
}

function Prompt({ prompt, answer }: { readonly prompt: DisconnectPrompt; readonly answer: (choice: DisconnectChoice) => void }) {
  const titleId = useId(), descriptionId = useId()
  const cancel = useRef<HTMLButtonElement>(null)
  const origin = useRef(focusToReturn())
  useEffect(() => { cancel.current?.focus() }, [prompt.promptId])
  useEffect(() => () => returnFocusTo(origin.current), [])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); answer('cancel') }
    // Enter on explanatory text is safe too; a focused button retains its ordinary activation behavior.
    else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) { event.preventDefault(); answer('cancel') }
  }
  const { servers, folder } = prompt, only = servers.length === 1 ? servers[0]! : undefined
  const tabs = servers.flatMap(server => server.tabs), targetOf = servers.flatMap(server => server.targetOf ?? []), listed = [...tabs, ...targetOf]
  const running = listed.some(tab => tab.running && !tab.job), job = tabs.some(tab => tab.job), unsent = listed.some(tab => tab.unsent)
  // Beside other running queries the next box always asks (rememberedJobAnswer).
  const remembered = running ? undefined : prompt.jobs
  return createPortal(<div className="modal-backdrop"><div className="connection-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} tabIndex={-1} onKeyDown={keyDown}>
    <div className="connection-heading"><h2 id={titleId}>Disconnect {only ? only.name : `${servers.length} connections${folder ? ` in ${folder}` : ''}`}?</h2></div>
    <div className="connection-scroll" id={descriptionId}>
      {only
        ? <><p>{only.tabs.length === 1 ? 'This query tab uses' : 'These query tabs use'} the connection:</p><Tabs tabs={only.tabs} label="Affected query tabs" /><TargetOf server={only} label="Multi-server query tabs" /></>
        : <><p>These connections and their query tabs are affected:</p>
          <ul className="disconnect-servers" aria-label="Affected connections">{servers.map(server => <li key={server.targetId}>{server.name}{server.tabs.length ? <Tabs tabs={server.tabs} label={`Query tabs of ${server.name}`} /> : server.targetOf?.length ? ' — no query tabs of its own' : ' — no query tabs'}<TargetOf server={server} label={`Multi-server query tabs that use ${server.name}`} /></li>)}</ul></>}
      <p><strong>Keep Tabs</strong> leaves query tabs open with their text and results.</p>
      <p><strong>Close Query Tabs</strong> asks about unsaved changes first.</p>
      {running && <p>Running queries are canceled once you confirm. Statements that already completed may have taken effect.</p>}
      {job && <p>{remembered === 'cancel' ? 'Running BigQuery jobs are canceled, as you chose before.' : remembered === 'leave' ? 'Running BigQuery jobs are left running, as you chose before.'
        : 'You choose next whether to cancel a running BigQuery job or leave it running.'}</p>}
      {unsent && <p>Queries that are not sent yet are stopped, so nothing of them runs.</p>}
      {/* A tab with a running job is asked about only through its job. */}
      {tabs.some(tab => !tab.job) && <p>You will be asked about open transactions.</p>}
    </div>
    <DialogFooter wrap trailing={<>
      <button type="button" className="primary" onClick={() => answer('keep-tabs')}>Disconnect and Keep Tabs</button>
      <button type="button" onClick={() => answer('close-query-tabs')}>Disconnect and Close Query Tabs</button>
      <button type="button" ref={cancel} onClick={() => answer('cancel')}>Cancel</button>
    </>} />
  </div></div>, document.body)
}
