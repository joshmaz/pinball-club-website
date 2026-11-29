create table public.snh_inbound_email (
  id bigint generated always as identity primary key,
  resend_id uuid not null unique,
  internet_message_id text,
  sender text not null,
  recipients text[] not null,
  subject text,
  received_at timestamptz not null,
  classification text not null default 'pending'
    check (classification in ('pending','message','reply','auto_reply','bounce','suspected_spam','unknown')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references auth.users(id) on delete set null
);

alter table public.snh_inbound_email enable row level security;
revoke all on public.snh_inbound_email from public, anon, authenticated;
grant select, insert, update on public.snh_inbound_email to service_role;
create index on public.snh_inbound_email (available_at, id) where classification = 'pending';

create function public.snh_claim_inbound_email()
returns setof public.snh_inbound_email
language sql set search_path = '' as $$
  update public.snh_inbound_email as mail
  set attempts = mail.attempts + 1,
      available_at = now() + interval '5 minutes'
  where mail.id in (
    select id from public.snh_inbound_email
    where classification = 'pending' and available_at <= now()
    order by available_at, id limit 10 for update skip locked
  )
  returning mail.*;
$$;
revoke all on function public.snh_claim_inbound_email() from public, anon, authenticated;
grant execute on function public.snh_claim_inbound_email() to service_role;

create function private.snh_inbound_email_cron_invoke()
returns void language plpgsql security definer set search_path = '' as $$
declare
  project_url text;
  worker_secret text;
begin
  select decrypted_secret into project_url from vault.decrypted_secrets
    where name = 'snh_pinballmap_ingest_supabase_url' limit 1;
  select decrypted_secret into worker_secret from vault.decrypted_secrets
    where name = 'snh_inbound_email_worker_secret' limit 1;
  if nullif(btrim(project_url), '') is null or nullif(btrim(worker_secret), '') is null then
    return;
  end if;
  perform net.http_post(
    url := rtrim(project_url, '/') || '/functions/v1/inbound-email',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-inbound-worker-secret', worker_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
end;
$$;
revoke all on function private.snh_inbound_email_cron_invoke() from public, anon, authenticated;
select cron.schedule('snh-inbound-email', '*/5 * * * *', 'select private.snh_inbound_email_cron_invoke();');
