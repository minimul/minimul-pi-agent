# Agent Instructions

## Tool use and context efficiency

- Use codemode when batching or filtering tool results reduces model
  round trips or unnecessary output. Use direct tools when simpler.
- Read applicable project instructions without filtering their contents.
- When evaluating code behavior, inspect complete relevant functions
  and surrounding context, not only matching lines.
- Include file paths and line numbers with extracted code.
- Always report command failures, output truncation, and omitted-result
  counts. Never present partial results as exhaustive.
- Keep full logs available and report their paths when returning summaries.
- Batch independent reads freely. Execute dependent edits sequentially,
  checking each result before proceeding.
- Always ask the user for explicit confirmation before calling any
  SerpApi tool (`mcp__serpapi__*` or SerpApi HTTP endpoints) unless the
  user explicitly requested using SerpApi in the current message. State
  the planned queries and approximate number of requests before running.

## Code

- Follow YAGNI principles. Write the smallest code that does what was asked.
- Do not add input validation, configuration options, or error handling the prompt did not ask for.
- Never add code comments.

## Markdown Tables

When writing Markdown tables (in docs, plans, or reports), always use **column-aligned GFM pipe tables**:
- Include leading and trailing `|` pipes on every row.
- Pad cells and header separator dashes (`---` / `---:`) so all vertical `|` dividers line up cleanly across every row in plain text.
- Right-align numeric columns (`---:`) and left-align text columns (`---`).
- Do not use unaligned pipe tables, bare Pandoc `+---+---+` grid tables, or fenced ASCII/Unicode box-drawing tables unless explicitly requested.
