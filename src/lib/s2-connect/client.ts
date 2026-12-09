import { createHmac, randomBytes, timingSafeEqual } from 'crypto'
import { requestJson, JsonResponse, Trust } from './https'
import { S2_MESSAGE_VERSION } from '../s2/messages'

/**
 * The RM side of S2 Connect 1.0 (https://docs.s2standard.org/s2-connect/1.0.0/), OpenAPI files
 * in https://github.com/flexiblepower/s2-connect: an RM in the LAN pairs with a CEM using the
 * CEM's pairing code, then initiates each session over HTTPS. The communication protocol the
 * session then uses, such as WebSocket, is up to the caller.
 */

const API_VERSION = 'v1'
// S2 Connect 1.0: a pairing attempt fails 15 s after the server issued its pairingAttemptId.
const PAIRING_ATTEMPT_MS = 15000
// The only reasons a certificate may fail the public CAs and still be pinned: it comes from the
// CEM's own CA. Any other reason, such as a public certificate that names another host or has
// expired, would pin a public CA, which vouches for every certificate it issues.
const SELF_SIGNED = ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN']

export interface NodeDescription {
  id: string
  brand: string
  type: string
  modelName: string
  userDefinedName?: string
  role: 'CEM' | 'RM'
}

/** What an RM keeps of its pairing with a CEM. */
export interface Pairing {
  pairingUrl: string
  server: NodeDescription
  /** Base URL of the CEM's session initiation API. */
  connectionUrl: string
  /** Newest first. Holds more than one only while the CEM has yet to confirm the newest. */
  accessTokens: string[]
  /** CA pinned at pairing, for a CEM with a self-signed certificate. */
  ca?: string
}

/** The CEM no longer accepts this pairing, so the RM must pair again. */
export class NotPairedError extends Error {}

interface ErrorBody {
  errorMessage?: string
  additionalInfo?: string
}

function reason (res: JsonResponse): string {
  const { errorMessage, additionalInfo } = (res.body || {}) as ErrorBody
  return [`HTTP ${res.status}`, errorMessage, additionalInfo].filter(Boolean).join(': ')
}

function versionedUrl (baseUrl: string, versions: JsonResponse): string {
  if (versions.status !== 200 || !Array.isArray(versions.body) || !versions.body.includes(API_VERSION)) {
    throw new Error(`${baseUrl} does not offer S2 Connect ${API_VERSION} (${reason(versions)})`)
  }
  return baseUrl.replace(/\/?$/, `/${API_VERSION}/`)
}

/**
 * Pairs the RM `client` with the CEM at pairingUrl, using the pairing code the CEM shows:
 * its pairing token, optionally preceded by the CEM's node ID alias and a dash.
 */
export async function pair (pairingUrl: string, pairingCode: string, client: NodeDescription): Promise<Pairing> {
  const code = /^(?:([0-9a-zA-Z]+)-)?([0-9a-zA-Z]{4,})$/.exec(pairingCode.trim())
  if (!code) throw new Error('A pairing code has letters and digits only, such as ABC123 or A0-ABC123')
  const [, nodeIdAlias, token] = code

  const versions = await requestJson('GET', pairingUrl, 'first-use')
  const api = versionedUrl(pairingUrl, versions)
  if (!versions.authorized && !versions.rootPem) throw new Error('The CEM did not send the CA of its certificate, so it cannot be pinned')
  if (!versions.authorized && !SELF_SIGNED.includes(versions.authorizationError ?? '')) {
    throw new Error(`The CEM's certificate is not valid for ${new URL(pairingUrl).hostname} (${versions.authorizationError}): use a pairing URL with the name the certificate gives`)
  }
  // Every later request only to the server that answered this first one
  const trust: Trust = { ca: versions.authorized ? undefined : versions.rootPem, fingerprint: versions.fingerprint }
  function post (operation: string, body: unknown, bearer?: string): Promise<JsonResponse> {
    return requestJson('POST', api + operation, trust, { body, bearer }).catch((err: NodeJS.ErrnoException) => {
      // Whether the pinned CA or the fingerprint check refused it, OpenSSL's message would confuse
      throw /CERT|SELF_SIGNED/.test(err.code ?? '') ? new Error('The CEM changed its certificate during pairing') : err
    })
  }

  const clientHmacChallenge = randomBytes(32).toString('base64')
  const offer = await post('requestPairing', {
    clientNodeDescription: client,
    clientEndpointDescription: { name: 'Node-RED', deployment: 'LAN' },
    nodeIdAlias,
    supportedCommunicationProtocols: ['WebSocket'],
    supportedS2MessageVersions: [S2_MESSAGE_VERSION],
    supportedHmacHashingAlgorithms: ['SHA256'],
    clientHmacChallenge
  })
  if (offer.status !== 200) throw new Error(`The CEM refused to pair (${reason(offer)})`)
  const deadline = Date.now() + PAIRING_ATTEMPT_MS
  const { pairingAttemptId, serverNodeDescription, serverEndpointDescription, selectedHmacHashingAlgorithm, clientHmacChallengeResponse, serverHmacChallenge } = offer.body as {
    pairingAttemptId: string
    serverNodeDescription: NodeDescription
    serverEndpointDescription?: { deployment?: 'LAN' | 'WAN' }
    selectedHmacHashingAlgorithm: string
    clientHmacChallengeResponse: string
    serverHmacChallenge: string
  }

  // The responses bind the pairing token to the connection: a LAN CEM's certificate, a WAN
  // CEM's domain name. Only a LAN CEM may have a certificate no public CA vouches for.
  const deployment = serverEndpointDescription?.deployment ?? (versions.authorized ? 'WAN' : 'LAN')
  const binding = deployment === 'LAN' ? versions.fingerprint : Buffer.from(new URL(pairingUrl).hostname)
  const respond = (challenge: string): Buffer =>
    createHmac('sha256', Buffer.from(challenge, 'base64')).update(Buffer.concat([Buffer.from(token), binding])).digest()

  try {
    const expected = respond(clientHmacChallenge)
    const received = Buffer.from(String(clientHmacChallengeResponse), 'base64')
    if (serverNodeDescription?.role !== 'CEM') throw new Error('The node at this pairing URL is not a CEM')
    if (typeof serverHmacChallenge !== 'string') throw new Error('The CEM sent an incomplete pairing offer')
    if (selectedHmacHashingAlgorithm !== 'SHA256') throw new Error(`The CEM selected ${selectedHmacHashingAlgorithm}, which this RM did not offer`)
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error('Wrong pairing code')
    if (deployment === 'WAN' && !versions.authorized) throw new Error('A CEM in the WAN needs a certificate from a public CA')

    const details = await post('requestConnectionDetails', { serverHmacChallengeResponse: respond(serverHmacChallenge).toString('base64') }, pairingAttemptId)
    if (details.status === 401 || Date.now() > deadline) throw new Error('The pairing attempt expired, try again')
    if (details.status !== 200) throw new Error(`The CEM refused the pairing (${reason(details)})`)
    const { initiateSessionUrl, accessToken } = details.body as Record<string, unknown>
    if (typeof initiateSessionUrl !== 'string' || typeof accessToken !== 'string' || !accessToken) {
      throw new Error('The CEM sent no session initiation URL or access token')
    }
    const finalized = await post('finalizePairing', { success: true }, pairingAttemptId)
    if (finalized.status !== 204) throw new Error(`The CEM did not finalize the pairing (${reason(finalized)})`)
    return {
      pairingUrl,
      server: serverNodeDescription,
      connectionUrl: initiateSessionUrl,
      accessTokens: [accessToken],
      ca: versions.authorized ? undefined : versions.rootPem
    }
  } catch (err) {
    // Tells the CEM, if it still listens; the reason to report is err.
    await post('finalizePairing', { success: false }, pairingAttemptId).catch(() => {})
    throw err
  }
}

/**
 * Initiates a session with the paired CEM. Returns the details for its communication channel,
 * e.g. { communicationProtocol: 'WebSocket', websocketUrl, websocketToken }. Each session
 * replaces the pairing's single-use access token: save() must have stored the pairing before
 * it returns, or throw.
 */
export async function initiateSession (pairing: Pairing, clientNodeId: string, protocols: string[], save: (pairing: Pairing) => void): Promise<Record<string, unknown>> {
  const trust: Trust = { ca: pairing.ca }
  const api = versionedUrl(pairing.connectionUrl, await requestJson('GET', pairing.connectionUrl, trust))
  for (const accessToken of pairing.accessTokens) {
    const offer = await requestJson('POST', api + 'initiateSession', trust, {
      bearer: accessToken,
      body: {
        clientNodeId,
        serverNodeId: pairing.server.id,
        supportedS2MessageVersions: [S2_MESSAGE_VERSION],
        supportedCommunicationProtocols: protocols
      }
    })
    // 401: the CEM may have activated another of the tokens kept.
    if (offer.status === 401) continue
    if ((offer.body as ErrorBody | undefined)?.errorMessage === 'NoLongerPaired') break
    if (offer.status !== 200) throw new Error(`The CEM refused the session (${reason(offer)})`)
    const { accessToken: newToken, selectedS2MessageVersion, selectedCommunicationProtocol } = offer.body as Record<string, string>
    if (typeof newToken !== 'string' || !newToken) throw new Error('The CEM sent no new access token')
    if (selectedS2MessageVersion !== S2_MESSAGE_VERSION || !protocols.includes(selectedCommunicationProtocol)) {
      throw new Error(`The CEM selected ${selectedCommunicationProtocol} with S2 ${selectedS2MessageVersion}, which this RM did not offer`)
    }
    save({ ...pairing, accessTokens: [newToken, accessToken] })
    const confirmed = await requestJson('POST', api + 'confirmAccessToken', trust, { bearer: newToken })
    if (confirmed.status !== 200) throw new Error(`The CEM did not confirm the new access token (${reason(confirmed)})`)
    save({ ...pairing, accessTokens: [newToken] })
    return confirmed.body as Record<string, unknown>
  }
  throw new NotPairedError('The CEM no longer accepts this pairing - pair again')
}
