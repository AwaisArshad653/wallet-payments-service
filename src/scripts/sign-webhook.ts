/**
 * Prints the signature for a webhook body, for manual testing with curl:
 *
 *   npm run --silent sign-webhook -- '{"eventId":"evt_1",...}'
 */
import { config } from '../config.js';
import { sign } from '../webhooks.js';

const body = process.argv[2];
if (!body) {
  console.error("usage: npm run --silent sign-webhook -- '<raw json body>'");
  process.exit(2);
}
console.log(sign(config.webhookSecret, body));
