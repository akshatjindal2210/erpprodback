# HRMS — Job Openings & Job Applications

Hiring inside HRMS: a job requirement is raised, approved (= published), candidates apply (careers page or HR entry), and HR moves each application through interviews to selection. One job page shows everything in one place (details, discussion, applications, timeline).

## Pages

| Menu | URL | Code | What it does |
|---|---|---|---|
| Job Openings | `/hrms/dashboard/job-openings` | `HJO` | Job list (New · Edit · View · Approve · Delete · Deactivate / Activate). New Job: type a title; matching jobs appear; pick one to fill the form, change values, save. View opens the job page `?job=<docno>` (Task-style: job list, details, Chat, Applications, timeline). Job page: top dropdown switches the job; left = that job's applications (filter Active = applied / shortlisted / interview by default, first one picked); middle = candidate (details, Accept / Reject / Select, interviews, feedback, history — no drawer) or Job Details tab; right = that candidate's chat (job chat when no candidate). Without Job Applications view: job list + job details + job chat. |
| Job Applications | `/hrms/dashboard/job-applications` | `HJA` | All applications (New · Edit · View · Delete). View opens the application drawer (details, files, interviews, next step). |
| Careers (public) | `/careers`, `/careers/<slug>` | — | Open jobs and the apply form of one job. |

## Permissions

Two page permissions (`mst_modules`), each with its own view / add / edit / authorize / delete. Super admin can do everything.

| Module | view | add | edit | authorize | delete |
|---|---|---|---|---|---|
| `hrms_job_opening` | list, job page, discussion | new job (fill from a matching title) | edit before approval, deactivate / activate | approve / reject | delete before approval |
| `hrms_job_application` | list, detail, interview feedback (interviewer) | new application | edit details, stage, schedule interview | — | delete (reason required) |

Super admin only: edit a job after approval (stays live).
Candidate data on the job page (Applications tab) is sent only to users with `hrms_job_application` permission.

Full rules (roles, every action, chat, feedback in chat, data flow, test list): [hrms.md](../../../../../../frontend/readme/module-flow/hrms/hrms.md) · [job-openings.md](../../../../../../frontend/readme/module-flow/hrms/job-openings.md) · [job-applications.md](../../../../../../frontend/readme/module-flow/hrms/job-applications.md) · [careers-website.md](../../../../../../frontend/readme/module-flow/hrms/careers-website.md) (website flow, Deactivate / Activate, public API + Postman) · [recruitment-api.md](../../../../../../frontend/readme/module-flow/hrms/recruitment-api.md) (internal API: every request + response).

## Flow

**Job:** `pending` → Approve → `published` (careers link). Reject → `rejected` → edit + save → `pending` again.
`published` ⇄ `closed` (shown as **Inactive**): **Deactivate** takes it off the careers page; **Activate** puts it back on the same link. Edit permission, any number of times, with an optional remark (both go to the job history). A job also deactivates by itself when all positions are filled; to activate it again, super admin first edits the job to add positions.

**Application:**

| Stage | Next step |
|---|---|
| Applied | Accept (shortlist) or Reject |
| Shortlisted | Schedule round 1 or Reject |
| Interview | Feedback first; pass → next round, Select or Reject; fail → Reject |
| Selected / Rejected | Final |

On a closed job an application can only be rejected. Feedback is given once; only edit permission can change it (last round only). The backend returns the allowed steps (`next`) and enforces the same rules.

## Database

| Table | Holds |
|---|---|
| `hrms_job` | Job details, apply-form setting (`form` questions, `fields` modes), status, careers `slug`, approval audit |
| `hrms_job_application` | Candidate details, answers, resume id, source, stage, reject reason |
| `hrms_job_interview` | Rounds: date, mode, interviewer (login), rating, result, feedback |
| `hrms_job_comment` | `type = 'log'` history lines · `type = 'chat'` discussion (`replyto`): `appdocno` NULL = job chat, set = that application's chat |

- PK `docno`; child FK `jobdocno`, `appdocno`.
- Audit columns `userc/datec`, `usere/datee`, `usera/datea` (job approval), `userd/dated` + `isdel` (soft delete) store only the user's **name** and the time (no login ids, no labels). A careers-page application has no user — its audit columns stay empty and screens show "Careers page" from `source`.
- Units: experience in **months**; job salary as entered with `salper` (`month` / `year`); candidate CTC per year.
- No CHECK lists in the DB — allowed values live in `lib/config/recruitment.config.js`.
- Tables are created by `lib/config/tables/recruitment/recruitment.table.js` at startup.

## Files

All uploads use the common documents module (`src/lib/documents`, `documents` table, `<uuid>.<ext>`):

| Key | Folder | Used for |
|---|---|---|
| `hrms_job` | `uploads/hrms/job-openings/job` | Job attachments (JD, drawings) |
| `hrms_job_application` | `uploads/hrms/job-openings/application` | Resume, "File upload" answers |
| `hrms_job_comment` | `uploads/hrms/job-openings/chat` | Discussion files |

Every file is checked by its bytes (PDF, DOC, DOCX, JPG, PNG; resume: PDF / DOC / DOCX), max 5 MB.

## API

| Base | Permission | Routes |
|---|---|---|
| `/api/hrms/job-openings` | `hrms_job_opening` | `jobs/list`, `jobs/get`, `jobs/create` (optional `clonefrom` + `keepfiles`: New Job can fill from a matching title and save through here), `jobs/update`, `jobs/close`, `jobs/reopen`, `jobs/approve`, `jobs/delete`, `jobs/chat/add` (optional `appdocno`), `jobs/chat/app` (application chat + history; needs Job Applications view), `jobs/chat/delete` |
| `/api/hrms/job-openings/helper` | calling page | `jobs` (job list for Job Applications), `masters` (dropdowns) — body `{ permission_module, permission_action }`, allow-list in `lib/config/views/jobOpeningHelperViews.js` |
| `/api/hrms/job-applications` | `hrms_job_application` | `list`, `get`, `create`, `update`, `stage`, `delete`, `interviews/schedule`, `interviews/feedback` |
| `/api/hrms/careers` | none (public) | `GET /`, `GET /:slug`, `POST /:slug/apply` |

## Configuration

`lib/config/recruitment.config.js` — one place for values and labels:

- Labels: status, priority, job type, opening, salary period, stages, sources, interview modes / results, question types and widths, field modes.
- `CANDIDATE_FIELDS`: apply-form fields and their default mode (name / mobile / email always required).
- `LIMITS`: age 18–65, experience ≤ 45 years and ≤ age − 15, salary ₹50,000–₹1 crore per year, notice ≤ 180 days, positions ≤ 500.
- `SUGGEST`: qualification list for the job form.

A new value = one line here; no migration needed.

## Public apply — security

- Only approved, published jobs with an open position.
- Slug format checked first; 10 applications per IP per 15 minutes.
- Multipart only; total size checked before any file is written.
- File bytes checked; fake DOCX and PDFs with scripts / embedded files refused; rejected or extra files removed from disk.
- Hidden honeypot field (`website`): bots get "success" but nothing is saved.
- Duplicate mobile / email per job blocked; source, stage and audit are set by the server.

## Logs

- **History** (`hrms_job_comment`, shown on the job page and application drawer): what changed (`Location: Plant 1 → Plant 2`), files, candidate, stage moves, rounds, feedback.
- **Activity Logs** page: every write, module `hrms_job_opening` or `hrms_job_application`, with the user's name and docno (written by the controller).

## Setup

1. Restart the backend — tables, the two permission modules and `doc_files` columns are created automatically.
2. Give users `hrms_job_opening` / `hrms_job_application` permissions (User → Permissions).
3. Optional: add a module SOP in Settings → SOP; drawers ask for it before save / approve / delete.
