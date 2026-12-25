import test from 'node:test';
import assert from 'node:assert/strict';
import { createCauseLimit, errorCause } from '../src/app/error-cause.js';
import { createRuntimeLogger } from '../src/app/runtime-log.js';

test('an error cause names a category and a source line, never private text', () => {
  let failure;
  try { createRuntimeLogger({ level: 'synthetic-private' }); } catch (error) { failure = error; }
  Object.assign(failure, { message: 'synthetic-private-message', code: 'synthetic-private-code' });
  const cause = errorCause(failure, 'controller_error');
  assert.equal(cause.errorCategory, 'controller_error');
  assert.match(cause.location, /^src\/app\/runtime-log\.js:\d+:\d+$/);
  assert.deepEqual(Object.keys(cause), ['errorCategory', 'location']);
  assert.equal(errorCause({ errcode: 5 }, 'x').errorCategory, 'database_busy');
  assert.equal(errorCause({ errcode: 13 }, 'x').errorCategory, 'database_error');
  for (const value of [undefined, null, 'synthetic-private', { stack: 'Error\n    at /home/synthetic-private/secret.js:1:2' }])
    assert.deepEqual(errorCause(value, 'controller_error'), { errorCategory: 'controller_error' });
});

test('repeats of one cause are stored hourly with their count, while another cause is immediate', () => {
  let now = 0;
  const admit = createCauseLimit({ monotonic: () => now, limit: 2 });
  const cause = { errorCategory: 'type_error', location: 'src/app/a.js:1:1' }, other = { ...cause, location: 'src/app/b.js:1:1' };
  assert.deepEqual(admit(cause), cause);
  for (now = 60_000; now < 3_600_000; now += 60_000) assert.equal(admit(cause), null);
  assert.deepEqual(admit(other), other);
  assert.deepEqual(admit(cause), { ...cause, omittedRepeats: 59 });
  now += 3_600_000; assert.deepEqual(admit(cause), cause, 'The count starts again after each stored event');
  assert.ok(admit({ errorCategory: 'range_error' }), 'A full table forgets the oldest cause');
});
