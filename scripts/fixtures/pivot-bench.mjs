// A build replaces the Pivot in the first Table's group. Its slot and label stay the same, but
// its stored result ID changes. Keep looking past the old painted grid until that change arrives.
// Playwright serializes this function into the page. Keep its dependencies inside the callback.
export function watchPivotBuild(panel, { pane, pivot, stackPart, cell, loading }) {
  const output = panel.closest(pane)
  const previous = output.querySelector(pivot)?.dataset.resultId
  const marks = { longTasks: [], frames: [] }
  const append = entries => { for (const entry of entries) marks.longTasks.push(Math.round(entry.duration)) }
  const tasks = new PerformanceObserver(list => append(list.getEntries()))
  tasks.observe({ entryTypes: ['longtask'] })
  let last
  window.__pivotBench = new Promise(done => {
    const check = () => {
      if (marks.clicked === undefined) return
      const elapsed = performance.now() - marks.clicked
      const root = output.querySelector(pivot)
      const fresh = root?.dataset.resultId && root.dataset.resultId !== previous
      if (panel.querySelector('[aria-busy="true"]')) marks.busy = true
      // A fast build can finish before the first animation frame. A new grid also proves it answered.
      else if (marks.busy || fresh) marks.answered ??= elapsed
      if (!fresh || marks.drawn !== undefined) return
      if (marks.mounted === undefined) {
        marks.mounted = elapsed
        marks.resultId = root.dataset.resultId
        marks.slot = root.dataset.resultEntry
        const box = root.getBoundingClientRect(), stack = root.closest(stackPart)?.getBoundingClientRect()
        marks.revealed = !!stack && (box.top >= stack.bottom - 40 || box.bottom <= stack.top)
        if (marks.revealed) root.scrollIntoView({ block: 'end' })
      }
      for (const node of root.querySelectorAll(cell)) {
        if (!node.textContent || node.matches(loading) || !node.checkVisibility({ visibilityProperty: true })) continue
        marks.drawn = elapsed
        break
      }
    }
    const observer = new MutationObserver(check)
    observer.observe(output, { subtree: true, childList: true, attributes: true, characterData: true })
    const finish = () => {
      observer.disconnect()
      append(tasks.takeRecords())
      tasks.disconnect()
      done(marks)
    }
    const frame = now => {
      if (last !== undefined && marks.clicked !== undefined) marks.frames.push(now - last)
      last = now
      check()
      // Refusals leave the previous Pivot intact. Only an error status holds a sentence directly.
      const refusal = marks.clicked !== undefined && marks.mounted === undefined && !panel.querySelector('[aria-busy="true"]')
        && [...panel.querySelectorAll('[role="status"]')].filter(node => node.childElementCount === 0).map(node => node.textContent.trim()).filter(Boolean).join(' ')
      if (refusal) {
        marks.refused = refusal
        return finish()
      }
      // Include the paint between two frames after drawing. Never substitute a mount for a painted cell.
      if (marks.answered !== undefined && marks.drawn !== undefined && (marks.after = (marks.after ?? 0) + 1) > 2) {
        marks.painted = performance.now() - marks.clicked
        return finish()
      }
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    panel.addEventListener('click', event => { marks.clicked = event.timeStamp }, { capture: true, once: true })
  })
}
