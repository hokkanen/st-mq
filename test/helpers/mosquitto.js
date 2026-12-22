import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Start an isolated fixture broker and wait until it reports running. A
 * startup failure includes the broker's own explanation. */
export async function startFixtureBroker(configPath, onSpawn = () => {}) {
  const child = spawn('mosquitto', ['-c', configPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  onSpawn(child);
  let output = '';
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    // Close follows the last stderr bytes; exit can precede them.
    child.once('close', code => reject(new Error(`Fixture broker exited (${code}): ${output.trim() || 'no output'}`)));
    child.stderr.on('data', data => {
      if (output.length < 4096) output += data;
      if (output.includes('running')) resolve();
    });
  });
  return child;
}

/** An exited broker has already emitted its events and must not be awaited. */
export async function stopFixtureBroker(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
}
