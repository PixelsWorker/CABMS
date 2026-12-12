import { act } from 'react';
import { setTimeout } from 'node:timers/promises';

export async function waitForReact(assertReady: () => void): Promise<void> {
  const deadline = performance.now() + 5_000;
  for (;;) {
    try {
      assertReady();
      return;
    } catch (error) {
      if (performance.now() >= deadline) throw error;
    }
    await act(async () => { await setTimeout(10); });
  }
}
