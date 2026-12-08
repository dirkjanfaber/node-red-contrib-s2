import { NodeRedApp, NodeConfig, NodeRedNode } from '../../types/node-red'
import { S2CemConfigNode, S2RmConfigNode } from '../../types/config-nodes'
import { S2WebSocketTransport } from '../../lib/transport/websocket'
import { S2ConnectSessions } from '../../lib/s2-connect/node-red'
import { publishToDebugSidebar, parseForDebugSidebar } from '../../lib/node-red-debug-sidebar'
import { claimResourceId, releaseAllResourceIds, resourceIdProblem } from '../../lib/s2/resource-id-registry'

interface S2WebSocketConfig extends NodeConfig {
  cem: string      // reference to s2-cem-config node
  rmConfig: string // reference to s2-rm-config node
  reconnectInterval?: number
  debug?: boolean
}

/**
 * s2-websocket node - WebSocket transport for S2 protocol
 *
 * Acts as a drop-in transport replacement for the victron-virtual acload node.
 * The RM dials out to a CEM via WebSocket; the s2-rm node handles the S2 protocol.
 *
 * Wiring:
 *   [s2-rm port 1]     -> [s2-websocket input]   (s2Signal messages to send to CEM)
 *   [s2-websocket output] -> [s2-rm input]        (commands from CEM)
 *
 * Input (from s2-rm port 1):
 *   { payload: { s2Signal: 'Message', message: <S2 object> }, cemId }
 *   { payload: { s2Signal: 'PowerMeasurementStart', ... }, cemId }   (acknowledged, no WS action)
 *
 * Output (to s2-rm input):
 *   { payload: { command: 'Connect',    cemId: 'cem', keepAliveInterval: 0 } }
 *   { payload: { command: 'Message',    cemId: 'cem', message: '<raw JSON>' } }
 *   { payload: { command: 'Disconnect', cemId: 'cem' } }
 */
export = function (RED: NodeRedApp): void {
  // Node-RED drops a node whose constructor throws (e.g. ws rejecting a malformed URL in
  // connect() below) without ever closing it, so its resource ID claim is released here instead.
  function S2WebSocketNode (this: NodeRedNode, config: S2WebSocketConfig): void {
    RED.nodes.createNode(this, config)
    try {
      setUpS2WebSocketNode.call(this, config)
    } catch (err) {
      releaseAllResourceIds(this.id)
      throw err
    }
  }

  function setUpS2WebSocketNode (this: NodeRedNode, config: S2WebSocketConfig): void {
    const node = this

    const cemConfig = RED.nodes.getNode(config.cem) as S2CemConfigNode | null
    if (!cemConfig) {
      node.status({ fill: 'red', shape: 'dot', text: 'CEM config missing' })
      return
    }

    const rmConfig = RED.nodes.getNode(config.rmConfig) as S2RmConfigNode | null
    if (!rmConfig) {
      node.status({ fill: 'red', shape: 'dot', text: 'RM config missing' })
      return
    }

    const resourceId = rmConfig.resourceId == null ? '' : String(rmConfig.resourceId)
    const problem = resourceIdProblem(resourceId)
    if (problem) {
      node.error(`s2-websocket: ${problem.message}`)
      node.status({ fill: 'red', shape: 'dot', text: problem.status })
      return
    }

    // The paired s2-rm claims this ID as an RM; a second transport for it would open another CEM
    // connection under the same resource_id.
    const claim = claimResourceId(resourceId, node.id, 'transport')
    if (!claim.claimed) {
      node.error(`s2-websocket: resource ID ${resourceId} is already connected by node ${claim.holder}. Give this node's s2-rm its own s2-rm-config with a different Resource ID, or remove the other node - then deploy this node again.`)
      node.status({ fill: 'red', shape: 'dot', text: 'duplicate resource ID' })
      return
    }

    // With S2 Connect, the CEM gives the WebSocket URL and credentials for each session.
    const s2Connect = cemConfig.connection === 's2connect' ? new S2ConnectSessions(RED, resourceId, cemConfig.pairingUrl) : undefined

    // Substitute {resourceId} in the URL template, or append the UUID if no placeholder is present
    const url = s2Connect ? cemConfig.pairingUrl : cemConfig.url.includes('{resourceId}')
      ? cemConfig.url.replace('{resourceId}', resourceId)
      : (cemConfig.url.endsWith('/') ? cemConfig.url : cemConfig.url + '/') + resourceId

    // Build Basic auth header if credentials are configured
    const { username, password } = cemConfig.credentials || {}
    const headers: Record<string, string> | undefined = (username || password)
      ? { Authorization: 'Basic ' + Buffer.from(`${username || ''}:${password || ''}`).toString('base64') }
      : undefined

    const reconnectIntervalMs = (config.reconnectInterval || 5) * 1000
    const transport = new S2WebSocketTransport(s2Connect
      ? { url, reconnectInterval: reconnectIntervalMs, resolveConnection: s2Connect.resolveConnection }
      : { url, reconnectInterval: reconnectIntervalMs, headers })

    // cemId used in all commands emitted to s2-rm (fixed; only one CEM per node)
    const CEM_ID = 'cem'
    let hasConnected = false

    node.log(`[s2-websocket] connecting to ${url} (auth: ${s2Connect ? 'S2 Connect' : headers ? 'Basic' : 'none'}, resourceId: ${resourceId || '(empty)'})`)
    node.status({ fill: 'yellow', shape: 'ring', text: 'connecting...' })

    transport.on('open', () => {
      hasConnected = true
      node.log(`[s2-websocket] connected to ${url}`)
      if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${CEM_ID} (Connect)`, { cemId: CEM_ID })
      node.status({ fill: 'green', shape: 'ring', text: 'connected' })
      // S2 Connect agrees on the S2 version before the session opens, so it has no Handshake.
      node.send({ payload: { command: 'Connect', cemId: CEM_ID, keepAliveInterval: 0, ...(s2Connect && { handshake: false }) } })
    })

    transport.on('activity', (lastContact: Date) => {
      const timeStr = lastContact.toLocaleTimeString()
      node.status({ fill: 'green', shape: 'dot', text: `connected (${timeStr})` })
    })

    transport.on('message', (raw: string) => {
      if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${CEM_ID}`, parseForDebugSidebar(raw))
      node.send({ payload: { command: 'Message', cemId: CEM_ID, message: raw } })
    })

    transport.on('close', () => {
      node.send({ payload: { command: 'Disconnect', cemId: CEM_ID } })
      const reconnectSec = (config.reconnectInterval || 5)
      if (hasConnected) {
        if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${CEM_ID} (Disconnect)`, { cemId: CEM_ID })
        node.log(`[s2-websocket] disconnected - reconnecting in ${reconnectSec}s`)
        node.status({ fill: 'yellow', shape: 'ring', text: 'reconnecting...' })
      } else {
        node.status({ fill: 'red', shape: 'ring', text: 'disconnected' })
      }
    })

    transport.on('error', (err: Error) => {
      node.error(`[s2-websocket] WebSocket error: ${err.message} (url: ${url})`)
    })

    node.on('input', (msg, _send, done) => {
      // Lifecycle control via msg.connection
      if (msg.connection === 'Reconnect') {
        node.log('[s2-websocket] manual reconnect triggered')
        transport.disconnect()
        transport.connect()
        done()
        return
      } else if (msg.connection === 'Disconnect') {
        node.log('[s2-websocket] manual disconnect triggered')
        transport.disconnect()
        done()
        return
      } else if (msg.connection === 'Connect') {
        node.log('[s2-websocket] manual connect triggered')
        transport.connect()
        done()
        return
      }

      if (!msg.payload || typeof msg.payload !== 'object') {
        done()
        return
      }

      const { s2Signal, message } = msg.payload as { s2Signal?: string, message?: object }

      switch (s2Signal) {
        case 'Message': {
          if (!message) {
            done(new Error('s2Signal Message received without a message object'))
            return
          }
          const raw = JSON.stringify(message)
          if (config.debug) publishToDebugSidebar(RED, node, `-> to CEM ${CEM_ID}`, message)
          try {
            transport.send(raw)
          } catch (err) {
            node.warn(`[s2-websocket] send failed (not connected?): ${(err as Error).message}`)
          }
          done()
          break
        }

        case 'PowerMeasurementStart':
          // No WebSocket action - s2-rm will send measurements via Message signals
          if (config.debug) node.log('[s2-websocket] PowerMeasurementStart acknowledged')
          done()
          break

        default:
          // Unknown or missing signal - pass through silently
          done()
      }
    })

    if (s2Connect) {
      s2Connect.connectWhenPaired(transport, (status) => node.status(status))
    } else {
      transport.connect()
    }

    node.on('close', (done) => {
      releaseAllResourceIds(node.id)
      s2Connect?.stop()
      transport.disconnect()
      node.status({})
      done()
    })
  }

  RED.nodes.registerType('s2-websocket', S2WebSocketNode)
}
