---
description: "External token-authenticated HTTP and SSE API for account Skills, Workspaces, files, and Session conversations."
kind: "package-reference"
---

# External API

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-api-external` exposes exact `/api/external/v1/*` routes for server-side integrations. JDCloud deployments authenticate a raw low-code token, `X-Tenant-Id`, and a caller-selected `X-JDCloud-Base-Url`; Ontology deployments authenticate a Runtime Access Token and `X-Project-Id`. Every request is validated by the active authentication controller and then reuses the existing Skill, Workspace, file, and Session services.

## Table of Contents

- [Routes](#routes)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="routes"></a>
## Routes

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/external/v1/skills` | List personal and built-in Skills. |
| `POST` | `/api/external/v1/skills/upload` | Install a `personal` or `built-in` Skill from one ZIP archive. |
| `POST` | `/api/external/v1/skills/delete` | Delete an authorized personal or built-in Skill. |
| `GET` | `/api/external/v1/workspaces` | List visible Workspaces. |
| `POST` | `/api/external/v1/workspaces/create` | Create or reuse one child directory and Workspace. |
| `POST` | `/api/external/v1/workspaces/copy` | Copy an owned Workspace's directory tree and register a new Workspace. |
| `GET` | `/api/external/v1/workspaces/files` | List one Workspace directory. |
| `GET` | `/api/external/v1/sessions/history` | Read text history for a Session owned by the current identity. |
| `DELETE` | `/api/external/v1/sessions/delete` | Delete an inactive, owned Session using the `sessionId` query parameter. |
| `POST` | `/api/external/v1/sessions/questions/answer` | Answer an owned foreground question without a new model prompt. |
| `POST` | `/api/external/v1/sessions/cancel` | Request cancellation of the owned Session's active Agent turn. |
| `POST` | `/api/external/v1/sessions/create` | Create a Session without invoking a model. |
| `GET` | `/api/external/v1/sessions/file` | Read a complete bounded text file through its owned Session. |
| `POST` | `/api/external/v1/sessions/files/upload` | Stage raw file bytes and return a Session-specific receipt. |
| `GET` | `/api/external/v1/sessions/files/content` | Read stored file bytes referenced by an owned Session's user messages. |
| `POST` | `/api/external/v1/chat` | Create or continue a Session and return SSE events. |

All requests carry `Authorization: Bearer <token>`. JDCloud requires the low-code Token, `X-Tenant-Id`, and `X-JDCloud-Base-Url`; the controller accepts any syntactically valid absolute HTTP(S) address without credentials, query, or fragment. Ontology requires the Go Runtime Access Token and `X-Project-Id`, and rejects JDCloud headers. Every JSON success is `{ code: 200, data }`; every JSON failure uses a numeric `code` equal to its HTTP status and preserves the specific string identifier in `errorCode`. The history endpoint reuses Session Controller ownership checks and returns assistant text plus user text whose source kind is `user`; injected runtime and Skill context stays internal. The chat body accepts `message`, optional `sessionId`, `workspaceId` for a new Session, and optional `skillNames`. SSE emits `session`, `snapshot`, `event`, `assistant`, `done`, and `error`; each success event carries `{ code: 200, data }`, while an `error` event carries the mapped numeric code. `assistant` contains the model-provided live chunk, including provider reasoning fields when the model emits them; the API does not manufacture or expose hidden reasoning.

`POST /api/external/v1/skills/upload` accepts `multipart/form-data` with one text field named `scope` (`personal` or `built-in`) and one `.zip` file field named `file`. The archive may place `SKILL.md` at its root or inside one wrapping directory; every archived file must belong to that Skill folder. The endpoint rejects the former JSON file-array body and applies the existing Skill path, file-count, expanded-size, metadata, and administrator checks.

File reads accept `sessionId/path`, reuse Session ownership and Workspace filesystem policies, and return the complete text within the Workspace text byte limit. Preview page length does not restrict file reads. Session creation accepts `workspaceId`. Uploads accept `sessionId/name` queries and raw `application/octet-stream` bytes under the 30 MiB request cap. Set the optional `mediaType` query to a supported image MIME type, such as `image/png`, to stage a validated prompt image and receive its `image` reference. Omitting `mediaType` stages the original bytes and returns a `file` reference. Pass either `receiptId` through the same Session's `/chat.fileReceiptIds`.

Attachment content reads accept `sessionId/attachmentId`, verify ownership and a matching durable user-message file reference, and return raw `application/octet-stream` bytes with `no-store` and `nosniff`. Older references are found through authorized history pages. Reads are capped at 30 MiB and complete integrity checks before returning bytes; missing references, storage failures, or oversized files return the existing JSON error response without partial file content. No model request is submitted.

History also returns `running`, read from the live Agent before and after the snapshot; either running observation keeps it true. When the history window includes the current `turn/start`, `startedAt` carries that event time. Reloaded clients can poll this authenticated read without submitting another prompt, keep sending and recommendations disabled while running, and read final artifacts only after it becomes false. Intermediate Assistant text does not mean the turn completed.

The history response includes `pendingQuestions` with question text, options, the original `callId`, and `answerable`. Live history counts visible messages rather than letting tool events displace them; a running turn can read earlier pages back to its start to recover unanswered calls. `POST /api/external/v1/sessions/questions/answer` accepts `sessionId/callId/answers`, verifies Session ownership, and completes only that still-open question without a new prompt. Closing or switching a client view leaves the question active. Requests held by an older Host remain visible with `answerable=false` and must be answered in their original Harness window; do not restart that Host while its blocking call is open.

Cancellation accepts `{sessionId}`, verifies ownership through Session history, and reuses Session Controller cancellation. `{accepted:true}` acknowledges the request; clients must wait for history `running=false` before sending a replacement prompt. An idle owned Session is a no-op. Cancellation does not revert completed tools or cancel separately accepted image or video tasks; existing queued Session work retains its order.

Workspace copy accepts `workspaceId/name` and registers the new Workspace after copying its regular files and directories. See the [copy request and failure reference](../../../EXTERNAL_API.md#copy-workspace).

<a id="model-experience"></a>
## Model Experience

### Selected Skills

#### What the model sees

When `skillNames` is non-empty, the API submits the logged user message as one line of space-separated `/<skill-name>` invocations, followed by a newline and the caller's `message`. Session Controller and the Skill runtime resolve those invocations normally.

#### Token effect

Each selected Skill adds its invocation text and the Skill runtime's resolved instructions to the request context. The selected Skill files own the instruction length.

#### KV Cache effect

Selecting, removing, or reordering Skills changes the logged user message and resolved instructions, so the affected request does not retain the otherwise identical unskilled prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Routes do not add browser CORS policy; browser applications should use a same-origin deployment or a server-side proxy.
- Workspace file access lists directories; owned Session files support complete bounded text reads. Binary attachment reads require a durable user-message reference in the owned Session.
- JDCloud callers select an unrestricted HTTP(S) destination. The Host sends the supplied Token to that destination and can reach private-network addresses, so deployments must trust callers or add an upstream allowlist before exposing these routes.

<a id="dev-note"></a>
### Dev Note

None.

**Runtime invariant:** The active authentication controller validates the raw provider token and requested tenant or Project before any business service executes.
