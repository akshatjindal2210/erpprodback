/** Recruitment values + labels: the DB has no CHECK lists; the service validates and the API sends the labels. */
export const RECRUITMENT_LABELS = Object.freeze({
  /** pending → published (on approve) / rejected (edit + save → pending). published ⇄ closed (Close / Reopen). */
  status: { pending: "Pending", published: "Published", rejected: "Rejected", closed: "Closed" },
  priority: { low: "Low", medium: "Medium", high: "High", urgent: "Urgent" },
  jobtype: { full_time: "Full-time", part_time: "Part-time", contract: "Contract", internship: "Internship" },
  opening: { new: "New", replacement: "Replacement", additional: "Additional", temporary: "Temporary" },
  /** Salary per month or per year, stored as entered. */
  salper: { month: "Monthly", year: "Yearly" },
  fieldmode: { required: "Required", optional: "Optional", hidden: "Hidden" },
  /** 2-column grid on the apply form. */
  fieldwidth: { half: "Half", full: "Full" },
  fieldtype: { text: "Text", textarea: "Long text", number: "Number", date: "Date", select: "Dropdown", file: "File upload" },

  /** applied → shortlisted → interview round(s) → selected; reject from any open stage. */
  stage: { applied: "Applied", shortlisted: "Shortlisted", interview: "Interview", selected: "Selected", rejected: "Rejected" },
  source: { public: "Careers page", hr: "HR", reference: "Reference" },
  gender: { male: "Male", female: "Female", other: "Other" },
  mode: { online: "Online", offline: "Offline", phone: "Phone" },
  result: { pass: "Pass", fail: "Fail" },
});

const L = RECRUITMENT_LABELS;

export const RECRUITMENT = Object.freeze({
  PRIORITIES: Object.keys(L.priority),
  EMPLOYMENT_TYPES: Object.keys(L.jobtype),
  OPENING_TYPES: Object.keys(L.opening),
  SALARY_PERIODS: Object.keys(L.salper),
  FORM_FIELD_TYPES: Object.keys(L.fieldtype),
  FIELD_MODES: Object.keys(L.fieldmode),

  /** In form order. `mode` = default for a new job; `locked` = always required (used for duplicate checks). */
  CANDIDATE_FIELDS: Object.freeze([
    { key: "name", label: "Full name", locked: true },
    { key: "mobile", label: "Mobile", locked: true },
    { key: "email", label: "Email", locked: true },
    { key: "dob", label: "Date of birth", locked: true },
    { key: "gender", label: "Gender", mode: "required" },
    { key: "address", label: "Address", mode: "optional" },
    { key: "city", label: "City", mode: "optional" },
    { key: "qualification", label: "Qualification", mode: "required" },
    { key: "exp", label: "Total experience", mode: "required" },
    { key: "company", label: "Current company", mode: "optional" },
    { key: "notice", label: "Notice period", mode: "optional" },
    { key: "cursal", label: "Current salary", mode: "optional" },
    { key: "expsal", label: "Expected salary", mode: "optional" },
    { key: "skills", label: "Skills", mode: "optional" },
    { key: "letter", label: "Cover letter", mode: "optional" },
    { key: "resume", label: "Resume", mode: "required" },
  ]),

  SOURCES: Object.keys(L.source),
  GENDERS: Object.keys(L.gender),
  INTERVIEW_MODES: Object.keys(L.mode),
  INTERVIEW_RESULTS: Object.keys(L.result),

  /** Added to the values already used on jobs. */
  SUGGEST: Object.freeze({
    qualifications: ["10th pass", "12th pass", "ITI", "ITI Fitter", "ITI Turner", "ITI Electrician", "Diploma", "Diploma Mechanical",
      "Graduate", "B.Com", "B.Tech / B.E.", "B.Tech Mechanical", "Post graduate", "MBA", "CA"],
    locations: [],
  }),

  OPEN_STATUSES: ["published"],

  /** Public codes — change here: "JA"→JA-XXXXXX (app), "JO"→JO-XXXXXX (job URL). Also "JFL" / "HP". */
  APPNO_PREFIX: "JA",
  JOBNO_PREFIX: "JO",

  /** Max "File upload" questions per job. */
  MAX_FILE_QUESTIONS: 10,

  /**
   * Also sent to the forms.
   * Job salary range = CTC per year (₹); candidate cursal/expsal = CTC per month (₹).
   * maxExp in years; exp ≤ age − workStartAge.
   */
  LIMITS: Object.freeze({
    minAge: 18,
    maxAge: 65,
    maxExp: 45,
    workStartAge: 15,
    minSalary: 50000,
    maxSalary: 10000000,
    /** Candidate current / expected salary (monthly CTC). ~ yearly min/max ÷ 12. */
    minMonthSalary: 4167,
    maxMonthSalary: 833333,
    maxNotice: 180,
    maxPositions: 500,
    resumeMaxMb: 5,
  }),
});
