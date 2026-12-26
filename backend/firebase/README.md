# Functions

Firebase Functions entrypoint: [index.js](./index.js)

Dependencies in this folder are npm-managed; use root `*:fb:functions` scripts or run `npm` here, not `pnpm`.

Push backend internals live under [push-notifications](./push-notifications/):

- `config.js`: region and Web Push setup
- `auth.js`: request auth verification
- `notification-payload-builder.js`: normalized push payload builders
- `subscription-ownership-store.js`: subscription/token keying and exclusive ownership updates
- `web-push-delivery.js`: Web Push delivery fan-out and stale cleanup
- `*-handler.js`: Firebase HTTP handler logic
- `ringer/`: Android Ringer pairing, device-credential auth, FCM call delivery, and its `*-native-push-*` / `declineNativeCall` handlers. Tests: `tests/ringer.test.js`, `tests/ringer-contract.test.js`.

On a phone with the Android Ringer, the Ringer is the only call alert. The web
app marks that browser (`src/shared/native-ringer-device.ts`) and sends
`deviceInfo.nativeRinger` with its Web Push subscription.
`registerPushSubscription` replies with whether the user still has a Ringer, so
the browser clears a stale mark. `sendCallNotification` skips call Web Push to a
marked subscription once every Ringer's FCM push succeeds.

When the callee answers or declines, their client sends `call_answered` /
`call_declined` through the same function to their other devices: the Ringer stops
and browsers replace the incoming-call notification with a quiet "Answered
elsewhere". It stays visible because browsers penalise pushes that show nothing.
