// Point saved API links (article images, thumbnails, page content, newsletter
// files) at the API's new address after moving host.
//
// Preview, changes nothing:  npm run migrate:image-urls -- https://new-api.onrender.com
// Write the changes:         npm run migrate:image-urls -- https://new-api.onrender.com --apply
//
// Uses MONGODB_URI from .env. Safe to run again. To undo, pass the original
// address as the target and the new one as --from=https://new-api.onrender.com
import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

const DEFAULT_FROM = 'https://diary-investor-api.vercel.app';
const FIELDS = {
  articles: ['thumbnail', 'content'],
  staticpages: ['content', 'contentBlocks'],
  newsletterissues: ['fileUrl'],
};

function usage(message) {
  console.error(message);
  console.error('Usage: npm run migrate:image-urls -- <new API address> [--from=<old address>] [--apply]');
  process.exit(1);
}

function origin(value) {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol)) return url.origin;
  } catch { /* reported below */ }
  return usage(`Not a valid address: ${value}`);
}

let apply = false;
let from = DEFAULT_FROM;
const targets = [];
for (const arg of process.argv.slice(2)) {
  if (arg === '--apply') apply = true;
  else if (arg.startsWith('--from=')) from = origin(arg.slice('--from='.length));
  else if (arg.startsWith('--')) usage(`Unknown option: ${arg}`);
  else targets.push(arg);
}
if (targets.length !== 1) usage('Give exactly one new API address.');
if (!process.env.MONGODB_URI) usage('MONGODB_URI is not set.');
const to = origin(targets[0]);
if (from === to) usage('The old and new addresses are the same.');

// Refuse to save links to an address where the API isn't answering (a typo, or
// a placeholder left in the command). Undoing to the original address is allowed.
if (apply && to !== DEFAULT_FROM) {
  try {
    // Generous timeout: a sleeping free Render service takes about a minute to wake.
    const res = await fetch(`${to}/api/health`, { signal: AbortSignal.timeout(90_000) });
    const body = res.ok ? await res.json() : null;
    if (body?.status !== 'OK') throw new Error(`answered ${res.status}`);
  } catch (error) {
    console.error(`No working API at ${to} (${error.message}). Nothing was changed.`);
    process.exit(1);
  }
}

const OLD = `${from}/api/`;
const NEW = `${to}/api/`;

// Returns the value with links replaced, counting them; other types are kept as is.
function replaceLinks(value, counter) {
  if (typeof value === 'string') {
    const parts = value.split(OLD);
    counter.links += parts.length - 1;
    return parts.join(NEW);
  }
  if (Array.isArray(value)) return value.map((item) => replaceLinks(item, counter));
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceLinks(v, counter)]));
  }
  return value;
}

let skipped = 0;
let total = 0;
try {
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`${apply ? 'Updating' : 'Preview of'} "${mongoose.connection.name}": ${OLD} -> ${NEW}\n`);

  for (const [name, fields] of Object.entries(FIELDS)) {
    // The raw collection leaves updatedAt and validation out of it.
    const collection = mongoose.connection.db.collection(name);
    const projection = Object.fromEntries(['title', 'page', ...fields].map((f) => [f, 1]));
    for await (const doc of collection.find({}, { projection })) {
      const counter = { links: 0 };
      const before = {};
      const changes = {};
      for (const field of fields) {
        const seen = counter.links;
        const updated = replaceLinks(doc[field], counter);
        if (counter.links > seen) {
          before[field] = doc[field];
          changes[field] = updated;
        }
      }
      if (!counter.links) continue;

      const label = `${name}: ${doc.title || doc.page || doc._id} (${counter.links} link${counter.links === 1 ? '' : 's'})`;
      if (apply) {
        // Matching the old values means an edit made meanwhile is never overwritten.
        const { matchedCount } = await collection.updateOne({ _id: doc._id, ...before }, { $set: changes });
        if (!matchedCount) {
          skipped++;
          console.warn(`SKIPPED, edited meanwhile: ${label}`);
          continue;
        }
      }
      total += counter.links;
      console.log(label);
    }
  }

  console.log(`\n${total} link${total === 1 ? '' : 's'} ${apply ? 'updated' : 'would be updated. Add --apply to write the changes'}.`);
  if (skipped) {
    console.warn(`${skipped} skipped; run again to pick them up.`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error('Failed:', error.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
