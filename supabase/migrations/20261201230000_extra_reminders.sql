-- Rappels supplémentaires d’une tâche, en minutes avant son heure.
-- 15 et 60 sont déjà envoyés : ils ne se stockent pas ici.

create or replace function public.task_extra_reminders_ok(reminders smallint[])
returns boolean
language sql
immutable
as $$
  select
    cardinality(reminders) <= 4
    and cardinality(reminders) = (select count(distinct minute) from unnest(reminders) as minute)
    and not exists (
      select 1
      from unnest(reminders) as minute
      where minute < 1 or minute > 1440 or minute in (15, 60)
    );
$$;

alter table public.tasks
  add column extra_reminders smallint[] not null default '{}';

alter table public.tasks
  add constraint tasks_extra_reminders_ok
  check (public.task_extra_reminders_ok(extra_reminders));
