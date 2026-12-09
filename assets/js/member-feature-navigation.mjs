import { isFeatureEnabled } from './feature-flags.mjs';

const client = window.snhSupabase;
if (!client || !await isFeatureEnabled(client, 'bring_a_game')) {
  document.getElementById('bring-a-game-entry')?.remove();
  document.getElementById('rotation-entry')?.remove();
} else {
  document.getElementById('bring-a-game-entry')?.removeAttribute('hidden');
  const { data: { session } } = await client.auth.getSession();
  const auth = window.SNHSiteAuth;
  if (session && auth) {
    const roles = await auth.loadMemberRoles(session.user.id);
    const canCoordinate = auth.memberHasAnyRole(roles, 'game_coordinator,games_admin');
    let isBoard = false;
    if (!canCoordinate) {
      const { data } = await client.from('members').select('club_designation')
        .eq('user_id', session.user.id).maybeSingle();
      isBoard = data?.club_designation === 'board';
    }
    if (canCoordinate || isBoard) {
      document.getElementById('rotation-entry')?.removeAttribute('hidden');
    }
  }
}
