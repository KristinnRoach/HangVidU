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
