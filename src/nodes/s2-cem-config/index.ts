import { NodeRedApp, NodeConfig } from '../../types/node-red'
import { S2CemConfigNode } from '../../types/config-nodes'
import { registerPairingApi } from '../../lib/s2-connect/node-red'

export = function (RED: NodeRedApp): void {
  function S2CemConfigNodeConstructor (this: S2CemConfigNode, config: NodeConfig): void {
    RED.nodes.createNode(this, config)
    this.url = config.url as string
    this.apiPrefix = config.apiPrefix as string | undefined
    this.connection = config.connection === 's2connect' ? 's2connect' : 'websocket'
    this.pairingUrl = (config.pairingUrl as string | undefined) || ''
    // credentials are populated automatically by Node-RED
  }

  RED.nodes.registerType('s2-cem-config', S2CemConfigNodeConstructor, {
    credentials: {
      username: { type: 'text' },
      password: { type: 'password' }
    }
  })

  registerPairingApi(RED)
}
