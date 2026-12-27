import {
  Match,
  Show,
  Switch,
  createSignal,
  onCleanup,
  type Accessor,
  type JSX,
} from 'solid-js';
import { User } from 'lucide-solid';

import { validateUsername } from '@auth';
import Button from '@components/Button';
import Checkbox from '@components/Checkbox';
import Dialog from '@components/dialogs/Dialog';
import {
  SaveIndicator,
  type SaveIndicatorState,
} from '@components/SaveIndicator';
import { Spinner } from '@components/Spinner';
import TextField from '@components/TextField';
import { useI18n } from '@shared/i18n';
import {
  getLoggedInUserProfile,
  hasLoggedInUserProfileLoadFailed,
  retryLoggedInUserProfileLoad,
  setDiscoverable,
  setShareReadReceipts,
  updateOwnProfile,
  type LoggedInUserProfile,
  type OwnProfilePatch,
} from '@stores/user-profile-store';

import { DISPLAY_NAME_MAX_LENGTH } from '../../../../shared/constants';
import { SettingsNavRow, SettingsSection } from '../SettingsSection';

type SaveOutcome = 'saved' | 'error';

/** A checkbox that saves on toggle and falls back to `checked` on failure. */
function SettingCheckbox(props: {
  label: string;
  description: string;
  savedText: string;
  checked: boolean;
  save: (next: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  const [pending, setPending] = createSignal<boolean | null>(null);
  const [outcome, setOutcome] = createSignal<SaveOutcome | null>(null);

  let active = true;
  onCleanup(() => {
    active = false;
  });

  const indicatorState = (): SaveIndicatorState => {
    if (pending() !== null) return 'saving';
    if (outcome() === 'saved') return 'saved';
    return 'idle';
  };

  async function toggle(next: boolean) {
    if (pending() !== null) return;
    setOutcome(null);
    setPending(next);
    try {
      await props.save(next);
      if (!active) return;
      setOutcome('saved');
    } catch (error) {
      if (!active) return;
      console.error('[ProfileSection] Failed to save setting:', error);
      setOutcome('error');
    } finally {
      if (active) setPending(null);
    }
  }

  return (
    <div class='flex flex-col gap-1.5'>
      <Checkbox
        checked={pending() ?? props.checked}
        disabled={pending() !== null}
        description={props.description}
        trailing={
          <SaveIndicator
            state={indicatorState()}
            savedLabel={props.savedText}
          />
        }
        onChange={(checked) => void toggle(checked)}
      >
        <span>{props.label}</span>
      </Checkbox>
      <Show when={outcome() === 'error'}>
        <p role='alert' class='m-0 text-sm text-danger'>
          {t('settings.save_failed')}
        </p>
      </Show>
    </div>
  );
}

export type RequestLeave = (leave: () => void) => void;

export type ProfileNavigation = {
  onLeaveGuard?: (request: RequestLeave | undefined) => void;
};

function ProfileForm(
  props: ProfileNavigation & { profile: Accessor<LoggedInUserProfile> },
) {
  const { t } = useI18n();
  const initial = props.profile();

  const [displayName, setDisplayName] = createSignal(initial.displayName ?? '');
  const [username, setUsername] = createSignal(initial.username ?? '');
  const [displayNameError, setDisplayNameError] = createSignal('');
  const [usernameError, setUsernameError] = createSignal('');
  const [savingProfile, setSavingProfile] = createSignal(false);
  const [profileOutcome, setProfileOutcome] = createSignal<SaveOutcome | null>(
    null,
  );

  let active = true;
  onCleanup(() => {
    active = false;
  });

  const savedDisplayName = () => (props.profile().displayName ?? '').trim();
  const savedUsername = () => (props.profile().username ?? '').toLowerCase();
  const usernameEditable = () => props.profile().usernameEditable;

  const displayNameChanged = () => displayName().trim() !== savedDisplayName();
  const usernameChanged = () =>
    usernameEditable() && username().trim().toLowerCase() !== savedUsername();
  const isDirty = () => displayNameChanged() || usernameChanged();
  const [pendingLeave, setPendingLeave] = createSignal<() => void>();
  props.onLeaveGuard?.((leave) => {
    if (savingProfile()) return;
    if (isDirty()) setPendingLeave(() => leave);
    else leave();
  });
  onCleanup(() => props.onLeaveGuard?.(undefined));

  async function saveProfile(event: SubmitEvent) {
    event.preventDefault();
    if (savingProfile() || !isDirty()) return;

    setDisplayNameError('');
    setUsernameError('');
    setProfileOutcome(null);

    const patch: OwnProfilePatch = {};
    let hasError = false;

    if (displayNameChanged()) {
      const nextDisplayName = displayName().trim();
      if (!nextDisplayName) {
        setDisplayNameError(t('settings.error.display_name_required'));
        hasError = true;
      } else if (nextDisplayName.length > DISPLAY_NAME_MAX_LENGTH) {
        setDisplayNameError(
          t('settings.error.display_name_too_long', {
            max: DISPLAY_NAME_MAX_LENGTH,
          }),
        );
        hasError = true;
      } else {
        patch.displayName = nextDisplayName;
      }
    }

    if (usernameChanged()) {
      const nextUsername = username().trim().toLowerCase();
      const validation = validateUsername(nextUsername);
      if (validation === 'username_required') {
        setUsernameError(t('auth.error.username_required'));
        hasError = true;
      } else if (validation) {
        setUsernameError(t('auth.error.username_invalid'));
        hasError = true;
      } else {
        patch.username = nextUsername;
      }
    }

    if (hasError) return;

    setSavingProfile(true);
    try {
      const updated = await updateOwnProfile(patch);
      if (!active || !updated) return;
      setDisplayName(updated.displayName ?? '');
      setUsername(updated.username ?? '');
      setProfileOutcome('saved');
    } catch (error) {
      if (!active) return;
      if ((error as { status?: number })?.status === 409) {
        setUsernameError(t('auth.error.username_taken'));
        return;
      }
      console.error('[ProfileSection] Failed to update profile:', error);
      setProfileOutcome('error');
    } finally {
      if (active) setSavingProfile(false);
    }
  }

  return (
    <form class='flex flex-col gap-3' onSubmit={(e) => void saveProfile(e)}>
      <Dialog
        open={!!pendingLeave()}
        title={t('settings.discard_title')}
        onOpenChange={() => setPendingLeave(undefined)}
        hideCloseButton
        footer={
          <>
            <Button onClick={() => setPendingLeave(undefined)}>
              {t('settings.keep_editing')}
            </Button>
            <Button variant='danger' onClick={() => pendingLeave()?.()}>
              {t('settings.discard')}
            </Button>
          </>
        }
      />
      <TextField
        label={t('settings.display_name')}
        name='displayName'
        value={displayName()}
        maxLength={DISPLAY_NAME_MAX_LENGTH}
        disabled={savingProfile()}
        error={displayNameError()}
        onChange={(value) => {
          setDisplayName(value);
          setDisplayNameError('');
          setProfileOutcome(null);
        }}
      />
      <TextField
        label={t('settings.username')}
        name='username'
        value={username()}
        readOnly={!usernameEditable()}
        disabled={savingProfile()}
        autocomplete='username'
        autocapitalize='none'
        description={
          usernameEditable() ? undefined : t('settings.username_readonly_hint')
        }
        error={usernameError()}
        onChange={(value) => {
          setUsername(value);
          setUsernameError('');
          setProfileOutcome(null);
        }}
      />
      <div class='flex items-center gap-3'>
        <Button
          type='submit'
          variant='primary'
          loading={savingProfile()}
          disabled={!isDirty()}
        >
          {savingProfile() ? t('shared.saving') : t('shared.save')}
        </Button>
        <Show when={profileOutcome()}>
          {(outcome) => (
            <p
              role={outcome() === 'error' ? 'alert' : 'status'}
              class={
                outcome() === 'error'
                  ? 'm-0 text-sm text-danger'
                  : 'm-0 text-sm text-text-secondary'
              }
            >
              {outcome() === 'error'
                ? t('settings.save_failed')
                : t('settings.profile_saved')}
            </p>
          )}
        </Show>
      </div>
    </form>
  );
}

function ProfileLoadGate(props: {
  children: (profile: Accessor<LoggedInUserProfile>) => JSX.Element;
  fallbackClass?: string;
}) {
  const { t } = useI18n();
  const profile = () => getLoggedInUserProfile();

  return (
    <Switch
      fallback={
        <div class={props.fallbackClass}>
          <Spinner label={t('shared.loading')} />
        </div>
      }
    >
      <Match when={profile()}>{(loaded) => props.children(loaded)}</Match>
      <Match when={hasLoggedInUserProfileLoadFailed()}>
        <div
          class={`flex items-center gap-3 ${props.fallbackClass ?? ''}`.trim()}
        >
          <p role='alert' class='m-0 text-sm text-danger'>
            {t('settings.profile_load_failed')}
          </p>
          <Button onClick={() => retryLoggedInUserProfileLoad()}>
            {t('shared.retry')}
          </Button>
        </div>
      </Match>
    </Switch>
  );
}

export function AccountOverview(props: {
  onEditProfile: () => void;
  profileButtonRef?: (el: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();

  return (
    <ProfileLoadGate fallbackClass='px-3.5 py-3'>
      {(loaded) => {
        const title = () =>
          loaded().displayName || loaded().username || t('settings.profile');
        const subtitle = () =>
          loaded().username
            ? `@${loaded().username} · ${t('settings.edit_profile')}`
            : t('settings.edit_profile');

        return (
          <>
            <SettingsNavRow
              ref={props.profileButtonRef}
              icon={<User size={18} />}
              title={title()}
              subtitle={subtitle()}
              onClick={props.onEditProfile}
            />
            <div class='px-3.5 py-3'>
              <SettingCheckbox
                label={t('settings.discoverable')}
                description={t('settings.discoverable_hint')}
                savedText={t('settings.discoverable_saved')}
                checked={loaded().discoverable}
                save={setDiscoverable}
              />
            </div>
            <div class='px-3.5 py-3'>
              <SettingCheckbox
                label={t('settings.share_read_receipts')}
                description={t('settings.share_read_receipts_hint')}
                savedText={t('settings.share_read_receipts_saved')}
                checked={loaded().shareReadReceipts}
                save={setShareReadReceipts}
              />
            </div>
          </>
        );
      }}
    </ProfileLoadGate>
  );
}

export function ProfileSection(
  props: ProfileNavigation & { hideTitle?: boolean } = {},
) {
  const { t } = useI18n();

  return (
    <SettingsSection title={t('settings.profile')} hideTitle={props.hideTitle}>
      <ProfileLoadGate>
        {(loaded) => (
          <ProfileForm profile={loaded} onLeaveGuard={props.onLeaveGuard} />
        )}
      </ProfileLoadGate>
    </SettingsSection>
  );
}
