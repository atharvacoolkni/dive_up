# DriveUp Web · developer preview

The browser reads a Telegram channel through MTProto over WebSocket, then uploads to a chosen Google Drive folder through HTTPS. A static host serves the interface and JavaScript. There is no application server, upload proxy or central database. Google Identity Services loads on demand. The user's device handles both download and upload traffic.

## Try a local build

Use Node 24 and Chrome. Run these commands from the web directory.

    npm ci --ignore-scripts
    npm test
    npm run build
    node smoke.mjs
    python -m http.server 8080 --bind 127.0.0.1 --directory dist

Open http://localhost:8080 in Chrome. Python is only an example development server. You can use any static host. Opening index.html as a local file will not work for OAuth. The CI artifact includes a prebuilt dist folder with no publisher configuration.

## One-time configuration for the operator

1. Register your own Telegram app at [my.telegram.org](https://my.telegram.org). Review [Telegram API terms](https://core.telegram.org/api/terms) before distribution. A Telegram bot token cannot replace a user session.
2. In a Google Cloud project enable the Drive API, configure OAuth branding, test users and data access, then create an OAuth **Web application** client. Register the exact JavaScript origin, including the local port for development. Enter only the client ID. Never supply a Google client secret.
3. Use Setup to enter your own Telegram app ID and hash and the public Google web client ID. A host may preconfigure DRIVEUP_PUBLIC_GOOGLE_CLIENT_ID at build time to skip Google developer setup for visitors. Anything bundled in JavaScript is visible to the public. Never embed a private Telegram hash, Google client secret or session in the build.
4. Request only https://www.googleapis.com/auth/drive.file. DriveUp does not request access to all Drive files. Leave the destination blank to use an app-created folder in My Drive. A pasted URL cannot grant access to an arbitrary folder. See [Google Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
5. Deploy only dist to a dedicated HTTPS origin after review. Avoid third-party analytics and untrusted scripts. Configure anti-framing with Content-Security-Policy frame-ancestors 'none', a no-referrer policy and Cross-Origin-Opener-Policy same-origin-allow-popups. Ensure OAuth popups and Telegram WebSockets work on the production origin. Test before inviting users.

## First visit

Open Setup, enter your Telegram API ID and hash, then continue to Google Drive. If prompted, create a Google web client and copy the exact origin shown in the wizard into Authorized JavaScript origins. For the hosted site this is https://driveup-telegram-w82h.onrender.com. Only enter application credentials in a build you trust. A hosted page can read anything you enter. For stronger control use a reviewed local release.

On a private device you can select Remember this browser. The app stores configuration, a Telegram session and a short-lived Google access token in IndexedDB encrypted with AES-GCM. The non-exportable CryptoKey lives in the same browser profile. This does not protect against malicious site code, extensions with page access or someone using your profile. No Telegram two-step password is saved. Without this option credentials last for this tab. Upload checkpoints are stored separately in either mode.

Finish setup and connect Telegram by scanning the QR code from Telegram Settings → Devices. Complete two-step verification if required. This authorizes a full Telegram session. Connect Google and review the requested permission.

## Returning visits

Use the same browser profile and site address. With remembered, valid sessions, paste a public channel link, a private message link or an invite for a channel you already belong to. A post link selects the channel. Paste an authorized folder link or leave it blank for the DriveUp folder. Choose file types and confirm the destination. Dates use UTC with an inclusive end day.

Google may require a click to reconnect after token expiry. Telegram may require another QR scan if authorization is lost. Keep the tab online. Pause takes effect between chunks. Stop preserves checkpoints. Use Disconnect & clear data to erase the saved profile and transfer history. Verify remote revocation in Telegram Devices and your Google account, particularly when sessions have expired. Closing a tab alone does not revoke access.

## Implementation plan and review checklist

| Area | Implementation | Release validation |
| --- | --- | --- |
| Source | Teleproto in-memory session, QR and 2FA, read oldest first, restrict by dates, skip noforwards and expiring content | Check real public and private channels, inaccessible invites, pagination, 2FA cancellation and revoked access |
| Streaming | One to three workers with 4 MiB Drive chunks, Telegram read-ahead and bounded retry buffers | Measure browser memory on multi-GB media and compare throughput with the Python reference on identical files |
| Destination | Validate folder type and write capability, preserve resource keys, append channel and message identifiers to names | Verify My Drive, shared folders, quota errors, and actual browser exposure of Location and Range headers |
| Recovery | Persist session URL and incremental MD5 states before each PUT, probe after uncertain writes, retry transient failures with backoff and jitter | Interrupt during first, middle and final chunks. Test page reload, expired sessions and a Google token expiring mid-upload |
| Integrity | Compare size and MD5, search Drive appProperties by deterministic key, recheck known files on rerun | Download samples independently and compare with originals. Exercise deleted, moved and conflicting files |
| Privacy | Optional encrypted browser profile, upload checkpoints in IndexedDB, no telemetry, no central transfer service | Inspect browser traffic, review dependencies and OAuth scope, verify sign-out and clear-data behavior |
| Automation | One active job per browser origin, optional five-minute polling | Test sleep, background throttling, long sessions and multiple tabs |

The transfer design was informed by [rclone's Drive uploader](https://github.com/rclone/rclone/blob/v1.70.0/backend/drive/upload.go) and the [Drive resumable protocol](https://developers.google.com/workspace/drive/api/guides/manage-uploads). The implementation uses browser fetch and IndexedDB directly. HTTP 308 means incomplete. Uncertain writes trigger a status probe before another send. A checkpoint mismatch or expired upload can restart the file. MD5 is a transfer consistency check only.

## Scope and limits

- One channel or supergroup per job. Direct messages, secret chats, paid media, complete poll data and Telegram restoration are outside this version. No bypass of saving restrictions. Empty media or unknown sizes stop the job for inspection.
- Files go into the selected folder with channel and message prefixes. Text and links are UTF-8 JSON Lines snapshots grouped by 500-message ID ranges. Each distinct snapshot has a content hash. Later changes or watch runs can create overlapping snapshots. Use message ID to reconcile them. Disabling Links does not remove URLs from original text.
- Media deduplication is scoped to the Telegram channel, message, media ID, destination and Google app. Concurrent devices can race. A different Google app or the Python tool has independent history. Earlier copies are never deleted or overwritten by this workflow.
- The browser can suspend background tabs. No guaranteed unattended operation, automatic token refresh or transfer speed. Live performance, Google permissions, Telegram delivery and real service recovery remain acceptance tests. Synthetic tests and Chrome layout checks run without external accounts.
