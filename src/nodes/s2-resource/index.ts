import { NodeRedApp, NodeConfig, NodeRedNode, NodeMessage, NodeRedStatus } from '../../types/node-red'
import { S2CemConfigNode, S2DbusConfigNode } from '../../types/config-nodes'
import { S2ResourceManager } from '../../lib/s2/resource-manager'
import { OMBCController, DESCRIBED_MODE_REQUEST_SINCE } from '../../lib/s2/ombc-controller'
import { FRBCConfig, FRBCController, FLOW_TOPICS, parseFRBCConfig, validateFRBCConfig } from '../../lib/s2/frbc-controller'
import { versionAtLeast } from '../../lib/s2/behaviour-version'
import { S2WebSocketTransport } from '../../lib/transport/websocket'
import { S2ConnectSessions, s2ConnectFor } from '../../lib/s2-connect/node-red'
import { S2DbusTransport } from '../../lib/transport/dbus'
import { PowerMeasurementCache } from '../../lib/s2/power-measurement-cache'
import { claimResourceId, releaseAllResourceIds, releaseResourceId, resourceIdProblem } from '../../lib/s2/resource-id-registry'
import { RmDetails, OMBCSystemDescriptionConfig } from '../../lib/s2/messages'
import { publishToDebugSidebar, parseForDebugSidebar } from '../../lib/node-red-debug-sidebar'

const KNOWN_DBUS_DEVICE_TYPES = ['acload', 'heatpump']

type Transport = 'websocket' | 'dbus' | 'external'
type ControlTypeSetting = 'ombc' | 'frbc' | 'none'

interface S2ResourceConfig extends NodeConfig {
  rmName: string
  resourceId: string
  roles: string
  controlTypes: string
  providesPowerMeasurement: string
  providesForecast: boolean
  manufacturer: string
  model: string
  serialNumber: string
  firmwareVersion: string
  instructionPollIntervalMs: number
  skipInstructionStatus: boolean

  transport: Transport
  cem?: string
  reconnectInterval?: number
  dbusConfig?: string
  debug?: boolean

  controlType: ControlTypeSetting
  systemDescription?: string
  defaultOperationModeId?: string
  autoConfirmInstructions?: boolean
  /** FRBC.SystemDescription as JSON, like s2-frbc-config's. Absent on nodes saved before FRBC was built in. */
  frbcSystemDescription?: string
  frbcAutoConfirmInstructions?: boolean
  /** Release whose behaviour this node has - see behaviour-version.ts. Absent on nodes deployed before. */
  version?: string
}

/**
 * s2-resource node - composite S2 Resource Manager
 *
 * Combines s2-rm's session state machine, a built-in transport (WebSocket,
 * D-Bus, or none for external wiring), and a built-in control type (OMBC, FRBC,
 * or none for external wiring) behind one tabbed edit dialog. See
 * openspec/changes/2026-09-07-s2-resource-composite-node.
 *
 * The D-Bus transport reproduces s2-dbus's core session contract
 * (Connect/Message/Disconnect, S2/0/Active) via the same S2DbusTransport
 * class, plus its power-measurement relay via the same PowerMeasurementCache
 * class - see src/lib/transport/dbus.ts and src/lib/s2/power-measurement-cache.ts.
 *
 * Port layout (input is always present; outputs depend on Transport/Control type):
 *   Input (always 1): commands from an external transport and/or external
 *     control-type node, in the exact shapes s2-rm's single input accepts
 *     today, PLUS ModeConfirmation messages for a built-in OMBC control type
 *     (matching s2-ombc's input contract) or the flow topics of a built-in FRBC
 *     control type (matching s2-frbc's, and a bare number as the fill level), PLUS - when Transport: D-Bus - a
 *     power-measurement value update at any time (e.g. `{ payload: { 'Ac/Power': 1500 } }` or
 *     `{ payload: { values: 1500 } }`, matching s2-dbus's own input contract). Messages with a `command` field always go
 *     to the RM; a recognized measurement-value update is cached (and relayed if active);
 *     everything else goes to the built-in OMBC or FRBC controller, if any.
 *   Output "to transport" (present only when Transport: External): identical
 *     to s2-rm's port 1.
 *   Output "downstream" (always present, last output): raw "from CEM"
 *     messages (identical to s2-rm's port 2) when Control type: None, or
 *     resolved OMBC instructions (identical to s2-ombc's port 1) when
 *     Control type: OMBC, or FRBC ones (identical to s2-frbc's port 1) when
 *     Control type: FRBC.
 *
 * With Transport: External and Control type: None, this is an exact drop-in
 * replacement for s2-rm (1 input, 2 outputs, identical message shapes).
 */
export = function (RED: NodeRedApp): void {
  // Node-RED drops a node whose constructor throws without ever closing it, so its resource ID
  // claims are released here instead of staying held until Node-RED restarts.
  function S2ResourceNode (this: NodeRedNode, config: S2ResourceConfig): void {
    RED.nodes.createNode(this, config)
    try {
      setUpS2ResourceNode.call(this, config)
    } catch (err) {
      releaseAllResourceIds(this.id)
      throw err
    }
  }

  function setUpS2ResourceNode (this: NodeRedNode, config: S2ResourceConfig): void {
    const node = this

    function parsePowerMeasurementTypes (value: unknown, nrOfPhases = 1, phaseSetting = 1): string[] {
      if (value === true || value === '3_PHASE_SYMMETRIC') return ['ELECTRIC.POWER.3_PHASE_SYMMETRIC']
      if (value === 'L1_L2_L3') {
        if (nrOfPhases === 1) return [`ELECTRIC.POWER.L${phaseSetting}`]
        return Array.from({ length: nrOfPhases }, (_, index) => `ELECTRIC.POWER.L${index + 1}`)
      }
      return []
    }

    const transportMode: Transport = config.transport || 'dbus'
    const isWebSocketTransport = transportMode === 'websocket'
    const isDbusTransport = transportMode === 'dbus'
    const isFrbcBuiltIn = config.controlType === 'frbc'
    const isOmbcBuiltIn = config.controlType !== 'none' && !isFrbcBuiltIn

    // Resolved early (rather than inside the Transport: D-Bus setup block below) because its
    // measurementType is also the RM's advertised power-measurement capability when Transport:
    // D-Bus is active - single source of truth, so the RM tab's own Power Meas. field (which
    // only matters for WebSocket/External) can't drift out of sync with what's actually
    // declared/relayed on D-Bus. See design.md.
    const dbusConfig = isDbusTransport ? (RED.nodes.getNode(config.dbusConfig || '') as S2DbusConfigNode | null) : null

    const rmDetails: RmDetails = {
      resourceId: config.resourceId == null ? '' : String(config.resourceId),
      name: config.rmName || 'RM: Virtual',
      roles: (config.roles || 'ENERGY_CONSUMER')
        .split(',').map((s: string) => s.trim()).filter(Boolean)
        .map((role: string) => ({ role, commodity: 'ELECTRICITY' })),
      availableControlTypes: (config.controlTypes || 'OPERATION_MODE_BASED_CONTROL')
        .split(',').map((s: string) => s.trim()).filter(Boolean),
      providesForecast: config.providesForecast === true,
      providesPowerMeasurementTypes: isDbusTransport
        ? parsePowerMeasurementTypes(dbusConfig?.measurementType, dbusConfig?.nrOfPhases, dbusConfig?.phaseSetting)
        : parsePowerMeasurementTypes(config.providesPowerMeasurement),
      instructionProcessingDelay: 0,
      manufacturer: config.manufacturer || 'Custom (Node-RED)',
      model: config.model || '',
      serialNumber: config.serialNumber || node.id,
      firmwareVersion: config.firmwareVersion || ''
    }

    const problem = resourceIdProblem(rmDetails.resourceId)
    if (problem) {
      node.error(`s2-resource: ${problem.message}`)
      node.status({ fill: 'red', shape: 'dot', text: problem.status })
      return
    }

    // Checked before anything starts, like s2-frbc: an RM advertising FRBC without a system
    // description to send would leave the CEM waiting for one.
    let frbcConfig: FRBCConfig | undefined
    if (isFrbcBuiltIn) {
      let frbcProblems: string[]
      try {
        frbcConfig = parseFRBCConfig(config.frbcSystemDescription, '')
        frbcProblems = validateFRBCConfig(frbcConfig)
      } catch (err) {
        frbcProblems = [(err as Error).message]
      }
      if (frbcProblems.length > 0) {
        node.error(`s2-resource: invalid FRBC configuration: ${frbcProblems.join('; ')}`)
        node.status({ fill: 'red', shape: 'dot', text: 'invalid FRBC config' })
        return
      }
    }

    // A CEM tells resources apart by resource_id only, so a second node with the same ID (e.g. a
    // copy-pasted one) would be merged with this one on the CEM side - refuse it before it starts.
    // A built-in transport carries the ID to the CEM too, so it must not collide with an s2-websocket.
    const claimsTransport = isWebSocketTransport || isDbusTransport
    const rmClaim = claimResourceId(rmDetails.resourceId, node.id)
    const claim = rmClaim.claimed && claimsTransport
      ? claimResourceId(rmDetails.resourceId, node.id, 'transport')
      : rmClaim
    if (!claim.claimed) {
      if (rmClaim.claimed) releaseResourceId(rmDetails.resourceId, node.id)
      node.error(`s2-resource: resource ID ${rmDetails.resourceId} is already used by node ${claim.holder}. Copy and paste this node (the copy gets a new resource ID) and delete this one, or remove the other node - then deploy this node again.`)
      node.status({ fill: 'red', shape: 'dot', text: 'duplicate resource ID' })
      return
    }

    // Output layout: "to transport" (only when Transport: External) followed by
    // "downstream" (always present - see class doc comment above).
    const hasTransportOutput = transportMode === 'external'
    const downstreamIdx = hasTransportOutput ? 1 : 0
    const outputCount = hasTransportOutput ? 2 : 1

    function sendDownstream (msg: NodeMessage): void {
      const arr: (NodeMessage | null)[] = new Array(outputCount).fill(null)
      arr[downstreamIdx] = msg
      node.send(arr)
    }

    function sendToTransportPort (msg: NodeMessage): void {
      if (!hasTransportOutput) return
      const arr: (NodeMessage | null)[] = new Array(outputCount).fill(null)
      arr[0] = msg
      node.send(arr)
    }

    // Internal session key only (only one CEM per node) - never shown to the user, see cemStatusLabel() below.
    const TRANSPORT_CEM_ID = 'cem'

    // -- built-in WebSocket transport (Transport: WebSocket) --

    let wsTransport: S2WebSocketTransport | undefined
    let wsCemConfig: S2CemConfigNode | null = null
    let s2Connect: S2ConnectSessions | undefined

    function routeToWebSocketTransport (msg: NodeMessage): void {
      if (!wsTransport) return
      const payload = msg.payload as { s2Signal?: string, message?: object } | undefined
      if (!payload) return
      switch (payload.s2Signal) {
        case 'Message': {
          if (!payload.message) return
          const raw = JSON.stringify(payload.message)
          if (config.debug) publishToDebugSidebar(RED, node, `-> to CEM ${msg.cemId || TRANSPORT_CEM_ID}`, payload.message)
          try {
            wsTransport.send(raw)
          } catch (err) {
            node.warn(`[s2-resource] send failed (not connected?): ${(err as Error).message}`)
          }
          break
        }
        case 'PowerMeasurementStart':
          if (config.debug) node.log('[s2-resource] PowerMeasurementStart acknowledged')
          break
        default:
          // Includes the transport-agnostic S2/0/Active signal - no WebSocket action,
          // matching s2-websocket's own default case (that signal is meaningful only
          // for a D-Bus-style transport with a BusItem to update).
          break
      }
    }

    // -- built-in D-Bus transport (Transport: D-Bus) --

    let dbusTransport: S2DbusTransport | undefined
    let measurementCache: PowerMeasurementCache | undefined
    // The RM's own session is always keyed by TRANSPORT_CEM_ID (this node supports one CEM at a
    // time) - this tracks the real D-Bus-supplied cemId separately, purely so outbound debug
    // sidebar entries can show which physical CEM a message is actually going to.
    let currentDbusCemId: string | undefined

    function routeToDbusTransport (msg: NodeMessage): void {
      if (!dbusTransport) return
      const payload = msg.payload as { s2Signal?: string, message?: object, [key: string]: unknown } | undefined
      if (!payload) return
      if (payload.s2Signal === 'Message') {
        if (!payload.message) return
        const raw = JSON.stringify(payload.message)
        if (config.debug) publishToDebugSidebar(RED, node, `-> to CEM ${currentDbusCemId || TRANSPORT_CEM_ID}`, payload.message)
        dbusTransport.send(raw)
        return
      }
      if (payload['S2/0/Active'] === 0 || payload['S2/0/Active'] === 1) {
        dbusTransport.setActive(payload['S2/0/Active'] as 0 | 1)
        return
      }
      if (payload.s2Signal === 'PowerMeasurementStart') {
        const values = measurementCache?.start()
        if (values) rm.handleInput({ payload: { command: 'PowerMeasurement', cemId: TRANSPORT_CEM_ID, values } }, () => {})
        return
      }
      if (payload.s2Signal === 'PowerMeasurementStop') {
        measurementCache?.stop()
      }
    }

    // -- built-in control type (Control type: OMBC or FRBC) --

    let controller: OMBCController | FRBCController | undefined

    // The connection (RM and transport) and the built-in control type each have a status. Shown
    // together, so e.g. "Confirmed: Off" can't hide whether a CEM is connected at all. The colour
    // is the connection's, unless the control type is warning (yellow) or failing (red).
    let connectionStatus: NodeRedStatus = {}
    let controlTypeStatus: NodeRedStatus | null = null
    function showStatus (): void {
      if (!controlTypeStatus) {
        node.status(connectionStatus)
        return
      }
      const alerting = controlTypeStatus.fill === 'yellow' || controlTypeStatus.fill === 'red'
      node.status({
        fill: alerting ? controlTypeStatus.fill : (connectionStatus.fill ?? controlTypeStatus.fill),
        shape: connectionStatus.shape ?? controlTypeStatus.shape,
        text: connectionStatus.text ? `${connectionStatus.text} | ${controlTypeStatus.text}` : controlTypeStatus.text
      })
    }
    function setConnectionStatus (status: NodeRedStatus): void {
      connectionStatus = status
      showStatus()
    }
    // The controller reports 'idle' from its constructor, which says nothing about OMBC yet.
    // Ignored by when it arrives, not by its text: an operation mode may be labelled 'idle' too.
    let controlTypeConstructed = false
    function setControlTypeStatus (status: NodeRedStatus): void {
      if (!controlTypeConstructed) return
      controlTypeStatus = status
      showStatus()
    }

    // Tracks whether the built-in transport is actually registered/connected (WebSocket) or
    // registered (D-Bus, which - unlike WebSocket - stays "ready" across individual CEM sessions
    // coming and going). S2ResourceManager's own "waiting for CEM" status is transport-agnostic
    // grey; for a built-in transport we know more, so its onStatus wrapper below upgrades that
    // specific status to green once the transport is actually up - otherwise every CEM disconnect
    // would reset a working, listening service back to the same grey "not yet even registered"
    // color the node starts in before anything has happened.
    let transportReady = false

    // Real, user-facing CEM identifier to show instead of the internal TRANSPORT_CEM_ID placeholder.
    function cemStatusLabel (): string | undefined {
      if (isDbusTransport) return currentDbusCemId
      if (isWebSocketTransport) return wsCemConfig?.name || (s2Connect ? wsCemConfig?.pairingUrl : wsCemConfig?.url)
      return undefined
    }

    // -- resource manager (always present) --

    const rm = new S2ResourceManager({
      rmDetails,
      nodeId: node.id,
      pollIntervalMs: config.instructionPollIntervalMs || 2000,
      skipInstructionStatus: config.skipInstructionStatus === true,
      onSendToTransport: (msg) => {
        if (!msg) return
        if (wsTransport) {
          routeToWebSocketTransport(msg)
        } else if (dbusTransport) {
          routeToDbusTransport(msg)
        } else {
          sendToTransportPort(msg)
        }
      },
      onEmitToCem: (msg) => {
        if (!msg) return
        if (controller) {
          controller.handleInput(msg, () => {})
        } else {
          sendDownstream(msg)
        }
      },
      onStatus: (status) => {
        // Prefix match, not equality - resource-manager.ts appends a " - <control types>"
        // suffix (e.g. after SetAvailableControlTypes) that must survive both rewrites below.
        if (transportReady && status.fill === 'grey' && (status.text || '').startsWith('waiting for CEM')) {
          setConnectionStatus({ ...status, fill: 'green' })
        } else if ((status.text || '').startsWith(`CEM connected (${TRANSPORT_CEM_ID})`)) {
          const label = cemStatusLabel()
          const suffix = (status.text || '').slice(`CEM connected (${TRANSPORT_CEM_ID})`.length)
          setConnectionStatus({ ...status, text: label ? `CEM connected (${label})${suffix}` : `CEM connected${suffix}` })
        } else {
          setConnectionStatus(status)
        }
      },
      onLog: (msg) => node.log(msg),
      onWarn: (msg) => node.warn(msg),
      onError: (msg) => node.error(msg),
      getContextValue: (key) => node.context().flow.get(key),
      setContextValue: (key, value) => node.context().flow.set(key, value),
      resolveContextTemplate: (template) => template.replace(/\{\{(global|flow)\.([^}]+)\}\}/g, (_match, scope, key) => {
        const val = node.context()[scope as 'global' | 'flow'].get(key)
        return val != null ? String(val) : ''
      })
    })

    if (isOmbcBuiltIn) {
      let systemDescription: OMBCSystemDescriptionConfig = { operationModes: [], transitions: [], timers: [] }
      if (config.systemDescription) {
        try {
          systemDescription = JSON.parse(config.systemDescription) as OMBCSystemDescriptionConfig
        } catch (e) {
          node.error('Invalid OMBC System Description JSON: ' + (e as Error).message)
        }
      }
      controller = new OMBCController({
        systemDescription,
        powerMeasurement: isDbusTransport && dbusConfig
          ? { measurementType: dbusConfig.measurementType, nrOfPhases: dbusConfig.nrOfPhases, phaseSetting: dbusConfig.phaseSetting }
          : undefined,
        onEmitInstruction: (msg) => sendDownstream(msg),
        onSendCommand: (msg) => rm.handleInput(msg, () => {}),
        onStatus: (status) => setControlTypeStatus(status),
        onWarn: (message) => node.warn(`[s2-resource] ${message}`),
        getContextValue: (key) => node.context().get(key),
        setContextValue: (key, value) => node.context().set(key, value),
        // Defaults to off: a flow confirming based on real device state (e.g. after actually
        // switching a relay) is more reliable than assuming the switch happened, so that's the
        // recommended default. Opt in only for a resource with no independent way to report its
        // own hardware state back to the flow, which would otherwise leave the CEM waiting
        // indefinitely for an OMBC.Status that never comes.
        autoConfirmInstructions: config.autoConfirmInstructions === true,
        describeModeRequest: versionAtLeast(config.version, DESCRIBED_MODE_REQUEST_SINCE)
      })
      controlTypeConstructed = true

      // Seeds the "Pre-connection default status" (see control-type-ombc spec) at deploy
      // time, so a CEM selecting OMBC gets an initial OMBC.Status without the flow author
      // having to wire a separate Inject/Confirm node for the common case of "always start
      // in this mode". A redeploy keeps the mode confirmed last, as the device may no longer be
      // in the default mode, unless the default mode itself was changed.
      const defaultModeKey = 's2ResourceDefaultMode'
      const defaultMode = config.defaultOperationModeId || ''
      const previousDefaultMode = node.context().get(defaultModeKey)
      node.context().set(defaultModeKey, defaultMode)
      // No record yet, as on the first deploy after an upgrade, is no change: the stored mode decides.
      const defaultModeChanged = previousDefaultMode !== undefined && defaultMode !== previousDefaultMode
      if (defaultMode && (defaultModeChanged || !controller.hasDefaultStatus())) {
        controller.handleInput({ payload: { confirmedOperationModeId: defaultMode } }, (err?: Error) => {
          if (err) node.error(`s2-resource: default mode: ${err.message}`)
        })
      }
    }

    if (frbcConfig) {
      controller = new FRBCController({
        config: frbcConfig,
        onEmitInstruction: (msg) => sendDownstream(msg),
        onSendCommand: (msg) => rm.handleInput(msg, () => {}),
        onStatus: (status) => setControlTypeStatus(status),
        onWarn: (message) => node.warn(`[s2-resource] ${message}`),
        getContextValue: (key) => node.context().get(key),
        setContextValue: (key, value) => node.context().set(key, value),
        // Off unless asked for, for the same reason as OMBC's above.
        autoConfirmInstructions: config.frbcAutoConfirmInstructions === true
      })
      controlTypeConstructed = true
    }

    if (isWebSocketTransport) {
      const cemConfig = RED.nodes.getNode(config.cem || '') as S2CemConfigNode | null
      if (!cemConfig) {
        setConnectionStatus({ fill: 'red', shape: 'dot', text: 'CEM config missing' })
      } else {
        wsCemConfig = cemConfig
        const resourceId = rmDetails.resourceId
        // With S2 Connect, the CEM gives the WebSocket URL and credentials for each session.
        s2Connect = s2ConnectFor(RED, cemConfig, resourceId)
        const url = s2Connect ? s2Connect.pairingUrl : cemConfig.url.includes('{resourceId}')
          ? cemConfig.url.replace('{resourceId}', resourceId)
          : (cemConfig.url.endsWith('/') ? cemConfig.url : cemConfig.url + '/') + resourceId

        const { username, password } = cemConfig.credentials || {}
        const headers: Record<string, string> | undefined = (username || password)
          ? { Authorization: 'Basic ' + Buffer.from(`${username || ''}:${password || ''}`).toString('base64') }
          : undefined

        const reconnectIntervalMs = (config.reconnectInterval || 5) * 1000
        wsTransport = new S2WebSocketTransport(s2Connect
          ? s2Connect.transportOptions(reconnectIntervalMs)
          : { url, reconnectInterval: reconnectIntervalMs, headers })
        let hasConnected = false

        node.log(`[s2-resource] connecting to ${url} (auth: ${s2Connect ? 'S2 Connect' : headers ? 'Basic' : 'none'}, resourceId: ${resourceId || '(empty)'})`)
        setConnectionStatus({ fill: 'yellow', shape: 'ring', text: 'connecting...' })

        wsTransport.on('open', () => {
          hasConnected = true
          transportReady = true
          node.log(`[s2-resource] connected to ${url}`)
          if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${TRANSPORT_CEM_ID} (Connect)`, { cemId: TRANSPORT_CEM_ID })
          // S2 Connect agrees on the S2 version before the session opens, so it has no Handshake.
          rm.handleInput({ payload: { command: 'Connect', cemId: TRANSPORT_CEM_ID, keepAliveInterval: 0, ...(s2Connect && { handshake: false }) } }, () => {})
        })

        wsTransport.on('activity', () => {
          // rm.updateStatus() already reflects "connected" via its own status calls
          // triggered by the handshake below - nothing additional needed here.
        })

        wsTransport.on('message', (raw: string) => {
          if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${TRANSPORT_CEM_ID}`, parseForDebugSidebar(raw))
          rm.handleInput({ payload: { command: 'Message', cemId: TRANSPORT_CEM_ID, message: raw } }, () => {})
        })

        wsTransport.on('close', () => {
          transportReady = false
          rm.handleInput({ payload: { command: 'Disconnect', cemId: TRANSPORT_CEM_ID } }, () => {})
          const reconnectSec = (config.reconnectInterval || 5)
          if (hasConnected) {
            if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${TRANSPORT_CEM_ID} (Disconnect)`, { cemId: TRANSPORT_CEM_ID })
            node.log(`[s2-resource] disconnected - reconnecting in ${reconnectSec}s`)
          } else {
            setConnectionStatus({ fill: 'red', shape: 'ring', text: 'disconnected' })
          }
        })

        wsTransport.on('error', (err: Error) => {
          node.error(`[s2-resource] WebSocket error: ${err.message} (url: ${url})`)
        })

        if (s2Connect) {
          s2Connect.connectWhenPaired(wsTransport, setConnectionStatus)
        } else {
          wsTransport.connect()
        }
      }
    }

    if (isDbusTransport) {
      if (!dbusConfig) {
        setConnectionStatus({ fill: 'red', shape: 'dot', text: 'D-Bus config missing' })
      } else if (!KNOWN_DBUS_DEVICE_TYPES.includes(dbusConfig.deviceType)) {
        node.error(`s2-resource: unrecognized deviceType "${dbusConfig.deviceType}" - expected one of ${KNOWN_DBUS_DEVICE_TYPES.join(', ')}`)
        setConnectionStatus({ fill: 'red', shape: 'dot', text: `invalid deviceType: ${dbusConfig.deviceType}` })
      } else {
        measurementCache = new PowerMeasurementCache(dbusConfig.measurementType, dbusConfig.nrOfPhases, dbusConfig.phaseSetting)
        dbusTransport = new S2DbusTransport({
          connectionMode: dbusConfig.connectionMode,
          tcpAddress: dbusConfig.tcpAddress,
          deviceType: dbusConfig.deviceType,
          nodeId: node.id,
          customName: config.name || config.rmName,
          measurementType: dbusConfig.measurementType,
          nrOfPhases: dbusConfig.nrOfPhases,
          position: dbusConfig.position,
          phaseSetting: dbusConfig.phaseSetting,
          autoCalculateEnergy: dbusConfig.autoCalculateEnergy
        })

        setConnectionStatus({ fill: 'yellow', shape: 'ring', text: 'registering...' })

        dbusTransport.on('open', () => {
          transportReady = true
          setConnectionStatus({ fill: 'green', shape: 'ring', text: 'waiting for CEM' })
        })

        dbusTransport.on('connect', (dbusCemId: string, keepAliveInterval: number) => {
          currentDbusCemId = dbusCemId
          node.log(`[s2-resource] CEM ${dbusCemId} connected (keepAliveInterval: ${keepAliveInterval}s)`)
          if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${dbusCemId} (Connect)`, { cemId: dbusCemId, keepAliveInterval })
          setConnectionStatus({ fill: 'green', shape: 'dot', text: 'CEM connected' })
          rm.handleInput({ payload: { command: 'Connect', cemId: TRANSPORT_CEM_ID, keepAliveInterval } }, () => {})
        })

        dbusTransport.on('disconnect', (dbusCemId: string) => {
          node.log(`[s2-resource] CEM ${dbusCemId} disconnected`)
          if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${dbusCemId} (Disconnect)`, { cemId: dbusCemId })
          currentDbusCemId = undefined
          measurementCache?.stop()
          setConnectionStatus({ fill: 'green', shape: 'ring', text: 'waiting for CEM' })
          rm.handleInput({ payload: { command: 'Disconnect', cemId: TRANSPORT_CEM_ID } }, () => {})
        })

        dbusTransport.on('message', (dbusCemId: string, raw: string) => {
          if (config.debug) publishToDebugSidebar(RED, node, `<- from CEM ${dbusCemId}`, parseForDebugSidebar(raw))
          rm.handleInput({ payload: { command: 'Message', cemId: TRANSPORT_CEM_ID, message: raw } }, () => {})
        })

        dbusTransport.on('error', (err: Error) => {
          node.error(`[s2-resource] D-Bus error: ${err.message}`)
        })

        dbusTransport.connect()
      }
    }

    node.on('input', (msg, _send, done) => {
      const payloadObj = (msg.payload && typeof msg.payload === 'object') ? msg.payload as Record<string, unknown> : undefined
      const topicCommand = msg.topic === 'ControlTypes' || msg.topic === 'SetAvailableControlTypes'
      const routedMsg = topicCommand
        ? { ...msg, payload: { ...(payloadObj || {}), command: 'SetAvailableControlTypes' } }
        : msg
      const routedPayload = routedMsg.payload as Record<string, unknown> | undefined
      const hasCommand = !!(routedPayload && routedPayload.command)
      const isModeConfirmation = !!(
        isOmbcBuiltIn && payloadObj &&
        (msg.topic === 'ModeConfirmation' ||
          'confirmedOperationModeId' in payloadObj ||
          'confirmedOperationModeIndex' in payloadObj ||
          'confirmedOperationModeLabel' in payloadObj)
      )
      // An ActuatorInstruction wired back as ActuatorConfirmation carries commodityPower and values
      // too: like a ModeConfirmation, it is not a power reading.
      const isFrbcFlowInput = isFrbcBuiltIn && FLOW_TOPICS.includes(msg.topic as string)

      // A `command: 'PowerMeasurement'` (native S2 values: PowerMeasurementValue[]) or a topic
      // `PowerMeasurement` message already gets its S2 relay below (via rm.handleInput/
      // controller, which applies the configured phase shape) - the cache update here only
      // needs to expose the raw values as D-Bus BusItems, not relay them to the CEM a second time.
      const isPowerMeasurementCommand = !!(routedPayload && routedPayload.command === 'PowerMeasurement')
      const isOmbcPowerMeasurement = isOmbcBuiltIn && msg.topic === 'PowerMeasurement'
      const relayedElsewhere = isPowerMeasurementCommand || isOmbcPowerMeasurement

      if (!isModeConfirmation && !isFrbcFlowInput && measurementCache && payloadObj && (!hasCommand || isPowerMeasurementCommand)) {
        // command: 'PowerMeasurement' carries native S2 values (PowerMeasurementValue[]) only: as
        // `commodityPower`, the cache does not read a malformed one as the friendly `values` shape.
        const cacheInput = isPowerMeasurementCommand
          ? { commodityPower: (routedPayload as { values?: unknown }).values }
          : payloadObj
        const update = measurementCache.update(cacheInput)
        if (update) {
          // When the message is also relayed below (rm/controller), that path runs its own
          // native S2 validation and warns accordingly - surfacing the cache's warning too would
          // be redundant at best (duplicate warning) and misleading at worst (worded for the
          // cache's own `values`/`commodityPower` shapes, not the native command's).
          if (update.warning && !relayedElsewhere) node.warn(`[s2-resource] ${update.warning}`)
          dbusTransport?.setMeasurementValues(update.raw)
          if (!relayedElsewhere) {
            if (update.s2Values) rm.handleInput({ payload: { command: 'PowerMeasurement', cemId: TRANSPORT_CEM_ID, values: update.s2Values } }, () => {})
            done()
            return
          }
        }
      }

      if (hasCommand || !controller) {
        rm.handleInput(routedMsg, done)
      } else if (isFrbcBuiltIn && typeof msg.payload === 'number' && !msg.topic) {
        // Shortcut: a bare number is the fill level.
        controller.handleInput({ ...msg, topic: 'StorageStatus', payload: { fillLevel: msg.payload } }, done)
      } else if (isFrbcBuiltIn && typeof msg.payload === 'number') {
        // The controller would drop it without a word, and a topic is easily set by accident (an
        // MQTT or Inject node sets one).
        node.warn(`[s2-resource] Ignored number ${msg.payload} with msg.topic "${String(msg.topic)}": send the fill level without a topic, or as msg.topic "StorageStatus" with payload { fillLevel }`)
        done()
      } else {
        controller.handleInput(msg, done)
      }
    })

    node.on('close', (done) => {
      releaseAllResourceIds(node.id)
      rm.close()
      s2Connect?.stop()
      if (wsTransport) wsTransport.disconnect()
      if (dbusTransport) dbusTransport.disconnect()
      node.status({})
      done()
    })
  }

  RED.nodes.registerType('s2-resource', S2ResourceNode)
}
