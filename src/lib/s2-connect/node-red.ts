import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import type { ClientOptions } from 'ws'
import { NodeRedApp, NodeRedStatus } from '../../types/node-red'
import { S2CemConfigNode } from '../../types/config-nodes'
import { S2WebSocketConnection, S2WebSocketTransport, S2WebSocketTransportOptions } from '../transport/websocket'
import { initiateSession, NotPairedError, pair, Pairing } from './client'
import { tlsOptions } from './https'
import { nodeIdProblem, PairingStore } from './store'

type PairingState = 'pairing' | 'paired' | 'failed'

// Tells deployed transports about pairing done from the editor: 'state' (resourceId, PairingState).
// One listener per transport, and a tab may hold many.
const pairingEvents = new EventEmitter().setMaxListeners(0)

// Pairing and session initiation of one RM run one after the other: both replace its stored pairing.
const queues = new Map<string, Promise<unknown>>()
function queued<T> (resourceId: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(resourceId) || Promise.resolve()).catch(() => {}).then(task)
  queues.set(resourceId, run)
  return run
}

const NOT_PAIRED: NodeRedStatus = { fill: 'grey', shape: 'ring', text: 'not paired' }

function pairingStore (RED: NodeRedApp): PairingStore {
  return new PairingStore(path.join(RED.settings?.userDir || path.join(os.homedir(), '.node-red'), '.s2'))
}

interface PairRequest {
  pairingUrl: string
  pairingCode: string
  rm: { id: string, brand?: string, modelName?: string, userDefinedName?: string }
}

/** Lets the editor pair an RM with the CEM of an s2-cem-config, and show the RM's pairing. */
export function registerPairingApi (RED: NodeRedApp): void {
  const store = pairingStore(RED)

  RED.httpAdmin.post('/s2/s2-connect/pair', RED.auth.needsPermission('s2-cem-config.write'), function (req, res) {
    const { pairingUrl, pairingCode, rm } = req.body as PairRequest
    const problem = nodeIdProblem(rm?.id)
    if (problem) {
      res.status(400).json({ error: problem })
      return
    }
    pairingEvents.emit('state', rm.id, 'pairing')
    // Some CEMs refuse an empty brand or model name, as they show both to the user.
    queued(rm.id, async () => {
      const result = await pair(pairingUrl, String(pairingCode), {
        id: rm.id,
        brand: rm.brand || 'Node-RED',
        type: 'RM',
        modelName: rm.modelName || 'Node-RED',
        userDefinedName: rm.userDefinedName || undefined,
        role: 'RM'
      })
      store.save(rm.id, result)
      return result
    }).then((result) => {
      // Answered first: the pairing is saved, whatever a deployed node then makes of it.
      res.json({ pairingUrl, server: result.server })
      pairingEvents.emit('state', rm.id, 'paired')
    }, (err: Error) => {
      res.status(400).json({ error: err.message })
      pairingEvents.emit('state', rm.id, 'failed')
    })
  })

  RED.httpAdmin.get('/s2/s2-connect/pairing/:resourceId', RED.auth.needsPermission('s2-cem-config.read'), function (req, res) {
    const resourceId = req.params?.resourceId
    const found = nodeIdProblem(resourceId) ? undefined : store.load(resourceId as string)
    res.json(found ? { pairingUrl: found.pairingUrl, server: found.server } : {})
  })
}

/** The S2 Connect sessions of a node whose CEM config uses S2 Connect; none for a plain WebSocket URL. */
export function s2ConnectFor (RED: NodeRedApp, cemConfig: S2CemConfigNode, resourceId: string): S2ConnectSessions | undefined {
  return cemConfig.connection === 's2connect' ? new S2ConnectSessions(RED, resourceId, cemConfig.pairingUrl) : undefined
}

/**
 * The S2 Connect sessions of one RM with the CEM at pairingUrl, for a WebSocket transport: each
 * connection attempt initiates a new session.
 */
export class S2ConnectSessions {
  private readonly store: PairingStore
  private listener: ((resourceId: string, state: PairingState) => void) | undefined
  private setStatus: ((status: NodeRedStatus) => void) | undefined

  constructor (RED: NodeRedApp, private readonly resourceId: string, readonly pairingUrl: string) {
    this.store = pairingStore(RED)
  }

  transportOptions (reconnectInterval: number): S2WebSocketTransportOptions {
    return { url: this.pairingUrl, reconnectInterval, resolveConnection: this.resolveConnection }
  }

  private paired (): Pairing | undefined {
    const pairing = this.store.load(this.resourceId)
    return pairing?.pairingUrl === this.pairingUrl ? pairing : undefined
  }

  readonly resolveConnection = (): Promise<S2WebSocketConnection> => queued(this.resourceId, async () => {
    const pairing = this.paired()
    if (!pairing) throw new NotPairedError('Not paired with this CEM')
    let details: Record<string, unknown>
    try {
      details = await initiateSession(pairing, this.resourceId, ['WebSocket'], (p) => this.store.save(this.resourceId, p))
    } catch (err) {
      // So the editor shows it too: the CEM ended the pairing.
      if (err instanceof NotPairedError) {
        this.store.remove(this.resourceId)
      } else {
        // No WebSocket opened, so no close event sets a status: the transport retries.
        this.setStatus?.({ fill: 'red', shape: 'ring', text: 'session setup failed, retrying' })
      }
      throw err
    }
    const url = String(details.websocketUrl)
    // The token authorizes the session, so it must not travel unencrypted.
    if (!url.startsWith('wss://')) throw new Error(`The CEM gave ${url} for the session, not a wss:// URL`)
    return {
      url,
      // ws hands its options to tls.connect, but types checkServerIdentity differently.
      options: { headers: { Authorization: `Bearer ${details.websocketToken}` }, ...tlsOptions({ ca: pairing.ca }) as ClientOptions }
    }
  })

  /** Connects the transport now if paired, else once paired from the editor. */
  connectWhenPaired (transport: S2WebSocketTransport, setStatus: (status: NodeRedStatus) => void): void {
    if (nodeIdProblem(this.resourceId)) {
      setStatus({ fill: 'red', shape: 'dot', text: 'resource ID not a UUID' })
      return
    }
    this.setStatus = setStatus
    let waiting = !this.paired()
    this.listener = (resourceId, state) => {
      // A transport that isn't waiting shows its connection, and picks up a new pairing on its
      // next connection attempt.
      if (resourceId !== this.resourceId || !waiting) return
      try {
        if (state === 'pairing') {
          setStatus({ fill: 'yellow', shape: 'ring', text: 'pairing...' })
        } else if (state === 'failed') {
          setStatus({ fill: 'red', shape: 'ring', text: 'pairing failed' })
        } else if (this.paired()) {
          waiting = false
          setStatus({ fill: 'yellow', shape: 'ring', text: 'paired, connecting...' })
          transport.connect()
        } else {
          // Paired from the editor with a pairing URL this node doesn't have yet
          setStatus({ fill: 'grey', shape: 'ring', text: 'paired with another pairing URL: deploy' })
        }
      } catch (err) {
        // Such as an unreadable pairing file; the other nodes' listeners must still run
        setStatus({ fill: 'red', shape: 'ring', text: `pairing: ${(err as Error).message}` })
      }
    }
    pairingEvents.on('state', this.listener)
    transport.on('error', (err: Error) => {
      if (!(err instanceof NotPairedError)) return
      waiting = true
      transport.disconnect()
      setStatus(NOT_PAIRED)
    })
    if (waiting) {
      setStatus(NOT_PAIRED)
    } else {
      transport.connect()
    }
  }

  stop (): void {
    if (this.listener) pairingEvents.removeListener('state', this.listener)
  }
}
