import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Automerge from '@automerge/automerge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpServer } from '../src/http';

const testFilePath = fileURLToPath(import.meta.url);
function resolveBundlePath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'dist', 'index.mjs'),
    path.resolve(process.cwd(), 'mcp-server', 'dist', 'index.mjs'),
    path.resolve(path.dirname(testFilePath), '..', 'dist', 'index.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}
const bundlePath = resolveBundlePath();

function makeSeedBytes(): Uint8Array {
  let doc = Automerge.init<Record<string, unknown>>();
  doc = Automerge.change(doc, (d) => {
    d.cycles = [
      {
        id: 'cycle-dec-2026',
        name: 'December 2026',
        month: 11,
        year: 2026,
        isActive: true,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    d.objectives = [];
    d.keyResults = [];
    d.habits = [];
    d.tasks = [];
    d.history = [];
    d.reviews = [];
    d.settings = {
      focusDuration: 25,
      shortBreakDuration: 5,
      longBreakDuration: 15,
      pomosBeforeLongBreak: 4,
      autoStartBreaks: false,
      autoStartFocus: false,
      ambientPreset: 'none',
    };
  });
  return Automerge.save(doc);
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test('startHttpServer serves stateless Streamable HTTP MCP and enforces auth/host/CSRF/size guards', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-http-mcp-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, makeSeedBytes());
  const prevDataPath = process.env.MYOKR_DATA_PATH;
  const prevBridgePath = process.env.MYOKR_BRIDGE_PATH;
  process.env.MYOKR_DATA_PATH = dataPath;
  process.env.MYOKR_BRIDGE_PATH = path.join(dir, 'missing-bridge');

  const internalToken = crypto.randomBytes(32).toString('hex');
  const server = await startHttpServer({ port: 0, internalToken });
  const endpoint = new URL(`http://127.0.0.1:${server.port}/mcp`);

  try {
    // 1. Valid StreamableHTTPClientTransport flow
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: {
        headers: {
          Authorization: `Bearer ${internalToken}`,
        },
      },
    });
    const client = new Client({ name: 'http-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 30);

    const cycles = await client.callTool({
      name: 'plan_list_cycles',
      arguments: { today: '2026-12-15' },
    });
    assert.notEqual(cycles.isError, true);
    const content = cycles.content as Array<{ type: string; text?: string }>;
    const payload = JSON.parse(content.find((item) => item.type === 'text')?.text ?? '{}');
    assert.equal(payload.cycles[0].id, 'cycle-dec-2026');
    await client.close();
    await transport.close();

    // 2. Missing / wrong token -> 401
    const unauth = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(unauth.status, 401);

    const badToken = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: `Bearer ${'a'.repeat(64)}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(badToken.status, 401);

    // 3. Browser cross-origin headers -> 403
    const withOrigin = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: 'https://evil.example',
        Authorization: `Bearer ${internalToken}`,
      },
      body: '{}',
    });
    assert.equal(withOrigin.status, 403);

    const withSecFetchSite = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        'Sec-Fetch-Site': 'cross-site',
        Authorization: `Bearer ${internalToken}`,
      },
      body: '{}',
    });
    assert.equal(withSecFetchSite.status, 403);

    // 4. Bad Host -> 403
    const badHost = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: 'attacker.example:80',
        Authorization: `Bearer ${internalToken}`,
      },
      body: '{}',
    });
    assert.equal(badHost.status, 403);

    // 5. GET /mcp -> 405 Method Not Allowed
    const getRes = await rawHttpRequest({
      port: server.port,
      method: 'GET',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: `Bearer ${internalToken}`,
      },
    });
    assert.equal(getRes.status, 405);

    // 6. Oversize POST body -> 413
    const hugeBody = JSON.stringify({ pad: 'x'.repeat(270_000) });
    const oversize = await rawHttpRequest({
      port: server.port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: `Bearer ${internalToken}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(hugeBody)),
      },
      body: hugeBody,
    });
    assert.equal(oversize.status, 413);
  } finally {
    await server.close();
    if (prevDataPath === undefined) delete process.env.MYOKR_DATA_PATH;
    else process.env.MYOKR_DATA_PATH = prevDataPath;
    if (prevBridgePath === undefined) delete process.env.MYOKR_BRIDGE_PATH;
    else process.env.MYOKR_BRIDGE_PATH = prevBridgePath;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CLI --http completes stdin handshake, serves MCP, and exits cleanly on stdin EOF', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-http-cli-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, makeSeedBytes());
  const internalToken = crypto.randomBytes(32).toString('hex');

  const child = spawn(process.execPath, [bundlePath, '--http', '--port', '0'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MYOKR_DATA_PATH: dataPath,
      MYOKR_BRIDGE_PATH: path.join(dir, 'missing-bridge'),
    },
  });

  try {
    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.stdin.write(`${JSON.stringify({ internalToken })}\n`);
    const readyLine = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ready line. stderr=${stderrBuf}`)), 5_000);
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl).trim());
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early with code ${code}. stderr=${stderrBuf}`));
      });
    });

    const ready = JSON.parse(readyLine) as { event: string; host: string; port: number };
    assert.equal(ready.event, 'ready');
    assert.equal(ready.host, '127.0.0.1');
    assert.ok(ready.port > 0);

    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ready.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${internalToken}` } },
    });
    const client = new Client({ name: 'http-cli-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 30);
    await client.close();
    await transport.close();

    const exitCode = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(-1);
      }, 5_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});
