import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessTester } from '../components/AccessTester';
import { ApiKeyVault } from '../components/ApiKeyVault';
import { MemberDialog, RoleDialog } from '../components/PolicyEditors';
import { UserDirectory } from '../components/UserDirectory';
import type { Policy } from '../../../shared/policy-file';
import { axe } from './axe';

afterEach(() => cleanup());

const policy: Policy = {
  tenant: 'Example Org',
  roles: [
    { name: 'owner', description: '', permissions: ['*'] },
    { name: 'reader', description: '', permissions: ['users:read'] },
  ],
  members: [{ email: 'rita@example.test', name: 'Rita', role: 'reader', status: 'active' }],
};

function summary() {
  return screen.getByText('There is a problem').closest('.error-summary') as HTMLElement;
}

describe('Add member form', () => {
  it('shows an error summary that takes focus, links to the field, keeps the value and names the fix', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const { container } = render(<MemberDialog policy={policy} onSave={onSave} onClose={vi.fn()} />);
    const email = screen.getByLabelText('Email');
    await user.type(email, 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Add member' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(summary()).toHaveFocus();
    const link = within(summary()).getByRole('link', { name: 'Enter an email address such as name@example.com.' });
    expect(link).toHaveAttribute('href', '#member-email-input');
    // The same text sits beside the field, and the field says it is invalid and points at it.
    expect(document.getElementById('member-email-error')).toHaveTextContent('Enter an email address such as name@example.com.');
    expect(email).toHaveAttribute('aria-invalid', 'true');
    expect(email).toHaveAttribute('aria-describedby', 'member-email-error');
    // What was typed is still there.
    expect(email).toHaveValue('not-an-email');
    expect(await axe(container)).toHaveNoViolations();

    await user.click(link);
    expect(email).toHaveFocus();
  });

  it('puts "Error: " in front of the page title while the summary shows', async () => {
    document.title = 'AuthMesh';
    const user = userEvent.setup();
    render(<MemberDialog policy={policy} onSave={vi.fn()} onClose={vi.fn()} />);
    expect(document.title).toBe('AuthMesh');
    await user.click(screen.getByRole('button', { name: 'Add member' }));
    expect(document.title).toBe('Error: AuthMesh');
    await user.type(screen.getByLabelText('Email'), 'new@example.test');
    await waitFor(() => expect(document.title).toBe('AuthMesh'));
  });

  it('shows the reason when saving fails and keeps what was typed', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockRejectedValue(new Error('This browser has no room left to save your changes. Export a backup file.'));
    render(<MemberDialog policy={policy} onSave={onSave} onClose={vi.fn()} />);
    await user.type(screen.getByLabelText('Email'), 'new@example.test');
    await user.click(screen.getByRole('button', { name: 'Add member' }));
    await waitFor(() => expect(summary()).toHaveFocus());
    expect(summary()).toHaveTextContent('no room left');
    expect(screen.getByLabelText('Email')).toHaveValue('new@example.test');
  });

  it('shows the message beside the field after it is left, before any submit', async () => {
    const user = userEvent.setup();
    render(<MemberDialog policy={policy} onSave={vi.fn()} onClose={vi.fn()} />);
    await user.type(screen.getByLabelText('Email'), 'oops');
    expect(screen.queryByText('Enter an email address such as name@example.com.')).not.toBeInTheDocument();
    await user.tab();
    expect(screen.getByText('Enter an email address such as name@example.com.')).toBeInTheDocument();
    expect(screen.queryByText('There is a problem')).not.toBeInTheDocument();
  });
});

describe('Edit role form', () => {
  it('shows an error summary when the save fails, and keeps the permissions that were typed', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockRejectedValue(new Error('This browser could not save your changes. Export a backup file so nothing is lost.'));
    render(<RoleDialog policy={policy} role={policy.roles[1]} onSave={onSave} onClose={vi.fn()} />);
    await user.type(screen.getByLabelText('Permissions'), '{Enter}audit:read');
    await user.click(screen.getByRole('button', { name: 'Save role' }));
    await waitFor(() => expect(summary()).toHaveFocus());
    expect(within(summary()).getByRole('link')).toHaveAttribute('href', '#role-permissions-input');
    expect(screen.getByLabelText('Permissions')).toHaveValue('users:read\naudit:read');
  });
});

describe('Invite member form', () => {
  const users: any[] = [];

  it('lists every missing field in a summary instead of failing silently', async () => {
    const user = userEvent.setup();
    const onCreateUser = vi.fn();
    const { container } = render(<UserDirectory users={users} onUpdateRole={vi.fn()} onToggleStatus={vi.fn()} onCreateUser={onCreateUser} />);
    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));

    expect(onCreateUser).not.toHaveBeenCalled();
    expect(summary()).toHaveFocus();
    const links = within(summary()).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['#invite-name-input', '#invite-email-input']);
    expect(screen.getByLabelText('Full name')).toHaveAttribute('aria-invalid', 'true');
    expect(await axe(container)).toHaveNoViolations();

    await user.click(links[1]);
    expect(screen.getByLabelText('Email')).toHaveFocus();
  });

  it('shows what the server refused, keeps the values and lets them be sent again', async () => {
    const user = userEvent.setup();
    const onCreateUser = vi.fn()
      .mockRejectedValueOnce(new Error('a user with this email already exists'))
      .mockResolvedValueOnce(undefined);
    render(<UserDirectory users={users} onUpdateRole={vi.fn()} onToggleStatus={vi.fn()} onCreateUser={onCreateUser} />);
    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    await user.type(screen.getByLabelText('Full name'), 'Kaspar Kuus');
    await user.type(screen.getByLabelText('Email'), 'kaspar@example.test');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));

    await waitFor(() => expect(summary()).toHaveFocus());
    expect(summary()).toHaveTextContent('a user with this email already exists');
    expect(screen.getByLabelText('Full name')).toHaveValue('Kaspar Kuus');
    expect(screen.getByLabelText('Email')).toHaveValue('kaspar@example.test');

    await user.clear(screen.getByLabelText('Email'));
    await user.type(screen.getByLabelText('Email'), 'kaspar.kuus@example.test');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onCreateUser).toHaveBeenLastCalledWith({ name: 'Kaspar Kuus', email: 'kaspar.kuus@example.test', role: 'developer', mfa_enabled: true });
  });
});

describe('Generate key form', () => {
  it('lists a missing name, no scopes and a rate limit out of range, each linked to its field', async () => {
    const user = userEvent.setup();
    const onCreateKey = vi.fn();
    const { container } = render(<ApiKeyVault apiKeys={[]} onCreateKey={onCreateKey} onRevokeKey={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Generate key/ }));
    await user.click(screen.getByLabelText('users:read'));
    await user.clear(screen.getByLabelText('Rate limit (req/min)'));
    await user.type(screen.getByLabelText('Rate limit (req/min)'), '5000');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    expect(onCreateKey).not.toHaveBeenCalled();
    expect(summary()).toHaveFocus();
    expect(within(summary()).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '#apikey-name-input',
      '#apikey-scope-users-read',
      '#apikey-rpm-input',
    ]);
    expect(screen.getByLabelText('Rate limit (req/min)')).toHaveValue(5000);
    expect(await axe(container)).toHaveNoViolations();
    await user.click(within(summary()).getByRole('link', { name: /Choose at least one scope/ }));
    expect(screen.getByLabelText('users:read')).toHaveFocus();
  });

  it('shows what the server refused and keeps the form as it was', async () => {
    const user = userEvent.setup();
    const onCreateKey = vi.fn().mockRejectedValue(new Error('Too many requests from this address (limit 60 per minute). Wait 20 seconds, then try again.'));
    render(<ApiKeyVault apiKeys={[]} onCreateKey={onCreateKey} onRevokeKey={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /Generate key/ }));
    await user.type(screen.getByLabelText('Key name'), 'Reporting');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    await waitFor(() => expect(summary()).toHaveFocus());
    expect(summary()).toHaveTextContent('Wait 20 seconds');
    expect(screen.getByLabelText('Key name')).toHaveValue('Reporting');
    expect(screen.getByRole('button', { name: 'Create key' })).toBeEnabled();
  });
});

describe('Access test form', () => {
  it('shows an error summary for an empty subject, with a link to the field', async () => {
    const user = userEvent.setup();
    render(<AccessTester policy={policy} sourceLabel="this workspace policy" />);
    await user.click(screen.getByRole('button', { name: 'Check access' }));
    expect(summary()).toHaveFocus();
    expect(within(summary()).getByRole('link', { name: 'Enter a member email or name.' })).toHaveAttribute('href', '#tester-subject');
    expect(screen.getByLabelText('Member email or name')).toHaveAttribute('aria-invalid', 'true');
    await user.type(screen.getByLabelText('Member email or name'), 'rita@example.test');
    await user.type(screen.getByLabelText('Permission'), 'users:read');
    await user.click(screen.getByRole('button', { name: 'Check access' }));
    expect(screen.queryByText('There is a problem')).not.toBeInTheDocument();
    expect(screen.getByText('Allowed')).toBeInTheDocument();
  });
});
