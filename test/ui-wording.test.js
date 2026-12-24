import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);

// docs/ui-layout.md: dashboard wording names the controller or this application.
test('dashboard and event texts do not use the project name', () => {
  const files = [...readdirSync(new URL('chart/', root)).filter(name => /\.(?:js|html)$/.test(name)).map(name => `chart/${name}`),
    'src/app/event-log-presentation.js', 'src/app/database-overview.js', 'src/app/configuration-recovery-page.js'];
  const found = files.flatMap(file => readFileSync(new URL(file, root), 'utf8').split('\n')
    .map((line, index) => ({ line: line.trim(), at: `${file}:${index + 1}` }))
    .filter(({ line }) => /ST-MQ/.test(line) && !/^(?:\/\/|\/?\*|<!--)/.test(line)).map(({ at }) => at));
  assert.deepEqual(found, []);
});
