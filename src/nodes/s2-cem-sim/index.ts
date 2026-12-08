import { NodeRedApp, NodeConfig, NodeRedNode } from '../../types/node-red'
import { S2CemSimulator } from '../../lib/s2/cem-simulator'

interface S2CemSimConfig extends NodeConfig {
  port: number
  controlType: string
  speed: number
}

/**
 * s2-cem-sim node - a CEM simulator for testing resource manager flows without a real CEM.
 *
 * A thin Node-RED wrapper around S2CemSimulator (src/lib/s2/cem-simulator.ts): a WebSocket server
 * on 127.0.0.1 that an s2-cem-config can point at.
 *
 * Input ({ topic, payload, resourceId? }):
 *   SelectControlType  { controlType }
 *   Instruction        { executionTime?, abnormalCondition?, ...fields of the selected control type }
 *   PriceProfile       { prices: [{ start, price }] }
 *
 * Output - every S2 message the simulator receives or sends:
 *   { topic: <message_type>, payload: <S2 message>, direction: 'received' | 'sent', resourceId }
 */
export = function (RED: NodeRedApp): void {
  function S2CemSimNode (this: NodeRedNode, config: S2CemSimConfig): void {
    RED.nodes.createNode(this, config)
    const node = this

    // The port listened on: an imported flow may have none, which picks a free one
    let port: number | string = config.port

    function showConnectionCount (count: number): void {
      node.status({ fill: 'green', shape: count > 0 ? 'dot' : 'ring', text: `port ${port}: ${count} connected` })
    }

    // A flow saved before Speed existed has none: real time
    const configured = config.speed === undefined || String(config.speed) === '' ? 1 : Number(config.speed)
    const speed = configured > 0 && isFinite(configured) ? configured : 1
    if (speed !== configured) node.warn(`Speed ${String(config.speed)} is not a number above 0: replaying in real time`)

    const simulator = new S2CemSimulator({
      // No port, as in an imported flow that leaves it out, picks a free one
      port: Number(config.port || 0),
      controlType: config.controlType,
      speed,
      onMessage: ({ direction, resourceId, message }) => {
        node.send({ topic: message.message_type, payload: message, direction, resourceId })
      },
      onConnectionCount: showConnectionCount,
      onWarn: (msg) => node.warn(msg),
      onError: (err) => node.error(err.message)
    })

    simulator.start().then(
      (listeningPort) => {
        port = listeningPort
        showConnectionCount(0)
      },
      (err: Error) => {
        node.error(`Can't listen on port ${config.port}: ${err.message}`)
        node.status({ fill: 'red', shape: 'dot', text: `port ${config.port} unavailable` })
      }
    )

    node.on('input', (msg, _send, done) => {
      try {
        simulator.handleCommand(msg.topic, (msg.payload || {}) as Record<string, unknown>, msg.resourceId as string | undefined)
        done()
      } catch (err) {
        done(err as Error)
      }
    })

    node.on('close', (done) => {
      node.status({})
      simulator.stop().then(() => done())
    })
  }

  RED.nodes.registerType('s2-cem-sim', S2CemSimNode)
}
