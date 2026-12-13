import { Dropbox } from 'dropbox';
import { getAutomergeBinary, mergeExternalBinary, FORCE_SYNC_OVERWRITE_FLAG } from './automerge-storage';

const DROPBOX_FILE_PATH = '/myokr-data.automerge';

export {
  getDropboxAuthUrl,
  parseAuthResponse,
  exchangeDropboxCode,
} from './dropbox-oauth';

export async function validateDropboxToken(clientId: string, refreshToken: string): Promise<boolean> {
  try {
    const dbx = new Dropbox({ clientId, refreshToken });
    await dbx.usersGetCurrentAccount();
    return true;
  } catch (error) {
    console.error('Dropbox validation failed', error);
    return false;
  }
}

/**
 * Downloads the automerge file from Dropbox.
 * Returns null if the file does not exist.
 */
export async function downloadFromDropbox(clientId: string, refreshToken: string): Promise<Uint8Array | null> {
  try {
    const dbx = new Dropbox({ clientId, refreshToken });
    const response = await dbx.filesDownload({ path: DROPBOX_FILE_PATH });
    
    // Dropbox API returns fileBlob in the response for browser environments
    const fileBlob = (response.result as any).fileBlob;
    if (fileBlob) {
      // Cap the remote blob size before materializing it: a pathological/huge doc
      // would otherwise be loaded+merged synchronously on the UI thread (Automerge
      // WASM), freezing or OOM-crashing the webview on every 5-min auto-sync.
      const MAX_SYNC_BYTES = 50 * 1024 * 1024; // 50 MB — well above any realistic OKR dataset
      if (fileBlob.size > MAX_SYNC_BYTES) {
        throw new Error(`Sync aborted: remote document (${fileBlob.size} bytes) exceeds the ${MAX_SYNC_BYTES} byte cap`);
      }
      const arrayBuffer = await fileBlob.arrayBuffer();
      return new Uint8Array(arrayBuffer);
    }
    return null;
  } catch (error: any) {
    // If the file is simply not found, return null
    if (error?.error?.error_summary?.includes('path/not_found')) {
      return null;
    }
    throw error;
  }
}

/**
 * Uploads the automerge binary file to Dropbox.
 */
export async function uploadToDropbox(clientId: string, refreshToken: string, binary: Uint8Array): Promise<void> {
  try {
    const dbx = new Dropbox({ clientId, refreshToken });
    await dbx.filesUpload({
      path: DROPBOX_FILE_PATH,
      contents: binary,
      mode: { '.tag': 'overwrite' },
    });
  } catch (error) {
    console.error('Dropbox upload failed', error);
    throw error;
  }
}

/**
 * Performs a full synchronization with Dropbox:
 * 1. Downloads the remote file
 * 2. Merges it with the local document
 * 3. Uploads the merged result
 * Exception: after a local compaction (FORCE_SYNC_OVERWRITE_FLAG) the remote is
 * replaced with the local doc instead of merged — see the flag's doc comment.
 * Returns true if successful and a merge happened, false if token invalid or no remote file.
 */
export async function syncWithDropbox(clientId: string, refreshToken: string, forceUpload: boolean = false): Promise<boolean> {
  if (!clientId || !refreshToken) return false;
  try {
    // Materialize the local doc FIRST so initAndMigrateData (and any compaction,
    // which sets FORCE_SYNC_OVERWRITE_FLAG) has completed before the flag is read.
    let finalBinary: Uint8Array = await getAutomergeBinary();
    const compactedSinceLastSync = localStorage.getItem(FORCE_SYNC_OVERWRITE_FLAG) === '1';
    let merged = false;

    if (!forceUpload && !compactedSinceLastSync) {
      const remoteBinary = await downloadFromDropbox(clientId, refreshToken);
      if (remoteBinary && remoteBinary.length > 0) {
        finalBinary = await mergeExternalBinary(remoteBinary);
        merged = true;
      }
    }

    try {
      await uploadToDropbox(clientId, refreshToken, finalBinary);
    } catch (uploadError) {
      // The merge already changed the live doc. Callers announce the sync only
      // on success, so tell open views to reload now; otherwise they keep the
      // pre-merge data and can write it back over the merged edits.
      if (merged && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('myokr-data-synced'));
      }
      throw uploadError;
    }
    if (compactedSinceLastSync) {
      localStorage.removeItem(FORCE_SYNC_OVERWRITE_FLAG);
    }
    return true;
  } catch (error) {
    console.error('Sync failed:', error);
    throw error;
  }
}
