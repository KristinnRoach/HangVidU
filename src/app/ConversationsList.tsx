import { For, Show, createMemo } from 'solid-js';
import Button from '@components/Button';
import { LoadBoundary } from '@components/LoadBoundary';
import { Spinner } from '@components/Spinner';
import { useI18n } from '@shared/i18n';
import { getLoggedInUserId } from '@auth';
import { connectivityStatus } from '@stores/connectivity-store';
import {
  conversationLabel,
  conversationListSeedError,
  conversationListSeeded,
  conversationListState,
  conversationPeers,
  getLastReadAt,
  refreshConversationListState,
  shortName,
} from '@stores/conversation/conversation-list-state';
import { openConversation } from '@stores/conversation/conversation-store';
import { PresenceIndicator } from '@features/presence';
import { StartCallButton } from '@features/call';

type ConversationRow = {
  conversationId: string;
  kind: 'direct' | 'group';
  label: string | null;
  peerUserId?: string;
  hasUnread: boolean;
};

function createConversationRows() {
  return createMemo<ConversationRow[]>(() => {
    const me = getLoggedInUserId();
    const listState = conversationListState();

    return [...listState.values()]
      .flatMap((conversation) => {
        if (!conversation.kind) return [];
        const peerUserId =
          conversation.kind === 'direct'
            ? conversationPeers(conversation)[0]
            : undefined;
        const label = conversationLabel(conversation);
        const lastReadAt = getLastReadAt(conversation.conversationId);
        const hasUnread =
          Boolean(me) &&
          conversation.latestSenderId !== null &&
          conversation.latestSenderId !== me &&
          conversation.latestSentAt > lastReadAt;

        return [
          {
            row: {
              conversationId: conversation.conversationId,
              kind: conversation.kind,
              label,
              peerUserId,
              hasUnread,
            },
            sortKey: conversation.latestSentAt,
            sortLabel: (label ?? '').toLowerCase(),
          },
        ];
      })
      .sort(
        (a, b) =>
          b.sortKey - a.sortKey || a.sortLabel.localeCompare(b.sortLabel),
      )
      .map(({ row }) => row);
  });
}

export default function ConversationsList() {
  const { t } = useI18n();
  const rows = createConversationRows();

  const loadErrorMessage = () => {
    const status = connectivityStatus();
    if (status === 'offline') return t('connectivity.load_error_offline');
    if (status === 'unreachable')
      return t('connectivity.load_error_unreachable');
    return t('conversations.load_error');
  };

  return (
    <div class='conversations-container'>
      <LoadBoundary
        loading={!conversationListSeeded() && !conversationListSeedError()}
        fallback={<Spinner size='2rem' />}
        error={!conversationListSeeded() ? conversationListSeedError() : null}
        errorFallback={
          <div
            class='flex flex-col items-center gap-3 p-3 text-center'
            role='alert'
          >
            <span>{loadErrorMessage()}</span>
            <Button
              variant='secondary'
              onClick={() => void refreshConversationListState()}
            >
              {t('conversation.retry')}
            </Button>
          </div>
        }
      >
        <Show
          when={rows().length > 0}
          fallback={
            <div class='conversations-list empty'>
              <p>{t('contact.none')}</p>
            </div>
          }
        >
          <div class='conversations-list'>
            <For each={rows()}>{(row) => <ConversationRow row={row} />}</For>
          </div>
        </Show>
      </LoadBoundary>
    </div>
  );
}

/** One conversation row. DM rows get call + presence affordances. */
function ConversationRow(props: { row: ConversationRow }) {
  const { t } = useI18n();
  const label = () => props.row.label ?? t('shared.unknown');

  const onOpenConversation = () => {
    openConversation(props.row.conversationId, { displayUI: true });
  };

  return (
    <div class='conversation-entry'>
      <Show when={props.row.peerUserId}>
        {(peerUserId) => (
          <div class='call-buttons'>
            <StartCallButton
              calleeId={peerUserId()}
              calleeName={label()}
              audioOnly={true}
            />
            <StartCallButton
              calleeId={peerUserId()}
              calleeName={label()}
              audioOnly={false}
            />
          </div>
        )}
      </Show>
      <button
        type='button'
        class='contact-name'
        data-conversation-id={props.row.conversationId}
        onClick={onOpenConversation}
        aria-label={label()}
      >
        {shortName(label())}
      </button>
      <Show when={props.row.hasUnread}>
        <span
          class='unread-badge'
          aria-live='polite'
          aria-atomic='true'
          role='status'
          aria-label={t('contact.unread')}
        >
          <span aria-hidden='true'>•</span>
        </span>
      </Show>
      <Show when={props.row.peerUserId}>
        {(peerUserId) => <PresenceIndicator userId={peerUserId()} />}
      </Show>
    </div>
  );
}
