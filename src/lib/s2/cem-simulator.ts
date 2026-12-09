import type { AddressInfo } from 'net'
import type WebSocket from 'ws'
import type { WebSocketServer } from 'ws'
import {
  MessageType,
  ControlType,
  ReceptionStatusResult,
  S2IncomingMessage,
  makeReceptionStatus,
  generateId,
  parse,
  S2_MESSAGE_VERSION
} from './messages'
import { validateS2Message } from './schema-validation'
import { replayPrices, priceInstructions } from './price-replay'

// Loaded on start rather than at module level, so registering the S2 nodes at Node-RED startup
// doesn't load ws for the (many) installs whose flows have no S2 nodes.
function loadWebSocket (): typeof import('ws') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('ws')
}

// The control types the simulator can instruct, with the instruction each one takes.
const INSTRUCTION_TYPES: Record<string, string> = {
  [ControlType.OMBC]: MessageType.OMBC_INSTRUCTION,
  [ControlType.FRBC]: MessageType.FRBC_INSTRUCTION,
  [ControlType.PEBC]: MessageType.PEBC_INSTRUCTION
}

// Element duration of a PEBC instruction that gives none: one 15-minute market period.
const DEFAULT_PEBC_DURATION_MS = 15 * 60 * 1000

// The control types a price replay instructs, with the system description it instructs by.
const SYSTEM_DESCRIPTION_TYPES: Record<string, string> = {
  [ControlType.OMBC]: MessageType.OMBC_SYSTEM_DESCRIPTION,
  [ControlType.FRBC]: MessageType.FRBC_SYSTEM_DESCRIPTION
}

export interface CemSimulatorLogEntry {
  direction: 'received' | 'sent'
  /** Unknown until the resource manager sent its ResourceManagerDetails. */
  resourceId: string | undefined
  message: S2IncomingMessage
}

export interface S2CemSimulatorOptions {
  /** TCP port to listen on, on 127.0.0.1; 0 picks a free one. */
  port: number
  /** 'auto' selects the first control type the resource manager offers that the simulator can instruct. */
  controlType?: string
  /** How many times faster than real time a price profile replays; default 1. */
  speed?: number
  onMessage?: (entry: CemSimulatorLogEntry) => void
  onConnectionCount?: (count: number) => void
  onWarn?: (msg: string) => void
  onError?: (err: Error) => void
}

interface RmConnection {
  ws: WebSocket
  resourceId: string | undefined
  selectedControlType: string
  powerConstraints: S2IncomingMessage | undefined
  /** The last OMBC or FRBC system description, which a price replay instructs by. */
  systemDescription: S2IncomingMessage | undefined
  /** FRBC, from the last FRBC.StorageStatus. */
  fillLevel: number | undefined
}

/**
 * A minimal S2 CEM on a local WebSocket server, for developing and testing resource manager flows
 * without a real CEM. It answers every message with a ReceptionStatus, completes the handshake,
 * selects a control type, and sends instructions on demand (handleCommand).
 */
export class S2CemSimulator {
  private readonly _controlType: string
  private readonly _speed: number
  private readonly _onMessage: (entry: CemSimulatorLogEntry) => void
  private readonly _onConnectionCount: (count: number) => void
  private readonly _onWarn: (msg: string) => void
  private readonly _onError: (err: Error) => void
  private readonly _rms = new Set<RmConnection>()
  private _port: number
  private _wss: WebSocketServer | null = null
  private _stopReplay = (): void => {}
  /** Whether the price of the replay is cheap; undefined until a replay starts. */
  private _cheap: boolean | undefined

  constructor ({ port, controlType = 'auto', speed = 1, onMessage, onConnectionCount, onWarn, onError }: S2CemSimulatorOptions) {
    this._port = port
    this._controlType = controlType
    this._speed = speed
    this._onMessage = onMessage || (() => {})
    this._onConnectionCount = onConnectionCount || (() => {})
    this._onWarn = onWarn || ((msg) => console.warn(msg))
    this._onError = onError || ((err) => console.error(err))
  }

  /** Starts listening; resolves with the port. Can be called again after stop(), on the same port. */
  start (): Promise<number> {
    const { WebSocketServer } = loadWebSocket()
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: this._port })
      this._wss = wss
      let listening = false
      wss.on('error', (err) => listening ? this._onError(err) : reject(err))
      wss.once('listening', () => {
        listening = true
        this._port = (wss.address() as AddressInfo).port
        resolve(this._port)
      })
      wss.on('connection', (ws) => this._accept(ws))
    })
  }

  /** Stops the price replay, drops every resource manager connection and stops listening. */
  stop (): Promise<void> {
    this._stopReplay()
    this._cheap = undefined
    const wss = this._wss
    if (!wss) return Promise.resolve()
    this._wss = null
    // Cleared first, so the dropped connections report no count
    this._rms.clear()
    for (const client of wss.clients) client.terminate()
    return new Promise((resolve) => wss.close(() => resolve()))
  }

  /**
   * Carries out a command from the node's input, by its msg.topic:
   *   SelectControlType  { controlType }
   *   Instruction        { executionTime?, abnormalCondition?, ...fields of the selected control type }
   *   PriceProfile       { prices: [{ start, price }] }, replayed to every OMBC and FRBC resource manager
   * resourceId may be left out while one resource manager is connected. Throws if the command
   * can't be carried out, or would send a message that fails the S2 schema.
   */
  handleCommand (command: string | undefined, payload: Record<string, unknown>, resourceId?: string): void {
    switch (command) {
      case 'SelectControlType':
        this._select(this._target(resourceId), payload.controlType as string)
        break
      case 'Instruction': {
        const rm = this._target(resourceId)
        this._send(rm, this._instruction(rm, payload))
        break
      }
      case 'PriceProfile': {
        const stopReplay = replayPrices(payload.prices, this._speed, (cheap) => this._followPrice(cheap))
        this._stopReplay()
        this._stopReplay = stopReplay
        // The new profile instructs at its first price, also when that is as cheap as the last one
        this._cheap = undefined
        break
      }
      default:
        throw new Error(`Unknown topic ${String(command)}: use SelectControlType, Instruction or PriceProfile`)
    }
  }

  // -- private --

  private _accept (ws: WebSocket): void {
    const rm: RmConnection = {
      ws,
      resourceId: undefined,
      selectedControlType: ControlType.NO_SELECTION,
      powerConstraints: undefined,
      systemDescription: undefined,
      fillLevel: undefined
    }
    this._rms.add(rm)
    this._onConnectionCount(this._rms.size)
    ws.on('message', (data) => {
      try {
        this._receive(rm, data.toString())
      } catch (err) {
        this._onError(err as Error)
      }
    })
    ws.on('error', (err) => this._onError(err))
    ws.on('close', () => {
      if (this._rms.delete(rm)) this._onConnectionCount(this._rms.size)
    })
  }

  private _receive (rm: RmConnection, raw: string): void {
    const msg = parse(raw, this._onError)
    if (!msg) return
    // The output names the resource ID that ResourceManagerDetails gives; the connection takes it
    // only once the message proves valid.
    const detailsId = msg.message_type === MessageType.RESOURCE_MANAGER_DETAILS && typeof msg.resource_id === 'string' ? msg.resource_id : undefined
    this._onMessage({ direction: 'received', resourceId: detailsId ?? rm.resourceId, message: msg })
    if (msg.message_type === MessageType.RECEPTION_STATUS) return
    if (typeof msg.message_id !== 'string') throw new Error(`${msg.message_type} without message_id, not answered`)

    const validation = validateS2Message(msg)
    if (!validation.valid) {
      this._send(rm, makeReceptionStatus(msg.message_id, ReceptionStatusResult.INVALID_MESSAGE, (validation.errors ?? []).join('; ')))
      return
    }
    if (detailsId !== undefined) rm.resourceId = detailsId
    this._send(rm, makeReceptionStatus(msg.message_id, ReceptionStatusResult.OK))

    switch (msg.message_type) {
      case MessageType.HANDSHAKE: {
        const offered = msg.supported_protocol_versions as string[]
        if (!offered.includes(S2_MESSAGE_VERSION)) {
          this._onWarn(`A resource manager offers S2 ${offered.join(', ')}, but the simulator speaks ${S2_MESSAGE_VERSION} only, so it closes the connection`)
          rm.ws.close()
          break
        }
        this._send(rm, { message_type: MessageType.HANDSHAKE, message_id: generateId(), role: 'CEM', supported_protocol_versions: [S2_MESSAGE_VERSION] })
        this._send(rm, { message_type: MessageType.HANDSHAKE_RESPONSE, message_id: generateId(), selected_protocol_version: S2_MESSAGE_VERSION })
        break
      }
      case MessageType.RESOURCE_MANAGER_DETAILS:
        this._dropOlderConnections(rm)
        this._selectOffered(rm, msg.available_control_types as string[])
        break
      case MessageType.PEBC_POWER_CONSTRAINTS:
        rm.powerConstraints = msg
        break
      case MessageType.OMBC_SYSTEM_DESCRIPTION:
      case MessageType.FRBC_SYSTEM_DESCRIPTION:
        rm.systemDescription = msg
        this._instructByPrice(rm)
        break
      case MessageType.FRBC_STORAGE_STATUS: {
        const first = rm.fillLevel === undefined
        rm.fillLevel = msg.present_fill_level as number
        // The instruction sent with the description took the first element, for want of a fill level
        if (first) this._instructByPrice(rm)
        break
      }
    }
  }

  // A resource manager that reconnects can send its details before the close of its old
  // connection arrives: instructions for its resource ID must go to the new one.
  private _dropOlderConnections (rm: RmConnection): void {
    let dropped = false
    for (const other of this._rms) {
      if (other === rm || other.resourceId !== rm.resourceId) continue
      this._rms.delete(other)
      other.ws.terminate()
      dropped = true
    }
    if (dropped) this._onConnectionCount(this._rms.size)
  }

  // Keeps the current selection while the resource manager still offers it.
  private _selectOffered (rm: RmConnection, offered: string[]): void {
    if (offered.includes(rm.selectedControlType)) return
    const choice = this._controlType === 'auto'
      ? offered.find((type) => type in INSTRUCTION_TYPES)
      : offered.find((type) => type === this._controlType)
    if (choice) {
      this._select(rm, choice)
    } else {
      // The resource manager withdrew the selected control type: send it no more instructions
      rm.selectedControlType = ControlType.NO_SELECTION
      this._onWarn(`Resource ${rm.resourceId} offers ${offered.join(', ')}, so the simulator selects no control type`)
    }
  }

  private _select (rm: RmConnection, controlType: string): void {
    this._send(rm, { message_type: MessageType.SELECT_CONTROL_TYPE, message_id: generateId(), control_type: controlType })
    rm.selectedControlType = controlType
    // Instructions refer to the constraints or description the resource manager sends after this selection
    rm.powerConstraints = undefined
    rm.systemDescription = undefined
    rm.fillLevel = undefined
  }

  private _followPrice (cheap: boolean): void {
    if (cheap === this._cheap) return
    this._cheap = cheap
    for (const rm of this._rms) {
      try {
        this._instructByPrice(rm)
      } catch (err) {
        this._onError(err as Error)
      }
    }
  }

  private _instructByPrice (rm: RmConnection): void {
    // None yet, as with PEBC selected, or one of another control type than the selected one, which is stale
    if (this._cheap === undefined || !rm.systemDescription || rm.systemDescription.message_type !== SYSTEM_DESCRIPTION_TYPES[rm.selectedControlType]) return
    for (const input of priceInstructions(rm.systemDescription, rm.fillLevel, this._cheap)) {
      // One actuator's failure doesn't keep the others from their instruction
      try {
        this._send(rm, this._instruction(rm, input))
      } catch (err) {
        this._onError(err as Error)
      }
    }
  }

  private _instruction (rm: RmConnection, input: Record<string, unknown>): object {
    const messageType = INSTRUCTION_TYPES[rm.selectedControlType]
    if (!messageType) throw new Error(`Resource ${rm.resourceId} has ${rm.selectedControlType} selected, which takes no instructions from the simulator`)
    const time = input.executionTime ?? Date.now()
    // new Date(true) would be a valid time in 1970
    const executionTime = new Date(typeof time === 'string' || typeof time === 'number' ? time : NaN)
    if (isNaN(executionTime.getTime())) throw new Error(`executionTime ${String(input.executionTime)} is not a time`)
    const instruction = {
      message_type: messageType,
      message_id: generateId(),
      id: generateId(),
      execution_time: executionTime.toISOString(),
      abnormal_condition: input.abnormalCondition ?? false
    }
    switch (messageType) {
      case MessageType.OMBC_INSTRUCTION:
        return { ...instruction, operation_mode_id: input.operationModeId, operation_mode_factor: input.operationModeFactor ?? 1 }
      case MessageType.FRBC_INSTRUCTION:
        return { ...instruction, actuator_id: input.actuatorId, operation_mode: input.operationModeId, operation_mode_factor: input.operationModeFactor ?? 1 }
      default: {
        const constraints = rm.powerConstraints
        if (!constraints) throw new Error(`Resource ${rm.resourceId} sent no PEBC.PowerConstraints yet`)
        // One envelope, for the first commodity quantity the constraints limit
        const [range] = constraints.allowed_limit_ranges as Array<{ commodity_quantity: string }>
        return {
          ...instruction,
          power_constraints_id: constraints.id,
          power_envelopes: [{
            id: generateId(),
            commodity_quantity: input.commodityQuantity ?? range.commodity_quantity,
            power_envelope_elements: [{ duration: input.duration ?? DEFAULT_PEBC_DURATION_MS, lower_limit: input.lowerLimit, upper_limit: input.upperLimit }]
          }]
        }
      }
    }
  }

  private _target (resourceId: string | undefined): RmConnection {
    const rms = [...this._rms].filter((rm) => rm.resourceId !== undefined)
    if (resourceId !== undefined) {
      const rm = rms.find((rm) => rm.resourceId === resourceId)
      if (!rm) throw new Error(`No resource manager with resource ID ${resourceId} is connected`)
      return rm
    }
    if (rms.length === 0) throw new Error('No resource manager is connected')
    if (rms.length > 1) throw new Error(`${rms.length} resource managers are connected: set msg.resourceId`)
    return rms[0]
  }

  private _send (rm: RmConnection, msg: object): void {
    // ws drops a message sent on a closing socket without a word
    if (rm.ws.readyState !== rm.ws.OPEN) throw new Error(`Resource ${rm.resourceId}'s connection is closed, ${(msg as S2IncomingMessage).message_type} not sent`)
    // Validated as sent: JSON turns NaN and Infinity into null
    const json = JSON.stringify(msg)
    const sent = JSON.parse(json) as S2IncomingMessage
    const validation = validateS2Message(sent)
    if (!validation.valid) {
      throw new Error(`${sent.message_type} failed S2 schema validation, not sent: ${(validation.errors ?? []).join('; ')}`)
    }
    rm.ws.send(json)
    this._onMessage({ direction: 'sent', resourceId: rm.resourceId, message: sent })
  }
}
