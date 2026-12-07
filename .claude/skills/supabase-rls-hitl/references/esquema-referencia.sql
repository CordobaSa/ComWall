-- =====================================================================
-- Command Wall · esquema de referencia de la capa de datos (BORRADOR)
-- =====================================================================
-- No es una migración. vektor-architect lo convierte en contrato
-- (.orchestrator/contracts/sql/, WK1-ARC-001) y workers-backend-builder
-- lo implementa como migraciones con marca de tiempo en
-- supabase/migrations/ (WK1-DB-001).
--
-- Supone un proyecto Supabase: existen auth.users, auth.uid(), los roles
-- anon, authenticated y service_role, y la publicación supabase_realtime.
-- Lo marcado [validar] es una propuesta pendiente de decisión, no un hecho.
--
-- Orden: 1 tablas · 2 RLS · 3 privilegios · 4 funciones RPC
--        5 disparador de alta · 6 Realtime
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. Tablas (exactamente 5 en public; E4 añade label y dedupe_key)
-- ---------------------------------------------------------------------
-- Texto + CHECK en lugar de tipos ENUM: un CHECK se sustituye con
-- ALTER TABLE sin tocar la tabla; un ENUM no admite quitar valores.

create table public.users (
  id               uuid        primary key
                               references auth.users (id) on delete cascade,
  email            text        not null,
  plan             text        not null default 'free'
    -- [validar] valores definitivos en WK4-BILL-000 (Pase Fundador, Operador Pro)
    constraint users_plan_check check (plan in ('free', 'founder', 'pro')),
  ai_engine        text        not null default 'fast'
    -- [validar] fast = Motor Rápido, analytical = Motor Analítico
    constraint users_ai_engine_check check (ai_engine in ('fast', 'analytical')),
  lockdown_active  boolean     not null default false,
  sound_enabled    boolean     not null default false,
  timezone         text        not null default 'UTC'
    constraint users_timezone_check check (char_length(timezone) between 1 and 64),
  daily_ops_used   integer     not null default 0
    constraint users_daily_ops_used_check check (daily_ops_used >= 0),
  monthly_ops_used integer     not null default 0
    constraint users_monthly_ops_used_check check (monthly_ops_used >= 0),
  last_op_at       timestamptz,
  created_at       timestamptz not null default now()
);

create table public.connected_accounts (
  id               uuid        primary key default gen_random_uuid(),
  user_id          uuid        not null
                               references public.users (id) on delete cascade,
  provider         text        not null
    -- [validar] nombres de provider en el contrato de WK1-ARC-001
    constraint connected_accounts_provider_check
      check (provider in ('google', 'webpush', 'telegram', 'billing')),
  label            text
    constraint connected_accounts_label_check
      check (label is null or char_length(label) <= 120),
  -- Formato v1.<kid>.<iv>.<cifrado> (AES-256-GCM). Nunca texto en claro.
  encrypted_tokens text        not null
    constraint connected_accounts_encrypted_tokens_format_check
      check (encrypted_tokens ~ '^v[0-9]+\.[^.]+\.[^.]+\.[^.]+$'),
  scopes           text[]      not null default '{}',
  status           text        not null default 'active'
    -- [validar] vocabulario de estados de cuenta
    constraint connected_accounts_status_check
      check (status in ('active', 'revoked', 'error')),
  updated_at       timestamptz not null default now(),
  -- Regla 3 de la constitución: ningún permiso de Gmail, ni siquiera guardado.
  constraint connected_accounts_no_gmail_scope_check
    check (array_to_string(scopes, ' ') !~* '(gmail|mail\.google\.com)')
);

create index connected_accounts_user_id_idx
  on public.connected_accounts (user_id);

create table public.protocols (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null
                          references public.users (id) on delete cascade,
  type        text        not null
    constraint protocols_type_check
      check (type in ('morning_briefing', 'schedule_architect',
                      'daily_debrief', 'email_shield')),
  enabled     boolean     not null default false,
  config      jsonb       not null default '{}'::jsonb
    constraint protocols_config_check check (jsonb_typeof(config) = 'object'),
  last_run_at timestamptz,
  next_run_at timestamptz,
  constraint protocols_user_id_type_key unique (user_id, type)
);

-- Despachador (*/15): protocolos activos con next_run_at vencido.
create index protocols_due_idx
  on public.protocols (next_run_at)
  where enabled;

create table public.approval_queue (
  id               uuid        primary key default gen_random_uuid(),
  user_id          uuid        not null
                               references public.users (id) on delete cascade,
  protocol_type    text        not null
    constraint approval_queue_protocol_type_check
      check (protocol_type in ('morning_briefing', 'schedule_architect',
                               'daily_debrief', 'email_shield')),
  title            text        not null
    constraint approval_queue_title_check check (char_length(title) between 1 and 200),
  summary          text        not null default '',
  -- [validar] catálogo de action_type lo fija vektor-architect con sus esquemas Zod
  action_type      text        not null,
  proposed_payload jsonb       not null
    constraint approval_queue_proposed_payload_check
      check (jsonb_typeof(proposed_payload) = 'object'),
  status           text        not null default 'pending'
    constraint approval_queue_status_check
      check (status in ('pending', 'approved', 'executing', 'executed',
                        'failed', 'aborted', 'expired')),
  created_at       timestamptz not null default now(),
  resolved_at      timestamptz
);

create index approval_queue_user_status_idx
  on public.approval_queue (user_id, status, created_at desc);

create table public.execution_logs (
  id            uuid        primary key default gen_random_uuid(),
  -- [validar] el latido diario no tiene usuario: o user_id anulable (RLS
  -- oculta esas filas a todo usuario) o latido solo en registros del Worker.
  user_id       uuid        not null
                            references public.users (id) on delete cascade,
  protocol_type text
    constraint execution_logs_protocol_type_check
      check (protocol_type is null
             or protocol_type in ('morning_briefing', 'schedule_architect',
                                  'daily_debrief', 'email_shield')),
  engine_used   text,
  -- [validar] vocabulario de estados de la bitácora
  status        text        not null,
  -- Clave de src/messages/ (texto visible solo en diccionarios ES/EN), no
  -- texto literal. [validar] formato de clave y parámetros en el contrato.
  message       text        not null,
  -- E4: única y anulable (varios NULL permitidos). Idempotencia de
  -- despachador, ejecutor y avisos entrantes.
  dedupe_key    text
    constraint execution_logs_dedupe_key_key unique,
  created_at    timestamptz not null default now()
);

create index execution_logs_user_created_idx
  on public.execution_logs (user_id, created_at desc);


-- ---------------------------------------------------------------------
-- 2. RLS: filtra FILAS. Sin FORCE: las funciones SECURITY DEFINER
--    (dueño = dueño de las tablas) la saltan y filtran por auth.uid().
--    (select auth.uid()) se evalúa una vez por consulta, no por fila.
-- ---------------------------------------------------------------------

alter table public.users              enable row level security;
alter table public.connected_accounts enable row level security;
alter table public.protocols          enable row level security;
alter table public.approval_queue     enable row level security;
alter table public.execution_logs     enable row level security;

create policy users_select_own on public.users
  for select to authenticated
  using ((select auth.uid()) = id);

create policy users_update_own on public.users
  for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

create policy connected_accounts_select_own on public.connected_accounts
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy protocols_select_own on public.protocols
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy approval_queue_select_own on public.approval_queue
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy execution_logs_select_own on public.execution_logs
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- Sin políticas para anon: además no tiene privilegios (sección 3).
-- Sin políticas INSERT/DELETE para authenticated: tampoco tiene privilegios.


-- ---------------------------------------------------------------------
-- 3. Privilegios: filtran TABLAS y COLUMNAS (E5).
--    Se revoca todo y se concede explícitamente; no se depende de los
--    privilegios por defecto del proyecto. REVOKE ALL de tabla también
--    retira los privilegios por columna previos.
-- ---------------------------------------------------------------------

revoke all on table
  public.users, public.connected_accounts, public.protocols,
  public.approval_queue, public.execution_logs
  from public, anon, authenticated, service_role;

-- users: lee su fila completa; modifica solo 3 columnas.
grant select on table public.users to authenticated;
grant update (sound_enabled, timezone, lockdown_active)
  on table public.users to authenticated;

-- connected_accounts: SIN privilegio de tabla; columnas permitidas una a una.
-- encrypted_tokens queda fuera => select('*') falla con 42501.
grant select (id, user_id, provider, label, scopes, status, updated_at)
  on table public.connected_accounts to authenticated;

-- Resto: solo lectura (las escrituras van por RPC o por el servidor).
grant select on table
  public.protocols, public.approval_queue, public.execution_logs
  to authenticated;

-- Servidor (clave secreta => service_role, salta RLS). Sin TRUNCATE.
grant select, insert, update, delete on table
  public.users, public.connected_accounts, public.protocols,
  public.approval_queue, public.execution_logs
  to service_role;


-- ---------------------------------------------------------------------
-- 4. Funciones RPC
--    SECURITY DEFINER + search_path = '' + nombres totalmente calificados.
--    Los nombres de parámetro son públicos (PostgREST los empareja por
--    nombre en rpc()); dentro se califican con el nombre de la función
--    (resolve_approval.id) para no chocar con columnas.
-- ---------------------------------------------------------------------

-- 4.1 consume_operation ------------------------------------------------
-- Devuelve jsonb:
--   {"ok": true,  "kind", "daily_ops_used", "daily_limit", "remaining"}
--   {"ok": false, "code": NOT_AUTHENTICATED | INVALID_KIND | USER_NOT_FOUND
--                       | LOCKDOWN | DAILY_LIMIT | COOLDOWN,
--    "retry_after_s"? (solo COOLDOWN)}
-- [validar] kinds admitidos: 'manual' y 'scheduled'.
-- [validar] ruta programada: con la clave secreta auth.uid() es NULL y esta
--           función devuelve NOT_AUTHENTICATED; vektor-architect decide la
--           variante para el despachador (p. ej. una función solo para
--           service_role con user_id explícito).
-- [validar] reinicio mensual de monthly_ops_used al cambiar de mes en la
--           zona del usuario (propuesta; la especificación solo fija el diario).

create or replace function public.consume_operation(kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_daily_limit constant integer  := 8;
  c_cooldown    constant interval := interval '60 seconds';
  v_uid      uuid := auth.uid();
  v_user     public.users%rowtype;
  v_now      timestamptz;
  v_tz       text;
  v_daily    integer;
  v_monthly  integer;
  v_wait     integer;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'code', 'NOT_AUTHENTICATED');
  end if;

  if consume_operation.kind is null
     or consume_operation.kind not in ('manual', 'scheduled') then
    return jsonb_build_object('ok', false, 'code', 'INVALID_KIND');
  end if;

  -- Bloquea la fila del usuario: las llamadas concurrentes se serializan aquí.
  select u.* into v_user
    from public.users as u
   where u.id = v_uid
     for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'USER_NOT_FOUND');
  end if;

  if v_user.lockdown_active then
    return jsonb_build_object('ok', false, 'code', 'LOCKDOWN');
  end if;

  -- Hora real tras obtener el bloqueo (now() es la del inicio de la transacción).
  v_now := clock_timestamp();

  -- El navegador puede escribir timezone: un valor no reconocido cae a UTC
  -- en lugar de romper la función.
  begin
    perform v_now at time zone v_user.timezone;
    v_tz := v_user.timezone;
  exception when others then
    v_tz := 'UTC';
  end;

  v_daily   := v_user.daily_ops_used;
  v_monthly := v_user.monthly_ops_used;

  if v_user.last_op_at is null
     or (v_user.last_op_at at time zone v_tz)::date
        <> (v_now at time zone v_tz)::date then
    v_daily := 0;
  end if;

  if v_user.last_op_at is null
     or date_trunc('month', v_user.last_op_at at time zone v_tz)
        <> date_trunc('month', v_now at time zone v_tz) then
    v_monthly := 0;
  end if;

  if v_daily >= c_daily_limit then
    return jsonb_build_object('ok', false, 'code', 'DAILY_LIMIT');
  end if;

  -- last_op_at es común a todos los tipos: una operación programada también
  -- inicia el enfriamiento de la siguiente manual.
  if consume_operation.kind = 'manual'
     and v_user.last_op_at is not null
     and v_now - v_user.last_op_at < c_cooldown then
    v_wait := greatest(
      1,
      ceil(extract(epoch from (c_cooldown - (v_now - v_user.last_op_at))))::integer
    );
    return jsonb_build_object('ok', false, 'code', 'COOLDOWN',
                              'retry_after_s', v_wait);
  end if;

  update public.users as u
     set daily_ops_used   = v_daily + 1,
         monthly_ops_used = v_monthly + 1,
         last_op_at       = v_now
   where u.id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'kind', consume_operation.kind,
    'daily_ops_used', v_daily + 1,
    'daily_limit', c_daily_limit,
    'remaining', c_daily_limit - (v_daily + 1)
  );
end;
$$;

-- 4.2 resolve_approval -------------------------------------------------
-- decision: 'approve' (opcionalmente con edición) | 'abort' | 'edit'
--           (guarda la edición y la tarjeta sigue en pending).
-- [validar] nombres exactos de decision en el contrato de WK1-ARC-001.
-- Errores: excepción SQLSTATE P0001 cuyo message es un código estable:
--   NOT_AUTHENTICATED | INVALID_DECISION | INVALID_PAYLOAD | NOT_FOUND
--   | NOT_PENDING | LOCKDOWN
-- Abortar y editar se permiten en LOCKDOWN; aprobar no (regla 2).

create or replace function public.resolve_approval(
  id             uuid,
  decision       text,
  edited_payload jsonb default null
)
returns public.approval_queue
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid      uuid := auth.uid();
  v_row      public.approval_queue%rowtype;
  v_lockdown boolean;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  if resolve_approval.decision is null
     or resolve_approval.decision not in ('approve', 'abort', 'edit') then
    raise exception 'INVALID_DECISION';
  end if;

  if resolve_approval.edited_payload is not null
     and jsonb_typeof(resolve_approval.edited_payload) <> 'object' then
    raise exception 'INVALID_PAYLOAD';
  end if;

  if resolve_approval.decision = 'edit'
     and resolve_approval.edited_payload is null then
    raise exception 'INVALID_PAYLOAD';
  end if;

  -- Filtro explícito por dueño: SECURITY DEFINER salta RLS.
  select aq.* into v_row
    from public.approval_queue as aq
   where aq.id = resolve_approval.id
     and aq.user_id = v_uid
     for update;

  if not found then
    raise exception 'NOT_FOUND';
  end if;

  if v_row.status <> 'pending' then
    raise exception 'NOT_PENDING';
  end if;

  if resolve_approval.decision = 'approve' then
    select u.lockdown_active into v_lockdown
      from public.users as u
     where u.id = v_uid;

    if v_lockdown is distinct from false then
      raise exception 'LOCKDOWN';
    end if;

    update public.approval_queue as aq
       set status           = 'approved',
           proposed_payload = coalesce(resolve_approval.edited_payload,
                                       aq.proposed_payload),
           resolved_at      = now()
     where aq.id = v_row.id
    returning aq.* into v_row;

  elsif resolve_approval.decision = 'abort' then
    update public.approval_queue as aq
       set status      = 'aborted',
           resolved_at = now()
     where aq.id = v_row.id
    returning aq.* into v_row;

  else -- 'edit'
    update public.approval_queue as aq
       set proposed_payload = resolve_approval.edited_payload
     where aq.id = v_row.id
    returning aq.* into v_row;
  end if;

  return v_row;
end;
$$;

-- 4.3 claim_approved_action --------------------------------------------
-- ÚNICA puerta hacia escrituras en Google Calendar/Tasks. Una sola
-- sentencia: approved -> executing solo si el dueño no está en LOCKDOWN.
-- Devuelve la fila reclamada o ninguna (doble clic, LOCKDOWN, estado
-- distinto de approved o id inexistente => conjunto vacío => no se escribe).
-- Solo service_role. No usa auth.uid(): su guardia es el privilegio EXECUTE.
-- Después el servidor marca executed o failed (WHERE status = 'executing').

create or replace function public.claim_approved_action(id uuid)
returns setof public.approval_queue
language sql
security definer
set search_path = ''
as $$
  update public.approval_queue as aq
     set status = 'executing'
   where aq.id = claim_approved_action.id
     and aq.status = 'approved'
     and exists (
           select 1
             from public.users as u
            where u.id = aq.user_id
              and u.lockdown_active = false
         )
  returning aq.*;
$$;

-- 4.4 EXECUTE: toda función nace ejecutable por PUBLIC. Revocar solo de
--     authenticated no basta. CREATE OR REPLACE conserva estos privilegios;
--     cambiar la firma crea otra función y hay que repetirlos.

revoke execute on function public.consume_operation(text)
  from public, anon, authenticated, service_role;
grant execute on function public.consume_operation(text)
  to authenticated, service_role;

revoke execute on function public.resolve_approval(uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.resolve_approval(uuid, text, jsonb)
  to authenticated;

revoke execute on function public.claim_approved_action(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_approved_action(uuid)
  to service_role;


-- ---------------------------------------------------------------------
-- 5. Disparador de alta: auth.users -> public.users
--    Si falla, falla el registro entero: mantenerlo mínimo.
-- ---------------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, email)
  values (new.id, coalesce(new.email, ''));
  return new;
end;
$$;

revoke execute on function public.handle_new_user()
  from public, anon, authenticated, service_role;

create trigger on_auth_user_created
  after insert on auth.users
  for each row
  execute function public.handle_new_user();


-- ---------------------------------------------------------------------
-- 6. Realtime: solo la Cola de Autorización y la bitácora.
--    postgres_changes aplica RLS y exige SELECT del rol del suscriptor.
-- ---------------------------------------------------------------------

alter publication supabase_realtime
  add table public.approval_queue, public.execution_logs;
