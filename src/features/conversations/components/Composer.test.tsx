import { createSignal } from 'solid-js';
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { Composer } from './Composer';

const [offline, setOffline] = createSignal(false);

const mocks = vi.hoisted(() => ({
  state: {
    draft: '',
    sending: false,
    preparingFile: true,
    compressionProgress: null as number | null,
  },
  sendMessage: vi.fn(),
  cancelFileSend: vi.fn(),
}));

vi.mock('@stores/connectivity-store', () => ({
  isOffline: () => offline(),
}));

vi.mock('../../../stores/conversation/conversation-store', () => ({
  getConversationState: () => mocks.state,
  cancelFileSend: mocks.cancelFileSend,
  sendMessage: mocks.sendMessage,
  setConversationDraft: vi.fn(),
}));
vi.mock('@shared/i18n', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('Composer', () => {
  beforeEach(() => {
    mocks.state = {
      draft: '',
      sending: false,
      preparingFile: true,
      compressionProgress: null,
    };
    setOffline(false);
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('offers to cancel while a file is prepared, even offline', () => {
    setOffline(true);
    render(() => <Composer onFiles={() => {}} />);

    const cancel = screen.getByRole('button', {
      name: 'conversation.cancel_file',
    });
    const status = screen.getByRole('status', { name: 'shared.sending' });
    expect(cancel.contains(status)).toBe(false);
    fireEvent.click(cancel);
    expect(mocks.cancelFileSend).toHaveBeenCalledOnce();
  });

  it('cannot cancel once the message itself is being sent', () => {
    mocks.state.sending = true;
    render(() => <Composer onFiles={() => {}} />);

    const attach = screen.getByRole('button', {
      name: 'conversation.attach_file',
    });
    expect(attach.hasAttribute('disabled')).toBe(true);
  });

  it('shows progress while a video is compressed', () => {
    mocks.state.compressionProgress = 0.429;
    render(() => <Composer onFiles={() => {}} />);

    const progress = screen.getByRole('progressbar', {
      name: 'conversation.compressing_video',
    });
    expect(progress.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.queryByRole('status')).toBeNull();
    const draft = screen.getByRole('textbox');
    expect(draft.hasAttribute('disabled')).toBe(false);
    expect(draft.getAttribute('placeholder')).toBe(
      'conversation.compressing_video 42%',
    );
  });

  it('keeps the draft editable while disabling send and attach offline', () => {
    mocks.state = {
      draft: 'hello',
      sending: false,
      preparingFile: false,
      compressionProgress: null,
    };

    const { container } = render(() => <Composer onFiles={() => {}} />);

    const textarea = screen.getByRole('textbox');
    const attach = screen.getByRole('button', {
      name: 'conversation.attach_file',
    });
    const send = screen.getByRole('button', { name: 'conversation.send' });

    expect(attach.hasAttribute('disabled')).toBe(false);
    expect(send.hasAttribute('disabled')).toBe(false);

    setOffline(true);
    expect(textarea.hasAttribute('disabled')).toBe(false);
    expect(attach.hasAttribute('disabled')).toBe(true);
    expect(send.hasAttribute('disabled')).toBe(true);

    container
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});
