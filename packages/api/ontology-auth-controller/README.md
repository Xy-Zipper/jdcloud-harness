---
description: "Browser-scoped Ontology Runtime authentication with password login or validated embedded-session import, Host-owned rotating token storage, stable user ownership, and prompt admission."
kind: "package-reference"
---

# Ontology Auth Controller

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-api-ontology-auth-controller` lets each browser sign in to one deployment-owned Ontology Runtime by password or by importing a Runtime Session from an authenticated embedding page. It validates the active token against the Runtime identity endpoint, stores rotating tokens under that browser's credential record, assigns Session and Workspace ownership to the stable Ontology user, and rejects prompts while that browser is logged out. Choose it as the application identity layer for the Ontology Web bundle.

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

Mount the controller with writable credentials and the independent browser-session service:

```yaml
- name: '@deepseek-ai/dsh-api-ontology-auth-controller'
  config:
    ontologyBaseUrl: https://ontology.example.com
    requestTimeoutMs: 15000
    allowInsecureLoopback: false
    userWorkspaceDirectory: /workspace/ontology-users
```

| Field | Default | Meaning |
|---|---:|---|
| `ontologyBaseUrl` | required | Fixed Ontology Runtime service address; HTTPS is required outside an explicitly allowed loopback development address. |
| `requestTimeoutMs` | `15000` | Network deadline for login, current-user validation, refresh, and logout. |
| `allowInsecureLoopback` | `false` | Allows explicit HTTP only for `localhost`, `127.0.0.1`, or `::1`. |
| `userWorkspaceDirectory` | `$DSH_HOME/account-workspaces` | Optional override for the persistent parent that confines each Ontology user's Workspace and personal Skill paths. |
| `ontologyScopeBaseUrl` | `ontologyBaseUrl` | Previous Runtime address to retain ownership when moving the same Ontology database to another listener. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-api-ontology-auth-controller) is the exhaustive source for accepted fields.

The browser calls `login()` with only an account and password. The Host calls Runtime login and current-user endpoints, stores both tokens in the credential provider, and returns only the service address and identity. A stored Access Token rejected with `runtime_unauthenticated` is refreshed under the provider's record lock; refresh failure removes only that browser's record. Current-user validation writes the record only when identity fields changed, so its update event cannot trigger a validation loop. `logout()` revokes the selected Runtime Session before deleting that record.

An authenticated embedding page can call `importSession()` through the Client Remote bridge with a freshly issued Runtime token pair. The Host verifies the Access Token through `/api/runtime/auth/current`, rejects an identity mismatch, and replaces only the current Browser Session's credential record. The method returns redacted status and never returns either token to the caller.

The Host records the authorization version for conversations that call object, action, workflow or knowledge Runtime routes. Knowledge field discovery and filtered search both use the current login and selected Project. Workflow discovery, requests and receipts must use the selected Project when the caller has one. A permission change rebuilds model context from the system prompt and user text so follow-ups can identify the earlier record and query it under current permissions. The account retains access to its saved transcript.

The published Skill carrier uses `readSkillObjects()` to send a read with the bound Project, release, and authorization version. The Ontology service checks the entry credential before applying the key's principals or the visitor's identity. `skillLogin()` exchanges password credentials or a handoff token for a Skill session, and renews an existing Skill session by its token.

An imported Session may include `context: { projectId, projectName, mode: 'modeling' }`. The Host verifies access through that Project's draft endpoint, which permits authorized unpublished Projects, and retains the context through token refresh. Its owner key includes Project id as well as deployment and user, so conversation history, files, and Workspaces remain Project-scoped. Before the first accepted prompt on each live Agent, admission loads `ontology-modeler` and queues one native injected message containing the selected Project and canonical Skill instructions; the loop records it with the next admitted request.

The full assistant uses `mode: 'runtime'` to select a business Project. Administrators validate the selection through the draft endpoint, including unpublished Projects. Members validate it against the published Project list. Workspace folders, conversations, and personal Skills use that Project's full-assistant scope. Every accepted prompt queues an `ontology-project` snapshot for that Project. An active conversation cannot use a different Project's browser login after a switch. Queries default to the selected Project.

Subagent Sessions without a separate owner record inherit ownership through their live or persisted direct-parent metadata. Nested subagents follow the same chain. Explicit owner records take precedence; ordinary forks and unrelated Sessions do not inherit this access.

Host-only consumers call `requestAuthenticated()` with a fixed `/api/runtime/` path, method, and optional JSON body. The controller selects the current browser record, validates or refreshes it, attaches the Access Token, and retries once when that request reports an expired Access Token. The consumer remains responsible for validating the returned untrusted JSON.

`readOntologyKnowledgeSources()` accepts an optional `ontology-file-path` containing the original's location inside its Project. Stored citations from earlier versions can omit the field.

External server integrations pass a Go Runtime Access Token and the `X-Project-Id` value to `runExternalRequest()`. The controller validates the token through `/api/runtime/auth/current`, confirms the Project appears in `/api/runtime/projects`, and installs that identity only in request-local asynchronous storage. It neither stores nor refreshes the external token and rejects a Project the user cannot see.

Credential ids contain `SHA256(ontologyBaseUrl + browserSessionId)`. Owner keys include the service address and stable user id. Embedded and external owners also include Project id. The full-assistant mode has its own keys, and the modeling and external modes continue to use their existing Project keys. `runWithResourceScope()` captures the owner before creating or forking a resource, so a subsequent Project switch cannot change its ownership. The controller defaults the parent to `$DSH_HOME/account-workspaces`. Use `userWorkspaceDirectory` to store these directories on another persistent volume. `currentSkillAccess()` also exposes the parent's `.dsh/skills` directory for built-in Skills, which only administrators can install. Prompt admission validates or refreshes the browser login before delivery. Terminal access and `danger-full-access` require an administrator.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The controller keeps no process-global user. `BrowserSessionService` supplies one request-local opaque browser id, the credential provider serializes token rotation, and the Runtime `current` response supplies the stable user and authorization version. Remote responses are redacted; imported token fields are validated and written directly to the Host credential provider.

| Source | Responsibility |
|---|---|
| [`src/client.ts`](src/client.ts) | HTTPS policy, Runtime identity requests, and response validation. |
| [`src/index.ts`](src/index.ts) | Browser-scoped records, refresh, logout, stable owner keys, private Workspace roots, and admission. |
| [`src/types.ts`](src/types.ts) | Browser-safe Remote request, status, and error vocabulary. |

`fetchEmbedSource()` sends the verified file and document identifiers, release, and embedding origin to Ontology over the private service connection. It returns the original response as a stream.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Browser Connection](../../client/connection/README.md) — signed independent browser sessions.
- [Credentials](../../credentials/credentials/README.md) — durable owner-defined records and serialized rotation.
- [Ontology login UI](../../client/ui-ontology-login/README.md) — browser login and account presentation.
- [Ontology login bundle](../../bundle/ontology-login/README.md) — complete Web-profile composition.

-----

<a id="model-experience"></a>
## Model Experience

### Embedded modeling context

#### What the model sees

The first prompt on a live embedded modeling Agent includes one logged `skill-invocation` message with Project JSON and the canonical `ontology-modeler` instructions. Runtime mode adds the latest business Project as a logged `ontology-project` snapshot on every accepted prompt. Standalone authentication adds no model content.

#### Token effect

Modeling context and the loaded Skill body add one message per live Agent, including after a persisted Session resumes. Runtime context adds one compact Project message per accepted prompt. Original user text and attachment parts remain unchanged.

#### KV Cache effect

The injected message appends to history when the next request is admitted; earlier reusable history remains unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Custom certificate-authority configuration is not owned by this package; production HTTPS uses the Host Node.js trust configuration.
- Authenticated Runtime transport accepts only fixed `/api/runtime/` paths without query strings or fragments; the consuming package owns request selection and response validation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. The controller validates every owner-defined credential record before reading either token.
