import { createHash } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { parsePublicMotionFrameText } from '@lvk/motion-protocol'

const HOST = '127.0.0.1'
const PORT = 45731
const PATH = '/motion'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// Fixed transport bounds (Phase D-R1 TB-3..TB-8, Phase D-R2 CR-1..CR-9). They
// are constants, not configuration, and they are global to this module: every
// server generation shares one budget, so restarts never multiply it.
const MAX_CONNECTION_RECORDS = 24
const MAX_OPEN_CLIENTS = 8
const MAX_PENDING_HANDSHAKES = 8
const MAX_HANDSHAKE_BYTES = 4096
const HANDSHAKE_TIMEOUT_MS = 2000
const MAX_CLIENT_PENDING_BYTES = 8192
const REJECT_LINGER_MS = 1000
// Construction bound of any serialized canonical projection; the encoded
// frame adds at most a 4-byte header (1233 B).
const MAX_PROJECTED_PAYLOAD_BYTES = 1229

// Handshake Host/Origin policy (Phase D-R1 OP-1..OP-6, OD-D7), identical to
// the standalone bridge. Fixed exact-string allowlists: no case folding, URL
// normalization, partial matching, or configuration. The policy constrains
// browser-originated subscriptions only; it is not authentication (local
// processes can omit or forge Origin).
const ALLOWED_HOSTS: readonly string[] = ['127.0.0.1:45731', 'localhost:45731']
const ALLOWED_ORIGINS: readonly string[] = ['http://localhost:5173', 'http://127.0.0.1:5173']
// RFC 9110 field-name token. Rejects whitespace before the colon, empty
// names, obsolete line folding (leading SP/HTAB), and non-ASCII names.
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

type ConnectionState = 'Handshaking' | 'Rejecting' | 'Open' | 'Closing'

// One bridge start = one producer session = one server generation.
interface ProducerSession {
  readonly generation: number
  readonly server: Server
  readonly onError: ((error: Error) => void) | undefined
  versionLock: 1 | 2 | null
  latestTimestampMs: number
  cachedV1Frame: Buffer | null
}

interface ConnectionRecord {
  readonly socket: Socket
  // Owning server generation. A number, so a record never keeps a retired
  // server or session alive.
  readonly generation: number
  state: ConnectionState
  timer: NodeJS.Timeout | null
  holdsHandshake: boolean
  holdsOpen: boolean
  released: boolean
  readonly onWriteDone: (error?: Error | null) => void
}

// CR-1: one connection-record table, shared by every server generation. It is
// never cleared at stop: records leave it only on their socket's 'close'.
const records = new Set<ConnectionRecord>()
let handshakeCharges = 0
// Open sub-capacity charges. A record keeps its charge from Open through
// Closing until its 'close' event, because destroy() does not synchronously
// release its queued output or pending write callbacks (D-N03).
let openCharges = 0
let activeSession: ProducerSession | null = null
let lastGeneration = 0

function buildRejectionResponse(status: string, body: string): Buffer {
  return Buffer.from(
    `HTTP/1.1 ${status}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body,
    'latin1'
  )
}

// CR-5: preformatted, fixed responses (each <= 160 B). Request values are
// never reflected.
const BAD_REQUEST_RESPONSE = buildRejectionResponse('400 Bad Request', 'Bad Request\n')
const FORBIDDEN_RESPONSE = buildRejectionResponse('403 Forbidden', 'Forbidden\n')
const NOT_FOUND_RESPONSE = buildRejectionResponse('404 Not Found', 'Not Found\n')
const UPGRADE_REQUIRED_RESPONSE = buildRejectionResponse(
  '426 Upgrade Required',
  'Upgrade Required\n'
)
const SERVICE_UNAVAILABLE_RESPONSE = buildRejectionResponse(
  '503 Service Unavailable',
  'Service Unavailable\n'
)

function ignoreSocketError(): void {
  // CR-3: the only listener of a socket destroyed at acceptance.
}

function createWsAccept(key: string): string {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
}

// One unmasked, unfragmented server-to-client text frame in a single
// exactly-sized allocation. Callers guarantee payloadBytes <= 1229.
function encodeTextFrame(text: string, payloadBytes: number): Buffer {
  const headerBytes = payloadBytes < 126 ? 2 : 4
  const frame = Buffer.allocUnsafeSlow(headerBytes + payloadBytes)
  frame[0] = 0x81
  if (headerBytes === 2) {
    frame[1] = payloadBytes
  } else {
    frame[1] = 126
    frame.writeUInt16BE(payloadBytes, 2)
  }
  frame.write(text, headerBytes, 'utf8')
  return frame
}

// OP-1: trims only HTTP optional whitespace (ASCII SP and HTAB).
function trimOptionalWhitespace(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start += 1
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end -= 1
  return value.slice(start, end)
}

interface HttpRequest {
  method: string
  path: string
  headers: Map<string, string>
  duplicatePolicyHeader: boolean
}

// Returns null for a request that cannot be parsed unambiguously (400): no
// header terminator, a bare CR or LF, or a header line that is not
// `token ":" value`. Malformed lines are never skipped, so a policy header
// cannot hide behind one (OP-1). A second Host or Origin line is detected
// before it is stored and reported, never overwritten. A present empty value
// stays distinct from an absent header.
function parseHttpRequest(data: Buffer): HttpRequest | null {
  const text = data.toString('utf8')
  const end = text.indexOf('\r\n\r\n')
  if (end === -1) return null
  const lines = text.slice(0, end).split('\r\n')
  if (lines.some((line) => line.includes('\r') || line.includes('\n'))) return null
  const parts = lines[0].split(' ')
  const headers = new Map<string, string>()
  let duplicatePolicyHeader = false
  for (const line of lines.slice(1)) {
    const sep = line.indexOf(':')
    if (sep === -1) return null
    const name = line.slice(0, sep)
    if (!HTTP_TOKEN.test(name)) return null
    const key = name.toLowerCase()
    const value = line.slice(sep + 1)
    if (key === 'host' || key === 'origin') {
      if (headers.has(key)) {
        duplicatePolicyHeader = true
      } else {
        headers.set(key, trimOptionalWhitespace(value))
      }
      continue
    }
    headers.set(key, value.trim())
  }
  return { method: parts[0], path: parts[1], headers, duplicatePolicyHeader }
}

function clearRecordTimer(record: ConnectionRecord): void {
  if (record.timer !== null) {
    clearTimeout(record.timer)
    record.timer = null
  }
}

function releaseHandshakeCharge(record: ConnectionRecord): void {
  if (record.holdsHandshake) {
    record.holdsHandshake = false
    handshakeCharges -= 1
  }
}

function releaseOpenCharge(record: ConnectionRecord): void {
  if (record.holdsOpen) {
    record.holdsOpen = false
    openCharges -= 1
  }
}

// CR-6: request termination, then wait for 'close'. Idempotent (CR-9). Total
// capacity and any Open charge stay held until 'close'.
function closeRecord(record: ConnectionRecord): void {
  if (record.released || record.state === 'Closing') return
  clearRecordTimer(record)
  releaseHandshakeCharge(record)
  record.state = 'Closing'
  record.socket.destroy()
}

// CR-2: the only place total capacity and the Open charge are released.
// Runs exactly once per record, whatever generation owns it.
function releaseRecord(record: ConnectionRecord): void {
  if (record.released) return
  record.released = true
  clearRecordTimer(record)
  releaseHandshakeCharge(record)
  releaseOpenCharge(record)
  record.state = 'Closing'
  records.delete(record)
}

// TB-3: account for queued output, including a pending handshake response,
// before every MotionFrame write. No drain wait, no retry queue.
function sendFrame(record: ConnectionRecord, encodedFrame: Buffer): void {
  if (record.state !== 'Open') return
  if (record.socket.writableLength + encodedFrame.length > MAX_CLIENT_PENDING_BYTES) {
    closeRecord(record)
    return
  }
  record.socket.write(encodedFrame, record.onWriteDone)
}

function reject(record: ConnectionRecord, response: Buffer): void {
  releaseHandshakeCharge(record)
  record.state = 'Rejecting'
  record.socket.end(response)
  record.timer = setTimeout(() => {
    record.timer = null
    if (record.state === 'Rejecting') closeRecord(record)
  }, REJECT_LINGER_MS)
}

function acceptOpen(record: ConnectionRecord, session: ProducerSession, wsKey: string): void {
  releaseHandshakeCharge(record)
  record.state = 'Open'
  record.holdsOpen = true
  openCharges += 1
  record.socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${createWsAccept(wsKey)}\r\n` +
      '\r\n'
  )
  // TB-7: only this session's cached projected v1 frame is ever replayed.
  if (session.cachedV1Frame !== null) {
    sendFrame(record, session.cachedV1Frame)
  }
}

// TB-5 / CR-4: the first data chunk must carry the complete request.
// Rejection precedence (first match wins; every rejection happens before any
// 101, Open charge, replay, or live frame):
//   1. > 4096 B, no header terminator, or malformed header line  -> 400
//   2. duplicate Host or Origin line (OP-1)                      -> 400
//   3. method or path                                            -> 404
//   4. not a WebSocket upgrade                                   -> 426
//   5. Host missing, empty, or not allowlisted (OP-2)            -> 400
//   6. Origin present and not allowlisted (OP-3)                 -> 403
//   7. Open-client capacity                                      -> 503
// An absent Origin is allowed (OP-4). The version lock is never consulted
// (OP-6). Rejections reflect and log no request value.
function processHandshake(record: ConnectionRecord, data: Buffer): void {
  clearRecordTimer(record)
  const session = activeSession
  if (session === null || session.generation !== record.generation) {
    // A retired generation never upgrades and never receives cached data.
    // Defense in depth: stop() already moved every retired record to Closing.
    closeRecord(record)
    return
  }
  if (data.length > MAX_HANDSHAKE_BYTES) {
    reject(record, BAD_REQUEST_RESPONSE)
    return
  }
  const req = parseHttpRequest(data)
  if (req === null) {
    reject(record, BAD_REQUEST_RESPONSE)
    return
  }
  if (req.duplicatePolicyHeader) {
    reject(record, BAD_REQUEST_RESPONSE)
    return
  }
  const upgrade = req.headers.get('upgrade')?.toLowerCase()
  const connection = req.headers.get('connection')?.toLowerCase() ?? ''
  const wsKey = req.headers.get('sec-websocket-key')
  if (req.method !== 'GET' || req.path !== PATH) {
    reject(record, NOT_FOUND_RESPONSE)
    return
  }
  if (!upgrade?.includes('websocket') || !connection.includes('upgrade') || !wsKey) {
    reject(record, UPGRADE_REQUIRED_RESPONSE)
    return
  }
  const host = req.headers.get('host')
  if (host === undefined || !ALLOWED_HOSTS.includes(host)) {
    reject(record, BAD_REQUEST_RESPONSE)
    return
  }
  const origin = req.headers.get('origin')
  if (origin !== undefined && !ALLOWED_ORIGINS.includes(origin)) {
    reject(record, FORBIDDEN_RESPONSE)
    return
  }
  if (openCharges >= MAX_OPEN_CLIENTS) {
    reject(record, SERVICE_UNAVAILABLE_RESPONSE)
    return
  }
  acceptOpen(record, session, wsKey)
}

function handleSocketData(record: ConnectionRecord, chunk: Buffer): void {
  switch (record.state) {
    case 'Handshaking':
      processHandshake(record, chunk)
      return
    case 'Open':
      // TB-6: any client data after the upgrade closes the client.
      closeRecord(record)
      return
    default:
      // Rejecting: input is discarded, never retained. Closing: ignored (CR-9).
      return
  }
}

function handleConnection(session: ProducerSession, socket: Socket): void {
  // CR-3: a retired generation, or exhausted capacity, gets no record, write,
  // or timer.
  if (
    activeSession !== session ||
    records.size >= MAX_CONNECTION_RECORDS ||
    handshakeCharges >= MAX_PENDING_HANDSHAKES
  ) {
    socket.on('error', ignoreSocketError)
    socket.destroy()
    return
  }

  const record: ConnectionRecord = {
    socket,
    generation: session.generation,
    state: 'Handshaking',
    timer: null,
    holdsHandshake: true,
    holdsOpen: false,
    released: false,
    onWriteDone: (error) => {
      if (error) closeRecord(record)
    }
  }

  // CR-1: the record and its listeners exist before any asynchronous work.
  records.add(record)
  handshakeCharges += 1
  socket.on('error', () => closeRecord(record))
  socket.on('close', () => releaseRecord(record))
  socket.on('data', (chunk: Buffer) => handleSocketData(record, chunk))
  record.timer = setTimeout(() => {
    record.timer = null
    if (record.state === 'Handshaking') closeRecord(record)
  }, HANDSHAKE_TIMEOUT_MS)
}

export function startMotionBridgeServer(onError?: (error: Error) => void): void {
  if (activeSession !== null) return

  lastGeneration += 1
  const newServer = createServer()
  const session: ProducerSession = {
    generation: lastGeneration,
    server: newServer,
    onError,
    versionLock: null,
    latestTimestampMs: -Infinity,
    cachedV1Frame: null
  }

  newServer.on('connection', (socket: Socket) => handleConnection(session, socket))
  // Stays attached after retirement, so a late error from an old generation
  // is absorbed here and never reaches the current pipeline's handler.
  newServer.on('error', (error: Error) => {
    if (activeSession === session) {
      session.onError?.(error)
    }
  })
  newServer.on('listening', () => {
    // A generation retired while its listen() was pending never keeps a
    // listener.
    if (activeSession !== session) newServer.close()
  })

  newServer.listen(PORT, HOST)
  activeSession = session
}

// Synchronous stop request. Socket closure, and the release of capacity held
// by this generation's records, completes asynchronously on each 'close'.
export function stopMotionBridgeServer(): void {
  const session = activeSession
  if (session === null) return

  // Retire the producer session: no further publication or upgrade for this
  // generation, and its late callbacks are ignored.
  activeSession = null
  session.server.close()
  session.versionLock = null
  session.latestTimestampMs = -Infinity
  session.cachedV1Frame = null

  // CR-8: destroy every record in any state without peer cooperation.
  for (const record of records) {
    closeRecord(record)
  }
}

export function publishMotionFrameLine(line: string): boolean {
  const session = activeSession
  if (session === null) return false

  // Shared bounded parser: 2048-byte UTF-8 limit, v1/v2 validation, and a
  // canonical projection that never contains unknown properties.
  const result = parsePublicMotionFrameText(line)
  if (!result.ok || result.frame.source !== 'native') return false
  if (session.versionLock !== null && result.version !== session.versionLock) return false
  if (!(result.frame.timestampMs > session.latestTimestampMs)) return false

  const projectedText = JSON.stringify(result.frame)
  const payloadBytes = Buffer.byteLength(projectedText)
  if (payloadBytes > MAX_PROJECTED_PAYLOAD_BYTES) return false
  // CR-7: encoded once; the same Buffer is shared by every client write.
  const encodedFrame = encodeTextFrame(projectedText, payloadBytes)

  session.versionLock = result.version
  session.latestTimestampMs = result.frame.timestampMs
  // TB-7: v1 keeps latest-frame replay; v2 is never cached.
  session.cachedV1Frame = result.version === 1 ? encodedFrame : null

  for (const record of records) {
    if (record.generation === session.generation) {
      sendFrame(record, encodedFrame)
    }
  }
  return true
}
