# tavily-search — Tavily web search for pi

Adds two tools that the model can call like built-ins, plus a `/tavily` command.

| Tool | Endpoint | Purpose |
|------|----------|---------|
| `web_search` | `POST /search` | Ranked live web results with extracted excerpts, optional generated answer |
| `web_extract` | `POST /extract` | Full readable page content (markdown/text) for 1–20 URLs |

Both appear in the system prompt's *Available tools* section (`promptSnippet`) and add
guideline bullets while active (`promptGuidelines`), so the model reaches for them
instead of guessing at facts it cannot know.

## Setup

1. Get a free key at <https://app.tavily.com> (keys look like `tvly-...`).
2. Provide it either way:
   - `export TAVILY_API_KEY=tvly-...` (takes precedence), or
   - inside pi: `/tavily key tvly-...` → stored in `~/.pi/agent/tavily.json`
3. `/reload` in a running session, or just start pi — the directory
   `~/.pi/agent/extensions/tavily-search/` is auto-discovered.

Verify with `/tavily` (shows key source, endpoint, defaults).

## `/tavily`

```
/tavily                     show status
/tavily key [tvly-...]      store an API key (prompts when omitted)
/tavily key clear           remove the stored key
/tavily set <name> <value>  change a default
/tavily reset               restore built-in defaults
/tavily cache clear         drop cached responses
```

Settable defaults (`/tavily set`):

| Name | Values | Default | Effect |
|------|--------|---------|--------|
| `maxResults` | 1–20 | `5` | results per search when the model does not ask for a count |
| `searchDepth` | `basic` \| `advanced` | `basic` | `advanced` costs more credits, retrieves more per result |
| `topic` | `general` \| `news` \| `finance` | `general` | default search category |
| `includeAnswer` | `true` \| `false` | `true` | ask Tavily for a synthesized answer |
| `extractDepth` | `basic` \| `advanced` | `basic` | default depth for `web_extract` |
| `cacheTtlSeconds` | ≥ 0 | `600` | in-memory response cache; `0` disables it |

## Config file

`~/.pi/agent/tavily.json`:

```json
{
  "apiKey": "tvly-...",
  "baseUrl": "https://api.tavily.com",
  "defaults": {
    "maxResults": 5,
    "searchDepth": "basic",
    "topic": "general",
    "includeAnswer": true,
    "extractDepth": "basic",
    "cacheTtlSeconds": 600
  }
}
```

Environment overrides: `TAVILY_API_KEY`, `TAVILY_BASE_URL` (proxy or self-hosted gateway).

## Tool parameters

`web_search`: `query` (required), `max_results`, `search_depth`, `topic`, `time_range`
(`day|week|month|year`), `include_domains`, `exclude_domains`, `include_answer`,
`include_raw_content`.

`web_extract`: `urls` (1–20, required), `query` (rerank focus), `extract_depth`, `format`
(`markdown|text`).

## Behaviour notes

- **Context safety.** Each page's raw content is clipped to 20KB; the combined tool output
  obeys pi's standard limits (2000 lines / 50KB). When truncation happens the full text is
  written to a temp file and the path is reported to the model, which can then `read` it.
- **Caching.** Identical requests within `cacheTtlSeconds` are served from memory (marked
  `cached` in the TUI) so repeated queries in one session cost no credits.
- **Retries.** 429 and 5xx responses and network failures are retried up to 3 times with
  exponential backoff. `AbortSignal` (Esc in pi) cancels in flight.
- **Errors.** Missing key, 401/403, 429, 432 (plan limit) and 433 (usage limit) produce
  explicit messages instead of raw HTTP noise. A failed tool call throws, so pi marks it as
  an error; partial `web_extract` failures are reported per URL without failing the call.
- **Rendering.** Collapsed rows show a result count plus the top 5 titles with hosts;
  expand a tool row (`ctrl+o` by default) for URLs, publish dates and excerpts.
- **No npm dependencies.** Global `fetch` plus node builtins only.

## Files

- `index.ts` — tool registration, output formatting, TUI renderers, `/tavily` command
- `tavily.ts` — config resolution, HTTP client, cache, error mapping

## Install elsewhere

The repo doubles as a pi package (`package.json` declares `pi.extensions`), so on another
machine:

```
pi install git:github.com/lxk88/pi-tavily-search
```

Or clone it straight into the extensions directory:

```
git clone https://github.com/lxk88/pi-tavily-search.git ~/.pi/agent/extensions/tavily-search
```

See pi's `docs/packages.md` for package sources and scopes.

## License

MIT — see [LICENSE](LICENSE).
