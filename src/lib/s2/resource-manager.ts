import { NodeMessage, NodeRedStatus } from '../../types/node-red'
import { S2Session, State, StatusPayload, SystemDescriptionPayload } from './session'
import { makePowerForecast, makePowerMeasurement, MessageType, ControlType, ReceptionStatusResult, InstructionStatus, InstructionStatusValue, PEBCPowerConstraintsInput, PowerForecastInput, PowerMeasurementValue, RmDetails } from './messages'

interface PendingInstruction {
  messageId: string
  instructionId: string | undefined
  instruction: Record<string, unknown>
  cemId: string
  /** The control type the CEM had selected when it sent the instruction. */
  controlType: string
  executionTimeMs: number
}

const PENDING_INSTRUCTIONS_KEY = 's2PendingInstructions'
const PRUNE_GRACE_MS = 3_600_000 // 1 hour grace before an instruction is pruned
const DEFAULT_POLL_INTERVAL_MS = 2000

// Short status-bar labels for each advertised control type, so node.status can show what's
// currently controllable (e.g. after SetAvailableControlTypes) without truncating a full name.
const CONTROL_TYPE_ABBREVIATIONS: Record<string, string> = {
  [ControlType.NOT_CONTROLABLE]: 'NC',
  [ControlType.OMBC]: 'OMBC',
  [ControlType.FRBC]: 'FRBC',
  [ControlType.DDBC]: 'DDBC',
  [ControlType.PPBC]: 'PPBC',
  [ControlType.PEBC]: 'PEBC'
}

export interface S2ResourceManagerOptions {
  rmDetails: RmDetails
  nodeId: string
  pollIntervalMs?: number
  skipInstructionStatus?: boolean

  /** Port 1 - messages to send to the CEM (via transport). Pass null for "nothing on this port". */
  onSendToTransport: (msg: NodeMessage | null) => void
  /** Port 2 - all S2 messages from CEM (incl. instructions), plus lifecycle events. Pass null for "nothing on this port". */
  onEmitToCem: (msg: NodeMessage | null) => void
  onStatus: (status: NodeRedStatus) => void
  onLog: (msg: string) => void
  onWarn: (msg: string) => void
  onError: (msg: string) => void

  /** Backing store for the pending-instructions queue (e.g. flow context). */
  getContextValue: (key: string) => unknown
  setContextValue: (key: string, value: unknown) => void
  /** Resolves `{{global.xxx}}`/`{{flow.xxx}}` templates, used for `rmDetails.serialNumber`. */
  resolveContextTemplate: (template: string) => string
}

/**
 * S2ResourceManager - the generic S2 protocol state machine: handshake,
 * control-type selection, generic instruction ack/routing, one S2Session per
 * connected CEM. Extracted from `s2-rm`'s `registerType` body so it can be
 * constructed directly by both the `s2-rm` node and the `s2-resource`
 * composite node, with no behavior difference between them.
 *
 * Callback-based rather than tied to a Node-RED node instance - see
 * S2ResourceManagerOptions.
 */
export class S2ResourceManager {
  private readonly opts: S2ResourceManagerOptions
  private readonly rmDetails: RmDetails
  // Deploy-time configured control types, kept separate from rmDetails.availableControlTypes
  // (which SetAvailableControlTypes mutates) so `{ isControllable: true }` has a stable value
  // to restore to.
  private readonly configuredControlTypes: string[]
  private readonly sessions = new Map<string, S2Session>()
  private readonly pollTimer: ReturnType<typeof setInterval>
  private readonly pollIntervalMs: number
  private readonly isSkipInstructionStatus: boolean
  private pendingPEBCConstraints: PEBCPowerConstraintsInput | null = null
  private statusTimer: ReturnType<typeof setTimeout> | null = null

  constructor (opts: S2ResourceManagerOptions) {
    this.opts = opts
    // Shallow-copy rather than mutate opts.rmDetails in place - availableControlTypes
    // is updated over this instance's lifetime (see SetAvailableControlTypes), and the
    // caller's own object shouldn't change out from under it as a side effect.
    this.rmDetails = { ...opts.rmDetails }
    this.configuredControlTypes = [...opts.rmDetails.availableControlTypes]
    this.pollIntervalMs = opts.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS
    this.isSkipInstructionStatus = opts.skipInstructionStatus === true

    this.updateStatus()

    // Poll at the configured interval: dispatch due non-PEBC instructions, prune expired entries.
    // PEBC instructions bypass this queue entirely (see onInstruction) - their timing is owned by s2-pebc.
    this.pollTimer = setInterval(() => this.pollPending(), this.pollIntervalMs).unref()
  }

  // One queue per resource manager: several of them can share a tab's flow context, and every
  // transport names its CEM 'cem'.
  private get pendingKey (): string {
    return `${PENDING_INSTRUCTIONS_KEY}_${this.opts.nodeId}`
  }

  private getPending (): PendingInstruction[] {
    return (this.opts.getContextValue(this.pendingKey) as PendingInstruction[] | undefined) || []
  }

  private setPending (pending: PendingInstruction[]): void {
    this.opts.setContextValue(this.pendingKey, pending)
  }

  private addToPending (item: PendingInstruction): void {
    const pending = this.getPending()
    const idx = pending.findIndex(p => p.messageId === item.messageId)
    if (idx >= 0) {
      pending[idx] = item
    } else {
      pending.push(item)
    }
    this.setPending(pending)
  }

  /** Instructions queued in a session are void once it ends. */
  private dropPending (cemId: string): void {
    this.setPending(this.getPending().filter(p => p.cemId !== cemId))
  }

  private pollPending (): void {
    const pending = this.getPending()
    if (pending.length === 0) return
    const now = Date.now()
    let changed = false
    const remaining: PendingInstruction[] = []
    for (const item of pending) {
      const expired = item.executionTimeMs + PRUNE_GRACE_MS < now
      if (expired) { changed = true; continue }
      if (item.executionTimeMs <= now) {
        changed = true
        const session = this.sessions.get(item.cemId)
        if (!session) continue
        if (item.instructionId && !this.isSkipInstructionStatus) {
          session.sendInstructionStatus(item.instructionId, InstructionStatus.STARTED)
        }
        this.opts.onEmitToCem({ payload: item.instruction, cemId: item.cemId, topic: item.instruction.message_type as string })
        continue
      }
      remaining.push(item)
    }
    if (changed) this.setPending(remaining)
  }

  // S2 is a 1:1 CEM<->RM relationship, so the status names the connected CEM.
  //
  // The currently-advertised control types are appended as a suffix (rather than woven into
  // the sentence) so SetAvailableControlTypes' effect is visible in node.status without
  // disturbing the fixed prefixes ('waiting for CEM'/'CEM connected (...)') that callers
  // (e.g. s2-resource's onStatus wrapper, see TRANSPORT_CEM_ID substitution) match on.
  private updateStatus (): void {
    const count = this.sessions.size
    const suffix = ` - ${this.rmDetails.availableControlTypes.map(t => CONTROL_TYPE_ABBREVIATIONS[t] || t).join(',')}`
    if (count === 0) {
      this.opts.onStatus({ fill: 'grey', shape: 'ring', text: `waiting for CEM${suffix}` })
    } else if (count === 1) {
      const [cemId] = this.sessions.keys()
      this.opts.onStatus({ fill: 'green', shape: 'dot', text: `CEM connected (${cemId})${suffix}` })
    } else {
      this.opts.onStatus({ fill: 'green', shape: 'dot', text: `${count} CEMs connected${suffix}` })
    }
  }

  /** Resolve context variable templates (e.g. `rmDetails.serialNumber`) against their current value. */
  private resolveRmDetails (): RmDetails {
    return this.rmDetails.serialNumber && this.rmDetails.serialNumber.includes('{{')
      ? { ...this.rmDetails, serialNumber: this.opts.resolveContextTemplate(this.rmDetails.serialNumber) || this.opts.nodeId }
      : this.rmDetails
  }

  private createSession (cemId: string): S2Session {
    // Resolve context variable templates at connect time (not at init)
    const resolvedDetails = this.resolveRmDetails()

    const session = new S2Session({
      cemId,
      rmDetails: resolvedDetails,

      onSend: (msg) => {
        const m = msg as Record<string, unknown>
        if (m.message_type === MessageType.PEBC_POWER_CONSTRAINTS && typeof m.id === 'string') {
          this.opts.setContextValue('pebcConstraintsId', m.id)
        }
        this.opts.onSendToTransport({ payload: { s2Signal: 'Message', message: msg }, cemId })
      },

      onStateChange: (state) => {
        if (state === State.CONNECTED) {
          // Not "handshake complete": an S2 Connect session has no Handshake.
          this.opts.onLog(`CEM ${cemId} session established`)
        }
        this.updateStatus()
      },

      onMessage: (msg) => {
        if (msg.message_type === MessageType.RECEPTION_STATUS &&
            msg.status && msg.status !== ReceptionStatusResult.OK) {
          const diag = msg.diagnostic_label ? `: ${msg.diagnostic_label}` : ''
          this.opts.onWarn(`CEM ${cemId} rejected message ${msg.subject_message_id || '?'} with ${msg.status}${diag}`)
          if (this.statusTimer) clearTimeout(this.statusTimer)
          this.opts.onStatus({ fill: 'yellow', shape: 'dot', text: `CEM rejection: ${msg.status}` })
          this.statusTimer = setTimeout(() => { this.statusTimer = null; this.updateStatus() }, 5000)
        }
        if (msg.message_type === MessageType.REVOKE_OBJECT) {
          const revokedId = (msg as { object_id?: string }).object_id
          const revokedObjectType = (msg as { object_type?: string }).object_type
          if (revokedId && revokedObjectType && revokedObjectType.endsWith('Instruction')) {
            const pending = this.getPending()
            const revokedItem = pending.find(p => p.instructionId === revokedId)
            if (revokedItem) {
              this.setPending(pending.filter(p => p.instructionId !== revokedId))
              // Not gated by skipInstructionStatus: S2 requires a final status for every instruction.
              const sess = this.sessions.get(cemId)
              if (sess) sess.sendInstructionStatus(revokedId, InstructionStatus.REVOKED)
            }
          }
        }
        this.opts.onEmitToCem({ payload: msg, cemId, topic: msg.message_type })
        if (msg.message_type === MessageType.SELECT_CONTROL_TYPE) {
          const controlType = (msg.control_type as string) || ControlType.NO_SELECTION
          // A switch to another control type ends the instructions queued under the previous one,
          // also when the CEM switches back before they are due.
          const pending = this.getPending()
          const obsolete = pending.filter(p => p.cemId === cemId && p.controlType !== controlType)
          if (obsolete.length > 0) {
            this.setPending(pending.filter(p => !obsolete.includes(p)))
            for (const p of obsolete) if (p.instructionId) this.sessions.get(cemId)?.sendInstructionStatus(p.instructionId, InstructionStatus.ABORTED)
          }
          const isActive = controlType !== ControlType.NO_SELECTION && controlType !== ControlType.NOT_CONTROLABLE
          this.opts.onSendToTransport({ payload: { 'S2/0/Active': isActive ? 1 : 0 } })
          if ((this.rmDetails.providesPowerMeasurementTypes || []).length > 0) {
            this.opts.onSendToTransport({
              payload: {
                s2Signal: 'PowerMeasurementStart',
                commodityQuantities: this.rmDetails.providesPowerMeasurementTypes
              },
              cemId
            })
          }
        }
      },

      onInstruction: (msg) => {
        const rawMsg = msg as Record<string, unknown>
        const messageId = rawMsg.message_id as string | undefined
        const instructionId = rawMsg.id as string | undefined
        const executionTimeStr = rawMsg.execution_time as string | undefined
        const executionTimeMs = executionTimeStr ? new Date(executionTimeStr).getTime() : Date.now()

        if (msg.message_type === MessageType.PEBC_INSTRUCTION) {
          // PEBC schedule accumulation and per-element dispatch timing is owned by s2-pebc -
          // deliver the raw instruction immediately so it can build/dispatch with its own timers.
          this.opts.onEmitToCem({ payload: msg, cemId, topic: msg.message_type })
          return
        }

        const now = Date.now()
        if (executionTimeMs <= now) {
          const session = this.sessions.get(cemId)
          if (session && instructionId && !this.isSkipInstructionStatus) {
            session.sendInstructionStatus(instructionId, InstructionStatus.STARTED)
          }
          this.opts.onEmitToCem({ payload: msg, cemId, topic: msg.message_type })
        } else {
          if (messageId) {
            this.addToPending({
              messageId,
              instructionId,
              instruction: rawMsg,
              cemId,
              controlType: this.sessions.get(cemId)?.selectedControlType ?? ControlType.NO_SELECTION,
              executionTimeMs
            })
          }
        }
      },

      onError: (err) => {
        this.opts.onError(`S2 session error for CEM ${cemId}: ${err.message}`)
      },

      onWarn: (msg) => {
        // session's warning already starts with "CEM ${cemId}", so pass it through as-is
        this.opts.onWarn(msg)
      }
    })
    this.sessions.set(cemId, session)
    if (this.pendingPEBCConstraints) {
      session.setPEBCPowerConstraints(this.pendingPEBCConstraints)
    }
    return session
  }

  /**
   * Handle one input message, in the same shape s2-rm's node input handler
   * accepts today: `{ payload: { command, cemId, ... } }`.
   */
  handleInput (msg: NodeMessage, done: (err?: Error) => void): void {
    if (!msg.payload || typeof msg.payload !== 'object') {
      done(new Error('msg.payload must be an object'))
      return
    }

    const { command, cemId, message, keepAliveInterval, handshake } = msg.payload as {
      command?: string
      cemId?: string
      message?: unknown
      keepAliveInterval?: number
      handshake?: boolean
    }

    if (!command) {
      done(new Error("msg.payload must have a 'command' field"))
      return
    }

    // PowerConstraints applies globally (all current + future sessions), so unlike every
    // other command it does not require a cemId - a control-type node can push a default
    // at deploy time, before any CEM has connected.
    if (command === 'PowerConstraints') {
      const { constraints } = msg.payload as { constraints?: PEBCPowerConstraintsInput }
      if (!constraints || typeof constraints !== 'object') {
        done(new Error('PowerConstraints requires a constraints object'))
        return
      }
      this.pendingPEBCConstraints = constraints
      for (const session of this.sessions.values()) {
        session.setPEBCPowerConstraints(constraints)
      }
      done()
      return
    }

    // ReplaySelection lets a control-type node that restarted while s2-rm kept its sessions (a
    // modified-nodes deploy) learn each connected CEM's current selection: it is re-emitted on
    // the "from CEM" output, marked replay: true. Selections of every control type are
    // replayed: a node that restarted may have missed a switch away from its type. Nothing is
    // sent to any CEM.
    if (command === 'ReplaySelection') {
      for (const [sessionCemId, session] of this.sessions) {
        if (session.state === State.CONNECTED) {
          this.opts.onEmitToCem({
            payload: { message_type: MessageType.SELECT_CONTROL_TYPE, control_type: session.selectedControlType, replay: true },
            cemId: sessionCemId,
            topic: MessageType.SELECT_CONTROL_TYPE
          })
        }
      }
      done()
      return
    }

    // SetAvailableControlTypes applies globally (all current + future sessions), so like
    // PowerConstraints it does not require a cemId - it changes what the RM itself
    // advertises, not something addressed to one CEM's session.
    if (command === 'SetAvailableControlTypes') {
      const { availableControlTypes, isControllable } = msg.payload as { availableControlTypes?: string[], isControllable?: boolean }
      const hasList = availableControlTypes !== undefined
      const hasFlag = isControllable !== undefined
      if (hasList === hasFlag) {
        done(new Error("SetAvailableControlTypes requires exactly one of 'availableControlTypes' or 'isControllable'"))
        return
      }
      if (hasList) {
        if (!Array.isArray(availableControlTypes)) {
          done(new Error('SetAvailableControlTypes requires an availableControlTypes array'))
          return
        }
        if (availableControlTypes.length === 0) {
          done(new Error('SetAvailableControlTypes requires at least one control type'))
          return
        }
        if (availableControlTypes.includes(ControlType.NO_SELECTION)) {
          done(new Error('SetAvailableControlTypes cannot advertise NO_SELECTION'))
          return
        }
        const invalidType = availableControlTypes.find(type => !Object.values(ControlType).includes(type as typeof ControlType[keyof typeof ControlType]))
        if (invalidType !== undefined) {
          done(new Error(`SetAvailableControlTypes contains unknown control type: ${invalidType}`))
          return
        }
        this.rmDetails.availableControlTypes = availableControlTypes
      } else {
        if (typeof isControllable !== 'boolean') {
          done(new Error('SetAvailableControlTypes requires isControllable to be a boolean'))
          return
        }
        if (!isControllable && !this.configuredControlTypes.includes(ControlType.NOT_CONTROLABLE)) {
          done(new Error('Cannot set isControllable to false because NOT_CONTROLABLE was not enabled at deploy time'))
          return
        }
        this.rmDetails.availableControlTypes = isControllable
          ? [...this.configuredControlTypes]
          : [ControlType.NOT_CONTROLABLE]
      }
      for (const session of this.sessions.values()) {
        session.resendResourceManagerDetails(this.resolveRmDetails())
      }
      this.updateStatus()
      done()
      return
    }

    if (!cemId) {
      done(new Error("msg.payload must have a 'cemId' field"))
      return
    }

    switch (command) {
      case 'Connect': {
        // S2 allows a resource manager one CEM at a time (EN 50491-12-2 §7.6.1).
        const [connectedCemId] = this.sessions.keys()
        if (connectedCemId !== undefined && connectedCemId !== cemId) {
          done(new Error(`CEM ${cemId} refused: CEM ${connectedCemId} is already connected, and S2 allows one CEM per resource manager`))
          return
        }
        if (this.sessions.has(cemId)) {
          this.opts.onWarn(`CEM ${cemId} connected again without prior Disconnect - replacing session`)
          this.sessions.get(cemId)!.dispose()
          this.sessions.delete(cemId)
        }
        this.dropPending(cemId)
        const session = this.createSession(cemId)
        if (handshake === false) {
          session.startWithoutHandshake()
        } else {
          session.start()
        }
        this.opts.onEmitToCem({ topic: 'Connected', cemId })
        this.opts.onLog(`CEM ${cemId} connected (keepAliveInterval: ${keepAliveInterval}s)`)
        this.updateStatus()
        done()
        break
      }

      case 'Message': {
        const session = this.sessions.get(cemId)
        if (!session) {
          done(new Error(`No session for CEM ${cemId} - missing Connect?`))
          return
        }
        if (message === undefined || message === null) {
          done(new Error(`message is missing for CEM ${cemId}`))
          return
        }
        session.handleMessage(message as string)
        done()
        break
      }

      case 'KeepAlive': {
        const kaSession = this.sessions.get(cemId)
        if (!kaSession) {
          this.opts.onWarn(`KeepAlive for unknown CEM ${cemId}`)
        } else {
          kaSession.keepAlive()
        }
        done()
        break
      }

      case 'PowerMeasurement': {
        const pmSession = this.sessions.get(cemId)
        if (!pmSession) {
          this.opts.onWarn(`PowerMeasurement for unknown CEM ${cemId} - ignoring`)
          done()
          return
        }
        const { values } = msg.payload as { values?: unknown[] }
        if (!Array.isArray(values) || values.length === 0) {
          done(new Error(`PowerMeasurement requires a non-empty values array for CEM ${cemId}`))
          return
        }
        pmSession.send(makePowerMeasurement(values as PowerMeasurementValue[]))
        done()
        break
      }

      case 'Forecast': {
        const { forecast } = msg.payload as { forecast?: PowerForecastInput }
        if (!forecast || !forecast.startTime || !Array.isArray(forecast.elements)) {
          done(new Error('Forecast requires a forecast object with startTime and elements'))
          return
        }
        const fcSession = this.sessions.get(cemId)
        if (!fcSession) {
          this.opts.onWarn(`Forecast for unknown CEM ${cemId} - ignoring`)
          done()
          return
        }
        fcSession.send(makePowerForecast(forecast))
        done()
        break
      }

      case 'Disconnect': {
        this.sessions.get(cemId)?.dispose()
        this.sessions.delete(cemId)
        this.dropPending(cemId)
        this.opts.onEmitToCem({ topic: 'Disconnected', cemId, reason: 'cem_initiated' })
        this.opts.onLog(`CEM ${cemId} disconnected`)
        this.updateStatus()
        done()
        break
      }

      case 'InstructionStatus': {
        const { instructionId, status } = msg.payload as { instructionId?: string, status?: string }
        if (!instructionId || typeof instructionId !== 'string') {
          done(new Error('InstructionStatus requires an instructionId string'))
          return
        }
        if (!status || !Object.values(InstructionStatus).includes(status as InstructionStatusValue)) {
          done(new Error(`InstructionStatus requires a valid status: ${Object.values(InstructionStatus).join(', ')}`))
          return
        }
        const isSession = this.sessions.get(cemId)
        if (!isSession) {
          this.opts.onWarn(`InstructionStatus for unknown CEM ${cemId} - ignoring`)
          done()
          return
        }
        isSession.sendInstructionStatus(instructionId, status as InstructionStatusValue)
        done()
        break
      }

      case 'UpdateStatus': {
        const { controlType, ...payload } = msg.payload as { controlType?: string, [key: string]: unknown }
        if (!controlType || typeof controlType !== 'string') {
          done(new Error('UpdateStatus requires a controlType string'))
          return
        }
        const usSession = this.sessions.get(cemId)
        if (!usSession) {
          this.opts.onWarn(`UpdateStatus for unknown CEM ${cemId} - ignoring`)
          done()
          return
        }
        usSession.updateStatus(controlType, payload as StatusPayload)
        done()
        break
      }

      case 'SystemDescription': {
        const { controlType, ...payload } = msg.payload as { controlType?: string, [key: string]: unknown }
        if (!controlType || typeof controlType !== 'string') {
          done(new Error('SystemDescription requires a controlType string'))
          return
        }
        const sdSession = this.sessions.get(cemId)
        if (!sdSession) {
          this.opts.onWarn(`SystemDescription for unknown CEM ${cemId} - ignoring`)
          done()
          return
        }
        sdSession.sendSystemDescription(controlType, payload as SystemDescriptionPayload)
        done()
        break
      }

      default:
        done(new Error(`Unknown command: ${command}`))
    }
  }

  /** Dispose all sessions and timers. Call on node close. */
  close (): void {
    if (this.statusTimer) {
      clearTimeout(this.statusTimer)
      this.statusTimer = null
    }
    clearInterval(this.pollTimer)
    for (const session of this.sessions.values()) {
      session.dispose()
    }
    this.sessions.clear()
  }
}
