// Test-only ownership: retain names, never Durable Object stubs from another I/O context.
import { env, runInDurableObject } from 'cloudflare:test';

const queueNames = new Set<string>();

/** Match makeEnv's namespace shape while creating one private queue per fixture. */
export function testActionsQueueNamespace() {
  const name = 'test-' + crypto.randomUUID();
  return {
    getByName: () => {
      queueNames.add(name);
      return env.ACTIONS_QUEUE.getByName(name);
    },
  };
}

/** Direct queue fixtures use the same ownership registry as makeEnv. */
export function testActionsQueue() {
  return testActionsQueueNamespace().getByName();
}

/** Stop only owned test alarms after background work; leave queue rows untouched. */
export async function clearOwnedQueueAlarms() {
  for (const name of queueNames) {
    await runInDurableObject(
      env.ACTIONS_QUEUE.getByName(name),
      async (_instance, state) => {
        await state.storage.deleteAlarm();
        if ((await state.storage.getAlarm()) !== null)
          throw new Error('Owned ActionsQueue alarm survived cleanup: ' + name);
      }
    );
    queueNames.delete(name);
  }
}
