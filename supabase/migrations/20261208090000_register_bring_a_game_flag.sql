begin;

with definition as (
  select 'bring_a_game' as key
)
insert into private.feature_flags
  (key, name, description, category, default_enabled, enabled, owner, review_on, browser_visible, tracking_reference)
select key, 'Bring a Game', 'Controls member offers and the Game Rotation workspace.',
  'release', false, false, 'Games Committee', current_date + 30, true, 'PR #245'
from definition
on conflict (key) do nothing;

commit;
