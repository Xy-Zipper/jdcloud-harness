---
kind: upgrade-guide
description: "知识库留空的已发布 Skill 停止检索项目文档。"
---

# Skill 知识库选择

[English](guide.md) | 中文

## 变更

知识库留空以前会检索项目在所有可用知识库中的文件。现在，已发布 Skill 只检索在 Skill 管理中选中的知识库。留空会关闭嵌入 Skill 的文档检索，Skill API 返回空来源列表。

## 迁移

1. 同时更新 Ontology 服务和 Harness。
2. 对需要检索文档的 Skill，在「Skill 管理」中选择知识库，然后保存并发布。
3. 在已发布 Skill 中询问一份已知文档，确认回答引用了所选知识库的资料。
