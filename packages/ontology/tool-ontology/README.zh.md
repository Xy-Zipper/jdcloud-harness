---
description: "用于 Project 草稿建模、受权发现、有界 Object 查询、Link 遍历与预备 Action 执行的模型侧 Ontology Runtime 工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-ontology

[English](README.md) | 中文

## 概述

使用 `dsh-tool-ontology` 为 Project 草稿添加 Object、Property、Link 与 Action 定义，或通过已发布定义查看和更改业务数据。建模 skill 读取业务需求与附件、复用已有定义，并汇总已保存的新增项。Runtime 在原子保存新增项前强制校验管理员权限、草稿版本与引用。已发布数据操作保留发现与预备 Action 的工作流程；工具不会发布草稿或暴露凭证。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 `dsh-api-ontology-auth-controller`、`dsh-system-prompt` 与 `dsh-tools` 之后挂载本包：

```yaml
- name: '@deepseek-ai/dsh-tool-ontology'
```

本包没有配置字段。Runtime 地址、HTTPS 策略、截止时间与浏览器凭证属于鉴权 controller。

### 操作顺序

1. 调用 `ontology_list_projects`，再把一个返回的 `project_id` 传给后续发现和读取工具。
2. 在使用 Property、Link 或 Action id 前调用 `ontology_list_objects` 与 `ontology_describe_object`。
3. 调用 `ontology_describe_action` 读取准确的必填、选填参数与确认要求。面向用户时展示参数的业务 `label`、技术字段 `inputName` 与必填状态；调用 `ontology_prepare_action` 时使用 `inputName` 作为参数键。
4. 使用已描述的 Action 参数调用 `ontology_prepare_action`；保留其不可变 `invocationId` 与预览。
5. 将返回的调用编号交给 `ontology_execute_action`。勾选「需管理员审核」的动作会返回 `pending` 和工单编号。管理员在当前项目的工单中心单独审核，通过后系统以申请人身份执行一次。只有 `succeeded` 表示动作成功。

查询与遍历分页默认返回 20 条记录，并拒绝超过 100 的 `page_size`。等值过滤使用 Object 详情中的 Property id，而不是源列名。Host 生成预备幂等键；执行不接受替换参数。拒绝后不执行业务写入，顺序重试会重新读取预览。

对象字段和行的可见范围由 Runtime 根据调用账号计算。对象主键被隐藏时，摘要和详情的 `primaryKey` 为 `null`，应使用列表查询。已脱敏字段可用于回答，按字段原值查找时需具备原值权限。

分页查询、单条读取和关系遍历会在工具结果中保留 Runtime 提供的可选 `permissionNotice`。它描述受限行和字段值，隐藏字段及行规则仅由 Runtime 持有。

已发布 Skill 通过 `createOntologyReadTools()` 复用对象发现、查询和关系遍历定义，并提供限定在所属项目的读取函数。

登录后的项目助手用问题和 `describe: true` 调用 `ontology_search_knowledge` 获取可用字段。第二次调用可用返回的字段键提交最多 8 个 `eq` 或 `contains` 条件，先筛选原件再排序。根据每条切片的 `attributes`、`fileName` 和项目内路径 `ontology-file-path` 核对适用范围。补查时保留用户的明确限定。引用 ID 仍用于打开原件。

发现已发布类型时可以读取已启用的推导规则。记录的 `inferredTypes` 提供推导出的类型 ID、名称和命中的规则。每次查询读取一个对象类型。要检查推导归属，可以先发现并查询相关来源类型。

对象发现通过 `agentRules` 返回已授权的查询规则。`execution=runtime` 时，模型匹配触发条件并向 `ontology_run_rule` 提交规则 ID 和命名输入，由服务端执行发布的步骤并返回结果。Agent 编排规则提供步骤供模型调用当前项目的只读查询工具。

对象发现还会以 `agentWorkflows` 返回允许 Agent 申请的已发布工作流，包含名称、用途说明、版本和输入，并附带按语义匹配的指引。工作流匹配用户请求时，先询问缺少的必填输入，再通过 `ontology_request_workflow` 提交发现的版本、命名输入和业务原因，不要用读工具手工重做。仍可调用 `ontology_list_workflows` 显式发现工作流。登录用户会收到一张单次运行工单，由管理员在工作台审批。用工单 ID 调用 `ontology_get_workflow_request` 查询进度。已通过的工单仍可能在排队、等待动作确认或执行失败。只有 `run.status` 为 `succeeded` 时才能报告运行成功。已发布的只读 Skill 不提供工作流工具。

### 草稿建模

使用当前管理页面的 Project id 调用 `ontology_get_draft`，未发布 Project 也适用。读取草稿时保留已定义的关系基数，包括多对多（`many-to-many`）。复用返回的已有定义、数据源 id 与受信任执行器 key。通过 `ontology_add_draft_resources` 提交新增项，将准确的 `project.updatedAt` 作为 `expected_updated_at`。嵌套定义沿用草稿的 camelCase 字段。Runtime 会拒绝过时版本与冲突定义，不会保存部分批次。重试冲突前应重新读取草稿。嵌入式建模调用必须匹配管理页面传递的 Project。

使用 `ontology_inspect_data_source` 通过 Project 网关发现真实资源名和字段元数据。资源或字段的可选 `description` 提供数据源注释，例如 SQL Server 的 `MS_Description`。通过 `ontology_update_draft_bindings` 携带最新草稿版本，原位修正已有 `resourceRef`、`primaryKey` 与 Property `sourceField`。业务 Property id 保持稳定，不必与物理字段名一致。Runtime 在原子保存批次前校验目标资源与映射字段，并保留关系与发布版本。

存在 Skill registry 时，插件会提供随包分发的 [`ontology-modeler`](assets/ontology-modeler/SKILL.md) skill，供用户与模型调用。它指导附件分析、增量建模、不完整的数据源映射，以及已保存新增项的汇总。定义保持草稿状态，直到用户在管理应用中完成校验与发布。

### 失败与恢复

本包会在向模型返回前校验每个 Runtime JSON 响应。非法参数在发出请求前失败；鉴权、授权、传输、过时 Invocation 与响应校验失败会成为工具错误，且不会产生部分业务结果。Runtime 会在执行时重新校验授权，因此审核前的权限变化会使工单失效。Project 发布或权限变化后应重新发现 id，而不是复用早先结果。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节——点击展开</summary>

鉴权服务每次调用前复核浏览器登录。工具读取不可变预览，拒绝过期、状态异常或不支持管理员审核的调用。Runtime 负责工单去重、权限复核、动作执行与审计。

| 源码 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 已发布与草稿工具、固定 Runtime 请求、当前 Project 限制与 Action approval。 |
| [`src/runtime.ts`](src/runtime.ts) | Runtime 响应校验、Invocation 状态检查与有界结果投影。 |
| [`src/draft.ts`](src/draft.ts) | 草稿响应校验与不含凭证的建模结果。 |
| [`src/modeling-skill.ts`](src/modeling-skill.ts) | 随包分发的建模指令的可逆注册。 |
| [`src/types.ts`](src/types.ts) | 品牌化已发布 id 与模型结果类型。 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-ontology)——模型看到的精确参数 schema。
- [Ontology Auth Controller](../../api/ontology-auth-controller/README.zh.md)——按浏览器隔离的登录与仅 Host 可见的 Runtime 传输。
- [Ontology 登录 bundle](../../bundle/ontology-login/README.zh.md)——完整 Web profile layer。
- [Ontology 包组](../README.zh.md)——本能力系列的归属映射。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到的内容

本包提供固定的发现、Action 顺序和知识检索指引。检索指引要求将 `citationId` 的值放在方括号内，例如 `[R-0123456789]`。

##### Ontology 指引

```markdown
Use Ontology tools only with ids returned by discovery. List Projects before selecting one, list and describe Objects before querying their Property ids or Link ids, and never guess ids. For project-scoped requests, start with ontology_list_objects; it includes published Objects, enabled rules, and any workflows open to Agent requests. When a listed workflow matches the user goal, prefer ontology_request_workflow over reproducing it with read tools; the workflow tool is for multi-agent orchestration, not project workflows. Describe a selected Action before preparation to discover its required and optional parameters and confirmation requirement. Present each Action parameter to users by its business label, technical inputName, and required status. Quote masked values exactly from the current result as inline code, preserving visible characters and asterisks. Never reconstruct an original, reuse a previous grant, substitute a placeholder, or invent missing fields. Prepare each requested Action, then call ontology_execute_action with that invocation_id. For requiresConfirmation=true, submit once for administrator review without a separate consent question. Report pending with the requestId and direct the applicant to the project inbox. Report success only for status succeeded.
```

#### Token 影响

插件挂载期间，每个请求都包含这些固定指引。

#### KV Cache 影响

插件、工具可见性与指引文本不变时保持前缀稳定。

### 工具 schema

#### 模型看到的内容

模型会看到生成的[已发布数据与草稿建模 schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-ontology)。稳定 id、有界记录分页与必填草稿版本是显式参数；Runtime Token 与数据源凭证不会出现。

#### Token 影响

登录用户可用的工具除已发布数据和建模工具外还包含三份工作流 schema。可选的 Skill registry 展示一个建模 skill，仅在调用时加载其指令正文。

#### KV Cache 影响

工具定义与可见性不变时保持前缀稳定。

### 工具结果

#### 模型看到的内容

读取结果保留本轮授权的脱敏值。动作预览返回参数要求、摘要、有效期和调用编号。执行工具返回待审核工单或已成功执行的结果。草稿返回项目元数据、版本、定义和安全的执行器元数据，省略连接凭证。

#### Token 影响

结果随数据变化，并在压缩前保留于已记录工具历史中；记录列表受请求的分页大小限制，最多 100 条。

#### KV Cache 影响

追加式调用与结果内容位于可复用请求前缀之后。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **Web 请求身份**——调用需要携带有效 Ontology 登录的浏览器请求；没有该请求本地身份的后台执行会被拒绝。
- **仅等值过滤**——Object 查询目前公开 Property id 等值过滤，不支持任意表达式、排序、聚合或 join。
- **显式选择 Project**——每个 Project 范围调用都需要 `project_id`；本包不维护可变的当前 Project。
- **草稿新增与绑定修正**——建模需要管理员权限，不能删除、发布或执行定义。字段发现使用网关的结构元数据；MongoDB 抽样结构可能遗漏样本中未出现的字段，空集合也可能无法推断字段。
- **Runtime 拥有写入**——受支持 Action 操作取决于已发布 Ontology Runtime 及其数据源 provider；Harness 不能绕过只读数据源或 provider 不支持的操作。
- **管理员审核**——`requiresConfirmation` 表示该动作需要项目管理员审核。此流程独立于会话的文件与命令审批策略。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。每次调用都会在返回模型可见 JSON 前校验当前浏览器登录与 Runtime 响应。
