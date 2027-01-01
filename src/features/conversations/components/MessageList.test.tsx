import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { downloadUrl } from '@lib/utils/download-url.js';
import { FileAttachment, MessageList } from './MessageList';

const mocks = vi.hoisted(() => ({
  createConversationFileObjectUrl: vi.fn(),
  calls: vi.fn((): object[] => []),
}));

vi.mock('@stores/files-store', () => ({
  createConversationFileObjectUrl: mocks.createConversationFileObjectUrl,
}));
vi.mock('@stores/conversation/conversation-store', () => ({
  getConversationState: () => ({
    conversationId: 'c1',
    myUserId: 'me',
    messages: [
      ...mocks.calls(),
      {
        id: 'm1',
        type: 'user',
        senderId: 'me',
        text: 'hi',
        status: 'sent',
        sentAt: 1000,
        reactions: [],
      },
    ],
  }),
  persistMyReaction: vi.fn(),
  selectedConversation: () => ({
    kind: 'direct',
    members: [{ user_id: 'peer', display_name: 'Peer', last_read_at: 2000 }],
  }),
}));
const [roomState, setRoomState] = createSignal('idle');
vi.mock('@shared/p2p-context.js', () => ({
  useP2PContext: () => ({ state: roomState }),
}));
vi.mock('@features/call', () => ({
  StartCallButton: (props: { calleeId: string }) => (
    <button>{props.calleeId}</button>
  ),
}));
const [ownProfile, setOwnProfile] = createSignal<{
  shareReadReceipts: boolean;
} | null>(null);
vi.mock('@stores/user-profile-store', () => ({
  getLoggedInUserProfile: () => ownProfile(),
}));
vi.mock('@lib/utils/download-url.js', () => ({
  downloadUrl: vi.fn(async () => true),
}));
vi.mock('@shared/i18n', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useI18n: () => ({ locale: () => 'en', t: (key: string) => key }),
}));

const file = {
  type: 'file',
  fileName: 'HangVidURinger.apk',
  fileSize: 1024,
  mimeType: 'application/vnd.android.package-archive',
  storage: { provider: 'r2', bucket: 'files', key: 'k' },
} as const;

describe('MessageList read checkmark', () => {
  afterEach(cleanup);

  it("shows only while the user's own read receipts are known to be on", () => {
    setOwnProfile(null);
    render(() => <MessageList />);
    const checkmark = () =>
      screen.queryByRole('img', { name: 'conversation.read' });
    expect(checkmark()).toBeNull();

    setOwnProfile({ shareReadReceipts: true });
    expect(checkmark()).not.toBeNull();

    setOwnProfile({ shareReadReceipts: false });
    expect(checkmark()).toBeNull();
  });
});

describe('MessageList missed calls', () => {
  afterEach(() => {
    cleanup();
    mocks.calls.mockReset();
    setRoomState('idle');
  });

  it('offers callbacks only for incoming busy calls and only outside a call', () => {
    mocks.calls.mockReturnValue(
      ['me', 'peer'].map((callerUId, id) => ({
        id: String(id),
        type: 'system',
        systemType: 'call.busy',
        senderId: callerUId,
        callerUId,
        sentAt: id,
      })),
    );
    setRoomState('joined');
    render(() => <MessageList />);
    expect(screen.getByText('conversation.call_busy_named')).toBeTruthy();
    expect(screen.queryByText('notification.missed.call_back')).toBeNull();

    setRoomState('idle');
    expect(screen.getAllByRole('button', { name: 'peer' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'me' })).toBeNull();
  });
});

describe('FileAttachment', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override revokeObjectURL = vi.fn();
      },
    );
  });

  afterEach(() => {
    cleanup();
    mocks.createConversationFileObjectUrl.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('lets the user retry a failed image download without a preview', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.createConversationFileObjectUrl
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce('blob:photo');
    const photo = { ...file, fileName: 'photo.jpg', mimeType: 'image/jpeg' };
    const onContentGrow = vi.fn();
    render(() => (
      <FileAttachment file={photo} url={null} onContentGrow={onContentGrow} />
    ));

    const link = screen.getByTitle('photo.jpg');
    fireEvent.click(link);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'conversation.file_download_failed',
    );
    const retry = screen.getByRole('button', { name: 'conversation.retry' });
    retry.focus();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(link);
    expect(onContentGrow).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(link.hasAttribute('aria-busy')).toBe(false));
    expect(mocks.createConversationFileObjectUrl).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:photo');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows progress and ignores repeat clicks while a download runs', async () => {
    let finish!: (url: string) => void;
    mocks.createConversationFileObjectUrl.mockImplementation(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    render(() => (
      <FileAttachment file={file} url={null} onContentGrow={() => {}} />
    ));

    const link = screen.getByTitle('HangVidURinger.apk');
    fireEvent.click(link);
    fireEvent.click(link);

    expect(mocks.createConversationFileObjectUrl).toHaveBeenCalledTimes(1);
    expect(link.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe(
      'shared.downloading',
    );

    finish('blob:done');
    await vi.waitFor(() => expect(link.hasAttribute('aria-busy')).toBe(false));
    expect(screen.queryByRole('status')).toBeNull();
  });

  describe('videos', () => {
    const video = { ...file, fileName: 'clip.mp4', mimeType: 'video/mp4' };
    const playButton = () =>
      screen.queryByRole('button', { name: 'conversation.play_video' });

    it('loads and plays in place when pressed, then frees the video', async () => {
      mocks.createConversationFileObjectUrl.mockResolvedValue('blob:video');
      const { container, unmount } = render(() => (
        <FileAttachment
          file={video}
          url='blob:thumbnail'
          onContentGrow={() => {}}
        />
      ));
      expect(mocks.createConversationFileObjectUrl).not.toHaveBeenCalled();
      fireEvent.click(playButton()!);

      await vi.waitFor(() =>
        expect(container.querySelector('video')?.src).toBe('blob:video'),
      );
      unmount();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:video');
    });

    it('explains load and playback problems and can be pressed again', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mocks.createConversationFileObjectUrl
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce('blob:video');
      const { container } = render(() => (
        <FileAttachment file={video} url={null} onContentGrow={() => {}} />
      ));

      fireEvent.click(playButton()!);
      expect((await screen.findByRole('alert')).textContent).toBe(
        'conversation.video_load_failed',
      );
      fireEvent.click(playButton()!);
      await vi.waitFor(() =>
        expect(container.querySelector('video')).not.toBeNull(),
      );
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.error(container.querySelector('video')!);
      expect(screen.getByRole('alert').textContent).toBe(
        'conversation.video_play_failed',
      );
      expect(playButton()).not.toBeNull();
    });

    it('downloads the video rather than its thumbnail', async () => {
      mocks.createConversationFileObjectUrl.mockResolvedValue('blob:video');
      render(() => (
        <FileAttachment
          file={video}
          url='blob:thumbnail'
          onContentGrow={() => {}}
        />
      ));
      fireEvent.click(screen.getByTitle('clip.mp4'));
      await vi.waitFor(() =>
        expect(downloadUrl).toHaveBeenCalledWith('blob:video', 'clip.mp4'),
      );
    });

    it('offers neither playback nor download when the message failed', () => {
      render(() => (
        <FileAttachment
          file={video}
          url={null}
          unavailable
          onContentGrow={() => {}}
        />
      ));
      expect(screen.getByText('clip.mp4')).toBeTruthy();
      expect(playButton()).toBeNull();
      expect(screen.queryByTitle('clip.mp4')).toBeNull();
    });
  });
});
