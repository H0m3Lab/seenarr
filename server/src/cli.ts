// Command line helpers, run by hand in the container: `node server/dist/cli.js hash-password | reset-login`.
import { hash } from '@node-rs/argon2';

// hash-password: reads the password on stdin and prints base64(argon2 hash) for .env.
// Imports nothing that opens the database, so it runs in a throwaway container.
if (process.argv[2] === 'hash-password') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  if (!input) {
    console.error('No password given');
    process.exit(1);
  }
  console.log(Buffer.from(await hash(input)).toString('base64'));
} else if (process.argv[2] === 'reset-login') {
  // Removes the login made on the set-up page and signs everyone out. Loaded here only, because it opens the database.
  const { resetLogin } = await import('./login.js');
  const { config } = await import('./config.js');
  const removed = resetLogin();
  if (config.passwordHash) console.log('Everyone is signed out. The login from PASSWORD_HASH_B64 in the environment is in use.');
  else console.log(removed ? 'Login removed. The next person to open the page creates a new one.' : 'There was no login to remove.');
} else {
  console.error('Usage: cli.js hash-password | reset-login');
  process.exit(1);
}
