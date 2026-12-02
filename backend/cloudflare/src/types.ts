export type WorkerEnv = Omit<Env, 'APP_ENV'> & {
  APP_ENV: 'production' | 'development';
  TURN_KEY_API_TOKEN: string;
  /** Shared with Firebase Functions for Android Ringer declines; unset disables them. */
  RINGER_DECLINE_KEY?: string;
};
