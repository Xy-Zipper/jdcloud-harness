---
description: "按浏览器隔离的 Ontology Runtime 鉴权，支持密码登录或经过校验的内嵌会话导入，并提供 Host 持有的轮换 Token 存储、稳定用户归属与 Prompt 准入。"
kind: "package-reference"
---

# Ontology Auth Controller

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-api-ontology-auth-controller` 让每个浏览器通过密码或从已认证的内嵌父页面导入 Runtime Session，登录部署方指定的 Ontology Runtime。它会通过 Runtime 身份接口校验当前 Token、把轮换 Token 存入该浏览器的 credential record、把 Session 与 Workspace 归属于稳定 Ontology 用户，并在该浏览器未登录时拒绝 Prompt。Ontology Web bundle 使用本包作为应用身份层。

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

将 controller 与可写 credentials 和独立 browser-session 服务一起挂载：

```yaml
- name: '@deepseek-ai/dsh-api-ontology-auth-controller'
  config:
    ontologyBaseUrl: https://ontology.example.com
    requestTimeoutMs: 15000
    allowInsecureLoopback: false
    userWorkspaceDirectory: /workspace/ontology-users
```

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `ontologyBaseUrl` | 必填 | 固定的 Ontology Runtime 服务地址；除显式允许的 loopback 开发地址外必须使用 HTTPS。 |
| `requestTimeoutMs` | `15000` | 登录、当前用户校验、刷新与注销的网络截止时间。 |
| `allowInsecureLoopback` | `false` | 只允许 `localhost`、`127.0.0.1` 或 `::1` 显式使用 HTTP。 |
| `userWorkspaceDirectory` | `$DSH_HOME/account-workspaces` | 可选覆盖目录，用于持久化并隔离每个 Ontology 用户的 Workspace 与个人 skill 路径。 |
| `ontologyScopeBaseUrl` | `ontologyBaseUrl` | 同一 Ontology 数据库切换监听地址时，可填写旧 Runtime 地址以保留资源归属。 |

完整字段以生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-api-ontology-auth-controller)为准。

浏览器调用 `login()` 时只提交账号和密码。Host 调用 Runtime 登录与当前用户接口，把两种 Token 保存到 credential provider，并只返回服务地址与身份。存储的 Access Token 被 `runtime_unauthenticated` 拒绝后，会在 provider 的 record lock 内刷新；刷新失败只删除该浏览器的 record。当前用户校验只在身份字段变化时写入 record，因此其更新事件不会触发校验循环。`logout()` 先撤销选中的 Runtime Session，再删除该 record。

已认证的内嵌父页面可以通过 Client Remote 桥调用 `importSession()`，传入新签发的 Runtime Token 对。Host 通过 `/api/runtime/auth/current` 校验 Access Token，拒绝身份不一致的请求，并只替换当前 Browser Session 的 credential record。该方法只返回脱敏状态，不会向调用方返回任一种 Token。

Host 为调用对象、动作、工作流或知识检索 Runtime 接口的会话记录授权版本。文件属性发现与条件检索均使用当前登录身份和已选项目。调用方已选择项目时，工作流发现、申请和回执查询只能使用该项目。权限变化时，模型上下文保留系统提示词和用户提问的文本，后续提问可以指向此前提及的记录，并按当前权限重新查询。原账号可见已保存的聊天记录。

已发布 Skill 通过 `readSkillObjects()` 发送只读请求，并附带所属项目、发布版本和授权版本。Ontology 服务校验接入凭证后应用密钥主体或登录账号的权限。`skillLogin()` 将账号密码或中转 Token 换成 Skill 登录会话，也可使用当前 Skill 会话凭证续期。

导入的 Session 可以包含 `context: { projectId, projectName, mode: 'modeling' }`。Host 通过该 Project 的草稿接口校验访问权限，因此支持已授权但尚未发布的 Project，并在 Token 刷新后保留上下文。其归属键包含 Project id、部署地址与用户，从而按 Project 隔离对话历史、文件和 Workspace。每个存活 Agent 首次接收已接受 Prompt 前，准入流程会加载 `ontology-modeler`，并排入一条原生注入消息，其中包含选中的 Project 与规范化的 skill 指令；agent loop 会在下一次请求准入时记录它。

完整助手通过 `mode: 'runtime'` 选择业务 Project。管理员通过草稿接口校验选择，支持未发布的 Project。成员通过已发布 Project 列表校验。工作区文件夹、对话和个人 Skill 归属于该 Project 的完整助手。每个已接受的 Prompt 都会排入该 Project 的 `ontology-project` 快照。切换 Project 后，运行中的对话只能使用所属 Project 的浏览器登录。查询默认使用选中的 Project。

没有独立归属记录的子智能体 Session 通过存活或持久化的直接父会话元数据继承归属。嵌套子智能体沿同一关系查找。显式归属记录优先；普通分叉与无关 Session 不会继承这项访问权限。

仅 Host 可见的消费者使用固定 `/api/runtime/` 路径、方法与可选 JSON 请求体调用 `requestAuthenticated()`。Controller 选择当前浏览器 record，校验或刷新它，附加 Access Token，并在该请求报告 Access Token 过期时重试一次。消费者仍负责校验返回的不可信 JSON。

`readOntologyKnowledgeSources()` 支持可选的 `ontology-file-path`，其值是原件在 Project 内的位置。早期保存的引用可能没有该字段。

外部服务集成把 Go Runtime Access Token 与 `X-Project-Id` 的值传给 `runExternalRequest()`。Controller 通过 `/api/runtime/auth/current` 校验 Token，确认 `/api/runtime/projects` 中包含该 Project，并且只在请求级异步存储中设置身份。它不会保存或刷新外部 Token，并拒绝用户不可见的 Project。

Credential id 包含 `SHA256(ontologyBaseUrl + browserSessionId)`。归属键包含服务地址与稳定用户 id，内嵌与外部请求还包含 Project id。完整助手使用独立的归属键，建模和外部请求沿用各自已有的 Project 键。`runWithResourceScope()` 在创建或分叉资源前确定归属，确保切换 Project 时仍保存到发起时的范围。Controller 默认使用 `$DSH_HOME/account-workspaces` 作为父目录。可用 `userWorkspaceDirectory` 把这些目录放到其他持久卷。`currentSkillAccess()` 另外把该父目录的 `.dsh/skills` 作为内置 Skill 目录，仅管理员可以向其中安装。Prompt 准入会在投递前校验或刷新浏览器登录。终端访问与 `danger-full-access` 要求管理员账号。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现内部细节——点击展开</summary>

Controller 不保存进程全局用户。`BrowserSessionService` 提供请求本地的不透明浏览器 id，credential provider 串行化 Token 轮换，Runtime `current` 响应提供稳定用户与授权版本。Remote 响应均为脱敏值；导入的 Token 字段经过校验后直接写入 Host credential provider。

| 源码 | 职责 |
|---|---|
| [`src/client.ts`](src/client.ts) | HTTPS 策略、Runtime 身份请求与响应校验。 |
| [`src/index.ts`](src/index.ts) | 按浏览器隔离的 record、刷新、注销、稳定归属键、私有 Workspace 根目录与准入。 |
| [`src/types.ts`](src/types.ts) | 浏览器安全的 Remote 请求、状态与错误类型。 |

`fetchEmbedSource()` 通过服务之间的连接向 Ontology 发送已核验的文件与文档标识、发布版本和嵌入网站来源，并返回原文响应流。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [浏览器 Connection](../../client/connection/README.zh.md)——签名的独立浏览器会话。
- [Credentials](../../credentials/credentials/README.zh.md)——持久化的 owner 自定义 record 与串行轮换。
- [Ontology 登录 UI](../../client/ui-ontology-login/README.zh.md)——浏览器登录与账号呈现。
- [Ontology 登录 bundle](../../bundle/ontology-login/README.zh.md)——完整 Web profile 组合。

-----

<a id="model-experience"></a>
## 模型体验

### 内嵌建模上下文

#### 模型看到什么

存活的内嵌建模 Agent 在首次 Prompt 中会包含一条已记录的 `skill-invocation` 消息，其中包含 Project JSON 与规范化的 `ontology-modeler` 指令。Runtime 模式在每个已接受 Prompt 中通过已记录的 `ontology-project` 快照提供最新业务 Project。独立登录不会增加模型内容。

#### Token 影响

建模上下文和加载的 Skill 正文会为每个存活 Agent 增加一条消息，包括持久化 Session 恢复后的 Agent。Runtime 上下文为每个已接受 Prompt 增加一条精简 Project 消息。原始用户文本与附件部分保持不变。

#### KV Cache 影响

下一次请求准入时，注入消息追加到历史中；之前可复用的历史保持不变。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 本包不管理自定义证书颁发机构配置；生产 HTTPS 使用 Host Node.js 的信任配置。
- 已鉴权 Runtime 传输只接受不含查询字符串或 fragment 的固定 `/api/runtime/` 路径；消费包负责选择请求并校验响应。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。Controller 在读取任一种 Token 前都会校验 owner 自定义 credential record。
