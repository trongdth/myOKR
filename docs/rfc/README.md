# Design notes (RFCs)

An RFC ("Request for Comments") is a short, plain-English design note written before we build a
feature. It is written for people, not machines: short sentences, everyday words, and at least one
diagram.

## Lifecycle

```mermaid
flowchart LR
  Idea["Idea<br/>early sketch"] --> Draft["Draft<br/>open for debate"]
  Draft --> Approved["Approved<br/>ready to build"]
  Approved --> Built["Built<br/>moved into main docs"]
  Draft --> Dropped["Dropped<br/>decided against"]
```

When a feature is built, its design moves into the permanent docs (`docs/modules/`, `docs/API.md`,
`docs/SCHEMA.md`, `docs/UI.md`) and the RFC status is marked **Built**.

## Naming

Files are numbered in order: `NNNN-short-name.md` (for example `0004-ai-agents-workspace.md`).

## Template

Every RFC should stay short and answer seven questions:

1. **Status & goal** — Current status and what this adds in two sentences.
2. **Why** — The problem people hit today.
3. **How it works** — Plain-English flow, screen sketch or Mermaid diagram, and module boundaries.
4. **Data** — New tables or columns (each module owns its own `<module>_*` tables).
5. **Safety** — Permissions, `404` hiding, budgets, loop limits, and abuse cases.
6. **Open questions** — Choices to settle before writing code.
7. **Build steps** — Small steps that map cleanly to commits.
