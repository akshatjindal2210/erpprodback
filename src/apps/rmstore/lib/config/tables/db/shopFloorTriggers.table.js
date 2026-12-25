import dbQuery from "../../../../../../config/db/db.js";
import { columnExists } from "../../../../../../config/db/ensureDbColumns.js";
import { RMSTORE_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { IPR_LINES_SQL } from "../../../../modules/in-process-request/models/iprLegacySql.js";

const SF = T.IN_PROCESS_SHOP_FLOOR;
const COIL = T.COIL_TABLE;
const OUT = T.OUT_ENTRY;
const JC = T.ISSUE_REQUEST_JOB_CARD;
const IPR = T.IN_PROCESS_REQUEST;

/**
 * Live `rmstore_in_process_shop_floor`: every coil / IPR / Store Out / job card change refreshes the coil's row
 * (issue, consume, balance, reassign, reject, Store In, delete). A row exists only while the coil is out on the shop floor.
 * Skipped until v5.2.16 migration 03 has put both tables on the new columns.
 */
export async function createRmStoreShopFloorTriggers() {
  if (!(await columnExists(dbQuery, IPR, "isdel"))) return false;
  if (!(await columnExists(dbQuery, IPR, "coils")) || (await columnExists(dbQuery, IPR, "ipr_uid"))) return false;
  if (!(await columnExists(dbQuery, SF, "datec"))) return false;

  await dbQuery(`
    CREATE OR REPLACE FUNCTION rmstore_jc_key(v TEXT) RETURNS TEXT AS $$
      SELECT UPPER(REGEXP_REPLACE(TRIM(COALESCE(v, '')), '^JC[[:space:]\\-]*', '', 'i'))
    $$ LANGUAGE sql IMMUTABLE;
  `);

  await dbQuery(`
    CREATE OR REPLACE FUNCTION rmstore_shop_floor_refresh(p_uid TEXT) RETURNS void AS $$
    BEGIN
      IF NULLIF(TRIM(COALESCE(p_uid, '')), '') IS NULL THEN RETURN; END IF;

      DELETE FROM ${SF} WHERE coilno = p_uid;

      INSERT INTO ${SF} (coilno, mrn_uid, qty, out_uid, jc, machine, rjc, rmachine, datec, datee)
      SELECT
        c.coil_no_uid,
        c.mrn_uid,
        COALESCE(c.qty, 0),
        c.out_uid,
        NULLIF(TRIM(o.pjobcardno), ''),
        src.macname,
        r.rjc,
        tgt.macname,
        COALESCE(o.approved_at, o.created_at),
        NOW()
      FROM ${COIL} c
      LEFT JOIN ${OUT} o ON o.is_deleted = false AND o.out_uid = c.out_uid
      LEFT JOIN LATERAL (
        SELECT NULLIF(TRIM(j.macname), '') AS macname
        FROM ${JC} j
        WHERE j.is_deleted = false
          AND j.issue_uid = o.issue_uid
          AND rmstore_jc_key(j.pjobcardno) = rmstore_jc_key(o.pjobcardno)
        ORDER BY j.id DESC
        LIMIT 1
      ) src ON true
      LEFT JOIN LATERAL (
        SELECT NULLIF(TRIM(x.rjc), '') AS rjc
        FROM ${IPR_LINES_SQL} x
        WHERE x.isdel = false
          AND COALESCE(x.isapp, false) = true
          AND x.type = 'reassign'
          AND x.coilno = c.coil_no_uid
          AND NULLIF(TRIM(COALESCE(x.rjc, '')), '') IS NOT NULL
          AND COALESCE(x.datea, x.datec) >= COALESCE(o.approved_at, o.created_at, '-infinity'::timestamp)
        ORDER BY COALESCE(x.datea, x.datee, x.datec) DESC NULLS LAST, x.docno DESC
        LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT NULLIF(TRIM(j.macname), '') AS macname
        FROM ${JC} j
        WHERE j.is_deleted = false
          AND r.rjc IS NOT NULL
          AND rmstore_jc_key(j.pjobcardno) = rmstore_jc_key(r.rjc)
        ORDER BY j.id DESC
        LIMIT 1
      ) tgt ON true
      WHERE c.coil_no_uid = p_uid
        AND LOWER(COALESCE(c.status, 'active')) = 'out'
        AND c.out_uid IS NOT NULL
      LIMIT 1
      ON CONFLICT (coilno) DO NOTHING;
    END;
    $$ LANGUAGE plpgsql;
  `);

  await dbQuery(`
    CREATE OR REPLACE FUNCTION rmstore_sf_coil_trg() RETURNS TRIGGER AS $$
    BEGIN
      IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM rmstore_shop_floor_refresh(OLD.coil_no_uid); END IF;
      IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.coil_no_uid IS DISTINCT FROM OLD.coil_no_uid) THEN
        PERFORM rmstore_shop_floor_refresh(NEW.coil_no_uid);
      END IF;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    -- Every coil of the request: the row's coilno and each entry of its coils list.
    DROP FUNCTION IF EXISTS rmstore_ipr_coilnos(TEXT, JSONB);
    CREATE OR REPLACE FUNCTION rmstore_ipr_coilnos(p_coilno TEXT, p_coils JSONB) RETURNS SETOF TEXT AS $$
      SELECT p_coilno WHERE COALESCE(p_coilno, '') <> ''
      UNION
      SELECT e->>'coil_no_uid' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_coils) = 'array' THEN p_coils ELSE '[]'::jsonb END) e
    $$ LANGUAGE sql IMMUTABLE;

    CREATE OR REPLACE FUNCTION rmstore_sf_ipr_trg() RETURNS TRIGGER AS $$
    BEGIN
      IF TG_OP IN ('UPDATE', 'DELETE') THEN
        PERFORM rmstore_shop_floor_refresh(u) FROM rmstore_ipr_coilnos(OLD.coilno, OLD.coils) u;
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        PERFORM rmstore_shop_floor_refresh(u) FROM rmstore_ipr_coilnos(NEW.coilno, NEW.coils) u;
      END IF;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION rmstore_sf_out_trg() RETURNS TRIGGER AS $$
    BEGIN
      PERFORM rmstore_shop_floor_refresh(c.coil_no_uid) FROM ${COIL} c WHERE c.out_uid = NEW.out_uid;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION rmstore_sf_jc_trg() RETURNS TRIGGER AS $$
    BEGIN
      PERFORM rmstore_shop_floor_refresh(sf.coilno)
      FROM ${SF} sf
      WHERE rmstore_jc_key(sf.jc) = rmstore_jc_key(NEW.pjobcardno)
         OR rmstore_jc_key(sf.rjc) = rmstore_jc_key(NEW.pjobcardno);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;
  `);

  await dbQuery(`
    DROP TRIGGER IF EXISTS tr_rmstore_sf_coil ON ${COIL};
    CREATE TRIGGER tr_rmstore_sf_coil
      AFTER INSERT OR DELETE OR UPDATE OF coil_no_uid, mrn_uid, qty, out_uid, status ON ${COIL}
      FOR EACH ROW EXECUTE PROCEDURE rmstore_sf_coil_trg();

    DROP TRIGGER IF EXISTS tr_rmstore_sf_ipr ON ${IPR};
    CREATE TRIGGER tr_rmstore_sf_ipr
      AFTER INSERT OR UPDATE OR DELETE ON ${IPR}
      FOR EACH ROW EXECUTE PROCEDURE rmstore_sf_ipr_trg();

    DROP TRIGGER IF EXISTS tr_rmstore_sf_out ON ${OUT};
    CREATE TRIGGER tr_rmstore_sf_out
      AFTER UPDATE OF pjobcardno, issue_uid, approved_at, is_deleted ON ${OUT}
      FOR EACH ROW EXECUTE PROCEDURE rmstore_sf_out_trg();

    DROP TRIGGER IF EXISTS tr_rmstore_sf_jc ON ${JC};
    CREATE TRIGGER tr_rmstore_sf_jc
      AFTER INSERT OR UPDATE OF pjobcardno, macname, is_deleted ON ${JC}
      FOR EACH ROW EXECUTE PROCEDURE rmstore_sf_jc_trg();
  `);
  return true;
}
