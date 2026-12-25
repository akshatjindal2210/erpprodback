import { RMSTORE_TABLES as T } from "../../../../../config/db/dbTables.js";

/**
 * One row per coil of `rmstore_in_process_request` (one row per docno).
 * `coils` = the coil list as stored (old format: coil_no_uid · qty | original_qty + remaining_qty · pjobcardno · macname).
 * 1 coil → the row itself (`coils` is a snapshot); 2+ coils → one line per `coils` entry. Row `coilno` '' → every
 * line falls back to the row JC / machine; row `coilno` = reject's scanned coil → only that line gets JC / machine.
 * Same columns as the table minus `coils`. Use as `FROM ${IPR_LINES_SQL} x`.
 */
export const IPR_LINES_SQL = `(
  SELECT x.docno, x.type, x.typecode, x.coilno, x.mrn_uid, x.qty_receive, x.qty_consume, x.jc, x.machine,
         x.docfile, x.rjc, x.rqty, x.remark, x.reason, x.stage,
         x.userc, x.datec, x.usere, x.datee, x.isapp, x.usera, x.datea, x.isdel, x.userd, x.dated
  FROM ${T.IN_PROCESS_REQUEST} x
  WHERE x.coils IS NULL
     OR jsonb_typeof(x.coils) <> 'array'
     OR jsonb_array_length(x.coils) <= 1
  UNION ALL
  SELECT x.docno,
         CASE WHEN x.type IN ('consume', 'balance')
              THEN CASE WHEN l.rcv > l.con THEN 'balance' ELSE 'consume' END
              ELSE x.type END,
         x.typecode, l.coilno, COALESCE(l.mrn_uid, x.mrn_uid), l.rcv, l.con,
         CASE WHEN COALESCE(x.coilno, '') IN ('', l.coilno) THEN COALESCE(l.jc, x.jc) END,
         CASE WHEN COALESCE(x.coilno, '') IN ('', l.coilno) THEN COALESCE(l.machine, x.machine) END,
         x.docfile, x.rjc, CASE WHEN x.type = 'reassign' THEN GREATEST(0, l.rcv - l.con) END,
         x.remark, x.reason, x.stage,
         x.userc, x.datec, x.usere, x.datee, x.isapp, x.usera, x.datea, x.isdel, x.userd, x.dated
  FROM ${T.IN_PROCESS_REQUEST} x
  CROSS JOIN LATERAL (
    SELECT q.coilno, q.mrn_uid, q.rcv, q.jc, q.machine,
           CASE WHEN x.type IN ('reject_coil', 'reject_lot') THEN 0
                ELSE GREATEST(0, COALESCE(q.used, q.rcv - COALESCE(q.rem, q.rcv))) END AS con
    FROM (
      SELECT e->>'coil_no_uid' AS coilno, NULLIF(e->>'mrn_uid', '') AS mrn_uid,
             COALESCE((e->>'original_qty')::numeric, (e->>'qty')::numeric, 0) AS rcv,
             (e->>'consumed_qty')::numeric AS used, (e->>'remaining_qty')::numeric AS rem,
             NULLIF(e->>'pjobcardno', '') AS jc, NULLIF(e->>'macname', '') AS machine
      FROM jsonb_array_elements(x.coils) e
    ) q
  ) l
  WHERE x.coils IS NOT NULL
    AND jsonb_typeof(x.coils) = 'array'
    AND jsonb_array_length(x.coils) > 1
)`;

/**
 * Read-only: rows folded to the pre-v5.2.16 shape —
 * one row per docno with `ipr_uid`, `coils` JSON, `reassign_jc` JSON, `remarks`; `balance` reads as `consume`.
 * Use in place of the table name: `FROM ${IPR_LEGACY_SQL} ipr`. Live rows only (isdel = false).
 * DB audit userc/datec · usere/datee · isapp/usera/datea are returned as created_* / updated_* / approved*.
 */
export const IPR_LEGACY_SQL = `(
  SELECT
    x.docno AS ipr_uid,
    x.docno,
    CASE WHEN bool_or(x.type IN ('consume', 'balance')) THEN 'consume' ELSE MAX(x.type) END AS type,
    MAX(x.stage) AS stage,
    MAX(x.reason) AS reason,
    MAX(x.remark) AS remarks,
    MAX(x.mrn_uid) AS mrn_uid,
    CASE WHEN MAX(x.rjc) IS NOT NULL THEN jsonb_build_object('pjobcardno', MAX(x.rjc)) END AS reassign_jc,
    COALESCE(
      jsonb_agg(
        jsonb_strip_nulls(jsonb_build_object(
          'coil_no_uid', x.coilno,
          'qty', x.qty_receive,
          'original_qty', x.qty_receive,
          'remaining_qty', GREATEST(0, x.qty_receive - x.qty_consume),
          'consumed_qty', x.qty_consume,
          'pjobcardno', x.jc,
          'macname', x.machine,
          'mrn_uid', x.mrn_uid,
          'reassign', CASE WHEN x.type = 'reassign' THEN true END
        ))
        ORDER BY x.coilno
      ) FILTER (WHERE x.coilno <> ''),
      '[]'::jsonb
    ) AS coils,
    bool_or(COALESCE(x.isapp, false)) AS approved,
    MAX(x.usera) AS approved_by,
    MAX(x.datea) AS approved_at,
    false AS is_deleted,
    NULL::text AS deleted_by,
    NULL::timestamp AS deleted_at,
    MAX(x.userc) AS created_by,
    MIN(x.datec) AS created_at,
    MAX(x.usere) AS updated_by,
    MAX(x.datee) AS updated_at
  FROM ${IPR_LINES_SQL} x
  WHERE x.isdel = false
  GROUP BY x.docno
)`;
