import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { PGlite } = await import(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const migration = name => readFile(new URL("../supabase/migrations/" + name, import.meta.url), "utf8");

test("game writes audit only meaningful changes and history resolves game and owner names", async () => {
  const db = new PGlite();
  try {
    const catalog = await migration("20260501103000_games_catalog.sql");
    const tables = catalog.slice(catalog.indexOf("create table if not exists public.games"), catalog.indexOf("drop trigger if exists trg_games_set_updated_at"));
    await db.exec(tables);
    await db.exec(
      "create schema private; create schema auth;" +
      "create function auth.uid() returns uuid language sql as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;" +
      "create function public.snh_member_has_games_access() returns boolean language sql as $$ select true $$;" +
      "create table public.owner_parties (id uuid primary key, display_name text);" +
      "alter table public.games add party_id uuid, add party_relationship_public text, add hide_owner_public boolean not null default false;" +
      "create table public.members (id uuid primary key, user_id uuid, display_name text, email text);" +
      "create table public.member_roles (member_id uuid, role_slug text);" +
      "create table public.events (id uuid, title text);" +
      "create table public.game_images (id uuid, game_id uuid);" +
      "create table public.photo_albums (id uuid, title text);" +
      "create table public.photo_assets (id uuid, album_id uuid, caption text, original_filename text);" +
      "create table public.audit_log (insertion_order bigserial, id uuid default gen_random_uuid(), created_at timestamptz default clock_timestamp(), module text, action text, entity_type text, entity_id text, old_data jsonb, new_data jsonb, metadata jsonb, actor_user_id uuid default auth.uid());" +
      "create function private.snh_audit_game(text, text, text, jsonb, jsonb, jsonb) returns void language sql as $$ insert into public.audit_log (module, action, entity_type, entity_id, old_data, new_data, metadata) values ('games', $1, $2, $3, $4, $5, $6) $$;"
    );
    const extended = await migration("20260507143000_extended_game_data.sql");
    await db.exec("alter table public.games add deleted_at timestamptz;");
    const guard = extended.indexOf("create or replace function private.snh_require_game_editable");
    await db.exec(extended.slice(guard, extended.indexOf("\n$$;", guard) + 4));
    await db.exec(await migration("20261201064134_meaningful_game_audit.sql"));
    await db.exec(await migration("20261201131315_prevent_empty_game_sale_drafts.sql"));
    const game = "00000000-0000-0000-0000-000000000002";
    const owner = "00000000-0000-0000-0000-000000000003";
    await db.query("insert into games (id, title, slug) values ($1, 'Jacks Open', 'jacks-open')", [game]);
    await db.query("insert into owner_parties values ($1, 'Club Owner')", [owner]);
    const saveCore = fields => db.query("select snh_games_upsert($1, $2)", [game, JSON.stringify(fields)]);
    const saveOwner = () => db.query("select snh_games_set_party_link($1, $2, null, false)", [game, owner]);
    const saveSale = listing => db.query("select snh_games_set_sale_listing($1, $2)", [game, JSON.stringify(listing)]);
    const audit = async () => (await db.query("select * from audit_log order by insertion_order")).rows;

    await saveCore({ title: " Jacks Open " });
    await db.query("select snh_games_clear_manual_at_club($1)", [game]);
    await db.query("select snh_games_set_party_link($1, null, null, false)", [game]);
    await saveSale({ status: " DRAFT ", asking_price_cents: null, notes: "  " });
    assert.equal((await audit()).length, 0);
    assert.equal((await db.query("select * from game_sale_listings")).rows.length, 0);

    await saveOwner();
    await saveOwner();
    let rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].old_data.hideOwnerPublic, false);
    assert.equal(rows[0].new_data.partyId, owner);
    await assert.rejects(db.query("select snh_audit_history_for_admin('games')"), /not authorized/);
    await db.exec("insert into members values (auth.uid(), auth.uid(), 'Chris', null); insert into member_roles values (auth.uid(), 'club_admin');");
    const history = (await db.query("select snh_audit_history_for_admin('games') as entries")).rows[0].entries;
    assert.equal(history[0].record_label, "Jacks Open");
    assert.deepEqual(history[0].owner_labels, { before: null, after: "Club Owner" });

    await saveSale({ status: "draft", listed_at: "2026-11-30T00:00:00Z" });
    await saveSale({ status: " DRAFT " });
    await saveSale({ status: "draft", asking_price_cents: 30000 });
    await saveSale({ status: "draft" });
    assert.equal((await db.query("select asking_price_cents from game_sale_listings")).rows[0].asking_price_cents, 30000);
    rows = await audit();
    assert.deepEqual(rows.map(row => row.action), ["update", "create", "update"]);
    assert.equal(rows[2].old_data.asking_price_cents, null);
    assert.equal(rows[2].new_data.asking_price_cents, 30000);
    assert.equal(rows[2].old_data.listed_at, rows[2].new_data.listed_at);

    await saveCore({ manufacturer: "Gottlieb" });
    await saveCore({ manufacturer: " Gottlieb " });
    await db.query("select snh_games_set_manual_at_club($1, true, ' verified ')", [game]);
    await db.query("select snh_games_clear_manual_at_club($1)", [game]);
    await db.query("select snh_games_clear_manual_at_club($1)", [game]);
    rows = await audit();
    assert.equal(rows.length, 6);
    assert.equal(rows[3].new_data.manufacturer, "Gottlieb");
    assert.deepEqual(rows[5].old_data, { manual_at_club_override: true, manual_at_club_note: "verified" });
    assert.deepEqual(rows[5].new_data, { manual_at_club_override: null, manual_at_club_note: null });
  } finally {
    await db.close();
  }
});
