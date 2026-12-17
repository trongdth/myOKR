import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { APP_IDENTIFIER } from './path';

const HELLO_TIMEOUT_MS = 1_000;
const REQUEST_TIMEOUT_MS = 16_000;

export interface BridgeDiscoveryInfo {
  version: number;
  port: number;
  pid: number;
  instanceId: string;
  token: string;
  deleteEnabled: boolean;
}

export interface BridgeHelloInfo {
  version: number;
  instanceId: string;
  pid: number;
  deleteEnabled: boolean;
  hmac: string;
}

export class BridgeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeUnavailableError';
  }
}

export class BridgeHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BridgeHttpError';
    this.status = status;
    this.code = code;
  }
}

interface VerifiedBridgeConnection {
  path: string;
  discovery: BridgeDiscoveryInfo;
  tokenBytes: Buffer;
}

let cachedConnection: VerifiedBridgeConnection | null = null;

function sanitizeText(msg: string, tokenHex?: string): string {
  let clean = msg;
  if (tokenHex && tokenHex.length >= 16) {
    clean = clean.split(tokenHex).join('[REDACTED]');
  }
  return clean.replace(/\b[0-9a-f]{64}\b/gi, '[REDACTED_HEX]');
}

function resolveDefaultAppSupportParent(): string {
  const home = os.homedir();
  switch (process.platform) {
    case 'darwin':
      return path.join(home, 'Library', 'Application Support');
    case 'win32': {
      const localAppData = process.env.LOCALAPPDATA;
      return localAppData && localAppData.trim()
        ? localAppData.trim()
        : path.join(home, 'AppData', 'Local');
    }
    default: {
      const xdg = process.env.XDG_DATA_HOME;
      return xdg && xdg.trim() ? xdg.trim() : path.join(home, '.local', 'share');
    }
  }
}

export function resolveBridgeDiscoveryCandidates(): string[] {
  const explicit = process.env.MYOKR_BRIDGE_PATH?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (resolved.endsWith('.json')) return [resolved];
    return [path.join(resolved, 'mcp-bridge.json')];
  }

  const parent = resolveDefaultAppSupportParent();
  const prod = path.join(parent, `${APP_IDENTIFIER}.bridge`, 'mcp-bridge.json');
  const dev = path.join(parent, `${APP_IDENTIFIER}.dev.bridge`, 'mcp-bridge.json');

  const preferDev = process.env.MYOKR_BRIDGE_DEV === '1' || process.env.MYOKR_BRIDGE_DEV === 'true';
  return preferDev ? [dev, prod] : [prod, dev];
}

function parseDiscovery(raw: unknown): BridgeDiscoveryInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeUnavailableError('Invalid myOKR bridge discovery file format.');
  }
  const obj = raw as Record<string, unknown>;
  const version = obj.version;
  const port = obj.port;
  const pid = obj.pid;
  const instanceId = obj.instanceId;
  const token = obj.token;
  const deleteEnabled = obj.deleteEnabled;

  if (
    version !== 1 ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    typeof instanceId !== 'string' ||
    !instanceId.trim() ||
    typeof token !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(token)
  ) {
    throw new BridgeUnavailableError('Malformed fields in myOKR bridge discovery file.');
  }

  return {
    version,
    port,
    pid,
    instanceId,
    token,
    deleteEnabled: Boolean(deleteEnabled),
  };
}

function rawLoopbackRequest(opts: {
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  bodyBuf?: Buffer;
  timeoutMs: number;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: {
          Host: `127.0.0.1:${opts.port}`,
          Connection: 'close',
          ...(opts.headers ?? {}),
        },
        timeout: opts.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Bridge request timed out after ${opts.timeoutMs}ms`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (opts.bodyBuf) {
      req.end(opts.bodyBuf);
    } else {
      req.end();
    }
  });
}

async function verifyHelloChallenge(
  port: number,
  discovery: BridgeDiscoveryInfo,
  tokenBytes: Buffer,
): Promise<BridgeHelloInfo> {
  const nonce = crypto.randomBytes(16).toString('hex');
  let res: { status: number; headers: http.IncomingHttpHeaders; body: string };
  try {
    res = await rawLoopbackRequest({
      port,
      method: 'GET',
      path: `/v1/hello?nonce=${nonce}`,
      timeoutMs: HELLO_TIMEOUT_MS,
    });
  } catch (err) {
    const msg = sanitizeText(err instanceof Error ? err.message : String(err), discovery.token);
    throw new BridgeUnavailableError(`myOKR bridge is unreachable (${msg}).`);
  }

  if (res.status !== 200) {
    throw new BridgeUnavailableError(
      `myOKR bridge handshake failed with status ${res.status}.`,
    );
  }

  let hello: Partial<BridgeHelloInfo>;
  try {
    hello = JSON.parse(res.body) as Partial<BridgeHelloInfo>;
  } catch {
    throw new BridgeUnavailableError('myOKR bridge handshake returned invalid JSON.');
  }

  if (
    hello.version !== 1 ||
    hello.instanceId !== discovery.instanceId ||
    typeof hello.hmac !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(hello.hmac)
  ) {
    throw new BridgeUnavailableError(
      'Loopback peer failed myOKR bridge identity verification (instanceId or HMAC format mismatch).',
    );
  }

  const expectedMac = crypto
    .createHmac('sha256', tokenBytes)
    .update(`myokr-hello:${discovery.instanceId}:${nonce}`, 'utf8')
    .digest();
  const actualMac = Buffer.from(hello.hmac, 'hex');

  if (expectedMac.length !== actualMac.length || !crypto.timingSafeEqual(expectedMac, actualMac)) {
    throw new BridgeUnavailableError(
      'Loopback peer failed HMAC verification (refusing to send bearer token to unverified process).',
    );
  }

  return hello as BridgeHelloInfo;
}

async function probeCandidateFile(filePath: string): Promise<VerifiedBridgeConnection> {
  const raw = await fs.readFile(filePath, 'utf8');
  const parsed = parseDiscovery(JSON.parse(raw));
  const tokenBytes = Buffer.from(parsed.token, 'hex');
  await verifyHelloChallenge(parsed.port, parsed, tokenBytes);
  return {
    path: filePath,
    discovery: parsed,
    tokenBytes,
  };
}

export async function probeAndVerifyBridge(forceReload = false): Promise<VerifiedBridgeConnection> {
  if (!forceReload && cachedConnection) {
    try {
      await verifyHelloChallenge(
        cachedConnection.discovery.port,
        cachedConnection.discovery,
        cachedConnection.tokenBytes,
      );
      return cachedConnection;
    } catch {
      cachedConnection = null;
    }
  }

  const candidates = resolveBridgeDiscoveryCandidates();
  let lastErr: Error | null = null;
  let foundAnyFile = false;

  for (const candidate of candidates) {
    try {
      const conn = await probeCandidateFile(candidate);
      cachedConnection = conn;
      return conn;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        continue;
      }
      foundAnyFile = true;
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  cachedConnection = null;
  if (!foundAnyFile) {
    throw new BridgeUnavailableError(
      'myOKR desktop app is not running (or the Local MCP bridge is disabled in Settings). Open myOKR to enable write actions.',
    );
  }
  throw new BridgeUnavailableError(
    lastErr?.message ?? 'myOKR desktop bridge could not be verified.',
  );
}

export function clearBridgeClientCache(): void {
  cachedConnection = null;
}

function parseBridgeErrorResponse(status: number, rawBody: string, tokenHex: string): BridgeHttpError {
  try {
    const parsed = JSON.parse(rawBody) as { error?: unknown; code?: unknown };
    const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : `HTTP_${status}`;
    const message = typeof parsed.error === 'string' && parsed.error
      ? sanitizeText(parsed.error, tokenHex)
      : `myOKR bridge returned HTTP ${status}.`;
    return new BridgeHttpError(status, code, message);
  } catch {
    return new BridgeHttpError(status, `HTTP_${status}`, `myOKR bridge returned HTTP ${status}.`);
  }
}

async function sendAuthenticatedRequest<TResponse>(
  method: 'GET' | 'POST',
  reqPath: string,
  bodyObj?: unknown,
): Promise<TResponse> {
  let conn = await probeAndVerifyBridge(false);

  for (let attempt = 0; attempt < 2; attempt++) {
    const bodyBuf = bodyObj !== undefined
      ? Buffer.from(JSON.stringify(bodyObj), 'utf8')
      : undefined;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${conn.discovery.token}`,
      ...(bodyBuf
        ? {
            'Content-Type': 'application/json',
            'Content-Length': String(bodyBuf.byteLength),
          }
        : {}),
    };

    let res: { status: number; headers: http.IncomingHttpHeaders; body: string };
    try {
      res = await rawLoopbackRequest({
        port: conn.discovery.port,
        method,
        path: reqPath,
        headers,
        bodyBuf,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      cachedConnection = null;
      const msg = sanitizeText(err instanceof Error ? err.message : String(err), conn.discovery.token);
      if (attempt === 0) {
        // Retry once after reloading discovery file in case desktop restarted on a new port
        conn = await probeAndVerifyBridge(true);
        continue;
      }
      throw new BridgeUnavailableError(`Lost connection to myOKR bridge (${msg}).`);
    }

    if (res.status === 401 && attempt === 0) {
      // Support live Rotate token without restarting MCP client
      cachedConnection = null;
      conn = await probeAndVerifyBridge(true);
      continue;
    }

    if (res.status >= 200 && res.status < 300) {
      try {
        const parsed = JSON.parse(res.body) as unknown;
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).ok === true &&
          'data' in (parsed as Record<string, unknown>)
        ) {
          return (parsed as { data: TResponse }).data;
        }
        return parsed as TResponse;
      } catch {
        throw new BridgeHttpError(500, 'INVALID_RESPONSE', 'myOKR bridge returned malformed JSON.');
      }
    }

    throw parseBridgeErrorResponse(res.status, res.body, conn.discovery.token);
  }

  throw new BridgeHttpError(401, 'UNAUTHORIZED', 'myOKR bridge rejected bearer token after reload.');
}

export async function callBridgeReadFocus<T = unknown>(): Promise<T> {
  return await sendAuthenticatedRequest<T>('GET', '/v1/state/focus');
}

export async function callBridgeWrite<T = unknown>(
  op: string,
  params: unknown,
  idempotencyKey?: string,
): Promise<T> {
  return await sendAuthenticatedRequest<T>('POST', '/v1/write', {
    op,
    params: params ?? {},
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
}
