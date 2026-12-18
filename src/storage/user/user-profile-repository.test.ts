import { describe, expect, it, vi } from 'vite-plus/test';
import { createUserProfileRepository } from './user-profile-repository.js';

describe('UserProfileRepository', () => {
  it('propagates read errors instead of returning null', async () => {
    const timeoutError = new Error('signal timed out');
    const repo = createUserProfileRepository({
      get: vi.fn().mockRejectedValue(timeoutError),
      save: vi.fn(),
    });

    await expect(repo.getUserProfile('user-1')).rejects.toThrow(
      'signal timed out',
    );
  });

  it('propagates save errors', async () => {
    const timeoutError = new Error('signal timed out');
    const repo = createUserProfileRepository({
      get: vi.fn(),
      save: vi.fn().mockRejectedValue(timeoutError),
    });

    await expect(repo.saveUserProfile({ uid: 'user-1' })).rejects.toThrow(
      'signal timed out',
    );
  });
});
