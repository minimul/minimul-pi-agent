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
