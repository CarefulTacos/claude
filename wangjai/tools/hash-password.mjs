// Create the ADMIN_PASSWORD_HASH value for Secrets Manager.
//   npm run hash-password -- 'your long admin passphrase'
// (or run without an argument and type it; nothing is stored or sent anywhere)
import { createInterface } from 'node:readline/promises';
import { hashPassword } from '../backend/src/lib/auth.js';

let pw = process.argv[2];
if (!pw) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  pw = await rl.question('รหัสผ่านหลังบ้าน: ');
  rl.close();
}
if (!pw || pw.length < 12) { console.error('รหัสผ่านควรยาวอย่างน้อย 12 ตัวอักษร'); process.exit(1); }
console.log(await hashPassword(pw));
