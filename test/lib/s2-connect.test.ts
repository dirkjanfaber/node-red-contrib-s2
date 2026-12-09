/**
 * S2 Connect against a mock CEM: a real HTTPS and WSS server with a self-signed certificate,
 * reached by IP address as a CEM in the LAN would be.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import https from 'https'
import { execFileSync } from 'child_process'
import { AddressInfo } from 'net'
import { createHmac, X509Certificate } from 'crypto'
import { WebSocketServer } from 'ws'
import { pair, initiateSession, NotPairedError, Pairing } from '../../src/lib/s2-connect/client'
import { PairingStore } from '../../src/lib/s2-connect/store'
import * as httpsClient from '../../src/lib/s2-connect/https'
import { requestJson } from '../../src/lib/s2-connect/https'
import { registerPairingApi, S2ConnectSessions } from '../../src/lib/s2-connect/node-red'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'

jest.setTimeout(15000)

const RM = { id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', brand: 'Victron', type: 'RM', modelName: 'Node-RED', role: 'RM' as const }
const CEM_NODE = { id: '6fa459ea-ee8a-3ca4-894e-db77e160355e', brand: 'Mock', type: 'CEM', modelName: 'CEM', role: 'CEM' as const }

let dir: string

function makeCertificate (name: string): { key: string, cert: string } {
  // A self-signed leaf that is no CA and names only localhost, as resflex-open-s2-hems-connector makes.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.pem`), '-days', '2', '-subj', '/CN=mock-cem',
    '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' })
  return { key: fs.readFileSync(path.join(dir, `${name}.key`), 'utf8'), cert: fs.readFileSync(path.join(dir, `${name}.pem`), 'utf8') }
}

function makeSignedCertificate (): { key: string, cert: string, ca: string } {
  // A leaf signed by a self-signed CA, as S2 Connect describes for a CEM in the LAN.
  const file = (name: string): string => path.join(dir, name)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', file('ca.key'), '-out', file('ca.pem'), '-days', '2', '-subj', '/CN=mock-cem-ca'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', file('leaf.key'), '-out', file('leaf.csr'), '-subj', '/CN=mock-cem'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'),
    '-CAcreateserial', '-out', file('leaf.pem'), '-days', '2'], { stdio: 'ignore' })
  return { key: fs.readFileSync(file('leaf.key'), 'utf8'), cert: fs.readFileSync(file('leaf.pem'), 'utf8'), ca: fs.readFileSync(file('ca.pem'), 'utf8') }
}

let certificate: { key: string, cert: string }
let otherCertificate: { key: string, cert: string }
let signedCertificate: { key: string, cert: string, ca: string }
let siblingCertificate: { key: string, cert: string }

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's2-connect-'))
  certificate = makeCertificate('cem')
  otherCertificate = makeCertificate('other')
  signedCertificate = makeSignedCertificate()
  // Another leaf from the same CA
  const file = (name: string): string => path.join(dir, name)
  execFileSync('openssl', ['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', file('sibling.key'), '-out', file('sibling.csr'), '-subj', '/CN=mock-cem-2'], { stdio: 'ignore' })
  execFileSync('openssl', ['x509', '-req', '-in', file('sibling.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'),
    '-CAcreateserial', '-out', file('sibling.pem'), '-days', '2'], { stdio: 'ignore' })
  siblingCertificate = { key: fs.readFileSync(file('sibling.key'), 'utf8'), cert: fs.readFileSync(file('sibling.pem'), 'utf8') + signedCertificate.ca }
})

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

interface MockCemOptions {
  token?: string
  /** requestPairing answer instead of the offer, e.g. the CEM has no valid pairing token. */
  refusePairing?: { status: number, body: unknown }
  /** Let the pairing attempt expire before requestConnectionDetails. */
  expireAttempt?: boolean
  /** initiateSession answers without a new access token. */
  noNewToken?: boolean
  /** The certificate the server switches to after answering the first request. */
  switchCertificate?: { key: string, cert: string }
  certificate?: { key: string, cert: string }
  deployment?: 'LAN' | 'WAN'
}

interface MockCem {
  pairingUrl: string
  calls: string[]
  bodies: Record<string, unknown>
  finalized: unknown[]
  accessToken: string
  websocketAuthorization: string[]
  close: () => Promise<void>
}

function startCem ({ token = 'ABC123', refusePairing, expireAttempt, noNewToken, switchCertificate, certificate: cert = certificate, deployment = 'LAN' }: MockCemOptions = {}): Promise<MockCem> {
  const binding = deployment === 'LAN' ? Buffer.from(new X509Certificate(cert.cert).fingerprint256.replace(/:/g, ''), 'hex') : Buffer.from('127.0.0.1')
  const respond = (challenge: string): string => createHmac('sha256', Buffer.from(challenge, 'base64'))
    .update(Buffer.concat([Buffer.from(token), binding])).digest('base64')
  const serverHmacChallenge = Buffer.alloc(32, 7).toString('base64')
  const attemptId = 'a'.repeat(32)
  let pendingToken = ''
  let websocketToken = ''
  let tokens = 0

  const server = https.createServer(cert)
  const wss = new WebSocketServer({ server, path: '/ws' })
  const cem: MockCem = {
    pairingUrl: '',
    calls: [],
    bodies: {},
    finalized: [],
    accessToken: '',
    websocketAuthorization: [],
    close: () => new Promise((resolve) => {
      wss.clients.forEach((c) => c.terminate())
      wss.close()
      server.close(() => resolve())
    })
  }
  wss.on('connection', (_ws, req) => cem.websocketAuthorization.push(req.headers.authorization || ''))

  server.on('request', (req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      cem.calls.push(req.url || '')
      const body = raw ? JSON.parse(raw) : undefined
      cem.bodies[req.url || ''] = body
      const bearer = (req.headers.authorization || '').replace('Bearer ', '')
      const send = (status: number, json?: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(json === undefined ? undefined : JSON.stringify(json))
      }
      switch (req.url) {
        case '/pairing/':
        case '/connection':
          if (switchCertificate) server.setSecureContext(switchCertificate)
          return send(200, ['v1'])
        case '/pairing/v1/requestPairing':
          if (refusePairing) return send(refusePairing.status, refusePairing.body)
          return send(200, {
            pairingAttemptId: attemptId,
            serverNodeDescription: CEM_NODE,
            serverEndpointDescription: { deployment },
            selectedHmacHashingAlgorithm: 'SHA256',
            clientHmacChallengeResponse: respond(body.clientHmacChallenge),
            serverHmacChallenge
          })
        case '/pairing/v1/requestConnectionDetails':
          if (expireAttempt || bearer !== attemptId) return send(401)
          if (body.serverHmacChallengeResponse !== respond(serverHmacChallenge)) return send(403)
          cem.accessToken = `access-${++tokens}`
          return send(200, { initiateSessionUrl: `${cem.pairingUrl.replace('/pairing/', '/connection')}`, accessToken: cem.accessToken })
        case '/pairing/v1/finalizePairing':
          cem.finalized.push(body.success)
          return send(204)
        case '/connection/v1/initiateSession':
          if (bearer !== cem.accessToken || body.serverNodeId !== CEM_NODE.id) return send(401)
          pendingToken = `access-${++tokens}`
          return send(200, { selectedCommunicationProtocol: 'WebSocket', selectedS2MessageVersion: '0.0.2-beta', accessToken: noNewToken ? undefined : pendingToken })
        case '/connection/v1/confirmAccessToken':
          if (bearer !== pendingToken) return send(401)
          cem.accessToken = pendingToken
          websocketToken = `ws-${tokens}`
          return send(200, { communicationProtocol: 'WebSocket', websocketUrl: cem.pairingUrl.replace('https', 'wss').replace('/pairing/', '/ws'), websocketToken })
        default:
          return send(404)
      }
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      cem.pairingUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}/pairing/`
      resolve(cem)
    })
  })
}

describe('pair', () => {
  let cem: MockCem
  afterEach(() => cem.close())

  it('pairs with the pairing code, pins the self-signed certificate and finalizes', async () => {
    cem = await startCem()
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    expect(pairing).toEqual({
      pairingUrl: cem.pairingUrl,
      server: CEM_NODE,
      connectionUrl: cem.pairingUrl.replace('/pairing/', '/connection'),
      accessTokens: ['access-1'],
      ca: new X509Certificate(certificate.cert).toString()
    })
    expect(cem.finalized).toEqual([true])
  })

  it.each([
    ['a wrong pairing code', {}, 'WRONG1', /Wrong pairing code/, [false]],
    ['an expired pairing attempt', { expireAttempt: true }, 'ABC123', /pairing attempt expired/, [false]],
    ['a WAN CEM with a self-signed certificate', { deployment: 'WAN' as const }, 'ABC123', /needs a certificate from a public CA/, [false]],
    ['a CEM without a valid pairing token', { refusePairing: { status: 400, body: { errorMessage: 'NoValidPairingTokenOnPairingServer' } } }, 'ABC123', /refused to pair \(HTTP 400: NoValidPairingTokenOnPairingServer\)/, []],
    ['a malformed pairing code', {}, 'AB C', /letters and digits/, []]
  ])('fails on %s', async (_case, options: MockCemOptions, code, error, finalized) => {
    cem = await startCem(options)
    await expect(pair(cem.pairingUrl, code, RM)).rejects.toThrow(error)
    expect(cem.finalized).toEqual(finalized)
  })

  it('refuses to pin a CA when the certificate fails for another reason than being self-signed', async () => {
    // Such as a public certificate that names another host: pinning its public CA would trust every certificate it issues
    cem = await startCem()
    const real = httpsClient.requestJson
    const spy = jest.spyOn(httpsClient, 'requestJson').mockImplementation(async (...args) => ({ ...(await real(...args)), authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' }))
    try {
      await expect(pair(cem.pairingUrl, 'ABC123', RM)).rejects.toThrow("The CEM's certificate is not valid for 127.0.0.1 (ERR_TLS_CERT_ALTNAME_INVALID)")
    } finally {
      spy.mockRestore()
    }
    expect(cem.calls).toEqual(['/pairing/'])
  })

  it('sends nothing to a server with another certificate than the one that answered first', async () => {
    cem = await startCem({ switchCertificate: otherCertificate })
    await expect(pair(cem.pairingUrl, 'ABC123', RM)).rejects.toThrow('The CEM changed its certificate during pairing')
    expect(cem.calls).toEqual(['/pairing/'])
  })

  it('sends nothing to a server with another certificate from the same CA', async () => {
    cem = await startCem({ certificate: { key: signedCertificate.key, cert: signedCertificate.cert + signedCertificate.ca }, switchCertificate: siblingCertificate })
    await expect(pair(cem.pairingUrl, 'ABC123', RM)).rejects.toThrow('The CEM changed its certificate during pairing')
    expect(cem.calls).toEqual(['/pairing/'])
  })

  it('sends the node ID alias of a pairing code with a dash', async () => {
    cem = await startCem()
    await pair(cem.pairingUrl, 'A0-ABC123', RM)
    expect(cem.bodies['/pairing/v1/requestPairing']).toMatchObject({ nodeIdAlias: 'A0', clientNodeDescription: RM, supportedS2MessageVersions: ['0.0.2-beta'] })
  })
})

describe('requestJson', () => {
  it('fails when the server closes the connection before its answer is complete', async () => {
    const server = https.createServer(certificate, (req, res) => {
      res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'application/json' })
      res.write('{"a":', () => req.socket.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      await expect(requestJson('GET', `https://127.0.0.1:${(server.address() as AddressInfo).port}/`, 'first-use'))
        .rejects.toThrow(/closed the connection/)
    } finally {
      server.close()
    }
  })
})

describe('initiateSession', () => {
  let cem: MockCem
  afterEach(() => cem.close())

  it('replaces the access token, saving the new one before it confirms it', async () => {
    cem = await startCem()
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    const saved: string[][] = []
    const details = await initiateSession(pairing, RM.id, ['WebSocket'], (p) => saved.push(p.accessTokens))
    expect(saved).toEqual([['access-2', 'access-1'], ['access-2']])
    expect(details).toEqual({ communicationProtocol: 'WebSocket', websocketUrl: expect.stringMatching(/^wss:/), websocketToken: 'ws-2' })
  })

  it('tries the older access token when the CEM never activated the newer one', async () => {
    cem = await startCem()
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    const saved: string[][] = []
    await initiateSession({ ...pairing, accessTokens: ['never-confirmed', ...pairing.accessTokens] }, RM.id, ['WebSocket'], (p) => saved.push(p.accessTokens))
    expect(saved[1]).toEqual(['access-2'])
  })

  it('keeps only the token the CEM accepted and the new one while confirming', async () => {
    cem = await startCem()
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    const saved: string[][] = []
    await initiateSession({ ...pairing, accessTokens: ['old-1', 'old-2', ...pairing.accessTokens] }, RM.id, ['WebSocket'], (p) => saved.push(p.accessTokens))
    expect(saved[0]).toEqual(['access-2', 'access-1'])
  })

  it('reports NotPairedError when the CEM accepts no access token', async () => {
    cem = await startCem()
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    await expect(initiateSession({ ...pairing, accessTokens: ['unknown'] }, RM.id, ['WebSocket'], () => {})).rejects.toBeInstanceOf(NotPairedError)
  })

  it('saves no access token when the CEM sends none', async () => {
    cem = await startCem({ noNewToken: true })
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    const save = jest.fn()
    await expect(initiateSession(pairing, RM.id, ['WebSocket'], save)).rejects.toThrow('The CEM sent no new access token')
    expect(save).not.toHaveBeenCalled()
  })

  it('pins the CA of a CEM that sends it with its certificate', async () => {
    cem = await startCem({ certificate: { key: signedCertificate.key, cert: signedCertificate.cert + signedCertificate.ca } })
    const pairing = await pair(cem.pairingUrl, 'ABC123', RM)
    expect(pairing.ca).toBe(new X509Certificate(signedCertificate.ca).toString())
    await expect(initiateSession(pairing, RM.id, ['WebSocket'], () => {})).resolves.toMatchObject({ websocketToken: 'ws-2' })
  })

  it('refuses to pair a CEM that leaves out the CA of its certificate', async () => {
    cem = await startCem({ certificate: { key: signedCertificate.key, cert: signedCertificate.cert } })
    await expect(pair(cem.pairingUrl, 'ABC123', RM)).rejects.toThrow(/did not send the CA/)
    // Refused before the pairing request, so there is no attempt to finalize
    expect(cem.calls).toEqual(['/pairing/'])
  })

  it('refuses a CEM whose certificate is not the pinned one', async () => {
    cem = await startCem({ certificate: otherCertificate })
    const pairing: Pairing = {
      pairingUrl: cem.pairingUrl,
      server: CEM_NODE,
      connectionUrl: cem.pairingUrl.replace('/pairing/', '/connection'),
      accessTokens: ['access-1'],
      ca: certificate.cert
    }
    await expect(initiateSession(pairing, RM.id, ['WebSocket'], () => {})).rejects.toThrow(/self[- ]signed/)
    expect(cem.calls).toEqual([])
  })
})

describe('PairingStore', () => {
  afterEach(() => jest.restoreAllMocks())

  it('keeps writing when the system writes only part of the pairing', () => {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 's2-store-'))
    const pairing = { pairingUrl: 'https://cem/', accessTokens: ['token'] } as unknown as Pairing
    // A short write, as at a disk-space or file-size limit
    jest.spyOn(fs, 'writeSync').mockImplementationOnce((fd: number, data: unknown) => fs.writeSync(fd, String(data).slice(0, 10)))
    try {
      new PairingStore(storeDir).save(RM.id, pairing)
      expect(new PairingStore(storeDir).load(RM.id)).toEqual(pairing)
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true })
    }
  })
})

describe('pairing from the editor, then a WebSocket session', () => {
  let cem: MockCem
  afterEach(() => cem.close())

  function stubRED () {
    const routes: Record<string, (req: unknown, res: unknown) => void> = {}
    return {
      routes,
      settings: { userDir: dir },
      httpAdmin: {
        get: (route: string, _auth: unknown, handler: (req: unknown, res: unknown) => void) => { routes[`GET ${route}`] = handler },
        post: (route: string, _auth: unknown, handler: (req: unknown, res: unknown) => void) => { routes[`POST ${route}`] = handler }
      },
      auth: { needsPermission: () => () => {} }
    }
  }

  function call (handler: (req: unknown, res: unknown) => void, req: unknown): Promise<{ status: number, body: Record<string, unknown> }> {
    return new Promise((resolve) => {
      let status = 200
      const res = {
        status: (code: number) => { status = code; return res },
        json: (body: Record<string, unknown>) => resolve({ status, body })
      }
      handler(req, res)
    })
  }

  it('pairs, survives a new store, and opens the WebSocket with the one-time token over the pinned certificate', async () => {
    cem = await startCem()
    const RED = stubRED()
    registerPairingApi(RED as never)

    const sessions = new S2ConnectSessions(RED as never, RM.id, cem.pairingUrl)
    const transport = new S2WebSocketTransport({ url: cem.pairingUrl, resolveConnection: sessions.resolveConnection })
    const statuses: string[] = []
    sessions.connectWhenPaired(transport, (status) => statuses.push(status.text || ''))
    expect(statuses).toEqual(['not paired'])

    const opened = new Promise<void>((resolve) => transport.once('open', resolve))
    const paired = await call(RED.routes['POST /s2/s2-connect/pair'], { body: { pairingUrl: cem.pairingUrl, pairingCode: 'ABC123', rm: { id: RM.id, brand: 'Victron' } } })
    expect(paired).toEqual({ status: 200, body: { pairingUrl: cem.pairingUrl, server: CEM_NODE } })
    await opened
    expect(statuses).toEqual(['not paired', 'pairing...', 'paired, connecting...'])
    expect(cem.websocketAuthorization).toEqual(['Bearer ws-2'])

    transport.disconnect()
    sessions.stop()
    expect(new PairingStore(path.join(dir, '.s2')).load(RM.id)?.accessTokens).toEqual(['access-2'])
    const shown = await call(RED.routes['GET /s2/s2-connect/pairing/:resourceId'], { params: { resourceId: RM.id } })
    expect(shown.body).toEqual({ pairingUrl: cem.pairingUrl, server: CEM_NODE })
  })

  it('forgets a pairing the CEM no longer accepts', async () => {
    cem = await startCem()
    const RED = stubRED()
    const store = new PairingStore(path.join(dir, '.s2'))
    const resourceId = '0e8a1a8e-6a3c-4b6f-9c55-7d2a0f3b9e11'
    store.save(resourceId, { ...(await pair(cem.pairingUrl, 'ABC123', RM)), accessTokens: ['unknown'] })
    const sessions = new S2ConnectSessions(RED as never, resourceId, cem.pairingUrl)

    await expect(sessions.resolveConnection()).rejects.toBeInstanceOf(NotPairedError)
    expect(store.load(resourceId)).toBeUndefined()
  })

  it('shows that session setup failed, as no WebSocket close reports it', async () => {
    cem = await startCem()
    const RED = stubRED()
    const resourceId = '5c3e7f10-2b4a-4d8e-9f61-3a7b8c9d0e12'
    new PairingStore(path.join(dir, '.s2')).save(resourceId, await pair(cem.pairingUrl, 'ABC123', RM))
    await cem.close()
    const sessions = new S2ConnectSessions(RED as never, resourceId, cem.pairingUrl)
    const transport = new S2WebSocketTransport({ url: cem.pairingUrl, reconnectInterval: 60000, resolveConnection: sessions.resolveConnection })
    const statuses: string[] = []
    const failed = new Promise<void>((resolve) => transport.once('error', () => resolve()))
    sessions.connectWhenPaired(transport, (status) => statuses.push(status.text || ''))
    await failed
    transport.disconnect()
    sessions.stop()
    expect(statuses).toEqual(['session setup failed, retrying'])
  })

  it('tells a waiting node that the pairing is for another pairing URL', async () => {
    cem = await startCem()
    const RED = stubRED()
    registerPairingApi(RED as never)
    const resourceId = '7d4f8a21-3c5b-4e9f-a072-4b8c9d0e1f23'
    const sessions = new S2ConnectSessions(RED as never, resourceId, 'https://127.0.0.1:1/other/')
    const transport = new S2WebSocketTransport({ url: 'https://127.0.0.1:1/other/', resolveConnection: sessions.resolveConnection })
    const statuses: string[] = []
    sessions.connectWhenPaired(transport, (status) => statuses.push(status.text || ''))

    const paired = await call(RED.routes['POST /s2/s2-connect/pair'], { body: { pairingUrl: cem.pairingUrl, pairingCode: 'ABC123', rm: { id: resourceId } } })
    expect(paired.status).toBe(200)
    transport.disconnect()
    sessions.stop()
    expect(statuses).toEqual(['not paired', 'pairing...', 'paired with another pairing URL: deploy'])
  })

  it('refuses to pair a resource ID that is no UUID', async () => {
    cem = await startCem()
    const RED = stubRED()
    registerPairingApi(RED as never)
    const result = await call(RED.routes['POST /s2/s2-connect/pair'], { body: { pairingUrl: cem.pairingUrl, pairingCode: 'ABC123', rm: { id: '../evil' } } })
    expect(result).toEqual({ status: 400, body: { error: expect.stringMatching(/UUID/) } })
    expect(cem.calls).toEqual([])
  })
})
