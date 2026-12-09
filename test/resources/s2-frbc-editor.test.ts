import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { runInNewContext } from 'vm'
import { validateFRBCConfig } from '../../src/lib/s2/frbc-controller'

interface Mode { id: string, label: string, from: number | null, to: number | null }
interface Form {
  preset: string
  actuatorId: string
  unit: string
  min: number | null
  max: number | null
  size: number | null
  cop: number | null
  minOn: number | null
  minOff: number | null
  modes: Mode[]
}
interface Element { fill_level_range: { start_of_range: number, end_of_range: number }, fill_rate: { start_of_range: number, end_of_range: number } }
interface SystemDescription {
  actuators: Array<{
    id: string
    operation_modes: Array<{ id: string, diagnostic_label: string, elements: Element[] }>
    transitions: Array<{ id: string, from: string, to: string, start_timers: string[], blocking_timers: string[] }>
    timers: Array<{ id: string, duration: number }>
  }>
  storage: Record<string, unknown>
}
interface FrbcEditor {
  presetForm: (name: string, newId: () => string) => Omit<Form, 'actuatorId'>
  formProblems: (form: Form) => string[]
  systemDescription: (form: Form) => SystemDescription
}

// Runs the shipped editor script as the browser would, against a bare window.
function loadEditor (): FrbcEditor {
  const window: Record<string, unknown> = {}
  runInNewContext(readFileSync(join(__dirname, '../../resources/s2-frbc-editor.js'), 'utf8'), { window })
  return window.__s2FrbcEditor as FrbcEditor
}

const editor = loadEditor()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// A preset as the dialog leaves it once the user has entered the size and the open power ranges.
function filledIn (preset: string, size: number, power: number, cop: number | null = null): Form {
  const ids = ['1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', '7c9e6679-7425-40de-944b-e07fc1f90ae7', 'f47ac10b-58cc-4372-a567-0e02b2c3d479']
  const newId = (): string => ids.shift()!
  const form: Form = { ...editor.presetForm(preset, newId), actuatorId: '5f0c3a62-8d1e-4b7a-9c35-2e6f1a7b8c90', size, cop }
  for (const mode of form.modes) {
    if (mode.to === null) mode.to = power
    if (mode.from === null) mode.from = -power
  }
  return form
}

function modeElement (sd: SystemDescription, label: string): Element {
  return sd.actuators[0].operation_modes.find(m => m.diagnostic_label === label)!.elements[0]
}

describe('s2-resource Friendly FRBC form - presets', () => {
  it.each([
    ['battery', filledIn('battery', 10, 3000)],
    ['boiler', filledIn('boiler', 200, 2000)],
    ['heatpump', filledIn('heatpump', 300, 1500, 3.5)],
    ['custom', { ...filledIn('custom', 250, 0), unit: 'kWh', min: 0, max: 40, modes: [{ id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4b99', label: 'Fill', from: 0, to: 1000 }] }]
  ])('the %s preset, filled in, gives a valid FRBC system description', (_name, form) => {
    expect(editor.formProblems(form)).toEqual([])
    const systemDescription = JSON.parse(JSON.stringify(editor.systemDescription(form)))
    expect(validateFRBCConfig({ systemDescription })).toEqual([])
    expect(systemDescription.storage).toMatchObject({ provides_leakage_behaviour: false, provides_fill_level_target_profile: false, provides_usage_forecast: false })
  })

  it('leaves every power range of a preset for the user to enter', () => {
    const battery = editor.presetForm('battery', () => 'id')
    expect(battery.modes.map(m => [m.label, m.from, m.to])).toEqual([['Charge', 0, null], ['Idle', 0, 0], ['Discharge', null, 0]])
    expect(editor.presetForm('boiler', () => 'id').modes.map(m => [m.label, m.from, m.to])).toEqual([['Heat', 0, null], ['Idle', 0, 0]])
    expect(editor.presetForm('custom', () => 'id').modes).toEqual([])
  })

  it('says what a preset still needs, in the words of the form', () => {
    const heatpump: Form = { ...editor.presetForm('heatpump', () => 'id'), actuatorId: 'a' }
    expect(editor.formProblems(heatpump)).toEqual(['Volume: enter a value above 0', 'COP: enter a value above 0', 'Heat: enter its power range'])
    const custom: Form = { ...editor.presetForm('custom', () => 'id'), actuatorId: 'a' }
    expect(editor.formProblems(custom)).toEqual(['Fill level: enter a range that starts below its end', 'Energy per unit: enter a value above 0', 'Add at least one operation mode'])
  })

  it('rejects a power range typed from high to low', () => {
    const battery = filledIn('battery', 10, 3000)
    battery.modes[0] = { ...battery.modes[0], from: 4000, to: 500 }
    expect(editor.formProblems(battery)).toEqual(['Charge: enter a power range that starts at or below its end'])
  })

  it('rejects a negative minimum on or off time', () => {
    const heatpump = { ...filledIn('heatpump', 300, 1500, 3.5), minOn: -5, minOff: -1 }
    expect(editor.formProblems(heatpump)).toEqual(['Min. on time: enter 0 or more', 'Min. off time: enter 0 or more'])
  })
})

describe('s2-resource Friendly FRBC form - fill rate from power', () => {
  it('battery: % per second = W / (capacity in Wh x 36)', () => {
    const sd = editor.systemDescription(filledIn('battery', 10, 3600))
    expect(modeElement(sd, 'Charge').fill_rate).toEqual({ start_of_range: 0, end_of_range: 3600 / (10000 * 36) })
    expect(modeElement(sd, 'Idle').fill_rate).toEqual({ start_of_range: 0, end_of_range: 0 })
    expect(modeElement(sd, 'Discharge').fill_rate).toEqual({ start_of_range: -3600 / (10000 * 36), end_of_range: 0 })
    expect(modeElement(sd, 'Charge').fill_rate.end_of_range).toBeCloseTo(0.01, 12)
    expect(modeElement(sd, 'Charge').fill_level_range).toEqual({ start_of_range: 0, end_of_range: 100 })
  })

  it('boiler: °C per second = W / (litres x 4186)', () => {
    const sd = editor.systemDescription(filledIn('boiler', 200, 2093))
    expect(modeElement(sd, 'Heat').fill_rate.end_of_range).toBeCloseTo(0.0025, 12)
  })

  it('heat pump: °C per second = W x COP / (litres x 4186)', () => {
    const sd = editor.systemDescription(filledIn('heatpump', 300, 2093, 3))
    expect(modeElement(sd, 'Heat').fill_rate.end_of_range).toBeCloseTo(0.005, 12)
  })

  it('custom: units per second = W / (Wh per unit x 3600)', () => {
    const form: Form = { ...filledIn('custom', 250, 0), min: 0, max: 40, modes: [{ id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4b99', label: 'Fill', from: 0, to: 900 }] }
    expect(modeElement(editor.systemDescription(form), 'Fill').fill_rate.end_of_range).toBeCloseTo(0.001, 12)
  })

  it('keeps six significant digits', () => {
    const sd = editor.systemDescription(filledIn('battery', 100, 40))
    expect(modeElement(sd, 'Charge').fill_rate.end_of_range).toBe(0.0000111111)
  })
})

describe('s2-resource Friendly FRBC form - timers and transitions', () => {
  it('heat pump: 5 minutes minimum on and off, as the s2-frbc-config example has', () => {
    const actuator = editor.systemDescription(filledIn('heatpump', 300, 1500, 3.5)).actuators[0]
    const [heat, idle] = actuator.operation_modes.map(m => m.id)
    const [minOn, minOff] = actuator.timers
    expect(actuator.timers.map(t => t.duration)).toEqual([300000, 300000])
    expect(actuator.transitions.map(({ from, to, start_timers, blocking_timers }) => ({ from, to, start_timers, blocking_timers }))).toEqual([
      { from: heat, to: idle, start_timers: [minOff.id], blocking_timers: [minOn.id] },
      { from: idle, to: heat, start_timers: [minOn.id], blocking_timers: [minOff.id] }
    ])
  })

  it('battery: every mode can switch to every other one, without timers', () => {
    const actuator = editor.systemDescription(filledIn('battery', 10, 3000)).actuators[0]
    expect(actuator.timers).toEqual([])
    expect(actuator.transitions).toHaveLength(6)
    expect(actuator.transitions.every(t => t.start_timers.length === 0 && t.blocking_timers.length === 0)).toBe(true)
  })

  it('does not time a switch between two modes that are both on', () => {
    const form = { ...filledIn('battery', 10, 3000), minOn: 2, minOff: 0 }
    const actuator = editor.systemDescription(form).actuators[0]
    const [charge, idle, discharge] = actuator.operation_modes.map(m => m.id)
    const between = (from: string, to: string) => actuator.transitions.find(t => t.from === from && t.to === to)!
    expect(actuator.timers).toHaveLength(1)
    expect(between(charge, discharge)).toMatchObject({ start_timers: [], blocking_timers: [] })
    expect(between(idle, charge)).toMatchObject({ start_timers: [actuator.timers[0].id], blocking_timers: [] })
    expect(between(discharge, idle)).toMatchObject({ start_timers: [], blocking_timers: [actuator.timers[0].id] })
  })
})

describe('s2-resource Friendly FRBC form - ids', () => {
  it('gives the same system description for the same form, ids included', () => {
    const form = filledIn('heatpump', 300, 1500, 3.5)
    expect(editor.systemDescription(JSON.parse(JSON.stringify(form)))).toEqual(editor.systemDescription(form))
  })

  it('keeps every id when a value in the form changes', () => {
    const ids = (sd: SystemDescription): string[] => {
      const a = sd.actuators[0]
      return [a.id, ...a.operation_modes.map(m => m.id), ...a.transitions.map(t => t.id), ...a.timers.map(t => t.id)]
    }
    const before = filledIn('heatpump', 300, 1500, 3.5)
    const after = { ...filledIn('heatpump', 500, 2500, 4), minOn: 10, min: 20 }
    expect(ids(editor.systemDescription(after))).toEqual(ids(editor.systemDescription(before)))
  })

  it('uses only UUIDs, each once', () => {
    const actuator = editor.systemDescription(filledIn('heatpump', 300, 1500, 3.5)).actuators[0]
    const ids = [actuator.id, ...actuator.operation_modes.map(m => m.id), ...actuator.transitions.map(t => t.id), ...actuator.timers.map(t => t.id)]
    expect(ids).toHaveLength(7)
    for (const id of ids) expect(id).toMatch(UUID)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('s2-resource Friendly FRBC form - examples', () => {
  const examplesDir = join(__dirname, '../../examples')
  const examples = readdirSync(examplesDir).flatMap(file => {
    const flow = JSON.parse(readFileSync(join(examplesDir, file), 'utf8')) as Array<Record<string, string>>
    return flow.filter(n => n.type === 's2-resource' && n.controlType === 'frbc').map(n => [file, n] as const)
  })

  it('has at least one', () => {
    expect(examples.length).toBeGreaterThan(0)
  })

  // Otherwise the example opens on the Advanced tab with a warning instead of on the Friendly form.
  it.each(examples)('%s: its Friendly form writes exactly its system description', (_file, node) => {
    expect(JSON.parse(node.frbcSystemDescription)).toEqual(editor.systemDescription(JSON.parse(node.frbcForm) as Form))
  })
})
