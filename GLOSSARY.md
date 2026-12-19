# Glossary

Plain-English definitions for key terms in this project. Use these exact words in code, comments, and replies.

- **Drop grace**: The 8-second window in `SignalingRoom` where a silently closed socket keeps its room slot and presence so other peers do not tear down live WebRTC connections during brief network switches.
  - _Not to confuse with_: **Reconnect grace** (the client-side wait in `CallHandshakeController` after a peer actually disappears from presence as dropped).
- **Eviction**: Removing a peer from room presence after its drop grace expires; the peer's next resume receives `evicted: true` so it discards stale queued relays and resets its local pairs.
  - _Not to confuse with_: **Endpoint replacement** (another window or device for the same account taking over the room slot, which closes the old socket immediately and rejects stale resumes).
- **Room presence**: The list of members currently in a call room and their live metadata (such as mute or camera state), owned by `SignalingRoom` and consumed by `@kidlib/p2p`.
  - _Not to confuse with_: Online/offline availability presence for contacts.
- **Leg**: One pairwise WebRTC connection between two participants in a call (logged under `leg` / `legId`, matching one `@kidlib/p2p` pair).
  - _Avoid_: Mixing "leg" and "pair" without distinction when referring to per-participant connections in HangVidU code or logs.
