---
"api": patch
---

Cut the Worker's CPU on every request. The Worker no longer installs `Cloudflare.Telemetry`, whose tracing hook ran on every step of every Effect and took about two thirds of a warm Board read. Workers Logs stays on. The Board read now sends the `VenueObject`'s encoded Board as it came, instead of decoding it and encoding it again.
