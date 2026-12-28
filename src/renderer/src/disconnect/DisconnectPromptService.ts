import { SnapshotStore } from '../core/store'
import type { Disposable } from '../core/types'

export type DisconnectChoice = 'keep-tabs' | 'close-query-tabs' | 'cancel'
export interface DisconnectPromptTab { readonly id: string; readonly name: string; readonly dirty: boolean; readonly running: boolean; /** Waiting in its checks or prompts, with nothing sent. */ readonly unsent?: true; /** What runs is a BigQuery job, which can be left running. */ readonly job?: true }
export interface DisconnectPromptServer { readonly targetId: string; readonly name: string; readonly tabs: readonly DisconnectPromptTab[]; /** Multi-server and Cross-Engine tabs that have it among their targets: whatever the answer, they stay open. */ readonly targetOf?: readonly DisconnectPromptTab[] }
/** One question, for one connection or for all that one command disconnects (then `folder` is the folder it named, if any). */
export interface DisconnectPromptRequest { readonly servers: readonly DisconnectPromptServer[]; readonly folder?: string; /** What becomes of BigQuery jobs without asking, where the user had that remembered. */ readonly jobs?: 'cancel' | 'leave' }
export interface DisconnectPrompt extends DisconnectPromptRequest { readonly promptId: number }
interface PendingPrompt { readonly prompt: DisconnectPrompt; readonly resolve: (choice: DisconnectChoice) => void }

const frozen = (tabs: readonly DisconnectPromptTab[]) => Object.freeze(tabs.map(tab => Object.freeze({ ...tab })))

/** One workbench owns this service, including when a command originates in a popout. No connection state lives here. */
export class DisconnectPromptService extends SnapshotStore<DisconnectPrompt | undefined> implements Disposable {
  private readonly queue: PendingPrompt[] = []
  private sequence = 0
  private disposed = false
  constructor() { super(undefined) }

  request(request: DisconnectPromptRequest): Promise<DisconnectChoice> {
    if (this.disposed) return Promise.resolve('cancel')
    const prompt = Object.freeze({ ...request, promptId: ++this.sequence,
      servers: Object.freeze(request.servers.map(server => Object.freeze({ ...server, tabs: frozen(server.tabs), ...server.targetOf ? { targetOf: frozen(server.targetOf) } : {} }))) })
    return new Promise(resolve => {
      this.queue.push({ prompt, resolve })
      if (this.queue.length === 1) this.publish(prompt)
    })
  }

  /** A delayed event from a dismissed dialog cannot answer the next prompt. */
  answer(promptId: number, choice: DisconnectChoice): boolean {
    const pending = this.queue[0]
    if (!pending || pending.prompt.promptId !== promptId) return false
    this.queue.shift()
    this.publish(this.queue[0]?.prompt)
    pending.resolve(choice)
    return true
  }

  /** Resolves every queued prompt as Cancel without disposing the service (e.g. after a shell render fault). */
  cancelAll(): void {
    const pending = this.queue.splice(0)
    if (!pending.length) return
    this.publish(undefined)
    for (const item of pending) item.resolve('cancel')
  }

  dispose(): void {
    this.disposed = true
    const pending = this.queue.splice(0)
    this.publish(undefined)
    for (const item of pending) item.resolve('cancel')
    this.clearListeners()
  }
}
