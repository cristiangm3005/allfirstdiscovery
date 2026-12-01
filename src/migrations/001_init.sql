create extension if not exists unaccent;

-- unaccent() no es IMMUTABLE; este envoltorio permite usarlo en columnas generadas e índices.
create or replace function afd_unaccent(text) returns text
  language sql immutable parallel safe strict
  as $$ select public.unaccent('public.unaccent'::regdictionary, $1) $$;

create table if not exists sources (
  id                     text primary key,          -- S123 (OpenAlex)
  name                   text not null,
  issn_l                 text,
  type                   text,
  publisher              text,
  is_oa                  boolean,
  is_in_doaj             boolean,
  two_yr_mean_citedness  double precision,
  h_index                integer,
  impact_percentile      double precision,          -- 0..1 entre revistas de la base
  impact_tier            text,                      -- 'Top 1%', 'Q1'...'Q4' (estimado)
  updated_at             timestamptz not null default now()
);

create table if not exists works (
  id                text primary key,                -- W123 (OpenAlex)
  doi               text,
  title             text not null,
  abstract          text,
  publication_date  date not null,
  type              text,
  language          text,
  source_id         text,
  source_name       text,
  authors           jsonb not null default '[]',
  authors_text      text not null default '',
  topic             text,
  topic_field       text,
  topic_subfield    text,
  topic_domain      text,
  keywords          text[] not null default '{}',
  keywords_text     text not null default '',
  cited_by_count    integer not null default 0,
  referenced_works  text[] not null default '{}',
  is_oa             boolean not null default false,
  oa_status         text,
  oa_url            text,
  pdf_url           text,
  landing_url       text,
  license           text,
  has_grobid        boolean not null default false,
  grobid_url        text,
  ingested_at       timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  search tsvector generated always as (
      setweight(to_tsvector('simple', afd_unaccent(coalesce(title, ''))), 'A')
   || setweight(to_tsvector('simple', afd_unaccent(coalesce(keywords_text, '') || ' ' || coalesce(topic, '') || ' ' || coalesce(topic_field, ''))), 'B')
   || setweight(to_tsvector('simple', afd_unaccent(coalesce(authors_text, '') || ' ' || coalesce(source_name, ''))), 'C')
   || setweight(to_tsvector('simple', afd_unaccent(coalesce(abstract, ''))), 'D')
  ) stored
);

create index if not exists works_pubdate_idx on works (publication_date);
create index if not exists works_source_idx on works (source_id);
create index if not exists works_field_idx on works (topic_field);
create index if not exists works_doi_idx on works (lower(doi));
create index if not exists works_search_idx on works using gin (search);

create table if not exists works_fulltext (
  work_id     text primary key references works(id) on delete cascade,
  status      text not null,            -- ok | unavailable | restricted | error
  sections    jsonb not null default '[]',
  figures     jsonb not null default '[]',
  refs        jsonb not null default '[]',
  abstract    text,
  fetched_at  timestamptz not null default now()
);

create table if not exists works_analysis (
  work_id     text primary key references works(id) on delete cascade,
  model       text not null,
  content     jsonb not null,
  created_at  timestamptz not null default now()
);

create table if not exists ref_cache (
  id           text primary key,
  title        text,
  year         integer,
  venue        text,
  first_author text,
  doi          text,
  fetched_at   timestamptz not null default now()
);

create table if not exists ingest_runs (
  id          serial primary key,
  run_date    date not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  works       integer not null default 0,
  pages       integer not null default 0,
  error       text
);

create table if not exists api_usage (
  day    date not null,
  kind   text not null,
  calls  integer not null default 0,
  usd    numeric(12, 5) not null default 0,
  primary key (day, kind)
);
