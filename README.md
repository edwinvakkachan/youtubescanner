# YouTube Scanner

Node.js 20+ application that scans YouTube channel uploads, playlists, and Shorts sources with yt-dlp metadata only. Matching videos are stored once in MongoDB for an independent TubeArchivist importer. This project does not download video files or call TubeArchivist.

## Install and run

Requirements: Node.js 20+, MongoDB, and yt-dlp available on `PATH` (or set `YT_DLP_PATH`).

```sh
npm install
cp .env.example .env
# Edit .env for your MongoDB URI and settings
npm start
```

Open `http://localhost:3000`. The server listens on `0.0.0.0` for LAN access. There is no authentication; only expose it on a trusted LAN and restrict access with your firewall or reverse proxy. Do not port-forward it to the public internet.

Run discovery independently with `npm run scan`; this scans every enabled source and exits. Cron or a systemd timer can invoke `node /path/to/youtubeascanner/scanner.js`. Per-source MongoDB leases prevent overlapping scans across server/scanner processes; the lease expires after six minutes if a process exits unexpectedly.

`VIDEOS_PER_SOURCE` controls the default number of entries scanned per source (default 50). Each channel, playlist, or Shorts source can override this with its own `videosPerScan` setting (1–10000). `YT_DLP_TIMEOUT_MINUTES` controls the maximum metadata-scan time per yt-dlp process (default 20, allowed 5–180); long adaptive feed scans log progress every 30 seconds. yt-dlp retries transient network failures and uses a 30 second socket timeout. `REQUIRE_MANUAL_APPROVAL=true` puts new discoveries in pending approval; when false, new videos are approved automatically. Existing approval decisions are kept. `MAX_RETRIES` sets the initial retry ceiling for new queue records.

Set `HOME_ASSISTANT_WEBHOOK_URL` in `.env` to a Home Assistant webhook URL to trigger an automation when the approved import queue rises above 15 pending videos. The server checks every 15 seconds, sends one POST with `event`, `queue_count`, and `threshold` fields per threshold crossing, then re-arms after the queue returns to 15 or fewer. Leave the value empty to disable this integration. Configure the URL as a Home Assistant webhook trigger and keep it private.

Channel sources can set **Normal scan content** to Videos only (default), Shorts only, or Videos and Shorts. The videos-per-scan limit applies to the combined, newest-first feed. Playlist and Shorts sources keep using their configured URL.

Normal scans checkpoint only each video’s ID, title, description, thumbnail URL, publication dates, and duration in MongoDB as yt-dlp streams it. This keeps the fields needed to match and process a resumed entry without retaining yt-dlp’s full metadata payload. If the process reaches its timeout, the next scan resumes from the saved feed position and processes the retained entries. Checkpoints are deleted when that scan batch completes; the per-process timeout remains unchanged.

Channel sources can enable **Channel Viewership Score Top 10**. Choose Videos, Shorts, or both feeds. Each scheduled or manual scan reads up to 90 uploads or uploads published during the previous three months, whichever limit is reached first. It calculates the channel's typical view count as the median views across those candidates. Each video's viewership score is its views divided by that median; a score above 1 means the video is above the channel's typical view count. The ten highest-scoring videos above 1 are selected, then the source's include/exclude keyword rules are applied before they enter the existing unique TubeArchivist import queue. The median baseline and each candidate's score are stored in MongoDB's `adaptive_channel_videos` collection and refreshed on every scan. For example, if a channel's median is 12,500 views, a video with 20,000 views scores 1.60× and qualifies. The Viewership Score page shows the score and baseline. Sources using manual approval keep newly ranked videos pending approval; this mode does not use the engagement ranking or Gemini matching.

Channel sources can enable **Daily Top Videos** as a separate discovery mode. Choose Videos, Shorts, or both feeds, then choose a per-feed count (1–10). Each daily run scans up to 90 uploads total from the selected feed(s) in the previous seven days, stores their current views and likes in the existing adaptive-video and daily-stat collections, applies the source's include/exclude keyword rules and any enabled Gemini thumbnail checks, then ranks accepted videos by views only within each feed. Empty feeds are treated as having no candidates so a channel with no recent uploads completes without an error. With both feeds selected, Top N queues up to N videos and N Shorts; with one feed selected, it queues up to N from that feed. Likes are stored but never affect ranking, and source approval settings still apply.

Channel sources can instead enable **Track trending videos**. Each scan reads up to 90 uploads published within the previous three calendar months from the selected Videos/Shorts feed(s), stopping at whichever boundary comes first. Channels with fewer than 90 recent uploads use only those available; older uploads are ignored. The first scan stores their statistics and flags unusual views-per-day compared with the channel's own median and median absolute deviation. Later scans refresh the same recent videos and detect unusually large daily view increases. Only surge videos that pass the source's include/exclude keyword rules are added to the import queue; rejected surges show their reason in the Trending dashboard. The daily queue capacity is projected from the observed upload rate over the latest 15–30 days (up to 90 until at least 15 days of history are available). Views and likes are stored in MongoDB; YouTube does not provide public dislike counts.

The server automatically scans enabled sources when their per-source interval is due. The default interval is 240 minutes (4 hours), configurable from 1 to 10080 minutes in the Overview dashboard. MongoDB stores the interval and each source's last scan time. Oldest due sources are scanned first, with a preference boost for HIGH priority sources while overdue age prevents lower priorities from starving. Automatic scanning runs continuously with no time-of-day cutoff. Manual dashboard scans and `npm run scan` force a one-shot scan of all enabled sources.

## Scanner behavior

- `yt-dlp --dump-json --playlist-end N --ignore-errors --no-warnings --skip-download` retrieves metadata only. The scanner stores title, description, thumbnail, upload date, duration, and YouTube ID.
- Include/exclude keywords are case-insensitive and search title plus description. Text is normalized to Unicode NFC, so Malayalam and other Unicode keywords match even when combining marks use a different normalization form. Exclusions take precedence. Empty include rules accept any non-excluded video. ANY means at least one include term; ALL means every include term.
- Each source supports `keywordSearchMode: TEXT` or `REGEX`. Text mode uses comma-separated phrases; regex mode uses one case-insensitive Unicode regular expression per line. Regex patterns are limited to 256 characters, 8 quantifiers, 3 unbounded repetitions, and repetition counts up to 1000. Backreferences, lookarounds, and repeated groups are rejected to keep scanning safe on low-power devices. The Sources page also has a Regex toggle for searching source/channel names; invalid patterns show an inline error.
- Each source can disable description matching to search titles only. With `generateNfo` enabled, the scanner writes a Kodi-style XML NFO for every inspected video, reads it back, and matches configured keywords against its `<plot>` description. NFO files contain metadata only; no video files are downloaded.
- Manual-approval discoveries use `status: AWAITING_APPROVAL` until approved. On server startup, existing unapproved records still marked `status: PENDING` are migrated to `AWAITING_APPROVAL`; this also protects against importers that incorrectly filter only on `status`.
- A unique index on `youtubeId` prevents duplicate queue records. Rediscovery adds the source contribution and matched terms, while `$setOnInsert` preserves approval, import status, retries, and original discovery time.
- Queue priority is the highest priority among discovery sources: HIGH, then NORMAL, then LOW. `priorityRank` (1/2/3) is stored and importer queries should sort by it, then oldest `discoveredAt`.
- Adaptive discovery is enabled per channel source. It stores candidate metadata in `adaptive_channel_videos`, channel metrics in `channel_profiles`, daily ranking snapshots in `channel_rankings`, and daily statistic snapshots in `video_stats_history`. A 25th-percentile view threshold is calculated per channel using linear interpolation; engagement ranking requires views at/above that threshold and available views, likes, and comments. Missing engagement fields remain null and are omitted from engagement ranks. Historical statistic snapshots expire after `STATS_RETENTION_DAYS` (default 45; minimum 30).
- `scan_history` and `scanned_video_history` records expire after `LOG_RETENTION_DAYS` (default 30 days; minimum 1). MongoDB TTL cleanup runs asynchronously after the retention period.
- Source deletion does not remove queue records or scan history.
- Channel URLs should point to the channel root or `/videos` tab. Playlist URLs can be regular playlist URLs. For Shorts, use the channel Shorts tab URL (for example `https://www.youtube.com/@handle/shorts`) or a Shorts playlist URL accepted by yt-dlp. yt-dlp behavior can vary with YouTube changes and may require updating yt-dlp.

## API

Sources: `GET/POST /api/sources`, `PUT/DELETE /api/sources/:id`. A source POST accepts `name`, `url`, `type` (`channel`, `playlist`, `shorts`), `videosPerScan` (1–10000), `scanContentType` (`VIDEOS`/`SHORTS`/`BOTH`, channel normal scans), `adaptiveDiscoveryEnabled` (channel only), `dailyTopVideosEnabled` and `dailyTopVideosCount` (channel only; 1–10), `scanDescription`, `generateNfo`, `thumbnailGeminiEnabled`, `visualMatchEnabled`, `visualMatchAutoApprove`, `visualMatchAction` (`ACCEPT`/`REJECT`), `keywords`, `excludeKeywords`, `keywordSearchMode` (`TEXT`/`REGEX`), `matchMode` (`ANY`/`ALL`), `priority` (`HIGH`/`NORMAL`/`LOW`), `enabled`, and channel-only `autoApproveVideos`. `GET /api/adaptive/:sourceId` returns a channel's profile and latest Viewership Score Top 10 ranking. When enabled, matching videos from that channel are approved automatically and bypass the manual approval step.

Queue: `GET /api/queue` accepts `status`, `approvalStatus`, `priority`, `q`, `page`, and `limit` (maximum 100). `GET /api/queue?status=PENDING` returns only approved pending imports unless an approval filter is explicitly requested. `POST /api/queue/claim` with optional `{ "limit": 50 }` atomically claims only approved, eligible videos and marks them PROCESSING. Approval: `POST /api/queue/:id/approve`, `/reject`, and `/api/queue/bulk-approve` with `{ "ids": ["..."] }`. Decisions are locked after an item is claimed or sent. Retry: `POST /api/queue/:id/retry` or `/api/queue/bulk-retry` for eligible failures. `POST /api/queue/:id/reset` manually resets a non-rejected failed record and its retry counter. Scanning: `POST /api/scan`, `POST /api/scan/:sourceId`. History: `GET /api/scan-history` and `/api/scan-history/:sourceId`. Scan scheduling: `GET/PUT /api/settings/scan` (`autoScanEnabled`, `scanIntervalMinutes`, valid range 1–10080). Statistics: `GET /api/stats`. All API responses are JSON.

## MongoDB example documents

`sources`:

```json
{
  "_id": "665000000000000000000001",
  "name": "Space news",
  "url": "https://www.youtube.com/@example/videos",
  "type": "channel",
  "videosPerScan": 50,
  "scanDescription": true,
  "generateNfo": false,
  "keywords": ["astronomy", "spaceflight"],
  "excludeKeywords": ["reaction"],
  "keywordSearchMode": "TEXT",
  "matchMode": "ANY",
  "priority": "HIGH",
  "enabled": true,
  "lastScannedAt": null
}
```

`youtube_queue`:

```json
{
  "youtubeId": "dQw4w9WgXcQ",
  "title": "Example video",
  "description": "Example metadata description",
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "thumbnail": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
  "uploadDate": "20250101",
  "duration": 120,
  "discoveredSources": [{ "sourceId": "665000000000000000000001", "name": "Space news", "type": "channel", "priority": "HIGH", "matchedKeywords": ["spaceflight"] }],
  "matchedKeywords": ["spaceflight"],
  "priority": "HIGH",
  "priorityRank": 1,
  "approvalStatus": "PENDING",
  "status": "AWAITING_APPROVAL",
  "retryCount": 0,
  "maxRetries": 3,
  "lastError": "",
  "discoveredAt": "2025-01-02T12:00:00.000Z",
  "processedAt": null
}
```

`scan_history` records a separate document per source scan, including RUNNING/COMPLETED/PARTIAL/FAILED status, timestamps, counts, and error details.

## TubeArchivist importer example

The importer can connect using its own Mongoose connection and the same queue schema, or define a compatible model targeting `youtube_queue`. **Never select import work using `status: 'PENDING'` alone.** The eligibility query must also require `approvalStatus: 'APPROVED'` and `retryCount < maxRetries`; rejected and pending-approval records must not be sent. `priorityRank` and the timestamp give the requested order:

```js
const videos = await QueuedVideo.find({
  status: 'PENDING',
  approvalStatus: 'APPROVED',
  $expr: { $lt: ['$retryCount', '$maxRetries'] }
}).sort({ priorityRank: 1, discoveredAt: 1 }).limit(50).lean();

// Claim each item atomically before sending it to TubeArchivist.
const claimed = await QueuedVideo.findOneAndUpdate(
  { _id: video._id, status: 'PENDING', approvalStatus: 'APPROVED',
    $expr: { $lt: ['$retryCount', '$maxRetries'] } },
  { $set: { status: 'PROCESSING' } }, { new: true }
);

// On success:
await QueuedVideo.updateOne({ _id: claimed._id, status: 'PROCESSING' },
  { $set: { status: 'PROCESSED', processedAt: new Date(), lastError: '' } });

// On importer failure:
await QueuedVideo.updateOne({ _id: claimed._id, status: 'PROCESSING' }, [
  { $set: { retryCount: { $add: ['$retryCount', 1] }, lastError: error.message,
    status: { $cond: [{ $gte: [{ $add: ['$retryCount', 1] }, '$maxRetries'] }, 'FAILED', 'PENDING'] } } }
]);
```

The queue marks permanently exhausted failures as FAILED. Rejected videos should be filtered out of importer queries and cannot be manually retried through this API. The retry endpoint applies only while below `maxRetries`; the reset endpoint clears the counter for an intentional fresh attempt.

## Operational notes

Collections are `sources`, `youtube_queue`, `scan_history`, `scanner_settings`, `adaptive_channel_videos`, `channel_profiles`, `channel_rankings`, and `video_stats_history`. Mongoose creates the unique URL and YouTube ID indexes and queue/history query indexes on startup. The app is suitable for ARM64 systems when compatible Node.js, MongoDB, and yt-dlp builds are installed.

## Run with Docker Compose

Docker Compose starts only the scanner app. It installs yt-dlp inside the app image and reads the online MongoDB connection string from `MONGODB_URI` supplied to Compose. It does not install or start MongoDB. The Compose file does not require an `env_file: .env` path, so it also works when Portainer supplies the environment file for the stack.

```sh
docker compose up -d --build --remove-orphans
docker compose ps
docker compose logs -f app
```

Open `http://localhost:3000`. Run a one-off scan with `docker compose exec app npm run scan`. Stop the app with `docker compose down`; data remains in the online MongoDB instance.

For local Compose, set `MONGODB_URI` in `.env` to your provider's full connection string; Compose automatically reads `.env` for variable substitution. To use Gemini thumbnail analysis, also set `GEMINI_API_KEY`; to upload reference images, set `IMAGEKIT_PRIVATE_KEY`. In Portainer, add `MONGODB_URI`, `GEMINI_API_KEY`, `IMAGEKIT_PRIVATE_KEY`, `NFO_HOST_PATH`, and any optional settings such as `PORT`, `VIDEOS_PER_SOURCE`, `MAX_RETRIES`, `REQUIRE_MANUAL_APPROVAL`, `LOG_LEVEL`, and `LOG_RETENTION_DAYS` in the stack environment variables or uploaded environment file. Deployment fails clearly if `MONGODB_URI` is missing. Set `PORT` to change the published and container app port.

In Portainer, set `NFO_HOST_PATH` to a writable directory on the Docker host. Compose mounts it at `/nfo` inside the app; create the host directory or allow Docker to create it, and grant write access to the container's `node` user (UID 1000). Generated files are stored under `/nfo/<source-id>/<youtube-id>.nfo`. Set the per-source **Generate NFO and scan its description** option to enable NFO generation and NFO-based description matching.

Application logs are structured JSON with ISO timestamps and are written to stdout/stderr, so they are visible with `docker compose logs -f --tail 200 app`. The default Docker `LOG_LEVEL=debug` includes per-video match/rejection records, scan counts and duration, API request status, startup/index status, and errors. Set `LOG_LEVEL=info` in `.env` to reduce per-video detail. Docker retains rotated logs using the configured `json-file` logging driver (three 10 MB files).

The Docker dashboard has no authentication; restrict the published port to a trusted LAN.

### Gemini thumbnail analysis

Set `GEMINI_API_KEY` and enable **Use Gemini to analyze video thumbnails** for each source. The scanner sends new thumbnails for an enabled source to the stable `gemini-3.1-flash-lite` model, asks it to transcribe visible text, then applies the source's existing include/exclude and ANY/ALL rules to title, description, and thumbnail text. MongoDB stores the last scanned YouTube ID per source; periodic scans skip the already processed part of that source listing. If Gemini cannot process one thumbnail, it logs the failure, skips that image, and continues so a single bad thumbnail cannot stall the source. Non-visual Gemini mode falls back to title/description keyword matching for failed images. Existing sources that had Tesseract OCR enabled are automatically migrated to the Gemini setting. The API key is sent in the `x-goog-api-key` header and is never logged. Gemini request, accepted, rejected, and error records use distinct ANSI colors and the `[GEMINI AI]` marker in terminal logs. See Google's [Gemini image understanding documentation](https://ai.google.dev/gemini-api/docs/image-understanding) and [model listing](https://ai.google.dev/gemini-api/docs/models).

For visual search, upload up to 10 JPEG, PNG, or WebP reference images per source (8 MB combined) and enable **Match thumbnail objects or scenes to a reference image**. Small previews are shown in the source editor. Choose **Accept matching videos** to queue a match to any reference, or **Reject matching videos** to block matches while nonmatching videos continue to follow the keyword rules. Reference images are stored in ImageKit; MongoDB stores the ImageKit file IDs, URLs, and MIME types. Set the server-only `IMAGEKIT_PRIVATE_KEY` environment variable to enable image uploads and deletes. Existing MongoDB-stored reference images are migrated to ImageKit when that source is next visually scanned. The model ignores faces and does not identify people. Automatically approved matches enter the TubeArchivist import queue; this scanner does not download video files itself. Visual matching requires `GEMINI_API_KEY`, and errors fail closed: videos without a completed visual comparison are not accepted by keyword fallback. Logs include `visual_reference_image_saved`, `visual_reference_images_loaded`, and `visual_reference_image_missing`. Changing or removing a reference resets that source's Gemini scan cursor.

Sources can optionally set minDurationSeconds and/or maxDurationSeconds to filter uploads by video length. Both limits are inclusive and measured in seconds; leave either value blank to disable that bound. A video with no reported duration passes the duration filter.

### YouTube sign-in cookies

If yt-dlp reports “Sign in to confirm you’re not a bot,” open Overview and upload a browser-exported Netscape format `cookies.txt` file while signed in to YouTube. The dashboard stores it in MongoDB and applies it to normal and adaptive yt-dlp scans. Cookies are credentials, so restrict database access and replace them when the browser session expires. Remove the configured cookies from Overview when they are no longer needed.
