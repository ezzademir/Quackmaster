import { describe, expect, it } from 'vitest';
import OLD from '../../supabase/migrations/20260814072218_production_run_void_restore.sql?raw';
import VOID from '../../supabase/migrations/20260909150200_064_pack3_void_delete_integrity.sql?raw';
import MIG from '../../supabase/migrations/20261219110000_094_restore_respects_reserved_rm.sql?raw';
import { pgliteTemplate } from '../test/pgliteTemplate';

const RM = '00000000-0000-0000-0000-0000000000a2';
const RUN = '00000000-0000-0000-0000-0000000000a3';
const HUB = '00000000-0000-0000-0000-0000000000c1';
const FG = '00000000-0000-0000-0000-0000000000c9';
const LOT = '00000000-0000-0000-0000-0000000000b1';
const ADMIN = '00000000-0000-0000-0000-0000000000e1';

const SCHEMA = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE test_ctx (uid uuid, admin boolean);
INSERT INTO test_ctx VALUES ('${ADMIN}', true);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT uid FROM test_ctx $$;
CREATE FUNCTION public.is_profiles_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT admin FROM test_ctx $$;
CREATE TABLE data_ledger (
  action text, entity_type text, entity_id text, module text, operation text,
  reference_id text, before_data jsonb, after_data jsonb, delta_data jsonb, metadata jsonb,
  created_at timestamptz DEFAULT now()
);
CREATE FUNCTION public._append_data_ledger(a text, et text, eid text, m text, op text, ref text,
  b jsonb, af jsonb, d jsonb DEFAULT NULL, md jsonb DEFAULT NULL) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO data_ledger(action,entity_type,entity_id,module,operation,reference_id,before_data,after_data,delta_data,metadata)
     VALUES (a,et,eid,m,op,ref,b,af,d,md) $$;
CREATE TABLE production_runs (
  id uuid PRIMARY KEY, recipe_id uuid, run_number text, production_date date,
  actual_output numeric, status text, updated_at timestamptz
);
CREATE TABLE production_run_materials (
  production_run_id uuid, raw_material_id uuid, quantity_consumed numeric
);
CREATE TABLE inventory_lots (
  id uuid PRIMARY KEY, product_batch_label text, production_run_id uuid
);
CREATE TABLE hub_inventory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  raw_material_id uuid,
  product_batch text,
  lot_id uuid,
  quantity_on_hand numeric DEFAULT 0,
  reserved_quantity numeric DEFAULT 0,
  available_quantity numeric DEFAULT 0,
  last_updated timestamptz,
  updated_at timestamptz,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE outlet_inventory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id uuid,
  product_batch text,
  quantity_on_hand numeric DEFAULT 0
);
CREATE TABLE supply_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_inventory_id uuid,
  product_batch text
);
CREATE TABLE sales_journal_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id uuid,
  product_batch text
);
CREATE TABLE waste_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_inventory_id uuid,
  product_batch text
);
`;

function sliceFn(source: string, name: string): string {
  const start = source.indexOf(`CREATE OR REPLACE FUNCTION public.${name}`);
  const end = source.indexOf(`REVOKE ALL ON FUNCTION public.${name}`);
  return source.slice(start, end);
}

const SEED = `
INSERT INTO production_runs VALUES ('${RUN}', NULL, 'KT-0007', '2026-11-04', 12, 'voided', now());
INSERT INTO production_run_materials VALUES ('${RUN}', '${RM}', 10);
INSERT INTO inventory_lots VALUES ('${LOT}', 'KT-261104-0007', '${RUN}');
INSERT INTO hub_inventory (id, raw_material_id, quantity_on_hand, reserved_quantity, available_quantity, created_at)
  VALUES ('${HUB}', '${RM}', 20, 15, 5, '2026-11-01');
INSERT INTO data_ledger (action, entity_type, entity_id, before_data)
  VALUES (
    'voided',
    'production_run',
    '${RUN}',
    jsonb_build_object(
      'hub', jsonb_build_object(
        'id', '${FG}',
        'product_batch', 'KT',
        'lot_id', '${LOT}',
        'quantity_on_hand', 12
      )
    )
  );
`;

async function hub(pg: Awaited<ReturnType<typeof freshFixed>>) {
  const rows = await pg.query<{ qoh: number; reserved: number; avail: number }>(`
    SELECT quantity_on_hand::float qoh, reserved_quantity::float reserved, available_quantity::float avail
    FROM hub_inventory WHERE id = '${HUB}'
  `);
  return rows.rows[0];
}

async function status(pg: Awaited<ReturnType<typeof freshFixed>>) {
  const rows = await pg.query<{ status: string }>(`SELECT status FROM production_runs WHERE id = '${RUN}'`);
  return rows.rows[0].status;
}

const freshOld = pgliteTemplate(async (pg) => {
  await pg.exec(SCHEMA);
  await pg.exec(sliceFn(OLD, '_hub_adjust_raw_material'));
  await pg.exec(sliceFn(OLD, 'admin_restore_voided_production_run'));
  await pg.exec(SEED);
});

const freshFixed = pgliteTemplate(async (pg) => {
  await pg.exec(SCHEMA);
  await pg.exec(sliceFn(OLD, '_hub_adjust_raw_material'));
  await pg.exec(sliceFn(OLD, 'admin_restore_voided_production_run'));
  await pg.exec(sliceFn(VOID, 'admin_void_production_run'));
  await pg.exec(MIG);
  await pg.exec(SEED);
});

describe('094 restore refuses to consume reserved raw materials', () => {
  it('shows the live helper letting restore drop on-hand below reserved', async () => {
    const pg = await freshOld();
    await pg.query(`SELECT public.admin_restore_voided_production_run('${RUN}', 'KT-0007')`);
    expect(await hub(pg)).toEqual({ qoh: 10, reserved: 15, avail: -5 });
    expect(await status(pg)).toBe('completed');
  });

  it('refuses restore when the oldest hub row cannot cover the consume without eating reserved stock', async () => {
    const pg = await freshFixed();
    await expect(
      pg.query(`SELECT public.admin_restore_voided_production_run('${RUN}', 'KT-0007')`)
    ).rejects.toThrow(/unreserved raw material/i);
    expect(await hub(pg)).toEqual({ qoh: 20, reserved: 15, avail: 5 });
    expect(await status(pg)).toBe('voided');
    const fg = await pg.query<{ n: number }>(`SELECT count(*)::int n FROM hub_inventory WHERE id = '${FG}'`);
    expect(fg.rows[0].n).toBe(0);
  });

  it('still restores when unreserved stock covers the consume', async () => {
    const pg = await freshFixed();
    await pg.exec(`UPDATE hub_inventory SET reserved_quantity = 4, available_quantity = 16 WHERE id = '${HUB}'`);
    await pg.query(`SELECT public.admin_restore_voided_production_run('${RUN}', 'KT-0007')`);
    expect(await hub(pg)).toEqual({ qoh: 10, reserved: 4, avail: 6 });
    expect(await status(pg)).toBe('completed');
    const fg = await pg.query<{ qoh: number }>(`SELECT quantity_on_hand::float qoh FROM hub_inventory WHERE id = '${FG}'`);
    expect(fg.rows[0].qoh).toBe(12);
  });

  it('still restores raw materials on void', async () => {
    const pg = await freshFixed();
    await pg.exec(`
      UPDATE production_runs SET status = 'completed' WHERE id = '${RUN}';
      UPDATE hub_inventory SET quantity_on_hand = 10, reserved_quantity = 4, available_quantity = 6 WHERE id = '${HUB}';
      INSERT INTO hub_inventory (id, product_batch, lot_id, quantity_on_hand, reserved_quantity, available_quantity)
        VALUES ('${FG}', 'KT', '${LOT}', 12, 0, 12);
    `);
    await pg.query(`SELECT public.admin_void_production_run('${RUN}', 'KT-0007')`);
    expect(await hub(pg)).toEqual({ qoh: 20, reserved: 4, avail: 16 });
    expect(await status(pg)).toBe('voided');
  });
});
