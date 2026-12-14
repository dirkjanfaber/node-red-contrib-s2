import { readFileSync } from 'fs'
import { join } from 'path'
import { runInNewContext } from 'vm'

interface EditorNode { id: string, type: string, resourceId?: string, rmConfig?: string }

interface S2Common {
  generateUuid: () => string
  resourceIdNeedsReplacing: (RED: unknown, node: EditorNode) => boolean
  watchResourceIds: (RED: unknown) => void
  watchSharedRmConfigs: (RED: unknown) => void
  isUuid: (value: string) => boolean
  isEnvRef: (value: string) => boolean
  rmConfigSharedBy: (RED: unknown, node: EditorNode, rmConfigId: string) => string | null
  versionAtLeast: (version: unknown, minimum: string) => boolean
  validateResourceId: (RED: unknown, node: EditorNode, value: string) => true | string
}

// Runs the shipped editor script as the browser would, against a bare window.
function loadS2Common (window: Record<string, unknown> = {}): S2Common {
  runInNewContext(readFileSync(join(__dirname, '../../resources/s2-common.js'), 'utf8'), { window })
  return window.__s2Common as S2Common
}

function fakeRED (nodes: EditorNode[], configs: EditorNode[] = []) {
  const each = (list: EditorNode[]) => (cb: (n: EditorNode) => unknown) => {
    for (const n of list) {
      if (cb(n) === false) return
    }
  }
  return { nodes: { eachNode: each(nodes), eachConfig: each(configs) } }
}

describe('s2-common - generateUuid', () => {
  it('returns distinct v4 UUIDs', () => {
    const { generateUuid } = loadS2Common()
    const a = generateUuid()
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(generateUuid()).not.toBe(a)
  })
})

describe('s2-common - resourceIdNeedsReplacing', () => {
  const { resourceIdNeedsReplacing } = loadS2Common()

  it('is true for an empty resource ID', () => {
    const node = { id: 'n1', type: 's2-resource', resourceId: '' }
    expect(resourceIdNeedsReplacing(fakeRED([node]), node)).toBe(true)
  })

  it('is false when only the node itself holds the resource ID', () => {
    const node = { id: 'n1', type: 's2-resource', resourceId: 'rid-1' }
    expect(resourceIdNeedsReplacing(fakeRED([node]), node)).toBe(false)
  })

  it('is true when another s2-resource holds the resource ID', () => {
    const original = { id: 'n1', type: 's2-resource', resourceId: 'rid-1' }
    const pasted = { id: 'n2', type: 's2-resource', resourceId: 'rid-1' }
    expect(resourceIdNeedsReplacing(fakeRED([original, pasted]), pasted)).toBe(true)
  })

  it('is true when an s2-rm-config holds the resource ID', () => {
    const node = { id: 'n1', type: 's2-resource', resourceId: 'rid-1' }
    const config = { id: 'c1', type: 's2-rm-config', resourceId: 'rid-1' }
    expect(resourceIdNeedsReplacing(fakeRED([node], [config]), node)).toBe(true)
  })

  it('ignores other node types that happen to have a resourceId property', () => {
    const node = { id: 'n1', type: 's2-resource', resourceId: 'rid-1' }
    const other = { id: 'x1', type: 'some-other-node', resourceId: 'rid-1' }
    expect(resourceIdNeedsReplacing(fakeRED([node, other], [other]), node)).toBe(false)
  })
})

// Mimics the editor pieces watchResourceIds relies on: the event bus and the node lists.
function fakeEditor () {
  const nodes: EditorNode[] = []
  const configs: EditorNode[] = []
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
  const RED = {
    ...fakeRED(nodes, configs),
    events: {
      on: (event: string, cb: (...args: unknown[]) => void) => { (listeners[event] ||= []).push(cb) },
      emit: (event: string, ...args: unknown[]) => { (listeners[event] || []).forEach(cb => cb(...args)) }
    }
  }
  // Same order as the editor's RED.nodes.add: store the node, then emit nodes:add. User additions
  // (palette, paste, imports) arrive marked changed; loads and reloads of the deployed flows don't.
  const add = (node: EditorNode & { changed?: boolean }, isConfig = false) => {
    (isConfig ? configs : nodes).push(node)
    RED.events.emit('nodes:add', node)
    return node
  }
  return { RED, add, listeners }
}

describe('s2-common - watchResourceIds', () => {
  it('replaces a duplicate resource ID of an s2-resource the user adds', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    add({ id: 'n1', type: 's2-resource', resourceId: 'rid-1' })
    const copy = add({ id: 'n2', type: 's2-resource', resourceId: 'rid-1', changed: true })

    expect(copy.resourceId).not.toBe('rid-1')
    expect(copy.resourceId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('replaces a duplicate resource ID of an s2-rm-config the user adds', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    add({ id: 'c1', type: 's2-rm-config', resourceId: 'rid-1' }, true)
    const copy = add({ id: 'c2', type: 's2-rm-config', resourceId: 'rid-1', changed: true }, true)

    expect(copy.resourceId).not.toBe('rid-1')
  })

  it('fills in an empty resource ID of a node the user adds', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    const dropped = add({ id: 'n1', type: 's2-resource', resourceId: '', changed: true })

    expect(dropped.resourceId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('keeps a unique resource ID, e.g. after a cut-and-paste', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    const moved = add({ id: 'n1', type: 's2-resource', resourceId: 'rid-1', changed: true })

    expect(moved.resourceId).toBe('rid-1')
  })

  it('keeps an environment variable reference when the node is copied', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    add({ id: 'n1', type: 's2-resource', resourceId: '${S2_RESOURCE_ID}' })
    const copy = add({ id: 'n2', type: 's2-resource', resourceId: '${S2_RESOURCE_ID}', changed: true })

    expect(copy.resourceId).toBe('${S2_RESOURCE_ID}')
  })

  it('leaves nodes from loading or reloading the deployed flows alone, even duplicates', () => {
    const { watchResourceIds } = loadS2Common()
    const { RED, add } = fakeEditor()
    watchResourceIds(RED)

    add({ id: 'n1', type: 's2-resource', resourceId: 'rid-1' })
    const deployedDuplicate = add({ id: 'n2', type: 's2-resource', resourceId: 'rid-1' })

    expect(deployedDuplicate.resourceId).toBe('rid-1')
  })

  it('registers its listener only once when both editor scripts load s2-common', () => {
    const window: Record<string, unknown> = {}
    const { RED, listeners } = fakeEditor()
    loadS2Common(window).watchResourceIds(RED)
    loadS2Common(window).watchResourceIds(RED)

    expect(listeners['nodes:add']).toHaveLength(1)
  })
})

describe('s2-common - isEnvRef', () => {
  const { isEnvRef } = loadS2Common()

  it('recognises a whole-value ${NAME} reference, as Node-RED substitutes it', () => {
    expect(isEnvRef('${S2_RESOURCE_ID}')).toBe(true)
  })

  it('recognises the older $(NAME) form Node-RED also substitutes', () => {
    expect(isEnvRef('$(S2_RESOURCE_ID)')).toBe(true)
  })

  it('rejects anything Node-RED would not substitute', () => {
    expect(isEnvRef('prefix-${S2_RESOURCE_ID}')).toBe(false)
    expect(isEnvRef('${}')).toBe(false)
    expect(isEnvRef('${A B}')).toBe(false)
    expect(isEnvRef('my-heatpump-01')).toBe(false)
  })
})

describe('s2-common - isUuid', () => {
  const { isUuid } = loadS2Common()

  it('accepts a UUID of any version, in either case', () => {
    expect(isUuid('3e9f140d-e08f-4ece-87fc-8929b5811858')).toBe(true)
    expect(isUuid('3E9F140D-E08F-1ECE-87FC-8929B5811858')).toBe(true)
  })

  it('rejects anything that is not a UUID', () => {
    expect(isUuid('my-heatpump-01')).toBe(false)
    expect(isUuid('3e9f140d-e08f-4ece-87fc-8929b581185')).toBe(false)
    expect(isUuid('')).toBe(false)
  })
})

describe('s2-common - validateResourceId', () => {
  const { validateResourceId } = loadS2Common()
  const self = { id: 'n1', type: 's2-resource' }

  it('accepts an empty value (filled in on save) and a UUID', () => {
    expect(validateResourceId(fakeRED([self]), self, '')).toBe(true)
    expect(validateResourceId(fakeRED([self]), self, '3e9f140d-e08f-4ece-87fc-8929b5811858')).toBe(true)
  })

  it('accepts a non-UUID within the S2 ID format', () => {
    expect(validateResourceId(fakeRED([self]), self, 'my-heatpump_01:a')).toBe(true)
  })

  it('rejects characters outside the S2 ID format', () => {
    expect(validateResourceId(fakeRED([self]), self, 'my heatpump')).toEqual(expect.any(String))
  })

  it('rejects IDs shorter than 2 or longer than 64 characters', () => {
    expect(validateResourceId(fakeRED([self]), self, 'a')).toEqual(expect.any(String))
    expect(validateResourceId(fakeRED([self]), self, 'a'.repeat(65))).toEqual(expect.any(String))
    expect(validateResourceId(fakeRED([self]), self, 'a'.repeat(64))).toBe(true)
  })

  it('rejects an ID another s2-resource or s2-rm-config already uses', () => {
    const other = { id: 'n2', type: 's2-resource', resourceId: 'taken-id' }
    const config = { id: 'c1', type: 's2-rm-config', resourceId: 'config-id' }
    const RED = fakeRED([self, other], [config])
    expect(validateResourceId(RED, self, 'taken-id')).toEqual(expect.stringContaining('already'))
    expect(validateResourceId(RED, self, 'config-id')).toEqual(expect.stringContaining('already'))
  })

  it('accepts the ID the node itself already holds', () => {
    const node = { id: 'n1', type: 's2-resource', resourceId: 'my-id' }
    expect(validateResourceId(fakeRED([node]), node, 'my-id')).toBe(true)
  })
})

describe('s2-common - environment variable references', () => {
  const { resourceIdNeedsReplacing, validateResourceId } = loadS2Common()
  const self = { id: 'n1', type: 's2-resource' }

  it('never asks to replace an environment variable reference, even a shared one', () => {
    const node = { id: 'n2', type: 's2-resource', resourceId: '${S2_RESOURCE_ID}' }
    const other = { id: 'n1', type: 's2-resource', resourceId: '${S2_RESOURCE_ID}' }
    expect(resourceIdNeedsReplacing(fakeRED([other, node]), node)).toBe(false)
  })

  it('accepts an environment variable reference, even when another node uses the same one', () => {
    const other = { id: 'n2', type: 's2-resource', resourceId: '${S2_RESOURCE_ID}' }
    expect(validateResourceId(fakeRED([self, other]), self, '${S2_RESOURCE_ID}')).toBe(true)
  })

  it('rejects a malformed reference', () => {
    expect(validateResourceId(fakeRED([self]), self, '${}')).toEqual(expect.any(String))
    expect(validateResourceId(fakeRED([self]), self, '${A B}')).toEqual(expect.any(String))
  })
})

describe('s2-common - older environment variable form', () => {
  const { validateResourceId } = loadS2Common()
  const self = { id: 'n1', type: 's2-resource' }

  it('accepts $(NAME) as a resource ID', () => {
    expect(validateResourceId(fakeRED([self]), self, '$(S2_RESOURCE_ID)')).toBe(true)
  })
})

describe('s2-common - rmConfigSharedBy', () => {
  const { rmConfigSharedBy } = loadS2Common()

  it('returns the other s2-rm that uses the same s2-rm-config', () => {
    const original = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1' }
    const pasted = { id: 'rm2', type: 's2-rm', rmConfig: 'cfg1' }
    expect(rmConfigSharedBy(fakeRED([original, pasted]), pasted, 'cfg1')).toBe('rm1')
  })

  it('returns null when no other s2-rm uses the config', () => {
    const node = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1' }
    const other = { id: 'rm2', type: 's2-rm', rmConfig: 'cfg2' }
    const websocket = { id: 'ws1', type: 's2-websocket', rmConfig: 'cfg1' }
    expect(rmConfigSharedBy(fakeRED([node, other, websocket]), node, 'cfg1')).toBeNull()
  })

  it('returns null without a config', () => {
    const node = { id: 'rm1', type: 's2-rm', rmConfig: '' }
    const other = { id: 'rm2', type: 's2-rm', rmConfig: '' }
    expect(rmConfigSharedBy(fakeRED([node, other]), node, '')).toBeNull()
  })
})

// Mimics the editor pieces watchSharedRmConfigs relies on; validateNode runs the s2-rm
// rmConfig validator, as the editor does with the node's defaults. Timers wait for flush().
function fakeRmEditor (nodes: Array<EditorNode & { valid?: boolean }>) {
  const timers: Array<() => void> = []
  const s2 = loadS2Common({ setTimeout: (cb: () => void) => { timers.push(cb) } })
  const { RED: base } = fakeEditor()
  const validations: string[] = []
  const redraws: number[] = []
  const RED = {
    ...base,
    nodes: fakeRED(nodes).nodes,
    editor: {
      validateNode: (n: EditorNode & { valid?: boolean }) => {
        validations.push(n.id)
        n.valid = !s2.rmConfigSharedBy(RED, n, n.rmConfig ?? '')
      }
    },
    view: { redraw: () => { redraws.push(1) } }
  }
  s2.watchSharedRmConfigs(RED)
  const flush = () => { timers.splice(0).forEach(cb => cb()) }
  return { RED, flush, validations, redraws }
}

describe('s2-common - watchSharedRmConfigs', () => {
  it('clears the mark on an s2-rm once the other s2-rm on its config is removed', () => {
    const original = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1', valid: false }
    const copy = { id: 'rm2', type: 's2-rm', rmConfig: 'cfg1', valid: false }
    const nodes = [original, copy]
    const { RED, flush, redraws } = fakeRmEditor(nodes)

    nodes.splice(0, 1) // the editor removes the node, then emits nodes:remove
    RED.events.emit('nodes:remove', original)
    flush()

    expect(copy.valid).toBe(true)
    expect(redraws).toHaveLength(1)
  })

  it('checks the others again when an s2-rm is edited', () => {
    const original = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1', valid: false }
    const copy = { id: 'rm2', type: 's2-rm', rmConfig: 'cfg1', valid: false }
    const { RED, flush } = fakeRmEditor([original, copy])

    copy.rmConfig = 'cfg2'
    RED.events.emit('nodes:change', copy)
    flush()

    expect(original.valid).toBe(true)
  })

  it('marks an s2-rm again when an s2-rm on its config comes back, e.g. by undo', () => {
    const copy = { id: 'rm2', type: 's2-rm', rmConfig: 'cfg1', valid: true }
    const nodes = [copy]
    const { RED, flush } = fakeRmEditor(nodes)

    const original = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1', valid: true }
    nodes.push(original)
    RED.events.emit('nodes:add', original)
    flush()

    expect(copy.valid).toBe(false)
  })

  it('validates each s2-rm once and redraws once after a bulk import', () => {
    const nodes: Array<EditorNode & { valid?: boolean }> = []
    const { RED, flush, validations, redraws } = fakeRmEditor(nodes)

    for (let i = 0; i < 50; i++) {
      const rm = { id: `rm${i}`, type: 's2-rm', rmConfig: `cfg${i}` }
      nodes.push(rm)
      RED.events.emit('nodes:add', rm)
    }
    expect(validations).toHaveLength(0) // nothing until the events are done
    flush()

    expect(validations).toHaveLength(50)
    expect(redraws).toHaveLength(1)
    expect(nodes.every(n => n.valid)).toBe(true)
  })

  it('ignores other node types', () => {
    const rm = { id: 'rm1', type: 's2-rm', rmConfig: 'cfg1', valid: false }
    const { RED, flush, redraws } = fakeRmEditor([rm])

    RED.events.emit('nodes:remove', { id: 'ws1', type: 's2-websocket', rmConfig: 'cfg1' })
    flush()

    expect(rm.valid).toBe(false)
    expect(redraws).toHaveLength(0)
  })
})

describe('s2-common - versionAtLeast', () => {
  const { versionAtLeast } = loadS2Common()

  it('compares release versions part by part, as numbers', () => {
    expect(versionAtLeast('0.10.0', '0.9.7')).toBe(true)
    expect(versionAtLeast('0.9.7', '0.9.7')).toBe(true)
    expect(versionAtLeast('0.9.6', '0.9.7')).toBe(false)
  })

  it('treats a node without a version as older than any release', () => {
    expect(versionAtLeast(undefined, '0.9.7')).toBe(false)
    expect(versionAtLeast('next', '0.9.7')).toBe(false)
  })
})

describe('s2-common - validationGate', () => {
  type Done = (result: { valid: boolean, errors?: string[] }) => void
  interface Gate { schedule: () => void, pass: () => void }

  // The dialog's Update button and error box, as far as the gate touches them.
  function setup () {
    const ok = { disabled: false, prop (_name: string, value: boolean) { this.disabled = value; return this }, toggleClass () { return this }, addClass () { return this } }
    const err = { shown: false, lines: [] as string[], hide () { this.shown = false }, show () { this.shown = true }, empty () { this.lines = [] } }
    const $ = () => ({ text: (line: string) => ({ appendTo: (box: typeof err) => box.lines.push(line) }) })
    const window: Record<string, unknown> = {}
    runInNewContext(readFileSync(join(__dirname, '../../resources/s2-common.js'), 'utf8'), { window, $, setTimeout, clearTimeout })
    const checks: Done[] = []
    const common = window.__s2Common as { validationGate: (ok: unknown, err: unknown, check: (done: Done) => void) => Gate }
    const gate = common.validationGate(ok, err, done => checks.push(done))
    return { ok, err, checks, gate }
  }

  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  it('keeps Update disabled until the check passes, and shows its errors', () => {
    const { ok, err, checks, gate } = setup()
    gate.schedule()
    expect(ok.disabled).toBe(true)
    jest.advanceTimersByTime(400)
    checks[0]({ valid: false, errors: ['bad'] })
    expect(ok.disabled).toBe(true)
    expect(err).toMatchObject({ shown: true, lines: ['bad'] })
    gate.schedule()
    jest.advanceTimersByTime(400)
    checks[1]({ valid: true })
    expect(ok.disabled).toBe(false)
    expect(err.shown).toBe(false)
  })

  it('hides the error box for a failed check that names no errors', () => {
    const { ok, err, checks, gate } = setup()
    gate.schedule()
    jest.advanceTimersByTime(400)
    checks[0]({ valid: false, errors: ['bad'] })
    gate.schedule()
    jest.advanceTimersByTime(400)
    checks[1]({ valid: false, errors: [] })
    expect(ok.disabled).toBe(true)
    expect(err.shown).toBe(false)
  })

  it.each([
    ['a newer check', (gate: Gate) => { gate.schedule(); jest.advanceTimersByTime(400) }],
    ['pass()', (gate: Gate) => gate.pass()]
  ])('ignores a late answer once %s overtook it', (_name, overtake) => {
    const { ok, checks, gate } = setup()
    gate.schedule()
    jest.advanceTimersByTime(400)
    overtake(gate)
    checks[1]?.({ valid: true })
    checks[0]({ valid: false, errors: ['stale'] })
    expect(ok.disabled).toBe(false)
  })
})
