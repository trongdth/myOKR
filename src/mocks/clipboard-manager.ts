export async function writeText(text: string): Promise<void> {
  if (window.__mockClipboardShouldFail) {
    throw 'Clipboard is unavailable in this test.'; // Tauri rejects with a string.
  }
  window.__mockClipboardText = text;
}
