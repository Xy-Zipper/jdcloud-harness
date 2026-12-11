---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-16-jdcloud-master-message-integration

English | [中文](2026-11-16-jdcloud-master-message-integration.zh.md)

## Summary

Records the JDCloud low-code message source alongside the SDK time zone and system section admissions in the V4 message types.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

JDCloud messages retain the jdcloud-lowcode source kind, the plugin field, and the existing ContextFormed forms for snapshots and notices. The current V4 reader admits producer-owned source kinds and preserves their fields even when the producer is absent. The attribution remains distinct from a human user source. SDK user time zones remain optional. The Session format stays at V4 and existing logs need no rewrite.

<a id="verification"></a>
## Verification

Focused Vitest coverage passed 157 cases across the V4 attribution and source readers, JDCloud low-code behavior, and SDK time zones. Build artifacts and the aggregate type check passed. The six JDCloud browser cases passed.

<a id="dev-note"></a>
## Dev Note

None.
