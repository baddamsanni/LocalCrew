---
id: tailor-resume
title: Tailor Resume (.docx)
description: Scrape a job posting URL and tailor your local resume.docx with a diff preview.
icon: file-text
mode: Agent
requiresLocalBrain: true
inputs:
  - name: jobUrl
    label: Job Posting URL
    type: url
    required: true
  - name: resumeFile
    label: Resume filename (in Downloads/Documents)
    type: text
    default: resume.docx
---
Scrape {{jobUrl}}, locate {{resumeFile}} in my local folders, tailor the summary and bullet points to match the role without inventing experience, save an updated copy, and show me the diff.
