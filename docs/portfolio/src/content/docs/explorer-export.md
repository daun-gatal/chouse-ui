# Exports

A query result leaves CHouse UI as a file from the [SQL editor](/docs/workspace-editor/). The download button above the result grid opens **Export Data**, which has two modes.

| | **Loaded rows** | **Whole result** |
| --- | --- | --- |
| What you get | The rows already in the grid | Every row the query returns, up to the caps below |
| Where it is made | In your browser, from the rows it holds | On the server, which runs the query again and streams the file |
| Formats | CSV, JSON, or copy to the clipboard | CSV, TSV, JSON Lines |
| Works for | Any result | A `SELECT` only |
| Limit | Your **Max result rows** [preference](/docs/preferences/): the grid holds no more than that | 1,000,000 rows, 500 MB or 10 minutes, whichever comes first |

## Loaded rows

The grid stops at your **Max result rows** preference and says so with *Results capped at N rows*. **Loaded rows** exports exactly what the grid holds, so for a capped result the file is capped too. The dialog shows the row count and an estimated size, and warns above 20 MB, 50 MB and 100 MB, because the file is built in the browser's memory.

## Whole result

Use **Whole result** when the grid was capped, or when you want the file without loading the rows into the page first.

1. Run the `SELECT` in the editor.
2. Open **Export Data**, choose **Whole result** and a format.
3. Press **Download**. A browser with a save-file picker (Chrome, Edge and other Chromium browsers) asks where to save, and writes the file to disk as it arrives. The dialog shows rows and size as they arrive; **Cancel** stops the download and the query.

The server runs the statement again, so the file reflects the data at that moment, not the rows in the grid.

### Limits

A whole-result download stops at the first of:

| Limit | Value |
| --- | --- |
| Rows | 1,000,000 |
| File size | 500 MB |
| Time | 10 minutes |

These are fixed. Nothing in the request can raise them. For a larger extract, narrow the query and download in pieces, or write the result to a table with a [scheduled query](/docs/scheduled-queries/).

You can run two whole-result downloads at once; a third is refused with `429` (`TOO_MANY_EXPORTS`) until one finishes or is cancelled, and the dialog says so. A server also runs at most eight for everyone together (per server process, so more with several replicas).

### When the file is incomplete

The dialog tells you, and keeps the file, because the rows in it are real:

| Message | Meaning |
| --- | --- |
| *The file is incomplete. It holds the first N rows and stops at the 1,000,000-row limit…* | The result was **truncated** at the row or size limit. The file ends cleanly after the last whole row. Narrow the query to get the rest |
| *The file is incomplete. The query failed after N rows: …* | ClickHouse reported an error part-way, or the download passed 10 minutes and was stopped |
| *Nothing was saved. …* | The server refused the statement before the first row: it is not a `SELECT`, or you lack access to a table in it |
| *Download cancelled. Nothing was saved.* | You pressed **Cancel** |

### Browsers without a save-file picker

Firefox and Safari have no save-file picker. There the browser collects the file in memory and saves it when the download finishes, so a download near the size limit needs that much free memory. Use a Chromium browser for large files.

## Formats

| Format | Mode | Details |
| --- | --- | --- |
| CSV | Both | RFC 4180: every value quoted, quotes doubled, `CRLF` line ends, a header line. In a whole-result file `NULL` is an empty unquoted field, so it differs from an empty string |
| JSON | Loaded rows | One JSON array of row objects |
| Clipboard | Loaded rows | The same JSON, copied instead of saved |
| TSV | Whole result | ClickHouse's `TabSeparated` escaping with a header line, so it loads back with `FORMAT TSVWithNames` (apart from the quote described below). `NULL` is `\N` |
| JSON Lines | Whole result | One JSON object per row, one row per line, no header |

In CSV and TSV, a text value or column name that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a single quote (`'`) in front, so a spreadsheet shows it as text instead of running it as a formula. Numbers are left as they are: in a whole-result file that is every value of a numeric column, in loaded rows every value that is a number (a number the server sent as text, such as a negative 64-bit integer on older ClickHouse, gets the quote there). JSON and JSON Lines are not changed.

## Access and audit

- A whole-result download passes the same checks as running the query in the editor: your permissions, the [data access rules](/docs/data-access-rules/) on the exact statement, and the rest of the [security pipeline](/docs/security/). The server accepts it only when ClickHouse itself parsed the statement as a `SELECT`.
- It is recorded in the [audit log](/docs/audit-log/) as a query execution, with the format shown as `export:csv`, `export:tsv` or `export:jsonl`.
- **Loaded rows** makes no request: the rows were already fetched by the query, which is the audit entry for them.
- The browser never talks to ClickHouse directly.

> **Tip:** For recurring extracts, save the query as a [saved query](/docs/workspace-saved-queries/) or automate it with [Scheduled queries](/docs/scheduled-queries/) / the [CLI](/docs/cli/) instead of hand-pulling files.
