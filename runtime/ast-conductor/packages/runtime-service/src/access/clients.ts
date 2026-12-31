import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFileSync, closeSync, constants, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { ServiceFault } from '../host/owner.js'

const PAIR_TTL_MS = 3 * 60_000
const CLIENT_TTL_MS = 8 * 60 * 60_000
const MAX_CLIENTS = 8
const MAX_STREAMS = 4
const secret = () => randomBytes(32).toString('base64url')

type Session = { readonly id: string; readonly token: string; readonly expiry: NodeJS.Timeout;
  readonly streams: Set<() => void> }

function matches(expected: string, value: string) {
  const bytes = Buffer.from(expected)
  const candidate = Buffer.from(value)
  return bytes.length === candidate.length && timingSafeEqual(bytes, candidate)
}

export class ClientAccess {
  private readonly sessions = new Map<string, Session>()
  private pairing?: { readonly code: string; readonly until: number; readonly attempts: number } | undefined
  private auditFault = false

  constructor(private readonly root: string) {}

  get degraded() { return this.auditFault }

  record(event: string, clientId?: string) {
    const path = join(this.root, 'audit.jsonl')
    try {
      const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
          throw new Error('Unsafe audit file')
        }
        appendFileSync(fd, JSON.stringify({ at: new Date().toISOString(), event, clientId }) + '\n')
      } finally { closeSync(fd) }
    } catch { this.auditFault = true }
  }

  issue() {
    if (this.sessions.size >= MAX_CLIENTS) throw new ServiceFault('AST_CLIENT_LIMIT', 429)
    const id = randomUUID()
    const token = secret()
    const expiry = setTimeout(() => this.revoke(id), CLIENT_TTL_MS).unref()
    this.sessions.set(id, { id, token, expiry, streams: new Set() })
    this.record('client.issued', id)
    return { id, token }
  }

  beginPairing() {
    const code = secret()
    this.pairing = { code, until: Date.now() + PAIR_TTL_MS, attempts: 5 }
    this.record('pair.started')
    return code
  }

  redeem(code: string) {
    const pair = this.pairing
    if (!pair || Date.now() >= pair.until || !matches(pair.code, code)) {
      this.pairing = pair && pair.attempts > 1 && Date.now() < pair.until
        ? { ...pair, attempts: pair.attempts - 1 } : undefined
      this.record('pair.denied')
      throw new ServiceFault('AST_PAIR_DENIED', 403)
    }
    this.pairing = undefined
    const session = this.issue()
    this.record('pair.accepted', session.id)
    return session
  }

  authenticate(header?: string) {
    const client = [...this.sessions.values()].find(s => matches(`Bearer ${s.token}`, header ?? ''))
    if (!client) throw new ServiceFault('AST_CLIENT_UNAUTHORIZED', 401)
    return client.id
  }

  subscribe(id: string, close: () => void) {
    const client = this.sessions.get(id)
    if (!client) throw new ServiceFault('AST_CLIENT_UNAUTHORIZED', 401)
    if (client.streams.size >= MAX_STREAMS) throw new ServiceFault('AST_STREAM_LIMIT', 429)
    client.streams.add(close)
    return () => { client.streams.delete(close) }
  }

  revoke(id: string) {
    const client = this.sessions.get(id)
    if (!client) return
    this.sessions.delete(id)
    clearTimeout(client.expiry)
    this.record('client.revoked', id)
    for (const close of client.streams) close()
  }

  clear() {
    this.pairing = undefined
    for (const id of this.sessions.keys()) this.revoke(id)
  }
}
