import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const probe=spawnSync('php',['-r',"exit(extension_loaded('pdo_sqlite')?0:1);"],{encoding:'utf8'});
test('the standalone price-only PHP adapter applies CAS against an isolated SQLite fixture', {skip:probe.status!==0?'local PHP + pdo_sqlite not installed':false},()=>{
 const run=spawnSync('php',[fileURLToPath(new URL('./price-adapter-smoke.php',import.meta.url))],{encoding:'utf8',timeout:20000});
 assert.equal(run.status,0,run.stderr);assert.match(run.stdout,/PASS: 13 endpoint cases/);
});
