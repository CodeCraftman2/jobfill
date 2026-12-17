# JobFill — Job Application Auto-Fill Extension

**Owner:** Yagya Saini
**Goal:** A free, zero-hosting Chrome extension that reads a list of job links from an Excel/CSV file, opens each link, fills the application form from a `profile.json` instruction set, lets the user review and submit, and writes the result back to the sheet.
**Constraints:** ₹0 cost, free tiers only, smallest possible storage, no server, no database.

---

## Part 1 — Build Prompt

> Copy everything inside the box below into a coding agent to generate the extension.

```text
You are a senior Chrome extension engineer. Build a Chrome extension called "JobFill"
using Manifest V3, plain JavaScript (ES modules), HTML and CSS. No frameworks, no build
step, no backend, no paid services. The finished extension must load directly with
Chrome → Extensions → Developer mode → "Load unpacked".

PURPOSE
The user loads two files:
  1. profile.json — their personal details, standard answers, and matching rules.
  2. jobs.xlsx or jobs.csv — a list of job application links (one per row).
The extension works through the list as a queue: open link → auto-fill the form →
user reviews and clicks Submit themselves → user clicks "Done → Next" → row is marked
Applied → next link opens. At any time the user can export the updated sheet.

HARD RULES
- NEVER click a submit/apply/send button automatically. The human always submits.
- NEVER attempt to solve or bypass CAPTCHAs.
- Never send user data anywhere except the optional Gemini API call, and only when the
  user has entered their own API key and enabled it.
- All storage in chrome.storage.local. No external server or database.
- Bundle SheetJS (xlsx.full.min.js) locally inside /lib — MV3 forbids remote code.
- Keep total extension size under 2 MB.

FILES TO CREATE
manifest.json
background.js          (service worker: queue state machine, tab management)
content/filler.js      (field detection, matching, filling, highlighting)
content/adapters.js    (site-specific handlers: Google Forms, Greenhouse, Lever, Workday, generic)
popup/popup.html, popup.js, popup.css      (queue controls)
dashboard/dashboard.html, dashboard.js, dashboard.css   (file upload, queue table, export, settings)
lib/xlsx.full.min.js   (SheetJS, bundled)
lib/matcher.js         (shared label-normalisation and rule-matching logic)
samples/profile.json, samples/jobs.csv
README.md              (install + usage steps)

MANIFEST
- permissions: storage, tabs, scripting, activeTab, downloads
- host_permissions: <all_urls>
- background service worker: background.js (type: module)
- action popup: popup/popup.html
- options_page: dashboard/dashboard.html

FIELD DETECTION (content/filler.js)
For every visible input, textarea, select, [contenteditable], [role=radio],
[role=checkbox], [role=listbox] and [role=combobox], in the page and in all same-origin
iframes (inject with allFrames: true), build a "field descriptor":
  { element, type, labelText, name, id, placeholder, ariaLabel, options[], required }
labelText is resolved in this order: <label for=id>, wrapping <label>, aria-labelledby,
aria-label, nearest preceding heading/text node within the same form group, placeholder.
Normalise text: lowercase, strip punctuation and "*", collapse whitespace.

MATCHING (lib/matcher.js)
Resolve a value for each field with this priority:
  1. Per-row overrides from the jobs sheet (column name matches field label/keyword).
  2. profile.rules[] — each rule has match[] keywords; a field matches if any keyword
     is contained in its normalised labelText/name/id/placeholder. Longest keyword wins.
  3. Built-in synonym map for profile.personal / education / job keys
     (e.g. "first name" → firstName, "mobile|phone|contact number" → phone,
      "notice|joining|availability|start date" → noticePeriod).
  4. Optional: Gemini free-tier API for unmatched open-ended textareas
     (only if enabled), using profile + job row as context, max 120 words.
  5. Otherwise leave empty and mark as "needs attention".
For select/radio/checkbox fields, pick the option whose text best matches the value
(exact → startsWith → contains → token overlap). Never pick a random option.

FILLING
- Text inputs: use the native value setter (Object.getOwnPropertyDescriptor(
  HTMLInputElement.prototype, 'value').set) then dispatch input, change and blur events
  so React/Angular/Vue forms register the value.
- Selects: set value, dispatch change.
- Radios/checkboxes and ARIA widgets: element.click().
- File inputs labelled resume/CV: rebuild the stored base64 PDF into a File, attach with
  DataTransfer, dispatch change. If the site rejects it, mark "upload manually".
- Skip fields that already have a value unless the user enabled "overwrite".
- Highlight: green outline = filled, amber outline = needs attention.
- Show a small floating panel on the page: "Filled X / Y fields · Z need attention",
  with buttons "Refill", "Mark Applied & Next", "Skip", "Mark Failed".
- Watch the DOM with a debounced MutationObserver so multi-step and SPA forms are
  refilled when new fields appear (max 1 refill per 1.5 s, stop after 20 refills).

QUEUE (background.js)
State stored in chrome.storage.local under key "queue":
  { rows: [...], headers: [...], currentIndex, activeTabId, running }
Row status values: Pending | Opened | Applied | Skipped | Failed.
Actions via chrome.runtime messages: START, PAUSE, NEXT, SKIP, FAIL(reason), REFILL.
On START/NEXT: find next row with status Pending, open its link in a new tab (or reuse
the active queue tab), set status Opened. On tabs.onUpdated status=complete for the
queue tab, inject content scripts and send FILL with the profile + row.
Rows already Applied are never reopened, so the user can stop and resume safely.
The service worker must be stateless between wake-ups: always read state from storage.

DASHBOARD
- Upload profile.json (validate with a simple schema check, show errors clearly).
- Upload resume PDF (max 2 MB, stored as base64).
- Upload jobs.xlsx/.csv (first sheet only; "link" column required, case-insensitive).
- Table view of all rows with status, date applied, notes; editable status.
- Export updated sheet as .xlsx and .csv (SheetJS), filename jobs-updated-YYYY-MM-DD.
- Settings: overwrite existing values (on/off), Gemini key + on/off, open in same tab
  vs new tab.
- "Clear all data" button.

QUALITY
- Clear comments, small functions, no console noise in production (DEBUG flag).
- Graceful failure: any exception in filling must not break the page; log it to the
  row's notes.
- Test pages: write samples/test-form.html containing text, email, tel, select, radio,
  checkbox, textarea, file input and a React-style controlled input, and confirm
  every field fills correctly.

Deliver every file in full, then the README.
```

---

## Part 2 — Architecture Design

### 2.1 High-level view

```
┌───────────────────────────── Chrome (user's machine) ─────────────────────────────┐
│                                                                                     │
│  ┌──────────────┐   upload    ┌──────────────────────┐                              │
│  │  Dashboard   │────────────▶│ chrome.storage.local │◀─────────┐                   │
│  │ (options pg) │◀────────────│  profile · resume ·  │          │ read/write state  │
│  └──────┬───────┘   export    │  queue · settings    │          │                   │
│         │                     └──────────▲───────────┘          │                   │
│         │ START                          │                      │                   │
│  ┌──────▼───────┐   messages   ┌─────────┴────────────┐   inject + FILL   ┌────────┐ │
│  │    Popup     │─────────────▶│  Background service  │──────────────────▶│Content │ │
│  │ (queue ctrl) │◀─────────────│  worker (queue FSM)  │◀──────────────────│scripts │ │
│  └──────────────┘    status    └─────────┬────────────┘  result/NEXT/SKIP │filler +│ │
│                                          │ open link                       │adapters│ │
│                                          ▼                                 └───┬────┘ │
│                                ┌──────────────────┐   fills fields in         │      │
│                                │  Job site tab    │◀──────────────────────────┘      │
│                                │ (user submits)   │                                  │
│                                └──────────────────┘                                  │
└─────────────────────────────────────────────────────────────────────────────────────┘
                      optional, only if enabled ──▶  Gemini API (free tier)
```

### 2.2 Components

| Component | Runs where | Responsibility |
|---|---|---|
| **Dashboard** (`dashboard/`) | Extension page | Upload profile, resume, jobs sheet; view/edit queue table; export; settings |
| **Side panel** (`sidepanel/`) | Opens on toolbar-icon click | Summary KPIs, weekly chart, recent applications, Scan & Fill, Start / Pause / Next / Skip / Fail; "View more" opens the dashboard |
| **Background** (`background.js`) | Service worker | Queue state machine, opens tabs, injects scripts, receives results |
| **Filler** (`content/filler.js`) | Inside job page (all frames) | Detect fields → match values → fill → highlight → floating panel |
| **Adapters** (`content/adapters.js`) | Inside job page | Site-specific quirks (see 2.7) |
| **Matcher** (`lib/matcher.js`) | Shared | Text normalisation, rule + synonym matching, option picking |
| **SheetJS** (`lib/xlsx.full.min.js`) | Dashboard only | Parse .xlsx/.csv, write export |

### 2.3 Folder structure

```
jobfill/
├── manifest.json
├── background.js
├── content/
│   ├── filler.js
│   └── adapters.js
├── lib/
│   ├── matcher.js
│   └── xlsx.full.min.js
├── sidepanel/              (replaces the popup)
│   ├── sidepanel.html
│   ├── sidepanel.js
│   └── sidepanel.css
├── dashboard/
│   ├── dashboard.html
│   ├── dashboard.js
│   └── dashboard.css
├── icons/  (16, 48, 128 px)
├── samples/
│   ├── profile.json
│   ├── jobs.csv
│   └── test-form.html
└── README.md
```

### 2.4 Data formats

#### `profile.json`

```json
{
  "personal": {
    "firstName": "Yagya",
    "lastName": "Saini",
    "fullName": "Yagya Saini",
    "email": "moneyyst399@gmail.com",
    "phone": "",
    "city": "New Delhi",
    "state": "Delhi",
    "country": "India",
    "linkedin": "https://linkedin.com/in/yagya-saini",
    "github": "https://github.com/CodeCraftman2",
    "portfolio": "https://codecraftman2.github.io"
  },
  "education": {
    "degree": "B.Tech",
    "branch": "Computer Science Engineering",
    "college": "ITER, Siksha 'O' Anusandhan University",
    "graduationYear": "2026"
  },
  "job": {
    "experienceYears": "0",
    "fresher": "Yes",
    "currentCTC": "180000",
    "expectedCTC": "300000",
    "noticePeriod": "Immediate",
    "preferredLocation": "Remote / Delhi",
    "willingToRelocate": "Delhi NCR",
    "nightShift": "Yes",
    "workMode": "Remote or On-site (Delhi)"
  },
  "rules": [
    { "match": ["notice period", "joining", "start date", "availability"], "value": "Immediate" },
    { "match": ["expected ctc", "expected salary", "salary expectation"], "value": "300000" },
    { "match": ["current ctc", "current salary"], "value": "180000" },
    { "match": ["night shift", "us shift", "uk shift", "rotational shift"], "value": "Yes" },
    { "match": ["years of experience", "total experience"], "value": "0" },
    { "match": ["how did you hear"], "value": "LinkedIn" }
  ],
  "answers": {
    "aboutMe": "B.Tech CSE (2026) with three internships across full-stack and Android development...",
    "whyThisRole": "I enjoy research and clear communication, and want to grow in B2B lead generation..."
  }
}
```

> **Fill in before use:** phone number. Confirm whether Gurgaon and Noida are acceptable, then update `preferredLocation` / `willingToRelocate`.

#### `jobs.xlsx` / `jobs.csv`

| Column | Required | Written by | Notes |
|---|---|---|---|
| `link` | ✅ | User | Application URL |
| `company` | – | User | Shown in popup |
| `role` | – | User | Shown in popup |
| `status` | – | Extension | Pending / Opened / Applied / Skipped / Failed |
| `applied_on` | – | Extension | ISO date |
| `notes` | – | Extension | Fill summary or failure reason |
| *any other column* | – | User | Per-job override; header is matched like a field label (e.g. `expected_ctc`, `cover_note`) |

#### Storage keys (`chrome.storage.local`, limit 10 MB)

| Key | Contents | Typical size |
|---|---|---|
| `profile` | Parsed profile.json | ~3 KB |
| `resume` | `{ name, type, base64 }` | ~150–700 KB |
| `queue` | `{ headers, rows, currentIndex, activeTabId, running }` | ~20 KB per 200 rows |
| `settings` | `{ overwrite, sameTab, geminiEnabled, geminiKey }` | <1 KB |

### 2.5 Queue state machine

```
                 START
   ┌────────┐ ──────────▶ ┌────────┐   tab loaded    ┌─────────┐
   │ Pending│             │ Opened │ ──────────────▶ │ Filling │
   └────────┘             └────────┘                 └────┬────┘
        ▲                                                 │ fill done
        │ (next row)                                      ▼
        │                                      ┌───────────────────┐
        └──────────── NEXT / SKIP / FAIL ◀─────│ Awaiting user     │
                                               │ (review + submit) │
                                               └───────────────────┘
   Final row states: Applied · Skipped · Failed     PAUSE → stops after current row
```

- Background always re-reads state from storage (service workers sleep after ~30 s idle).
- Rows marked Applied are never reopened, so resuming is safe.

### 2.6 Field matching pipeline

```
field found
   │
   ▼
build descriptor ── label · name · id · placeholder · aria-label · options
   │
   ▼
normalise text (lowercase, strip "*" and punctuation)
   │
   ├─▶ 1. per-row override (sheet column)      ── hit → use
   ├─▶ 2. profile.rules[] (longest keyword)     ── hit → use
   ├─▶ 3. built-in synonym map → profile keys   ── hit → use
   ├─▶ 4. Gemini (textarea only, if enabled)    ── hit → use
   └─▶ 5. none → amber highlight "needs attention"
   │
   ▼
type-specific fill (text / select / radio / checkbox / file / ARIA widget)
   │
   ▼
dispatch input + change + blur  →  green highlight
```

### 2.7 Site adapters

| Site | Quirk | Handling |
|---|---|---|
| **Google Forms** | Questions are `div[role=listitem]`; radios/checkboxes are `div[role=radio]`; dropdowns are `div[role=listbox]` | Read question title from the item heading; click matching option; open listbox then click option |
| **Greenhouse** | Often embedded in an iframe on company sites | Inject with `allFrames: true`; standard inputs inside |
| **Lever** | Standard inputs; resume upload auto-parses and may overwrite fields | Upload resume **first**, wait 2 s, then fill the rest |
| **Workday** | Multi-step, React-controlled, custom dropdowns, `data-automation-id` attributes | Use automation-id map; MutationObserver refill on each step |
| **LinkedIn Easy Apply** | Modal opens after a click, multi-step, sometimes inside `#interop-outlet`'s shadow root; labels doubled for screen readers | Wait for the dialog, fill only inside it, observe the shadow root for new steps, de-duplicate labels; user clicks Next/Submit (ToS-safe) |
| **Naukri** | Screening questions in a chat drawer; one reused input per question | Label = latest bot message; refill the reused box after each Save; user clicks Apply/Save |
| **Unstop** | Angular forms, labels in field wrappers | Read wrapper label; skip header search |
| **Generic** | Anything else | Default pipeline |

### 2.8 Messaging contract

| From → To | Message | Payload |
|---|---|---|
| Popup/Dashboard → Background | `START`, `PAUSE` | – |
| Content/Popup → Background | `NEXT` | `{ notes }` → marks Applied |
| Content/Popup → Background | `SKIP`, `FAIL` | `{ reason }` |
| Background → Content | `FILL` | `{ profile, row, settings, resume }` |
| Content → Background | `FILL_RESULT` | `{ filled, total, needsAttention[] }` |
| Popup → Content | `REFILL` | – |

### 2.9 Free-tier and storage budget

| Item | Service | Cost |
|---|---|---|
| Hosting | None (runs in Chrome) | ₹0 |
| Database | `chrome.storage.local` | ₹0 |
| Excel parsing | SheetJS Community Edition (bundled, ~900 KB) | ₹0 |
| AI answers (optional) | Gemini API free tier, own key | ₹0 |
| **Total extension size** | | **< 2 MB** |

*Smallest option:* use CSV only and drop SheetJS (extension shrinks to ~100 KB).

### 2.10 Security and safety rules

- Human always clicks Submit; extension never clicks submit/apply buttons.
- CAPTCHAs are never touched.
- Data never leaves the machine except the optional, user-enabled Gemini call.
- Gemini key stored only in `chrome.storage.local`; never logged.
- Applying only via fill-then-manual-submit keeps LinkedIn and Naukri accounts safe.

### 2.11 Known limitations

- Unusual custom widgets may not match → flagged amber for manual fill.
- Some sites block programmatic file uploads → "upload manually" note.
- Sites requiring login need you to be signed in first in the same Chrome profile.
- Very open-ended questions are only auto-answered if Gemini is enabled.

### 2.12 Test plan

1. `samples/test-form.html`: all field types, including a React-style controlled input → 100% filled.
2. A real Google Form you create yourself (text, radio, dropdown, checkbox).
3. One public Greenhouse posting and one Lever posting → fill only, don't submit.
4. Queue test: 5-row CSV → Start, Next, Skip, Fail, Pause, resume → export shows correct statuses.
5. Service worker restart: go to `chrome://extensions`, stop the worker mid-queue, click Next → queue continues correctly.

### 2.13 Build milestones

| # | Milestone | Done when |
|---|---|---|
| 1 | Manifest, dashboard upload, storage | Profile + sheet load and show in table |
| 2 | Generic filler + matcher | test-form.html fills fully |
| 3 | Queue state machine + popup | 5-row queue runs end to end |
| 4 | Export xlsx/csv | Updated sheet downloads correctly |
| 5 | Resume upload + adapters (Google Forms, Greenhouse, Lever) | Real forms fill |
| 6 | Workday + optional Gemini | Multi-step form refills each step |
| 7 | README + polish | Installs in under 5 minutes |
