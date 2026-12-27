using Varia.Proof.WriterSpeed;

// cases     small loads and the tests, which the workflow runs
// timings   the loads that decide the answer, by hand on a quiet PC. "timings small" tries the same with few rows
// processor where the processor time of the writer goes, by hand on a quiet PC. "processor small" tries the same with few rows
// load      one load, started by the others in a process of its own
try
{
    switch (args)
    {
        case ["cases"]: await Cases.RunAsync(); break;
        case ["timings"]: await Timings.RunAsync(processor: false, small: false); break;
        case ["timings", "small"]: await Timings.RunAsync(processor: false, small: true); break;
        case ["processor"]: await Timings.RunAsync(processor: true, small: false); break;
        case ["processor", "small"]: await Timings.RunAsync(processor: true, small: true); break;
        case ["load", var way, var call, var folder, var table, var target, var warm, var rows, var rowsPerSend, var warmUp]:
            await OneLoad.RunAsync(way, call, folder, table, target, warm, long.Parse(rows), int.Parse(rowsPerSend), bool.Parse(warmUp));
            break;
        default: throw new ArgumentException("Say cases, timings or processor.");
    }
    return 0;
}
// Without a catch, .NET ends the process before it drops the scratch database. The text of an SQL error can name the server.
catch (Exception error)
{
    Console.Error.WriteLine(Cases.SqlError(error) is { } number ? $"SQL error {number}{Environment.NewLine}{error.StackTrace}" : $"{error}");
    return 1;
}
