---
description: "Model-facing Ontology Runtime tools for Project draft modeling, authorized discovery, bounded Object queries, Link traversal, and prepared Action execution."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-ontology

English | [中文](README.zh.md)

## Summary

Use `dsh-tool-ontology` to add Object, Property, Link, and Action definitions to Project drafts, or inspect and change business data through published definitions. The modeling skill reads business requirements and attachments, reuses existing definitions, and summarizes saved additions. Runtime enforces administrator access, draft revisions, and references before saving additions atomically. Published-data operations retain their discovery and prepared-Action workflow; no tool publishes a draft or exposes credentials.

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

Mount the package after `dsh-api-ontology-auth-controller`, `dsh-system-prompt`, and `dsh-tools`:

```yaml
- name: '@deepseek-ai/dsh-tool-ontology'
```

The package has no configuration fields. Runtime address, HTTPS policy, deadlines, and browser credentials belong to the authentication controller.

### Operation order

1. Call `ontology_list_projects`, then pass one returned `project_id` to later discovery and read tools.
2. Call `ontology_list_objects` and `ontology_describe_object` before using Property, Link, or Action ids.
3. Call `ontology_describe_action` to read the exact required and optional parameters and the confirmation requirement. Present each parameter's business `label`, technical `inputName`, and required status; pass `inputName` as the key to `ontology_prepare_action`.
4. Call `ontology_prepare_action` with the described Action parameters; retain its immutable `invocationId` and preview.
5. Call `ontology_execute_action` with the invocation id. Actions requiring administrator review return `pending` and a ticket id. A separate decision in the project inbox runs the action once as the applicant. Only `succeeded` indicates execution success.

Query and traversal pages default to 20 records and reject a `page_size` above 100. Equality filters use Property ids from Object detail, never source-column names. The Host generates the preparation idempotency key; execution accepts no replacement parameters. Rejection prevents the business write. Sequential retries reread the invocation.

Signed-in Agents call `ontology_search_knowledge` with the question and `describe: true` for field definitions. Reuse those field keys in up to eight `eq` or `contains` filters before ranking. Check the returned `attributes`, `fileName` and `ontology-file-path` against the requested scope. Refine wording without removing explicit constraints. The citation ID links to the original.

Published type discovery includes enabled inference rules when configured. Record `inferredTypes` carry inferred type ids and labels together with the matching rules. Each query reads a single Object Type. To check inferred membership, discover and query the relevant source types.

Object discovery returns authorized procedures in `agentRules`. For `execution=runtime`, match the trigger and call `ontology_run_rule` with its id and named inputs. The server follows the published steps and returns their output. Agent-orchestrated procedures expose their steps for use with the project's read tools.

Object discovery also returns published workflows open to Agent requests as `agentWorkflows`, including name, description, version, and inputs, with guidance to match them by meaning. When a workflow matches the user's request, ask for missing required inputs and submit its discovered version, named inputs and business reason with `ontology_request_workflow` instead of reproducing it with read tools. `ontology_list_workflows` remains available for explicit workflow discovery. The signed-in user receives a ticket for one run. An administrator reviews it in the workbench. Check `ontology_get_workflow_request` with that ticket id. An approved ticket can still have a queued, failed or unconfirmed run. Only `run.status` equal to `succeeded` indicates completion. Published read-only Skills have no workflow tools.

The Runtime determines visible object fields and rows for the calling account. Object summaries and details use `null` for a hidden `primaryKey`. Use a list query to read accessible rows without a visible key. Masked field values can be presented in answers. Filtering by an original value requires access to that value.

Record queries, lookups and traversals preserve the Runtime's optional `permissionNotice` in the tool result. It describes restricted rows and field values without returning hidden fields or row predicates.

The published Skill carrier reuses the Object discovery, query, and Link traversal definitions from `createOntologyReadTools()` with its own Project-bound read function.

### Draft modeling

Call `ontology_get_draft` with the current management Project id, including for an unpublished Project. Draft reads preserve the declared relationship cardinality, including `many-to-many`. Reuse the returned definitions, data-source ids, and trusted executor keys. Send additions through `ontology_add_draft_resources` with that exact `project.updatedAt` as `expected_updated_at`. Nested definitions use the draft's camelCase fields. The Runtime rejects stale revisions and conflicting definitions without saving part of the batch. Read the draft again before retrying a conflict. Embedded modeling calls must match the Project transferred by the management page.

Use `ontology_inspect_data_source` to discover actual resource names and field metadata through the Project gateway. The optional `description` on a resource or field carries the source annotation, such as SQL Server's `MS_Description`. Correct existing `resourceRef`, `primaryKey`, and Property `sourceField` values with `ontology_update_draft_bindings` and the latest draft revision. Business Property ids remain stable; they do not have to match physical field names. Runtime validates the addressed resources and mapped fields before atomically saving the batch, preserving relationships and releases.

When a Skill registry is present, the plugin contributes the packaged [`ontology-modeler`](assets/ontology-modeler/SKILL.md) skill for both user and model invocation. It guides attachment analysis, additive modeling, incomplete data-source mappings, and summaries of saved additions. Definitions remain drafts until the user validates and publishes them through the management application.

### Failures and recovery

The package validates every Runtime JSON response before returning it to the model. Invalid arguments fail before a request; authentication, authorization, transport, stale Invocation, and response-validation failures become tool errors and do not produce a partial business result. Runtime rechecks authorization during execution, so a permission change can invalidate a pending ticket. Discover ids again after a Project publication or permission change instead of reusing an earlier result.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The authentication controller checks the browser login on every call. The tool verifies the immutable preview, expiry and administrator review support. Runtime owns ticket deduplication, authorization checks, execution and auditing.

| Source | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Published and draft tools, fixed Runtime requests, current-Project enforcement, and Action approval. |
| [`src/runtime.ts`](src/runtime.ts) | Runtime response validation, Invocation status checks, and bounded result projection. |
| [`src/draft.ts`](src/draft.ts) | Draft response validation and credential-free modeling results. |
| [`src/modeling-skill.ts`](src/modeling-skill.ts) | Reversible registration of the packaged modeling instructions. |
| [`src/types.ts`](src/types.ts) | Branded published ids and model-result types. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-ontology) — exact argument schemas as the model sees them.
- [Ontology Auth Controller](../../api/ontology-auth-controller/README.md) — browser-scoped login and Host-only Runtime transport.
- [Ontology login bundle](../../bundle/ontology-login/README.md) — complete Web-profile layer.
- [Ontology package group](../README.md) — ownership map for this capability family.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The package adds fixed guidance for discovery, Action ordering, and knowledge search. The search instructions use the `citationId` value in brackets, for example `[R-0123456789]`.

##### Ontology guidance

```markdown
Use Ontology tools only with ids returned by discovery. List Projects before selecting one, list and describe Objects before querying their Property ids or Link ids, and never guess ids. For project-scoped requests, start with ontology_list_objects; it includes published Objects, enabled rules, and any workflows open to Agent requests. When a listed workflow matches the user goal, prefer ontology_request_workflow over reproducing it with read tools; the workflow tool is for multi-agent orchestration, not project workflows. Describe a selected Action before preparation to discover its required and optional parameters and confirmation requirement. Present each Action parameter to users by its business label, technical inputName, and required status. Quote masked values exactly from the current result as inline code, preserving visible characters and asterisks. Never reconstruct an original, reuse a previous grant, substitute a placeholder, or invent missing fields. Prepare each requested Action, then call ontology_execute_action with that invocation_id. For requiresConfirmation=true, submit once for administrator review without a separate consent question. Report pending with the requestId and direct the applicant to the project inbox. Report success only for status succeeded.
```

#### Token effect

The fixed sections accompany each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin, tool visibility, and guidance text are unchanged.

### Tool schemas

#### What the model sees

The model sees the generated [published-data and draft-modeling schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-ontology). Stable ids, bounded record pagination, and the required draft revision are explicit; Runtime tokens and data-source credentials are absent.

#### Token effect

The signed-in suite adds three workflow schemas to the published-data and modeling tools. The optional Skill registry advertises one modeling skill and loads its instruction body only when invoked.

#### KV Cache effect

Prefix-stable while the tool definitions and visibility are unchanged.

### Tool results

#### What the model sees

Reads retain the masked values authorized for the current result. Action previews identify the invocation, review requirement, summary and expiry. Submission returns a pending ticket or a successful result. Drafts include project metadata, revision, definitions and safe executor metadata. Connection credentials stay private.

#### Token effect

Results are data-dependent and remain in logged tool history until compaction; record lists are bounded by the requested page size of at most 100.

#### KV Cache effect

Append-only call and result content follows the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Web request identity** — calls require a browser request carrying an active Ontology login; background execution without that request-local identity is rejected.
- **Equality-only filters** — Object queries currently expose Property-id equality filters, not arbitrary expressions, sorting, aggregation, or joins.
- **Explicit Project selection** — every Project-scoped call requires `project_id`; the package does not maintain a mutable current Project.
- **Draft additions and binding corrections** — modeling requires administrator access and cannot delete, publish, or execute definitions. Field discovery uses the gateway's schema metadata; a sampled MongoDB schema can omit fields absent from its sample or fail for an empty collection.
- **Runtime-owned writes** — supported Action operations depend on the published Ontology Runtime and its data-source providers; the Harness cannot bypass a read-only source or unsupported provider operation.
- **Administrator review** — `requiresConfirmation` requires a project administrator’s decision independently of the session policy for files and commands.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. Each call validates the current browser login and the Runtime response before returning model-visible JSON.
