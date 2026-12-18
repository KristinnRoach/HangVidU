import { cleanup, render, screen } from '@solidjs/testing-library';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { Composer } from './Composer';

const mocks = vi.hoisted(() => ({
  state: { draft: '', sending: false, preparingFile: true },
  offline: false,
  sendMessage: vi.fn(),
}));

vi.mock('../../../stores/connectivity-store', () => ({
  isOffline: () => mocks.offline,
}));

vi.mock('../../../stores/conversation/conversation-store', () => ({
  getConversationState: () => mocks.state,
  sendMessage: mocks.sendMessage,
  setConversationDraft: vi.fn(),
}));
vi.mock('@shared/i18n', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('Composer', () => {
  beforeEach(() => {
    mocks.state = { draft: '', sending: false, preparingFile: true };
    mocks.offline = false;
    vi.clearAllMocks();
  });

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

  it('keeps the draft editable while disabling send and attach offline', () => {
    mocks.state = { draft: 'hello', sending: false, preparingFile: false };
    mocks.offline = true;

    const { container } = render(() => <Composer onFiles={() => {}} />);

    const textarea = screen.getByRole('textbox');
    const attach = screen.getByRole('button', {
      name: 'conversation.attach_file',
    });
    const send = screen.getByRole('button', { name: 'conversation.send' });

    expect(textarea.hasAttribute('disabled')).toBe(false);
    expect(attach.hasAttribute('disabled')).toBe(true);
    expect(send.hasAttribute('disabled')).toBe(true);

    const form = container.querySelector('form');
    form?.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps send and attach enabled when online with a draft', () => {
    mocks.state = { draft: 'hello', sending: false, preparingFile: false };
    mocks.offline = false;

    render(() => <Composer onFiles={() => {}} />);

    expect(
      screen
        .getByRole('button', { name: 'conversation.attach_file' })
        .hasAttribute('disabled'),
    ).toBe(false);
    expect(
      screen
        .getByRole('button', { name: 'conversation.send' })
        .hasAttribute('disabled'),
    ).toBe(false);
  });
});
