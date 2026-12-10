---
kind: upgrade-guide
description: Newly issued published Skill keys use per-key principals for structured Object reads.
---

# Configure data permissions on published Skill keys

English | [中文](guide.zh.md)

## Change

Previously, published Skill keys could inherit the ordinary query account saved on the release. New iframe SK Keys and API Keys use their own departments, roles, and users. With an empty selection, a new key uses the configured knowledge bases and attachments. Existing keys keep their saved release access until you edit their key permissions.

## Migration

1. Update the Ontology backend and Harness together.
2. In **Skill management → Release access**, open **Manage embed SK Keys** or **Manage API Keys**. Select **Configure permissions** for the key and save the authorized departments, roles, or users.
3. Send a new question for a published Object in the open iframe or with the same API Key. Check that the returned rows and fields match the selected principals. Use the returned `sessionId` for subsequent API calls.
