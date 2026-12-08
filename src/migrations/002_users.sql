-- Cuentas de clientes, sesiones persistentes y estado sincronizado del Repositorio.

create table if not exists users (
  id                 bigserial primary key,
  email              text not null unique check (email = lower(email)),
  name               text not null,
  password_hash      text,                       -- null si la cuenta se creó solo con Google
  google_sub         text unique,                -- identificador estable de Google
  created_at         timestamptz not null default now(),
  email_verified_at  timestamptz
);

-- La cookie lleva un token aleatorio de 32 bytes; aquí se guarda solo su SHA-256,
-- para que una copia de la base no sirva para suplantar sesiones.
create table if not exists sessions (
  id          text primary key,
  user_id     bigint not null references users(id) on delete cascade,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index if not exists sessions_user_idx on sessions (user_id);
create index if not exists sessions_expires_idx on sessions (expires_at);

-- Copia en el servidor de lo que el navegador guarda en localStorage["afd-v2"].
create table if not exists user_state (
  user_id     bigint primary key references users(id) on delete cascade,
  data        jsonb not null,
  updated_at  timestamptz not null default now()
);
