update templates set images = coalesce((
  select jsonb_agg(jsonb_build_object('label', e.key, 'image', e.value #>> '{}') order by e.key, e.value #>> '{}')
  from jsonb_each(templates.images) e
  where jsonb_typeof(e.value) = 'string' and e.value #>> '{}' <> ''
), '[]'::jsonb)
where jsonb_typeof(images) = 'object';

update templates set images = coalesce((
  select jsonb_agg(
    case when jsonb_typeof(x) = 'string' then jsonb_build_object('label', x #>> '{}', 'image', x #>> '{}')
    else jsonb_build_object('label', coalesce(nullif(x ->> 'label', ''), x ->> 'image'), 'image', x ->> 'image') end
    order by i)
  from jsonb_array_elements(templates.images) with ordinality as a(x, i)
  where (jsonb_typeof(x) = 'string' and x #>> '{}' <> '') or (jsonb_typeof(x) = 'object' and coalesce(x ->> 'image', '') <> '')
), '[]'::jsonb)
where jsonb_typeof(images) = 'array';

update templates set images = '[]'::jsonb where jsonb_typeof(images) <> 'array';

alter table templates alter column images set default '[]'::jsonb;
alter table templates add constraint templates_images_list check (jsonb_typeof(images) = 'array');
