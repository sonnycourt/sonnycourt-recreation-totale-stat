import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
const db=new PGlite();
await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
const sql=readFileSync(new URL('../sql/dvyt_access_v1.sql',import.meta.url),'utf8');
await db.exec(sql);await db.exec(sql);
await db.exec('set role service_role');
async function register(email){
  await db.query('insert into public.dvyt_access(email) values($1) on conflict(email) do nothing',[email]);
  return (await db.query('select * from public.dvyt_access where email=$1',[email])).rows[0];
}
const a=await register('a@example.com');
assert.equal(+a.expires_at- +a.created_at,86400000);
assert.deepEqual(await register(a.email),a);
assert.notEqual((await register('b@example.com')).token,a.token);
await assert.rejects(db.exec("update public.dvyt_access set expires_at=now()"));
await db.exec("reset role; update public.dvyt_access set created_at=created_at-interval '2 days',expires_at=expires_at-interval '2 days';set role service_role");
const old=await register(a.email);
assert.equal(old.token,a.token);assert.ok(+old.expires_at<Date.now());
for(const role of ['anon','authenticated']){
  await db.exec('reset role; set role '+role);
  await assert.rejects(db.exec('select * from public.dvyt_access'));
  await assert.rejects(register('other@example.com'));
}
await db.close();console.log('DVYT database OK');
