import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiKeyVault } from '../components/ApiKeyVault';
import type { ApiKey } from '../../../shared/types';
import type { Policy } from '../../../shared/policy-file';

const key: ApiKey = {
  id: 'key-1',
  name: 'CI/CD Token',
  key_prefix: 'am_live_ci_c...mock',
  scopes: ['deploy:execute'],
  created_by: 'user-1',
  rate_limit_rpm: 120,
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  created_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.clear();
});
afterEach(() => cleanup());

describe('focus after a row is deleted', () => {
  async function renderApp() {
    vi.stubEnv('VITE_DEMO_MODE', 'true');
    const { App } = await import('../App');
    const user = userEvent.setup();
    const view = render(<App />);
    await screen.findByRole('tab', { name: /Members\s*\d/ });
    await user.selectOptions(screen.getByLabelText('Data source'), 'workspace');
    await user.click(screen.getByRole('tab', { name: /^Permissions/ }));
    await user.click(await screen.findByRole('button', { name: 'Start from the sample policy' }));
    return { user, view };
  }

  it('moves focus to the roles heading after a role is deleted, never to the page', async () => {
    const { user } = await renderApp();
    await user.click(await screen.findByRole('button', { name: 'Delete role viewer' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete role' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete role viewer' })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Role permissions' })).toHaveFocus());
    expect(document.body).not.toHaveFocus();
  });

  it('moves focus to the members heading after a member is removed', async () => {
    const { user } = await renderApp();
    await user.click(screen.getByRole('tab', { name: /^Members/ }));
    const remove = (await screen.findAllByRole('button', { name: /^Remove / }))[0];
    const label = remove.getAttribute('aria-label')!;
    await user.click(remove);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove member' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Members' })).toHaveFocus());
  });

  it('returns focus to the opener when the delete is cancelled', async () => {
    const { user } = await renderApp();
    const opener = await screen.findByRole('button', { name: 'Delete role viewer' });
    await user.click(opener);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(opener).toHaveFocus();
  });
});

describe('focus after a key is revoked', () => {
  it('moves focus to the API keys heading once the Revoke button is gone', async () => {
    const user = userEvent.setup();
    const onRevokeKey = vi.fn().mockResolvedValue(true);
    render(<ApiKeyVault apiKeys={[key]} onCreateKey={vi.fn()} onRevokeKey={onRevokeKey} />);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'API keys' })).toHaveFocus());
  });

  it('leaves focus on the button when the person backs out', async () => {
    const user = userEvent.setup();
    render(<ApiKeyVault apiKeys={[key]} onCreateKey={vi.fn()} onRevokeKey={vi.fn().mockResolvedValue(false)} />);
    const button = screen.getByRole('button', { name: 'Revoke' });
    await user.click(button);
    expect(button).toHaveFocus();
  });
});

describe('storage messages in the workspace bar', () => {
  const policy: Policy = {
    tenant: 'Example Org',
    roles: [{ name: 'admin', description: '', permissions: ['*'] }],
    members: [{ email: 'ada@example.test', name: 'Ada', role: 'admin', status: 'active' }],
  };

  async function renderBar() {
    const store = await import('../local/policyWorkspace');
    const { WorkspaceBar } = await import('../components/WorkspaceBar');
    render(<WorkspaceBar samplePolicy={policy} />);
    await store.initializeWorkspace();
    return store;
  }

  it('says plainly whether the browser promised to keep the workspace', async () => {
    vi.stubGlobal('navigator', { ...navigator, storage: { persist: async () => false } });
    const store = await renderBar();
    await act(() => store.replaceWorkspace(policy, policy));
    expect(await screen.findByText(/The browser may clear this workspace when it runs low on space/)).toBeInTheDocument();
  });

  it('shows the grant when the browser agrees', async () => {
    vi.stubGlobal('navigator', { ...navigator, storage: { persist: async () => true } });
    const store = await renderBar();
    await act(() => store.replaceWorkspace(policy, policy));
    expect(await screen.findByText('The browser will keep this workspace when it clears space.')).toBeInTheDocument();
  });

  it('warns when the sample data cannot be written, and clears the warning when a write works again', async () => {
    const { DemoDatabase } = await import('../services/demoDatabase');
    const store = await import('../local/policyWorkspace');
    const { WorkspaceBar } = await import('../components/WorkspaceBar');
    render(<WorkspaceBar samplePolicy={policy} />);
    await store.initializeWorkspace();

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    const db = new DemoDatabase();
    expect(await screen.findByRole('alert')).toHaveTextContent('This browser has no room left to save your changes.');
    expect(screen.getByRole('alert')).toHaveTextContent('Export a backup file');
    expect(db.users.length).toBeGreaterThan(0);

    setItem.mockRestore();
    await act(async () => { db.persist(); });
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('shows a failed workspace save as an alert with an export action, and keeps the change on screen', async () => {
    const store = await renderBar();
    await act(() => store.replaceWorkspace(policy, policy));
    vi.doMock('../local/workspace.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../local/workspace.js')>()),
      saveWorkspace: () => Promise.reject(new DOMException('full', 'QuotaExceededError')),
    }));
    cleanup();
    vi.resetModules();
    const failing = await import('../local/policyWorkspace');
    const { WorkspaceBar } = await import('../components/WorkspaceBar');
    render(<WorkspaceBar samplePolicy={policy} />);
    await failing.initializeWorkspace();
    await act(async () => {
      await failing.updatePolicy((current) => ({ ...current, tenant: 'Renamed' })).catch(() => undefined);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('This browser has no room left to save your changes.');
    expect(within(screen.getByRole('alert')).getByRole('button', { name: 'Export a backup file' })).toBeInTheDocument();
    expect(failing.workspaceState().policy?.tenant).toBe('Renamed');
    vi.doUnmock('../local/workspace.js');
  });
});
