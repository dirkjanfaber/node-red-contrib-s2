import { S2ResourceManager, S2ResourceManagerOptions } from '../../src/lib/s2/resource-manager'
import { MessageType, RmDetails, serialize } from '../../src/lib/s2/messages'

const RM_DETAILS: RmDetails = {
  resourceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  name: 'Test RM',
  roles: [{ role: 'ENERGY_CONSUMER', commodity: 'ELECTRICITY' }],
  availableControlTypes: ['OPERATION_MODE_BASED_CONTROL'],
  providesForecast: false,
  manufacturer: 'Acme',
  model: 'X1',
  serialNumber: 'sn-1',
  firmwareVersion: '2.0.0'
}

type Msg = Record<string, unknown> | null

function setup (overrides: Partial<S2ResourceManagerOptions> = {}) {
  const transportMsgs: Msg[] = []
  const cemMsgs: Msg[] = []
  const statuses: unknown[] = []
  const warnings: string[] = []
  const contextStore: Record<string, unknown> = {}

  const rm = new S2ResourceManager({
    rmDetails: RM_DETAILS,
    nodeId: 'node-test-id',
    onSendToTransport: (msg) => transportMsgs.push(msg),
    onEmitToCem: (msg) => cemMsgs.push(msg),
    onStatus: (s) => statuses.push(s),
    onLog: () => {},
    onWarn: (m) => warnings.push(m),
    onError: () => {},
    getContextValue: (key) => contextStore[key],
    setContextValue: (key, value) => { contextStore[key] = value },
    resolveContextTemplate: (t) => t,
    ...overrides
  })

  return { rm, transportMsgs, cemMsgs, statuses, warnings, contextStore }
}

function connectAndHandshake (rm: S2ResourceManager, cemId = 'cem-1'): void {
  rm.handleInput({ payload: { command: 'Connect', cemId, keepAliveInterval: 0 } }, jest.fn())
  rm.handleInput(
    { payload: { command: 'Message', cemId, message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
    jest.fn()
  )
}

describe('S2ResourceManager - handshake', () => {
  it('starts an S2 Connect session (handshake: false) with ResourceManagerDetails instead of a Handshake', () => {
    const { rm, transportMsgs } = setup()
    rm.handleInput({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0, handshake: false } }, jest.fn())

    const sent = transportMsgs.map(m => (m?.payload as { message?: { message_type?: string } }).message?.message_type)
    expect(sent).toEqual([MessageType.RESOURCE_MANAGER_DETAILS])
  })

  it('sends ResourceManagerDetails after HandshakeResponse', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)

    const rmd = transportMsgs.find(m => {
      const payload = m?.payload as { message?: { message_type?: string } } | undefined
      return payload?.message?.message_type === MessageType.RESOURCE_MANAGER_DETAILS
    })
    expect(rmd).toBeDefined()
    const details = (rmd!.payload as { message: Record<string, unknown> }).message
    expect(details.resource_id).toBe(RM_DETAILS.resourceId)
    expect(details.name).toBe(RM_DETAILS.name)
  })
})

describe('S2ResourceManager - control-type selection and S2/0/Active', () => {
  it('emits S2/0/Active: 1 for an active control type, 0 for NO_SELECTION/NOT_CONTROLABLE', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    rm.handleInput({
      payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) }
    }, jest.fn())

    const active = transportMsgs.find(m => (m?.payload as Record<string, unknown>)?.['S2/0/Active'] !== undefined)
    expect(active).toBeDefined()
    expect((active!.payload as Record<string, unknown>)['S2/0/Active']).toBe(1)
  })
})

describe('S2ResourceManager - instruction acknowledgment and routing', () => {
  it('emits an immediate OMBC instruction on the CEM output with topic set to message_type', () => {
    const { rm, cemMsgs } = setup()
    connectAndHandshake(rm)
    cemMsgs.length = 0

    rm.handleInput({
      payload: {
        command: 'Message',
        cemId: 'cem-1',
        message: serialize({
          message_type: MessageType.OMBC_INSTRUCTION,
          message_id: 'msg-1',
          id: 'instr-1',
          execution_time: new Date(Date.now() - 1000).toISOString(),
          operation_mode_id: 'mode-1',
          operation_mode_factor: 1,
          abnormal_condition: false
        })
      }
    }, jest.fn())

    const instr = cemMsgs.find(m => m?.topic === MessageType.OMBC_INSTRUCTION)
    expect(instr).toBeDefined()
    expect(instr!.cemId).toBe('cem-1')
  })
})

describe('S2ResourceManager - UpdateStatus / SystemDescription commands', () => {
  it('sends OMBC.SystemDescription to the CEM for a SystemDescription command', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    rm.handleInput({
      payload: {
        command: 'SystemDescription',
        cemId: 'cem-1',
        controlType: 'OPERATION_MODE_BASED_CONTROL',
        ombc: {
          operationModes: [{
            id: 'mode-on',
            diagnostic_label: 'On',
            power_ranges: [{ start_of_range: 0, end_of_range: 1000, commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC' }],
            abnormal_condition_only: false
          }],
          transitions: [],
          timers: []
        }
      }
    }, jest.fn())

    const sysDesc = transportMsgs.find(m => {
      const payload = m?.payload as { message?: { message_type?: string } } | undefined
      return payload?.message?.message_type === MessageType.OMBC_SYSTEM_DESCRIPTION
    })
    expect(sysDesc).toBeDefined()
  })

  it('relays FRBC SystemDescription and UpdateStatus commands to the CEM', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0
    const range = (start: number, end: number) => ({ start_of_range: start, end_of_range: end })

    rm.handleInput({
      payload: {
        command: 'SystemDescription',
        cemId: 'cem-1',
        controlType: 'FILL_RATE_BASED_CONTROL',
        frbc: {
          systemDescription: {
            actuators: [{
              id: 'hp',
              supported_commodities: ['ELECTRICITY'],
              operation_modes: [{ id: 'hp-on', abnormal_condition_only: false, elements: [{ fill_level_range: range(0, 100), fill_rate: range(0, 1), power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', ...range(0, 1000) }] }] }],
              transitions: [],
              timers: []
            }],
            storage: { provides_leakage_behaviour: false, provides_fill_level_target_profile: false, provides_usage_forecast: false, fill_level_range: range(0, 100) }
          }
        }
      }
    }, jest.fn())
    rm.handleInput({ payload: { command: 'UpdateStatus', cemId: 'cem-1', controlType: 'FILL_RATE_BASED_CONTROL', frbc: { storageStatus: { presentFillLevel: 12 } } } }, jest.fn())

    const sent = transportMsgs.map(m => (m?.payload as { message?: { message_type?: string } }).message?.message_type)
    expect(sent).toEqual([MessageType.FRBC_SYSTEM_DESCRIPTION, MessageType.FRBC_STORAGE_STATUS])
  })

  it('warns and does not throw when a command targets an unknown CEM', () => {
    const { rm, warnings } = setup()
    const done = jest.fn()

    rm.handleInput({ payload: { command: 'UpdateStatus', cemId: 'cem-unknown', controlType: 'OPERATION_MODE_BASED_CONTROL', ombc: {} } }, done)

    expect(done).toHaveBeenCalledWith()
    expect(warnings.length).toBeGreaterThan(0)
  })
})

describe('S2ResourceManager - ReplaySelection', () => {
  function select (rm: S2ResourceManager, cemId: string, controlType: string): void {
    rm.handleInput({ payload: { command: 'Message', cemId, message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: `sct-${cemId}`, control_type: controlType }) } }, jest.fn())
  }

  it.each([
    { selected: 'FILL_RATE_BASED_CONTROL', replayed: 'FILL_RATE_BASED_CONTROL', controlType: 'FILL_RATE_BASED_CONTROL' },
    { selected: 'OPERATION_MODE_BASED_CONTROL', replayed: 'OPERATION_MODE_BASED_CONTROL', controlType: 'FILL_RATE_BASED_CONTROL' },
    { selected: null, replayed: 'NO_SELECTION', controlType: undefined }
  ])('re-emits the connected CEM\'s selection, $replayed, marked replay', ({ selected, replayed, controlType }) => {
    const { rm, cemMsgs, transportMsgs } = setup()
    connectAndHandshake(rm, 'cem-1')
    if (selected) select(rm, 'cem-1', selected)
    cemMsgs.length = 0
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'ReplaySelection', controlType } }, done)

    expect(done).toHaveBeenCalledWith()
    expect(cemMsgs).toEqual([{
      payload: { message_type: MessageType.SELECT_CONTROL_TYPE, control_type: replayed, replay: true },
      cemId: 'cem-1',
      topic: MessageType.SELECT_CONTROL_TYPE
    }])
    expect(transportMsgs).toEqual([]) // nothing goes to any CEM
  })

  it('replays nothing without a CEM that completed the handshake', () => {
    const { rm, cemMsgs } = setup()
    rm.handleInput({ payload: { command: 'ReplaySelection' } }, jest.fn())
    expect(cemMsgs).toEqual([])
    rm.handleInput({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn())
    cemMsgs.length = 0
    rm.handleInput({ payload: { command: 'ReplaySelection' } }, jest.fn())
    expect(cemMsgs).toEqual([])
  })
})

describe('S2ResourceManager - pending instruction context', () => {
  it('persists a future instruction via the injected context store', () => {
    const { rm, contextStore } = setup()
    connectAndHandshake(rm)

    const futureTime = new Date(Date.now() + 60000).toISOString()
    rm.handleInput({
      payload: {
        command: 'Message',
        cemId: 'cem-1',
        message: serialize({
          message_type: MessageType.OMBC_INSTRUCTION,
          message_id: 'msg-1',
          id: 'instr-1',
          execution_time: futureTime,
          operation_mode_id: 'mode-1',
          operation_mode_factor: 1,
          abnormal_condition: false
        })
      }
    }, jest.fn())

    const pending = contextStore['s2PendingInstructions_node-test-id'] as unknown[]
    expect(Array.isArray(pending)).toBe(true)
    expect(pending.length).toBe(1)
  })
})

describe('S2ResourceManager - queued instruction at its execution time', () => {
  const message = (cemId: string, msg: Record<string, unknown>) => ({ payload: { command: 'Message', cemId, message: serialize(msg) } })
  const select = (controlType: string) => message('cem-1', { message_type: MessageType.SELECT_CONTROL_TYPE, message_id: `sct-${controlType}`, control_type: controlType })

  afterEach(() => jest.useRealTimers())

  it.each([
    { what: 'is forwarded with STARTED while its control type is still selected', after: [], forwarded: true, status: 'STARTED' },
    { what: 'is ABORTED after a switch to another control type', after: [select('NOT_CONTROLABLE')], forwarded: false, status: 'ABORTED' },
    { what: 'stays ABORTED when the CEM switches back before it is due', after: [select('NOT_CONTROLABLE'), select('OPERATION_MODE_BASED_CONTROL')], forwarded: false, status: 'ABORTED' },
    { what: 'is dropped after a disconnect', after: [{ payload: { command: 'Disconnect', cemId: 'cem-1' } }], forwarded: false, status: undefined },
    { what: 'is dropped after a reconnect, even when the same control type is selected again', after: [{ payload: { command: 'Connect', cemId: 'cem-1' } }, message('cem-1', { message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr2', selected_protocol_version: '0.0.2-beta' }), select('OPERATION_MODE_BASED_CONTROL')], forwarded: false, status: undefined }
  ])('$what', ({ after, forwarded, status }) => {
    jest.useFakeTimers()
    const { rm, cemMsgs, transportMsgs } = setup({ pollIntervalMs: 1000 })
    connectAndHandshake(rm)
    rm.handleInput(select('OPERATION_MODE_BASED_CONTROL'), jest.fn())
    rm.handleInput(message('cem-1', {
      message_type: MessageType.OMBC_INSTRUCTION,
      message_id: 'msg-1',
      id: 'instr-1',
      execution_time: new Date(Date.now() + 5000).toISOString(),
      operation_mode_id: 'mode-1',
      operation_mode_factor: 1,
      abnormal_condition: false
    }), jest.fn())
    cemMsgs.length = 0
    transportMsgs.length = 0
    for (const msg of after) rm.handleInput(msg, jest.fn())

    jest.advanceTimersByTime(6000)

    expect(cemMsgs.some(m => m?.topic === MessageType.OMBC_INSTRUCTION)).toBe(forwarded)
    const statuses = transportMsgs
      .map(m => (m?.payload as { message?: Record<string, unknown> })?.message)
      .filter(m => m?.message_type === MessageType.INSTRUCTION_STATUS_UPDATE)
      .map(m => m!.status_type)
    expect(statuses).toEqual(status ? [status] : [])
  })

  it.each([
    { what: 'an OMBC instruction', skipInstructionStatus: false, instruction: { message_type: MessageType.OMBC_INSTRUCTION, operation_mode_id: 'mode-1', operation_mode_factor: 1, abnormal_condition: false } },
    { what: 'an OMBC instruction, with skipInstructionStatus', skipInstructionStatus: true, instruction: { message_type: MessageType.OMBC_INSTRUCTION, operation_mode_id: 'mode-1', operation_mode_factor: 1, abnormal_condition: false } },
    { what: 'a PPBC schedule instruction', skipInstructionStatus: false, instruction: { message_type: MessageType.PPBC_SCHEDULE_INSTRUCTION, power_profile_id: 'profile-1', sequence_container_id: 'container-1', power_sequence_id: 'sequence-1', abnormal_condition: false } }
  ])('answers a revoke of $what with REVOKED, then OK, and never forwards the instruction', ({ skipInstructionStatus, instruction }) => {
    jest.useFakeTimers()
    const { rm, cemMsgs, transportMsgs } = setup({ pollIntervalMs: 1000, skipInstructionStatus })
    connectAndHandshake(rm)
    rm.handleInput(message('cem-1', { ...instruction, message_id: 'msg-1', id: 'instr-1', execution_time: new Date(Date.now() + 5000).toISOString() }), jest.fn())
    transportMsgs.length = 0

    rm.handleInput(message('cem-1', { message_type: MessageType.REVOKE_OBJECT, message_id: 'rv-1', object_id: 'instr-1', object_type: instruction.message_type }), jest.fn())
    jest.advanceTimersByTime(6000)

    expect(transportMsgs.map(m => (m?.payload as { message: Record<string, unknown> }).message).map(m => m.status_type ?? m.status)).toEqual(['REVOKED', 'OK'])
    expect(cemMsgs.some(m => m?.topic === instruction.message_type)).toBe(false)
  })

  it('keeps the queues of two resource managers that share one flow context apart', () => {
    jest.useFakeTimers()
    const shared: Record<string, unknown> = {}
    const store = { getContextValue: (key: string) => shared[key], setContextValue: (key: string, value: unknown) => { shared[key] = value } }
    const a = setup({ ...store, nodeId: 'rm-a', pollIntervalMs: 1000 })
    const b = setup({ ...store, nodeId: 'rm-b', pollIntervalMs: 1000 })
    connectAndHandshake(a.rm, 'cem')
    connectAndHandshake(b.rm, 'cem')
    a.rm.handleInput(message('cem', { message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct-a', control_type: 'OPERATION_MODE_BASED_CONTROL' }), jest.fn())
    a.rm.handleInput(message('cem', {
      message_type: MessageType.OMBC_INSTRUCTION,
      message_id: 'msg-1',
      id: 'instr-1',
      execution_time: new Date(Date.now() + 5000).toISOString(),
      operation_mode_id: 'mode-1',
      operation_mode_factor: 1,
      abnormal_condition: false
    }), jest.fn())
    // b reconnects and switches control type: neither may touch a's queue.
    connectAndHandshake(b.rm, 'cem')
    b.rm.handleInput(message('cem', { message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct-b', control_type: 'NOT_CONTROLABLE' }), jest.fn())
    a.cemMsgs.length = 0
    b.cemMsgs.length = 0

    jest.advanceTimersByTime(6000)

    expect(a.cemMsgs.some(m => m?.topic === MessageType.OMBC_INSTRUCTION)).toBe(true)
    expect(b.cemMsgs.some(m => m?.topic === MessageType.OMBC_INSTRUCTION)).toBe(false)
  })

  it('forgets a CEM\'s queued instructions as soon as it disconnects', () => {
    const { rm, contextStore } = setup()
    connectAndHandshake(rm)
    rm.handleInput(message('cem-1', {
      message_type: MessageType.OMBC_INSTRUCTION,
      message_id: 'msg-1',
      id: 'instr-1',
      execution_time: new Date(Date.now() + 60000).toISOString(),
      operation_mode_id: 'mode-1',
      operation_mode_factor: 1,
      abnormal_condition: false
    }), jest.fn())
    expect(contextStore['s2PendingInstructions_node-test-id']).toHaveLength(1)
    rm.handleInput({ payload: { command: 'Disconnect', cemId: 'cem-1' } }, jest.fn())
    expect(contextStore['s2PendingInstructions_node-test-id']).toEqual([])
  })
})

describe('S2ResourceManager - close', () => {
  it('disposes sessions without throwing', () => {
    const { rm } = setup()
    connectAndHandshake(rm)
    expect(() => rm.close()).not.toThrow()
  })
})

function rmdMessages (msgs: Msg[]): Record<string, unknown>[] {
  return msgs
    .map(m => (m?.payload as { message?: Record<string, unknown> } | undefined)?.message)
    .filter((m): m is Record<string, unknown> => !!m && m.message_type === MessageType.RESOURCE_MANAGER_DETAILS)
}

describe('S2ResourceManager - available control types', () => {
  it('does not add NOT_CONTROLABLE when the configured list omits it', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)

    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd.available_control_types).toEqual(['OPERATION_MODE_BASED_CONTROL'])
  })

  it('SetAvailableControlTypes replaces the list verbatim (no NOT_CONTROLABLE added) and resends ResourceManagerDetails to a connected session', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'] } }, done)

    expect(done).toHaveBeenCalledWith()
    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd).toBeDefined()
    expect(rmd.available_control_types).toEqual(['POWER_ENVELOPE_BASED_CONTROL'])
  })

  it('rejects an unknown control type before changing state or resending ResourceManagerDetails', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['OPERATION_MODE_BASED_CONTROOL'] } }, done)

    expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('unknown control type') }))
    expect(transportMsgs).toHaveLength(0)

    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', isControllable: true } }, jest.fn())
    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd.available_control_types).toEqual(['OPERATION_MODE_BASED_CONTROL'])
  })

  it.each([
    { label: 'an empty list', availableControlTypes: [] },
    { label: 'NO_SELECTION', availableControlTypes: ['NO_SELECTION'] }
  ])('rejects $label before changing state or resending ResourceManagerDetails', ({ availableControlTypes }) => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes } }, done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
    expect(transportMsgs).toHaveLength(0)
  })

  it('applies before any CEM connects and is reflected in the next handshake', () => {
    const { rm, transportMsgs } = setup()

    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['FILL_RATE_BASED_CONTROL'] } }, jest.fn())
    expect(rmdMessages(transportMsgs).length).toBe(0)

    connectAndHandshake(rm)
    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd.available_control_types).toEqual(['FILL_RATE_BASED_CONTROL'])
  })

  it('isControllable: false advertises exactly [NOT_CONTROLABLE] when initially available', () => {
    const { rm, transportMsgs } = setup({
      rmDetails: { ...RM_DETAILS, availableControlTypes: ['NOT_CONTROLABLE', 'OPERATION_MODE_BASED_CONTROL'] }
    })
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', isControllable: false } }, done)

    expect(done).toHaveBeenCalledWith()
    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd.available_control_types).toEqual(['NOT_CONTROLABLE'])
  })

  it('rejects isControllable: false when NOT_CONTROLABLE was initially unavailable', () => {
    const { rm, transportMsgs } = setup({
      rmDetails: { ...RM_DETAILS, availableControlTypes: ['OPERATION_MODE_BASED_CONTROL'] }
    })
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', isControllable: false } }, done)

    expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('NOT_CONTROLABLE') }))
    expect(transportMsgs).toHaveLength(0)
  })

  it.each(['false', 'true', 0, 1, null, {}])('rejects malformed isControllable value %p before changing state', (isControllable) => {
    const { rm, transportMsgs } = setup({
      rmDetails: { ...RM_DETAILS, availableControlTypes: ['NOT_CONTROLABLE', 'OPERATION_MODE_BASED_CONTROL'] }
    })
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', isControllable } }, done)

    expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('boolean') }))
    expect(transportMsgs).toHaveLength(0)
  })

  it('isControllable: true restores the constructor\'s configured list, including after a prior list-form SetAvailableControlTypes call', () => {
    const { rm, transportMsgs } = setup({
      rmDetails: { ...RM_DETAILS, availableControlTypes: ['OPERATION_MODE_BASED_CONTROL', 'NOT_CONTROLABLE'] }
    })
    connectAndHandshake(rm)
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'] } }, jest.fn())
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', isControllable: true } }, done)

    expect(done).toHaveBeenCalledWith()
    const [rmd] = rmdMessages(transportMsgs)
    expect(rmd.available_control_types).toEqual(['OPERATION_MODE_BASED_CONTROL', 'NOT_CONTROLABLE'])
  })

  it('rejects a SetAvailableControlTypes payload specifying both availableControlTypes and isControllable', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'], isControllable: true } }, done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
    expect(rmdMessages(transportMsgs).length).toBe(0)
  })

  it('rejects a SetAvailableControlTypes payload specifying neither availableControlTypes nor isControllable', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    transportMsgs.length = 0

    const done = jest.fn()
    rm.handleInput({ payload: { command: 'SetAvailableControlTypes' } }, done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
    expect(rmdMessages(transportMsgs).length).toBe(0)
  })

  it('resends ResourceManagerDetails to the connected CEM', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm, 'cem-1')
    transportMsgs.length = 0

    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'] } }, jest.fn())

    const cemIds = transportMsgs.filter(m => rmdMessages([m]).length > 0).map(m => m?.cemId)
    expect(cemIds).toEqual(['cem-1'])
  })

  it('does not force a deselect or disconnect when the CEM\'s active control type becomes unavailable', () => {
    const { rm, transportMsgs, cemMsgs, warnings } = setup()
    connectAndHandshake(rm)
    rm.handleInput({
      payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) }
    }, jest.fn())
    transportMsgs.length = 0
    cemMsgs.length = 0

    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'] } }, jest.fn())

    // Only the RMD resend happens - no S2/0/Active flip, no Disconnected event.
    expect(transportMsgs.some(m => (m?.payload as Record<string, unknown>)?.['S2/0/Active'] !== undefined)).toBe(false)
    expect(cemMsgs.some(m => m?.topic === 'Disconnected')).toBe(false)

    // The session itself is still usable afterward.
    const pmDone = jest.fn()
    rm.handleInput({ payload: { command: 'PowerMeasurement', cemId: 'cem-1', values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 100 }] } }, pmDone)
    expect(pmDone).toHaveBeenCalledWith()
    expect(warnings.length).toBe(0)
  })

  it('resent ResourceManagerDetails carries a fresh message_id and unchanged identity/capability fields', () => {
    const { rm, transportMsgs } = setup()
    connectAndHandshake(rm)
    const [initialRmd] = rmdMessages(transportMsgs)
    transportMsgs.length = 0

    rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['POWER_ENVELOPE_BASED_CONTROL'] } }, jest.fn())

    const [resentRmd] = rmdMessages(transportMsgs)
    expect(resentRmd.message_id).not.toBe(initialRmd.message_id)
    expect(resentRmd.resource_id).toBe(RM_DETAILS.resourceId)
    expect(resentRmd.roles).toEqual(initialRmd.roles)
    expect(resentRmd.instruction_processing_delay).toBe(initialRmd.instruction_processing_delay)
    expect(resentRmd.provides_forecast).toBe(initialRmd.provides_forecast)
    expect(resentRmd.provides_power_measurement_types).toEqual(initialRmd.provides_power_measurement_types)
  })
})

describe('S2ResourceManager - one CEM at a time', () => {
  it('refuses a second CEM while another is connected', () => {
    const { rm, cemMsgs, statuses } = setup()
    connectAndHandshake(rm, 'cem-1')
    const done = jest.fn()
    rm.handleInput({ payload: { command: 'Connect', cemId: 'cem-2', keepAliveInterval: 0 } }, done)
    expect(done.mock.calls[0][0].message).toMatch(/CEM cem-2 refused: CEM cem-1 is already connected/)
    expect(cemMsgs).not.toContainEqual(expect.objectContaining({ topic: 'Connected', cemId: 'cem-2' }))
    expect(statuses[statuses.length - 1]).toMatchObject({ text: expect.stringContaining('CEM connected (cem-1)') })
    const messageDone = jest.fn()
    rm.handleInput({ payload: { command: 'Message', cemId: 'cem-2', message: '{}' } }, messageDone)
    expect(messageDone.mock.calls[0][0].message).toMatch(/No session for CEM cem-2/)
  })

  it('accepts another CEM once the first one disconnected', () => {
    const { rm, cemMsgs } = setup()
    connectAndHandshake(rm, 'cem-1')
    rm.handleInput({ payload: { command: 'Disconnect', cemId: 'cem-1' } }, jest.fn())
    const done = jest.fn()
    rm.handleInput({ payload: { command: 'Connect', cemId: 'cem-2', keepAliveInterval: 0 } }, done)
    expect(done).toHaveBeenCalledWith()
    expect(cemMsgs).toContainEqual(expect.objectContaining({ topic: 'Connected', cemId: 'cem-2' }))
  })
})
