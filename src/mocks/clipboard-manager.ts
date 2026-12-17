export async function writeText(text: string): Promise<void> {
  if (window.__mockClipboardShouldFail) {
    throw new Error('Clipboard is unavailable in this test.');
  }
  window.__mockClipboardText = text;
}
