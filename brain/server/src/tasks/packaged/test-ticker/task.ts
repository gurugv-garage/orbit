/**
 * # test-ticker
 * Remind the user on a fixed interval until stopped.
 *
 * run() loops: sleep the interval, then notify. It waits BEFORE the first
 * reminder (so "every 5 min" fires after 5 min, not instantly). It keeps a count
 * in this.state and checkpoints it, so a respawn (resume) doesn't lose the tally.
 * Runs until the user stops it (the supervisor kills the process).
 */
import { Task, runTask, type TaskManifest } from '../../_harness/index.js';

export const manifest = {
  name: 'test-ticker',
  description: 'TEST FIXTURE for the tasks console — NOT a reminder. If someone asks to be reminded of something, or asks you to do anything later, use the `errand` tool instead: a task is for work that RUNS, not for telling someone something at a time. Notifies repeatedly on a fixed interval until stopped.',
  params: [
    { name: 'message', type: 'string', required: true },
    { name: 'interval', type: 'duration', default: '5m' },
  ],
  // a reminder must still fire after you walk away from the bot — survive phone-offline.
  bgTask: true,
} satisfies TaskManifest;

class RemindEveryTask extends Task {
  async run(): Promise<void> {
    this.state.count ??= 0;
    this.status(`reminding every ${this.params.interval}`);
    while (true) {
      await this.sleep(this.params.interval as string);
      this.state.count = (this.state.count as number) + 1;
      this.checkpoint();
      this.status(`reminded ${this.state.count}× — every ${this.params.interval}`);
      await this.notifyAgent(this.params.message as string);
    }
  }
  getStatus(): string {
    return `reminding every ${this.params.interval}: ${this.params.message}`;
  }
}

runTask(RemindEveryTask);
