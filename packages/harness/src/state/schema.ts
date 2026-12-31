export const SCHEMA = `
create table if not exists harness_lease (
  root_task_id text primary key,
  holder       text not null,
  token        bigint not null,
  expires_at   timestamptz not null
);
create table if not exists parked_call (
  approval_id  text not null,
  workflow_id  text not null,
  pi_task_id   text not null,
  created_at   timestamptz not null default now(),
  primary key (approval_id, pi_task_id)
);
do $$
declare pk_cols int;
begin
  select count(*) into pk_cols
  from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
  where i.indrelid = 'parked_call'::regclass and i.indisprimary;
  if pk_cols = 1 then
    alter table parked_call drop constraint parked_call_pkey;
    alter table parked_call add primary key (approval_id, pi_task_id);
  end if;
end $$;
create table if not exists call_wake (
  workflow_id  text not null,
  kind         text not null,
  key          text not null,
  pi_task_id   text not null,
  status       text not null,
  created_at   timestamptz not null default now(),
  primary key (workflow_id, kind, key, pi_task_id)
);
create table if not exists task_step (
  step_id      text primary key,
  root_task_id text not null,
  task_id      text not null,
  role         text not null,
  tool         text not null,
  label        text not null,
  replay_safe  boolean not null default true,
  status       text not null default 'running',
  args_preview text not null default '',
  detail       text not null default '',
  error        text not null default '',
  child_task_id text not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
alter table task_step add column if not exists args_preview text not null default '';
alter table task_step add column if not exists detail text not null default '';
alter table task_step add column if not exists error text not null default '';
alter table task_step add column if not exists child_task_id text not null default '';
alter table task_step add column if not exists title text not null default '';
alter table task_step add column if not exists started_at timestamptz;
alter table task_step add column if not exists ended_at timestamptz;
create index if not exists task_step_root_idx on task_step (root_task_id, created_at);
create table if not exists task_steer (
  steer_id     text primary key,
  root_task_id text not null,
  author       text not null,
  text         text not null,
  mode         text not null default 'steer',
  applied      boolean not null default false,
  created_at   timestamptz not null default now()
);
alter table task_steer add column if not exists mode text not null default 'steer';
create index if not exists task_steer_root_idx on task_steer (root_task_id, created_at);
`;
export const CONCURRENT_INDEXES: ReadonlyArray<{ name: string; ddl: string }> = [
  {
    name: "task_step_root_updated_idx",
    ddl: "create index concurrently if not exists task_step_root_updated_idx on task_step (root_task_id, updated_at desc, created_at desc)",
  },
];
