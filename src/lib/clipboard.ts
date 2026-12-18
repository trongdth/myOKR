import { writeText } from '@tauri-apps/plugin-clipboard-manager';

/** The Settings UI only ever writes to the clipboard. It never reads it. */
export async function copyTextToClipboard(text: string): Promise<void> {
  await writeText(text);
}
