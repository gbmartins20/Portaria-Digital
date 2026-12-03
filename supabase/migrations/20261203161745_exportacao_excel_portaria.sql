-- Keep only identifiers and revisions for export tracking. Operational data is read on demand.
create table app_private.workbook_exports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references app_private.profiles(id),
  started_at timestamptz not null default clock_timestamp(),
  previous_at timestamptz,
  completed_at timestamptz,
  total integer not null default 0,
  added integer not null default 0,
  updated integer not null default 0
);
create index workbook_exports_owner on app_private.workbook_exports(owner_id);

create table app_private.workbook_export_rows (
  export_id uuid not null references app_private.workbook_exports(id) on delete cascade,
  position integer not null,
  module text not null,
  record_id uuid not null,
  previous_revision integer,
  revision integer,
  primary key (export_id, position),
  unique (export_id, module, record_id)
);

alter table app_private.workbook_exports enable row level security;
alter table app_private.workbook_export_rows enable row level security;
revoke all on app_private.workbook_exports, app_private.workbook_export_rows from public, anon, authenticated;

create function app_private.workbook_start() returns jsonb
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
    select r.id, r.module, coalesce(r.entry_at, (r.legacy->>'visit_date')::date::timestamp
      at time zone 'America/Sao_Paulo') as occurred_at from app_private.records r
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

create function app_private.workbook_page(export_id uuid, after_position integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  run app_private.workbook_exports;
  items jsonb;
  page_size constant integer := 750;
begin
  perform app_private.require_role(true);
  select * into run from app_private.workbook_exports
  where id = workbook_page.export_id and owner_id = auth.uid() for update;
  if not found then
    raise exception 'Exportação indisponível para esta conta.' using errcode = '42501';
  end if;
  if run.completed_at is not null or run.started_at < clock_timestamp() - interval '2 hours' then
    raise exception 'Esta exportação foi encerrada. Gere uma nova planilha.';
  end if;
  if after_position is null or after_position < 0 or after_position > run.total then
    raise exception 'Página de exportação inválida.';
  end if;

  with page as materialized (
    select * from app_private.workbook_export_rows p
    where p.export_id = run.id and p.position > after_position
    order by p.position limit page_size
  ), payload as materialized (
    select p.position, r.version as revision,
      app_private.record_json(r) - array['request_key', 'created_by', 'closed_by', 'canceled_by',
        'city_id', 'vehicle_id', 'type_id', 'legacy_batch_id'] as data
    from page p join app_private.records r on r.id = p.record_id and r.module = p.module
    union all
    select p.position, case when m.canceled_at is null then 1 else 2 end,
      (to_jsonb(m) - array['request_key', 'plant_id', 'created_by', 'canceled_by']) || jsonb_build_object(
        'module', 'greenhouse', 'plant_name', plant.name, 'created_name', creator.name, 'canceled_name', canceler.name)
    from page p join app_private.greenhouse_movements m on p.module = 'greenhouse' and m.id = p.record_id
    join app_private.greenhouse_plants plant on plant.id = m.plant_id
    join app_private.profiles creator on creator.id = m.created_by
    left join app_private.profiles canceler on canceler.id = m.canceled_by
  ), served as (
    update app_private.workbook_export_rows r set revision = payload.revision
    from payload where r.export_id = run.id and r.position = payload.position
    returning r.position, payload.data || jsonb_build_object('change', case
      when r.previous_revision is null then 'new'
      when r.previous_revision <> r.revision then 'updated'
      else 'unchanged' end) as data
  )
  select coalesce(jsonb_agg(data order by position), '[]'::jsonb) into items from served;

  if jsonb_array_length(items) <> least(page_size, run.total - after_position) then
    raise exception 'A base mudou durante a consulta. Gere uma nova planilha.';
  end if;
  return jsonb_build_object('items', items, 'next_position', after_position + jsonb_array_length(items));
end;
$$;

create function app_private.workbook_complete(export_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  run app_private.workbook_exports;
  summary jsonb;
begin
  perform app_private.require_role(true);
  perform pg_advisory_xact_lock(hashtextextended('pd:excel-export', 0));
  select * into run from app_private.workbook_exports
  where id = workbook_complete.export_id and owner_id = auth.uid() for update;
  if not found then
    raise exception 'Exportação indisponível para esta conta.' using errcode = '42501';
  end if;

  if run.completed_at is not null then
    return jsonb_build_object('total', run.total, 'added', run.added, 'updated', run.updated);
  end if;
  if run.started_at < clock_timestamp() - interval '2 hours' then
    raise exception 'Esta exportação expirou. Gere uma nova planilha.';
  end if;
  if exists (select 1 from app_private.workbook_export_rows r where r.export_id = run.id and r.revision is null) then
    raise exception 'A planilha ainda não recebeu todos os registros.';
  end if;

  select count(*) filter (where previous_revision is null),
    count(*) filter (where previous_revision <> revision)
  into run.added, run.updated from app_private.workbook_export_rows r where r.export_id = run.id;

  update app_private.workbook_exports set completed_at = clock_timestamp(), added = run.added, updated = run.updated
  where id = run.id;
  summary := jsonb_build_object('total', run.total, 'added', run.added, 'updated', run.updated);
  insert into app_private.audit(actor_id, action, entity, record_id, after_data)
  values (auth.uid(), 'exportacao_planilha', 'workbook_exports', run.id,
    summary || jsonb_build_object('started_at', run.started_at, 'previous_at', run.previous_at, 'format', 'xlsx'));

  -- Keep the newest completed snapshot as the comparison base, even if an older download finishes later.
  delete from app_private.workbook_export_rows r using app_private.workbook_exports e
  where r.export_id = e.id and e.completed_at is not null and e.id <> (
    select id from app_private.workbook_exports where completed_at is not null
    order by started_at desc, id desc limit 1
  );

  return summary;
end;
$$;

create function public.pd_workbook_start() returns jsonb
language sql security invoker set search_path = '' as $$select app_private.workbook_start()$$;
create function public.pd_workbook_page(export_id uuid, after_position integer) returns jsonb
language sql security invoker set search_path = '' as $$select app_private.workbook_page(export_id, after_position)$$;
create function public.pd_workbook_complete(export_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$select app_private.workbook_complete(export_id)$$;

revoke all on function app_private.workbook_start(), app_private.workbook_page(uuid, integer),
  app_private.workbook_complete(uuid), public.pd_workbook_start(), public.pd_workbook_page(uuid, integer),
  public.pd_workbook_complete(uuid) from public, anon, authenticated;
grant execute on function app_private.workbook_start(), app_private.workbook_page(uuid, integer),
  app_private.workbook_complete(uuid), public.pd_workbook_start(), public.pd_workbook_page(uuid, integer),
  public.pd_workbook_complete(uuid) to authenticated;

notify pgrst, 'reload schema';
