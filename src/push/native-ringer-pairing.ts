// Self-contained client contract for 1-way pairing of the optional Android
// HangVidU Ringer companion app via ?pairRinger=<sessionId>. Remove this file
// (and its export in src/push/index.js) together with
// src/features/notifications/native-ringer-pairing/ to drop ringer pairing.

import { callCloudFunction } from './cloud-functions.js';

export const NATIVE_RINGER_PAIR_PARAM = 'pairRinger';
export const NATIVE_RINGER_SESSION_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface NativeRingerPairingSession {
  status: 'pending' | 'expired';
  deviceModel: string | null;
}

export interface NativeRingerApprovalResult {
  deviceModel: string | null;
}

function readOptionalDeviceModel(
  data: Record<string, unknown> | null | undefined,
): string | null {
  return typeof data?.deviceModel === 'string' && data.deviceModel.trim()
    ? data.deviceModel.trim()
    : null;
}

export async function getNativeRingerPairingSession(
  sessionId: string,
): Promise<NativeRingerPairingSession> {
  const { payload } = await callCloudFunction('getNativePushPairingSession', {
    sessionId,
  });
  const data = payload as Record<string, unknown> | null | undefined;
  const status = data?.status === 'pending' ? 'pending' : 'expired';
  return {
    status,
    deviceModel: readOptionalDeviceModel(data),
  };
}

export async function approveNativeRingerPairing(
  sessionId: string,
): Promise<NativeRingerApprovalResult> {
  const { payload } = await callCloudFunction('approveNativePushPairing', {
    sessionId,
  });
  const data = payload as Record<string, unknown> | null | undefined;
  return {
    deviceModel: readOptionalDeviceModel(data),
  };
}
