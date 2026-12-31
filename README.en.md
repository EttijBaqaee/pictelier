# <img src="public/pwa-icon-192.png" alt="" width="32" height="32" align="absmiddle" /> Pictelier · 0.3.66.31

[![简体中文](https://img.shields.io/badge/简体中文-Readme-lightgrey)](README.md) [![English](https://img.shields.io/badge/English-Current-blue)](README.en.md)

Pictelier (绘坊) is an AI creative workspace that stores generated images on your own server, built on [GPT Image Playground](https://github.com/XianYuDaXian/gpt_image_playground). Sign in to the same instance from your phone, computer, or another device to browse, download, and manage previous creations without relying on one browser’s history.

- **Server-hosted gallery and access across devices:** generated images and task records stay on your server and are available when you sign in to the same instance from another device.
- **Multiple providers:** connect Images, Responses, Completions, Google Gemini, Videos, Volcengine / BytePlus Seedream, Meta Muse, Venice, WaveSpeed, and Kie endpoints. Configure models and optional capabilities according to each provider's documentation.
- **Creation and editing:** generate images, edit with references, masks, and transparent markup, preview static SVGs and animated GIFs, and download original formats. Available features depend on the selected endpoint and model.
- **Tasks and assets:** retain task history, reuse prompts and input images, organize favorites and archives, perform batch actions, and back up data.
- **Administration and usage codes:** manage upstream APIs, access, and quotas centrally. Provider API keys remain on the server.
- **Localization and deployment:** Chinese and English interfaces, light and dark themes, Docker and 1Panel deployment, independent path settings, and private-network support.

**Quick navigation**

- **Overview:** [Interface preview](#section-1) · [Release notes](#release-0-3-66-31) · [AI scripting guide (Chinese)](agent.md)
- **Deploy:** [Docker](#section-2) · [1Panel](#section-3)
- **Configure:** [Paths and proxies](#section-4) · [Providers](#section-5) · [Environment variables](#section-8)
- **Use and maintain:** [Appearance](#section-6) · [Tasks and data](#section-7) · [Backups](#section-9) · [Troubleshooting](#section-10)
- **Legal:** [License](#section-11) · [Privacy](#section-12) · [Disclaimer](#section-13)

<a id="release-0-3-66-31"></a>

## What's new in 0.3.66.31

Pause submissions, drain the queue, stop the app and back up settings, data and `APP_SECRET`. Upgrade the source first, then the receiver. Keep the mount. Pin and pull `ghcr.io/ettijbaqaee/pictelier:0.3.66.31` or import the [offline image](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.31), then recreate the container. A restart alone will not update it. Confirm cross-core upgrades to [Windows 0.3.66.31 R1](https://github.com/EttijBaqaee/Pictelier-Windows/releases/tag/v0.3.66.31-win.1) manually. Keep valid pairings if the saved URL matches the source home URL. Both peers need the new capabilities for byte-level resume and error-code repair.

- **Sync:** after a brief interruption before commit, the receiver makes bounded retries. It verifies the identity, grant and manifest digest, skips verified files and resumes at the byte offset of the partial file. Each whole file is still checked. Offsets expire when the job ends or the service restarts.
- **Failed tasks:** sync carries recognized HTTP, network or provider codes, not raw responses. Sync again to fill in missing codes for the same source, task and owner. There is no need to delete works, existing errors are preserved and the source must have retained the code.
- **Admin inbox:** delete a single message, mark all as read or confirm deletion of read messages only. A temporary interruption during transfer no longer triggers a false schedule-disabled notice on recovery.
- **Mobile web:** notifications stay centered without clipping as they appear.

<a id="release-0-3-66-30"></a>

## Previous release: 0.3.66.30

- **Web gallery:** the floating composer now has a denser frosted background. Browse, scroll and select works on either side. The last row and page controls can scroll fully above the composer, even with references or multi-select active.
- **Recovery and layout:** reconnects wait for stale connections and skip verified files after checking the manifest. The progress bar distinguishes direction and remote slots; expanded details no longer obscure the gallery controls or composer.
- **Scheduling:** refresh sender hours separately from the active schedule and pending edits. Daily windows are fixed in UTC, displayed and entered in the browser time zone. Existing grants remain valid.

- **Shared sync upload limit:** the source defaults to **5 MiB/s** across manifests, media and retries. Change it under **Codes & grants**, even during a transfer. Only an explicit `0` means unlimited. Regular downloads are unaffected.

- **Background sync:** collapse or close details, switch pages or close the browser without cancelling. New submissions and dispatch pause on both sides. Existing manual pauses survive. Access-code users can sign in and out, search, view, play and download authorized works and edit drafts, without seeing controls or transfer details. Backup and restore restrictions are unchanged.
- **Progress and diagnostics:** the percentage uses required transfer bytes, separate from reused and skipped files, and stays below 100% until confirmed. Review the latest result per slot. Match the sync ID in both admin logs for trigger, timing, stage, verified works and commit state.
- **Disconnect recovery:** before commit, the receiver can reconnect, verify the grant and compare the entire manifest before requesting only unverified files. Incomplete files restart from the beginning. Check the manifest item number for missing, inaccessible or incorrectly sized source media.

- **[Instance sync](#backups-restores-and-instance-sync) needs only the source home URL**, e.g. `https://image.example.com/web/`. Use **Check connection** without a pairing code to see whether the source is enabled. The source sends the current channel path over an encrypted connection only after successful pairing or verification of an existing grant. There is no fallback to the old API path.
- **Using Nginx or OpenResty?** Forwarding upgrades only on `syncserver` is not enough. If **Check connection** succeeds but pairing reports “Sync channel unavailable,” check the [source home location](#sync-nginx) first.
- **Seventh prefix: `SYNCSERVER_BASE_PATH`.** Set `/s/` for `/s/syncserver`. Leave it blank or set `/` for `/syncserver`. It inherits neither the API nor the home prefix. Changing only this prefix requires updating the source and its [proxy](#sync-nginx), not the saved URL or pairing.
- **Manual and scheduled sync are separate.** Pairing transfers no works. Manual sync can run outside scheduled hours. Only successful manual syncs, partial saves and commits awaiting confirmation start a 15-minute cooldown. Review existing grants before upgrading, especially those covering access-code users’ works. Pause incoming sync or revoke grants to prevent manual requests.
- **Update both peers to `.30`**, including [Windows installations](https://github.com/EttijBaqaee/Pictelier-Windows/releases/latest). Pause submissions, drain the queue, stop the app and back up the data and configuration. Keep the mount and `APP_SECRET`. Recreate the source first, then the receiver, with the [new image](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.30). Keep a valid pairing if the saved address matches the source home base URL. Otherwise change it to the home URL and pair again.

<details>
<summary>Previous release notes (0.3.66.15–0.3.66.28)</summary>

<a id="release-0-3-66-28"></a>

## What changes in 0.3.66.28

- **[Backups and restores](#backups-restores-and-instance-sync):** incremental snapshots reuse verified media volumes and restore independently. `APP_SECRET` encrypts the manifest, not media or the external volume index. Older plaintext manifests are supported. Merge appends history and related codes; replace overwrites local data.
- **Instance sync:** three manual or scheduled sources, one-way imports, origin tracking across backups, and verified media reuse. Later edits and deletions are not mirrored. Serving is off by default. Only `ALLOW_SYNC_SOURCE=yes` enables it, with a red privacy notice for access-code users.
- **Schedules and reservations:** the source sets daily hours (default 01:00–02:00, maximum 12 hours). The receiver sets an interval in hours or days, at least 15 minutes. If the source has tasks, skip this run after 30 minutes, at the next cycle or at closing, whichever comes first.
- **Pairing and privacy (same-version update):** only the source can include access-code users’ works, off by default. Authorized hours appear below the gallery. Peers exchange app versions and display only the first and last eight fingerprint characters. The source can pause new transfers. The receiver inbox distinguishes disabled source sync, a source pause, a disabled or revoked pairing grant, and connection errors. Pull the updated image, recreate both containers and pair again.
- **Maintenance:** submissions and dispatch pause while active work finishes. Backup and access-code media export no longer truncate queries at 100,000 and 5,000 tasks respectively.
- **Upgrading from 0.3.66.27:** pause submissions, drain the queue, stop the app and back up the full data directory and configuration. Keep the same mount, paths and `APP_SECRET`. Recreate with the [new image](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.28), verify history, profiles and credits, then resume submissions.

<a id="release-0-3-66-27"></a>

## What changes in 0.3.66.27

- **Meta Muse** now appears between ByteDance/BytePlus and Other protocols. [Set up separate image and video profiles](#meta-muse-setup) for text-to-image, image editing, text-to-video and image-to-video. Existing profiles do not need to change.
- **Browser cache:** admins and access-code users can inspect cached media separately from the browser's site storage estimate. The app tries to recover individual broken items. When WebKit refuses Blob storage, small files can use raw bytes instead. Private sessions can still discard data when closed.
- **Clearing local data** slows subsequent previews. Expand the control, type the displayed word and confirm again. This also removes local reference drafts and resets local preferences, not server tasks, media or credits.
- **Upgrading from 0.3.66.26:** pause submissions, drain the queue and back up the data directory and configuration. Keep the mount, paths and `APP_SECRET`, recreate with the new image, check history and credits and manually resume submissions. There is no need to clear the browser cache.

<a id="release-0-3-66-26"></a>

## What changes in 0.3.66.26

- **Recovery and credits:** reuse an existing video or poll its recorded upstream ID after restart. Never resubmit an interrupted video without an ID. Keep successful images, refund confirmed shortfalls and flag uncertain charges. Open details to prepare a draft for just the missing images. Verify the original charge, provider and access code before submitting. Clear failed tasks skips records with images or videos.
- **Scheduling and search:** keep the global task cap and set request limits per task (default 2) and per provider profile (default 4, with overrides). Polling occupies a slot. Text search builds a temporary index in batches and refreshes changed records. Later pages notify you of new items instead of inserting them.
- **Transfers:** stream attachments and video files, use browser downloads for large archives and budget 64 MiB for cached image objects. Reusing an optional `Idempotency-Key` with the same owner and payload returns the existing task. A changed payload gets 409. Receipts expire with their tasks.
- **Operations:** on the LAN, use Data management to pause submissions and drain active work. Pausing survives restarts; resume manually. Check disk and per-code logical usage; preview orphan cleanup, old full backups, non-favorite tasks before a date for one owner, or thumbnail repair. Up to 200 entries per batch, five-minute confirmation, rechecked before execution. Nothing is deleted automatically. Hard links can reduce space reclaimed.
- **Upgrade from 0.3.66.25:** stop submissions externally on the old version and drain the queue. Back up the data directory and configuration. Keep the same mount, paths, port and `APP_SECRET`; change only the image. Offline installations use `pictelier:0.3.66.26` with `pull_policy: never`. Verify health, history, quotas and media before reopening. To roll back restore the matching snapshot; never run two writers on the same directory.
- **Blank image for a single reference:** on by default when adding or switching to xAI Images; off by default for OpenAI-compatible Images, Responses, Chat Completions, Gemini and Volcengine Ark / BytePlus Seedream. Existing preferences and queued snapshots are retained. With exactly one reference, the server appends a 64×64 white PNG to the request only. The first image still owns the mask. No new gallery entry or extra output request is created. Public URL modes use temporary signed links. Check multi-image support first.
- **Retries:** the draft excludes uncertain requests and never submits automatically. Kie creation requests are not retried on disconnect; existing IDs can still be recovered. Videos over 24 MiB or with unknown size play directly without an extra copy.
- **Startup diagnostics:** refresh the temporary HTTP 503 page to check database, WAL/SHM, directories, visible `.env`, sizes, modification times, access and disk space. No secrets or file contents are shown. A container may have environment variables without an `.env` file. Check container logs for rejected mounts.
- **Dependencies and network:** Node.js 26.15.1, Fastify 5, Vite 8, TypeScript 7 and Tailwind CSS 4. Fonts, icons, styles and scripts ship locally; external announcement images require a click. Server-side GitHub update checks and configured provider requests remain enabled. Startup requires no dependency downloads. Source builds require package sources or caches.
- **Smaller runtime:** the signature-verified, hash-pinned FFmpeg 9.1 build extracts posters from common MP4/WebM videos including H.264, HEVC, VP9 and AV1. It is not a general transcoder. Unsupported formats still retain the original video. Build options, license and source URL are under `/opt/ffmpeg/share/licenses`.
- **Regression checks:** after building the server, run `npm run check:references` and `npm run check:startup`. Both use temporary directories and loopback listeners, not real model keys.

<a id="release-0-3-66-25"></a>

## What changes in 0.3.66.25

- **Gemini automatic aspect ratio**. In Auto mode, choose 1K, 2K, 4K or 8K and let the model determine the aspect ratio. Leave the tier on Auto to let the model choose both. Supported tiers vary by model.
- **Multiple image outputs**. Each returned image is saved separately, even when two outputs have identical content. Duplicate images no longer cause the task to fail.
- **Provider configuration**. Gemini URLs can end in `/models/model-name`. The settings form checks for blank model IDs and invalid timeouts. SVG output is displayed as `svg`.
- **Access codes and credits**. Legacy codes can use their shared budget again. Image and video balances now match how credits are deducted. Listing and clearing failed tasks covers all signed-in codes.
- **Provider access**. Individual selections now update correctly after choosing Allow all. This option covers existing profiles only. New profiles start with no access and zero credits.
- **Access and privacy**. Malformed cookies no longer interrupt page access. Only administrators see provider URLs in task details.

<a id="release-0-3-66-24"></a>

## What changes in 0.3.66.24

- **Native Google Gemini support**. Choose Google in Settings → API configuration to generate images from text or edit one or more references. References use Base64 by default, with an option to send public URLs.
- **Gemini model presets**. Switching to Google adds `gemini-nano-banana-3` only when neither the current model ID nor any saved ID contains `gemini`, ignoring case. Custom models are preserved.
- **Gemini image sizes**. The size picker previews the requested aspect ratio and 1K, 2K, 4K or 8K tier. Task cards and details show the dimensions and format of the returned image. Available tiers depend on the upstream model.
- **Completions image sizes**. Both text and reference-image requests now send the selected `size`, including `auto`. The provider determines the final resolution.
- **Provider labels**. Profile badges identify image and video providers. API configuration shows the protocol for each profile.

<a id="release-0-3-66-23"></a>

## What changes in 0.3.66.23

- **Provider groups:** choose a provider type before its API, grouped into OpenAI compatible, xAI, ByteDance/BytePlus, and Other protocols. xAI includes image and video APIs; existing profiles are classified automatically.
- **8K sizes:** add an 8K tier to aspect-ratio sizing, with a red warning to confirm model support. Existing 1K, 2K, and 4K tiers retain their size rules.
- **Model suggestions:** OpenAI compatible defaults to Images. Only Images adds `gpt-image-2`, and only when neither the current model nor saved models contain `gpt`.
- **xAI image options:** entering xAI Images enables 2K and the blank-image option for single-reference edits. Saved manual off settings are preserved. Blank images work with uploads and public reference URLs.
- **Retained controls:** keep GPT image extensions, generation parameters, and protocol-specific settings. Provider and API labels wrap on narrow screens.

- **Access-code editing:** add a clear edit entry for existing codes, including renaming, API grants, and image/video quotas while retaining used credits. Changed names and quotas show a √ button; click it or press Enter in the field to save. Leaving a field does not save. Whitespace is removed, and names allow up to the equivalent of 32 Chinese characters. Empty grants now deny all APIs, and each charged code must authorize the requested API.

<a id="release-0-3-66-22"></a>

## What changes in 0.3.66.22

- **Volcengine / BytePlus Seedream:** add Seedream 5.5 and 5.0 Pro generation and reference-image editing, using Base64 or public URLs. Reuse existing size settings, disable watermarks by default, and offer standard / fast generation for 5.0 Pro.
- **OpenAI Completions:** add image generation and single- or multiple-reference editing through `/v1/chat/completions`, including Base64, Markdown and image-link responses.
- **Protocol selection:** update labels and order, and wrap both selected labels and dropdown options on narrow screens.
- **Model suggestions:** add `dola-seedream-5-5-261028` and `dola-seedream-5-0-pro-260628` only when no saved model contains `seedream`; add `grok-imagine-image-2.0` in Grok compatibility mode only when no saved model contains `grok`.
- **Runtime image cleanup:** keep the runtime lean and exclude build caches and development remnants.

<details>
<summary>Volcengine / BytePlus: Seedream 5.5 and 5.0 Pro</summary>

Choose **ByteDance/BytePlus → Images API (/v1/images)** under provider settings and enter the matching platform's API URL, key and model ID. If no saved model contains `seedream`, the two BytePlus model IDs below are added automatically. For Volcengine, replace them with the corresponding `doubao-` IDs. Both regions use JSON `POST /images/generations` for generation and editing.

| Platform | Base URL | Seedream 5.5 | Seedream 5.0 Pro |
| --- | --- | --- | --- |
| Volcengine | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-seedream-5-5-261028` | `doubao-seedream-5-0-pro-260628` |
| BytePlus | `https://ark.ap-southeast.bytepluses.com/api/v3` | `dola-seedream-5-5-261028` | `dola-seedream-5-0-pro-260628` |

Up to 10 references are supported, using Base64 or verified temporary public URLs. Original, lossless and pixel perturbation modes remain available; lossy WebP retains alpha. Image size uses the existing size picker without additional model-specific pixel limits. The returned image determines the final size. Watermarks are disabled, and background uses the model default. Seedream 5.0 Pro offers standard / fast generation in advanced parameters. Multiple outputs use individual requests. Separate masks, markup attachments and layer decomposition are not supported; marks can be drawn into a reference image and described in the prompt.

Official API documentation: [Volcengine](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh) · [BytePlus](https://docs.byteplus.com/en/docs/modelark/image-generation-api)

</details>

<a id="release-0-3-66-21"></a>

## What changes in 0.3.66.21

- **Database failure pages:** after credential format checks, verify database access, integrity, schema initialization, and startup retrieval. Failures pause business startup, show the cause and recovery steps at the usual address, and repeat bilingual logs every minute without exposing credentials or stored data.
- **APP_SECRET decryption checks:** verify every saved provider key and access code before database migrations or task recovery. Decryption failures show a dedicated reminder explaining that the original secret may not match or encrypted data may be damaged, with steps to restore the original secret or a trusted backup.
- **Red paused status:** the startup-paused badge uses red text and a soft red background in both themes. The bilingual reminder to retain the original secret remains bold red.
- **Provider setup guidance:** complete deployment, sign in with the administrator password, and add or manage providers in the web UI.
- **Dependency updates:** update the Node.js 22 runtime, Vite, TypeScript, Fastify plugins, SQLite driver, and HTTP dependencies while retaining Tailwind CSS 3 theme compatibility.
- **Runtime image cleanup:** support the updated SQLite prebuild layout, retain only the target-platform binding, remove the unused Sharp WASM fallback dependencies, and continue removing build remnants and development files.

> [!CAUTION]
> Keep the original data directory and `APP_SECRET` when upgrading. Startup also pauses if a correctly formatted secret cannot decrypt stored data. Do not replace the original secret or delete the database.

<a id="release-0-3-66-20"></a>

## What changes in 0.3.66.20

- **Credential validation:** remove the fixed default secret. Both `APP_SECRET` and `ADMIN_PASSWORD` are required, must contain at least 8 characters, and cannot contain whitespace. Invalid credentials pause business initialization while the container keeps running, with bilingual errors every minute that never include credential values.
- **Temporary configuration page:** invalid credentials display a bilingual page at the usual address, with the Pictelier appearance, specific problems, correction steps, light/dark themes, and mobile layouts. Login, configuration writes, and task APIs stay unavailable; health checks continue to fail.
- **Selected login outline:** the active Access code / Administrator option has a blue rounded outline that follows the selection and improves visibility in both themes.
- **Runtime image cleanup:** remove type declarations, source maps, development fixtures, and redundant TypeScript sources from production dependencies while retaining runtime code, media capabilities, and license notices. SHA-256 comparisons also avoid duplicate FFmpeg libraries already supplied by the runtime base. The Linux amd64 image measures about 703 MB, down 7.4% from about 759 MB in 0.3.66.19.

> [!CAUTION]
> Check both credentials before upgrading. Missing, empty, short (under 8 characters), or whitespace-containing values pause business startup and show the configuration page. Do not directly replace an existing `APP_SECRET`; migrate encrypted data first. Keep the original secret and data directory during a normal upgrade.

<a id="release-0-3-66-19"></a>

## What changes in 0.3.66.19

- **Pictelier icons:** show an original framed P mark beside the login, home, and settings titles, with narrow-screen layouts, multi-size ICO and SVG favicons, PNG home-screen icons, and a maskable PWA icon.
- **Login version:** display the current version below the login card. It updates with the project version and works in both languages and themes.
- **Smaller image:** assemble a clean runtime without old patch layers, package managers, or SQLite build intermediates. Include only the FFmpeg runtime and software codec libraries needed for video posters. The image is approximately 759 MB and the offline archive 208 MB, about 40% and 37% smaller than 0.3.66.18.

<a id="release-0-3-66-18"></a>

## What changes in 0.3.66.18

- **Reuse the active login cache:** retain downloaded images across pagination, returning to the page, and reloads while the login remains valid. Previews and originals use session-isolated caches of encoded files and merge concurrent downloads. Sign-out, login expiration, and identity changes clear private caches; persistent cache capacity remains managed by the browser storage quota.
- **Configuration and secret protection:** usage-code provider options no longer expose proxy addresses or credentials. Regular administrator endpoints return masked API keys; saving an empty key preserves the existing secret. Explicit administrator backup exports retain complete configuration.
- **Kie reference uploads:** custom Kie endpoints use their own upload API; official endpoints retain the official upload service. Upload requests cannot redirect with API credentials.
- **Browser privacy isolation:** private media is excluded from the Service Worker cache. Image and video caches and drafts are isolated by session identity, cleared on sign-out or identity changes, and protected against late writes from old requests.
- **Original-image performance:** details and fullscreen previews load only the current original image and use preview resources for thumbnails. Viewing no longer automatically re-encodes images through Canvas, reducing duplicate downloads and memory use.
- **Image-task restart recovery:** validate and retain saved outputs and repair missing thumbnails. Recoverable Kie tasks retrieve the original results without generating again. When remaining results cannot be confirmed, mark the task interrupted and retain valid outputs and deducted credits to avoid duplicate submissions and accounting.
- **Bundled fonts and dependencies:** include Noto Sans SC and Maple Mono locally, remove external font requests, and update frontend and backend dependencies.
- **AI scripting guide:** refresh usage-code, configuration selection, quota, and path instructions, with a discoverable guide link that does not alter the login interface.

<a id="release-0-3-66-17"></a>

## What changes in 0.3.66.17

- **Reuse a reference directly:** open a reference image from a historical task and select **Add as reference** to add the current original image to the input area without opening the editor. Generated-image previews support the same action, with existing preprocessing, deduplication, and reference limits.
- **Mobile toolbar:** buttons use compact spacing and text on narrow screens, scaling the row when needed to retain all labels on one line.


<a id="release-0-3-66-16"></a>

## What changes in 0.3.66.16

- **Startup credential checks:** whitespace anywhere in `APP_SECRET` or `ADMIN_PASSWORD` pauses application startup and logs the affected variable names without their values. The container stays running but does not pass its health check. Correct the Compose environment and recreate the container. Secrets are never silently trimmed.
- **Login whitespace handling:** typing and pasting preserve the entered text. Submitting the form removes all whitespace from administrator passwords and usage codes. Adding a usage code and server-side validation use the same rule.
- **Upgrade note:** remove whitespace from existing administrator passwords.

> [!CAUTION]
> <ins>**If an existing `APP_SECRET` contains whitespace, migrate the data first. Do not edit it directly.**</ins>
>
> Editing the secret directly can make stored API keys and usage codes unusable.

<a id="release-0-3-66-15"></a>

## What changes in 0.3.66.15

- **Public reference images with variation:** Pictelier prepares and saves a copy before submitting the task. The provider downloads the same file on every request to that URL, avoiding repeated encoding during downloads.
- **Copy lifetime:** Valid links keep working after a server restart. The server automatically removes copies after their links expire.

</details>

<a id="section-1"></a>

## Interface preview

<p align="center">
  <img src="asset/preview-home-en-0.3.66.19.png" alt="Server-hosted gallery and tasks" width="100%" />
  <img src="asset/preview-settings-en-0.3.66.19.png" alt="Server data management" width="100%" />
</p>

Interface preview (0.3.66.19) with demonstration data for the server-hosted gallery and data management, including the new Pictelier icon.

<a id="section-2"></a>

## Docker deployment

Docker Engine and Docker Compose v2 are sufficient. The application runs as UID/GID **1000** and listens on port **8787**. The supplied Compose template publishes it on port **8787** by default.

The default data directory is `./docker-data` inside the Compose project. Startup creates it and prepares write permissions before running the application as UID/GID 1000. Set `APP_DATA_DIR` to an absolute path if you want a different dedicated data directory.

Use [deploy/docker-compose.yml](deploy/docker-compose.yml) for a prebuilt image, or combine it with [deploy/docker-compose.build.yml](deploy/docker-compose.build.yml) to build from source. Copy [deploy/.env.example](deploy/.env.example) to `.env` beside the Compose file and set:

```dotenv
APP_SECRET=replace-with-a-stable-random-secret-at-least-32-characters
ADMIN_PASSWORD=replace-with-your-admin-login-password
APP_DATA_DIR=/opt/pictelier-data
APP_PORT=8787
```

Generate a random secret with `openssl rand -hex 32`. Keep the secret and your data directory when upgrading. API keys and encrypted data rely on the existing secret.

Start or update the application:

```bash
docker compose pull app
docker compose up -d
```

Pin the image to `ghcr.io/ettijbaqaee/pictelier:0.3.66.31` for a fixed version. `latest` follows the most recently published version. Release images target Linux amd64. The GHCR image and offline release archive contain the same application.

For offline installation, run `docker load -i pictelier-0.3.66.31-amd64.tar.gz`, then use the local image `pictelier:0.3.66.31` with `pull_policy: never` in Compose. Download the archive and `docker-compose.offline.yml` from the [release page](https://github.com/EttijBaqaee/pictelier/releases/tag/v0.3.66.31).

### Building from source

Clone or download the desired version, then configure the build template:

```bash
git clone --branch v0.3.66.31 https://github.com/EttijBaqaee/pictelier.git
cd pictelier/deploy
cp .env.example .env
# Edit .env and set APP_SECRET, ADMIN_PASSWORD, and APP_DATA_DIR before starting.
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

The production image uses a clean Debian runtime with the Node executable, production dependencies and current build output. It excludes old release layers, build tools, npm, Yarn and SQLite build intermediates, while retaining FFmpeg software codecs for video poster extraction and data-directory permission setup. Desktop GPU drivers are excluded.

`APP_SOURCE_DIR` must point to the source root containing `package.json`, `server/`, and `deploy/`. The standard [Dockerfile](deploy/Dockerfile) installs dependencies and builds the application inside Docker. [Dockerfile.1panel](deploy/Dockerfile.1panel) requires an existing Linux dependency cache; use the standard Dockerfile for a clean source checkout.

<a id="section-3"></a>

## 1Panel

Create a Compose application and paste the full [deployment template](deploy/docker-compose.yml). Set `APP_SECRET` and `ADMIN_PASSWORD` in its environment settings. Leave `APP_DATA_DIR` empty to use `./docker-data` inside the Compose project, or set an absolute path to a dedicated data directory. For a 1Panel project named `pictelier`, the default usually resolves to `/opt/1panel/docker/compose/pictelier/docker-data`. Keep the container port at 8787; change the host port if needed.

At startup, the container prepares the data directory and existing files for UID/GID 1000, then runs the application as that user. Keep the template's entrypoint and capability settings. Use a directory dedicated to Pictelier; do not mount system directories or another application's data.

Compose environment variables use either a mapping or a list. For example:

```yaml
environment:
  APP_BASE_PATH: "web"
  API_BASE_PATH: "a"
  SYNCSERVER_BASE_PATH: "/s/"
```

The equivalent list form is `- APP_BASE_PATH=web`. Do not mix the two forms. Recreate the container after changing environment variables.

<a id="section-4"></a>

## Paths and reverse proxies

Path prefixes can be changed at runtime without rebuilding the image. Plain names such as `web` and slash-wrapped names such as `/web/` are both accepted.

| Environment variable | Example | Result | Default |
| --- | --- | --- | --- |
| `APP_BASE_PATH` | `web` | `/web/` home, icons, manifest, service worker | `/` |
| `ASSETS_BASE_PATH` | `s` | `/s/assets/` scripts and styles | Home prefix |
| `API_BASE_PATH` | `a` | `/a/api/…` | `/api/…` |
| `MEDIA_BASE_PATH` | `m` | `/m/media/…` | `/media/…` |
| `REFERENCE_BASE_PATH` | `r` | `/r/references/…` | `/references/…` |
| `HEALTH_BASE_PATH` | `h` | `/h/health` and `/h/health/` | `/health` |
| `SYNCSERVER_BASE_PATH` | `/s/` | `/s/syncserver` | `/syncserver` |

The five backend prefixes are independent of one another and of the home prefix. With the settings above, enter `https://image.example.com/web/` on the receiver, not `/a/` or `/s/syncserver`. Assets and sync can share `/s/` because their routes are distinct. Only assets inherit the home prefix when unset; set `ASSETS_BASE_PATH=/` to serve them at `/assets/`. Whether this instance serves as a source is controlled separately by `ALLOW_SYNC_SOURCE`, which defaults to `no`.

Forward all configured paths to the same application, preserving their full paths and query strings. See [deploy/nginx.conf.example](deploy/nginx.conf.example). Keep API connections open for long generation requests and disable proxy buffering for server-sent events. Configure proxy upload limits to match the application limits.

Set `TRUSTED_PROXIES` to the actual proxy IP addresses or restricted CIDRs, comma-separated. It is empty by default. Only explicitly trusted proxies can supply forwarded client addresses.

<a id="sync-nginx"></a>

### Nginx / OpenResty on the sync source

Only change the **source** if the receiver connects through a proxy. The source needs `ALLOW_SYNC_SOURCE=yes`. If only the proxy configuration changes, check and reload Nginx or OpenResty. Recreate the container only if its environment changes. The receiver needs no new inbound port.

**Why does Check connection succeed while pairing reports “Sync channel unavailable”?** The check only sends `HEAD` to the home URL to read the sync switch. Pairing and reconnection require an HTTP/1.1 `Upgrade: pictelier-sync-v2` at **that same home URL** before the receiver can use `syncserver`.

**1. Check the home location.** For `APP_BASE_PATH=pictelier`, edit `location ^~ /pictelier/`, not the redirect at `location = /pictelier`. Allow `HEAD` and keep `proxy_http_version 1.1;`. **Replace** `proxy_set_header Connection "";` with these two lines. Do not keep the old directive or add duplicates:

```nginx
proxy_set_header Connection $http_connection;
proxy_set_header Upgrade $http_upgrade;
```

**2. Check the transfer location.** If one `pictelier` location covers both paths, or a separate channel already forwards upgrades correctly, only the home location needs fixing. Do not replace `Connection` globally. Leave API, SSE and static asset rules alone.

If the channel is separate and not yet configured, add [this block](deploy/nginx-sync.conf.example) in the same `server` in place of any old sync-only rule. Use the home upstream without a trailing slash. Leave the location as shown for a blank prefix or `/`. With `SYNCSERVER_BASE_PATH=/s/`, change the first line to `location = /s/syncserver {`.

```nginx
location = /syncserver {
    # Optional: replace with the receiver's actual LAN IP before uncommenting.
    # if ($remote_addr != 192.168.1.23) { return 404; }
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Connection $http_connection;
    proxy_set_header Upgrade $http_upgrade;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

Restrict sync to the required LAN receivers, not the entire home page. Never trust a receiver or shared gateway as a proxy. Preserve the original `Upgrade`, `X-Pictelier-Sync` and bidirectional stream; do not force `websocket` or inject credentials. If unsupported, use a private LAN connection instead of disabling site protections.

**3. Verify.** In 1Panel, check the configuration and reload OpenResty if it passes. On the receiver, enter only the home URL, e.g. `https://image.example.com/pictelier/`. For a new pairing, generate a fresh code on the source and use it within 30 seconds. For a valid existing pairing, try manual sync instead.

- **Still seeing “Sync channel unavailable”?** Check both versions, the LAN client IP seen by the source and whether every proxy forwards the custom upgrade at the home URL.
- **Pairing saved, but the sync service is unreachable?** Home verification succeeded. Keep the pairing and check the transfer path and upgrade headers. After fixing the route, try manual sync and re-enable scheduling if needed. Opening the channel directly in a browser normally returns an Nginx-style `404`; this does not test pairing.

**Serving sync is off by default.** Only on the source, set `ALLOW_SYNC_SOURCE=yes` (or `ALLOW_SYNC_SOURCE: "yes"` under Compose `environment`) and recreate the container. Only literal lowercase `yes` enables it. Unset, empty, `YES`, `true` and `1` all disable issuing codes and accepting connections, including existing grants. Receiving works and revoking saved grants remain available. The switch preserves the identity and unrevoked grants across restarts. When enabled, access-code users see a red privacy notice above the gallery even before pairing. Administrators do not see this notice.

<a id="section-5"></a>

## Provider setup

Log in as administrator and open **Settings → API configuration**. Add the provider URL, server-side API key, exact model name, and interface mode. Set one profile as the default. Provider-specific timeout and proxy options belong to each profile.

Choose a provider type, then its API:

| Provider type | APIs |
| --- | --- |
| OpenAI compatible | Images (`/v1/images`), Responses (`/v1/responses`), Completions (`/v1/chat/completions`) |
| xAI | Images (`/v1/images`), Videos (`/v1/videos`) |
| Google | Gemini API (`/v1beta`) via `/v1beta/models/{model}:generateContent` |
| ByteDance/BytePlus | Images (`/v1/images`); requests use the Ark / BytePlus `/api/v3/images/generations` protocol |
| Meta Muse | Muse Images (`/v1/images`), Muse Videos (`/v1/videos`) |
| Other protocols | Venice Images (`/image/*`), WaveSpeed (`/api/v3`), Kie AI Jobs (`/api/v1/jobs`) |

OpenAI compatible defaults to Images and retains GPT image extensions. xAI shows separate image and video options. Aspect-ratio sizing includes 8K; confirm model support before using it.

Set the request timeout per provider in the web UI. Recreating the container does not overwrite saved profiles.

### Meta Muse setup

Choose **Meta Muse** in API settings, enter the API key and save. The default base URL is `https://api.meta.ai/v1`. Create separate profiles and grant access separately for images and videos. Refer to uploaded images by position using `@Image1`, `@Image2`, etc.

- **Muse Images** (`muse-image-2.0`): generate or edit 1–10 PNG, JPEG or WebP images per request, using auto or custom dimensions. Up to 10 reference images; repeated mentions count. No blank image or separate mask. Send Base64 by default or enable verified temporary public URLs.
- **Muse Videos** (`muse-video-2.0`): generate from text or up to 20 reference images. Select 4–30 whole seconds at 720p, including ultrawide 21:9. Defaults to 10 seconds and 16:9. The server polls the saved job ID, resumes after a restart without resubmission, and downloads MP4 with authentication. Video/audio references and extensions are not supported yet.

Provider and profile limits may be lower. Run `npm run check:muse` after building the server to test against a loopback fixture. See Meta's [image](https://dev.meta.ai/docs/muse-image.md) and [video](https://dev.meta.ai/docs/muse-video.md) guides.

### Google Gemini setup

Choose Google and enter the API URL, key and exact model ID supplied by your provider. Pictelier adds `/v1beta` to a root URL and preserves an existing API version path. The editable `gemini-nano-banana-3` preset is a provider-specific model name.

Auto lets the model choose the dimensions. Custom dimensions map to a nearby aspect ratio and resolution tier. For edits, attach reference images and describe the changes in the prompt. Separate masks and markup layers are unsupported. Enable public URLs only if your provider can retrieve images through `fileData.fileUri`.

### Optional image extensions

In an Images profile, open **Image extensions**. The switch defaults to off. Enter the exact model ID, then select only the features that this provider supports for that model.

The configuration belongs to the profile and full model name. A different model starts without selections. Changing the endpoint URL clears the extension configuration. Seedream and Grok may expose OpenAI-compatible APIs without supporting OpenAI model extensions.

Extensions are off by default; select features manually using your provider’s documentation. Selecting a feature permits its parameters to be sent; it does not confirm provider support. Unsupported requests may fail or still incur charges, so check your provider’s documentation first. Without feature selections, requests retain their existing parameters. Changing to an unconfigured model resets unavailable quality/format choices and removes optional extension fields from the draft. A markup attachment cannot be silently treated as a legacy mask; remove it or select a profile with markup enabled.

Supported extension controls:

| Control | Behavior |
| --- | --- |
| Complexity | Optional `low`, `medium`, or `high`; omitted by default |
| Extended quality | Adds `xhigh` and `max` when explicitly enabled |
| Markup | A separate transparent PNG overlay on the first reference image |
| SVG | Text-only generation, one output, no compression setting |
| GIF | Text-only generation with optional frame count and frame duration |
| SVG authoring model | Optional author model and reasoning effort; omitted when blank |

Open **Parameters → Advanced parameters** to use these controls. To annotate an image, add a reference and select **Annotate the first reference**. The editor supports freehand strokes, rectangles, arrows, an eraser, undo, and clear. The overlay has the same dimensions as the first submitted image, contains transparency, and is sent separately from the original. Markup and masks are mutually exclusive.

GIF frame limits default to 16. An administrator may raise the limit to 64 only when the provider supports it. Frame duration is 20–2000 ms. SVG/GIF do not use image-edit requests or compression settings. Reusing either format as a reference creates a raster reference while preserving the original output file.

Confirmed official model IDs include `gpt-image-2.6-sunburst` and `gpt-image-2.6-flare`. A relay may expose a different alias; configure the exact value it accepts. A name alone does not confirm that a relay implements the associated features. See the [official image guide](https://developers.openai.com/api/docs/guides/image-generation).

### Public reference URLs

For providers that require JSON image URLs, enable **Use public reference URLs** in a supported profile and enter the public origin, such as `https://example.com` or `http://public-ip:port`. Do not include a path. Choose **xAI → Images** for Grok image requests. Codex CLI mode remains mutually exclusive with public reference URLs.

Completions sends references via `image_url`, Gemini uses `fileData.fileUri`, Ark / BytePlus uses `image`, and Muse Images uses `images[].image_url`. The upstream provider needs access to the temporary URLs.

Standard Images profiles send `images[].image_url` and optional `mask.image_url`. Grok profiles send `image.url` for one reference or `images[].url` for multiple references in their selected order, without masks. Both use `/v1/images/edits`. Disabling public URLs restores file uploads for standard Images or Base64 images for Grok. Without references, text-to-image behavior is unchanged.

Use **Check public access**, then save the profile. The application retrieves a temporary image through that origin and checks its contents without calling the provider. The reverse proxy must preserve the reference path and signed query string and must not add an extra login requirement. The check confirms access from this server; provider network access may differ.

Temporary URLs remain valid for at least one hour, or twice the configured request timeout plus 60 seconds when longer. Expired tasks need resubmission. Changing the origin or reference prefix requires another check. Keep the origin free of credentials and private query parameters.

<a id="section-6"></a>

## Language and appearance

Use the **EN / 中文** control to change language. To restore automatic selection, choose **Follow browser** in **Settings → Preferences → Interface language**.

Use the appearance control to choose system, light, or dark. System follows the browser’s preferred color scheme and updates when it changes. Theme transitions respect the operating system’s reduced-motion setting. These preferences are stored locally; switching them preserves the current prompt and form drafts.

<a id="section-7"></a>

## Usage codes, tasks, and data

Administrators can create usage codes, limit which providers they may use, set image/video quotas, and manage distribution settings. Users access only their permitted tasks and media. Tasks support reference reuse, favorites, archiving, and deletion.

To edit an existing code, open **Settings → Distribution**, then select **Edit access and quotas** on its card. You can rename the code in the bordered field at the top of its card. A √ button appears when the name changes; click it or press Enter in the field to save. Leaving the field does not save. Names allow up to 32 Chinese characters or 64 English letters/digits, or an equivalent mix, for both creation and renaming. All whitespace is removed from input. Renaming keeps the access code itself unchanged. Toggle API tags to grant or revoke access. No selected APIs means no API access. Enter a total image/video quota or a relative change such as `+10` or `-5`; click the √ button that appears after a change or press Enter in the quota field to save. Leaving the field does not save. All whitespace is removed from quota input. Used credits remain unchanged, remaining credits stop at zero, and quota changes are logged. Grants apply to API profiles; create separate profiles when models need separate access.

The server stores its SQLite database and uploaded/generated media under `/app/data`. Persist the entire directory. Use the administrator data controls to export or restore application backups and manage media exports. Keep backup archives private because they contain application data and provider configuration.

### Backups, restores, and instance sync

Connecting through a proxy? See [Nginx on the sync source](#sync-nginx). When upgrading, check [both versions and the saved home URL](#release-0-3-66-31).

Go to **Settings → Data management** on a local or LAN administrator session. Multiple admin devices can remain signed in. Backup operations pause submissions and dispatch across the instance. Running work finishes before a snapshot is written. The first backup wins; competing requests are canceled, not queued. **Force stop** is available before the final commit. A manual submission pause survives maintenance.

- **Incremental backup** saves a complete manifest and reuses verified, unchanged media volumes as hard links. Changed volumes or unsupported filesystems fall back to rewriting. Copy a complete snapshot directory to restore independently. Never edit linked parts in place. New manifests are encrypted with `APP_SECRET`; media and file information in the index are not. Preserve the secret separately. Legacy plaintext backups remain readable.
- **Replace and restore** replaces local content, codes, provider profiles and settings. Pause admissions and drain the queue first. Interrupted work is not replayed; undispatched reservations are released. Identical verified local media can be reused. **Merge works** instead appends finished history and access codes without replacing local settings. Enter the source `APP_SECRET` only for an encrypted backup using a different key.
- **Sync upload limit:** the sending administrator can set a shared sync upload limit under **Codes & grants**. The default on new or upgraded instances without a saved setting is **5 MiB/s** (5,242,880 bytes per second). Enter 0.001–1024 MiB/s, or explicitly enter 0 for unlimited. Changes apply to ongoing snapshots, media and retries, not web downloads.
- **Recovery and failure codes:** when both peers support it, an active transfer can reauthenticate, check the grant and manifest digest and resume within a file before verifying its full hash. Older peers may restart the unfinished file. Offsets do not survive a restart or the end of a job. Recognized failure codes can fill missing diagnoses on a later sync of the same task, origin and owner. Free-form error messages are not sent.
- **Instance sync**: Sign in locally on each instance over a trusted management network or HTTPS. Under **Receive works**, select a slot and enter only the **source home URL**, including `APP_BASE_PATH`, without appending `/api` or `/syncserver`. For `web`, use `http://192.168.1.20:8787/web/`; for an empty prefix, use `http://192.168.1.20:8787/`. Bare domains default to HTTPS. **Check connection** needs no code and reports only whether serving is enabled.
- **Pairing:** On the source, open **Codes & grants**, set the scope and daily window for scheduled runs and generate a 16-character, case-sensitive code using letters and digits except `0oO1iIlLq9g47`. Complete pairing within **30 seconds**. Use, regeneration, revocation, exhausting attempts, or restart invalidates the code. Check the scope shown with the code and share it only with a trusted receiver. Immediately after initial pairing succeeds, the receiver checks the actual sync channel **without transferring works**. It repeats this check after verifying the grant at the home URL on each manual or scheduled reconnect. Verify the source fingerprint and scope before requesting a manual sync or saving a schedule. No administrator credential or web session is exchanged.
- **Authorization:** A home `HEAD` request (e.g. `HEAD /web/`) exposes only a protocol marker and `X-Pictelier-Sync-Enabled: yes/no` for sync, never a channel path. Pairing upgrades the same home URL over HTTP/1.1 with `Upgrade: pictelier-sync-v2`. Each new code has a unique random 16-byte salt. A key derived with scrypt proves knowledge of the code via TLS 1.3 PSK; neither the code nor a reusable hash is sent. Manual and scheduled reconnects first verify the existing grant key and peer identity at the home URL.
- **Transport:** Only after verification does the source send the current same-origin channel path and a short-lived, single-use proof over the encrypted connection. Reading channel status or upgrading for transfer requires a valid proof. Works travel only through that channel. Both instances need `Pictelier-Sync/2` and LAN access. Channel-bound Ed25519 signatures verify both pinned SHA-256 fingerprints. Outer HTTPS still validates its certificate; no API fallback. Provider settings, API keys, proxies, preferences and management logs are excluded.
- **Identity and upgrades**: Keep the same database volume (`APP_DATA_DIR`, mounted at `/app/data`) and `APP_SECRET` across image upgrades and container recreation. Administrator password changes do not change fingerprints. If decryption fails, check the volume and secret; keys are not silently replaced. A fresh database or a full wipe creates a new identity. Never clone a live installation with its keys. Private keys and grants are encrypted locally and excluded from application backups; replace restores preserve the local identity. On a mismatch or revocation, verify the peer before pairing again.
- **Manual sync:** use a valid saved pairing, even outside scheduled hours. The source must be enabled and not paused. The same scope applies to manual and scheduled sync. A manual request does not save edits, reset the interval or replace a scheduled reservation.
- **Manual cooldown:** only successful manual syncs, successful partial saves and commits awaiting confirmation start a **15-minute** wait across all slots for that peer. Failures, cancellation, discard and busy waits do not add a cooldown. Changing slots, toggling schedules, restarting or pairing again cannot shorten an existing wait.
- **Deferred runs:** this wait does not reset the recurring interval. Any scheduled run due during the wait is deferred until it ends, or until the next opening if the daily window has closed. For example, with a `01:00–02:00` window, a manual sync ending at 01:50 bars further sync until 02:05. A scheduled run due at 01:55 must wait until 01:00 the following day. Manual sync is available again at 02:05.
- **Three source slots:** schedule each slot independently (off by default). Choose hours and minutes (15 minutes to 8,760 hours total) or 1–365 whole days. Enabling or changing the interval recalculates the next run on save. The interval resets when a scheduled transfer starts. Editing or disabling the schedule cancels the old scheduled reservation, not a pending manual request. Only an address, slot or content scope change needs a new code. **Clear slot** forgets the local grant and plan. Revoking on the source interrupts uncommitted transfers without deleting previous imports.
- **Codes & grants:** edit hours or disallow automatic sync for an individual receiver without pairing again. The source enforces the policy on each new session; receivers refresh on idle polls or reconnect, notify administrators and drop scheduled reservations only. Current transfers and manual requests continue. Restoring permission never enables scheduling automatically.
- **Scheduled hours:** the sender sets a daily window of 1 minute to 12 hours per grant, default `01:00–02:00` local time. Hours are fixed in UTC; browsers and the Windows desktop convert to and from their local time zones. A daylight saving change shifts the displayed hours. Existing grants retain their original instants. Windows can span midnight and exclude the end time. Active and authorized manual transfers are unaffected. Access-code users see scheduled windows without peer details.
- **Receiver controls:** Refresh hours reads the sender policy without downloading media. The active schedule remains in force until you save your edits. The progress bar shows direction and a short peer fingerprint. A remote receiving slot belongs to the receiver, not the sender. Reconnects wait for the previous session to release, check the manifest again and skip files already verified in that run. Restart previously failed transfers manually.
- **Busy source:** uploads, queued, active and downloading tasks take priority. The receiver retries about every 20 seconds without pausing either instance. Manual requests wait up to 30 minutes regardless of scheduled hours. Scheduled requests expire after 30 minutes, at the next cycle or at closing, whichever comes first. The next scheduled run remains enabled.
- **Pause incoming sync** under **Codes & grants** or on the sender progress screen blocks new starts only. Active transfers continue and grants survive. The pause persists until resumed, including across restarts. Both peers exchange and display their last reported app versions on pairing and reconnect.
- **Admin inbox:** the envelope in the receiver header shows a private message if the source is disabled or paused, its home URL is unreachable, or a grant or identity is invalid. Only the last case disables the slot. Each of these issues is reported once per slot until resolved. Mark one or all messages as read. You can also delete individual messages or delete all read messages without removing unread ones. Messages stay on this instance and are not included in backups or transfers.
- **Home verification succeeds but `syncserver` is unreachable:** the pairing remains valid. The receiver turns off scheduled sync for that slot and cancels its scheduled reservations and pending manual requests. Each instance gets one admin-only inbox message per incident for the same pair of instances. Marking it as read, retrying or restarting does not generate duplicates. After fixing the channel, try a manual sync, then re-enable the schedule if needed. **Scheduling does not resume automatically.**
- **Reservations:** scheduled runs due outside the window are combined into one reservation for the next opening. Each slot can also have a separate manual request waiting for the source to become idle. Waiting does not lock either instance or transfer data. Reservations survive a restart without extending deadlines. The receiver checks about every five seconds, runs serially after local maintenance and skips missed windows without replaying a backlog. Use **Cancel reservation** under **Receive works** or on the administrator maintenance screen before execution. This cancels only the selected request, not future cycles. Clearing or successfully re-pairing a slot removes its pending requests. If the source is offline, busy or has revoked access, check the result before retrying or pairing again.
- Update both ends for incremental transfers. The receiver skips known original identities and requests missing media only. Inputs and outputs are verified by SHA-256 and size, with a single transfer per digest and independent paths and permissions.
- Before commit the receiver has three choices, each requiring confirmation. **Save verified works and stop** commits complete works and their associated codes, discarding incomplete files. **Discard this download** removes the current batch, including verified but uncommitted works, and checks for cancellation acknowledgment from the sender. **Force stop and clear this download** interrupts a stuck transfer and clears the uncommitted batch. **Force stop sending** on the sender keeps the source files. Previous imports and future schedules are unaffected. The next sync fetches missing content.
- Only the source can turn on **Include works by access-code users** before issuing a code. The default is administrator works only. Enabling it also transfers associated access codes, prompts, references and generated media, keeping ownership separate. The receiver can view but cannot change this scope. Changes apply to new codes only; revoke an existing grant to stop it immediately. New codes imported with works are disabled without provider grants. Conflicting logins abort the merge. Repeat sync skips imported source IDs and does not mirror edits or deletions. This is independent of gallery visibility.
- **Upgrading from `.28`:** in addition to [checking the home URL](#release-0-3-66-31), review the source’s grants, especially those for access-code users’ works. Pause incoming sync or revoke any grant that must not allow manual sync at any time. Untyped reservations from older versions remain subject to scheduled hours. Invalid grants stay invalid. The admin UI and API show only the first and last eight fingerprint characters. Connections still verify the full fingerprints.
- Both sides display a shared sync ID and pause submissions and dispatch. If the connection cannot be restored before commit, the operation is cancelled. If the final acknowledgment is lost, check both logs before retrying. The sender releases an abandoned lease about 30 seconds after the last valid heartbeat. Run `npm run check:maintenance` after building the server for regression checks.

The application automatically checks historical input images at startup and after backup restoration, and deduplicates new uploads as well. Identical inputs share disk storage through hard links while retaining each task's image IDs, paths, permissions, order, and mask associations. Storage is released when the last reference is deleted. The data filesystem must support hard links; otherwise, separate files are preserved.

<a id="section-8"></a>

## Environment reference

| Variable | Meaning |
| --- | --- |
| `APP_SECRET` | Required stable signing/encryption secret without whitespace, at least 8 characters; 32+ random characters recommended |
| `ADMIN_PASSWORD` | Required web administrator login password without whitespace, at least 8 characters |
| `APP_DATA_DIR` | Host persistence directory used by Compose |
| `APP_PORT` | Host port, default 8787 |
| `PORT` / `HOST` | Container listener, default 8787 / 0.0.0.0 |
| `DATA_DIR` | Container persistence root, `/app/data` in the template |
| `WEB_DIST_DIR` | Built web directory, `/app/dist` in the template |
| `CORS_ORIGIN` | Allowed origin, `*` by default; use full scheme/host/port when restricted |
| `UPLOAD_MAX_FILE_MB` | Per-file limit, default 32 MiB, range 1–1024 |
| `UPLOAD_MAX_TOTAL_MB` | Aggregate attachment limit, default 128 MiB, range 1–2048 |

Neither credential has an application default. If either is missing, empty, shorter than 8 characters, or contains whitespace, business startup pauses while the container stays running and serves a temporary configuration page at the usual address; health checks still fail. Bilingual Chinese/English errors repeat every minute, without exposing credential values in logs or on the page. Correct the environment and recreate the container. The official Compose template rejects missing required variables before container creation.

Startup validates `APP_SECRET` and `ADMIN_PASSWORD` first, then opens existing databases read-only, checks integrity, and verifies decryption of every saved provider key and access code. Schema initialization and startup/task retrieval checks follow before business services start. Database open, integrity, decryption, schema initialization, or retrieval failures display a temporary page with the corresponding cause and recovery steps at the usual address. Business endpoints and health checks return HTTP 503; bilingual errors repeat every minute without exposing credentials or stored data. Decryption failures may indicate a mismatched secret or damaged encrypted data; restore the original secret or a trusted backup. Keep and back up the original data directory, fix the problem, and restart the container. Do not delete the database or replace the original secret.

Configure providers in the web UI as administrator. On a new database the “Environment default profile” is an empty form, not a usable provider until saved. Remove any old provider initialization variables from Compose. They are ignored, and existing profiles stay in the database.

All seven prefixes (home, assets, API, media, public references, health and sync) may be empty but must not contain whitespace anywhere. An invalid prefix pauses startup before opening the database. HTTP 503 diagnostics identify invalid variable names without disclosing their values. If the home prefix itself is invalid, check `/` or the container log, then correct the setting and recreate the container.

<a id="section-9"></a>

## Updates and backups

1. Export a backup and record the current image tag, data mount, `APP_SECRET`, password, and path settings.
2. Stop the container before copying the entire persistent directory, including SQLite WAL/SHM files if present.
3. Confirm that the data mount and host filesystem are writable. Startup prepares the dedicated directory and existing files for UID/GID 1000.
4. Keep the original data mount and secret, update the image tag, then recreate the container. Database schema changes are applied automatically.
5. Open the configured application path and confirm that the existing tasks and provider profiles are present.

The entrypoint prepares ownership and owner permissions before dropping to UID/GID 1000. This includes the database, WAL/SHM files, media, and backups. It preserves file contents and hard links, does not follow symbolic links, and does not cross filesystem boundaries.

For `SQLITE_READONLY` or `EACCES`, confirm that `/app/data` is mounted read-write and that its host path is correct. A read-only host filesystem must be repaired on the host. If NFS or another storage system prevents ownership changes, prepare the dedicated directory and files for UID/GID 1000 on the storage server, then run with `user: "1000:1000"`. Explicit non-root users skip automatic permission repair. Mount the real data directory directly; external symlink targets are not repaired.

Use your actual persistence path. Do not replace it with a new empty directory, and do not remove the volume during an upgrade. To roll back after a schema change, restore the matching pre-upgrade backup together with its original image.

<a id="section-10"></a>

## Troubleshooting

- **Empty history after upgrading:** check the host data mount and original `APP_SECRET`.
- **Permission errors:** make all existing persistent files writable by UID/GID 1000.
- **404 for scripts, media, or API:** check each independent prefix and proxy route.
- **Uploads rejected:** align application and proxy size limits. The backend rejects over-limit uploads with HTTP 413.
- **Long tasks stop early:** increase the profile request timeout and reverse-proxy timeouts as needed.
- **Unsupported extension:** confirm the exact provider/model selection and its feature switches. OpenAI compatibility alone is insufficient.
- **Clipboard unavailable:** use HTTPS or localhost and allow clipboard access. Copying SVG/GIF produces a PNG clipboard image; downloading preserves the original.

For the full Chinese deployment examples, see [README.md](README.md).

<a id="section-11"></a>

## License and provenance

This fork is licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0-only)](LICENSE). The upstream copyright, `Copyright (c) 2026 CookSleep`, and its complete original MIT license are preserved in [NOTICE](NOTICE).

- Original project: [CookSleep/gpt_image_playground](https://github.com/CookSleep/gpt_image_playground)
- Baseline: the XianYuDaXian fork at commit `0477e08e8328652cfdfaf66c463970e626a9ff69`
- Maintained fork: [EttijBaqaee/pictelier](https://github.com/EttijBaqaee/pictelier)

<a id="section-12"></a>

## Privacy policy

This project does not include user behavior analytics, advertising trackers, or features that send user data back to the project author. It does not proactively report API keys, prompts, images, or task records for statistics or telemetry.

The application connects to GitHub to check public version information. These requests do not include the application data listed above. Noto Sans SC and Maple Mono are bundled locally under the SIL Open Font License 1.1. Pages no longer request resources from third-party font services.

When users submit generation tasks, query balances, or use other network features, the application sends the data necessary to perform those operations to the relevant providers and their supporting services according to its configuration. This may include prompts, reference images, request parameters, and authentication information. Those services process the data under their own privacy policies.

Task records and media files are stored on the deployment server. Some interface preferences and drafts are stored locally in the browser. For self-hosted deployments, the operator manages data and access permissions. Users of an instance hosted by someone else should also review that operator's data handling practices.

<a id="section-13"></a>

## Disclaimer

1. **Software provided as is**

   This project makes no warranties about feature completeness, operational stability, security, or fitness for a particular purpose. The code may contain undiscovered errors, vulnerabilities, or compatibility issues. Users should assess its suitability for their needs before use.

2. **Responsibility for use and deployment**

   Users are responsible for managing their deployment environment, access permissions, API keys, and backups, and for the risks of configuration, operation, and maintenance. To the extent permitted by applicable law, the author and contributors are not liable for data loss, service interruptions, expenses, or other losses arising from the use of, or inability to use, this project.

3. **Third-party services and charges**

   This project can connect to third-party model APIs, relay services, and other external resources. Their availability, output quality, content policies, billing, and refund rules are determined by the respective providers. This project does not guarantee that third-party requests will succeed or that failed requests will be free of charge. Review provider rules and set appropriate spending limits before use.

4. **Content and intellectual property**

   Users must ensure that content they upload, enter, generate, store, or distribute has a lawful source and the necessary permissions, and must comply with applicable laws and third-party service terms. This project must not be used to infringe copyright, trademarks, likeness rights, privacy rights, or other lawful rights. Generated content may contain errors or raise rights disputes and should be reviewed before publication or commercial use.

5. **Data and privacy**

   Reference images, prompts, and other request data may be sent to third-party services configured by the user. Users should review those services' data handling policies and meet any applicable notice, authorization, and protection obligations. When enabling reference image URLs, assess access to temporary links and protect sensitive information.

6. **Open-source licensing and third-party components**

   This project uses the GNU Affero General Public License v3.0 (AGPL-3.0). The rights and obligations are governed by [LICENSE](LICENSE). Distribution, modification, or offering a modified version over a network must comply with applicable requirements, including providing corresponding source and preserving copyright notices. Third-party dependencies and upstream code remain subject to their respective licenses, and their notices must be retained as required.

7. **Modified versions and affiliation**

   Providers of third-party modifications, hosted services, commercial products, or promotional material based on this project are responsible for their offerings. Without express authorization, they must not make commitments or guarantees in the name of the author or contributors, or imply their endorsement of related products, services, or uses.

8. **Scope of this disclaimer**

   This disclaimer explains usage risks and the limits of responsibility. It does not replace the project license or restrict rights granted by that license. Exclusions and limitations of liability apply only to the extent permitted by applicable law; liabilities that cannot lawfully be excluded or limited remain unaffected.

Before use, read this disclaimer, the project license, and the terms of any connected services, and take appropriate measures to protect data, control costs, and review content.
