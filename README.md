# JobFill

A free, zero-hosting Chrome extension (Manifest V3) that fills job application forms from your profile. It works two ways:

1. **Autofill on open** (like a password manager): the moment you land on a job application on any site, JobFill fills what it can from your profile and learned answers — no sheet needed. It stays silent on pages that aren't applications, and you always click Submit. Toggle it in **Settings → "Autofill job forms the moment I open them"**.
2. **Sheet queue**: load a CSV/Excel sheet of job links, and JobFill opens each one, fills it, waits for you to review and Submit, then records the result back in the sheet.

- No server, no database, no build step, no paid services.
- It never clicks Submit/Apply and never touches CAPTCHAs.
- Your data stays in `chrome.storage.local`. The only outside call is the optional Gemini one, and only if you turn it on with your own key.

Design details: [`../jobfill-architecture.md`](../jobfill-architecture.md).

## Layout

```
jobfill/
├── extension/     the extension itself: load THIS folder in Chrome (~0.9 MB)
├── tests/         unit + jsdom tests (npm test) and real-Chrome e2e (npm run e2e)
└── scripts/       icon generator, local sample server
```

## Install (under 5 minutes)

1. Open `chrome://extensions`, switch on **Developer mode**.
2. **Load unpacked** → choose the `jobfill/extension` folder.
3. Pin the JobFill icon. Click it → **Open dashboard** (or right-click → Options).

## Use

1. **Profile**: click **Edit my details** in the dashboard to fill in your name, contact details, skills, work history and education in a form (no JSON needed) — it validates and saves as you go, and **Download .json** exports it. You can also **Import JSON** from an existing `extension/samples/profile.json`. Add your phone number.
2. **Resumes** (optional): upload one or more PDFs (max 2 MB each), e.g. `Sales_Resume.pdf` and `Yagya_Saini_Resume.pdf` — the file picker takes several at once, and you can add more any time. They appear under **Your resumes**; pick one as the default. Then build **Categories**: each category has a name (e.g. *Technical / IT*, *Sales & Business Development*, *BPO / Customer Support*, *Design*), a resume, and a list of job titles. When a job's title matches a category, that resume is attached; the first matching category wins, so order them most-specific first. **Load default categories** fills in seven ready-made categories (Technical, Sales, BPO, Design, Operations, Marketing, Data) each pre-filled with common titles — edit the titles and resumes to fit you, or **+ Add category** for your own.
3. **Jobs**: upload a `.csv` or `.xlsx` (first sheet). JobFill reads it in one of two ways, automatically:
   - **Clean table** — a named link column (`link`, `job link`, `apply link` or `url`, any case, quotes ignored). The header row is found automatically even if there is a title block above it, and if the link cells say "Open job page" the real URL is read from the cell's hyperlink. Sheet statuses like "Applied" or "Task submitted" are never reopened; other labels ("To apply", "Stretch") become Pending and are kept in an `orig_status` column. Tracker columns such as Location, Shift, Pay and Work mode are not used as form answers. Optional: `company`, `role`. A `role` (or `title` / `position` / `category`) column drives resume mapping; a `resume` column forces a specific resume for that row. Any other column is a per-job override, e.g. a column `expected_ctc` fills fields labelled "Expected CTC" for that row only.
   - **Messy aggregator sheet** — no named link column, but the apply cells are real hyperlinks (text like "Apply Here" / "Apply Now"). JobFill then **scans every job hyperlink in the sheet**, even across several tables sitting side by side, reads each job's title from the best text column to its left, derives a company name from the link's host, keeps any "View JD" link, and **drops duplicate links** (one shared referral form used for many roles becomes a single row). Links with no job title beside them ("view all" / "apply to all") are skipped. The load note tells you how many tables were scanned and how many duplicates/no-title links were dropped.
4. **Start**. Each job opens in a tab and is filled. Green outline = filled, amber = needs attention. A panel at the bottom-right shows counts and has **Refill / Mark Applied & Next / Skip / Mark Failed**.
5. Review, click the site's own Submit, then **Mark Applied & Next**.
6. **Export .xlsx / .csv** any time (`jobs-updated-YYYY-MM-DD`). Re-upload an exported sheet to resume: Applied rows are never reopened.

Click the JobFill toolbar icon to open the **side panel**: a store-style summary (applied today and this week, a 7-day chart, success rate, recent applications, saved answers and conflicts) with Scan & Fill and the queue controls (Start / Pause / Applied → Next / Skip / Fail). **View more** opens the full dashboard, laid out like a shop admin: sidebar sections, KPI cards, the weekly chart and the jobs table with status pills. Both follow your system light/dark theme.

### What the profile can carry

`personal` (name, preferred name, email, phone, headline, city/state/country, nationality, links), `education`, `job` (experience, current title/company, CTC, notice period, shifts, work mode, skills, work authorization, sponsorship), `experience[]` (work history, most recent first: feeds "previous/most recent company and title"), `rules[]`, `answers` and an optional informational `preferences` block. See `extension/samples/profile.json`.

### Learning your answers (like a password manager)

When you type or pick an answer in a field JobFill left empty (or correct one it filled), the panel asks **"Remember for next time?"** with Save / Not now. Saved answers are used for the same or a very similar question on any site, ahead of your profile rules (a row override from the sheet still wins). Matching ignores filler words, so "Desired salary per month" matches "What is your desired salary per month?", but not "per year".

- Nothing is saved until you click Save (or turn on "Save them without asking" in Settings).
- Fields that look like passwords, OTPs, cards, bank/account numbers, Aadhaar/PAN/passport are never offered.
- Edit or delete anything in the dashboard's **Saved answers** table. Stored only in this browser.

### Memory page and conflicts

Open **Memory** from the side panel, the dashboard sidebar (or the dashboard's Saved answers card) to see every answer you saved, grouped by browser session, one line per question: new, already saved, updated (with the old answer), kept, or edited by hand. Search across sessions, download a session as CSV, or delete a session's log (your saved answers stay).

If you save a **different** answer to a question JobFill already knows, it does not overwrite it. The panel on the page shows both answers with **Keep saved** / **Use new**, and the Memory page lists every open conflict (you can also type a third answer there). The toolbar icon shows how many are waiting.
- Works for text boxes, text areas, dropdowns and radio buttons. Custom widgets (for example Google Forms dropdowns) are not captured.

### When a form asks something JobFill cannot answer (snapshot and plan)

JobFill fills everything it can locally first. It never leaves a value the page's own validation rejects (for example `0` in a number box with `min=1`), and numbers match option ranges properly (`0` years picks "Fresher" or "Less than 1 year", never "10+ years"). Anything still unresolved stays amber. With **"Let Gemini suggest answers..."** turned on (needs your Gemini key), it then sends Gemini a compact text snapshot of just those fields (label, type, options, constraints, why the last attempt failed) plus your profile and the job title, in one call per page. Gemini's answers are applied only if they are real options on the form, pass the form's validation, and are backed by your profile (it is told to leave out anything it cannot support). They are outlined **blue** and listed in the row's notes. You still review everything before Submit.

### How the resume is chosen

1. The row's `resume` column (matches a resume label or file name)
2. Mapping rules, top to bottom: the first rule whose keyword appears in the role wins (if no role column, the words in the link are used)
3. **Similar meaning** (setting on by default, fully offline): the job's kind of work (sales, support, recruiting, operations, marketing, research, tech) is compared with what each resume's name and rules cover; used only when exactly one resume fits best, e.g. "Revenue Associate" follows the sales resume
4. Optional **Gemini**: if nothing above decided and you enabled it, Gemini picks from your resume names (the choice is cached per job title)
5. The default resume (or the only resume you have)
6. Otherwise no file is attached and the resume field is flagged "upload manually"

The queue table shows which resume each job will get, and the choice is written to the row's notes, e.g. `Resume: Sales_Resume (rule "sales")`. Only the chosen PDF is ever attached, and only to a field labelled resume/CV.

See `extension/samples/jobs-example.csv` for a sheet in this format.

### How a value is chosen (first hit wins)

1. Per-row column from the sheet
2. `profile.rules[]`: longest matching keyword
3. Built-in synonyms for `personal` / `education` / `job` / `answers`
4. Gemini, for unmatched open-ended textareas only, if enabled (≤120 words)
5. Otherwise left empty and marked amber

Selects/radios/checkboxes pick the closest option (exact → starts-with → contains → word overlap), never a random one. Consent checkboxes ("I agree…") are left for you.

### Sites

Generic forms, Google Forms (question headings, ARIA radios/listboxes), Greenhouse (iframes), Lever (resume uploaded first, then a 2 s wait), Workday (automation-id labels; refills as steps change), plus three Indian/professional job boards. On all three JobFill only fills: you click Apply, Next and Submit yourself, which keeps your accounts safe.

- **LinkedIn Easy Apply**: JobFill waits quietly on LinkedIn until you click **Easy Apply**, then fills only inside that dialog (including when LinkedIn draws it inside a shadow root), and fills each new step as you click Next. The search bars are never touched.
- **Naukri**: after you click **Apply**, Naukri asks its screening questions in a chat drawer. JobFill reads each question, types the answer into the box (or picks the matching Yes/No chip), and waits for you to click **Save**; the next question is then filled the same way. Header search boxes are skipped.
- **Unstop**: recognised as a job site, so autofill runs on open; labels are read from Unstop's field wrappers. Unstop's chip-style choices (for example gender) are not form controls and stay for you.

These site adapters were written from the sites' known page structure; LinkedIn and Naukri change their markup often, so if a field stays amber there, the adapter's selectors in `extension/content/adapters.js` are the place to look.

## Settings

Overwrite existing values · reuse the same tab · Gemini on/off + key + model. **Test API key** asks Gemini one sample form question with the key and model as typed (saved or not) and shows the answer, or why it failed: invalid key, unknown model, or quota. **Clear all data** wipes everything.

## Testing

```
npm install
npm test                  # matcher, schema, sheet helpers (incl. multi-table scan), resume mapping, filler in jsdom, LinkedIn/Naukri/Unstop adapters
node tests/manual-real-files.mjs   # optional: parse real workbooks placed in the repo root
npm run e2e:install       # once: downloads Chrome for Testing into .cache/ (~200 MB, gitignored)
npm run e2e               # 11 steps (stop `npm run serve` first: both use port 8765) in real Chrome with the extension loaded
```

The e2e run covers: dashboard uploads and validation, filling `samples/test-form.html` (including a React-style controlled input, a revealed-later step and a real resume attach), the 5-row queue with Next / Skip / Fail / Pause / resume, a **service-worker restart mid-queue**, and export.

Manual checks the automation can't do (see test plan §2.12): a Google Form you create, one public Greenhouse and one Lever posting (fill only, don't submit). Serve the test form yourself with `npm run serve` → http://localhost:8765/test-form.html.

## Known limits

Unusual custom widgets are flagged amber. Some sites block programmatic file uploads (flagged "upload manually"). Sites needing login need you signed in in the same Chrome profile. Chrome stable no longer honours `--load-extension`, which is why the e2e uses Chrome for Testing.
