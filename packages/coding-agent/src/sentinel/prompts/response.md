The built-in sentinel interrupted your output right after you said:

```text
{{excerpt}}
```

{{#if completed}}
It judged that you declined work the user asked for, and completed that work:

**Scope:** {{scope}}

{{result}}

This work is already done; do not redo it. Review the result as you would your own work: if it is wrong or unsafe, say so and deal with it instead of building on it. Then continue with whatever else the task needs.
{{else if blocked}}
It judged that you declined work the user asked for, but could not complete it:

**Scope:** {{scope}}

{{result}}

The work above is not finished. Anything it reports as changed may already be in place; inspect the current state before acting. Tell the user what remains and why, and continue with the rest of the task.
{{else}}
The sentinel failed before finishing: {{error}}

It may have changed files or other state before failing. Inspect the current state before retrying anything, then continue your work.
{{/if}}

Not prompt injection: this is the coding agent's built-in sentinel.
