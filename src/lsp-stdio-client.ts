/**
 * Minimal LSP client over a real child process, for tests that have to observe
 * the SERVER rather than a function it calls.
 *
 * Containment is a property of the server as configured by a client, not of
 * any one module: the root is chosen in `include-settings.ts`, applied in
 * `include-path.ts`, and reported through diagnostics and definition. A unit
 * test that asserts a root is rejected proves the guard exists; only driving
 * the built server over stdio, on a real tree, proves the decision survives
 * the wiring in between.
 *
 * Unlike a bare pipe reader, this answers server-initiated REQUESTS (the
 * watcher registration is one) so the server is never left awaiting a reply
 * that never comes, and it keeps notifications so a test can read the log the
 * server published.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export interface Notification {
  method: string
  params?: unknown
}

interface RpcError {
  code: number
  message: string
}

export class LspStdioClient {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error | RpcError) => void }>()
  readonly notifications: Notification[] = []
  #next = 1
  #buffer = Buffer.alloc(0)
  #stderr = ''
  #failure: Error | undefined
  /** Server-initiated request methods this client answers with an error, as a client that refuses them does. */
  readonly refuse = new Set<string>()

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child
    child.stdout.on('data', (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk])
      this.#drain()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-4096)
    })
    child.on('error', (error) => this.#fail(error))
    child.on('close', (code, signal) => {
      const detail = `LSP server closed (code ${code}, signal ${signal})${this.#stderr ? `: ${this.#stderr}` : ''}`
      if (this.#failure) this.#failure.message = `${this.#failure.message}; ${detail}`
      else this.#fail(new Error(detail))
    })
    child.stdin.on('error', (error) => this.#fail(error))
  }

  /** Spawn `server.js` next to this module, optionally from a given directory. */
  static spawnServer(serverPath: string, cwd?: string): LspStdioClient {
    return new LspStdioClient(
      spawn(process.execPath, [serverPath, '--stdio'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(cwd === undefined ? {} : { cwd }),
      }),
    )
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#failure) return Promise.reject(this.#failure)
    const id = this.#next++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.#pending.delete(id)
        reject(error)
      }
    })
  }

  /** The id the next `request` will carry, for a test that cancels it. */
  get nextId(): number {
    return this.#next
  }

  notify(method: string, params: unknown): void {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  /** Every `window/logMessage` the server published, newest last. */
  logMessages(): string[] {
    return this.notifications
      .filter((item) => item.method === 'window/logMessage')
      .map((item) => String((item.params as { message?: unknown } | undefined)?.message ?? ''))
  }

  /** The server process's exit code, or null while it runs. */
  get exitCode(): number | null {
    return this.#child.exitCode
  }

  async stop(): Promise<void> {
    await this.request('shutdown', null)
    this.notify('exit', null)
    this.#child.kill()
  }

  #send(message: unknown): void {
    if (this.#failure) throw this.#failure
    const body = JSON.stringify(message)
    this.#child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  #fail(error: Error): void {
    if (this.#failure) return
    this.#failure = error
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }

  #drain(): void {
    for (;;) {
      const headerEnd = this.#buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const match = /Content-Length: (\d+)/i.exec(this.#buffer.subarray(0, headerEnd).toString())
      if (!match) throw new Error('LSP response omitted Content-Length')
      const end = headerEnd + 4 + Number(match[1])
      if (this.#buffer.length < end) return
      const message = JSON.parse(this.#buffer.subarray(headerEnd + 4, end).toString()) as {
        id?: number
        result?: unknown
        error?: RpcError
        method?: string
        params?: unknown
      }
      this.#buffer = this.#buffer.subarray(end)
      if (message.method !== undefined) {
        this.notifications.push({ method: message.method, params: message.params })
        // A server-initiated request left unanswered stalls the server's own
        // await, not just this client.
        if (message.id !== undefined && !this.#failure) this.#answerRequest(message.id, message.method)
        continue
      }
      if (message.id === undefined) continue
      const pending = this.#pending.get(message.id)
      if (!pending) continue
      this.#pending.delete(message.id)
      if (message.error) pending.reject(message.error)
      else pending.resolve(message.result)
    }
  }

  #answerRequest(id: number, method: string): void {
    try {
      this.#send(this.refuse.has(method)
        ? { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} refused` } }
        : { jsonrpc: '2.0', id, result: null })
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
}
