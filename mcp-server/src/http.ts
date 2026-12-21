import crypto from 'node:crypto';
import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createNodeMcpHost } from './node-host';
import { createMyOkrMcpServer } from './server';

const MAX_BODY_BYTES = 262_144; // 256 KB
const HEADER_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 20_000;
const STDIN_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface HttpServerOptions {
  port: number;
  internalToken: string;
  host?: string;
}

export interface RunningHttpServer {
  host: string;
  port: number;
  close: () => Promise<void>;
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function constantTimeEquals(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function hasForbiddenBrowserHeaders(headers: http.IncomingHttpHeaders): boolean {
  if (headers.origin !== undefined || headers.referer !== undefined) return true;
  // Node/Bun undici fetch() (used by @modelcontextprotocol/sdk StreamableHTTPClientTransport)
  // emits `sec-fetch-mode: cors` with no Origin/Referer/Sec-Fetch-Site. Real browsers always
  // send Origin and/or Sec-Fetch-Site/Dest on cross-origin requests.
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'sec-fetch-site' || lower === 'sec-fetch-dest' || lower === 'sec-fetch-user') {
      return true;
    }
  }
  return false;
}

function validateSingleHost(req: http.IncomingMessage, expectedHost: string, port: number): boolean {
  let count = 0;
  let value: string | undefined;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === 'host') {
      count += 1;
      value = req.rawHeaders[i + 1];
    }
  }
  if (count !== 1 || !value) return false;
  return value.toLowerCase() === `${expectedHost}:${port}`.toLowerCase();
}

function parseBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function readBoundedJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const parsedLen = Number(contentLengthHeader);
      if (!Number.isFinite(parsedLen) || parsedLen < 0) {
        reject(Object.assign(new Error('Invalid Content-Length header.'), { status: 400 }));
        return;
      }
      if (parsedLen > maxBytes) {
        reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes.`), { status: 413 }));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error & { status?: number }) => {
      if (settled) return;
      settled = true;
      req.removeAllListeners('data');
      req.removeAllListeners('end');
      req.removeAllListeners('error');
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes.`), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => {
      fail(Object.assign(err, { status: 400 }));
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        reject(Object.assign(new Error('Request body is empty.'), { status: 400 }));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 }));
      }
    });
  });
}

export async function startHttpServer(opts: HttpServerOptions): Promise<RunningHttpServer> {
  const host = opts.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') {
    throw new Error('myOKR MCP HTTP sidecar must bind strictly to 127.0.0.1.');
  }
  const internalToken = opts.internalToken.trim();
  if (internalToken.length < 16) {
    throw new Error('Internal bearer token must be at least 16 characters.');
  }

  let boundPort = opts.port;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (hasForbiddenBrowserHeaders(req.headers)) {
        sendJson(res, 403, { error: 'Browser cross-origin requests are forbidden.' });
        return;
      }
      if (!validateSingleHost(req, host, boundPort)) {
        sendJson(res, 403, { error: 'Invalid Host header.' });
        return;
      }

      const providedToken = parseBearerToken(req.headers.authorization);
      if (!providedToken || !constantTimeEquals(providedToken, internalToken)) {
        sendJson(
          res,
          401,
          { error: 'Unauthorized.' },
          { 'WWW-Authenticate': 'Bearer realm="myokr-internal"' },
        );
        return;
      }

      let pathname = '/';
      try {
        pathname = new URL(req.url ?? '/', `http://${host}:${boundPort}`).pathname;
      } catch {
        sendJson(res, 400, { error: 'Malformed request URL.' });
        return;
      }

      if (pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not found.' });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(
          res,
          405,
          { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null },
          { Allow: 'POST' },
        );
        return;
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readBoundedJsonBody(req, MAX_BODY_BYTES);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 400;
        if (!res.headersSent) {
          sendJson(res, status, { error: err instanceof Error ? err.message : 'Bad request.' });
        }
        return;
      }

      const mcpServer = createMyOkrMcpServer(createNodeMcpHost());
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      };
      res.once('close', cleanup);

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (err) {
        console.error('[myokr-mcp] HTTP request handling failed:', err);
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error.' },
            id: null,
          });
        }
        cleanup();
      }
    })();
  });

  server.headersTimeout = HEADER_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 2_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(opts.port, host);
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Failed to determine bound HTTP port.');
  }
  boundPort = addr.port;

  return {
    host,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function readHandshakeLineFromStdin(): Promise<{ internalToken: string }> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Timed out waiting for internalToken handshake on stdin.'));
    }, STDIN_HANDSHAKE_TIMEOUT_MS);

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buffer.length > 4096) {
        finishErr(new Error('Handshake payload on stdin exceeded 4096 bytes.'));
        return;
      }
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      settled = true;
      clearTimeout(timer);
      cleanup();
      try {
        const parsed = JSON.parse(line) as { internalToken?: unknown };
        if (typeof parsed.internalToken !== 'string' || parsed.internalToken.trim().length < 16) {
          reject(new Error('Missing or invalid internalToken in stdin handshake.'));
          return;
        }
        resolve({ internalToken: parsed.internalToken.trim() });
      } catch {
        reject(new Error('Malformed JSON handshake on stdin.'));
      }
    };

    const onEnd = () => finishErr(new Error('stdin closed before internalToken handshake.'));
    const onErr = (err: Error) => finishErr(err);

    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onErr);
    };

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onErr);
    process.stdin.resume();
  });
}

export async function runHttpCli(
  port = 0,
  writeReady: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
): Promise<void> {
  const { internalToken } = await readHandshakeLineFromStdin();
  const running = await startHttpServer({ host: '127.0.0.1', port, internalToken });

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await running.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  process.stdin.once('end', () => void shutdown());
  process.stdin.once('close', () => void shutdown());
  process.stdin.resume();

  writeReady(`${JSON.stringify({ event: 'ready', host: running.host, port: running.port })}\n`);
}
