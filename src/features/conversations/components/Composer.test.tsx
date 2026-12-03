import { cleanup, render, screen } from '@solidjs/testing-library';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { Composer } from './Composer';

const mocks = vi.hoisted(() => ({
  state: { draft: '', sending: false, preparingFile: true },
}));

vi.mock('../../../stores/conversation/conversation-store', () => ({
  getConversationState: () => mocks.state,
  sendMessage: vi.fn(),
  setConversationDraft: vi.fn(),
}));
vi.mock('@shared/i18n', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('Composer', () => {
  afterEach(cleanup);

  it('shows a spinner on the disabled attach button while a file is sent', () => {
    render(() => <Composer onFiles={() => {}} />);

    const attach = screen.getByRole('button', {
      name: 'conversation.attach_file',
    });
    expect(attach.hasAttribute('disabled')).toBe(true);
    expect(attach.getAttribute('aria-busy')).toBe('true');
    expect(attach.querySelector('[role="status"]')).not.toBeNull();
  });
});
