---
kind: upgrade-guide
description: "Published Skills with an empty knowledge-base selection stop searching project documents."
---

# Skill knowledge-base selection

English | [中文](guide.zh.md)

## Change

An empty selection previously searched project files across all available knowledge bases. Published Skills now search only the bases selected in Skill management. An empty selection disables document search in the embedded Skill and returns an empty source list in the Skill API.

## Migration

1. Update the Ontology service and Harness together.
2. For each Skill that should search documents, choose its knowledge bases in **Skill management**, save, and publish.
3. Ask about a known document through the published Skill and check that the answer cites a selected knowledge base.
