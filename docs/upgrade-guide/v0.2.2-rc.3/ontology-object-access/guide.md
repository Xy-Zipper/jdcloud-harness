---
kind: upgrade-guide
description: "Ontology conversations refresh query context after a permissions change."
---

# Ontology object permissions in conversations

English | [中文](guide.zh.md)

## Change

Harness checks the Ontology authorization version before continuing a conversation that used object or action data. Subsequent prompts stay in the same conversation and query data with current permissions.

Object summaries and details can return `null` for a hidden `primaryKey`. A record can also return a null key when the account cannot use the original value.

## Migration

1. Upgrade the Ontology Go service and Harness together so the object discovery client accepts hidden primary keys.
2. Change data permissions and send another question in the same assistant conversation.
3. Use a restricted account to verify the returned records and field values.
