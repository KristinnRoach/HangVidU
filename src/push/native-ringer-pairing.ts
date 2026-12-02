// Self-contained client contract for pairing the optional Android HangVidU
// Ringer companion app via ?pairRinger=1. Remove this file (and its export in
// src/push/index.js) together with src/features/notifications/native-ringer-pairing/
// to drop ringer pairing support cleanly.

import { callCloudFunction } from './cloud-functions.js';

export const NATIVE_RINGER_PAIR_PARAM = 'pairRinger';
export const NATIVE_RINGER_DEEP_LINK_BASE = 'hangviduringer://pair';

export interface NativeRingerPairingCode {
  code: string;
  expiresAt: number;
}

export interface NativeRingerPairingStatus {
  status: 'pending' | 'completed' | 'expired';
  deviceModel: string | null;
}

export async function createNativeRingerPairingCode(): Promise<NativeRingerPairingCode> {
  const { payload } = await callCloudFunction(
    'createNativePushPairingCode',
    {},
  );
  const data = payload as Record<string, unknown> | null | undefined;
  const code = typeof data?.code === 'string' ? data.code.trim() : '';
  const expiresAt =
    typeof data?.expiresAt === 'number' && Number.isFinite(data.expiresAt)
      ? data.expiresAt
      : 0;

  if (!code || !expiresAt) {
    throw new Error('Invalid pairing code response from server');
  }

  return { code, expiresAt };
}

export async function getNativeRingerPairingStatus(
  code: string,
): Promise<NativeRingerPairingStatus> {
  const { payload } = await callCloudFunction('getNativePushPairingStatus', {
    code,
  });
  const data = payload as Record<string, unknown> | null | undefined;
  const rawStatus = data?.status;
  const status =
    rawStatus === 'completed' ||
    rawStatus === 'expired' ||
    rawStatus === 'pending'
      ? rawStatus
      : 'pending';
  const deviceModel =
    typeof data?.deviceModel === 'string' && data.deviceModel.trim()
      ? data.deviceModel.trim()
      : null;

  return { status, deviceModel };
}

export function buildNativeRingerPairUrl(code: string): string {
  return `${NATIVE_RINGER_DEEP_LINK_BASE}?code=${encodeURIComponent(code)}`;
}
