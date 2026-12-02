# Functions

Firebase Functions entrypoint: [index.js](./index.js)

Dependencies in this folder are npm-managed; use root `*:fb:functions` scripts or run `npm` here, not `pnpm`.

Push backend internals live under [push-notifications](./push-notifications/):

- `config.js`: region and Web Push setup
- `auth.js`: request auth verification
- `notification-payload-builder.js`: normalized push payload builders
- `subscription-ownership-store.js`: subscription/token keying and exclusive ownership updates
- `web-push-delivery.js`: Web Push delivery fan-out and stale cleanup
- `fcm-delivery.js`: FCM call delivery fan-out and stale token cleanup
- `native-push-device-store.js`: self-contained native Android ringer pairing and scoped device-credential auth
- `*-handler.js`: Firebase HTTP handler logic

On a phone with the Android Ringer, the Ringer is the only call alert. The web
app marks that browser (`src/shared/native-ringer-device.ts`) and sends
`deviceInfo.nativeRinger` with its Web Push subscription.
`registerPushSubscription` replies with whether the user still has a Ringer, so
the browser clears a stale mark. `sendCallNotification` skips call Web Push to a
marked subscription once every Ringer's FCM push succeeds, and sends
`call_answered` / `call_declined` over FCM only, so the Ringer stops when the
call is handled on another device.
