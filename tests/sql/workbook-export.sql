-- Run in an isolated database. Fixtures and export history are rolled back.
begin;
do $$
declare
  admin_id uuid := gen_random_uuid();
  other_admin_id uuid := gen_random_uuid();
  operator_id uuid := gen_random_uuid();
  legacy_batch uuid := gen_random_uuid();
  legacy_without_day uuid := gen_random_uuid();
  legacy_with_day uuid := gen_random_uuid();
  corrected_legacy uuid := gen_random_uuid();
  old_id uuid;
  new_id uuid;
  first_run jsonb;
  slow_run jsonb;
  later_run jsonb;
  check_run jsonb;
  page jsonb;
  rows jsonb;
  cursor_position integer;
  totals jsonb;
  baseline_rows integer;
begin
  insert into app_private.provisioning(email, expires_at)
  select id || '@test.invalid', now() + interval '3 minutes'
  from unnest(array[admin_id, other_admin_id, operator_id]) id;
  insert into auth.users(id, email, raw_user_meta_data)
  select id, id || '@test.invalid', '{"name":"Equipe fictícia"}'
  from unnest(array[admin_id, other_admin_id, operator_id]) id;
  update app_private.profiles set active = true, role = case when id = operator_id then 'operator' else 'admin' end
  where id in (admin_id, other_admin_id, operator_id);

  if has_table_privilege('authenticated', 'app_private.workbook_export_rows', 'select')
    or has_function_privilege('anon', 'public.pd_workbook_start()', 'execute') then
    raise exception 'Acesso direto ou anônimo à exportação.';
  end if;

  insert into app_private.records(request_key, module, driver, created_by)
  select gen_random_uuid(), 'service', 'PESSOA FICTÍCIA', admin_id from generate_series(1, 751);
  select id into old_id from app_private.records where created_by = admin_id limit 1;
  select (select count(*) from app_private.records where entry_at is not null or btrim(legacy->>'visit_date') <> '')
    + (select count(*) from app_private.greenhouse_movements) + 2
  into baseline_rows;

  insert into app_private.legacy_batches(id, source_name, sha256, manifest, baseline, imported_by)
  values (legacy_batch, 'LEGADO FICTÍCIO', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), '{}', '{}', admin_id);
  insert into app_private.records(id, request_key, module, name, created_by, entry_at, legacy_batch_id, legacy) values
    (legacy_without_day, gen_random_uuid(), 'visitor', 'VISITA SEM DATA', admin_id, null, legacy_batch,
      '{"visit_date":null,"entry_time":"10:30:00"}'),
    (legacy_with_day, gen_random_uuid(), 'visitor', 'VISITA SEM HORÁRIO', admin_id, null, legacy_batch,
      '{"visit_date":"2025-12-03","entry_time":null}'),
    (corrected_legacy, gen_random_uuid(), 'visitor', 'DATA CORRIGIDA', admin_id, '2025-12-04T13:00:00Z', legacy_batch,
      '{"visit_date":null,"entry_time":"10:00:00"}');
  insert into app_private.companions(record_id, ordinal, sex, age)
  values (legacy_without_day, 1, 'F', '5-15'), (legacy_with_day, 1, 'M', '5-15');

  perform set_config('request.jwt.claim.sub', admin_id::text, true);
  first_run := public.pd_workbook_start();
  if (first_run->>'total')::int <> baseline_rows then raise exception 'Total inicial incorreto.'; end if;
  begin
    perform public.pd_workbook_complete((first_run->>'export_id')::uuid);
    raise exception 'EXPORTAÇÃO INCOMPLETA CONFIRMADA';
  exception when raise_exception then
    if sqlerrm = 'EXPORTAÇÃO INCOMPLETA CONFIRMADA' then raise; end if;
  end;

  perform set_config('request.jwt.claim.sub', operator_id::text, true);
  begin
    perform public.pd_workbook_start();
    raise exception 'Operador abriu exportação integral.';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claim.sub', other_admin_id::text, true);
  begin
    perform public.pd_workbook_page((first_run->>'export_id')::uuid, 0);
    raise exception 'Outra conta acessou esta exportação.';
  exception when insufficient_privilege then null;
  end;

  perform set_config('request.jwt.claim.sub', admin_id::text, true);
  -- This entry arrives after the first manifest was captured.
  insert into app_private.records(request_key, module, driver, created_by)
  values (gen_random_uuid(), 'service', 'NOVA PESSOA FICTÍCIA', admin_id) returning id into new_id;

  cursor_position := 0;
  rows := '[]';
  while cursor_position < baseline_rows loop
    page := public.pd_workbook_page((first_run->>'export_id')::uuid, cursor_position);
    cursor_position := (page->>'next_position')::int;
    rows := rows || (page->'items');
  end loop;
  if (select count(distinct item->>'id') from jsonb_array_elements(rows) as item) <> baseline_rows
    or exists (select from jsonb_array_elements(rows) as item where item->>'id' = new_id::text or item ? 'request_key') then
    raise exception 'Paginação duplicou, omitiu ou expôs campos internos.';
  end if;
  if exists (select from jsonb_array_elements(rows) item where item->>'id' = legacy_without_day::text)
    or not exists (select from jsonb_array_elements(rows) item where item->>'id' = corrected_legacy::text)
    or not exists (select from jsonb_array_elements(rows) item where item->>'id' = legacy_with_day::text
      and item->'legacy'->>'visit_date' = '2025-12-03' and jsonb_array_length(item->'companions') = 1) then
    raise exception 'Seleção de datas do legado ou dos acompanhantes incorreta.';
  end if;
  totals := public.pd_workbook_complete((first_run->>'export_id')::uuid);
  if (totals->>'total')::int <> baseline_rows then raise exception 'Total final incorreto.'; end if;
  if public.pd_workbook_complete((first_run->>'export_id')::uuid) <> totals or
    (select count(*) from app_private.audit where action = 'exportacao_planilha' and record_id = (first_run->>'export_id')::uuid) <> 1 then
    raise exception 'A confirmação repetida duplicou a auditoria.';
  end if;

  slow_run := public.pd_workbook_start();
  update app_private.records set version = version + 1, note = 'CORREÇÃO FICTÍCIA' where id = old_id;
  later_run := public.pd_workbook_start();
  cursor_position := 0;
  rows := '[]';
  while cursor_position < (later_run->>'total')::int loop
    page := public.pd_workbook_page((later_run->>'export_id')::uuid, cursor_position);
    cursor_position := (page->>'next_position')::int;
    rows := rows || (page->'items');
  end loop;
  if (select item->>'change' from jsonb_array_elements(rows) as item where item->>'id' = new_id::text) is distinct from 'new'
    or (select item->>'change' from jsonb_array_elements(rows) as item where item->>'id' = old_id::text) is distinct from 'updated' then
    raise exception 'Revisões novas e alteradas foram classificadas incorretamente.';
  end if;
  perform public.pd_workbook_complete((later_run->>'export_id')::uuid);
  cursor_position := 0;
  while cursor_position < (slow_run->>'total')::int loop
    page := public.pd_workbook_page((slow_run->>'export_id')::uuid, cursor_position);
    cursor_position := (page->>'next_position')::int;
  end loop;
  perform public.pd_workbook_complete((slow_run->>'export_id')::uuid);
  check_run := public.pd_workbook_start();
  if check_run->>'previous_at' is distinct from later_run->>'started_at' then
    raise exception 'Uma exportação antiga substituiu a referência mais recente.';
  end if;
end $$;
rollback;
