# Pruebas de referencia: RLS, privilegios, cuota y HITL

Esqueletos para `db-qa-gatekeeper` y `workers-backend-builder`. Los ids y correos son de prueba. El SQL de pgTAP es un punto de partida: **[validar]** ejecutándolo con `supabase test db` antes de darlo por bueno. La lógica de los casos (sin pgTAP) se comprobó el 2026-12-07 contra `esquema-referencia.sql` en PGlite (PostgreSQL 18) con stubs de `auth.users`, `auth.uid()`, los tres roles y la publicación; no sustituye a una ejecución en Supabase local.

## 1. pgTAP (`supabase/tests/`, se ejecuta con `supabase test db`)

Cada archivo abre transacción y termina en `rollback`: no deja datos. pgTAP no puede probar concurrencia (una sola conexión); eso va en Vitest (sección 2).

```sql
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

-- Datos de prueba como dueño (salta RLS). El disparador crea public.users.
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'a@example.test'),
  ('22222222-2222-2222-2222-222222222222', 'b@example.test');

insert into public.connected_accounts (user_id, provider, label, encrypted_tokens)
values ('22222222-2222-2222-2222-222222222222', 'google', 'Personal', 'v1.k1.aXY.Y3Q');

insert into public.approval_queue (id, user_id, protocol_type, title, action_type, proposed_payload)
values
  ('aaaaaaaa-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
   'schedule_architect', 'Card A', 'calendar.create_event', '{"a":1}'),
  ('bbbbbbbb-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222',
   'schedule_architect', 'Card B', 'calendar.create_event', '{"b":1}');

select is((select count(*)::int from public.users), 2, 'trigger creates public.users rows');

-- Catálogo: privilegios exactos (no dependen de datos).
select ok(not has_column_privilege('authenticated', 'public.connected_accounts', 'encrypted_tokens', 'SELECT'),
          'authenticated cannot read encrypted_tokens');
select ok(not has_column_privilege('authenticated', 'public.users', 'plan', 'UPDATE'),
          'authenticated cannot update plan');
select ok(not has_function_privilege('authenticated', 'public.claim_approved_action(uuid)', 'EXECUTE'),
          'authenticated cannot execute claim_approved_action');
select ok(not has_table_privilege('anon', 'public.users', 'SELECT'), 'anon cannot read users');

-- Actuar como el usuario A.
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

select is_empty($$ select id from public.approval_queue
                   where user_id = '22222222-2222-2222-2222-222222222222' $$,
                'A cannot read rows of B');
select throws_ok($$ update public.users set plan = 'pro' $$, '42501', null, 'A cannot change plan');
select throws_ok($$ update public.users set daily_ops_used = 0 $$, '42501', null, 'A cannot reset counters');
select throws_ok($$ select encrypted_tokens from public.connected_accounts $$, '42501', null,
                 'A cannot select encrypted_tokens');
select throws_ok($$ select * from public.connected_accounts $$, '42501', null,
                 'select * on connected_accounts is denied');
select throws_ok($$ select * from public.claim_approved_action('aaaaaaaa-0000-0000-0000-000000000001') $$,
                 '42501', null, 'authenticated cannot claim');
select throws_ok($$ select public.resolve_approval('bbbbbbbb-0000-0000-0000-000000000001', 'abort') $$,
                 'P0001', 'NOT_FOUND', 'A cannot resolve a card of B');

-- RLS en UPDATE ajeno no da error: afecta 0 filas. Se comprueba el efecto.
update public.users set sound_enabled = true
 where id = '22222222-2222-2222-2222-222222222222';

-- LOCKDOWN: columna permitida al navegador.
update public.users set lockdown_active = true;
select throws_ok($$ select public.resolve_approval('aaaaaaaa-0000-0000-0000-000000000001', 'approve') $$,
                 'P0001', 'LOCKDOWN', 'approve is rejected under LOCKDOWN');

reset role;
select is((select sound_enabled from public.users
            where id = '22222222-2222-2222-2222-222222222222'),
          false, 'A did not modify the row of B');

-- Servidor: claim con LOCKDOWN activo y doble clic.
update public.approval_queue set status = 'approved'
 where id = 'aaaaaaaa-0000-0000-0000-000000000001';
set local role service_role;
select is_empty($$ select * from public.claim_approved_action('aaaaaaaa-0000-0000-0000-000000000001') $$,
                'claim fails under LOCKDOWN');
reset role;
update public.users set lockdown_active = false
 where id = '11111111-1111-1111-1111-111111111111';
set local role service_role;
select is((select count(*)::int from public.claim_approved_action('aaaaaaaa-0000-0000-0000-000000000001')),
          1, 'first claim succeeds');
select is_empty($$ select * from public.claim_approved_action('aaaaaaaa-0000-0000-0000-000000000001') $$,
                'second claim (double click) returns nothing');
reset role;

select * from finish();
rollback;
```

Notas:

- `throws_ok(sql, errcode, errmsg, description)`: con `errmsg` nulo solo se compara el código.
- `42501` = falta de privilegio (tabla, columna o función). `P0001` = `raise exception` de las RPC; el mensaje es el código estable.
- Si `insert into auth.users` exige más columnas en la versión local, completarlas o usar los ayudantes de prueba de la comunidad **[validar]**.

## 2. Vitest con dos usuarios reales (base local)

Necesario para lo que pgTAP no cubre: concurrencia real (varias conexiones a través de la API de datos) y el comportamiento del cliente (`select('*')`, Realtime).

```ts
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';

// [validar] nombres de variables: los fija WK1-FND-001 / WK2-AUTH-001.
// Valores: salida de `supabase status` de la instancia LOCAL, nunca de producción.
const url = process.env.SUPABASE_URL!;
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY!;
const secretKey = process.env.SUPABASE_SECRET_KEY!; // solo en pruebas y en el Worker

const admin = createClient(url, secretKey, { auth: { persistSession: false } });

async function signedInUser(email: string): Promise<{ client: SupabaseClient; id: string }> {
  const password = crypto.randomUUID();
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  const client = createClient(url, publishableKey, { auth: { persistSession: false } });
  const signIn = await client.auth.signInWithPassword({ email, password });
  if (signIn.error) throw signIn.error;
  return { client, id: data.user.id };
}

describe('consume_operation under concurrency', () => {
  let a: { client: SupabaseClient; id: string };

  beforeAll(async () => {
    a = await signedInUser(`a-${crypto.randomUUID()}@example.test`);
  });

  async function resetCounters() {
    const { error } = await admin
      .from('users')
      .update({ daily_ops_used: 0, last_op_at: null, lockdown_active: false })
      .eq('id', a.id);
    if (error) throw error;
  }

  it('20 concurrent calls never exceed 8 per day', async () => {
    await resetCounters();
    // 'manual' no sirve aquí: el enfriamiento de 60 s deja pasar solo 1.
    const calls = Array.from({ length: 20 }, () => a.client.rpc('consume_operation', { kind: 'scheduled' }));
    const results = await Promise.all(calls);
    expect(results.filter((r) => r.data?.ok === true)).toHaveLength(8);
    expect(results.filter((r) => r.data?.code === 'DAILY_LIMIT')).toHaveLength(12);
  });

  it('20 concurrent manual calls let exactly one through', async () => {
    await resetCounters();
    const calls = Array.from({ length: 20 }, () => a.client.rpc('consume_operation', { kind: 'manual' }));
    const results = await Promise.all(calls);
    expect(results.filter((r) => r.data?.ok === true)).toHaveLength(1);
  });

  it('select("*") on connected_accounts is denied, explicit columns work', async () => {
    const star = await a.client.from('connected_accounts').select('*');
    expect(star.error?.code).toBe('42501');
    const cols = await a.client.from('connected_accounts').select('id, provider, label, status');
    expect(cols.error).toBeNull();
  });
});
```

Notas:

- El inicio de sesión con contraseña solo existe para pruebas locales; el producto usa "Continuar con Google". Comprobar que el proveedor de correo está activo en `supabase/config.toml` local **[validar]**.
- Usar correos únicos por ejecución o limpiar con `admin.auth.admin.deleteUser(id)` al final: el borrado en cascada elimina sus filas (no hace falta `TRUNCATE`, que está prohibido).
- Pruebas de WK2-HITL-001 (ejecutor): sustituir el adaptador de escritura de Google por un doble que cuente llamadas y afirmar: sin `approved` → 0 llamadas; con LOCKDOWN → 0; dos peticiones simultáneas de ejecución sobre la misma tarjeta → 1 llamada y estado final `executed`; fallo simulado → `failed` y una clave de `src/messages/` (no texto literal ni detalle de Google) en `execution_logs.message`; tarjeta de otro usuario → 0 llamadas y la misma respuesta que una inexistente.
