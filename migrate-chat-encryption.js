'use strict';
// One-time job: encrypts the chat messages that were saved before chat encryption was switched on.
// DRY RUN BY DEFAULT: it only counts. To really change data run:   node migrate-chat-encryption.js --apply
// It needs the same server settings as the server (VAULT_MASTER_SECRET and the Firebase service account setting), read by
// name only, and it prints counts only, never message text. Run it AFTER the new server is live and tested, ideally at a
// quiet hour, and take a database backup first. Safe to run again.
const core = require('./core');
const { makeChatCrypto } = require('./chatCrypto');

(async () => {
  const apply = process.argv.includes('--apply');
  const result = await makeChatCrypto(core.VAULT_MASTER_SECRET).migrate({ db: core.db, dryRun: !apply });
  console.log(apply ? 'APPLIED' : 'DRY RUN (nothing was changed)');
  console.log(JSON.stringify(result.report, null, 2));
  process.exit(0);
})().catch(e => { console.error('migration failed:', e.message); process.exit(1); });
