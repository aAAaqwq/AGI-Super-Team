import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import staticAssets from '@fastify/static'
import Fastify, { type FastifyRequest } from 'fastify'
import helmet from '@fastify/helmet'
import limit from '@fastify/rate-limit'
import { fastifySSE as sse } from '@fastify/sse'
import { PublicRunEventSchema, TurnSubmitBodySchema, TurnSubmitMetadataSchema } from '@ast/contracts/service'
import { ServiceFault } from '../host/owner.js'
import type { ClientAccess } from '../access/clients.js'
import type { Workbench } from '../turns/workbench.js'

interface Dependencies {
  readonly webRoot?: string
  readonly simulatedModel?: boolean
  readonly access: ClientAccess
  readonly desk: Pick<Workbench,
    | 'catalog'
    | 'list'
    | 'submit'
    | 'snapshot'
    | 'receipt'
    | 'stream'
    | 'cancel'>
}

const api = '/api/v1'
function checkOrigin(req: FastifyRequest, origin: string) {
  const { host, origin: source } = req.headers
  if (`http://${host}` !== origin || (source !== undefined && source !== origin)) {
    throw new ServiceFault('AST_BAD_ORIGIN', 403)
  }
  if (req.method === 'GET' || req.method === 'HEAD') return
  if (source !== origin || req.headers['x-ast-client'] !== '1' ||
    req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new ServiceFault('AST_BAD_ORIGIN', 403)
  }
}

function publicFailure(error: unknown): ServiceFault {
  if (error instanceof ServiceFault) return error
  if (error instanceof Error && 'statusCode' in error) {
    if (error.statusCode === 400) return new ServiceFault('AST_SCHEMA_INVALID', 400)
    if (error.statusCode === 413) return new ServiceFault('AST_MESSAGE_TOO_LONG', 413)
  }
  return new ServiceFault('AST_SERVICE_FAILURE', 500)
}

function badInput(): never { throw new ServiceFault('AST_SCHEMA_INVALID', 400) }

export async function createHttp({ access, desk, webRoot, simulatedModel }: Dependencies) {
  const app = Fastify({ logger: false, bodyLimit: 32_768, requestTimeout: 15_000, trustProxy: false })
  const clients = new WeakMap<FastifyRequest, string>()
  app.setErrorHandler((error, req, reply) => {
    const failure = publicFailure(error)
    access.record(failure.code, clients.get(req))
    reply.code(failure.status).send({ error: failure.code, requestId: req.id })
  })
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'AST_NOT_FOUND' }))
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    const address = app.server.address()
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
      throw new ServiceFault('AST_LISTENER_INVALID', 403)
    }
    checkOrigin(req, `http://127.0.0.1:${address.port}`)
    const route = req.routeOptions.url
    if (route?.startsWith(api) && route !== `${api}/pair`) {
      clients.set(req, access.authenticate(req.headers.authorization))
    }
  })
  await app.register(helmet, {
    enableCSPNonces: true, strictTransportSecurity: false,
    contentSecurityPolicy: { useDefaults: false, directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"],
      imgSrc: ["'self'"], connectSrc: ["'self'"], frameAncestors: ["'none'"],
      objectSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"],
    } },
    referrerPolicy: { policy: 'no-referrer' }, frameguard: { action: 'deny' },
  })
  await app.register(limit, { max: 180, timeWindow: '1 minute', keyGenerator: req => clients.get(req) ?? req.ip,
    errorResponseBuilder: () => new ServiceFault('AST_RATE_LIMIT', 429) })
  await app.register(sse, { heartbeatInterval: 15_000, closeOnShutdown: true })
  app.addHook('onClose', async () => access.clear())
  if (webRoot) {
    const html = readFileSync(join(webRoot, 'index.html'), 'utf8')
    const page = simulatedModel ? html.replace('<head>', '<head><meta name="ast-managed-simulation" content="1">') : html
    app.get('/', (_req, reply) => reply.type('text/html; charset=utf-8')
      .send(page.replaceAll('<script ', `<script nonce="${reply.cspNonce.script}" `)))
    await app.register(staticAssets, { root: join(webRoot, 'assets'), prefix: '/assets/', index: false })
  }
  app.get('/health', () => ({ ready: true }))
  app.post(`${api}/pair`, { config: { rateLimit: { max: 16, timeWindow: '1 minute' } } }, req => {
    const body = req.body
    if (!body || typeof body !== 'object' || !('code' in body) || typeof body.code !== 'string') badInput()
    return access.redeem(body.code)
  })
  app.get(`${api}/runs`, () => {
    let historyIncomplete = false
    const runs = desk.list(() => { historyIncomplete = true })
    return { runs, catalog: desk.catalog(), auditDegraded: access.degraded, historyIncomplete }
  })
  app.post(`${api}/turns`, { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, (req, reply) => {
    const body = TurnSubmitBodySchema.safeParse(req.body)
    const meta = TurnSubmitMetadataSchema.safeParse({ requestId: req.headers['x-request-id'],
      idempotencyKey: req.headers['idempotency-key'] })
    if (!body.success || !meta.success) badInput()
    const result = desk.submit(body.data, meta.data)
    access.record('turn.accepted', clients.get(req))
    return reply.code(202).send(result)
  })
  type Target = { Params: { id: string } }
  app.get<Target>(`${api}/runs/:id`, req => desk.snapshot(req.params.id))
  app.get<Target>(`${api}/runs/:id/receipt`, req => desk.receipt(req.params.id))
  app.post<Target>(`${api}/runs/:id/cancel`, (req, reply) => {
    desk.cancel(req.params.id)
    access.record('turn.cancel', clients.get(req))
    return reply.code(202).send({ accepted: true })
  })
  app.get<Target>(`${api}/runs/:id/events`, { sse: true }, async (req, reply) => {
    const cursor = Number(req.headers['last-event-id'] ?? 0)
    if (!Number.isSafeInteger(cursor) || cursor < 0) badInput()
    const id = access.authenticate(req.headers.authorization)
    const events = desk.stream(req.params.id, cursor)
    const release = access.subscribe(id, () => reply.sse.close())
    reply.sse.onClose(() => { release(); void events.return() })
    try {
      for await (const event of events) {
        if (!reply.sse.isConnected) break
        await reply.sse.send({ id: String(event.seq), data: PublicRunEventSchema.parse(event) })
      }
    } finally { release() }
  })
  return app
}
