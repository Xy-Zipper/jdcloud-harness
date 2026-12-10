---
kind: upgrade-guide
description: 新签发的 Skill 密钥按各自配置的授权主体查询本体对象。
---

# 为已发布的 Skill 密钥配置数据权限

[English](guide.md) | 中文

## 变更

原有已发布 Skill 的密钥可以沿用发布版的查询账号。新建的 iframe SK Key 和 API Key 使用各自选择的部门、角色和用户。留空时，新密钥使用已配置的知识库和附件。已有密钥沿用原发布版授权，直到单独保存该密钥的数据权限。

## 迁移

1. 同步更新 Ontology 后端和 Harness。
2. 在「Skill 管理 → 发布接入」打开「管理嵌入 SK Key」或「管理 API Key」。点击对应密钥的「配置权限」，保存授权部门、角色或用户。
3. 在已打开的 iframe 或用同一把 API Key 查询已发布对象，确认返回的行和字段符合所选主体的权限。后续 API 请求使用响应中的 `sessionId`。
