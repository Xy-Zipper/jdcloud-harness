---
description: "Configure Creation Studio image generation, Seedance video tasks, and authenticated project uploads in Harness."
kind: "package-reference"
---

# @deepseek-ai/dsh-creation-studio-media

English | [中文](README.zh.md)

## Summary

Generate storyboard images and reference videos, then save their files and project references in the low-code platform. The JDCloud bundle includes this capability in the Harness build and deployment. Skills remain separately installed ZIP archives. Keys stay in Host credentials; generated images require user confirmation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [JDCloud bundle patch](../../bundle/jdcloud-login/cordis.patch.yml) mounts the plugin. The repository build emits its runtime and Docker includes it through that bundle; no creation-studio build step or separate media-plugin installation is required.

| Field | Default | Meaning |
|---|---|---|
| `platformURL` / `tenantId` | Required | Fixed platform and tenant; each caller must match |
| `stateDirectory` | Required | Persistent generation receipts and upload progress |
| `imageModel` | `doubao-seedream-5-0-pro-260628` | Image provider model |
| `imageRetryLimit` | `4` | Replacement budget for already-persisted legacy GPT tasks only |
| `imageKeyRef` / `arkKeyRef` | `GPT_IMAGE_API_KEY` / `ARK_API_KEY` | Host credential references |
| `accountPoolTableId` | `6aead43ac3ca9f3dcdaf4b23` | Private account table |
| `accountPoolUsernameRef` / `accountPoolPasswordRef` | `CREATION_STUDIO_ACCOUNT_POOL_USERNAME` / `CREATION_STUDIO_ACCOUNT_POOL_PASSWORD` | Host-only service login credentials |
| `accountPoolKeyRef` | `CREATION_STUDIO_ACCOUNT_POOL_TOKEN` | Optional legacy token; password login takes priority |
| `billingWriterKeyRef` | `CREATION_STUDIO_BILLING_WRITER_TOKEN` | Optional restricted JDCloud credential for metered usage synchronization |
| `jimengAccessKeyRef` / `jimengSecretKeyRef` | `JIMENG_ACCESS_KEY_ID` / `JIMENG_SECRET_ACCESS_KEY` | Host-only Jimeng Visual API signing credentials |

Store Ark API keys and Jimeng AK/SK in the private account table. Set `CREATION_STUDIO_ACCOUNT_POOL_USERNAME` and `CREATION_STUDIO_ACCOUNT_POOL_PASSWORD` to a dedicated tenant account permitted to read only tenant identity and that table; never grant ordinary callers table access. The Host logs in for the configured tenant, caches the token only in memory, and performs one shared login plus one read retry on HTTP 401 or JDCloud 600/601/602. Permission and password failures do not loop or fall back. Credential changes replace the cached login. Compose passes these credentials into the container. A legacy `CREATION_STUDIO_ACCOUNT_POOL_TOKEN` remains optional when neither username nor password is configured. Without any reader credentials, numbered `ENV-ARK` and `ENV-JIMENG` credentials preserve single-key deployments; a configured but unreadable or empty pool never falls back. Keep `GPT_IMAGE_API_KEY` only while old GPT tasks need recovery. Install the updated Creation Studio Skill ZIP files separately through Skill management.

The frontend continues to proxy `/harness-api` to Harness. Its authenticated media routes retain `/api/external/v1/creation-studio/media/*`; the gateway needs a read timeout above 420 seconds. Missing provider keys leave Harness startup available and report generation as unconfigured.

**General project images.** Send `POST /api/external/v1/creation-studio/media/images/general` with `Authorization: Bearer <token>`, `X-Tenant-Id`, `X-JDCloud-Base-Url`, and `Content-Type: application/json`. An owner, active admin, or editor with permission to create materials and project references can generate one image in a saved project. This operation requires positive space points and works before a plan exists. Omit plan and node fields.

```json
{
  "projectId": "aaaaaaaaaaaaaaaaaaaaaaaa",
  "spaceId": "bbbbbbbbbbbbbbbbbbbbbbbb",
  "model": "doubao-seedream-5-0-flash-260915",
  "prompt": "A ceramic teapot in soft window light",
  "size": "1536x864",
  "referenceIds": [],
  "referenceUrls": ["/api/file/dowloadFile/cccccccccccccccccccccccc/dddddddddddddddddddddddd"]
}
```

Replace the example IDs with the project's and space's 24-digit hexadecimal IDs and the example URL with the upload response's `url`. The nonblank `prompt` accepts up to 32,000 characters. Choose an explicit `size` from [IMAGE_SIZES](src/image-generation.mjs) and a Seedream model from `config` → `image.models`. Omitting `model` selects `imageModel`.

The provider receives project relation IDs from `referenceIds` as images first, followed by uploads from `referenceUrls` in array order, up to ten images total. Omit both arrays for text-to-image. Uploads can use root-relative or absolute `/api/file/dowloadFile/{tenantId}/{fileId}` or `/api/file/previewImage/{tenantId}/{fileId}` URLs on the configured platform. The Host checks tenant, caller access and PNG, JPEG or WebP file signatures. The provider must be able to read the preview without login or query parameters.

The synchronous response includes `data.requestId`, `imageUrl`, `fileId`, `materialId`, `relationId`, `generation.model` and `needsConfirmation`. The image enters the project library as a reference pending review. Storyboard selections stay unchanged. Omitting `requestId` creates a new ID on every call. For automatic retries, generate an ID of 8–100 ASCII letters, digits or hyphens before the first call and reuse it with the same parameters. If an error returns `requestId`, reuse it to resume. If a timeout leaves the paid outcome unknown and no ID is available, check the provider record before resubmitting.

**General project videos.** Send `POST /api/external/v1/creation-studio/media/video/general` with the same headers and permissions as general images. Supply `projectId`, `spaceId`, `prompt` and the integer `duration` in seconds. Omit plan, node and batch fields.

```json
{
  "projectId": "aaaaaaaaaaaaaaaaaaaaaaaa",
  "spaceId": "bbbbbbbbbbbbbbbbbbbbbbbb",
  "model": "doubao-seedance-2-5-260628",
  "prompt": "Steam rises slowly from a ceramic teapot",
  "duration": 6,
  "ratio": "16:9",
  "resolution": "720p",
  "generateAudio": false,
  "watermark": false,
  "referenceIds": [],
  "referenceUrls": []
}
```

The example shows text-to-video with the defaults. Select a model from `config` → `video.models`, optionally set `selectedProvider` from `video.availableProviders` and pass `expectedProvider` to check the quoted provider. Seedance 2.5 accepts 4–30 seconds and up to 30 images. The 2.0 series accepts 4–15 seconds and up to nine images. See [Seedance settings](src/seedance-request.mjs) for ratios and resolutions. Prompts accept up to 32,000 characters. For image-to-video, follow the general image rules for `referenceIds` and `referenceUrls` ordering and URLs. Refer to the first image as `@图片1`. Confirm generated project images first.

Submission returns `data.requestId` and the task status. The same ID rules apply as for general images. Changing parameters under an existing ID returns 409. POST `projectId`, `spaceId` and `requestId` to `video/general/refresh` under the same prefix. Keep polling while the status is `queued`, `running`, `submitting` or `upload_pending`. Refresh saves the finished video in the project's shot video library and returns `status=succeeded`, `videoUrl`, `materialId`, `relationId` and `fileId`. After `upload_failed`, retry refresh with the same ID. For `unknown`, check the provider record first. POST the project and space IDs to the read-only `video/general/list` to recover task IDs.

New submissions require positive space points. The check reserves no estimated fee. Insufficient points return 402 and an unreadable balance returns 503. Billing uses the original task's provider usage and delivery status. Polling and upload recovery reuse that task.

Requirement `specification.durationMode` selects `fixed` or `estimated`; an absent field retains fixed behavior. Fixed scripts match the confirmed plan duration. Estimated plans and scripts may have different actual durations, each at least four seconds and no longer than the requirement's selected duration. Generation uses the confirmed script timing. Deploy the matching frontend, stage Skill ZIP files, and Host together.

Creation Studio project creation through `jdcloud_lowcode_create` reads the target team's current `points` field before each execution. Zero or negative points deny creation with `creation-studio/insufficient-points` and ask the user to recharge; positive fractional points are accepted. Missing or malformed points, unavailable platform reads, inactive spaces, or changed accounts deny creation with `creation-studio/points-unavailable`. The caller must own the space or be an active administrator or editor. Retrying reads again after a recharge. This check does not debit or reserve points and does not restrict updates to existing projects.

Every model request in an authenticated Creation Studio Session, including later Skill rounds, recommendations, subagents with inherited bindings, and retries, rereads the bound space's `points` before provider dispatch. Calls without a verified Creation Studio binding remain outside this policy. New image, video, and white-background submissions also check before acquiring a provider account; legacy GPT replacement submissions and legacy white-background submissions check before their paid POST. Points must be strictly positive; zero or negative values ask the user to recharge, and unreadable points stop the new call. Existing-task queries, downloads, uploads, and result saving remain available. A recharge takes effect on the next attempt. The check neither reserves nor deducts points.

Before moving existing tasks, stop the old executor and copy its images/seedance receipts into the corresponding subdirectories of `stateDirectory`. Keep the same directory when replacing a container. Resume uploads with the original request ID; an unknown paid submission must be checked with the provider before creating another request.

Storyboard image requests select `doubao-seedream-5-0-pro-260628` or `doubao-seedream-5-0-flash-260915`, defaulting to `imageModel`. The `model` field belongs to both the generation plan and tool arguments. Up to ten verified project references become the Ark `image` URL array. The Host calls `/api/v3/images/generations` with PNG output and no watermark; dimensions support eight aspect ratios at 1K, 1.5K, and 2K. Scene assets prefer 16:9; 16:9 and 9:16 are recommended. `images/quote` authorizes the project and references, returning current estimated credits without provider calls or account reservation. Image pricing selects actual decoded pixel bounds and charges input references beyond the per-request free allowance; completed tasks return `consumption`. `images/tasks` returns a durable Host task: `pending` after reserving an account, or `queued` while all eligible accounts are full. Releasing a slot wakes accepted images without another submission. Disposal retains unsubmitted queued tasks and waits for in-flight receipts. After restart, authenticated `images/refresh` resumes queued work after checking project, references, points, and write permissions; `images/list` remains read-only. Unknown submissions and interrupted requests after restart require provider verification and never automatically resubmit. Already-persisted GPT tasks retain their original query and bounded retry path.

New storyboard generation and editing requests use URL output and persist the original URL, expiry, generation time, and provider account before downloading the unchanged PNG for project storage. Ark video submission resolves these originals from Host image and upload receipts and verifies the platform file binding. A new reference in the same tenant and space can reuse the original project or plan receipts for the same authorized material, file, and version. Text-to-image originals reserve the same enabled Ark account and cannot share a batch with text-to-image originals from another account; edited outputs do not gain text-to-image portrait trust. For an expired link or a missing expiry, the Host uses the verified platform preview URL for the same uploaded image. Text-to-image retains its generating account on either URL. Missing receipts or changed files stop Ark submission. The supplier reviews submitted images. Keep the images, uploads, and provider-calls directories together when moving Host state.

Uploaded references, legacy edited outputs, and expired download links use the fixed platform's `/api/file/previewImage/<tenant>/<fileId>` URL after the Host verifies project ownership, selected version, usage rights, and picture confirmation. An anonymous GET verifies image content and the per-file limit below 30 MiB without buffering or Base64 encoding. Private or unreadable links stop before video submission; login credentials never enter image URLs. The complete JSON request still has a 64 MiB limit. Reference errors identify the storyboard shot and batch position, or the replacement subject for a remake. The task receipt saves those labels in submission order so later provider errors refer to the original selection. Explicit preflight errors from `video/tasks` carry `submissionState=not-submitted`; clients may return to settings instead of polling a nonexistent task. Transport failures without that discriminator remain unknown.

Pending generated pictures may serve as references for further image generation and editing after project ownership, version, file type, and usage rights are verified. Image quotes and submissions do not confirm those pictures. New results remain pending review; storyboard confirmation and video submission still require review of selected generated pictures.

Image, video, and white-background reference checks interpret missing, blank, or legacy `待确认` material usage as `自有`, including pinned historical snapshots. Explicit internal-reference restrictions remain in force. This default does not rewrite the original material or confirm a generated picture.

Only accounts whose `models` contain the exact requested API model ID and whose `scenarios` include the requested service participate. Account forms select concrete names such as `Doubao-Seedream-5.0-flash`; channel fields remain private routing metadata. Several models on one key share one account and concurrency limit. Account allocation chooses the lowest in-flight count divided by `maxConcurrent`, randomizing equal loads. Storyboard images wait when eligible accounts are full; other new media submissions report `accounts/busy`. Missing eligible accounts report `accounts/unavailable`. Ark image and video tasks share capacity; new white-background tasks share Ark capacity; old Jimeng tasks retain their AK/SK pool. Reservations and per-call user, project, request, model, account ID/code, timestamps, and status persist under `stateDirectory/provider-calls` before submission without secrets. Unknown outcomes retain capacity. Completed or explicitly failed generation releases capacity; upload recovery never starts a new generation. Video and white-background queries resolve their original account even when disabled. Keep its original credentials until tasks finish. Usage rows expose `providerAccountRef`, never keys. One Host exclusively owns the state directory; this is not a distributed scheduler.

For batch refresh, send `projectId`, `planId`, `spaceId`, and a nonempty `taskIds` array; the response is an array of task views. Every ID must belong to that project, plan, and space before any provider query starts. Downloads and uploads run independently, and one query failure returns `refresh_failed` for that item without hiding other results. Remove `succeeded` items from later requests and follow the returned `taskId` after a replacement. The single-request `requestId` form remains available to tools. Invalid creative or script confirmation stops generation with `creation-studio/stale-confirmation` and an instruction to reconfirm that stage.

Storyboard turns with `request.generateImages=false` can plan, quote, list, and recover existing images, but both image tools reject new paid submissions. The frontend quotes the saved missing-image requests and waits for explicit confirmation before submitting them. Existing tasks and shared image requests do not count as new charges. Confirmation fails if the saved plan or current selections changed. Image estimates exclude the separately metered planning conversation.

Seedance video tasks use the saved batch's `generation.model`: `doubao-seedance-2-0-260128`, `doubao-seedance-2-0-fast-260128`, `doubao-seedance-2-0-mini-260615`, or `doubao-seedance-2-5-260628`. Legacy batches without a model retain 2.5. Batches with selected project or system audio clips use `seedance-audio-references-1`. Batches with video and without selected audio clips use `seedance-video-references-1`. Deploy the matching frontend and Host together. Model selection determines the provider account, task receipt, usage row, and price. Ark Seedance 2.5 sends `omni_reference_task_type=reference` and `output_format=mp4`. A repeated request ID returns its original task and model. 2.5 outputs 4–30 seconds at 480p, 720p, or 1080p. The 2.0 series outputs 4–15 seconds. 2.0 supports 480p, 720p, 1080p, and 4k, while fast and mini support 480p and 720p.

Seedance 2.5 accepts up to 50 references per batch, comprising up to 30 images, 10 videos, and 10 audio clips. The 2.0 series accepts up to 15 references per batch, comprising up to 9 images, 3 videos, and 3 audio clips. Narration samples and selected project or system audio all count as audio clips. Exceeding any count limit blocks paid submission. See the [Ark capability table](https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh).

<a id="seedance-25-provider"></a>

Enable Malanshan for new Seedance 2.5 tasks in the private account pool `6aead43ac3ca9f3dcdaf4b23`. Set `provider=malanshan`, `scenarios=["video"]`, model ID `doubao-seedance-2-5-260628`, a unique account code, the provider `apiKey`, and a positive concurrency limit. Only enabled Seedance 2.5 video accounts with `supportsFaceGeneration` switched on can serve Malanshan tasks. If all eligible accounts are busy, the request returns `accounts/busy`. Ark is the default when both modes are available. The configuration response lists enabled routes per model. An explicit user choice is checked for account availability and input compatibility before submission. Task queries use the supplier and account saved at submission. Allow outbound HTTPS on port 8559. Both suppliers use the published Ark price for Seedance 2.5 and charge against reported `completion_tokens`. Usage records identify the actual supplier. Harness sends text, authorized image references, and the batch's verified voice references to Malanshan. Enable audio generation for batches that use voice samples. Malanshan receives the verified platform preview URL for each project reference image, including images generated by Ark. Malanshan performs its own review. Malanshan supports storyboard generation in a remake project.

`media/config` reports the current supplier for Seedance 2.5 in `video.providers` and account readiness for each video model in `video.availability`. A supplier configuration error is reported on the models that use that supplier. Send the quoted supplier as `expectedProvider` in `video/tasks` to confirm that price. If the account pool now selects another supplier, Harness returns `video/provider-changed` before submission. Refresh the quote before trying again.

Harness uses the `id` in a successful Malanshan receipt to query `tasksGet/{id}`. It accepts an Ark-style response and the gateway's successful `code` and `data` envelope. An HTTP 200 can carry a business error. Explicit authentication, input, and parameter rejections are shown as failed requests. Ambiguous receipts retain the unknown status and report the available HTTP status, business code, and trace ID. Resolve those receipts with the supplier before starting a replacement.

Per-shot, asset, and scene image slots are optional. A Seedance 2.0 batch needs a verified project image or video. Seedance 2.5 also accepts a batch with audio as its only reference type. It may use product, person, scene, or prop references without per-shot pictures. Selected storyboard and batch references still require project ownership, valid versions, commercial usage rights, and confirmation of generated images. The saved batch reference order determines `@图片N`; every listed reference is submitted even when the prompt does not mention it.

Project video references use the saved `generation.videoReferences` order for `@视频N`. The Host verifies ownership, usage rights and the pinned version, then streams its MP4 or MOV from the platform to check the format and duration. It sends a `reference_video` URL to Ark and records `inputVideoMode=present`. The `video.referenceVideoAvailability` map reports Ark account readiness per model. The combined video duration is capped at 30 seconds for Seedance 2.5 and 15 seconds for the 2.0 series. Each clip must be at least two seconds.

Saved `generation.audioClips` follow narration samples in the `@音频N` numbering and submission order. Project entries use a `relationId` to identify a pinned file. System entries use a `voiceId` to identify a file in the readable shared or current-space audio catalog. The Host detects MP3 and WAV from the file bytes and measures their duration. It sends matching project download URLs and uses the detected MIME type with inline bytes for system audio or mislabeled project files. Each clip must be at least two seconds and no larger than 15 MB. All clips and narration samples share the model's count and duration limits. Reuse a sample's existing number within a batch. Adding reference audio uses the selected model route and enables generated audio.

A speaker can inherit a system voice or authorized project audio from the storyboard, or choose a sample for one video batch. A project default is stored in `storyboard-speech-2`. Batches with project samples or explicit overrides use `seedance-voice-overrides-1`. Applying a batch selection preserves storyboard confirmation. The Host verifies speakers against the confirmed script, reads the authorized sample, and submits its audio number for voice reference. Video receipts identify the submitted overrides so a result for an earlier selection stays in history.

Remake projects save the source clip, ordered replacement rules, and selected output settings. Harness checks ownership, editing permission, image confirmation, and file versions. Original-video edits use an Ark account with video reference access. Seedance 2.5 uses adaptive aspect ratio and source-relative duration. The 2.0 series accepts the full source up to 15 seconds and requests the closest whole-second duration. New tasks archive the MP4 from the model directly and use the provider's duration when available. Receipts with a saved local assembly plan still use that plan when resuming upload.

The original-video edit prompt applies each replacement to an object already visible in the chosen range. It preserves the source composition and elements outside the edit and asks the model to keep the replacement's appearance across cuts and handoffs. A numbered dialogue speaker such as `主体2` refers to the character from the actual `@图片2` sent in that request. Free-text speaker descriptions remain valid.

Remake media requests omit `planId`. The replacement image endpoints reuse the Seedream 5.0 pro and flash tasks. Confirm the generated image before attaching it to a rule. New text-to-image jobs in the same remake use one Ark account so their original outputs can be included in a single video edit. Video request identity follows the source, saved rules, and selected output settings. Existing tasks without those settings retain their original identity. A new attempt with the same settings requires the previous task to end in failure, cancellation, or expiry.

`video/remake-transcript` reads the authenticated remake's saved reference and cut times. It returns original `lines` with `shotNumber`, `start`, `end`, and `original` text. Saved `dialogue` replacements send shot numbers, timed text and speaker descriptions to the video model. Legacy lines without a shot number retain their original task identity. Saved `shotNotes` inform storyboard generation. Seedance generates the audio. An original-video edit asks it to preserve untouched speech, music, and ambience. Automatic music asks for a new score. An authorized MP3 or WAV of 2 seconds up to the model's duration limit and at most 15 MB is sent as `reference_audio`, with the chosen start and end in the prompt. Effective dialogue, shot descriptions and music selection participate in task identity.

Dialogue changes instruct the model to update corresponding visible dialogue subtitles and preserve other text in an original-video edit. In storyboard generation, the model is asked to generate matching subtitles for rewritten dialogue. Subtitle wording, original sound fidelity and the exact BGM range depend on the model.

Saving `storyboardGeneration` with a scene prompt and fixed aspect ratio explicitly requests a new video based on the storyboard timings and confirmed subject images. The chosen model, resolution, and output duration feed the request and the usage record. The default model is Seedance 2.5, with 720p and the source duration rounded up to a whole second. Ark requests with a subject marked `portrait` require a confirmed original Seedream text-to-image result. When Ark rejects the uploaded clip for portrait privacy, further edits of that clip stop before submission. Storyboard requests use the rate for tasks without input video.

With `redoSelected: true`, each subject needs selected shots and at least one shot must stay outside the selection. The full video is sent and priced as the reference. The prompt limits visual editing using source timestamps and asks the model to preserve other shots. Dialogue and music settings may be used with this mode. Upload retries reuse the original provider task.

For a full-video edit, save `sourceVideoAssetId` with the replacement rules to use the original video's [authorized Ark asset](https://docs.volcengine.com/docs/ark/seedance-portrait-asset-guide). Harness checks the saved project reference and sends `asset://<asset ID>` as the reference video. The ID determines the task identity alongside the original project clip and replacement rules. Ark checks access to the asset for the video account, including the account selected by any original Seedream text-to-image results.

The saved Seedance batch supplies narration, subtitles, music, and sound effects for its shots. The Host starts the prompt with the narration and subtitle rules, then adds global style and constraints, batch text, and numbered media uses. It filters scene source notes and technical file labels from the provider prompt. Storyboard speaker selections resolve to readable records in the tenant voice catalog. Shared voices have no space ID, and private voices must match the project space. The Host measures each selected MP3 or WAV sample and sends it as `audio_url` with `reference_audio`. Each sample must be at least two seconds and at most 15 MB. Voice samples and project audio share the per-request limit of 15 seconds on Seedance 2.0 or 30 seconds on Seedance 2.5. Invalid, missing, or inaccessible voices stop submission before a paid provider request. Existing tasks retain their original parameters.

On Seedance 2.5, saved `generation.trimVoiceSamples` permits the Host to send the first part of longer narration samples as WAV when the measured total exceeds 30 seconds. Project and system reference clips use their full durations first. Every selected narrator needs at least two seconds in the remaining budget. A budget that cannot fit the references stops submission and reports the measured total. The trim applies to the provider request and retains the saved sample files, reference numbering, and script text.

Seedream white-background images use the selected pro/flash model, explicit dimensions, and the Ark account pool. New tasks persist their model and size before the synchronous provider request. Historical Jimeng 4.0 receipts retain AK/SK recovery. The authenticated routes remain POST `white-background/tasks`, `white-background/refresh`, and `white-background/list`. Submission requires a current-space project and an owned or commercially usable image material, without an adopted plan. The Host normalizes a separate JPEG reference and appends background-editing instructions that prioritize visible product details: preserve outline, proportions, color, material, lettering, patterns, buttons, ports, and parts; remove unrelated background objects, keep a pure-white background and natural contact shadows, and do not invent accessories or obscured details. The default retains the original view; only explicit user requests enable multi-view composition. These instructions do not guarantee pixel-exact preservation, so generated results require comparison with the original before confirmation. The original stays unchanged. One returned image is validated, uploaded, and linked as a generated project material with its original-material reference; other projects in the same space can reuse it. Stable request IDs recover generation and upload progress; unknown paid submissions are never resubmitted. New usage records identify provider `ark` and the selected model; without a matching published price, fees remain pending.

-----

Metered billing records authenticated Creation Studio model attempts from durable assistant events without adding model messages. Normal provider usage, including stage recommendations, belongs to the submitting user and space; provider-error attempts and automatic turns without a current user operation are platform-funded. Retained receipts keep their recorded payer. Missing usage or prices stays pending. Video receipts retain `completion_tokens` before download and never add `total_tokens` again. Image/video customer fees become ready only after project upload; the Host writes usage receipts and platform deduction assistants update points.

Usage `customerCharge` and `gatewayCost` store decimal yuan/credit strings with two decimal places; one yuan equals one credit. Each call rounds its exact final fee once, half up to the nearest cent, and project totals sum those rounded fees. Quotes and tool consumption use the same amounts. Price rates retain up to six decimal places. Retained `shadow-billing-1` receipts convert their original micro amounts on read without repricing or resynchronizing completed history; new receipts use `usage-decimal-2`.

Each settled model call automatically synchronizes its receipt to the low-code usage table. Calculated customer fees write `chargeStatus=settled` on both create and update; local receipts retain `ready`, execution status stays independent, and `pending` or `waived` fees retain their states. If configured, the restricted writer credential takes priority; it needs tenant identity and usage-table read access plus create/update access only to usage records. Without it, the original submitter's current authenticated request supplies its existing permissions; the recorder stores no additional user token and refuses a changed account. Permission or network failures leave durable pending receipts. Turn completion retries pending records in the bound space and project in the background; authenticated POST `billing/list` also retries and recalculates pending records before returning the current space's local receipts in pages of 50. `billing/sync` performs the same recovery explicitly, with at most 50 records per operation. Receipts and verified session bindings persist under `stateDirectory/billing`. Updates use PUT; a lost create acknowledgement is checked by its original event key and never blindly recreated. A single Host owns each state directory; multiple writers need platform-side unique keys before financial use.

Image task submit, list, and refresh responses omit `consumption.credits` until the fee is known. Missing quote amounts and price versions are also omitted. These replies remain lossless JSON for Agent tools; a pending fee does not hide the accepted task or authorize resubmission.

New receipts persist `billingMode=metered`, and billing list/sync responses report `mode=metered`. Historical receipts without a mode retain `shadow`; existing synchronized rows are not migrated. The provider video ID is persisted as the task's `id`, usage `providerRequestId`, and uploaded material's `generatedVideo.taskId`, independently of the local `requestId`. Once the platform row is `settled`, recovery verifies the original fee, payer, submitter, and available provider ID without updating it again, because an update can trigger the deduction assistant. Conflicts remain pending for review.

The [reference-video plugin](../creation-studio-video-remake/README.md) uses this recorder for direct analysis outside a Session. The recorder saves cut times, recognized dialogue and the confirmed amount before submitting the usage row. It verifies the exact debit on the points ledger or, when no matching debit exists, through the configured space balance update node. A matching assistant execution must succeed for the original usage ID, space, and amount. The recorder retains the verified run ID with the analysis. Checking the original operation never reruns analysis or writes usage.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [plugin](src/index.ts) registers tools and HTTP routes against the same [runtime](src/runtime.mjs). The JDCloud controller owns caller identity, file access, and platform requests. Generation rechecks project confirmation and permissions, records provider receipts, then saves the uploaded file, material, and project relation in order. Disposal removes registrations and waits for pending operations to persist.

The migrated JavaScript execution modules retain their existing behavior and are emitted with the package's TypeScript build. Local request helpers mirror the frontend's persisted JSON fields; the runtime has no dependency on frontend source or installed Skills.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [JDCloud bundle](../../bundle/jdcloud-login/README.md)
- [Authentication controller](../../api/jdcloud-auth-controller/README.md)
- [Docker deployment](../../../Docker.README.md)

-----

<a id="model-experience"></a>
## Model Experience

### Media tools

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-creation-studio-media) defines the media tools, including asynchronous image submission, refresh, and list. Execution requires the current project context and returns task states or platform references without keys or generated binary data.

#### Token effect

The loaded plugin adds three tool schemas. Calls append arguments and media receipts to normal tool events.

#### KV Cache effect

Tool schemas remain stable while configuration is unchanged. Calls append history; changing the mounted tools can invalidate tool-prefix reuse.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The persisted table IDs and confirmation protocol target the Creation Studio tenant; another tenant needs matching tables and configuration.
- Video input uses image and selected voice references for Seedance 2.5 reference tasks. Live provider availability and voice matching quality require configured accounts and provider validation.
- Check generated subtitles and speech in the resulting video. The Host submits the batch text and voice references to Seedance.
- Low-code record creation has no transactional idempotency key. A lost create response requires checking the platform before retrying.

<a id="dev-note"></a>
### Dev Note

None.
