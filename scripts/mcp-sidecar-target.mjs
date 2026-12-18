export function sidecarExtensionForTriple(triple) {
  return triple.includes('windows') ? '.exe' : '';
}
