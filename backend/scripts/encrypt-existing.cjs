// Encrypts school-portal rows written before field encryption existed. Safe to run again.
//   DATABASE_URL=… DIRECT_URL=… ENCRYPTION_KEY=<the server's key> node scripts/encrypt-existing.cjs [--write]
// Without --write it only counts.
const { PrismaClient } = require('@prisma/client');
const { encryptJson, encryptText } = require('../src/mindbridge/utils/fieldCrypto');

const FIELDS = {
  testResult: { answers: encryptJson, subScores: encryptJson },
  concern: { message: encryptText },
  counsellingNote: { summary: encryptText, goals: encryptText, nextSteps: encryptText },
  appointment: { notes: encryptText },
};

(async () => {
  if (!process.env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY must be the server's key");
  const prisma = new PrismaClient(); // the plain client: it sees what is really stored
  const write = process.argv.includes('--write');
  for (const [model, fields] of Object.entries(FIELDS)) {
    let count = 0;
    const select = Object.fromEntries(['id', ...Object.keys(fields)].map((f) => [f, true]));
    for (const row of await prisma[model].findMany({ select })) {
      // the helpers return a value that is already encrypted unchanged
      const data = Object.fromEntries(Object.entries(fields).filter(([f, enc]) => row[f] != null && enc(row[f]) !== row[f]).map(([f, enc]) => [f, enc(row[f])]));
      if (!Object.keys(data).length) continue;
      count += 1;
      if (write) await prisma[model].update({ where: { id: row.id }, data });
    }
    console.log(`${model}: ${count} ${write ? 'encrypted' : 'still readable'}`);
  }
  await prisma.$disconnect();
})().catch((err) => { console.error(err.message); process.exit(1); });
