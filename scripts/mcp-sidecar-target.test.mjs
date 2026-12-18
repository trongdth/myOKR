import assert from 'node:assert/strict';
import test from 'node:test';
import { sidecarExtensionForTriple } from './mcp-sidecar-target.mjs';

test('sidecar extension follows the target OS rather than the Windows build host', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
  try {
    assert.equal(sidecarExtensionForTriple('x86_64-unknown-linux-gnu'), '');
    assert.equal(sidecarExtensionForTriple('aarch64-apple-darwin'), '');
    assert.equal(sidecarExtensionForTriple('x86_64-pc-windows-msvc'), '.exe');
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});
