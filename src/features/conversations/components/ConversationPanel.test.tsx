import { cleanup, fireEvent, render, waitFor } from '@solidjs/testing-library';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { ConversationPanel } from './ConversationPanel';

vi.mock('@stores/conversation/conversation-store', () => ({
  getConversationState: () => ({
    conversationId: 'room',
    history: 'ready',
    draft: '',
    compressionProgress: null,
    messages: [],
  }),
  markActiveConversationRead: vi.fn(),
  sendFileMessage: async () => 'too-large',
}));
vi.mock('./MessageList', () => ({ MessageList: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  [
    'video/mp4',
    'This video exceeds the 20 MB limit. Trim it or choose a smaller video.',
  ],
  ['application/pdf', 'Choose a smaller file.'],
])('gives size guidance for %s', async (type, message) => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const { container } = render(() => <ConversationPanel visible />);
  fireEvent.change(container.querySelector('input[type=file]')!, {
    target: { files: [new File(['x'], 'upload', { type })] },
  });
  await waitFor(() => expect(alert).toHaveBeenCalledWith(message));
});
