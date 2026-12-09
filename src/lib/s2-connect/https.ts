import https from 'https'
import { createHash, X509Certificate } from 'crypto'
import { checkServerIdentity } from 'tls'
import type { ConnectionOptions, DetailedPeerCertificate, PeerCertificate, TLSSocket } from 'tls'

const REQUEST_TIMEOUT_MS = 10000

/**
 * Which server certificate to accept: any, while pairing has yet to prove who the server is, or
 * one from the CA pinned at pairing. Without a pinned CA, the public CAs. With a fingerprint, only
 * that certificate: the one pairing saw first.
 */
export type Trust = 'first-use' | { ca?: string, fingerprint?: Buffer }

export function tlsOptions (trust: Trust): ConnectionOptions {
  if (trust === 'first-use') return { rejectUnauthorized: false }
  const { ca, fingerprint } = trust
  // Deviates from S2 Connect, which also checks the host name: a LAN CEM can be reached by an
  // address its certificate does not name, as with resflex-open-s2-hems-connector, whose
  // certificate names only localhost. The CA pinned for this one pairing authenticates it.
  const checkName = ca ? () => undefined : checkServerIdentity
  if (!fingerprint) return ca ? { ca, checkServerIdentity: checkName } : {}
  return {
    ...(ca && { ca }),
    // Checked in the TLS handshake, so a request is never sent to another server
    checkServerIdentity: (host: string, cert: PeerCertificate) => cert.raw && createHash('sha256').update(cert.raw).digest().equals(fingerprint)
      ? checkName(host, cert)
      : new Error('The CEM changed its certificate during pairing')
  }
}

export interface JsonResponse {
  status: number
  body: unknown
  /** SHA-256 of the server's own (leaf) certificate. */
  fingerprint: Buffer
  /** Whether the certificate chains to a public CA and names the host. */
  authorized: boolean
  /** Why not, such as DEPTH_ZERO_SELF_SIGNED_CERT. */
  authorizationError?: string
  /** The self-signed root the server presented: its CA, or the certificate itself. Absent when
   * the server left out its CA, which then can't be pinned. */
  rootPem?: string
}

function rootOf (cert: DetailedPeerCertificate): DetailedPeerCertificate | undefined {
  while (cert.issuerCertificate !== cert) {
    if (!cert.issuerCertificate) return undefined
    cert = cert.issuerCertificate
  }
  return cert
}

export function requestJson (method: 'GET' | 'POST', url: string, trust: Trust, { body, bearer }: { body?: unknown, bearer?: string } = {}): Promise<JsonResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  return new Promise((resolve, reject) => {
    // agent: false gives every request its own TLS connection, so each response shows the certificate.
    const req = https.request(url, { method, headers, agent: false, timeout: REQUEST_TIMEOUT_MS, ...tlsOptions(trust) }, (res) => {
      const socket = res.socket as TLSSocket
      const cert = socket.getPeerCertificate(true)
      const root = rootOf(cert)
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      // A connection lost mid-response ends neither in 'end' nor in a request 'error' or 'timeout'.
      res.on('close', () => {
        if (!res.complete) reject(new Error(`${url} closed the connection before its answer was complete`))
      })
      res.on('end', () => {
        let parsed: unknown
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString())
        } catch {
          parsed = undefined
        }
        // Outside the executor, so a certificate that can't be read must reject here, or it
        // would be an uncaught exception.
        try {
          resolve({
            status: res.statusCode || 0,
            body: parsed,
            fingerprint: createHash('sha256').update(cert.raw).digest(),
            authorized: socket.authorized,
            authorizationError: socket.authorizationError && String(socket.authorizationError),
            rootPem: root && new X509Certificate(root.raw).toString()
          })
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`${url} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`)))
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
