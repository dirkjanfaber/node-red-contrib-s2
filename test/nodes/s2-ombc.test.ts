import registerNode from '../../src/nodes/s2-ombc/index'

const DEFAULT_OMBC_CONFIG = {
  systemDescription: JSON.stringify({
    operationModes: [
      { id: 'mode-standby', diagnostic_label: 'Standby', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }], abnormal_condition_only: false },
      { id: 'mode-on', diagnostic_label: 'Normal operation', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 2500 }], abnormal_condition_only: false }
    ],
    transitions: [],
    timers: []
  })
}

function setupNode (config: Record<string, unknown> = {}, ombcConfigNode: unknown = DEFAULT_OMBC_CONFIG) {
  const handlers: Record<string, (...args: unknown[]) => void> = {}
  const nodeContext: Record<string, unknown> = {}
  const node: Record<string, unknown> = {
    id: 'ombc-node-id',
    name: '',
    send: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    log: jest.fn(),
    debug: jest.fn(),
    status: jest.fn(),
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => { handlers[event] = handler }),
    context: jest.fn(() => ({
      get: jest.fn((key: string) => nodeContext[key]),
      set: jest.fn((key: string, value: unknown) => { nodeContext[key] = value }),
      flow: { get: jest.fn(), set: jest.fn() },
      global: { get: jest.fn(), set: jest.fn() }
    }))
  }

  const RED = {
    nodes: {
      createNode: jest.fn((n: Record<string, unknown>) => { Object.assign(n, node) }),
      registerType: jest.fn(),
      getNode: jest.fn(() => ombcConfigNode)
    },
    settings: {}
  }

  let Constructor: ((this: Record<string, unknown>, config: Record<string, unknown>) => void) | null = null
  RED.nodes.registerType.mockImplementation((_type: string, ctor: (this: Record<string, unknown>, config: Record<string, unknown>) => void) => {
    Constructor = ctor
  })

  registerNode(RED as never)
  Constructor!.call(node, { ombcConfig: 'ombc-cfg-id', ...config, id: 'ombc-node-id' } as never)

  return { node, RED, handlers, nodeContext }
}

function selectControlType (handlers: Record<string, (...args: unknown[]) => void>, cemId: string, controlType: string): void {
  handlers.input({
    cemId,
    payload: { message_type: 'SelectControlType', message_id: 'sct-1', control_type: controlType }
  }, jest.fn(), jest.fn())
}

function instructionMsg (cemId: string, instr: Record<string, unknown>) {
  return {
    cemId,
    payload: instr,
    topic: instr.message_type
  }
}

// Commands s2-ombc sends to s2-rm (output 2 - `[null, { payload: { command, ... } }]`).
function getCommandCalls (node: Record<string, unknown>): Array<Record<string, unknown>> {
  return (node.send as jest.Mock).mock.calls
    .filter((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null)
    .map((c) => (((c[0] as unknown[])[1]) as { payload: Record<string, unknown> }).payload)
}

describe('s2-ombc - config node reference', () => {
  it('sets error status and does not register input handler when s2-ombc-config is missing', () => {
    const { node, handlers } = setupNode({}, null)

    expect(node.status as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ fill: 'red' }))
    expect(node.error as jest.Mock).toHaveBeenCalled()
    expect(handlers.input).toBeUndefined()
  })
})

describe('s2-ombc - system description push on control-type selection', () => {
  it('sends a SystemDescription command when OMBC is selected', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    expect(call).toBeDefined()
    const cmd = ((call as unknown[][])[0][1] as { payload: Record<string, unknown> }).payload
    expect(cmd.command).toBe('SystemDescription')
    expect(cmd.cemId).toBe('cem-1')
    expect(cmd.controlType).toBe('OPERATION_MODE_BASED_CONTROL')
    expect((cmd.ombc as { operationModes: unknown[] }).operationModes).toHaveLength(2)
  })

  it('does not send a SystemDescription command for a non-OMBC control type', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'POWER_ENVELOPE_BASED_CONTROL')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    expect(call).toBeUndefined()
  })

  it.each(['OPERATION_MODE_BASED_CONTROL', 'NOT_CONTROLABLE'])('ignores a replayed selection of %s', (controlType) => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ cemId: 'cem-1', payload: { message_type: 'SelectControlType', control_type: controlType, replay: true } }, jest.fn(), jest.fn())
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: 'mode-on' } }, jest.fn(), jest.fn())

    expect(getCommandCalls(node).map(c => c.command)).toEqual(['UpdateStatus'])
  })
})

describe('s2-ombc - instruction resolution', () => {
  it('resolves an OMBC instruction to a ModeInstruction on output 1', () => {
    const { node, handlers } = setupNode()

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction',
      id: 'instr-1',
      operation_mode_id: 'mode-on',
      operation_mode_factor: 0.8
    }), jest.fn(), jest.fn())

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    expect(call).toBeDefined()
    const out = (call as unknown[][])[0][0] as { topic: string, payload: { id: string, index: number, label: string, factor: number, commodityPower: { commodity_quantity: string, value: number }[] }, cemId: string, rawS2Message: unknown }
    expect(out.topic).toBe('ModeInstruction')
    expect(out.payload.id).toBe('mode-on')
    expect(out.payload.index).toBe(1)
    expect(out.payload.label).toBe('Normal operation')
    expect(out.payload.factor).toBe(0.8)
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 2000 }
    ])
    expect(out.cemId).toBe('cem-1')
    expect(out.rawS2Message).toBeDefined()
  })

  it('includes a 3-phase-symmetric mode\'s requested power as a plain number in values', () => {
    const { node, handlers } = setupNode()

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction',
      id: 'instr-values-1',
      operation_mode_id: 'mode-on',
      operation_mode_factor: 0.8
    }), jest.fn(), jest.fn())

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    const out = (call as unknown[][])[0][0] as { payload: { values: unknown } }
    // start_of_range 0, end_of_range 2500, factor 0.8 -> 2000 (the true total, not
    // The symmetric commodityPower entry also carries the true total.
    expect(out.payload.values).toBe(2000)
  })

  it('includes a per-phase mode\'s requested power as an [L1, L2, L3] array in values', () => {
    const perPhaseConfig = {
      systemDescription: JSON.stringify({
        operationModes: [
          {
            id: 'mode-asym', diagnostic_label: 'Asymmetric', abnormal_condition_only: false,
            power_ranges: [
              { commodity_quantity: 'ELECTRIC.POWER.L1', start_of_range: 0, end_of_range: 3000 },
              { commodity_quantity: 'ELECTRIC.POWER.L2', start_of_range: 100, end_of_range: 2000 },
              { commodity_quantity: 'ELECTRIC.POWER.L3', start_of_range: 0, end_of_range: 1000 }
            ]
          }
        ],
        transitions: [], timers: []
      })
    }
    const { node, handlers } = setupNode({}, perPhaseConfig)

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction',
      id: 'instr-values-2',
      operation_mode_id: 'mode-asym',
      operation_mode_factor: 0.5
    }), jest.fn(), jest.fn())

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    const out = (call as unknown[][])[0][0] as { payload: { values: unknown } }
    expect(out.payload.values).toEqual([1500, 1050, 500])
  })

  it('values matches commodityPower\'s symmetric total at factor 0 and 1', () => {
    const { node, handlers } = setupNode()

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i-values-0', operation_mode_id: 'mode-on', operation_mode_factor: 0
    }), jest.fn(), jest.fn())
    const callZero = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    expect(((callZero as unknown[][])[0][0] as { payload: { values: unknown } }).payload.values).toBe(0)

    ;(node.send as jest.Mock).mockClear()
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i-values-1', operation_mode_id: 'mode-on', operation_mode_factor: 1
    }), jest.fn(), jest.fn())
    const callOne = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    expect(((callOne as unknown[][])[0][0] as { payload: { values: unknown } }).payload.values).toBe(2500)
  })

  it('calculates per-phase power from L1/L2/L3 power ranges', () => {
    const perPhaseConfig = {
      systemDescription: JSON.stringify({
        operationModes: [
          {
            id: 'mode-asym', diagnostic_label: 'Asymmetric', abnormal_condition_only: false,
            power_ranges: [
              { commodity_quantity: 'ELECTRIC.POWER.L1', start_of_range: 0, end_of_range: 3000 },
              { commodity_quantity: 'ELECTRIC.POWER.L2', start_of_range: 100, end_of_range: 2000 },
              { commodity_quantity: 'ELECTRIC.POWER.L3', start_of_range: 0, end_of_range: 1000 }
            ]
          }
        ],
        transitions: [], timers: []
      })
    }
    const { node, handlers } = setupNode({}, perPhaseConfig)

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction',
      id: 'instr-3',
      operation_mode_id: 'mode-asym',
      operation_mode_factor: 0.5
    }), jest.fn(), jest.fn())

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 1500 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 1050 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 500 }
    ])
  })

  it('returns [0,0,0] when power_ranges is empty', () => {
    const cfg = {
      systemDescription: JSON.stringify({
        operationModes: [{ id: 'mode-empty', diagnostic_label: 'Empty', power_ranges: [], abnormal_condition_only: false }],
        transitions: [], timers: []
      })
    }
    const { node, handlers } = setupNode({}, cfg)
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i1', operation_mode_id: 'mode-empty', operation_mode_factor: 1
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 0 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 0 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 0 }
    ])
  })

  it('treats missing per-phase commodity as 0', () => {
    const cfg = {
      systemDescription: JSON.stringify({
        operationModes: [{
          id: 'mode-l1-only', diagnostic_label: 'L1 only', abnormal_condition_only: false,
          power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.L1', start_of_range: 0, end_of_range: 1000 }]
        }],
        transitions: [], timers: []
      })
    }
    const { node, handlers } = setupNode({}, cfg)
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i2', operation_mode_id: 'mode-l1-only', operation_mode_factor: 0.7
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 700 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 0 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 0 }
    ])
  })

  it('returns fixed power when start_of_range equals end_of_range', () => {
    const cfg = {
      systemDescription: JSON.stringify({
        operationModes: [{
          id: 'mode-fixed', diagnostic_label: 'Fixed', abnormal_condition_only: false,
          power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 1500, end_of_range: 1500 }]
        }],
        transitions: [], timers: []
      })
    }
    const { node, handlers } = setupNode({}, cfg)
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i-fixed', operation_mode_id: 'mode-fixed', operation_mode_factor: 0.5
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }
    ])
  })

  it('calculates symmetric power at factor 0 (start_of_range)', () => {
    const { node, handlers } = setupNode()
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i3', operation_mode_id: 'mode-on', operation_mode_factor: 0
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 0 }
    ])
  })

  it('calculates symmetric power at factor 1 (end_of_range)', () => {
    const { node, handlers } = setupNode()
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i4', operation_mode_id: 'mode-on', operation_mode_factor: 1
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 2500 }
    ])
  })

  it('defaults factor to 1 when operation_mode_factor is absent', () => {
    const { node, handlers } = setupNode()
    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'i5', operation_mode_id: 'mode-on'
    }), jest.fn(), jest.fn())
    const call = (node.send as jest.Mock).mock.calls.find((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
    const out = (call as unknown[][])[0][0] as { payload: { commodityPower: { commodity_quantity: string, value: number }[] } }
    expect(out.payload.commodityPower).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 2500 }
    ])
  })

  it('ignores a non-OMBC instruction silently', () => {
    const { node, handlers } = setupNode()
    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { message_type: 'PEBC.Instruction', id: 'instr-2' }, topic: 'PEBC.Instruction' }, jest.fn(), done)

    expect(node.send as jest.Mock).not.toHaveBeenCalled()
    expect(done).toHaveBeenCalled()
  })
})

describe('s2-ombc - confirm mode', () => {
  function confirm (handlers: Record<string, (...args: unknown[]) => void>, cemId: string, modeId: string, factor?: number) {
    const done = jest.fn()
    handlers.input({
      cemId,
      payload: { confirmedOperationModeId: modeId, ...(factor !== undefined ? { operationModeFactor: factor } : {}) }
    }, jest.fn(), done)
    return done
  }

  it('sends an UpdateStatus command when OMBC is the selected control type', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    confirm(handlers, 'cem-1', 'mode-on', 1)

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    expect(call).toBeDefined()
    const cmd = ((call as unknown[][])[0][1] as { payload: Record<string, unknown> }).payload
    expect(cmd.command).toBe('UpdateStatus')
    expect(cmd.cemId).toBe('cem-1')
    expect((cmd.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')
  })

  it('includes previousOperationModeId and transitionTimestamp when the mode changes', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    confirm(handlers, 'cem-1', 'mode-standby')
    ;(node.send as jest.Mock).mockClear()

    confirm(handlers, 'cem-1', 'mode-on')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    const cmd = ((call as unknown[][])[0][1] as { payload: { ombc: { previousOperationModeId?: string, transitionTimestamp?: string } } }).payload
    expect(cmd.ombc.previousOperationModeId).toBe('mode-standby')
    expect(cmd.ombc.transitionTimestamp).toBeDefined()
  })

  it('does not include previousOperationModeId when the mode stays the same', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    confirm(handlers, 'cem-1', 'mode-on')
    ;(node.send as jest.Mock).mockClear()

    confirm(handlers, 'cem-1', 'mode-on')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    const cmd = ((call as unknown[][])[0][1] as { payload: { ombc: { previousOperationModeId?: string } } }).payload
    expect(cmd.ombc.previousOperationModeId).toBeUndefined()
  })

  it('stores a confirmation as the default when OMBC is not the selected control type', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'POWER_ENVELOPE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    confirm(handlers, 'cem-1', 'mode-on')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    expect(call).toBeUndefined()
    expect(node.status as jest.Mock).toHaveBeenLastCalledWith({ fill: 'yellow', shape: 'ring', text: 'OMBC not selected - default: Normal operation' })
  })

  it('sends no status for a confirmation when no control type has been selected yet', () => {
    const { node, handlers } = setupNode()

    confirm(handlers, 'cem-1', 'mode-on')

    const call = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    expect(call).toBeUndefined()
  })

  it('applies a confirm with no cemId to the one CEM currently on OMBC', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({ payload: { confirmedOperationModeId: 'mode-on' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect(cmd).toBeDefined()
    expect(cmd!.cemId).toBe('cem-1')
  })

  it('stores a default when no cemId and no CEM has OMBC selected, then seeds a later CEM from it', () => {
    const { node, handlers } = setupNode()

    const done = jest.fn()
    handlers.input({ payload: { confirmedOperationModeIndex: 0 } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect(getCommandCalls(node).find(c => c.command === 'UpdateStatus')).toBeUndefined()

    selectControlType(handlers, 'cem-2', 'OPERATION_MODE_BASED_CONTROL')

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect(cmd).toBeDefined()
    expect(cmd!.cemId).toBe('cem-2')
    expect((cmd!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-standby')
  })

  it('reports the last confirmed mode when OMBC is selected again, not an older default', () => {
    const { node, handlers } = setupNode()
    handlers.input({ payload: { confirmedOperationModeIndex: 0 } }, jest.fn(), jest.fn())
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    handlers.input({ payload: { confirmedOperationModeIndex: 1 } }, jest.fn(), jest.fn())
    selectControlType(handlers, 'cem-1', 'NOT_CONTROLABLE')

    ;(node.send as jest.Mock).mockClear()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect(cmd!.ombc).toEqual({ activeOperationModeId: 'mode-on', operationModeFactor: 1 })
  })

  // #160: a flow switched the device off while the CEM had another control type selected, or was disconnected.
  it.each([
    ['switching away', (handlers: Record<string, (...args: unknown[]) => void>) => selectControlType(handlers, 'cem-1', 'NOT_CONTROLABLE')],
    ['a disconnect', (handlers: Record<string, (...args: unknown[]) => void>) => handlers.input({ cemId: 'cem-1', topic: 'Disconnected' }, jest.fn(), jest.fn())]
  ])('reports a mode confirmed after %s when OMBC is selected again', (_, leaveOmbc) => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    confirm(handlers, 'cem-1', 'mode-on')
    leaveOmbc(handlers)
    confirm(handlers, 'cem-1', 'mode-standby')

    ;(node.send as jest.Mock).mockClear()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect(cmd!.ombc).toEqual({ activeOperationModeId: 'mode-standby', operationModeFactor: 1 })
  })

  it('rejects a confirm with no cemId when more than one CEM has OMBC selected', () => {
    const { handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    selectControlType(handlers, 'cem-2', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ payload: { confirmedOperationModeId: 'mode-on' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })

  it('resolves confirmedOperationModeIndex and confirmedOperationModeLabel to the same status as confirmedOperationModeId', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    ;(node.send as jest.Mock).mockClear()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeIndex: 1 } }, jest.fn(), jest.fn())
    const byIndex = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((byIndex!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')

    ;(node.send as jest.Mock).mockClear()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeLabel: 'Normal operation' } }, jest.fn(), jest.fn())
    const byLabel = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((byLabel!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')
  })

  it('accepts the new ModeConfirmation format with topic and payload.id/index/label', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    ;(node.send as jest.Mock).mockClear()
    handlers.input({ topic: 'ModeConfirmation', payload: { index: 1 } }, jest.fn(), jest.fn())
    const byIndex = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((byIndex!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')

    ;(node.send as jest.Mock).mockClear()
    handlers.input({ topic: 'ModeConfirmation', payload: { label: 'Standby' } }, jest.fn(), jest.fn())
    const byLabel = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((byLabel!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-standby')

    ;(node.send as jest.Mock).mockClear()
    handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-on', factor: 0.5 } }, jest.fn(), jest.fn())
    const byId = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((byId!.ombc as { activeOperationModeId: string, operationModeFactor: number }).activeOperationModeId).toBe('mode-on')
    expect((byId!.ombc as { operationModeFactor: number }).operationModeFactor).toBe(0.5)
  })

  it('rejects a confirm with zero mode identifiers', () => {
    const { handlers } = setupNode()

    const doneZero = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: undefined } }, jest.fn(), doneZero)
    expect(doneZero).toHaveBeenCalledWith(expect.any(Error))
  })

  it('resolves via id when id and index are both present, ignoring index', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    // index: 0 would resolve to mode-standby - id should win instead.
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: 'mode-on', confirmedOperationModeIndex: 0 } }, jest.fn(), jest.fn())

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((cmd!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')
  })

  it('resolves via index when index and label are both present but id is absent', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    // label: 'Standby' would resolve to mode-standby - index should win instead.
    handlers.input({ topic: 'ModeConfirmation', payload: { index: 1, label: 'Standby' } }, jest.fn(), jest.fn())

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((cmd!.ombc as { activeOperationModeId: string }).activeOperationModeId).toBe('mode-on')
  })

  it('rejects an unresolvable id even when index/label are also present and would resolve', () => {
    const { handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: { id: 'mode-unknown', index: 0, label: 'Standby' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })

  it('accepts a whole ModeInstruction payload wired straight back in as a confirmation', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'instr-rt', operation_mode_id: 'mode-on', operation_mode_factor: 0.5
    }), jest.fn(), jest.fn())
    const instructionCall = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    const modeInstructionPayload = (instructionCall as unknown[][])[0][0] as { payload: Record<string, unknown> }
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: modeInstructionPayload.payload }, jest.fn(), jest.fn())

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((cmd!.ombc as { activeOperationModeId: string, operationModeFactor: number }).activeOperationModeId).toBe('mode-on')
    expect((cmd!.ombc as { operationModeFactor: number }).operationModeFactor).toBe(0.5)
  })

  it('accepts the same ModeInstruction payload as both confirmation and measurement', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    handlers.input(instructionMsg('cem-1', {
      message_type: 'OMBC.Instruction', id: 'instr-reuse', operation_mode_id: 'mode-on', operation_mode_factor: 0.5
    }), jest.fn(), jest.fn())
    const instructionCall = (node.send as jest.Mock).mock.calls.find(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null
    )
    const modeInstructionPayload = (instructionCall as unknown[][])[0][0] as { payload: Record<string, unknown> }

    ;(node.send as jest.Mock).mockClear()
    const confirmDone = jest.fn()
    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: modeInstructionPayload.payload }, jest.fn(), confirmDone)
    expect(confirmDone).toHaveBeenCalledWith()
    expect(getCommandCalls(node).some(c => c.command === 'UpdateStatus')).toBe(true)

    ;(node.send as jest.Mock).mockClear()
    const measurementDone = jest.fn()
    handlers.input({ cemId: 'cem-1', topic: 'PowerMeasurement', payload: modeInstructionPayload.payload }, jest.fn(), measurementDone)
    expect(measurementDone).toHaveBeenCalledWith()
    expect(getCommandCalls(node).find(c => c.command === 'PowerMeasurement')?.values).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1250 }
    ])
  })

  it('defaults the operation mode factor to 1 when a confirm omits it', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())

    const cmd = getCommandCalls(node).find(c => c.command === 'UpdateStatus')
    expect((cmd!.ombc as { operationModeFactor: number }).operationModeFactor).toBe(1)
  })

  it('rejects a confirm whose confirmedOperationModeId matches no configured mode', () => {
    const { handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: 'mode-unknown' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })

  it('rejects a confirm whose confirmedOperationModeIndex is out of range', () => {
    const { handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeIndex: 5 } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })

  it('rejects a confirm whose confirmedOperationModeLabel matches no configured mode', () => {
    const { handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeLabel: 'Nonexistent' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })

  it('rejects a confirm whose confirmedOperationModeLabel matches more than one configured mode', () => {
    const duplicateLabelConfig = {
      systemDescription: JSON.stringify({
        operationModes: [
          { id: 'mode-a', diagnostic_label: 'Duplicate', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }], abnormal_condition_only: false },
          { id: 'mode-b', diagnostic_label: 'Duplicate', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 1000 }], abnormal_condition_only: false }
        ],
        transitions: [],
        timers: []
      })
    }
    const { handlers } = setupNode({}, duplicateLabelConfig)
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const done = jest.fn()
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeLabel: 'Duplicate' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
  })
})

describe('s2-ombc - status request notification', () => {
  function getInstructionOutputCalls (node: Record<string, unknown>): Array<Record<string, unknown>> {
    return (node.send as jest.Mock).mock.calls
      .filter((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
      .map((c) => (c[0] as unknown[])[0] as Record<string, unknown>)
  }

  it('emits ModeRequest when a CEM selects OMBC with neither persisted status nor default', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const modeRequest = getInstructionOutputCalls(node).find(m => m.topic === 'ModeRequest')
    expect(modeRequest).toBeDefined()
    expect(modeRequest!.cemId).toBe('cem-1')
    expect(modeRequest!.payload).toBeNull()
  })

  it('does not emit ModeRequest when a default status is available', () => {
    const { node, handlers } = setupNode()
    handlers.input({ payload: { confirmedOperationModeIndex: 0 } }, jest.fn(), jest.fn())
    ;(node.send as jest.Mock).mockClear()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(getInstructionOutputCalls(node).find(m => m.topic === 'ModeRequest')).toBeUndefined()
  })

  it('does not emit ModeRequest when the CEM already has a persisted status', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: 'mode-on' } }, jest.fn(), jest.fn())
    handlers.input({ cemId: 'cem-1', topic: 'Disconnected' }, jest.fn(), jest.fn())
    ;(node.send as jest.Mock).mockClear()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(getInstructionOutputCalls(node).find(m => m.topic === 'ModeRequest')).toBeUndefined()
  })

  it('asks again when another control type was selected and no mode was ever confirmed', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    handlers.input({ cemId: 'cem-1', payload: { message_type: 'SelectControlType', control_type: 'POWER_ENVELOPE_BASED_CONTROL' } }, jest.fn(), jest.fn())
    ;(node.send as jest.Mock).mockClear()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(getInstructionOutputCalls(node).find(m => m.topic === 'ModeRequest')).toBeDefined()
  })
})

describe('s2-ombc - ModeRequest from behaviour version 0.9.7', () => {
  function modeRequestOf (node: Record<string, unknown>): Record<string, unknown> | undefined {
    return (node.send as jest.Mock).mock.calls
      .filter((c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[0] !== null)
      .map((c) => (c[0] as unknown[])[0] as Record<string, unknown>)
      .find(m => m.topic === 'ModeRequest')
  }

  it('says what is expected and lists the modes a ModeConfirmation can name', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const payload = modeRequestOf(node)!.payload as { message: string, modes: unknown[] }
    expect(payload.message).toEqual(expect.stringContaining('ModeConfirmation'))
    expect(payload.modes).toEqual([
      { id: 'mode-standby', index: 0, label: 'Standby' },
      { id: 'mode-on', index: 1, label: 'Normal operation' }
    ])
  })

  it('labels a mode without diagnostic_label by its id', () => {
    const ombcConfig = {
      systemDescription: JSON.stringify({
        operationModes: [{ id: 'mode-unlabelled', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }], abnormal_condition_only: false }],
        transitions: [],
        timers: []
      })
    }
    const { node, handlers } = setupNode({ version: '0.9.7' }, ombcConfig)

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect((modeRequestOf(node)!.payload as { modes: unknown[] }).modes).toEqual([{ id: 'mode-unlabelled', index: 0, label: 'mode-unlabelled' }])
  })

  it('shows that it is waiting for a ModeConfirmation', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(node.status).toHaveBeenLastCalledWith({ fill: 'yellow', shape: 'ring', text: 'waiting for ModeConfirmation' })
  })

  it('accepts a mode taken from the request as ModeConfirmation', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    const [, onMode] = (modeRequestOf(node)!.payload as { modes: Array<Record<string, unknown>> }).modes
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: onMode }, jest.fn(), jest.fn())

    const update = getCommandCalls(node).find(c => c.command === 'UpdateStatus') as { ombc: { activeOperationModeId: string } } | undefined
    expect(update!.ombc.activeOperationModeId).toBe('mode-on')
  })

  it('also applies to nodes of a later release', () => {
    const { node, handlers } = setupNode({ version: '1.0.0' })

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(modeRequestOf(node)!.payload).toEqual(expect.objectContaining({ modes: expect.any(Array) }))
  })

  it('keeps payload null and the status unchanged for a node without a version', () => {
    const { node, handlers } = setupNode()
    ;(node.status as jest.Mock).mockClear()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    expect(modeRequestOf(node)!.payload).toBeNull()
    expect(node.status).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'waiting for ModeConfirmation' }))
  })
})

describe('s2-ombc - waiting status lasts until a mode is confirmed', () => {
  const instructOn = (handlers: Record<string, (...args: unknown[]) => void>, id: string) =>
    handlers.input(instructionMsg('cem-1', { message_type: 'OMBC.Instruction', id, operation_mode_id: 'mode-on', operation_mode_factor: 1 }), jest.fn(), jest.fn())
  const lastStatus = (node: Record<string, unknown>) => {
    const calls = (node.status as jest.Mock).mock.calls
    return calls[calls.length - 1][0]
  }

  it('keeps waiting through an instruction, until the flow confirms', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    instructOn(handlers, 'instr-1')
    expect(lastStatus(node)).toEqual({ fill: 'yellow', shape: 'ring', text: 'instructed: Normal operation - waiting for ModeConfirmation' })
    expect((node.send as jest.Mock).mock.calls.some((c: unknown[]) => Array.isArray(c[0]) && ((c[0] as unknown[])[0] as { topic?: string } | null)?.topic === 'ModeInstruction')).toBe(true)

    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())
    expect(lastStatus(node)).toEqual({ fill: 'green', shape: 'dot', text: 'Confirmed: Normal operation' })

    instructOn(handlers, 'instr-2')
    expect(lastStatus(node)).toEqual({ fill: 'green', shape: 'dot', text: 'Normal operation' })
  })

  it('stops waiting when OMBC selection restores a known mode (e.g. a default confirmed while disconnected)', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    handlers.input({ cemId: 'cem-1', topic: 'Disconnected' }, jest.fn(), jest.fn())
    handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    instructOn(handlers, 'instr-1')

    expect(lastStatus(node)).toEqual({ fill: 'green', shape: 'dot', text: 'Normal operation' })
  })

  it('stops showing the wait when the CEM switches to another control type', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    instructOn(handlers, 'instr-1')

    selectControlType(handlers, 'cem-1', 'POWER_ENVELOPE_BASED_CONTROL')

    expect(lastStatus(node)).toEqual({ fill: 'grey', shape: 'ring', text: 'OMBC not selected' })
  })

  it('keeps showing the wait while another CEM is still waiting', () => {
    const { node, handlers } = setupNode({ version: '0.9.7' })
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    selectControlType(handlers, 'cem-2', 'OPERATION_MODE_BASED_CONTROL')

    selectControlType(handlers, 'cem-1', 'POWER_ENVELOPE_BASED_CONTROL')

    expect(lastStatus(node)).toEqual({ fill: 'yellow', shape: 'ring', text: 'waiting for ModeConfirmation' })
  })

  it('shows an instruction in green as before for a node without a version', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    instructOn(handlers, 'instr-1')

    expect(lastStatus(node)).toEqual({ fill: 'green', shape: 'dot', text: 'Normal operation' })
  })
})

describe('s2-ombc - reconnect resend', () => {
  it('resends SystemDescription and the last confirmed UpdateStatus when SelectControlType(OMBC) is observed again', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    handlers.input({ cemId: 'cem-1', payload: { confirmedOperationModeId: 'mode-on' } }, jest.fn(), jest.fn())

    // Simulate disconnect + reconnect: CEM re-selects control type
    handlers.input({ cemId: 'cem-1', topic: 'Disconnected' }, jest.fn(), jest.fn())
    ;(node.send as jest.Mock).mockClear()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const calls = (node.send as jest.Mock).mock.calls.filter(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    const commands = calls.map((c) => (((c[0] as unknown[])[1]) as { payload: { command: string } }).payload.command)
    expect(commands).toContain('SystemDescription')
    expect(commands).toContain('UpdateStatus')

    const updateStatusCall = calls.find((c) => (((c[0] as unknown[])[1]) as { payload: { command: string } }).payload.command === 'UpdateStatus')
    const cmd = ((updateStatusCall as unknown[][])[0][1] as { payload: { ombc: { activeOperationModeId: string } } }).payload
    expect(cmd.ombc.activeOperationModeId).toBe('mode-on')
  })

  it('does not resend UpdateStatus when nothing has been confirmed yet', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')

    const calls = (node.send as jest.Mock).mock.calls.filter(
      (c: unknown[]) => Array.isArray(c[0]) && (c[0] as unknown[])[1] !== null
    )
    const commands = calls.map((c) => (((c[0] as unknown[])[1]) as { payload: { command: string } }).payload.command)
    expect(commands).toEqual(['SystemDescription'])
  })
})

describe('s2-ombc - PowerMeasurement passthrough', () => {
  it('forwards PowerMeasurement to s2-rm with auto-resolved cemId', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: 3000 }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    const call = (node.send as jest.Mock).mock.calls[0][0]
    expect(call[0]).toBeNull()
    expect(call[1].payload).toEqual({
      command: 'PowerMeasurement',
      cemId: 'cem-1',
      values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 3000 }]
    })
  })

  it('uses commodityPower when values is absent', () => {
    const { node, handlers } = setupNode()
    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: {
        commodityPower: [
          { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1200 }
        ]
      }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect((node.send as jest.Mock).mock.calls[0][0][1].payload.values).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1200 }
    ])
  })

  it('uses explicit cemId from message when provided', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      cemId: 'cem-explicit',
      payload: { values: [{ commodity_quantity: 'ELECTRIC.POWER.L1', value: 1000 }] }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect((node.send as jest.Mock).mock.calls[0][0][1].payload.cemId).toBe('cem-explicit')
  })

  it('silently drops PowerMeasurement when no OMBC CEM is connected', () => {
    const { node, handlers } = setupNode()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: 3000 }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect(node.send as jest.Mock).not.toHaveBeenCalled()
  })

  it('silently drops PowerMeasurement when multiple OMBC CEMs are connected', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    selectControlType(handlers, 'cem-2', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: 3000 }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect(node.send as jest.Mock).not.toHaveBeenCalled()
  })

  it('expands per-phase array [L1, L2, L3] to S2 values', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: [1000, 1500, 500] }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect((node.send as jest.Mock).mock.calls[0][0][1].payload.values).toEqual([
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 1000 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 1500 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 500 }
    ])
  })

  it('passes through full S2 value objects unchanged', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    const fullValues = [{ commodity_quantity: 'ELECTRIC.POWER.L1', value: 1000 }]
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: fullValues }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect((node.send as jest.Mock).mock.calls[0][0][1].payload.values).toEqual(fullValues)
  })

  it('rejects number array with wrong length', () => {
    const { node, handlers } = setupNode()

    selectControlType(handlers, 'cem-1', 'OPERATION_MODE_BASED_CONTROL')
    ;(node.send as jest.Mock).mockClear()

    const done = jest.fn()
    handlers.input({
      topic: 'PowerMeasurement',
      payload: { values: [1000, 2000] }
    }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(expect.any(Error))
    expect(node.send as jest.Mock).not.toHaveBeenCalled()
  })
})
