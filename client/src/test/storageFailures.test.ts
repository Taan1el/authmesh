// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Policy } from '../../../shared/policy-file.js';
import { isQuotaError, QUOTA_MESSAGE, storageWriteError, WRITE_FAILED_MESSAGE } from '../local/storageProblem.js';

const policy: Policy = {
  tenant: 'Example Org',
  roles: [
    { name: 'admin', description: '', permissions: ['users:*'] },
    { name: 'reader', description: '', permissions: ['users:read'] },
  ],
  members: [{ email: 'ada@example.test', name: 'Ada', role: 'admin', status: 'active' }],
};

const quota = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError');

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock('../local/workspace.js');
  vi.stubGlobal('indexedDB', new IDBFactory());
});

describe('describing storage failures', () => {
  it('recognises a full quota under every name browsers use', () => {
    expect(isQuotaError(new DOMException('x', 'QuotaExceededError'))).toBe(true);
    expect(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError({ code: 1014 })).toBe(true);
    expect(isQuotaError(new Error('boom'))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });

  it('tells the person to export a backup and free space for a quota error, and to export a backup for any other write failure', () => {
    expect(storageWriteError(quota()).message).toBe(QUOTA_MESSAGE);
    expect(QUOTA_MESSAGE).toMatch(/Export a backup/);
    expect(QUOTA_MESSAGE).toMatch(/free up space/);
    expect(storageWriteError(new Error('disk')).message).toBe(WRITE_FAILED_MESSAGE);
    expect(WRITE_FAILED_MESSAGE).toMatch(/Export a backup/);
    expect(storageWriteError(new Error('x')).quota).toBe(false);
    expect(storageWriteError(quota()).quota).toBe(true);
  });
});

describe('a failed save', () => {
  async function loadWithFailingSaves(error: unknown) {
    let fail = false;
    vi.doMock('../local/workspace.js', async (importOriginal) => {
      const real = await importOriginal<typeof import('../local/workspace.js')>();
      return {
        ...real,
        saveWorkspace: (...args: Parameters<typeof real.saveWorkspace>) => (fail ? Promise.reject(error) : real.saveWorkspace(...args)),
      };
    });
    const store = await import('../local/policyWorkspace.js');
    await store.initializeWorkspace();
    await store.replaceWorkspace(policy, policy);
    return { store, failNow: () => { fail = true; }, recover: () => { fail = false; } };
  }

  it('keeps the change on the page, says what to do, and saves everything on the next try', async () => {
    const { store, failNow, recover } = await loadWithFailingSaves(quota());
    failNow();
    const drop = (current: Policy): Policy => ({ ...current, roles: current.roles.filter((role) => role.name !== 'reader') });
    await expect(store.updatePolicy(drop)).rejects.toMatchObject({ name: 'StorageWriteError', message: QUOTA_MESSAGE, quota: true });

    // The in-memory policy has the change and the status says it was not saved.
    expect(store.workspaceState().policy?.roles.map((role) => role.name)).toEqual(['admin']);
    expect(store.workspaceState().saveError).toBe(QUOTA_MESSAGE);
    expect(store.workspaceState().unbacked).toBe(true);

    // A second edit builds on the first, and a save that works writes both.
    recover();
    await store.updatePolicy((current) => ({ ...current, members: [] }));
    expect(store.workspaceState().saveError).toBe('');
    vi.resetModules();
    vi.doUnmock('../local/workspace.js');
    const fresh = await import('../local/policyWorkspace.js');
    await fresh.initializeWorkspace();
    expect(fresh.workspaceState().policy?.roles.map((role) => role.name)).toEqual(['admin']);
    expect(fresh.workspaceState().policy?.members).toEqual([]);
  });

  it('keeps the old workspace when an import cannot be saved', async () => {
    const { store, failNow } = await loadWithFailingSaves(new Error('disk full'));
    failNow();
    const other: Policy = { tenant: 'Other', roles: [{ name: 'guest', description: '', permissions: ['docs:read'] }], members: [] };
    await expect(store.replaceWorkspace(other, other)).rejects.toMatchObject({ message: WRITE_FAILED_MESSAGE });
    expect(store.workspaceState().policy?.tenant).toBe('Example Org');
  });

  it('still lets a backup be marked when the browser refuses the write', async () => {
    const { store, failNow } = await loadWithFailingSaves(quota());
    await store.updatePolicy((current) => ({ ...current, tenant: 'Renamed' }));
    expect(store.workspaceState().unbacked).toBe(true);
    failNow();
    await store.markBackedUp();
    expect(store.workspaceState().unbacked).toBe(false);
    expect(store.workspaceState().saveError).toBe(QUOTA_MESSAGE);
  });

  it('says nothing was removed when clearing fails', async () => {
    const { store } = await loadWithFailingSaves(quota());
    vi.doMock('../local/workspace.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../local/workspace.js')>()),
      clearWorkspace: () => Promise.reject(quota()),
    }));
    vi.resetModules();
    const other = await import('../local/policyWorkspace.js');
    await other.initializeWorkspace();
    await expect(other.removeWorkspace()).rejects.toMatchObject({ message: expect.stringMatching(/Nothing was removed/) });
    void store;
  });
});

describe('persistent storage', () => {
  it('asks the browser once, after the first save that works, and shows the answer', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persist } });
    const store = await import('../local/policyWorkspace.js');
    await store.initializeWorkspace();
    expect(persist).not.toHaveBeenCalled();
    expect(store.workspaceState().persistence).toBe('unknown');

    await store.replaceWorkspace(policy, policy);
    await vi.waitFor(() => expect(store.workspaceState().persistence).toBe('granted'));
    await store.updatePolicy((current) => ({ ...current, tenant: 'Again' }));
    await store.updatePolicy((current) => ({ ...current, tenant: 'And again' }));
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('does not ask when the save fails', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persist } });
    vi.doMock('../local/workspace.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../local/workspace.js')>()),
      saveWorkspace: () => Promise.reject(quota()),
    }));
    const store = await import('../local/policyWorkspace.js');
    await store.initializeWorkspace();
    await expect(store.replaceWorkspace(policy, policy)).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
  });

  it('records a refusal, a thrown error and a browser with no support', async () => {
    for (const [storage, expected] of [
      [{ persist: async () => false }, 'denied'],
      [{ persist: async () => { throw new Error('blocked'); } }, 'denied'],
      [undefined, 'unsupported'],
    ] as const) {
      vi.resetModules();
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('navigator', { storage });
      const store = await import('../local/policyWorkspace.js');
      await store.initializeWorkspace();
      await store.replaceWorkspace(policy, policy);
      await vi.waitFor(() => expect(store.workspaceState().persistence).toBe(expected));
    }
  });

  it('reads, without asking, that a saved workspace is already protected', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persist, persisted: async () => true } });
    let store = await import('../local/policyWorkspace.js');
    await store.initializeWorkspace();
    await store.replaceWorkspace(policy, policy);
    vi.resetModules();
    persist.mockClear();
    store = await import('../local/policyWorkspace.js');
    await store.initializeWorkspace();
    await vi.waitFor(() => expect(store.workspaceState().persistence).toBe('granted'));
    expect(persist).not.toHaveBeenCalled();
  });
});

describe('IndexedDB connections', () => {
  it('closes its connection when another tab upgrades the database, so the upgrade is not blocked', async () => {
    const storage = await import('../local/workspace.js');
    await storage.saveWorkspace({ n: 1 });

    const outcome = await new Promise<string>((resolve) => {
      const request = indexedDB.open('authmesh-local', 2);
      request.onblocked = () => resolve('blocked');
      request.onsuccess = () => { request.result.close(); resolve('opened'); };
      request.onerror = () => resolve('error');
    });
    expect(outcome).toBe('opened');
  });

  it('reports a blocked upgrade as a message that says what to do', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request: Record<string, any> = {};
        setTimeout(() => request.onblocked?.(), 0);
        return request;
      },
    });
    const storage = await import('../local/workspace.js');
    await expect(storage.loadWorkspace()).rejects.toThrow('Close other AuthMesh tabs to update browser storage.');
  });
});
