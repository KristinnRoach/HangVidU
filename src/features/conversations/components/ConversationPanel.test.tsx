import { cleanup, render } from '@solidjs/testing-library';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import type { ConnectivityStatus } from '@stores/connectivity-store';

const mocks = vi.hoisted(() => ({
  status: 'online' as ConnectivityStatus,
  state: {
    conversationId: 'conv-1',
    myUserId: 'me',
    draft: '',
    messages: [],
    sending: false,
    preparingFile: false,
    history: 'error',
    historyError: new Error('signal timed out'),
  },
  retryLoadMessages: vi.fn(),
  sendFileMessage: vi.fn(),
  onDropCallback: null as ((files: File[]) => void) | null,
}));

vi.mock('@stores/connectivity-store', () => ({
  connectivityStatus: () => mocks.status,
  isOffline: () => mocks.status === 'offline',
}));

vi.mock('../../../stores/conversation/conversation-store', () => ({
  getConversationState: () => mocks.state,
  markActiveConversationRead: vi.fn(),
  retryLoadMessages: mocks.retryLoadMessages,
  sendFileMessage: mocks.sendFileMessage,
}));

vi.mock('@shared/utils/ui-utils/onFilePaste.js', () => ({
  onFilePaste: () => () => {},
  acceptsFilePasteTarget: () => true,
}));

vi.mock('@shared/utils/ui-utils/fileDrop/onFileDrop.solid.js', () => ({
  fileDrop: (
    _el: HTMLElement,
    accessor: () => { onDrop: (f: File[]) => void },
  ) => {
    mocks.onDropCallback = accessor().onDrop;
  },
}));

vi.mock('@shared/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('./MessageList', () => ({
  MessageList: () => document.createElement('div'),
}));

vi.mock('./Composer', () => ({
  Composer: () => document.createElement('form'),
}));

describe('ConversationPanel connectivity states', () => {
  beforeEach(() => {
    mocks.status = 'online';
    mocks.onDropCallback = null;
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('shows offline, unreachable, and generic copy for history load errors', async () => {
    const { ConversationPanel } = await import('./ConversationPanel');

    mocks.status = 'offline';
    const offline = render(() => <ConversationPanel visible={true} />);
    expect(
      offline.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('connectivity.load_error_offline');
    offline.unmount();

    mocks.status = 'unreachable';
    const unreachable = render(() => <ConversationPanel visible={true} />);
    expect(
      unreachable.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('connectivity.load_error_unreachable');
    unreachable.unmount();

    mocks.status = 'online';
    const generic = render(() => <ConversationPanel visible={true} />);
    expect(
      generic.container.querySelector('[role="alert"]')?.textContent,
    ).toContain('conversation.load_error');
    generic.unmount();
  });

  it('blocks file drops while offline', async () => {
    const { ConversationPanel } = await import('./ConversationPanel');
    mocks.status = 'offline';

    render(() => <ConversationPanel visible={true} />);
    mocks.onDropCallback?.([
      new File(['hi'], 'note.txt', { type: 'text/plain' }),
    ]);

    expect(mocks.sendFileMessage).not.toHaveBeenCalled();
  });

  it('stops a multi-file drop when the browser goes offline mid-batch', async () => {
    const { ConversationPanel } = await import('./ConversationPanel');
    mocks.sendFileMessage.mockImplementation(async () => {
      mocks.status = 'offline';
      return 'sent';
    });

    render(() => <ConversationPanel visible={true} />);
    mocks.onDropCallback?.([
      new File(['a'], 'a.txt', { type: 'text/plain' }),
      new File(['b'], 'b.txt', { type: 'text/plain' }),
    ]);
    await vi.waitFor(() =>
      expect(mocks.sendFileMessage).toHaveBeenCalledTimes(1),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.sendFileMessage).toHaveBeenCalledTimes(1);
  });
});
