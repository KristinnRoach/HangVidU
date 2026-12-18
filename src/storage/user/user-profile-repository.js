function assertAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new TypeError('user profile storage adapter is required');
  }

  const requiredMethods = ['get', 'save'];
  for (const methodName of requiredMethods) {
    if (typeof adapter[methodName] !== 'function') {
      throw new TypeError(
        `user profile storage adapter must implement ${methodName}()`,
      );
    }
  }

  return adapter;
}

/**
 * Backend-agnostic user-profile storage.
 * Implementation delegates to adapter.
 */
export class UserProfileRepository {
  /**
   * @param {{ get: (userId: string) => Promise<unknown>, save: (user: unknown) => Promise<void> }} adapter
   */
  constructor(adapter) {
    this.adapter = assertAdapter(adapter);
  }

  /**
   * @param {string} userId
   * @returns {Promise<{ displayName?: string|null, photoURL?: string|null }|null>}
   */
  async getUserProfile(userId) {
    if (!userId) return null;
    // Let transport/timeout errors propagate: callers treat `null` as "no
    // profile yet" and would otherwise overwrite existing D1 fields with seed
    // defaults on transient failures.
    return (await this.adapter.get(userId)) ?? null;
  }

  /**
   * @param {{ uid: string, displayName?: string|null, photoURL?: string|null }} user
   * @returns {Promise<void>}
   */
  async saveUserProfile(user) {
    if (!user?.uid) return;
    await this.adapter.save(user);
  }
}

/**
 * @param {ConstructorParameters<typeof UserProfileRepository>[0]} adapter
 * @returns {UserProfileRepository}
 */
export function createUserProfileRepository(adapter) {
  return new UserProfileRepository(adapter);
}
