import {
  Match,
  Show,
  Switch,
  createSignal,
  onCleanup,
  type Accessor,
} from 'solid-js';

import { validateUsername } from '@auth';
import Button from '@components/Button';
import Checkbox from '@components/Checkbox';
import { Spinner } from '@components/Spinner';
import TextField from '@components/TextField';
import { useI18n } from '@shared/i18n';
import {
  getLoggedInUserProfile,
  hasLoggedInUserProfileLoadFailed,
  retryLoggedInUserProfileLoad,
  setDiscoverable,
  updateOwnProfile,
  type LoggedInUserProfile,
  type OwnProfilePatch,
} from '@stores/user-profile-store';

import { DISPLAY_NAME_MAX_LENGTH } from '../../../../shared/constants';
import { SettingsSection } from '../SettingsSection';

type StatusMessage = {
  tone: 'status' | 'error';
  text: string;
};

function ProfileForm(props: { profile: Accessor<LoggedInUserProfile> }) {
  const { t } = useI18n();
  const initial = props.profile();

  const [displayName, setDisplayName] = createSignal(initial.displayName ?? '');
  const [username, setUsername] = createSignal(initial.username ?? '');
  const [displayNameError, setDisplayNameError] = createSignal('');
  const [usernameError, setUsernameError] = createSignal('');
  const [savingProfile, setSavingProfile] = createSignal(false);
  const [profileStatus, setProfileStatus] = createSignal<StatusMessage | null>(
    null,
  );

  const [pendingDiscoverable, setPendingDiscoverable] = createSignal<
    boolean | null
  >(null);
  const [discoverableStatus, setDiscoverableStatus] =
    createSignal<StatusMessage | null>(null);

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

  const discoverableChecked = () =>
    pendingDiscoverable() ?? props.profile().discoverable;
  const savingDiscoverable = () => pendingDiscoverable() !== null;

  async function saveProfile(event: SubmitEvent) {
    event.preventDefault();
    if (savingProfile() || !isDirty()) return;

    setDisplayNameError('');
    setUsernameError('');
    setProfileStatus(null);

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
      setProfileStatus({ tone: 'status', text: t('settings.profile_saved') });
    } catch (error) {
      if (!active) return;
      if ((error as { status?: number })?.status === 409) {
        setUsernameError(t('auth.error.username_taken'));
        return;
      }
      console.error('[ProfileSection] Failed to update profile:', error);
      setProfileStatus({ tone: 'error', text: t('settings.save_failed') });
    } finally {
      if (active) setSavingProfile(false);
    }
  }

  async function toggleDiscoverable(next: boolean) {
    if (savingDiscoverable()) return;
    setDiscoverableStatus(null);
    setPendingDiscoverable(next);
    try {
      await setDiscoverable(next);
      if (!active) return;
      setDiscoverableStatus({
        tone: 'status',
        text: t('settings.discoverable_saved'),
      });
    } catch (error) {
      if (!active) return;
      console.error('[ProfileSection] Failed to update discoverable:', error);
      setDiscoverableStatus({
        tone: 'error',
        text: t('settings.save_failed'),
      });
    } finally {
      if (active) setPendingDiscoverable(null);
    }
  }

  return (
    <div class='flex flex-col gap-4'>
      <form class='flex flex-col gap-3' onSubmit={(e) => void saveProfile(e)}>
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
            setProfileStatus(null);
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
            usernameEditable()
              ? undefined
              : t('settings.username_readonly_hint')
          }
          error={usernameError()}
          onChange={(value) => {
            setUsername(value);
            setUsernameError('');
            setProfileStatus(null);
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
          <Show when={profileStatus()}>
            {(status) => (
              <p
                role={status().tone === 'error' ? 'alert' : 'status'}
                class={
                  status().tone === 'error'
                    ? 'm-0 text-sm text-danger'
                    : 'm-0 text-sm text-text-secondary'
                }
              >
                {status().text}
              </p>
            )}
          </Show>
        </div>
      </form>

      <div class='flex flex-col gap-1.5'>
        <Checkbox
          checked={discoverableChecked()}
          disabled={savingDiscoverable()}
          onChange={(checked) => void toggleDiscoverable(checked)}
        >
          <span>{t('settings.discoverable')}</span>
        </Checkbox>
        <Show when={discoverableStatus()}>
          {(status) => (
            <p
              role={status().tone === 'error' ? 'alert' : 'status'}
              class={
                status().tone === 'error'
                  ? 'm-0 text-sm text-danger'
                  : 'm-0 text-xs text-text-secondary'
              }
            >
              {status().text}
            </p>
          )}
        </Show>
      </div>
    </div>
  );
}

export function ProfileSection() {
  const { t } = useI18n();
  const profile = () => getLoggedInUserProfile();

  return (
    <SettingsSection title={t('settings.profile')}>
      <Switch fallback={<Spinner label={t('shared.loading')} />}>
        <Match when={profile()}>
          {(loaded) => <ProfileForm profile={loaded} />}
        </Match>
        <Match when={hasLoggedInUserProfileLoadFailed()}>
          <div class='flex items-center gap-3'>
            <p role='alert' class='m-0 text-sm text-danger'>
              {t('settings.profile_load_failed')}
            </p>
            <Button onClick={() => retryLoggedInUserProfileLoad()}>
              {t('shared.retry')}
            </Button>
          </div>
        </Match>
      </Switch>
    </SettingsSection>
  );
}
