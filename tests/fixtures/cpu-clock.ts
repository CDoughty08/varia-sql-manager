/**
 * This thread's CPU time in ms, for a check that bounds how much work synchronous code does. performance.now() also counts
 * the time a busy runner gives other processes: work that takes 20 ms has read as 250 there. Time spent waiting does not
 * count, so a check that means to time a wait keeps the real clock.
 */
export const cpuNow = (): number => {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}
