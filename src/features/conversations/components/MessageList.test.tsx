import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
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
  fileName: 'HangVidURinger.apk',
  fileSize: 1024,
  mimeType: 'application/vnd.android.package-archive',
  storage: { key: 'k' },
} as never;

describe('FileAttachment', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows progress and ignores repeat clicks while a download runs', async () => {
    let finish!: (url: string) => void;
    mocks.createConversationFileObjectUrl.mockImplementation(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    render(() => (
      <FileAttachment file={file} url={null} onImageLoad={() => {}} />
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
