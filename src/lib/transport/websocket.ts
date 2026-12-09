import { EventEmitter } from 'events'
import type WebSocket from 'ws'

// Loaded on first connect rather than at module level, so registering the S2 nodes at Node-RED
// startup doesn't load ws for the (many) installs whose flows have no S2 nodes.
function loadWebSocket (): typeof WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('ws')
}

export interface S2WebSocketTransportOptions {
  url: string
  reconnectInterval?: number
  maxReconnectInterval?: number
  headers?: Record<string, string>
  /** Called before every connection attempt, instead of using url and headers, for a URL and
   * credentials that are valid for one connection only (S2 Connect). */
  resolveConnection?: () => Promise<S2WebSocketConnection>
}

export interface S2WebSocketConnection {
  url: string
  options: WebSocket.ClientOptions
}

/**
 * S2WebSocketTransport manages a single outbound WebSocket connection
 * from an RM to a CEM. It is a thin EventEmitter wrapper around `ws`
 * with automatic reconnection, exponential backoff, and heartbeat.
 *
 * Events:
 *   'open'    - WS connection established
 *   'message' - raw string received from CEM, arg: string
 *   'close'   - connection closed
 *   'error'   - error occurred, arg: Error
 *
 * @example
 * const transport = new S2WebSocketTransport({ url: 'wss://cem.local/s2/{resourceId}' })
 * transport.on('open', () => { transport.send(JSON.stringify(handshake)) })
 * transport.on('message', (raw) => handleMessage(raw))
 * transport.on('close', () => handleDisconnect())
 * transport.connect()
 */
export class S2WebSocketTransport extends EventEmitter {
  private readonly _url: string
  private readonly _initialReconnectInterval: number
  private readonly _maxReconnectInterval: number
  private readonly _headers: Record<string, string> | undefined
  private readonly _resolveConnection: (() => Promise<S2WebSocketConnection>) | undefined
  private _ws: WebSocket | null
  private _reconnectTimer: ReturnType<typeof setTimeout> | null
  private _heartbeatTimer: ReturnType<typeof setInterval> | null
  private _intentionalClose: boolean
  // Counts connect() and disconnect() calls, so a connection resolved for an earlier one is dropped.
  private _connectGeneration: number
  private _currentReconnectInterval: number
  private _isAlive: boolean
  private _lastContact: Date | null

  constructor ({ url, reconnectInterval = 5000, maxReconnectInterval = 30000, headers, resolveConnection }: S2WebSocketTransportOptions) {
    super()
    this._url = url
    this._initialReconnectInterval = reconnectInterval
    this._maxReconnectInterval = maxReconnectInterval
    this._headers = headers
    this._resolveConnection = resolveConnection
    this._ws = null
    this._reconnectTimer = null
    this._heartbeatTimer = null
    this._intentionalClose = false
    this._connectGeneration = 0
    this._currentReconnectInterval = reconnectInterval
    this._isAlive = false
    this._lastContact = null
  }

  /**
   * Initiate the WebSocket connection to the CEM.
   */
  connect (): void {
    this._intentionalClose = false
    this._connectGeneration++
    this._doConnect()
  }

  /**
   * Close the WebSocket connection and stop reconnecting.
   */
  disconnect (): void {
    this._intentionalClose = true
    this._connectGeneration++
    this._stopHeartbeat()
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    if (this._ws) {
      this._ws.terminate()
      this._ws = null
    }
  }

  /**
   * Send a raw string over the WebSocket. Throws if not connected.
   */
  send (raw: string): void {
    if (!this._ws) {
      throw new Error('WebSocket is not connected')
    }
    this._ws.send(raw)
  }

  get url (): string {
    return this._url
  }

  get lastContact (): Date | null {
    return this._lastContact
  }

  // -- private --

  private _recordActivity (): void {
    this._isAlive = true
    this._lastContact = new Date()
    this.emit('activity', this._lastContact)
  }

  private _doConnect (): void {
    if (!this._resolveConnection) {
      this._open(this._url, this._headers && { headers: this._headers })
      return
    }
    const generation = this._connectGeneration
    this._resolveConnection().then(({ url, options }) => {
      if (generation === this._connectGeneration) this._open(url, options)
    // Also catches the WebSocket constructor throwing, e.g. on a CEM-given URL it can't parse
    }).catch((err: Error) => {
      if (generation !== this._connectGeneration) return
      this.emit('error', err)
      // An error listener may have called disconnect().
      if (generation === this._connectGeneration) this._scheduleReconnect()
    })
  }

  private _open (url: string, options: WebSocket.ClientOptions | undefined): void {
    const WebSocket = loadWebSocket()
    const ws = options
      ? new WebSocket(url, options)
      : new WebSocket(url)
    this._ws = ws

    ws.on('open', () => {
      this._currentReconnectInterval = this._initialReconnectInterval
      this._recordActivity()
      this._startHeartbeat()
      this.emit('open')
    })

    ws.on('message', (data) => {
      this._recordActivity()
      this.emit('message', data.toString())
    })

    ws.on('pong', () => {
      this._recordActivity()
    })

    ws.on('close', () => {
      this._ws = null
      this._stopHeartbeat()
      this.emit('close')
      if (!this._intentionalClose) {
        this._scheduleReconnect()
      }
    })

    ws.on('error', (err) => {
      this.emit('error', err)
      // 'close' will fire after 'error', reconnect is handled there
    })
  }

  private _startHeartbeat (): void {
    this._stopHeartbeat()
    this._heartbeatTimer = setInterval(() => {
      if (this._isAlive === false) {
        if (this._ws) {
          this._ws.terminate()
        }
        return
      }
      this._isAlive = false
      if (this._ws) {
        this._ws.ping()
      }
    }, 30000)
  }

  private _stopHeartbeat (): void {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer)
      this._heartbeatTimer = null
    }
  }

  private _scheduleReconnect (): void {
    if (this._reconnectTimer) return

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._doConnect()
    }, this._currentReconnectInterval)

    // Increase interval for next time
    this._currentReconnectInterval = Math.min(
      this._currentReconnectInterval * 2,
      this._maxReconnectInterval
    )
  }
}
