/**
 * What went wrong when the browser refused to store something, in words a
 * person can act on. Shared by the IndexedDB workspace and the localStorage
 * sample data, so every storage failure ends in the same advice: the changes
 * are still on the page, export a backup, free space.
 */

/** A write to browser storage failed. The message is safe to show as it is. */
export class StorageWriteError extends Error {
  readonly quota: boolean;
  constructor(message: string, quota: boolean, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageWriteError';
    this.quota = quota;
  }
}

/** QuotaExceededError under its several names: the standard one, Firefox's, and the legacy codes. */
export function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22 || code === 1014;
}

export const QUOTA_MESSAGE =
  'This browser has no room left to save your changes. They are still on this page. Export a backup file, free up space in the browser, then try again.';
export const WRITE_FAILED_MESSAGE =
  'This browser could not save your changes. They are still on this page. Export a backup file so nothing is lost, then try again.';
export const CLEAR_FAILED_MESSAGE = 'This browser could not clear the workspace. Nothing was removed. Try again.';

/** Describes a failed write. `clearing` is for deletes, where the data is not on the page to export. */
export function storageWriteError(error: unknown, clearing = false): StorageWriteError {
  if (error instanceof StorageWriteError) return error;
  const quota = isQuotaError(error);
  const message = clearing ? CLEAR_FAILED_MESSAGE : quota ? QUOTA_MESSAGE : WRITE_FAILED_MESSAGE;
  return new StorageWriteError(message, quota, { cause: error });
}

type Listener = () => void;
const listeners = new Set<Listener>();
let current = '';

/** The standing message about the sample data (localStorage), or an empty string when its last save worked. */
export function sampleStorageProblem(): string {
  return current;
}

export function subscribeStorageProblem(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function set(message: string): void {
  if (message === current) return;
  current = message;
  listeners.forEach((listener) => listener());
}

export function reportSampleStorageProblem(error: unknown): void {
  set(storageWriteError(error).message);
}

export function clearSampleStorageProblem(): void {
  set('');
}
