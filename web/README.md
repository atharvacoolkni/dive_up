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
3. For private testing use **Local setup** on localhost or 127.0.0.1. The Telegram app ID, hash and Google client ID last for that tab. The build also accepts DRIVEUP_PUBLIC_API_ID, DRIVEUP_PUBLIC_API_HASH and DRIVEUP_PUBLIC_GOOGLE_CLIENT_ID. These values become public in the bundle. Never use personal credentials in a distributed build. Evaluate the exposure and abuse risk of a dedicated Telegram application before enabling a shared login. There is no secret storage in static JavaScript. If that risk is unacceptable keep per-operator setup.
4. Request only https://www.googleapis.com/auth/drive.file. DriveUp does not request access to all Drive files. Leave the destination blank to use an app-created folder in My Drive. A pasted URL cannot grant access to an arbitrary folder. See [Google Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
5. Deploy only dist to a dedicated HTTPS origin after review. Avoid third-party analytics and untrusted scripts. Configure anti-framing with Content-Security-Policy frame-ancestors 'none', a no-referrer policy and Cross-Origin-Opener-Policy same-origin-allow-popups. Ensure OAuth popups and Telegram WebSockets work on the production origin. Test before inviting users.

### Current Render deployment

The public page does not collect developer credentials. Unconfigured providers stay unavailable. For Google, enable the Drive API and create a Web application OAuth client with the authorized JavaScript origin https://driveup-telegram-w82h.onrender.com and the drive.file scope. Set only the public client ID in DRIVEUP_PUBLIC_GOOGLE_CLIENT_ID and rebuild. Never put a client secret in Render static build variables. Disconnect any older full-Drive grant in your Google Account before testing.

Telegram QR sign-in uses a full user session. Telegram identity login alone cannot read channel history. Development credentials belong only in Local setup. No Telegram API hash can be kept confidential in this static deployment. Leave shared Telegram login disabled if credentials must stay private. Do not enter personal credentials on a hosted copy.

## User flow

Connect Telegram by scanning the QR code from Telegram Settings → Devices. Enter a two-step password only on a trusted build. Connect Google and review access. Paste a public channel URL, a private message link such as https://t.me/c/12345/6 or an invite for a channel you already belong to. A post link selects the whole channel. The app never joins a channel. Leave the destination blank or paste an already authorized Drive folder link, choose file types, and confirm the resolved names. Keep the tab awake and online. The date range uses UTC, including the last selected day.

Pause takes effect at transfer boundaries. Stop leaves resumable progress. If Google authorization expires, reconnect and start with the same links. After reload reconnect both accounts. Closing the tab discards in-memory sign-in credentials but cannot revoke remote authorizations. Use Disconnect & clear data, and verify active sessions in Telegram Devices and Google Account permissions. Clearing browser storage loses checkpoints. Treat the browser profile as sensitive. An upload URL can authorize writes and checksum state can contain a small data fragment.

## Implementation plan and review checklist

| Area | Implementation | Release validation |
| --- | --- | --- |
| Source | Teleproto in-memory session, QR and 2FA, read oldest first, restrict by dates, skip noforwards and expiring content | Check real public and private channels, inaccessible invites, pagination, 2FA cancellation and revoked access |
| Streaming | One to three workers with 4 MiB Drive chunks, Telegram read-ahead and bounded retry buffers | Measure browser memory on multi-GB media and compare throughput with the Python reference on identical files |
| Destination | Validate folder type and write capability, preserve resource keys, append channel and message identifiers to names | Verify My Drive, shared folders, quota errors, and actual browser exposure of Location and Range headers |
| Recovery | Persist session URL and incremental MD5 states before each PUT, probe after uncertain writes, retry transient failures with backoff and jitter | Interrupt during first, middle and final chunks. Test page reload, expired sessions and a Google token expiring mid-upload |
| Integrity | Compare size and MD5, search Drive appProperties by deterministic key, recheck known files on rerun | Download samples independently and compare with originals. Exercise deleted, moved and conflicting files |
| Privacy | Auth material in memory, upload checkpoints in IndexedDB, no telemetry, no central transfer service | Inspect browser traffic, review dependencies and OAuth scope, verify sign-out and clear-data behavior |
| Automation | One active job per browser origin, optional five-minute polling | Test sleep, background throttling, long sessions and multiple tabs |

The transfer design was informed by [rclone's Drive uploader](https://github.com/rclone/rclone/blob/v1.70.0/backend/drive/upload.go) and the [Drive resumable protocol](https://developers.google.com/workspace/drive/api/guides/manage-uploads). The implementation uses browser fetch and IndexedDB directly. HTTP 308 means incomplete. Uncertain writes trigger a status probe before another send. A checkpoint mismatch or expired upload can restart the file. MD5 is a transfer consistency check only.

## Scope and limits

- One channel or supergroup per job. Direct messages, secret chats, paid media, complete poll data and Telegram restoration are outside this version. No bypass of saving restrictions. Empty media or unknown sizes stop the job for inspection.
- Files go into the selected folder with channel and message prefixes. Text and links are UTF-8 JSON Lines snapshots grouped by 500-message ID ranges. Each distinct snapshot has a content hash. Later changes or watch runs can create overlapping snapshots. Use message ID to reconcile them. Disabling Links does not remove URLs from original text.
- Media deduplication is scoped to the Telegram channel, message, media ID, destination and Google app. Concurrent devices can race. A different Google app or the Python tool has independent history. Earlier copies are never deleted or overwritten by this workflow.
- The browser can suspend background tabs. No guaranteed unattended operation, automatic token refresh or transfer speed. Live performance, Google permissions, Telegram delivery and real service recovery remain acceptance tests. Synthetic tests and Chrome layout checks run without external accounts.
