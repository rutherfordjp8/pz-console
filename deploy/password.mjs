import { randomBytes, scryptSync } from 'node:crypto';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
if (password.length < 12 || password.length > 500) throw new Error('Use 12–500 characters');
const salt = randomBytes(16).toString('hex');
console.log('PZ_PASSWORD_HASH=' + salt + ':' + scryptSync(password, salt, 64).toString('hex'));
