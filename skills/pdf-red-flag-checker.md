---
id: pdf-red-flag-checker
title: Lease / Contract Red-Flag Checker
description: Analyze an attached or local lease/contract .pdf for hidden fees, auto-renewals, and risk clauses.
icon: file-search
mode: Agent
requiresLocalBrain: true
inputs:
  - name: docPath
    label: PDF path or filename (leave blank if attached)
    type: text
    required: false
---
If a document is attached to this chat, read it with read_attached_document. Otherwise locate and read {{docPath}} inside my approved folders. Then analyze it like a careful tenant/lawyer: list every hidden fee, auto-renewal clause, early-termination penalty, vague "as determined by landlord" language, and one-sided obligation. Quote the exact clause text for each red flag, rate severity (low/medium/high), and end with a plain-English "what to negotiate" list. Do not modify the file.
