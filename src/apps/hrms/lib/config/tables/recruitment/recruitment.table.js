import dbQuery from "../../../../../../config/db/db.js";
import { HRMS_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { ensureColumns } from "../../../../../../config/db/ensureDbColumns.js";

/**
 * Tables: job, application, interview, comment (type 'log' = history, 'chat' = discussion).
 * No CHECK lists — allowed values live in recruitment.config.js.
 * Units: experience / candidate salary in months. appno + careers slug = random codes from recruitment.config.js.
 */
export async function createRecruitmentTables() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.JOB} (
      docno         SERIAL PRIMARY KEY,
      title         VARCHAR(200) NOT NULL,
      description   TEXT,
      department    VARCHAR(100) NOT NULL,
      location      VARCHAR(100),
      jobtype       VARCHAR(20) NOT NULL,
      opening       VARCHAR(20) NOT NULL,
      positions     INT NOT NULL,
      filled        INT NOT NULL DEFAULT 0,
      qualification VARCHAR(200),
      expmin        INT NOT NULL,
      expmax        INT,
      salmin        INT,
      salmax        INT,
      salper        VARCHAR(10) NOT NULL,
      skills        TEXT,
      reason        TEXT,
      priority      VARCHAR(20) NOT NULL,
      targetdt      DATE NOT NULL,
      status        VARCHAR(20) NOT NULL,
      slug          VARCHAR(120),
      form          JSONB NOT NULL DEFAULT '[]'::jsonb,
      fields        JSONB NOT NULL DEFAULT '{}'::jsonb,
      isdel         BOOLEAN NOT NULL DEFAULT FALSE,
      userc         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      usere         VARCHAR(100),
      datee         TIMESTAMPTZ,
      approved      BOOLEAN NOT NULL,
      usera         VARCHAR(100),
      datea         TIMESTAMPTZ,
      remark        TEXT,
      userd         VARCHAR(100),
      dated         TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS ${T.JOB_APPLICATION} (
      docno         SERIAL PRIMARY KEY,
      appno         VARCHAR(20),
      jobdocno      INT NOT NULL REFERENCES ${T.JOB}(docno),
      name          VARCHAR(150) NOT NULL,
      mobile        VARCHAR(15) NOT NULL,
      email         VARCHAR(150) NOT NULL,
      dob           DATE,
      gender        VARCHAR(20),
      address       TEXT,
      city          VARCHAR(100),
      qualification VARCHAR(150),
      exp           INT,
      company       VARCHAR(150),
      cursal        INT,
      expsal        INT,
      salper        VARCHAR(10) NOT NULL DEFAULT 'month',
      notice        INT,
      skills        TEXT,
      letter        TEXT,
      resume        VARCHAR(255),
      source        VARCHAR(20) NOT NULL,
      stage         VARCHAR(20) NOT NULL,
      answers       JSONB NOT NULL DEFAULT '[]'::jsonb,
      rejreason     TEXT,
      isdel         BOOLEAN NOT NULL DEFAULT FALSE,
      userc         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      usere         VARCHAR(100),
      datee         TIMESTAMPTZ,
      userd         VARCHAR(100),
      dated         TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS ${T.JOB_INTERVIEW} (
      docno         SERIAL PRIMARY KEY,
      appdocno      INT NOT NULL REFERENCES ${T.JOB_APPLICATION}(docno),
      round         INT NOT NULL,
      intdt         TIMESTAMPTZ NOT NULL,
      mode          VARCHAR(20) NOT NULL,
      interviewer   VARCHAR(100) NOT NULL,
      rating        INT,
      feedback      TEXT,
      result        VARCHAR(20),
      userc         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      usere         VARCHAR(100),
      datee         TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS ${T.JOB_COMMENT} (
      docno         SERIAL PRIMARY KEY,
      jobdocno      INT NOT NULL REFERENCES ${T.JOB}(docno),
      appdocno      INT REFERENCES ${T.JOB_APPLICATION}(docno),
      type          VARCHAR(20) NOT NULL,
      message       TEXT NOT NULL,
      replyto       INT REFERENCES ${T.JOB_COMMENT}(docno),
      userid        INT,
      isdel         BOOLEAN NOT NULL DEFAULT FALSE,
      userc         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userd         VARCHAR(100),
      dated         TIMESTAMPTZ
    );

    CREATE UNIQUE INDEX IF NOT EXISTS hrms_job_slug_uq ON ${T.JOB} (slug) WHERE slug IS NOT NULL;
    CREATE INDEX IF NOT EXISTS hrms_job_status_idx ON ${T.JOB} (status) WHERE isdel = FALSE;

    CREATE INDEX IF NOT EXISTS hrms_job_application_jobdocno_idx ON ${T.JOB_APPLICATION} (jobdocno) WHERE isdel = FALSE;
    CREATE INDEX IF NOT EXISTS hrms_job_application_stage_idx ON ${T.JOB_APPLICATION} (stage) WHERE isdel = FALSE;
    CREATE UNIQUE INDEX IF NOT EXISTS hrms_job_application_live_mobile_uq ON ${T.JOB_APPLICATION} (jobdocno, mobile) WHERE isdel = FALSE;
    CREATE UNIQUE INDEX IF NOT EXISTS hrms_job_application_live_email_uq ON ${T.JOB_APPLICATION} (jobdocno, email) WHERE isdel = FALSE;

    CREATE INDEX IF NOT EXISTS hrms_job_interview_appdocno_idx ON ${T.JOB_INTERVIEW} (appdocno);
    CREATE UNIQUE INDEX IF NOT EXISTS hrms_job_interview_round_uq ON ${T.JOB_INTERVIEW} (appdocno, round);
    CREATE INDEX IF NOT EXISTS hrms_job_interview_interviewer_idx ON ${T.JOB_INTERVIEW} (interviewer);

    CREATE INDEX IF NOT EXISTS hrms_job_comment_jobdocno_idx ON ${T.JOB_COMMENT} (jobdocno, datec);
    CREATE INDEX IF NOT EXISTS hrms_job_comment_appdocno_idx ON ${T.JOB_COMMENT} (appdocno, datec);
  `);

  // Fresh / missing columns only — no data backfill (empty DB / new installs use monthly salary).
  await ensureColumns(dbQuery, T.JOB_APPLICATION, [
    { name: "appno", addSql: "appno VARCHAR(20)" },
    { name: "salper", addSql: "salper VARCHAR(10) NOT NULL DEFAULT 'month'" },
  ]);
  await dbQuery(
    `CREATE UNIQUE INDEX IF NOT EXISTS hrms_job_application_appno_uq ON ${T.JOB_APPLICATION} (appno) WHERE appno IS NOT NULL`
  );
}
