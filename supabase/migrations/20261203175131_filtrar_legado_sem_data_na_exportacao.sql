-- Exclui da exportação as fichas legadas sem data de entrada disponível.
create or replace function app_private.workbook_start() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  previous app_private.workbook_exports;
  run app_private.workbook_exports;
  total_rows integer;
begin
  perform app_private.require_role(true);
  perform pg_advisory_xact_lock(hashtextextended('pd:excel-export', 0));

  delete from app_private.workbook_exports
  where completed_at is null and started_at < clock_timestamp() - interval '2 hours';

  select * into previous from app_private.workbook_exports
  where completed_at is not null order by started_at desc, id desc limit 1;

  insert into app_private.workbook_exports(owner_id, previous_at)
    values (auth.uid(), previous.started_at) returning * into run;

  -- Fix the set and order of IDs at the start, so concurrent entries cannot shift pages.
  with source as (
    select r.id, r.module, coalesce(r.entry_at, nullif(btrim(r.legacy->>'visit_date'), '')::date::timestamp
      at time zone 'America/Sao_Paulo') as occurred_at
    from app_private.records r
    where r.legacy_batch_id is null or r.entry_at is not null
      or nullif(btrim(r.legacy->>'visit_date'), '') is not null
    union all
    select m.id, 'greenhouse', m.day::timestamp at time zone 'America/Sao_Paulo'
    from app_private.greenhouse_movements m
  )
  insert into app_private.workbook_export_rows(export_id, position, module, record_id, previous_revision)
  select run.id, row_number() over (order by s.module, s.occurred_at desc nulls last, s.id),
    s.module, s.id, old.revision
  from source s left join app_private.workbook_export_rows old
    on old.export_id = previous.id and old.module = s.module and old.record_id = s.id;
  get diagnostics total_rows = row_count;

  update app_private.workbook_exports set total = total_rows where id = run.id;
  return jsonb_build_object('export_id', run.id, 'started_at', run.started_at,
    'previous_at', run.previous_at, 'total', total_rows);
end;
$$;

notify pgrst, 'reload schema';
