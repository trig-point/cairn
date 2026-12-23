/** The run an agent waits on: its turn has ended and a run it started is still going. Any other state is more specific. */
export function waitingOnRun<Run>(turnEnded: boolean, activeRun: Run | undefined): Run | undefined {
  return turnEnded ? activeRun : undefined;
}
