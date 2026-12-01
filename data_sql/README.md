# data_sql: SQL & PostgreSQL interview prep

A static web app plus a question bank stored as JSON. Open `index.html` through any static server
(or GitHub Pages) and work through questions from relational basics up to Shopify-style
SQL pair-programming problems (date spines, rolling averages, cohorts, funnels).

SQL questions run against a **real Postgres database in your browser** ([PGlite](https://pglite.dev),
Postgres compiled to WebAssembly). Your query is compared with the reference solution's output.

## Run it locally

```bash
cd data_sql
python3 -m http.server 8000
# open http://localhost:8000
```

Opening `index.html` straight from disk (`file://`) won't work: browsers block `fetch` of the JSON files there.

The first load builds the practice dataset (about 5 seconds), then keeps it in IndexedDB so later
visits are instant. Every query runs inside a transaction that is rolled back, so you can't break
the data. "Reload dataset" in the sidebar rebuilds it anyway.

## Features

- **Main set vs Extra**: 59 questions tagged `main` (what the interview most likely tests) and the rest `extra`.
  A toggle in the sidebar switches between "Main" and "Main + Extra"; progress follows the toggle.
- A **3-day plan** on the home page (defined in `manifest.json`), with progress per day
- 13 sections, ~150 questions: theory, multiple choice, short answer (self-graded) and SQL exercises
- In-browser Postgres with **Run** (`Ctrl/⌘+Enter`) and **Check answer** (`Ctrl/⌘+Shift+Enter`)
- Progressive hints, reference solutions with explanations, "show expected output"
- Lesson notes at the top of each section
- Two **timed mock interviews** (35 minutes, 4 building questions each)
- Light and dark themes (follows your system setting; toggle with the ☾/☀ button)
- Progress, notes, saved queries and stars stored in `localStorage`; reset per question (↺ on the card), per section, or everything
- Filters (difficulty, type, hide completed, starred) and search
- **Schema side panel** next to the questions (on screens 1200px+): mini diagram, tables with columns, keys, notes and row counts; click a name to insert it into the editor. Toggle with **Columns**.
- **Diagram** pop-up (and a full `#schema` page) with PK/FK join lines, plus a free-form SQL scratchpad

## Layout

```
data_sql/
  index.html, app.js, app.css     the app (no build step)
  data/
    manifest.json                 lists datasets and section files (in display order)
    datasets/practice_store.sql   Shopify-style practice data + clean_orders view
    sections/NN-<id>.json         one file per section
```

## Data format

### manifest.json

```json
{
  "title": "SQL & PostgreSQL interview prep",
  "description": "Shown on the home page.",
  "version": 1,
  "datasets": {
    "store": {
      "name": "Practice store",
      "file": "datasets/practice_store.sql",
      "version": 1,
      "description": "..."
    }
  },
  "sections": ["sections/01-foundations.json", "..."],
  "plan": {                                  // optional study plan shown on the home page
    "title": "3-day plan (Main set)",
    "description": "...",
    "days": [
      { "title": "Day 1: ...", "note": "...", "sections": ["foundations", "joins"] }
    ]
  }
}
```

A plan day counts the **main** questions of the sections it lists.

A dataset can also define `"diagram": {"tables": [...]}` for the Schema page. Each table has `name`, `x`, `y`
(SVG position; boxes are 240 wide), optional `grain` and `view: true`, and `columns` of
`{name, type, key: "pk"|"fk", ref: "table.column", note}`. Join lines are drawn from every column with a `ref`.

Every dataset script is executed once and cached in the browser. **Bump a dataset's `version`
whenever you edit its SQL file** so browsers rebuild it. Dataset scripts should be re-runnable
(start with `DROP ... IF EXISTS`) and use table names that don't clash with other datasets.

### Section file

```json
{
  "id": "dates",                         // unique, used in URLs (#s/dates)
  "title": "7. Dates, date spines and rolling averages",
  "level": "Interview",                  // sidebar group label
  "summary": "One line shown under the title.",
  "lesson": "Markdown notes shown above the questions (optional).",
  "mode": "mock",                        // optional: shows a countdown timer
  "timeLimitMin": 35,                    // optional, with mode = mock
  "questions": [ ... ]
}
```

### Question fields

Common to all types:

| field | required | notes |
|---|---|---|
| `id` | yes | unique across all files; progress is stored by id, so don't rename it |
| `type` | yes | `mcq`, `multi`, `short` or `sql` |
| `difficulty` | yes | `easy`, `medium` or `hard` |
| `track` | no | `main` (default when missing) or `extra`. Main = must-do; Extra = only shown with "Main + Extra" |
| `tags` | no | array of strings; searchable, first 3 shown |
| `prompt` | yes | Markdown |
| `explanation` | no | Markdown, shown after checking / revealing |

**`mcq`** (one correct answer) and **`multi`** (several correct answers):

```json
{ "id": "f-04", "type": "mcq", "difficulty": "medium",
  "prompt": "What does `SELECT NULL = NULL;` return?",
  "choices": ["true", "false", "NULL", "An error"],
  "answer": 2,
  "explanation": "Comparing anything to NULL gives NULL..." }
```

For `multi`, `answer` is an array of indexes: `"answer": [0, 2]`. Choices are Markdown.

**`short`** (write your answer, reveal the model answer, grade yourself):

```json
{ "id": "a-16", "type": "short", "difficulty": "medium",
  "prompt": "The interviewer asks \"what's our revenue?\" What do you clarify?",
  "answer": "- Gross or net?\n- Which statuses count?\n..." }
```

**`sql`** (run against a dataset, auto-checked):

```json
{ "id": "d-06", "type": "sql", "difficulty": "hard", "dataset": "store",
  "prompt": "Daily order count for shop 19 for every day in March 2026...",
  "hints": ["Start FROM the spine...", "Put the shop filter in ON."],
  "solution": "WITH days AS (...) SELECT ...;",
  "check": "ordered",
  "starter": "-- optional text pre-filled in the editor",
  "setup": "-- optional SQL run before both the user's query and the solution",
  "explanation": "Why the solution works and what to say out loud." }
```

`check` decides how the user's result is compared with the solution's result:

| check | passes when |
|---|---|
| `unordered` (default) | same rows in any order |
| `ordered` | same rows in the same order |
| `columns` | same column names and row count (for "look at the table" questions) |
| `manual` | no Check button; user compares with the solution |

Comparison details: values are compared by position, or by column name when the user returns the
same columns in a different order. Numbers match within 0.05 (so `12.5` and `12.47` both pass),
NULLs must match, dates are compared as `YYYY-MM-DD[ HH:MM:SS]` (UTC). Column *names* don't need
to match, except in `columns` mode.

## Adding questions

1. Add an object to a section's `questions` array (or create a new section file and list it in `manifest.json`).
2. For SQL questions, run the solution against the dataset once to make sure it works and returns rows.
3. Reload the page. That's it: no build step.
