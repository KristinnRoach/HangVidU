import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { FileAttachment } from './MessageList';

const mocks = vi.hoisted(() => ({
  createConversationFileObjectUrl: vi.fn(),
}));

vi.mock('@stores/files-store', () => ({
  createConversationFileObjectUrl: mocks.createConversationFileObjectUrl,
}));
vi.mock('@stores/conversation/conversation-store', () => ({
  getConversationState: () => ({ conversationId: 'c1' }),
  persistMyReaction: vi.fn(),
  selectedConversation: () => null,
}));
vi.mock('@lib/utils/download-url.js', () => ({
  downloadUrl: vi.fn(async () => true),
}));
vi.mock('@shared/i18n', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

const file = {
  type: 'file',
  fileName: 'HangVidURinger.apk',
  fileSize: 1024,
  mimeType: 'application/vnd.android.package-archive',
  storage: { provider: 'r2', bucket: 'files', key: 'k' },
} as const;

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
});
