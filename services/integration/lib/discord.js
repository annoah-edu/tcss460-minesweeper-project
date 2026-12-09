// Posts new leaderboard records to a Discord channel through an incoming webhook.
// https://discord.com/developers/docs/resources/webhook#execute-webhook
//
// Create the webhook in Discord (Channel settings > Integrations > Webhooks),
// then put its URL in DISCORD_WEBHOOK_URL. Without it, records are only logged
// and listed at GET /api/notifications, so the game never depends on Discord.

const TIMEOUT_MS = 5000;
const WEBHOOK_PATTERN = /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const DIFFICULTY_NAMES = { beginner: 'Beginner', intermediate: 'Intermediate', expert: 'Expert' };

export const isDiscordWebhook = (url) => WEBHOOK_PATTERN.test(url ?? '');

export function recordMessage({ playerName, difficulty, timeSeconds, hintsUsed }) {
  const hints = hintsUsed === 0 ? 'no hints' : `${hintsUsed} hint${hintsUsed === 1 ? '' : 's'}`;
  return `🏆 New ${DIFFICULTY_NAMES[difficulty] ?? difficulty} record in MineMentor! ` +
    `**${playerName}** cleared the board in **${timeSeconds}s** using ${hints}.`;
}

// `fetchImpl` can be replaced in tests so they never reach Discord.
export function createDiscordNotifier({
  webhookUrl = process.env.DISCORD_WEBHOOK_URL,
  fetchImpl = fetch,
  logger = console,
} = {}) {
  const configured = isDiscordWebhook(webhookUrl);
  if (webhookUrl && !configured) {
    logger.warn('DISCORD_WEBHOOK_URL is not a Discord webhook URL; records will only be logged.');
  }

  async function announce(score) {
    const content = recordMessage(score);
    if (!configured) {
      logger.log(`[discord not configured] ${content}`);
      return { delivered: false, reason: 'DISCORD_WEBHOOK_URL is not set', content };
    }

    try {
      const res = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'MineMentor',
          content,
          // Player names come from users, so never let them ping @everyone or roles.
          allowed_mentions: { parse: [] },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        // 429 means Discord is rate limiting us; 401/404 means the webhook was deleted.
        logger.warn(`Discord webhook answered ${res.status}; record not posted.`);
        return { delivered: false, reason: `Discord answered ${res.status}`, content };
      }
      return { delivered: true, content };
    } catch (err) {
      logger.warn(`Discord webhook failed (${err.name}); record not posted.`);
      return { delivered: false, reason: 'Discord could not be reached', content };
    }
  }

  return { announce, configured };
}
