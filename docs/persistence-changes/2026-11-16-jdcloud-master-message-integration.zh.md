---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-16-jdcloud-master-message-integration

[English](2026-11-16-jdcloud-master-message-integration.md) | 中文

## 概述

在 V4 消息类型中登记 JDCloud 低代码消息来源，同时保留 SDK 时区和系统段落准入信息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-16-jdcloud-master-message-integration
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-24-session-auto-resume-source"
    after: "c4f224ac988bb5cd03499b420cfe5fcf9de86ec380d9aeaa5c0444798205970a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "53a944d943a3a9fe41babc5123f59dfc3d87bba376ab66baf06bd0dabbc0c236"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-24-session-auto-resume-source"
    after: "287ede7ace7a4f30cac703f0f5919bafdc0a0e8ec0fa4a236d7fd862701f9a61"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-24-session-auto-resume-source"
    after: "94f80df075bbe9714903c656ec7985a06a8dd1284ee180a64ae7e70e4d33bd1d"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

JDCloud 消息保留 jdcloud-lowcode 来源类型、plugin 字段，以及用于快照和通知的现有 ContextFormed 形式。当前 V4 读取器接受由插件定义的来源类型，即使未加载相应插件也会保留其字段。该来源与人工用户来源独立。SDK 用户时区仍为可选字段。Session 格式保持 V4，已有日志无需重写。

<a id="verification"></a>
## 验证

Vitest 定向验证通过 157 个用例，覆盖 V4 归因及来源读取、JDCloud 低代码行为和 SDK 时区。构建及汇总类型检查通过。JDCloud 浏览器验证通过全部 6 个用例。

<a id="dev-note"></a>
## 开发备注

无。
