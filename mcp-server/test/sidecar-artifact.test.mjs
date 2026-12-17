import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Automerge from '@automerge/automerge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const binariesDir = path.join(root, 'src-tauri', 'binaries');

function resolveArtifact() {
  let triple = process.env.TAURI_ENV_TARGET_TRIPLE?.trim();
  if (!triple) {
    try {
      triple = execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim();
    } catch {
      triple = '';
    }
  }
  if (triple) {
    const conventional = path.join(binariesDir, `myokr-mcp-${triple}${process.platform === 'win32' ? '.exe' : ''}`);
    if (existsSync(conventional)) return conventional;
  }
  if (existsSync(binariesDir)) {
    const candidates = readdirSync(binariesDir).filter((name) => name.startsWith('myokr-mcp-'));
    if (candidates.length === 1) return path.join(binariesDir, candidates[0]);
  }
  throw new Error('No standalone myokr-mcp sidecar found. Run "npm run mcp:sidecar:build" first.');
}

function minimalSeedBytes() {
  let doc = Automerge.init();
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

function nodeFreePath() {
  if (process.platform === 'win32') {
    const rootDir = process.env.SystemRoot || 'C:\\Windows';
    return `${rootDir}\\System32`;
  }
  // Neither directory normally contains Node, so this proves the executable
  // does not need an external Node runtime.
  return '/usr/bin:/bin';
}

test('standalone sidecar reports its version without Node on PATH', () => {
  const artifact = resolveArtifact();
  const result = spawnSync(artifact, ['--version'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: process.env.HOME || os.homedir(),
      PATH: nodeFreePath(),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\d+\.\d+\.\d+/);
});

test('standalone sidecar initializes MCP and reads an Automerge fixture without Node on PATH', async () => {
  const artifact = resolveArtifact();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myokr-sidecar-artifact-'));
  const dataPath = path.join(dir, 'myokr-data.automerge');
  await fs.writeFile(dataPath, minimalSeedBytes());

  const transport = new StdioClientTransport({
    command: artifact,
    args: [],
    env: {
      ...process.env,
      HOME: process.env.HOME || os.homedir(),
      PATH: nodeFreePath(),
      MYOKR_DATA_PATH: dataPath,
      MYOKR_BRIDGE_PATH: path.join(dir, 'no-bridge'),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'sidecar-artifact-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(listed.tools.length >= 30, 'expected the full MCP tool surface');
    const result = await client.callTool({
      name: 'plan_list_cycles',
      arguments: { today: '2026-12-15' },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const text = result.content.find((item) => item.type === 'text')?.text;
    const payload = JSON.parse(text);
    assert.equal(payload.cycles[0].id, 'cycle-dec-2026');
    assert.equal(payload.cycles[0].name, 'December 2026');
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
