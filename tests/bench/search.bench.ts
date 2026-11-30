import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { record, type Metric } from './harness'

// Search Objects' in-memory search (backend/Varia.Backend/Search/ObjectIndex.cs) over a synthetic million-object index, timed
// inside the .NET test program (backend/Varia.Backend.Tests/SearchBench.cs): the index lives only in a connection's backend, so
// the node pipeline cannot reach it without a server. `dotnet run` builds the test program first when it is out of date.
it('measures a one-letter object search over a million objects, and a scan of packed definitions', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--search-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const time = measured.get('node.search.firstLetterP95Ms'), allocated = measured.get('node.search.firstLetterAllocatedMb'), scan = measured.get('node.search.definitionScanP95Ms')
  expect(time && allocated && scan).toBeTruthy()
  record(
    { id: 'node.search.firstLetterP95Ms', value: time!.value, unit: 'ms', detail: time!.detail },
    { id: 'node.search.firstLetterAllocatedMb', value: allocated!.value, unit: 'MB', detail: allocated!.detail },
    { id: 'node.search.definitionScanP95Ms', value: scan!.value, unit: 'ms', detail: scan!.detail }
  )
})

// The Search Objects index's saved store (backend/Varia.Backend/Search/IndexStore.cs), timed inside the .NET test program
// (backend/Varia.Backend.Tests/IndexFileBench.cs): one database of about 300,000 objects saved through the store and loaded
// back whole, encrypted, with its stored size against the memory it holds; then 5,000 small databases saved one after another
// and listed by a new session's startup.
it('measures saving and loading a 300,000-object unit of the object index, and many small ones', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--index-file-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.indexFile.saveMs', ...read('node.indexFile.saveMs') },
    { id: 'node.indexFile.loadMs', ...read('node.indexFile.loadMs') },
    { id: 'node.indexFile.diskPerMemory', ...read('node.indexFile.diskPerMemory') },
    { id: 'node.indexFile.headerMs', ...read('node.indexFile.headerMs') },
    { id: 'node.indexStore.savesPerSecond', ...read('node.indexStore.savesPerSecond') },
    { id: 'node.indexStore.startupMs', ...read('node.indexStore.startupMs') }
  )
})

// Find's pre-check before a culture compare (backend/Varia.Backend/Results/SearchFold.cs), timed inside the .NET test
// program (backend/Varia.Backend.Tests/FindBench.cs) over fictional multilingual cells, with and without the pre-check, and
// type-ahead narrowing (Results/SearchNarrowing.cs): a word typed a key at a time, narrowed and searching every row.
it('measures Find through a culture compare with and without the pre-check, and typed a key at a time', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--find-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.find.prechecked', ...read('node.find.prechecked') },
    { id: 'node.find.precheckSpeedup', ...read('node.find.precheckSpeedup') },
    { id: 'node.find.typeAhead', ...read('node.find.typeAhead') },
    { id: 'node.find.typeAheadSpeedup', ...read('node.find.typeAheadSpeedup') }
  )
})

// The room pool (backend/Varia.Backend/Results/RoomPool.cs): random 128-row tiles of a scattered view of a packed result,
// read inside the .NET test program (backend/Varia.Backend.Tests/RoomPoolBench.cs), which reads the memory a tile allocates
// and the full collections the reads cause. Without the pool each tile made a 256 KiB room a page, about 33 MB.
it('measures the memory a tile of a sorted view of a packed result allocates', () => {
  const output = execFileSync('dotnet', ['run', '--project', 'backend/Varia.Backend.Tests/Varia.Backend.Tests.csproj', '--configuration', 'Release', '--', '--room-pool-bench'],
    { encoding: 'utf8', timeout: 280_000, maxBuffer: 16 * 1024 * 1024 })
  const measured = new Map(output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Metric).map(metric => [metric.id, metric]))
  const read = (id: string) => {
    const metric = measured.get(id)
    expect(metric, id).toBeTruthy()
    return { value: metric!.value, unit: metric!.unit, detail: metric!.detail }
  }
  record(
    { id: 'node.roomPool.tileAllocatedMb', ...read('node.roomPool.tileAllocatedMb') },
    { id: 'node.roomPool.tileGen2', ...read('node.roomPool.tileGen2') }
  )
})
