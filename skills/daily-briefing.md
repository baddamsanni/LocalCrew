---
id: daily-briefing
title: Daily Briefing
description: Combine recent workspace notes + live web_search headlines into a concise 5-bullet morning brief.
icon: newspaper
mode: Q&A
requiresLocalBrain: false
inputs:
  - name: focus
    label: Optional focus area (leave blank for general)
    type: text
    required: false
---
Give me a concise morning briefing{{focus}} in exactly 5 bullets: (1) the single most important thing I should know today, (2–4) three notable news/work updates relevant to my recent activity, and (5) one suggested focus for today. Use live web_search for current headlines and check my recent workspace notes for personal context. Keep each bullet under 25 words.
