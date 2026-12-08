-- Ingreso con GitHub: id numérico estable de la cuenta de GitHub.
alter table users add column if not exists github_id text unique;
