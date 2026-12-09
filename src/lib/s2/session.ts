import {
  MessageType,
  ControlType,
  ControlTypeValue,
  ReceptionStatusResult,
  InstructionStatus,
  InstructionStatusValue,
  S2IncomingMessage,
  RmDetails,
  OMBCSystemDescriptionConfig,
  OMBCStatusConfig,
  FRBCStatusPayload,
  FRBCSystemDescriptionPayload,
  PEBCPowerConstraintsInput,
  makeReceptionStatus,
  makeHandshake,
  makeResourceManagerDetails,
  makeOMBCSystemDescription,
  makeOMBCStatus,
  makeFRBCSystemDescription,
  makeFRBCLeakageBehaviour,
  makeFRBCActuatorStatus,
  makeFRBCStorageStatus,
  makeFRBCTimerStatus,
  makeFRBCUsageForecast,
  makeFRBCFillLevelTargetProfile,
  makePEBCPowerConstraints,
  makeInstructionStatusUpdate,
  parse,
  stripNulls
} from './messages'
import { validateS2Message } from './schema-validation'

/**
 * S2 session states.
 */
export const State = Object.freeze({
  HANDSHAKING: 'HANDSHAKING', // Handshake sent by RM, waiting for HandshakeResponse from CEM
  CONNECTED: 'CONNECTED' // HandshakeResponse received, session active
} as const)

export type StateValue = (typeof State)[keyof typeof State]

// A control type may never report a final status (s2-ombc doesn't), so only the newest are kept.
const MAX_OPEN_INSTRUCTIONS = 1000

const FINAL_INSTRUCTION_STATUSES: InstructionStatusValue[] = [
  InstructionStatus.REJECTED,
  InstructionStatus.REVOKED,
  InstructionStatus.SUCCEEDED,
  InstructionStatus.ABORTED
]

const REVOCABLE_INSTRUCTION_TYPES: string[] = [MessageType.FRBC_INSTRUCTION, MessageType.PEBC_INSTRUCTION]

// How long a PEBC revoke waits for s2-pebc's REVOKED before it is rejected.
const REVOKED_TIMEOUT_MS = 2000

/** Control-type-namespaced status payload, e.g. `{ ombc: OMBCStatusConfig }`. */
export interface StatusPayload {
  ombc?: OMBCStatusConfig
  frbc?: FRBCStatusPayload
  [key: string]: unknown
}

/** Control-type-namespaced system description payload, e.g. `{ ombc: OMBCSystemDescriptionConfig }`. */
export interface SystemDescriptionPayload {
  ombc?: OMBCSystemDescriptionConfig
  frbc?: FRBCSystemDescriptionPayload
  [key: string]: unknown
}

export interface S2SessionOptions {
  cemId: string
  rmDetails?: RmDetails
  onSend?: (msg: object) => void
  onStateChange?: (state: StateValue) => void
  onMessage?: (msg: S2IncomingMessage) => void
  onInstruction?: (msg: S2IncomingMessage) => void
  onError?: (err: Error) => void
  onWarn?: (msg: string) => void
  retryDelayMs?: number
}

/**
 * S2Session manages the S2 protocol state for a single CEM connection.
 *
 * The RM (us) initiates the Handshake immediately after the CEM connects.
 * This applies to both transports:
 * - D-Bus (acload): CEM calls Connect on D-Bus, RM sends Handshake via Message signal
 * - WebSocket (future): CEM opens WS connection, RM sends Handshake over the socket
 *
 * Usage:
 *   const session = new S2Session({
 *     cemId,
 *     rmDetails,
 *     onSend:        (msg) => <send S2 message object to CEM>,
 *     onStateChange: (state) => ...,
 *     onMessage:     (msg) => <forward received message downstream>,
 *     onError:       (err) => ...
 *   })
 *
 *   session.start()              // sends Handshake, call after Connect
 *   session.handleMessage(msg)   // call for each Message from the CEM
 *   session.send(msg)            // send an outbound S2 message (only when CONNECTED)
 */
export class S2Session {
  private readonly _cemId: string
  private _rmDetails: RmDetails | undefined
  private readonly _onSend: (msg: object) => void
  private readonly _onStateChange: (state: StateValue) => void
  private readonly _onMessage: (msg: S2IncomingMessage) => void
  private readonly _onInstruction: (msg: S2IncomingMessage) => void
  private readonly _onError: (err: Error) => void
  private readonly _onWarn: (msg: string) => void
  private readonly _retryDelayMs: number
  private readonly _sentMessages: Map<string, { msg: object, retryCount: number }>
  private readonly _retryTimers: Map<string, ReturnType<typeof setTimeout>>
  private readonly _warnedNullFields: Set<string>
  private readonly _openInstructions: Map<string, string>
  private readonly _pendingRevokes: Map<string, { instructionId: string, timer: ReturnType<typeof setTimeout> }>
  private _state: StateValue
  private _selectedControlType: ControlTypeValue | string
  private _lastKeepAlive: Date | null
  private _pebcPowerConstraints: PEBCPowerConstraintsInput | null

  constructor ({ cemId, rmDetails, onSend, onStateChange, onMessage, onInstruction, onError, onWarn, retryDelayMs }: S2SessionOptions) {
    this._cemId = cemId
    this._rmDetails = rmDetails
    this._onSend = onSend || (() => {})
    this._onStateChange = onStateChange || (() => {})
    this._onMessage = onMessage || (() => {})
    this._onInstruction = onInstruction || this._onMessage
    this._onError = onError || ((err) => console.error(err))
    this._onWarn = onWarn || ((msg) => console.warn(msg))
    this._retryDelayMs = retryDelayMs ?? 5000
    this._sentMessages = new Map()
    this._retryTimers = new Map()
    this._warnedNullFields = new Set()
    this._openInstructions = new Map()
    this._pendingRevokes = new Map()

    this._state = State.HANDSHAKING
    this._selectedControlType = ControlType.NO_SELECTION
    this._lastKeepAlive = null
    this._pebcPowerConstraints = null
  }

  get cemId (): string { return this._cemId }
  get state (): StateValue { return this._state }
  get selectedControlType (): ControlTypeValue | string { return this._selectedControlType }
  get lastKeepAlive (): Date | null { return this._lastKeepAlive }

  /**
   * Cancel pending retry timers and clear the sent-message buffer.
   * Call when the session is no longer needed (disconnect, node close).
   */
  dispose (): void {
    for (const timer of this._retryTimers.values()) {
      clearTimeout(timer)
    }
    this._retryTimers.clear()
    this._sentMessages.clear()
    for (const { timer } of this._pendingRevokes.values()) clearTimeout(timer)
    this._pendingRevokes.clear()
  }

  /**
   * Record that a keepalive was received from the CEM.
   */
  keepAlive (): void {
    this._lastKeepAlive = new Date()
  }

  /**
   * Send the initial Handshake to the CEM. Call once after the CEM connects.
   */
  start (): void {
    this._send(makeHandshake(this._cemId))
  }

  /**
   * Start a session whose S2 version was agreed before it opened (S2 Connect's session
   * initiation), so it has no Handshake.
   */
  startWithoutHandshake (): void {
    this._setState(State.CONNECTED)
    this._sendResourceManagerDetails()
  }

  /**
   * Process an S2 message received from the CEM.
   * Accepts a raw JSON string or an already-parsed object.
   */
  handleMessage (raw: string | S2IncomingMessage): void {
    let msg: S2IncomingMessage | null
    if (raw && typeof raw === 'object') {
      if (!raw.message_type) {
        this._onError(new Error('S2 message missing message_type'))
        return
      }
      msg = raw
    } else {
      msg = parse(raw as string, this._onError)
    }
    if (!msg) return

    // Some CEM implementations send explicit `null` for an absent optional field instead of
    // omitting the key (e.g. diagnostic_label: null), which no S2 schema accepts - see
    // stripNulls() for why dropping those before validation is safe. Warn once per distinct
    // (message_type, field) combination per session rather than on every occurrence, since a
    // non-compliant CEM will otherwise repeat the same null on every message of that type.
    const nullPaths: string[] = []
    msg = stripNulls(msg, (path) => nullPaths.push(path))
    if (nullPaths.length > 0) {
      const messageType = msg.message_type
      const newPaths = nullPaths.filter((path) => {
        const key = `${messageType}${path}`
        if (this._warnedNullFields.has(key)) return false
        this._warnedNullFields.add(key)
        return true
      })
      if (newPaths.length > 0) {
        this._onWarn(`CEM ${this._cemId} sent explicit null for field(s) ${newPaths.join(', ')} on ${messageType} - normalizing to absent before validation (further occurrences won't be logged again this session)`)
      }
    }

    const validation = validateS2Message(msg)
    if (!validation.valid) {
      this._onError(new Error(`Incoming ${msg.message_type} failed S2 schema validation: ${(validation.errors ?? []).join('; ')}`))
      return
    }

    switch (msg.message_type) {
      case MessageType.HANDSHAKE:
        // CEM's own Handshake (role: CEM) - ack and forward as a regular message
        this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.OK))
        this._onMessage(msg)
        break

      case MessageType.HANDSHAKE_RESPONSE:
        this._handleHandshakeResponse(msg)
        break

      case MessageType.SELECT_CONTROL_TYPE:
        this._handleSelectControlType(msg)
        break

      case MessageType.RECEPTION_STATUS: {
        const statusResult = (msg as { status?: string }).status
        const subjectId = (msg as { subject_message_id?: string }).subject_message_id
        if (subjectId && statusResult === ReceptionStatusResult.OK) {
          const pendingTimer = this._retryTimers.get(subjectId)
          if (pendingTimer) { clearTimeout(pendingTimer); this._retryTimers.delete(subjectId) }
          this._sentMessages.delete(subjectId)
        } else if (subjectId && statusResult === ReceptionStatusResult.TEMPORARY_ERROR) {
          const entry = this._sentMessages.get(subjectId)
          if (entry && entry.retryCount < 1) {
            entry.retryCount++
            const timer = setTimeout(() => {
              this._retryTimers.delete(subjectId)
              const e = this._sentMessages.get(subjectId)
              if (e) this._onSend(e.msg)
            }, this._retryDelayMs)
            this._retryTimers.set(subjectId, timer)
          } else if (entry) {
            this._sentMessages.delete(subjectId)
            this._onError(new Error(`Message ${subjectId} rejected with TEMPORARY_ERROR after retry`))
          }
        }
        this._onMessage(msg)
        break
      }

      case MessageType.REVOKE_OBJECT: {
        // s2-pebc keeps its schedules across sessions, so it decides on a PEBC instruction from
        // an earlier session itself.
        const openType = this._openInstructions.get(msg.object_id as string)
        if ((msg.object_type as string).endsWith('Instruction') && openType !== msg.object_type &&
            !(openType === undefined && msg.object_type === MessageType.PEBC_INSTRUCTION)) {
          this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.PERMANENT_ERROR, `No open ${msg.object_type as string} ${msg.object_id as string}`))
          break
        }
        // Only s2-pebc knows whether it holds a PEBC instruction. It sends REVOKED if it does, and
        // EN 50491-12-2 §9.3.6 allows OK only after that status, so wait for it before answering.
        if (msg.object_type === MessageType.PEBC_INSTRUCTION) {
          this._awaitRevoked(msg.message_id as string, msg.object_id as string)
          this._onMessage(msg)
          break
        }
        // Forward before answering: s2-rm sends REVOKED for an instruction it still holds, and
        // EN 50491-12-2 §9.6.10 requires that status by the time the CEM gets the OK. One already
        // passed on is revoked only by s2-frbc, whose REVOKED follows the OK.
        this._onMessage(msg)
        if ((msg.object_type as string).endsWith('Instruction') && this._openInstructions.has(msg.object_id as string) &&
            !REVOCABLE_INSTRUCTION_TYPES.includes(msg.object_type as string)) {
          this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.PERMANENT_ERROR, `Instruction ${msg.object_id as string} can no longer be revoked`))
          break
        }
        this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.OK))
        break
      }

      case MessageType.INSTRUCTION:
      case MessageType.FRBC_INSTRUCTION:
      case MessageType.DDBC_INSTRUCTION:
      case MessageType.OMBC_INSTRUCTION:
      case MessageType.PEBC_INSTRUCTION:
      case MessageType.PPBC_SCHEDULE_INSTRUCTION:
      case MessageType.PPBC_START_INTERRUPTION_INSTRUCTION:
      case MessageType.PPBC_END_INTERRUPTION_INSTRUCTION:
        this._ackAndForward(msg)
        break

      default:
        this._onMessage(msg)
        break
    }
  }

  /**
   * Send an S2 message object to the CEM. Only valid when CONNECTED.
   */
  send (msg: object): void {
    if (this._state !== State.CONNECTED) {
      this._onError(new Error(`Cannot send in state ${this._state} for CEM ${this._cemId}`))
      return
    }
    this._send(msg)
  }

  /**
   * Re-send ResourceManagerDetails with updated details (e.g. after available_control_types
   * changes at runtime) - only while CONNECTED, since a session still HANDSHAKING sends its
   * ResourceManagerDetails once the handshake completes, via the stored `_rmDetails` this
   * also updates.
   */
  resendResourceManagerDetails (rmDetails: RmDetails): void {
    this._rmDetails = rmDetails
    if (this._state === State.CONNECTED) {
      this._send(makeResourceManagerDetails(rmDetails))
    }
  }

  /**
   * Store PEBC power constraints and send them to the CEM immediately if
   * PEBC is the active control type. Stored constraints are also sent
   * automatically when SelectControlType(PEBC) is received.
   */
  setPEBCPowerConstraints (input: PEBCPowerConstraintsInput): void {
    this._pebcPowerConstraints = input
    if (this._state === State.CONNECTED &&
        this._selectedControlType === ControlType.PEBC) {
      this._send(makePEBCPowerConstraints(input))
    }
  }

  /**
   * Send a control-type-namespaced status message to the CEM.
   * The control-type node (e.g. s2-ombc) owns tracking of the previous
   * value and any transition timestamp - this just dispatches to the
   * matching S2 status message and sends it when CONNECTED.
   */
  updateStatus (controlType: ControlTypeValue | string, payload: StatusPayload): void {
    if (controlType === ControlType.OMBC && payload.ombc) {
      if (this._state === State.CONNECTED) {
        this._send(makeOMBCStatus(payload.ombc))
      }
      return
    }
    if (controlType === ControlType.FRBC && payload.frbc) {
      const frbc = payload.frbc
      // One S2 message per entry present, in a fixed order: actuator state first, so a CEM
      // that plans on StorageStatus already knows which mode each actuator is in.
      const messages: object[] = [
        ...(frbc.actuatorStatuses || []).map(makeFRBCActuatorStatus),
        ...(frbc.storageStatus ? [makeFRBCStorageStatus(frbc.storageStatus)] : []),
        ...(frbc.timerStatuses || []).map(makeFRBCTimerStatus),
        ...(frbc.usageForecast ? [makeFRBCUsageForecast(frbc.usageForecast)] : []),
        ...(frbc.fillLevelTargetProfile ? [makeFRBCFillLevelTargetProfile(frbc.fillLevelTargetProfile)] : [])
      ]
      if (messages.length === 0) {
        this._onError(new Error('FRBC status update has none of actuatorStatuses, storageStatus, timerStatuses, usageForecast, fillLevelTargetProfile'))
        return
      }
      if (this._state === State.CONNECTED) {
        for (const msg of messages) this._send(msg)
      }
      return
    }
    this._onError(new Error(`No status message available for control type ${controlType}`))
  }

  /**
   * Send a control-type-namespaced system description message to the CEM.
   */
  sendSystemDescription (controlType: ControlTypeValue | string, payload: SystemDescriptionPayload): void {
    if (controlType === ControlType.OMBC && payload.ombc) {
      if (this._state === State.CONNECTED) {
        this._send(makeOMBCSystemDescription(payload.ombc))
      }
      return
    }
    if (controlType === ControlType.FRBC && payload.frbc && payload.frbc.systemDescription) {
      if (this._state === State.CONNECTED) {
        this._send(makeFRBCSystemDescription(payload.frbc.systemDescription))
        if (payload.frbc.leakageBehaviour) {
          this._send(makeFRBCLeakageBehaviour(payload.frbc.leakageBehaviour))
        }
      }
      return
    }
    this._onError(new Error(`No system description message available for control type ${controlType}`))
  }

  /**
   * Send an InstructionStatusUpdate for an instruction previously received from the CEM.
   * Use this to report STARTED, SUCCEEDED, ABORTED, etc. after ACCEPTED was auto-sent.
   *
   * @param instructionId - the `id` field of the instruction (not its message_id)
   * @param status - one of InstructionStatus values
   */
  sendInstructionStatus (instructionId: string, status: InstructionStatusValue): void {
    if (FINAL_INSTRUCTION_STATUSES.includes(status)) this._openInstructions.delete(instructionId)
    this._send(makeInstructionStatusUpdate(instructionId, status))
    if (status !== InstructionStatus.REVOKED) return
    for (const [messageId, revoke] of this._pendingRevokes) {
      if (revoke.instructionId === instructionId) {
        clearTimeout(revoke.timer)
        this._pendingRevokes.delete(messageId)
        this._send(makeReceptionStatus(messageId, ReceptionStatusResult.OK))
        return
      }
    }
  }

  // -- private --

  /**
   * Buffer the message by its message_id (if present) and forward to onSend.
   * Buffered messages can be retried when the CEM responds with TEMPORARY_ERROR.
   */
  private _send (msg: object): void {
    const m = msg as Record<string, unknown>

    const validation = validateS2Message(msg)
    if (!validation.valid) {
      this._onError(new Error(`Outgoing ${String(m.message_type)} failed S2 schema validation, not sent: ${(validation.errors ?? []).join('; ')}`))
      return
    }

    if (typeof m.message_id === 'string') {
      this._sentMessages.set(m.message_id, { msg, retryCount: 0 })
    }
    this._onSend(msg)
  }

  private _setState (newState: StateValue): void {
    if (newState !== this._state) {
      this._state = newState
      this._onStateChange(newState)
    }
  }

  private _handleHandshakeResponse (msg: S2IncomingMessage): void {
    if (this._state !== State.HANDSHAKING) {
      this._onError(new Error(`Unexpected HandshakeResponse in state ${this._state} for CEM ${this._cemId}`))
      return
    }
    this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.OK))
    this._setState(State.CONNECTED)
    this._onMessage(msg)
    this._sendResourceManagerDetails()
  }

  private _sendResourceManagerDetails (): void {
    if (this._rmDetails) {
      this._send(makeResourceManagerDetails(this._rmDetails))
    } else {
      this._onError(new Error(`No rmDetails configured - cannot send ResourceManagerDetails for CEM ${this._cemId}`))
    }
  }

  private _handleSelectControlType (msg: S2IncomingMessage): void {
    this._selectedControlType = (msg.control_type as string) || ControlType.NO_SELECTION
    this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.OK))
    this._onMessage(msg)

    // System description and status for the selected control type are no longer
    // sent automatically here - the matching control-type node (e.g. s2-ombc)
    // observes this message on s2-rm's "from CEM" output and pushes them back
    // via the SystemDescription/UpdateStatus commands.
    const controlType = msg.control_type as string
    if (controlType === ControlType.PEBC && this._pebcPowerConstraints) {
      this._send(makePEBCPowerConstraints(this._pebcPowerConstraints))
    }
  }

  private _awaitRevoked (messageId: string, instructionId: string): void {
    // A CEM may resend a revoke it got no answer for yet; the first one's timer answers both.
    if (this._pendingRevokes.has(messageId)) return
    const timer = setTimeout(() => {
      this._pendingRevokes.delete(messageId)
      this._send(makeReceptionStatus(messageId, ReceptionStatusResult.PERMANENT_ERROR, `Instruction ${instructionId} was not revoked`))
    }, REVOKED_TIMEOUT_MS)
    this._pendingRevokes.set(messageId, { instructionId, timer })
  }

  private _ackAndForward (msg: S2IncomingMessage): void {
    this._send(makeReceptionStatus(msg.message_id as string, ReceptionStatusResult.OK))
    const instructionId = (msg as Record<string, unknown>).id
    // ACCEPTED is not gated by skipInstructionStatus (s2-rm-config): the S2 spec requires
    // an InstructionStatusUpdate for every instruction until it reaches a terminal state, and
    // this one is a single cheap message per instruction, unlike the higher-frequency STARTED
    // updates that flag is meant to reduce.
    if (typeof instructionId === 'string') {
      if (this._openInstructions.size >= MAX_OPEN_INSTRUCTIONS) this._openInstructions.delete(this._openInstructions.keys().next().value as string)
      this._openInstructions.set(instructionId, msg.message_type)
      this._send(makeInstructionStatusUpdate(instructionId, InstructionStatus.ACCEPTED))
    }
    this._onInstruction(msg)
  }
}
