import { S2Session, State, S2SessionOptions } from '../../src/lib/s2/session'
import { MessageType, ControlType, InstructionStatus, serialize } from '../../src/lib/s2/messages'

const defaultRmDetails = {
  resourceId: 'resource-uuid-1',
  name: 'Test AC Load',
  roles: [{ role: 'ENERGY_CONSUMER', commodity: 'ELECTRICITY' }],
  availableControlTypes: [ControlType.OMBC],
  providesForecast: false,
  providesPowerMeasurementTypes: [],
  instructionProcessingDelay: 0
}

function makeSession (overrides: Partial<S2SessionOptions> = {}) {
  const onSend = jest.fn()
  const onStateChange = jest.fn()
  const onMessage = jest.fn()
  const onError = jest.fn()
  const onWarn = jest.fn()
  const session = new S2Session({
    cemId: 'cem-1',
    rmDetails: defaultRmDetails,
    onSend,
    onStateChange,
    onMessage,
    onError,
    onWarn,
    ...overrides
  })
  return { session, onSend, onStateChange, onMessage, onError, onWarn }
}

function raw (obj: object): string {
  return serialize(obj)
}

describe('S2Session initial state', () => {
  it('starts in HANDSHAKING', () => {
    const { session } = makeSession()
    expect(session.state).toBe(State.HANDSHAKING)
  })

  it('exposes cemId', () => {
    const { session } = makeSession()
    expect(session.cemId).toBe('cem-1')
  })

  it('starts with NO_SELECTION control type', () => {
    const { session } = makeSession()
    expect(session.selectedControlType).toBe(ControlType.NO_SELECTION)
  })
})

describe('S2Session start', () => {
  it('sends a Handshake via onSend', () => {
    const { session, onSend } = makeSession()
    session.start()
    expect(onSend).toHaveBeenCalledTimes(1)
    const msg = onSend.mock.calls[0][0]
    expect(msg.message_type).toBe(MessageType.HANDSHAKE)
    expect(msg.role).toBe('RM')
    expect(Array.isArray(msg.supported_protocol_versions)).toBe(true)
  })

  it('remains in HANDSHAKING after start', () => {
    const { session } = makeSession()
    session.start()
    expect(session.state).toBe(State.HANDSHAKING)
  })
})

describe('S2Session CEM Handshake', () => {
  it('sends ReceptionStatus OK and forwards via onMessage', () => {
    const onInstruction = jest.fn()
    const { session, onSend, onMessage } = makeSession({ onInstruction })
    session.start()
    onSend.mockClear()

    session.handleMessage(raw({
      message_type: MessageType.HANDSHAKE,
      message_id: 'cem-hs-1',
      role: 'CEM',
      supported_protocol_versions: ['0.0.2-beta']
    }))

    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({
      message_type: MessageType.RECEPTION_STATUS,
      subject_message_id: 'cem-hs-1',
      status: 'OK'
    }))
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.HANDSHAKE }))
    expect(onInstruction).not.toHaveBeenCalled()
  })
})

describe('S2Session HandshakeResponse', () => {
  function startedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.onSend.mockClear()
    return mocks
  }

  it('transitions to CONNECTED on HandshakeResponse', () => {
    const { session, onStateChange, onMessage } = startedSession()

    session.handleMessage(raw({
      message_type: MessageType.HANDSHAKE_RESPONSE,
      message_id: 'hr1',
      selected_protocol_version: '0.0.2-beta'
    }))

    expect(session.state).toBe(State.CONNECTED)
    expect(onStateChange).toHaveBeenCalledWith(State.CONNECTED)
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.HANDSHAKE_RESPONSE }))
  })

  it('sends ReceptionStatus for HandshakeResponse', () => {
    const { session, onSend } = startedSession()

    session.handleMessage(raw({
      message_type: MessageType.HANDSHAKE_RESPONSE,
      message_id: 'hr1',
      selected_protocol_version: '0.0.2-beta'
    }))

    const ack = onSend.mock.calls[0][0]
    expect(ack.message_type).toBe(MessageType.RECEPTION_STATUS)
    expect(ack.subject_message_id).toBe('hr1')
    expect(ack.status).toBe('OK')
  })

  it('sends ResourceManagerDetails after HandshakeResponse', () => {
    const { session, onSend } = startedSession()

    session.handleMessage(raw({
      message_type: MessageType.HANDSHAKE_RESPONSE,
      message_id: 'hr1',
      selected_protocol_version: '0.0.2-beta'
    }))

    // call[0] is ReceptionStatus for HandshakeResponse, call[1] is ResourceManagerDetails
    const rmd = onSend.mock.calls[1][0]
    expect(rmd.message_type).toBe(MessageType.RESOURCE_MANAGER_DETAILS)
    expect(rmd.resource_id).toBe(defaultRmDetails.resourceId)
    expect(rmd.name).toBe(defaultRmDetails.name)
    expect(rmd.available_control_types).toEqual([ControlType.OMBC])
    expect(rmd.provides_power_measurement_types).toEqual([])
    expect(rmd.instruction_processing_delay).toBe(0)
    expect(rmd.message_id).toBeDefined()
  })

  it('calls onError when no rmDetails configured', () => {
    const onSend = jest.fn()
    const onError = jest.fn()
    const session = new S2Session({ cemId: 'cem-1', onSend, onError })
    session.start()
    session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('rmDetails') }))
  })

  it('calls onError if HandshakeResponse arrives when already CONNECTED', () => {
    const { session, onError } = startedSession()
    const hr = raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' })
    session.handleMessage(hr)
    session.handleMessage(hr)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('HandshakeResponse') }))
  })
})

describe('S2Session SelectControlType', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    mocks.onMessage.mockClear()
    return mocks
  }

  it('acks SelectControlType and updates selectedControlType', () => {
    const { session, onSend, onMessage } = connectedSession()

    session.handleMessage(raw({
      message_type: MessageType.SELECT_CONTROL_TYPE,
      message_id: 'sc1',
      control_type: 'FILL_RATE_BASED_CONTROL'
    }))

    expect(session.selectedControlType).toBe('FILL_RATE_BASED_CONTROL')

    const ack = onSend.mock.calls[0][0]
    expect(ack.message_type).toBe(MessageType.RECEPTION_STATUS)
    expect(ack.subject_message_id).toBe('sc1')
    expect(ack.status).toBe('OK')

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.SELECT_CONTROL_TYPE }))
  })

  it('acks NOT_CONTROLABLE and sends nothing else', () => {
    const { session, onSend, onMessage } = connectedSession()

    session.handleMessage(raw({
      message_type: MessageType.SELECT_CONTROL_TYPE,
      message_id: 'sc-nc',
      control_type: ControlType.NOT_CONTROLABLE
    }))

    expect(session.selectedControlType).toBe(ControlType.NOT_CONTROLABLE)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].message_type).toBe(MessageType.RECEPTION_STATUS)
    expect(onSend.mock.calls[0][0].subject_message_id).toBe('sc-nc')
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.SELECT_CONTROL_TYPE }))
  })

  it('does not send a system description or status message after selecting OMBC', () => {
    const { session, onSend } = connectedSession()

    session.handleMessage(raw({
      message_type: MessageType.SELECT_CONTROL_TYPE,
      message_id: 'sc2',
      control_type: 'OPERATION_MODE_BASED_CONTROL'
    }))

    expect(session.selectedControlType).toBe('OPERATION_MODE_BASED_CONTROL')
    // Only ReceptionStatus - system description/status delivery is now owned by s2-ombc
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0].message_type).toBe(MessageType.RECEPTION_STATUS)
  })
})

describe('S2Session updateStatus', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  it('sends OMBC.Status to CEM when called while CONNECTED', () => {
    const { session, onSend } = connectedSession()

    session.updateStatus(ControlType.OMBC, { ombc: { activeOperationModeId: 'mode-on', operationModeFactor: 1 } })

    expect(onSend).toHaveBeenCalledTimes(1)
    const msg = onSend.mock.calls[0][0]
    expect(msg.message_type).toBe(MessageType.OMBC_STATUS)
    expect(msg.active_operation_mode_id).toBe('mode-on')
    expect(msg.operation_mode_factor).toBe(1)
  })

  it('forwards previousOperationModeId/transitionTimestamp supplied by the caller', () => {
    const { session, onSend } = connectedSession()

    session.updateStatus(ControlType.OMBC, {
      ombc: {
        activeOperationModeId: 'mode-on',
        operationModeFactor: 1,
        previousOperationModeId: 'mode-off',
        transitionTimestamp: '2026-01-01T00:00:00.000Z'
      }
    })

    const msg = onSend.mock.calls[0][0]
    expect(msg.previous_operation_mode_id).toBe('mode-off')
    expect(msg.transition_timestamp).toBe('2026-01-01T00:00:00.000Z')
  })

  it('does not send when not CONNECTED', () => {
    const mocks = makeSession()
    mocks.session.start()

    mocks.session.updateStatus(ControlType.OMBC, { ombc: { activeOperationModeId: 'mode-on', operationModeFactor: 1 } })

    // Only the Handshake was sent, updateStatus should not have sent anything
    expect(mocks.onSend).toHaveBeenCalledTimes(1)
    expect(mocks.onSend.mock.calls[0][0].message_type).toBe(MessageType.HANDSHAKE)
  })

  it('calls onError for a control type with no known status message', () => {
    const { session, onError } = connectedSession()

    session.updateStatus(ControlType.PEBC, {})

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('POWER_ENVELOPE_BASED_CONTROL') }))
  })
})

describe('S2Session sendSystemDescription', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  it('sends OMBC.SystemDescription to CEM when called while CONNECTED', () => {
    const { session, onSend } = connectedSession()

    session.sendSystemDescription(ControlType.OMBC, {
      ombc: {
        operationModes: [{
          id: 'normal',
          diagnostic_label: 'Normal',
          power_ranges: [{ start_of_range: 0, end_of_range: 1000, commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC' }],
          abnormal_condition_only: false
        }],
        transitions: [],
        timers: []
      }
    })

    expect(onSend).toHaveBeenCalledTimes(1)
    const msg = onSend.mock.calls[0][0]
    expect(msg.message_type).toBe(MessageType.OMBC_SYSTEM_DESCRIPTION)
    expect(msg.operation_modes[0].id).toBe('normal')
  })

  it('does not send when not CONNECTED', () => {
    const mocks = makeSession()
    mocks.session.start()

    mocks.session.sendSystemDescription(ControlType.OMBC, { ombc: { operationModes: [] } })

    expect(mocks.onSend).toHaveBeenCalledTimes(1)
    expect(mocks.onSend.mock.calls[0][0].message_type).toBe(MessageType.HANDSHAKE)
  })

  it('calls onError for a control type with no known system description message', () => {
    const { session, onError } = connectedSession()

    session.sendSystemDescription(ControlType.PEBC, {})

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('POWER_ENVELOPE_BASED_CONTROL') }))
  })
})

const executionTime = new Date(Date.now() + 60000).toISOString()

// Each instruction message type has its own required fields per the S2 schema - these are the
// minimum extra fields (beyond message_type/message_id/id) each needs to pass validation.
const instructionFixtures: Record<string, Record<string, unknown>> = {
  [MessageType.FRBC_INSTRUCTION]: {
    actuator_id: 'act-1', operation_mode: 'mode-1', operation_mode_factor: 1, execution_time: executionTime, abnormal_condition: false
  },
  [MessageType.DDBC_INSTRUCTION]: {
    execution_time: executionTime, abnormal_condition: false, actuator_id: 'act-1', operation_mode_id: 'mode-1', operation_mode_factor: 1
  },
  [MessageType.OMBC_INSTRUCTION]: {
    execution_time: executionTime, operation_mode_id: 'mode-1', operation_mode_factor: 1, abnormal_condition: false
  },
  [MessageType.PEBC_INSTRUCTION]: {
    execution_time: executionTime, abnormal_condition: false, power_constraints_id: 'pc-1',
    power_envelopes: [{
      id: 'env-1',
      commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC',
      power_envelope_elements: [{ duration: 60000, upper_limit: 1000, lower_limit: -1000 }]
    }]
  },
  [MessageType.PPBC_SCHEDULE_INSTRUCTION]: {
    power_profile_id: 'pp-1', sequence_container_id: 'sc-1', power_sequence_id: 'ps-1', execution_time: executionTime, abnormal_condition: false
  }
}

describe('S2Session instruction handling', () => {
  const instructionTypes = Object.keys(instructionFixtures)

  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    mocks.onMessage.mockClear()
    return mocks
  }

  instructionTypes.forEach((type) => {
    it(`acks and forwards ${type}`, () => {
      const { session, onSend, onMessage } = connectedSession()
      session.handleMessage(raw({ message_type: type, message_id: 'i1', id: 'instr-1', ...instructionFixtures[type] }))
      const ack = onSend.mock.calls[0][0]
      expect(ack.message_type).toBe(MessageType.RECEPTION_STATUS)
      expect(ack.subject_message_id).toBe('i1')
      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: type }))
    })
  })
})

describe('S2Session send', () => {
  it('calls onSend when CONNECTED', () => {
    const { session, onSend } = makeSession()
    session.start()
    session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    onSend.mockClear()

    const msg = {
      message_type: MessageType.POWER_MEASUREMENT,
      message_id: 'pm1',
      measurement_timestamp: new Date().toISOString(),
      values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }]
    }
    session.send(msg)
    expect(onSend).toHaveBeenCalledWith(msg)
  })

  it('calls onError when not CONNECTED', () => {
    const { session, onError } = makeSession()
    session.send({ message_type: MessageType.POWER_MEASUREMENT, message_id: 'pm1' })
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('HANDSHAKING') }))
  })
})

describe('S2Session keepAlive', () => {
  it('records the timestamp of the last keepalive', () => {
    const { session } = makeSession()
    expect(session.lastKeepAlive).toBeNull()
    session.keepAlive()
    expect(session.lastKeepAlive).toBeInstanceOf(Date)
  })
})

describe('S2Session ReceptionStatus', () => {
  it('forwards ReceptionStatus via onMessage without sending a response', () => {
    const { session, onSend, onMessage } = makeSession()
    session.start()
    session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    onSend.mockClear()
    onMessage.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'pm1', status: 'OK' }))
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.RECEPTION_STATUS }))
    expect(onSend).not.toHaveBeenCalled()
  })

  it('accepts a ReceptionStatus whose optional diagnostic_label is explicit null instead of omitted', () => {
    // Some CEM implementations serialize an absent optional field as `null` rather than omitting
    // the key - no S2 schema accepts null for any field, so this must not fail schema validation.
    const { session, onMessage, onError } = makeSession()
    session.start()
    session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    onMessage.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'pm1', status: 'OK', diagnostic_label: null }))
    expect(onError).not.toHaveBeenCalled()
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.RECEPTION_STATUS }))
  })

  it('warns once per session about a stripped null field, then stays quiet for repeats', () => {
    const { session, onWarn } = makeSession()
    session.start()
    session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    onWarn.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'pm1', status: 'OK', diagnostic_label: null }))
    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'pm2', status: 'OK', diagnostic_label: null }))
    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'pm3', status: 'OK', diagnostic_label: null }))

    expect(onWarn).toHaveBeenCalledTimes(1)
    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining('diagnostic_label'))
  })
})

describe('S2Session handleMessage accepts objects', () => {
  it('processes a message passed as an object (D-Bus transport)', () => {
    const { session, onMessage } = makeSession()
    session.start()
    session.handleMessage({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' })
    expect(session.state).toBe(State.CONNECTED)
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_type: MessageType.HANDSHAKE_RESPONSE }))
  })
})

describe('S2Session invalid input', () => {
  it('calls onError for invalid JSON without crashing', () => {
    const { session, onError } = makeSession()
    session.handleMessage('{not valid json}')
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
    expect(session.state).toBe(State.HANDSHAKING)
  })

  it('calls onError for object without message_type', () => {
    const { session, onError } = makeSession()
    session.handleMessage({ message_id: 'x1' } as never)
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
  })

  it('calls onError for string with missing message_type', () => {
    const { session, onError } = makeSession()
    session.handleMessage(raw({ message_id: 'x1' }))
    expect(onError).toHaveBeenCalledWith(expect.any(Error))
  })
})

// Helper: drive a session to CONNECTED state
function connectSession (session: S2Session, onSend: jest.Mock): void {
  session.start()
  onSend.mockClear()
  session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
  onSend.mockClear()
}

function selectPEBC (session: S2Session, onSend: jest.Mock): void {
  session.handleMessage(raw({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'POWER_ENVELOPE_BASED_CONTROL' }))
  onSend.mockClear()
}

const pebcInput = {
  commodityQuantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC',
  minPower: -3000,
  maxPower: 3000
}

describe('S2Session PEBC.PowerConstraints - setPEBCPowerConstraints', () => {
  it('sends PEBC.PowerConstraints immediately when PEBC is already the active control type', () => {
    const { session, onSend } = makeSession()
    connectSession(session, onSend)
    selectPEBC(session, onSend)

    session.setPEBCPowerConstraints(pebcInput)

    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ message_type: 'PEBC.PowerConstraints' }))
  })

  it('does not send when PEBC is not yet selected', () => {
    const { session, onSend } = makeSession()
    connectSession(session, onSend)

    session.setPEBCPowerConstraints(pebcInput)

    expect(onSend).not.toHaveBeenCalled()
  })

  it('does not send when not yet connected', () => {
    const { session, onSend } = makeSession()

    session.setPEBCPowerConstraints(pebcInput)

    expect(onSend).not.toHaveBeenCalled()
  })
})

describe('S2Session PEBC.PowerConstraints - auto-send on SelectControlType', () => {
  it('sends stored constraints when SelectControlType(PEBC) is received', () => {
    const { session, onSend } = makeSession()
    connectSession(session, onSend)
    session.setPEBCPowerConstraints(pebcInput)
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'POWER_ENVELOPE_BASED_CONTROL' }))

    const pcCall = onSend.mock.calls.find((c: unknown[]) => (c[0] as Record<string, unknown>).message_type === 'PEBC.PowerConstraints')
    expect(pcCall).toBeDefined()
  })

  it('does not send constraints when SelectControlType is for a different control type', () => {
    const { session, onSend } = makeSession()
    connectSession(session, onSend)
    session.setPEBCPowerConstraints(pebcInput)
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }))

    const pcCall = onSend.mock.calls.find((c: unknown[]) => (c[0] as Record<string, unknown>).message_type === 'PEBC.PowerConstraints')
    expect(pcCall).toBeUndefined()
  })

  it('does not send constraints when none have been set', () => {
    const { session, onSend } = makeSession()
    connectSession(session, onSend)
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'POWER_ENVELOPE_BASED_CONTROL' }))

    const pcCall = onSend.mock.calls.find((c: unknown[]) => (c[0] as Record<string, unknown>).message_type === 'PEBC.PowerConstraints')
    expect(pcCall).toBeUndefined()
  })
})

describe('S2Session TEMPORARY_ERROR retry', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  function connectedPebcSession () {
    const mocks = makeSession({ retryDelayMs: 1000 })
    connectSession(mocks.session, mocks.onSend)
    selectPEBC(mocks.session, mocks.onSend)
    return mocks
  }

  it('retries the rejected message once after retryDelayMs', () => {
    const { session, onSend } = connectedPebcSession()
    session.setPEBCPowerConstraints(pebcInput)
    const sentMsg = onSend.mock.calls[0][0] as Record<string, unknown>
    const msgId = sentMsg.message_id as string
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))

    expect(onSend).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1000)
    expect(onSend).toHaveBeenCalledWith(sentMsg)
  })

  it('still calls onMessage for TEMPORARY_ERROR', () => {
    const { session, onSend, onMessage } = connectedPebcSession()
    session.setPEBCPowerConstraints(pebcInput)
    const msgId = (onSend.mock.calls[0][0] as Record<string, unknown>).message_id as string
    onMessage.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      message_type: MessageType.RECEPTION_STATUS,
      status: 'TEMPORARY_ERROR'
    }))
  })

  it('calls onError when TEMPORARY_ERROR is received a second time for the same message', () => {
    const { session, onSend, onError } = connectedPebcSession()
    session.setPEBCPowerConstraints(pebcInput)
    const msgId = (onSend.mock.calls[0][0] as Record<string, unknown>).message_id as string
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))
    jest.advanceTimersByTime(1000)
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(msgId) }))
    jest.advanceTimersByTime(5000)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('clears the buffer on OK so no further retry occurs', () => {
    const { session, onSend, onError } = connectedPebcSession()
    session.setPEBCPowerConstraints(pebcInput)
    const msgId = (onSend.mock.calls[0][0] as Record<string, unknown>).message_id as string
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))
    jest.advanceTimersByTime(1000)
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'OK' }))

    expect(onError).not.toHaveBeenCalled()
    jest.advanceTimersByTime(5000)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('dispose cancels a pending retry timer', () => {
    const { session, onSend } = connectedPebcSession()
    session.setPEBCPowerConstraints(pebcInput)
    const msgId = (onSend.mock.calls[0][0] as Record<string, unknown>).message_id as string
    onSend.mockClear()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: msgId, status: 'TEMPORARY_ERROR' }))
    session.dispose()

    jest.advanceTimersByTime(5000)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('does nothing special for TEMPORARY_ERROR on an unknown message_id', () => {
    const { session, onMessage, onError } = connectedPebcSession()

    session.handleMessage(raw({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'unknown-id', status: 'TEMPORARY_ERROR' }))

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ status: 'TEMPORARY_ERROR' }))
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('S2Session InstructionStatusUpdate - auto ACCEPTED', () => {
  const executionTime = new Date(Date.now() + 60000).toISOString()
  const instructionFixtures: Record<string, Record<string, unknown>> = {
    [MessageType.OMBC_INSTRUCTION]: {
      execution_time: executionTime, operation_mode_id: 'mode-1', operation_mode_factor: 1, abnormal_condition: false
    },
    [MessageType.FRBC_INSTRUCTION]: {
      actuator_id: 'act-1', operation_mode: 'mode-1', operation_mode_factor: 1, execution_time: executionTime, abnormal_condition: false
    },
    [MessageType.DDBC_INSTRUCTION]: {
      execution_time: executionTime, abnormal_condition: false, actuator_id: 'act-1', operation_mode_id: 'mode-1', operation_mode_factor: 1
    },
    [MessageType.PEBC_INSTRUCTION]: {
      execution_time: executionTime, abnormal_condition: false, power_constraints_id: 'pc-1',
      power_envelopes: [{
        id: 'env-1',
        commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC',
        power_envelope_elements: [{ duration: 60000, upper_limit: 1000, lower_limit: -1000 }]
      }]
    },
    [MessageType.PPBC_SCHEDULE_INSTRUCTION]: {
      power_profile_id: 'pp-1', sequence_container_id: 'sc-1', power_sequence_id: 'ps-1', execution_time: executionTime, abnormal_condition: false
    }
  }

  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  it('sends InstructionStatusUpdate(ACCEPTED) after ReceptionStatus when instruction has id field', () => {
    const { session, onSend } = connectedSession()
    session.handleMessage(raw({ message_type: MessageType.OMBC_INSTRUCTION, message_id: 'msg-1', id: 'instr-1', ...instructionFixtures[MessageType.OMBC_INSTRUCTION] }))

    const statusUpdate = onSend.mock.calls[1][0]
    expect(statusUpdate.message_type).toBe(MessageType.INSTRUCTION_STATUS_UPDATE)
    expect(statusUpdate.instruction_id).toBe('instr-1')
    expect(statusUpdate.status_type).toBe(InstructionStatus.ACCEPTED)
  })

  it('sends ReceptionStatus before InstructionStatusUpdate', () => {
    const { session, onSend } = connectedSession()
    session.handleMessage(raw({ message_type: MessageType.OMBC_INSTRUCTION, message_id: 'msg-1', id: 'instr-1', ...instructionFixtures[MessageType.OMBC_INSTRUCTION] }))

    expect(onSend.mock.calls[0][0].message_type).toBe(MessageType.RECEPTION_STATUS)
    expect(onSend.mock.calls[1][0].message_type).toBe(MessageType.INSTRUCTION_STATUS_UPDATE)
  })

  it('rejects an instruction missing the required id field instead of acking it', () => {
    // `id` is a required field on every *.Instruction schema (an RM must be able to track/ack
    // instructions), so a schema-invalid instruction missing it is now rejected by validation
    // before it ever reaches the ACCEPTED logic - it gets neither a ReceptionStatus ack nor an
    // InstructionStatusUpdate.
    const { session, onSend, onError } = connectedSession()
    session.handleMessage(raw({ message_type: MessageType.OMBC_INSTRUCTION, message_id: 'msg-1', ...instructionFixtures[MessageType.OMBC_INSTRUCTION] }))

    expect(onSend).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalled()
  })

  it('sends ACCEPTED for all instruction types that have an id field', () => {
    const types = [
      MessageType.FRBC_INSTRUCTION,
      MessageType.DDBC_INSTRUCTION,
      MessageType.PEBC_INSTRUCTION,
      MessageType.PPBC_SCHEDULE_INSTRUCTION
    ]
    for (const type of types) {
      const { session, onSend } = connectedSession()
      session.handleMessage(raw({ message_type: type, message_id: 'msg-x', id: 'instr-x', ...instructionFixtures[type] }))
      const hasStatusUpdate = onSend.mock.calls.some(
        (c: unknown[]) => (c[0] as Record<string, unknown>).message_type === MessageType.INSTRUCTION_STATUS_UPDATE
      )
      expect(hasStatusUpdate).toBe(true)
    }
  })
})

describe('S2Session ACCEPTED is not configurable off', () => {
  // The S2 spec requires an InstructionStatusUpdate for every instruction until it reaches
  // a terminal state, so ACCEPTED (unlike s2-rm-config's STARTED-only skipInstructionStatus
  // setting, tested at the s2-rm node level) cannot be suppressed on S2Session.
  const executionTime = new Date(Date.now() + 60000).toISOString()

  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  it('always sends InstructionStatusUpdate(ACCEPTED) for an instruction with an id field', () => {
    const { session, onSend } = connectedSession()
    session.handleMessage(raw({
      message_type: MessageType.OMBC_INSTRUCTION,
      message_id: 'msg-1',
      id: 'instr-1',
      execution_time: executionTime,
      operation_mode_id: 'mode-1',
      operation_mode_factor: 1,
      abnormal_condition: false
    }))

    const hasAccepted = onSend.mock.calls.some(
      (c: unknown[]) => (c[0] as Record<string, unknown>).message_type === MessageType.INSTRUCTION_STATUS_UPDATE &&
        (c[0] as Record<string, unknown>).status_type === InstructionStatus.ACCEPTED
    )
    expect(hasAccepted).toBe(true)
  })
})

describe('S2Session RevokeObject', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    mocks.onMessage.mockClear()
    return mocks
  }

  it.each([
    { what: 'an open FRBC instruction', before: [], type: 'FRBC.Instruction', status: 'OK', forwarded: true },
    { what: 'an FRBC instruction that is still STARTED', before: ['STARTED'], type: 'FRBC.Instruction', status: 'OK', forwarded: true },
    { what: 'an open OMBC instruction', before: [], type: 'OMBC.Instruction', status: 'PERMANENT_ERROR', forwarded: true },
    { what: 'an open PPBC instruction', before: [], type: 'PPBC.ScheduleInstruction', status: 'PERMANENT_ERROR', forwarded: true },
    { what: 'an unknown instruction', before: null, type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'an unknown PPBC instruction', before: null, type: 'PPBC.ScheduleInstruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'a REJECTED instruction', before: ['REJECTED'], type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'a REVOKED instruction', before: ['REVOKED'], type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'a SUCCEEDED instruction', before: ['STARTED', 'SUCCEEDED'], type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'an ABORTED instruction', before: ['ABORTED'], type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'an object that is not an instruction', before: null, type: 'PEBC.PowerConstraints', status: 'OK', forwarded: true },
    { what: 'an open OMBC instruction named as FRBC', before: [], open: 'OMBC.Instruction', type: 'FRBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false },
    { what: 'an open FRBC instruction named as PEBC', before: [], open: 'FRBC.Instruction', type: 'PEBC.Instruction', status: 'PERMANENT_ERROR', forwarded: false }
  ] as const)('answers a RevokeObject for $what with $status', ({ before, open, type, status, forwarded }) => {
    const { session, onSend, onMessage } = connectedSession()
    if (before) {
      const openType = open ?? type
      session.handleMessage(raw({ message_type: openType, message_id: 'm1', id: 'instr-1', ...instructionFixtures[openType] }))
      for (const s of before) session.sendInstructionStatus('instr-1', s)
    }
    onSend.mockClear()
    onMessage.mockClear()

    session.handleMessage(raw({ message_type: MessageType.REVOKE_OBJECT, message_id: 'rv1', object_id: 'instr-1', object_type: type }))

    expect(onSend.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ message_type: MessageType.RECEPTION_STATUS, subject_message_id: 'rv1', status })
    ])
    expect(onMessage).toHaveBeenCalledTimes(forwarded ? 1 : 0)
  })

  describe('for a PEBC instruction', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const pebcInstruction = { message_type: MessageType.PEBC_INSTRUCTION, message_id: 'm1', id: 'instr-1', ...instructionFixtures[MessageType.PEBC_INSTRUCTION] }
    const revoke = (messageId: string) => ({ message_type: MessageType.REVOKE_OBJECT, message_id: messageId, object_id: 'instr-1', object_type: 'PEBC.Instruction' })
    const sent = (onSend: jest.Mock) => onSend.mock.calls.map(c => c[0].status_type ?? `${c[0].subject_message_id as string} ${c[0].status as string}`)

    it.each([
      { what: 'an open instruction', open: true },
      { what: 'an instruction from an earlier session', open: false }
    ])('answers OK after s2-pebc reports REVOKED for $what', ({ open }) => {
      const { session, onSend, onMessage } = connectedSession()
      if (open) session.handleMessage(raw(pebcInstruction))
      onSend.mockClear()
      onMessage.mockClear()

      session.handleMessage(raw(revoke('rv1')))
      expect(onMessage).toHaveBeenCalledTimes(1)
      expect(onSend).not.toHaveBeenCalled()
      session.sendInstructionStatus('instr-1', InstructionStatus.REVOKED)
      jest.advanceTimersByTime(2000)

      expect(sent(onSend)).toEqual(['REVOKED', 'rv1 OK'])
    })

    it('answers PERMANENT_ERROR when s2-pebc reports no REVOKED within 2 seconds', () => {
      const { session, onSend } = connectedSession()

      session.handleMessage(raw(revoke('rv1')))
      session.sendInstructionStatus('instr-1', InstructionStatus.STARTED)
      jest.advanceTimersByTime(1999)
      expect(sent(onSend)).toEqual(['STARTED'])
      jest.advanceTimersByTime(1)

      expect(sent(onSend)).toEqual(['STARTED', 'rv1 PERMANENT_ERROR'])
    })

    it('answers only the first of two revokes for the same instruction with OK', () => {
      const { session, onSend } = connectedSession()

      session.handleMessage(raw(revoke('rv1')))
      session.handleMessage(raw(revoke('rv2')))
      session.sendInstructionStatus('instr-1', InstructionStatus.REVOKED)
      jest.advanceTimersByTime(2000)

      expect(sent(onSend)).toEqual(['REVOKED', 'rv1 OK', 'rv2 PERMANENT_ERROR'])
    })

    it('answers a resent revoke once', () => {
      const { session, onSend } = connectedSession()

      session.handleMessage(raw(revoke('rv1')))
      session.handleMessage(raw(revoke('rv1')))
      session.sendInstructionStatus('instr-1', InstructionStatus.REVOKED)
      jest.advanceTimersByTime(2000)

      expect(sent(onSend)).toEqual(['REVOKED', 'rv1 OK'])
    })

    it('answers nothing after dispose', () => {
      const { session, onSend } = connectedSession()

      session.handleMessage(raw(revoke('rv1')))
      session.dispose()
      jest.advanceTimersByTime(2000)

      expect(onSend).not.toHaveBeenCalled()
    })
  })

  it('forgets the oldest open instruction beyond 1000', () => {
    const { session, onSend } = connectedSession()
    for (let i = 0; i <= 1000; i++) session.handleMessage(raw({ message_type: MessageType.FRBC_INSTRUCTION, message_id: `m${i}`, id: `instr-${i}`, ...instructionFixtures[MessageType.FRBC_INSTRUCTION] }))
    onSend.mockClear()

    for (const i of [0, 1000]) session.handleMessage(raw({ message_type: MessageType.REVOKE_OBJECT, message_id: `rv${i}`, object_id: `instr-${i}`, object_type: 'FRBC.Instruction' }))

    expect(onSend.mock.calls.map(c => c[0].status)).toEqual(['PERMANENT_ERROR', 'OK'])
  })
})

describe('S2Session sendInstructionStatus', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  it('sends InstructionStatusUpdate with the given status', () => {
    const { session, onSend } = connectedSession()
    session.sendInstructionStatus('instr-42', InstructionStatus.STARTED)

    expect(onSend).toHaveBeenCalledTimes(1)
    const msg = onSend.mock.calls[0][0]
    expect(msg.message_type).toBe(MessageType.INSTRUCTION_STATUS_UPDATE)
    expect(msg.instruction_id).toBe('instr-42')
    expect(msg.status_type).toBe(InstructionStatus.STARTED)
  })

  it('sends InstructionStatusUpdate with ABORTED status', () => {
    const { session, onSend } = connectedSession()
    session.sendInstructionStatus('instr-5', InstructionStatus.ABORTED)

    const msg = onSend.mock.calls[0][0]
    expect(msg.status_type).toBe(InstructionStatus.ABORTED)
    expect(msg.instruction_id).toBe('instr-5')
  })
})

describe('S2Session FRBC system description and status', () => {
  function connectedSession () {
    const mocks = makeSession()
    mocks.session.start()
    mocks.session.handleMessage(raw({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mocks.onSend.mockClear()
    return mocks
  }

  const range = (start: number, end: number) => ({ start_of_range: start, end_of_range: end })
  const systemDescription = {
    actuators: [{
      id: 'hp',
      supported_commodities: ['ELECTRICITY'],
      operation_modes: [{
        id: 'hp-on',
        abnormal_condition_only: false,
        elements: [{ fill_level_range: range(0, 100), fill_rate: range(0, 1), power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', ...range(0, 1000) }] }]
      }],
      transitions: [],
      timers: []
    }],
    storage: { provides_leakage_behaviour: true, provides_fill_level_target_profile: true, provides_usage_forecast: true, fill_level_range: range(0, 100) }
  }

  // S2Session._send schema-validates every outgoing message and reports an error instead of
  // sending an invalid one, so "sent and no onError" means the message is valid S2.
  it('sends FRBC.SystemDescription followed by FRBC.LeakageBehaviour, both schema-valid', () => {
    const { session, onSend, onError } = connectedSession()
    session.sendSystemDescription(ControlType.FRBC, {
      frbc: { systemDescription, leakageBehaviour: { elements: [{ fill_level_range: range(0, 100), leakage_rate: 0.01 }] } }
    })
    expect(onError).not.toHaveBeenCalled()
    expect(onSend.mock.calls.map(c => c[0].message_type)).toEqual([MessageType.FRBC_SYSTEM_DESCRIPTION, 'FRBC.LeakageBehaviour'])
    expect(onSend.mock.calls[0][0].actuators[0].id).toBe('hp')
    expect(typeof onSend.mock.calls[0][0].valid_from).toBe('string')
  })

  it('sends one schema-valid message per FRBC status entry, actuator status first', () => {
    const { session, onSend, onError } = connectedSession()
    session.updateStatus(ControlType.FRBC, {
      frbc: {
        storageStatus: { presentFillLevel: 42 },
        actuatorStatuses: [{ actuatorId: 'hp', activeOperationModeId: 'hp-on', operationModeFactor: 0.5, previousOperationModeId: 'hp-off', transitionTimestamp: '2026-01-01T00:00:00.000Z' }],
        timerStatuses: [{ actuatorId: 'hp', timerId: 'min-on', finishedAt: '2026-01-01T00:30:00.000Z' }],
        usageForecast: { elements: [{ duration: 3600000, usage_rate_expected: 0.1 }] },
        fillLevelTargetProfile: { startTime: '2026-01-01T00:00:00.000Z', elements: [{ duration: 3600000, fill_level_range: range(50, 60) }] }
      }
    })
    expect(onError).not.toHaveBeenCalled()
    const sent = onSend.mock.calls.map(c => c[0])
    expect(sent.map(m => m.message_type)).toEqual([
      MessageType.FRBC_ACTUATOR_STATUS, MessageType.FRBC_STORAGE_STATUS, MessageType.FRBC_TIMER_STATUS,
      MessageType.FRBC_USAGE_FORECAST, MessageType.FRBC_FILL_LEVEL_TARGET_PROFILE
    ])
    expect(sent[0]).toMatchObject({ actuator_id: 'hp', active_operation_mode_id: 'hp-on', operation_mode_factor: 0.5, previous_operation_mode_id: 'hp-off' })
    expect(sent[1].present_fill_level).toBe(42)
    expect(sent[2]).toMatchObject({ timer_id: 'min-on', actuator_id: 'hp', finished_at: '2026-01-01T00:30:00.000Z' })
    expect(typeof sent[3].start_time).toBe('string')
    expect(sent[4].start_time).toBe('2026-01-01T00:00:00.000Z')
  })

  it('reports an error for an FRBC status payload with no entries', () => {
    const { session, onSend, onError } = connectedSession()
    session.updateStatus(ControlType.FRBC, { frbc: {} })
    expect(onSend).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('FRBC status update has none of') }))
  })
})
