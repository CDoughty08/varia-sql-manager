using System.Threading.Channels;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Bounded <see cref="Channel{T}"/> connecting one Data Flow output to one downstream input,
/// tracking live <see cref="PathRowCountItem"/> telemetry and tapping in-process
/// <see cref="DataViewerChannelTap"/>s without XML/COM mutation.
/// </summary>
public sealed class PipelineChannel
{
    public const int DefaultBoundedCapacity = 4;

    private readonly Channel<PipelineBatch> _channel;
    private readonly SsisExecutionTelemetryCollector _telemetry;
    private readonly List<DataViewerChannelTap> _taps;
    private long _totalRows;
    private int _schemaNotified;

    public PipelineChannel(
        string pathId,
        string pathName,
        string sourceComponentName,
        string destComponentName,
        PipelineSchema schema,
        SsisExecutionTelemetryCollector telemetry,
        IReadOnlyList<DataViewerChannelTap>? taps = null,
        int boundedCapacity = DefaultBoundedCapacity,
        bool unbounded = false)
    {
        PathId = pathId;
        PathName = pathName;
        SourceComponentName = sourceComponentName;
        DestComponentName = destComponentName;
        Schema = schema;
        _telemetry = telemetry;
        _taps = taps is not null ? [.. taps] : [];
        _channel = unbounded
            ? Channel.CreateUnbounded<PipelineBatch>(new UnboundedChannelOptions
            {
                SingleWriter = true,
                SingleReader = true,
            })
            : Channel.CreateBounded<PipelineBatch>(new BoundedChannelOptions(Math.Max(1, boundedCapacity))
            {
                SingleWriter = true,
                SingleReader = true,
                FullMode = BoundedChannelFullMode.Wait,
            });
    }

    public string PathId { get; }
    public string PathName { get; }
    public string SourceComponentName { get; }
    public string DestComponentName { get; }
    public PipelineSchema Schema { get; private set; }
    public long TotalRows => Interlocked.Read(ref _totalRows);

    public ChannelReader<PipelineBatch> Reader => _channel.Reader;

    public async ValueTask WriteBatchAsync(PipelineBatch batch, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(batch);

        if (Interlocked.Exchange(ref _schemaNotified, 1) == 0)
        {
            Schema = batch.Schema;
            foreach (var tap in _taps)
            {
                tap.NotifySchema(batch.Schema);
            }
        }

        if (batch.RowCount > 0 || batch.EndOfRowset)
        {
            var newTotal = Interlocked.Add(ref _totalRows, batch.RowCount);
            _telemetry.RecordPathRowCount(
                PathId,
                PathName,
                SourceComponentName,
                DestComponentName,
                newTotal,
                active: !batch.EndOfRowset);

            foreach (var tap in _taps)
            {
                await tap.TapBatchAsync(batch, cancellationToken).ConfigureAwait(false);
            }
        }

        await _channel.Writer.WriteAsync(batch, cancellationToken).ConfigureAwait(false);
    }

    public void Complete(Exception? error = null, bool cancelled = false)
    {
        if (error is null && !cancelled)
        {
            if (Interlocked.Exchange(ref _schemaNotified, 1) == 0)
            {
                foreach (var tap in _taps)
                {
                    tap.NotifySchema(Schema);
                }
            }

            _telemetry.RecordPathRowCount(
                PathId,
                PathName,
                SourceComponentName,
                DestComponentName,
                Interlocked.Read(ref _totalRows),
                active: false);

            foreach (var tap in _taps)
            {
                tap.Complete();
            }

            _channel.Writer.TryComplete();
            return;
        }

        _telemetry.RecordPathRowCount(
            PathId,
            PathName,
            SourceComponentName,
            DestComponentName,
            Interlocked.Read(ref _totalRows),
            active: false);

        foreach (var tap in _taps)
        {
            try { tap.Cancel(); } catch { }
        }

        _channel.Writer.TryComplete(error ?? new OperationCanceledException());
    }
}
