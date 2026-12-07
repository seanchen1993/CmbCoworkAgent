---
name: requirement-workbench
description: Handle a requirement-workbench request by reading its source materials, clarifying product scope with the user, and producing an accurate PRD only after key questions are confirmed.
---

# Requirement Workbench

Turn the requirement information in the current message and workspace into an accurate product requirement document. Use the `requirement-to-prd` skill for PRD work; this skill coordinates the requirement-workbench flow and does not replace `requirement-to-prd`.

## Workflow

1. Read the original requirement.
   - For a text requirement, use the initial description supplied in the message.
   - For an uploaded requirement, read `source-preview.md` when it exists and the available source files.
   - For a linked requirement, retrieve the online requirement according to the URL guidance below.
2. If a `source` folder exists, read the relevant supplementary material in it. Do not block the workflow when the folder is absent or empty.
3. Use `requirement-to-prd` to analyze the collected material and draft the PRD. Do not call a requirement analyst subagent. Identify scope gaps, conflicting rules, assumptions, edge cases, and testable acceptance criteria from the supplied sources.
4. Clarify only decisions that materially affect scope or behavior with the user. Keep unconfirmed assumptions visible; do not present them as facts.
5. Follow `requirement-to-prd` to produce the formal PRD. Cover target users, user stories, key flows, business rules, exceptions, permissions, notifications, success metrics, and acceptance criteria where relevant. Review the draft against the sources and user answers.
6. Publish only when the formal PRD is ready and the user has explicitly authorized publication.

Keep discovery and clarification conversational. Do not generate a premature formal PRD merely because the workbench request asks for one.

## Linked requirement

When the requirement source is a pasted online URL, use the built-in browser to navigate to it and retrieve all readable page content before using `requirement-to-prd`. Preserve its details and structure as source material; do not summarize, paraphrase, or selectively omit content. After reading, close the built-in browser. Do not interact with the page, such as clicking, typing, or executing JavaScript. If the content cannot be read, note the missing source and continue the main task without further browser exploration.
