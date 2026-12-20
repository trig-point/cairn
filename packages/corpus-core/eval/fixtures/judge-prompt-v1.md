# Synthetic relevance judge prompt fixture, v1

## Prompt template

```text
Grade whether the document answers the query (0, 1 or 2).
Reply with JSON: {"reason": "...", "quote": "...", "grade": 0 | 1 | 2}

Query: {{query}}
Document path: {{path}}
Document:
<<<DOCUMENT
{{document}}
DOCUMENT>>>
```
