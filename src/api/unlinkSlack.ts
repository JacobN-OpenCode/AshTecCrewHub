import { z } from 'zod';
import { createEndpoint } from '#backend';
import { zite } from '#db';
import { requireMember } from '../lib/server';

/**
 * Disconnect Slack (Jacob's idea, Dec 2026).
 *
 * Forgetting the link also forgets the stored user token, so the hub can no
 * longer touch that person's Slack profile. It is the member's own choice, so
 * it only ever affects the signed-in account.
 */
export default createEndpoint({
  description: 'Disconnects the signed-in member from Slack and forgets the stored token.',
  authenticated: true,
  inputSchema: z.object({}),
  outputSchema: z.object({ success: z.boolean() }),
  execute: async ({ context }) => {
    const me = await requireMember(context.user.email);
    await zite.crewMembers.update({
      id: me.id,
      record: {
        slackUserId: '',
        slackTeamId: '',
        slackTokenEnc: '',
        slackEmail: '',
        slackLinkedAt: null,
      } as never,
    });
    return { success: true };
  },
});
